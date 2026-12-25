import {
  CoreErrorType,
  SESSION_ENTRY_ANTIGRAVITY_HANDOFF_INDEX,
  createCoreError,
  type BrowserControlPort,
  type GenUiInspectPort,
  type CollaborationMode,
  type ExternalTurnExecutionRequest,
  type ExternalTurnExecutionResult,
  type ExternalTurnHost,
  type ExternalTurnSteerResult,
  type Logger,
  type McpPort,
  type MessageWithParts,
  type ModelSelection,
  type SessionEntryInfo,
  type SessionId,
} from "@zcode/contracts";
import type { AntigravityProfileAuthMethod } from "@zcode/provider";
import {
  isAntigravityAuthRequiredError,
  type AntigravityAcpInitializeInfo,
  type AntigravityAcpProcessManager,
  type AntigravityAcpProcessManagerOptions,
} from "./acp-process-manager.js";
import type { AntigravityTurnRisk } from "./acp-sqlite-inspector.js";
import type { AntigravityPromptSteeringStateMachine } from "./prompt-steering.js";
import type {
  AntigravitySessionBinding,
  AntigravitySessionBindingsStore,
  AntigravitySessionEntryStorage,
} from "./acp-session-bindings.js";
import { defaultHandoffHistoryStore, type BuildHandoffResult } from "./handoff-builder.js";
import type { AntigravityAcpMcpServer, AntigravityPlainMcpSyncHooks } from "./plain-mcp-sync.js";
import type { AntigravityProfileHooksComposer } from "./profile-hooks-composer.js";
import type {
  AntigravityUiPluginMcpProxy,
  AntigravityUiPluginPanelEvent,
  AntigravityUiPluginSamplingHandler,
} from "./ui-plugin-mcp-proxy.js";
import type { AntigravityZcodeSyncSource } from "./zcode-sync-bridge.js";
import { AntigravityChildWorkWatcher } from "./child-work-watcher.js";
import { AntigravityChildWorkProjector } from "./child-work-projector.js";
import { buildAntigravitySessionParams } from "./acp-turn-executor-zcode-host.js";
import { readAntigravitySystemPromptAppend } from "./system-prompt-append.js";
import type { AntigravityClaudeMemTurnContext } from "./antigravity-claude-mem.js";
import type { ClaudeMemRuntimePort, ClaudeMemRuntimeBridge } from "@zcode/contracts/claude-mem";
import type { ZcodeHostMcpServerHandle } from "./zcode-host-mcp-server.js";

export interface AntigravityProviderLike {
  readonly config?: {
    readonly api?: { readonly type?: string } | null;
    readonly access?: {
      readonly type?: string;
      readonly profileId?: string;
      readonly authMethod?: string;
      readonly apiKey?: string | null;
      readonly gcpProject?: string | null;
      readonly gcpLocation?: string | null;
    } | null;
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

export interface AntigravityHostCapabilitiesSnapshot {
  readonly browserPluginEnabled?: boolean;
  readonly cuaPluginEnabled?: boolean;
  readonly cuaMcpServer?: unknown;
}

export interface AntigravityAcpTurnExecutorOptions {
  readonly providerRegistry: AntigravityProviderRegistrySource;
  readonly zcodeHome: string;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly managedEnv?: Readonly<Record<string, string | undefined>>;
  /** Optional per-profile runtime credential/env resolver (e.g. encrypted gemini-api-key / agent-platform secrets). */
  readonly resolveProfileEnv?: (input: {
    readonly profileId: string;
    readonly providerId: string;
    readonly authMethod: AntigravityProfileAuthMethod;
  }) =>
    | Promise<Readonly<Record<string, string | undefined>> | undefined>
    | Readonly<Record<string, string | undefined>>
    | undefined;
  readonly platform?: NodeJS.Platform;
  readonly clientVersion?: string;
  readonly executablePath?: string | (() => Promise<string> | string);
  readonly discoverExecutable?: () => Promise<string> | string;
  readonly cancelSettleTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
  /** agy.exe 空闲进程 LRU 池（默认 maxWarmProcesses=3, idleTtlMs=30min；now 可注入虚拟时钟）。 */
  readonly processPool?: import("./acp-process-pool.js").AntigravityProcessPoolOptions;
  readonly requestTimeoutMs?: number;
  /** 子代理磁盘追踪轮询间隔（测试可调小）。 */
  readonly childWorkPollIntervalMs?: number;
  /** 单子代理 transcript 最大保留字节预算（默认 256 KB）。 */
  readonly childTranscriptByteBudget?: number;
  /** 端 turn 后等待首次发现磁盘子代理记录的宽限期。 */
  readonly childWorkDiscoveryGraceMs?: number;
  /** Session-scoped Gen UI output directory propagated from ZCode bootstrap. */
  readonly genUiOutputDirectory?: string;
  readonly desktopVisualGuidance?: string;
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
  readonly onUiPluginPanelEvent?: (event: AntigravityUiPluginPanelEvent) => Promise<void> | void;
  /** Upper bound for waiting on ZCode live MCP startup before protocol classification. */
  readonly uiPluginToolProbeTimeoutMs?: number;
  readonly mcpReadinessTimeoutMs?: number;
  /** 会话条目存储（SessionStorePort）；用于持久化 profileId 绑定与 Handoff 只读索引。 */
  readonly sessionEntryStore?: AntigravitySessionEntryStorage;
  /** Host browser reverse-RPC port used by zcode-host embedded browser tools. */
  readonly browserControlPort?: BrowserControlPort;
  /** Desktop offscreen Gen UI sandbox inspector reverse-RPC port used by zcode_inspect_gen_ui. */
  readonly genUiInspectPort?: GenUiInspectPort;
  /** Plugin enablement snapshot + optional CUA MCP server entry for zcode-host. */
  readonly hostCapabilities?: AntigravityHostCapabilitiesSnapshot;
  /** Flat convenience fields matching hostCapabilities (used by create-app/tests). */
  readonly browserPluginEnabled?: boolean;
  readonly cuaPluginEnabled?: boolean;
  readonly cuaMcpServer?: unknown;
  /** Shared in-process claude-mem port/bridge injected once by bootstrap. */
  readonly claudeMemClient?: ClaudeMemRuntimePort;
  readonly claudeMemBridge?: ClaudeMemRuntimeBridge;
  readonly createProcessManager?: (
    options: AntigravityAcpProcessManagerOptions,
  ) => AntigravityAcpProcessManager;
}

export type HandoffMode = "none" | "full" | "delta";

export interface EnsureAcpSessionOutcome {
  readonly acpSessionId: string;
  readonly mode: "reused-live" | "resumed" | "created";
  /** Exact `_meta.antigravity.systemPrompt.append` text bound to this ACP session. */
  readonly systemPromptAppend?: string;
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
  systemPromptAppend?: string;
}): Promise<void> {
  const latestMessageId = latestCanonicalMessageId(input.canonicalAfter);
  const carryLastSynced =
    input.sessionMode !== "created" ? input.existingBinding?.lastSyncedMessageId : undefined;
  const systemPromptAppend = input.systemPromptAppend
    ? { systemPromptAppend: input.systemPromptAppend }
    : {};
  if (input.deferredHandoff) {
    await input.bindings.upsert(input.request.sessionId, input.profileId, {
      acpSessionId: input.acpSessionId,
      ...(carryLastSynced ? { lastSyncedMessageId: carryLastSynced } : {}),
      handoffPending: true,
      broken: false,
      ...systemPromptAppend,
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
    ...systemPromptAppend,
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
      (option) => typeof option.id === "string" && option.id.toLowerCase().includes(candidate),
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

export function createAntigravityChildWorkController(input: {
  options: AntigravityAcpTurnExecutorOptions;
  request: ExternalTurnExecutionRequest;
  profileDir: string;
  acpSessionId: string;
}): {
  pollIntervalMs: number;
  projector: AntigravityChildWorkProjector;
  runPoll: () => Promise<void>;
  schedulePoll: () => void;
  stopPolling: () => Promise<void>;
} {
  const pollIntervalMs = Math.max(5, input.options.childWorkPollIntervalMs ?? 50);
  const watcher = new AntigravityChildWorkWatcher({
    profileDir: input.profileDir,
    rootConversationId: input.acpSessionId,
    ...(input.options.childTranscriptByteBudget !== undefined
      ? { transcriptByteBudget: input.options.childTranscriptByteBudget }
      : {}),
  });
  const projector = new AntigravityChildWorkProjector({
    host: input.request.host,
    modelId: input.request.selection.modelId,
    providerId: input.request.selection.providerId,
    watcher,
    ...(input.options.childWorkDiscoveryGraceMs !== undefined
      ? { discoveryGraceMs: input.options.childWorkDiscoveryGraceMs }
      : {}),
  });
  let pollStopped = false;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let pollChain: Promise<void> = Promise.resolve();
  const pollOnce = async () => {
    await projector.poll();
    try {
      await input.options.hooks?.onChildWorkEvent?.({
        acpSessionId: input.acpSessionId,
        event: projector.latestScan,
        profileDir: input.profileDir,
        sessionId: input.request.sessionId,
      });
    } catch {
      // Hook failures must not interrupt child projection.
    }
  };
  const runPoll = (): Promise<void> => {
    pollChain = pollChain.then(pollOnce).catch((error: unknown) => {
      input.options.logger?.warn("Antigravity child work poll failed", {
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "antigravity.child_work.poll_failed",
        module: "adapters.antigravity",
        sessionId: String(input.request.sessionId),
      });
    });
    return pollChain;
  };
  const schedulePoll = () => {
    if (pollStopped) return;
    pollTimer = setTimeout(() => {
      void runPoll().finally(() => {
        if (!pollStopped) schedulePoll();
      });
    }, pollIntervalMs);
    pollTimer.unref?.();
  };
  const stopPolling = async () => {
    pollStopped = true;
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = undefined;
    }
    await pollChain.catch(() => undefined);
  };
  return { pollIntervalMs, projector, runPoll, schedulePoll, stopPolling };
}

export function createAntigravitySteerInputHandler(input: {
  acpSessionId: string;
  beginSteeringSegment: () => Promise<void>;
  enqueueBoundary: (task: () => Promise<void>) => Promise<void>;
  initialize: AntigravityAcpInitializeInfo;
  logger: Logger | undefined;
  manager: AntigravityAcpProcessManager;
  pendingSteerPrompts: Set<Promise<unknown>>;
  sessionId: SessionId;
  steering: AntigravityPromptSteeringStateMachine;
}): (promptText: string) => Promise<ExternalTurnSteerResult> {
  return async (steerText: string): Promise<ExternalTurnSteerResult> => {
    if (!input.manager.alive) return { accepted: false, reason: "process_not_running" };
    const capabilities = input.manager.initialized?.capabilities ?? input.initialize.capabilities;
    if (!input.steering.supported || capabilities.supportsPromptSteering !== true) {
      return { accepted: false, reason: "prompt_steering_unsupported" };
    }
    const decision = input.steering.requestSteer();
    if (!decision.accepted) return { accepted: false, reason: "prompt_steering_unsupported" };
    await input.enqueueBoundary(async () => {
      try {
        await input.beginSteeringSegment();
      } catch (error) {
        input.logger?.warn("Antigravity steering boundary failed", {
          errorMessage: error instanceof Error ? error.message : String(error),
          event: "antigravity.prompt_steering.boundary_failed",
          module: "adapters.antigravity",
          sessionId: String(input.sessionId),
        });
      }
    });
    const promptPromise = input.manager.prompt({
      prompt: [{ text: steerText, type: "text" }],
      sessionId: input.acpSessionId,
    });
    const tracked = promptPromise.then(
      (value) => ({ status: "fulfilled" as const, value }),
      (error: unknown) => ({ status: "rejected" as const, error }),
    );
    input.pendingSteerPrompts.add(tracked);
    try {
      const settled = await tracked;
      if (settled.status === "rejected") {
        return {
          accepted: false,
          reason: settled.error instanceof Error ? settled.error.message : String(settled.error),
        };
      }
      const record = asRecord(settled.value);
      return {
        accepted: true,
        stopReason: typeof record?.stopReason === "string" ? record.stopReason : "end_turn",
      };
    } finally {
      input.pendingSteerPrompts.delete(tracked);
      input.steering.settleSteer();
    }
  };
}

export function createAntigravityRiskCoreError(risk: AntigravityTurnRisk) {
  return createCoreError(CoreErrorType.ModelError, risk.message, {
    context: {
      ...(risk.kind === "validation_required" && risk.verificationUrl
        ? { verificationUrl: risk.verificationUrl }
        : {}),
      ...(risk.kind === "quota_exhausted" && risk.resetAt ? { resetAt: risk.resetAt } : {}),
      ...(risk.kind === "invalid_thinking_signature" ? { brokenSession: true } : {}),
      providerCode: risk.code,
      reason: risk.code,
      retryable: risk.retryable,
      source: "provider",
      ...("httpStatus" in risk ? { statusCode: risk.httpStatus } : {}),
    },
    recoverable: true,
    retryable: risk.retryable,
  });
}

export interface AntigravitySessionEnsureState extends AntigravityConfigOptionState {
  acpSessionId?: string;
  syncedMcpServers?: readonly AntigravityAcpMcpServer[];
  zcodeHost?: ZcodeHostMcpServerHandle;
}

export async function ensureAntigravityAcpSession(input: {
  options: AntigravityAcpTurnExecutorOptions;
  manager: AntigravityAcpProcessManager;
  state: AntigravitySessionEnsureState;
  initialize: AntigravityAcpInitializeInfo;
  request: ExternalTurnExecutionRequest;
  resolved: {
    profileId: string;
    profileDir: string;
    authMethod: AntigravityProfileAuthMethod;
  };
  existingBinding: AntigravitySessionBinding | undefined;
  canonicalBefore: readonly MessageWithParts[];
  claudeMem?: AntigravityClaudeMemTurnContext;
}): Promise<EnsureAcpSessionOutcome> {
  const {
    options,
    manager,
    state,
    initialize,
    request,
    resolved,
    existingBinding,
    canonicalBefore,
    claudeMem,
  } = input;
  const platform = options.platform ?? process.platform;
  const hookMcpServers =
    (await options.hooks?.resolveMcpServers?.({
      selection: request.selection,
      workingDirectory: request.workingDirectory,
    })) ?? [];
  const buildSessionParams = (timeline?: string | null, systemPromptAppendOverride?: string) =>
    buildAntigravitySessionParams({
      hookMcpServers,
      initialize,
      options,
      platform,
      request,
      ...(state.syncedMcpServers ? { syncedMcpServers: state.syncedMcpServers } : {}),
      ...(state.zcodeHost ? { zcodeHostEntry: state.zcodeHost.mcpServerEntry } : {}),
      ...(claudeMem?.enabled ? { claudeMemPromptMode: "claude-mem" as const } : {}),
      ...(timeline !== undefined ? { claudeMemTimeline: timeline } : {}),
      ...(systemPromptAppendOverride !== undefined ? { systemPromptAppendOverride } : {}),
    });
  const baseParams = await buildSessionParams();
  const resolveResumeParams = async (): Promise<Record<string, unknown>> => {
    const storedAppend = existingBinding?.systemPromptAppend;
    if (!storedAppend) return baseParams;
    // 修复原因：session/resume 必须与 session/new 的 append 字节完全一致以保护服务端
    // Prompt Cache；复用绑定里持久化的原文，绝不在 resume 时重新请求时间线。
    return await buildSessionParams(undefined, storedAppend);
  };

  let attemptedResume = false;
  if (state.acpSessionId) {
    const liveStoredSessionId = existingBinding?.acpSessionId;
    const shouldResume = Boolean(
      liveStoredSessionId &&
      liveStoredSessionId === state.acpSessionId &&
      !existingBinding?.broken &&
      existingBinding?.handoffPending !== true &&
      hasUnsyncedCanonicalMessages(
        canonicalBefore,
        existingBinding?.lastSyncedMessageId,
        request.userMessageId,
      ),
    );
    if (!shouldResume || !liveStoredSessionId) {
      return {
        acpSessionId: state.acpSessionId,
        mode: "reused-live",
        ...(existingBinding?.systemPromptAppend
          ? { systemPromptAppend: existingBinding.systemPromptAppend }
          : {}),
      };
    }
    attemptedResume = true;
    const resumed = await tryResumeAntigravitySession({
      baseParams: await resolveResumeParams(),
      logger: options.logger,
      manager,
      profileId: resolved.profileId,
      sessionId: request.sessionId,
      state,
      storedSessionId: liveStoredSessionId,
    });
    if (resumed) return resumed;
    state.acpSessionId = undefined;
    state.configOptions = [];
    state.lastModelId = undefined;
    state.lastReasoningLevel = undefined;
  }

  const resumable = existingBinding?.acpSessionId && !existingBinding.broken;
  if (!attemptedResume && resumable && existingBinding?.acpSessionId) {
    attemptedResume = true;
    const resumed = await tryResumeAntigravitySession({
      baseParams: await resolveResumeParams(),
      logger: options.logger,
      manager,
      profileId: resolved.profileId,
      sessionId: request.sessionId,
      state,
      storedSessionId: existingBinding.acpSessionId,
    });
    if (resumed) return resumed;
  }

  const newSessionParams = claudeMem?.enabled
    ? await buildSessionParams(
        await claudeMem.runtime.getContextInject({
          cwd: claudeMem.cwd,
          project: claudeMem.project,
          sessionId: claudeMem.sessionId,
        }),
      )
    : baseParams;
  const result = await requestWithAntigravityAuthRecovery(manager, () =>
    manager.newSession(newSessionParams),
  );
  const acpSessionId = typeof result.sessionId === "string" ? result.sessionId.trim() : "";
  if (!acpSessionId) {
    throw new Error("Antigravity ACP session/new did not return a sessionId");
  }
  state.acpSessionId = acpSessionId;
  state.configOptions = Array.isArray(result.configOptions) ? result.configOptions : [];
  state.lastModelId = undefined;
  state.lastReasoningLevel = undefined;
  const sentAppend = readAntigravitySystemPromptAppend(newSessionParams);
  return {
    acpSessionId,
    mode: "created",
    ...(sentAppend ? { systemPromptAppend: sentAppend } : {}),
  };
}

async function tryResumeAntigravitySession(input: {
  manager: AntigravityAcpProcessManager;
  state: AntigravitySessionEnsureState;
  baseParams: Record<string, unknown>;
  storedSessionId: string;
  profileId: string;
  sessionId: SessionId;
  logger: Logger | undefined;
}): Promise<EnsureAcpSessionOutcome | undefined> {
  const resumeParams: Record<string, unknown> = {
    ...input.baseParams,
    sessionId: input.storedSessionId,
  };
  try {
    const result = await requestWithAntigravityAuthRecovery(input.manager, () =>
      input.manager.resumeSession(resumeParams),
    );
    const acpSessionId =
      typeof result.sessionId === "string" && result.sessionId.trim()
        ? result.sessionId.trim()
        : input.storedSessionId;
    input.state.acpSessionId = acpSessionId;
    input.state.configOptions = Array.isArray(result.configOptions) ? result.configOptions : [];
    input.state.lastModelId = undefined;
    input.state.lastReasoningLevel = undefined;
    const sentAppend = readAntigravitySystemPromptAppend(resumeParams);
    return {
      acpSessionId,
      mode: "resumed",
      ...(sentAppend ? { systemPromptAppend: sentAppend } : {}),
    };
  } catch (error) {
    input.logger?.warn("Antigravity session/resume failed; rebuilding from canonical history", {
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "antigravity.acp.session_resume.fallback",
      module: "adapters.antigravity",
      profileId: input.profileId,
      sessionId: String(input.sessionId),
    });
    return undefined;
  }
}

async function requestWithAntigravityAuthRecovery<T>(
  manager: AntigravityAcpProcessManager,
  request: () => Promise<T>,
): Promise<T> {
  try {
    return await request();
  } catch (error) {
    if (!isAntigravityAuthRequiredError(error)) throw error;
    await manager.authenticate();
    return await request();
  }
}

export async function resolveAntigravityManagedEnv(input: {
  options: AntigravityAcpTurnExecutorOptions;
  providerId: string;
  profileId: string;
  authMethod: AntigravityProfileAuthMethod;
}): Promise<Readonly<Record<string, string | undefined>>> {
  const access = input.options.providerRegistry.getProvider?.(input.providerId)?.config?.access;
  const dynamicEnv = await input.options.resolveProfileEnv?.({
    authMethod: input.authMethod,
    profileId: input.profileId,
    providerId: input.providerId,
  });
  return {
    ...(access?.gcpProject ? { GOOGLE_CLOUD_PROJECT: access.gcpProject } : {}),
    ...(access?.gcpLocation ? { GOOGLE_CLOUD_LOCATION: access.gcpLocation } : {}),
    ...(access?.apiKey ? { GEMINI_API_KEY: access.apiKey } : {}),
    ...input.options.managedEnv,
    ...dynamicEnv,
  };
}

export function createAbortSignalPromise(abortSignal: AbortSignal): {
  abortPromise: Promise<"abort">;
  dispose: () => void;
} {
  let abortListener: (() => void) | undefined;
  const abortPromise = new Promise<"abort">((resolve) => {
    if (abortSignal.aborted) {
      resolve("abort");
      return;
    }
    abortListener = () => resolve("abort");
    abortSignal.addEventListener("abort", abortListener, { once: true });
  });
  return {
    abortPromise,
    dispose: () => {
      if (abortListener) abortSignal.removeEventListener("abort", abortListener);
    },
  };
}

export {
  appendAntigravityUiModelContextPrompt,
  createAntigravityUiPluginMcpSyncHooks,
  createAntigravityUiPluginProxyRuntime,
  dispatchAntigravityUiPluginPanelEvent,
  type AntigravityUiPluginProxyRuntime,
} from "./acp-turn-ui-plugin-helpers.js";
