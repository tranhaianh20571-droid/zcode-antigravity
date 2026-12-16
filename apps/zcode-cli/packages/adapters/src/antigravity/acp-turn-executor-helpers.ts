import {
  CoreErrorType,
  SESSION_ENTRY_ANTIGRAVITY_HANDOFF_INDEX,
  SessionEventType,
  createCoreError,
  type CollaborationMode,
  type ExternalTurnExecutionRequest,
  type ExternalTurnExecutionResult,
  type ExternalTurnHost,
  type Logger,
  type McpPort,
  type McpToolCallResult,
  type MessageWithParts,
  type ModelSelection,
  type SessionEntryInfo,
  type SessionId,
} from "@zcode/contracts";
import type { AntigravityProfileAuthMethod } from "@zcode/provider";
import type {
  AntigravityAcpProcessManager,
  AntigravityAcpProcessManagerOptions,
} from "./acp-process-manager.js";
import type {
  AntigravitySessionBinding,
  AntigravitySessionBindingsStore,
  AntigravitySessionEntryStorage,
} from "./acp-session-bindings.js";
import {
  defaultHandoffHistoryStore,
  type BuildHandoffResult,
} from "./handoff-builder.js";
import type {
  AntigravityAcpMcpServer,
  AntigravityMcpPartitionInput,
  AntigravityMcpPartitionResult,
  AntigravityPlainMcpSyncHooks,
} from "./plain-mcp-sync.js";
import type { AntigravityProfileHooksComposer } from "./profile-hooks-composer.js";
import { classifyAntigravityMcpServer } from "./ui-plugin-classifier.js";
import {
  AntigravityUiPluginMcpProxy,
  type AntigravityUiPluginPanelEvent,
  type AntigravityUiPluginSamplingHandler,
} from "./ui-plugin-mcp-proxy.js";
import type { AntigravityZcodeSyncSource } from "./zcode-sync-bridge.js";

export interface AntigravityProviderLike {
  readonly config?: {
    readonly api?: { readonly type?: string } | null;
    readonly access?:
      | {
          readonly type?: string;
          readonly profileId?: string;
          readonly authMethod?: string;
        }
      | null;
  };
}

export interface AntigravityProviderRegistrySource {
  getProvider?(providerId: string): AntigravityProviderLike | undefined;
  listProviders?(): readonly AntigravityProviderLike[];
}

export interface AntigravityAcpTurnExecutorHooks {
  buildSystemPromptAppend?(input: {
    selection: ModelSelection;
    workspaceRoot: string;
    workingDirectory: string;
    mode: CollaborationMode;
    platform: NodeJS.Platform;
  }): string | undefined;
  resolveMcpServers?(input: {
    selection: ModelSelection;
    workingDirectory: string;
  }): Promise<unknown[]> | unknown[];
  onProfilePrepared?(input: {
    profileId: string;
    profileDir: string;
    composer: AntigravityProfileHooksComposer;
  }): Promise<void> | void;
  onTurnBeforePrompt?(input: {
    request: ExternalTurnExecutionRequest;
    acpSessionId: string;
    profileDir: string;
    manager: AntigravityAcpProcessManager;
  }): Promise<void> | void;
  onTurnAfterPrompt?(input: {
    request: ExternalTurnExecutionRequest;
    acpSessionId: string;
    profileDir: string;
    result: ExternalTurnExecutionResult;
  }): Promise<void> | void;
  onChildWorkEvent?(input: {
    sessionId: SessionId;
    profileDir: string;
    acpSessionId: string;
    event: unknown;
  }): Promise<void> | void;
}

export interface AntigravityAcpTurnExecutorOptions {
  readonly providerRegistry: AntigravityProviderRegistrySource;
  readonly zcodeHome: string;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly managedEnv?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly clientVersion?: string;
  readonly executablePath?: string | (() => Promise<string> | string);
  readonly discoverExecutable?: () => Promise<string> | string;
  readonly cancelSettleTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
  /** Session-scoped Gen UI output directory propagated from ZCode bootstrap. */
  readonly genUiOutputDirectory?: string;
  readonly logger?: Logger;
  readonly hooks?: AntigravityAcpTurnExecutorHooks;
  /** Live ZCode skills/agents/MCP source synced into the isolated profile. */
  readonly syncSource?: AntigravityZcodeSyncSource;
  /** Extension seam for Ticket 08 UI-plugin MCP classification/proxying. */
  readonly mcpSyncHooks?: AntigravityPlainMcpSyncHooks;
  /** ZCode live MCP port used as the single shared connection behind the UI plugin proxy. */
  readonly mcpPort?: McpPort;
  /** Optional prebuilt UI plugin proxy; when absent one is created from mcpPort. */
  readonly uiPluginProxy?: AntigravityUiPluginMcpProxy;
  /** Sampling bridge for UI plugin canvas requests (`handleCanvasSampling`). */
  readonly uiPluginSamplingHandler?: AntigravityUiPluginSamplingHandler;
  /** Resolves the stable plugin id owning a runtime MCP server name, for display/sampling provenance. */
  readonly resolveUiPluginPluginId?: (serverName: string) => string | undefined;
  /** Receives live panel events (`ontoolinput` / `ontoolresult` / `cancelled`) from proxied UI plugins. */
  readonly onUiPluginPanelEvent?: (
    event: AntigravityUiPluginPanelEvent,
  ) => Promise<void> | void;
  /** Upper bound for waiting on ZCode live MCP startup before protocol classification. */
  readonly uiPluginToolProbeTimeoutMs?: number;
  readonly mcpReadinessTimeoutMs?: number;
  /** 会话条目存储（SessionStorePort）；用于持久化 profileId 绑定与 Handoff 只读索引。 */
  readonly sessionEntryStore?: AntigravitySessionEntryStorage;
  readonly createProcessManager?: (
    options: AntigravityAcpProcessManagerOptions,
  ) => AntigravityAcpProcessManager;
}

export type HandoffMode = "none" | "full" | "delta";

export interface EnsureAcpSessionOutcome {
  readonly acpSessionId: string;
  readonly mode: "reused-live" | "resumed" | "created";
}

export interface AntigravityConfigOptionState {
  configOptions: unknown[];
  lastModelId?: string;
  lastReasoningLevel?: string;
}

export async function applyAntigravityConfigOptions(
  manager: AntigravityAcpProcessManager,
  state: AntigravityConfigOptionState,
  acpSessionId: string,
  selection: ModelSelection,
): Promise<void> {
  if (state.lastModelId !== selection.modelId) {
    const modelConfigId = findConfigOptionId(state.configOptions, ["model"], "model");
    try {
      await manager.setConfigOption({
        configId: modelConfigId,
        sessionId: acpSessionId,
        value: selection.modelId,
      });
    } catch (error) {
      throw createConfigOptionRejectedError(error);
    }
    state.lastModelId = selection.modelId;
  }
  const reasoningLevel = selection.options?.reasoningLevel;
  if (reasoningLevel && state.lastReasoningLevel !== reasoningLevel) {
    const reasoningConfigId = findConfigOptionId(
      state.configOptions,
      ["thought_level", "thought", "reasoning", "effort", "thinking"],
      "thought_level",
    );
    try {
      await manager.setConfigOption({
        configId: reasoningConfigId,
        sessionId: acpSessionId,
        value: reasoningLevel,
      });
    } catch (error) {
      throw createConfigOptionRejectedError(error);
    }
    state.lastReasoningLevel = reasoningLevel;
  }
}

function createConfigOptionRejectedError(error: unknown) {
  return createCoreError(
    CoreErrorType.ModelError,
    error instanceof Error ? error.message : String(error),
    {
      cause: error instanceof Error ? error : undefined,
      context: {
        providerCode: "ANTIGRAVITY_CONFIG_OPTION_FAILED",
        reason: "config_option_rejected",
        retryable: true,
        source: "provider",
      },
      recoverable: true,
      retryable: true,
    },
  );
}

export async function persistSyncedAntigravityBinding(input: {
  bindings: AntigravitySessionBindingsStore;
  request: ExternalTurnExecutionRequest;
  profileId: string;
  acpSessionId: string;
  sessionMode: EnsureAcpSessionOutcome["mode"];
  existingBinding: AntigravitySessionBinding | undefined;
  deferredHandoff: boolean;
  canonicalAfter: readonly MessageWithParts[];
}): Promise<void> {
  const latestMessageId = latestCanonicalMessageId(input.canonicalAfter);
  const carryLastSynced =
    input.sessionMode !== "created" ? input.existingBinding?.lastSyncedMessageId : undefined;
  if (input.deferredHandoff) {
    await input.bindings.upsert(input.request.sessionId, input.profileId, {
      acpSessionId: input.acpSessionId,
      ...(carryLastSynced ? { lastSyncedMessageId: carryLastSynced } : {}),
      handoffPending: true,
      broken: false,
      lastUpdatedAt: Date.now(),
    });
    return;
  }
  const lastSyncedMessageId =
    latestMessageId ??
    (input.request.userMessageId ? String(input.request.userMessageId) : carryLastSynced);
  await input.bindings.upsert(input.request.sessionId, input.profileId, {
    acpSessionId: input.acpSessionId,
    ...(lastSyncedMessageId ? { lastSyncedMessageId } : {}),
    broken: false,
    lastUpdatedAt: Date.now(),
  });
}

export async function persistAntigravityHandoffIndex(input: {
  request: ExternalTurnExecutionRequest;
  entries: BuildHandoffResult["entries"];
  storage: AntigravitySessionEntryStorage | undefined;
  logger: Logger | undefined;
}): Promise<void> {
  if (input.entries.length === 0) return;
  defaultHandoffHistoryStore.register(input.request.sessionId, input.entries);
  if (!input.storage) return;
  const now = Date.now();
  try {
    await input.storage.saveSessionEntry({
      id: `${String(input.request.sessionId)}:antigravity:handoff_index`,
      sessionID: input.request.sessionId,
      type: SESSION_ENTRY_ANTIGRAVITY_HANDOFF_INDEX,
      touchSession: false,
      time: { created: now, updated: now },
      data: { version: 1, entries: input.entries },
    });
  } catch (error) {
    input.logger?.warn("Antigravity handoff index persistence failed", {
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "antigravity.handoff_index.persistence_failed",
      module: "adapters.antigravity",
      sessionId: String(input.request.sessionId),
    });
  }
}

export function resolveHandoffMode(
  sessionMode: EnsureAcpSessionOutcome["mode"],
  binding: AntigravitySessionBinding | undefined,
): HandoffMode {
  if (sessionMode === "created") return "full";
  if (sessionMode === "resumed") {
    return binding?.lastSyncedMessageId ? "delta" : "full";
  }
  if (binding?.handoffPending) {
    return binding.lastSyncedMessageId ? "delta" : "full";
  }
  return "none";
}

export function hostSessionEntryStorage(
  host: ExternalTurnHost,
): AntigravitySessionEntryStorage | undefined {
  if (!host.listSessionEntries || !host.saveSessionEntry) return undefined;
  const list = host.listSessionEntries;
  const save = host.saveSessionEntry;
  return {
    async sessionEntries(input) {
      return await list(input.type ? { type: input.type } : {});
    },
    async saveSessionEntry(entry: SessionEntryInfo) {
      await save(entry);
    },
  };
}

export function hasUnsyncedCanonicalMessages(
  messages: readonly MessageWithParts[],
  lastSyncedMessageId: string | undefined,
  currentUserMessageId: unknown,
): boolean {
  if (!lastSyncedMessageId) return false;
  const syncedIndex = messages.findIndex(
    (message) => String(message.info.id) === lastSyncedMessageId,
  );
  if (syncedIndex < 0) return false;
  const exclusion = currentUserMessageId ? String(currentUserMessageId) : undefined;
  for (let index = syncedIndex + 1; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (message.info.semantics?.providerVisibility === "hidden") continue;
    if (exclusion && String(message.info.id) === exclusion) continue;
    return true;
  }
  return false;
}

export function latestCanonicalMessageId(
  messages: readonly MessageWithParts[],
): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.info.semantics?.providerVisibility === "hidden") continue;
    return String(message.info.id);
  }
  return undefined;
}

export function nodeLogWarn(
  logger: Logger | undefined,
  message: string,
  context: Record<string, unknown>,
): void {
  logger?.warn(message, context);
}

export function normalizeAuthMethod(value: string | undefined): AntigravityProfileAuthMethod {
  return value === "oauth-business" ||
    value === "gemini-api-key" ||
    value === "agent-platform" ||
    value === "oauth-personal"
    ? value
    : "oauth-personal";
}

export function findConfigOptionId(
  configOptions: readonly unknown[],
  idCandidates: readonly string[],
  fallback: string,
): string {
  const options = configOptions
    .map((entry) => asRecord(entry))
    .filter((entry): entry is Record<string, unknown> => Boolean(entry));
  for (const candidate of idCandidates) {
    const exact = options.find(
      (option) => typeof option.id === "string" && option.id.toLowerCase() === candidate,
    );
    if (exact && typeof exact.id === "string") return exact.id;
  }
  for (const candidate of idCandidates) {
    const partial = options.find(
      (option) =>
        typeof option.id === "string" && option.id.toLowerCase().includes(candidate),
    );
    if (partial && typeof partial.id === "string") return partial.id;
  }
  return fallback;
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export interface AntigravityUiPluginProxyRuntime {
  readonly proxy?: AntigravityUiPluginMcpProxy;
  readonly ownedProxy?: AntigravityUiPluginMcpProxy;
  readonly unsubscribe?: () => void;
}

/** Ticket 08：创建/复用 UI 插件本地 MCP Proxy 并订阅其面板事件。 */
export function createAntigravityUiPluginProxyRuntime(
  options: AntigravityAcpTurnExecutorOptions,
  onPanelEvent: (event: AntigravityUiPluginPanelEvent) => Promise<void>,
): AntigravityUiPluginProxyRuntime {
  const ownedProxy =
    options.uiPluginProxy || !options.mcpPort
      ? undefined
      : new AntigravityUiPluginMcpProxy({
          ...(options.logger ? { logger: options.logger } : {}),
          mcpPort: options.mcpPort,
          ...(options.resolveUiPluginPluginId
            ? { resolvePluginId: options.resolveUiPluginPluginId }
            : {}),
          ...(options.uiPluginSamplingHandler
            ? { samplingHandler: options.uiPluginSamplingHandler }
            : {}),
          ...(options.uiPluginToolProbeTimeoutMs
            ? { toolProbeTimeoutMs: options.uiPluginToolProbeTimeoutMs }
            : {}),
        });
  const proxy = options.uiPluginProxy ?? ownedProxy;
  const runtime: {
    proxy?: AntigravityUiPluginMcpProxy;
    ownedProxy?: AntigravityUiPluginMcpProxy;
    unsubscribe?: () => void;
  } = {};
  if (ownedProxy) runtime.ownedProxy = ownedProxy;
  if (proxy) {
    runtime.proxy = proxy;
    runtime.unsubscribe = proxy.subscribePanelEvents(onPanelEvent);
  }
  return runtime;
}

/** Ticket 08：按静态清单与动态 tools/list 协议元数据分区并转换 UI 插件 MCP。 */
export function createAntigravityUiPluginMcpSyncHooks(
  options: AntigravityAcpTurnExecutorOptions,
  proxy: AntigravityUiPluginMcpProxy | undefined,
  sessionId: string,
): AntigravityPlainMcpSyncHooks {
  const userHooks = options.mcpSyncHooks;
  return {
    partitionUiPluginMcp: async (partitionInput) => {
      const custom = await userHooks?.partitionUiPluginMcp?.(partitionInput);
      if (custom !== undefined) return custom;
      return await partitionAntigravityUiPluginMcp(partitionInput, proxy, options);
    },
    transformMcpServer: async (transformInput) => {
      const custom = await userHooks?.transformMcpServer?.(transformInput);
      if (custom !== undefined) return custom;
      if (transformInput.route !== "proxy") return transformInput.server;
      if (!proxy) return null;
      const endpoint = await proxy.exposeServer(sessionId, transformInput.name);
      const server: AntigravityAcpMcpServer = {
        headers: [{ name: "Authorization", value: endpoint.authorizationHeader }],
        name: transformInput.name,
        type: "http",
        url: endpoint.url,
      };
      return server;
    },
  };
}

async function partitionAntigravityUiPluginMcp(
  input: AntigravityMcpPartitionInput,
  proxy: AntigravityUiPluginMcpProxy | undefined,
  options: AntigravityAcpTurnExecutorOptions,
): Promise<AntigravityMcpPartitionResult> {
  const plugins = input.plugins ?? [];
  const staticClassification = classifyAntigravityMcpServer({
    plugins,
    serverName: input.name,
  });
  if (staticClassification.isUiPlugin) {
    return { reason: staticClassification.reason, route: "proxy" };
  }
  if (!proxy) return "passthrough";
  let tools: readonly unknown[] = [];
  try {
    const waitTimeoutMs = options.uiPluginToolProbeTimeoutMs;
    tools = await proxy.listLiveTools(
      input.name,
      waitTimeoutMs ? { waitTimeoutMs } : undefined,
    );
  } catch (error) {
    options.logger?.warn("Antigravity UI plugin tool probe failed", {
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "antigravity.ui_plugin.probe.failed",
      module: "adapters.antigravity",
      mcpServerName: input.name,
    });
  }
  const classification = classifyAntigravityMcpServer({
    plugins,
    serverName: input.name,
    tools,
  });
  if (classification.isUiPlugin) {
    return { reason: classification.reason, route: "proxy" };
  }
  return "passthrough";
}

/** Ticket 08：画布侧 updateModelContext 队列在下一次 Antigravity 回合开始时注入并消费。 */
export function appendAntigravityUiModelContextPrompt(
  promptText: string,
  proxy: AntigravityUiPluginMcpProxy | undefined,
  sessionId: string,
): string {
  const block = proxy?.consumeModelContextBlock(sessionId);
  return block ? `${promptText}\n\n${block}` : promptText;
}

export async function dispatchAntigravityUiPluginPanelEvent(
  event: AntigravityUiPluginPanelEvent,
  options: AntigravityAcpTurnExecutorOptions,
  state:
    | {
        activeHost?: ExternalTurnHost;
        panelEventQueue?: Promise<void>;
      }
    | undefined,
): Promise<void> {
  const task = forwardAntigravityUiPluginPanelEvent({
    event,
    host: state?.activeHost,
    logger: options.logger,
    onPanelEvent: options.onUiPluginPanelEvent,
    previousQueue: state?.panelEventQueue,
  });
  if (state) state.panelEventQueue = task;
  await task;
}

/** Ticket 08：将代理层面板事件转发给宿主会话事件与可选监听器。 */
function forwardAntigravityUiPluginPanelEvent(input: {
  readonly event: AntigravityUiPluginPanelEvent;
  readonly host: ExternalTurnHost | undefined;
  readonly logger: Logger | undefined;
  readonly onPanelEvent:
    | ((event: AntigravityUiPluginPanelEvent) => Promise<void> | void)
    | undefined;
  readonly previousQueue: Promise<void> | undefined;
}): Promise<void> {
  const { event, host, logger, onPanelEvent, previousQueue } = input;
  const task = (previousQueue ?? Promise.resolve()).then(async () => {
    if (onPanelEvent) {
      try {
        await onPanelEvent(event);
      } catch (error) {
        warnAntigravityUiPluginPanelEventError(logger, error);
      }
    }
    if (host) await emitAntigravityUiPluginPanelEventToHost(host, event);
  });
  return task.catch((error: unknown) => {
    warnAntigravityUiPluginPanelEventError(logger, error);
  });
}

async function emitAntigravityUiPluginPanelEventToHost(
  host: ExternalTurnHost,
  event: AntigravityUiPluginPanelEvent,
): Promise<void> {
  const toolName = buildMcpModelToolName(event.serverName, event.toolName);
  if (event.kind === "ontoolinput") {
    const display = buildAntigravityMcpDisplay(event);
    await host.emitEvent(SessionEventType.ToolCallScheduled, {
      ...(display ? { display } : {}),
      input: event.arguments,
      schedule: {
        executionOrder: [event.toolCallId],
        parallelGroups: [[event.toolCallId]],
      },
      toolCallId: event.toolCallId,
      toolName,
    });
    await host.emitEvent(SessionEventType.ToolCallStarted, {
      ...(display ? { display } : {}),
      startedAt: new Date(),
      toolCallId: event.toolCallId,
      toolName,
    });
    return;
  }
  if (event.kind === "ontoolresult") {
    const display = buildAntigravityMcpDisplay(event, event.result);
    await host.emitEvent(SessionEventType.ToolCallResult, {
      duration: event.durationMs,
      ...(event.pluginId ? { pluginId: event.pluginId } : {}),
      result: {
        content: extractMcpResultText(event.result),
        ...(display ? { display } : {}),
        success: true,
      },
      toolCallId: event.toolCallId,
    });
    return;
  }
  await host.emitEvent(SessionEventType.ToolCallError, {
    error: {
      code: "TOOL_CANCELLED",
      message: event.reason ?? "UI plugin tool call was cancelled",
      type: CoreErrorType.ToolCancelled,
    },
    ...(event.pluginId ? { pluginId: event.pluginId } : {}),
    toolCallId: event.toolCallId,
  });
}

function warnAntigravityUiPluginPanelEventError(logger: Logger | undefined, error: unknown): void {
  logger?.warn("Antigravity UI plugin panel event forwarding failed", {
    errorMessage: error instanceof Error ? error.message : String(error),
    event: "antigravity.ui_plugin.panel_event.failed",
    module: "adapters.antigravity",
  });
}

function buildMcpModelToolName(serverName: string, toolName: string): string {
  return `mcp__${sanitizeMcpNamePart(serverName)}__${sanitizeMcpNamePart(toolName)}`;
}

function sanitizeMcpNamePart(value: string): string {
  const sanitized = value.replace(/[^a-zA-Z0-9_-]/gu, "_").replace(/_+/gu, "_");
  return sanitized.length > 0 ? sanitized : "unknown";
}

function buildAntigravityMcpDisplay(
  event: AntigravityUiPluginPanelEvent,
  result?: McpToolCallResult,
): Record<string, unknown> | undefined {
  const ui = event.ui;
  if (!ui?.resourceUri) return undefined;
  const pluginId = event.pluginId ?? event.serverName;
  const displayUi: Record<string, unknown> = {
    pluginId,
    resourceUri: ui.resourceUri,
    ...(ui.preferredDisplayMode ? { preferredDisplayMode: ui.preferredDisplayMode } : {}),
    ...(ui.prefersBorder !== undefined ? { prefersBorder: ui.prefersBorder } : {}),
    ...(ui.surface ? { surface: ui.surface } : {}),
    ...(ui.showInline === true ? { showInline: true } : {}),
  };
  if (result) {
    if (result.structuredContent !== undefined) {
      const text = safeJsonText(result.structuredContent);
      if (text !== undefined) displayUi.structuredContent = text;
    }
    if (result._meta !== undefined) {
      const text = safeJsonText(result._meta);
      if (text !== undefined) displayUi.widgetMeta = text;
    }
    if (Array.isArray(result.content)) {
      const text = safeJsonText(result.content);
      if (text !== undefined) displayUi.content = text;
    }
    if (result.isError === true) displayUi.isError = true;
  }
  return {
    ...(event.description ? { description: event.description } : {}),
    kind: "mcp_tool",
    serverName: event.serverName,
    toolName: event.toolName,
    ui: displayUi,
  };
}

function extractMcpResultText(result: McpToolCallResult): string {
  const text = (result.content ?? [])
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => String(block.text))
    .join("\n");
  if (text) return text;
  const fallback = result.structuredContent ?? result.content;
  return safeJsonText(fallback) ?? "";
}

function safeJsonText(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  try {
    const text = JSON.stringify(value);
    return typeof text === "string" ? text : undefined;
  } catch {
    return undefined;
  }
}
