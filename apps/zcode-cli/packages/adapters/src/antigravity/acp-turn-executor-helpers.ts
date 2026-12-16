import {
  CoreErrorType,
  SESSION_ENTRY_ANTIGRAVITY_HANDOFF_INDEX,
  createCoreError,
  type BrowserControlPort,
  type CollaborationMode,
  type ExternalTurnExecutionRequest,
  type ExternalTurnExecutionResult,
  type ExternalTurnHost,
  type Logger,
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
import type { AntigravityPlainMcpSyncHooks } from "./plain-mcp-sync.js";
import type { AntigravityProfileHooksComposer } from "./profile-hooks-composer.js";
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
  readonly mcpReadinessTimeoutMs?: number;
  /** 会话条目存储（SessionStorePort）；用于持久化 profileId 绑定与 Handoff 只读索引。 */
  readonly sessionEntryStore?: AntigravitySessionEntryStorage;
  /** Host browser reverse-RPC port used by zcode-host embedded browser tools. */
  readonly browserControlPort?: BrowserControlPort;
  /** Plugin enablement snapshot + optional CUA MCP server entry for zcode-host. */
  readonly hostCapabilities?: AntigravityHostCapabilitiesSnapshot;
  /** Flat convenience fields matching hostCapabilities (used by create-app/tests). */
  readonly browserPluginEnabled?: boolean;
  readonly cuaPluginEnabled?: boolean;
  readonly cuaMcpServer?: unknown;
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
      return await list({ ...(input.type ? { type: input.type } : {}) });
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
