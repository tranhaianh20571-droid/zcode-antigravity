import {
  CoreErrorType,
  createCoreError,
  type CollaborationMode,
  type ExternalTurnExecutionRequest,
  type ExternalTurnExecutionResult,
  type ExternalTurnExecutorPort,
  type Logger,
  type ModelSelection,
  type SessionId,
} from "@zcode/contracts";
import type { AntigravityProfileAuthMethod } from "@zcode/provider";
import { resolveAntigravityProfileDir } from "@zcode/provider-node";
import { ANTIGRAVITY_ZCODE_CLIENT_VERSION } from "@zcode/provider-node";
import type { AntigravityAcpProcessManagerOptions } from "./acp-process-manager.js";
import {
  AntigravityAcpProcessManager,
  isAntigravityAuthRequiredError,
  type AntigravityAcpInitializeInfo,
} from "./acp-process-manager.js";
import {
  ANTIGRAVITY_CANCEL_SETTLE_TIMEOUT_MS,
  runAntigravityPromptWithCancel,
} from "./acp-cancel-recovery.js";
import {
  createAntigravityAcpEventTranslator,
} from "./acp-event-translator.js";
import {
  inspectAntigravityTurnSteps,
  readAntigravitySessionStepWatermark,
} from "./acp-sqlite-inspector.js";
import { registerAntigravityBuiltinGuardrailHook } from "./builtin-guardrail-hook.js";
import { AntigravityProfileHooksComposer } from "./profile-hooks-composer.js";
import { prepareAntigravityProfileEnvironment } from "./profile-isolation.js";
import { ensureAntigravityProfileSettings } from "./profile-settings.js";
import type { AntigravityPlainMcpSyncHooks, AntigravityAcpMcpServer } from "./plain-mcp-sync.js";
import {
  AntigravityZcodeSyncBridge,
  type AntigravityZcodeSyncSource,
} from "./zcode-sync-bridge.js";
import {
  buildAntigravitySystemPromptAppend,
  withAntigravitySessionMeta,
} from "./system-prompt-append.js";
import { filterAntigravityMcpServers } from "./tool-boundary.js";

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
  readonly mcpReadinessTimeoutMs?: number;
  readonly createProcessManager?: (
    options: AntigravityAcpProcessManagerOptions,
  ) => AntigravityAcpProcessManager;
}

interface ActiveTurnTranslator {
  handleNotification(method: string, params: unknown): Promise<void>;
  handleServerRequest(method: string, params: unknown, mode: CollaborationMode): Promise<unknown>;
  finalize(): Promise<{
    response: string;
    toolCallCount: number;
    usage?: import("@zcode/contracts").ModelUsage;
  }>;
  queue: Promise<void>;
  mode: CollaborationMode;
}

interface AntigravitySessionState {
  profileId: string;
  profileDir: string;
  manager?: AntigravityAcpProcessManager;
  acpSessionId?: string;
  configOptions: unknown[];
  lastModelId?: string;
  lastReasoningLevel?: string;
  activeTurn?: ActiveTurnTranslator;
  idleTimer?: ReturnType<typeof setTimeout>;
  lastUsedAt: number;
  syncBridge?: AntigravityZcodeSyncBridge;
  syncedMcpServers?: readonly AntigravityAcpMcpServer[];
  mcpSignature?: string;
}

export class AntigravityAcpTurnExecutor implements ExternalTurnExecutorPort {
  readonly options: AntigravityAcpTurnExecutorOptions;
  readonly #sessions = new Map<string, AntigravitySessionState>();

  constructor(options: AntigravityAcpTurnExecutorOptions) {
    this.options = options;
  }

  supportsSelection(selection: ModelSelection): boolean {
    const config = this.options.providerRegistry
      .getProvider?.(selection.providerId)
      ?.config;
    return config?.api?.type === "antigravity-acp";
  }

  async executeTurn(request: ExternalTurnExecutionRequest): Promise<ExternalTurnExecutionResult> {
    const resolved = this.#resolveAntigravityProvider(request.selection);
    const state = this.#sessionStateFor(request.sessionId, resolved.profileId, resolved.profileDir);
    if (state.idleTimer) {
      clearTimeout(state.idleTimer);
      state.idleTimer = undefined;
    }
    state.lastUsedAt = Date.now();
    const reusedLiveProcess = state.manager?.alive === true;
    const manager = await this.#ensureProcess(state, request, resolved.authMethod);
    if (reusedLiveProcess) {
      await this.#syncSessionResources(state, request, true);
    }
    const initialize = await manager.initialize();
    const acpSessionId = await this.#ensureAcpSession(
      manager,
      state,
      initialize,
      request,
    );
    await this.#applyConfigOptions(manager, state, acpSessionId, request.selection);

    const translator = createAntigravityAcpEventTranslator({
      host: request.host,
      modelId: request.selection.modelId,
      modelProviderId: request.selection.providerId,
      planEnabled: request.planEnabled === true,
    });
    const activeTurn: ActiveTurnTranslator = {
      finalize: translator.finalize,
      handleNotification: translator.handleNotification,
      handleServerRequest: translator.handleServerRequest,
      mode: request.mode,
      queue: Promise.resolve(),
    };
    const enqueue = (task: () => Promise<void>) => {
      activeTurn.queue = activeTurn.queue.then(task).catch((error: unknown) => {
        this.options.logger?.warn("Antigravity ACP notification processing failed", {
          errorMessage: error instanceof Error ? error.message : String(error),
          event: "antigravity.acp.notification.failed",
          module: "adapters.antigravity",
          sessionId: String(request.sessionId),
        });
      });
    };
    state.activeTurn = activeTurn;
    manager.setHandlersForTurn({
      onNotification: (method, params) => {
        enqueue(() => activeTurn.handleNotification(method, params));
      },
      onServerRequest: async (method, params) => {
        if (!state.activeTurn) {
          throw new Error(`No active Antigravity turn for ${method}`);
        }
        return await activeTurn.handleServerRequest(method, params, activeTurn.mode);
      },
    });

    try {
      const watermark = readAntigravitySessionStepWatermark(resolved.profileDir, acpSessionId);
      await this.options.hooks?.onTurnBeforePrompt?.({
        acpSessionId,
        manager,
        profileDir: resolved.profileDir,
        request,
      });
      if (state.syncBridge) {
        await state.syncBridge.waitForMcpReady({
          signal: request.abortSignal,
          timeoutMs: this.options.mcpReadinessTimeoutMs ?? 10_000,
        });
      }
      const promptPromise = manager.prompt({
        prompt: [{ text: request.input, type: "text" }],
        sessionId: acpSessionId,
      });
      const outcome = await runAntigravityPromptWithCancel({
        abortSignal: request.abortSignal,
        manager,
        promptPromise,
        sessionId: acpSessionId,
        settleTimeoutMs:
          this.options.cancelSettleTimeoutMs ?? ANTIGRAVITY_CANCEL_SETTLE_TIMEOUT_MS,
        terminateProcessTree: async () => {
          this.#discardSessionProcess(state);
          await manager.terminate();
        },
      });
      if (outcome.outcome === "cancelled") {
        enqueue(() => Promise.resolve());
        await activeTurn.queue;
        try {
          await translator.finalize();
        } catch {
          // 取消时收口部分内容失败不覆盖取消语义。
        }
        if (outcome.settle === "recycled" || outcome.stopReason !== "cancelled") {
          this.#discardSessionProcess(state);
          if (manager.alive) await manager.terminate();
        }
        throw createCoreError(CoreErrorType.TurnCancelled, "Antigravity turn was cancelled.", {
          recoverable: true,
        });
      }
      const promptResult = asRecord(outcome.result);
      const stopReason = typeof promptResult?.stopReason === "string" ? promptResult.stopReason : "end_turn";
      await activeTurn.queue;
      const finalized = await translator.finalize();
      const risk = inspectAntigravityTurnSteps({
        acpSessionId,
        now: new Date(),
        profileDir: resolved.profileDir,
        sinceStepIndex: watermark,
      });
      if (risk) {
        if (risk.kind === "invalid_thinking_signature") {
          state.acpSessionId = undefined;
          state.configOptions = [];
          state.lastModelId = undefined;
          state.lastReasoningLevel = undefined;
          this.#discardSessionProcess(state);
        }
        throw createCoreError(CoreErrorType.ModelError, risk.message, {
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
      if (stopReason === "refusal") {
        throw createCoreError(CoreErrorType.ModelError, "Antigravity stopped this turn with a refusal.", {
          context: {
            providerCode: "REFUSAL",
            reason: "REFUSAL",
            retryable: false,
            source: "provider",
          },
          recoverable: true,
          retryable: false,
        });
      }
      const result: ExternalTurnExecutionResult = {
        response: finalized.response,
        stopReason,
        toolCallCount: finalized.toolCallCount,
        ...(finalized.usage ? { usage: finalized.usage } : {}),
      };
      await this.options.hooks?.onTurnAfterPrompt?.({
        acpSessionId,
        profileDir: resolved.profileDir,
        request,
        result,
      });
      return result;
    } catch (error) {
      if (!manager.alive) {
        this.#discardSessionProcess(state);
      }
      if (request.abortSignal.aborted) {
        throw createCoreError(CoreErrorType.TurnCancelled, "Antigravity turn was cancelled.", {
          cause: error instanceof Error ? error : undefined,
          recoverable: true,
        });
      }
      throw error;
    } finally {
      if (state.activeTurn === activeTurn) state.activeTurn = undefined;
      manager.clearHandlersForTurn?.();
      this.#scheduleIdleEviction(request.sessionId, state);
    }
  }

  async closeSession(sessionId: SessionId): Promise<void> {
    const state = this.#sessions.get(String(sessionId));
    if (!state) return;
    if (state.idleTimer) clearTimeout(state.idleTimer);
    this.#sessions.delete(String(sessionId));
    const manager = state.manager;
    this.#discardSessionProcess(state);
    await Promise.all([
      manager?.terminate(),
      state.syncBridge?.dispose().catch(() => undefined),
    ]);
  }

  async close(): Promise<void> {
    const states = [...this.#sessions.values()];
    this.#sessions.clear();
    for (const state of states) {
      if (state.idleTimer) clearTimeout(state.idleTimer);
    }
    const managers = states.flatMap((state) => (state.manager ? [state.manager] : []));
    for (const state of states) this.#discardSessionProcess(state);
    await Promise.all([
      ...managers.map((manager) => manager.terminate().catch(() => undefined)),
      ...states.map((state) => state.syncBridge?.dispose().catch(() => undefined)),
    ]);
  }

  #scheduleIdleEviction(sessionId: SessionId, state: AntigravitySessionState): void {
    const idleTimeoutMs = this.options.idleTimeoutMs;
    if (!idleTimeoutMs || idleTimeoutMs <= 0) return;
    if (state.idleTimer) clearTimeout(state.idleTimer);
    state.idleTimer = setTimeout(() => {
      if (state.activeTurn) return;
      if (Date.now() - state.lastUsedAt < idleTimeoutMs) return;
      void this.closeSession(sessionId).catch(() => undefined);
    }, idleTimeoutMs);
    state.idleTimer.unref?.();
  }

  #resolveAntigravityProvider(selection: ModelSelection): {
    profileId: string;
    profileDir: string;
    authMethod: AntigravityProfileAuthMethod;
  } {
    const provider = this.options.providerRegistry.getProvider?.(selection.providerId);
    const config = provider?.config;
    if (config?.api?.type !== "antigravity-acp") {
      throw createCoreError(
        CoreErrorType.ConfigurationError,
        `Provider ${selection.providerId} is not configured for antigravity-acp.`,
        { recoverable: true },
      );
    }
    const access = config.access;
    if (access?.type !== "antigravity-profile" || !access.profileId?.trim()) {
      throw createCoreError(
        CoreErrorType.ConfigurationError,
        `Provider ${selection.providerId} is missing an Antigravity profile.`,
        { recoverable: true },
      );
    }
    const profileId = access.profileId.trim();
    const authMethod = normalizeAuthMethod(access.authMethod);
    return {
      authMethod,
      profileDir: resolveAntigravityProfileDir(this.options.zcodeHome, profileId),
      profileId,
    };
  }

  #sessionStateFor(sessionId: SessionId, profileId: string, profileDir: string) {
    const key = String(sessionId);
    const existing = this.#sessions.get(key);
    if (existing && existing.profileId === profileId) return existing;
    if (existing) {
      this.#discardSessionProcess(existing);
      void existing.manager?.terminate().catch(() => undefined);
      void existing.syncBridge?.dispose().catch(() => undefined);
    }
    const state: AntigravitySessionState = {
      acpSessionId: undefined,
      configOptions: [],
      lastModelId: undefined,
      lastReasoningLevel: undefined,
      lastUsedAt: Date.now(),
      manager: undefined,
      profileDir,
      profileId,
    };
    this.#sessions.set(key, state);
    return state;
  }

  async #ensureProcess(
    state: AntigravitySessionState,
    request: ExternalTurnExecutionRequest,
    authMethod: AntigravityProfileAuthMethod,
  ): Promise<AntigravityAcpProcessManager> {
    if (state.manager?.alive) return state.manager;
    this.#discardSessionProcess(state);
    await this.#prepareProfileEnvironment(state);
    await this.#syncSessionResources(state, request, false);
    const managerOptions: AntigravityAcpProcessManagerOptions = {
      authMethod,
      baseEnv: this.options.baseEnv ?? process.env,
      clientVersion: this.options.clientVersion ?? ANTIGRAVITY_ZCODE_CLIENT_VERSION,
      cwd: request.workingDirectory,
      ...(this.options.discoverExecutable
        ? { discoverExecutable: this.options.discoverExecutable }
        : {}),
      ...(this.options.executablePath ? { executablePath: this.options.executablePath } : {}),
      ...(this.options.logger ? { logger: this.options.logger } : {}),
      managedEnv: this.options.managedEnv,
      platform: this.options.platform,
      profileDir: state.profileDir,
      profileId: state.profileId,
      requestTimeoutMs: this.options.requestTimeoutMs,
      zcodeHome: this.options.zcodeHome,
    };
    const manager =
      this.options.createProcessManager?.(managerOptions) ??
      new AntigravityAcpProcessManager(managerOptions);
    state.manager = manager;
    state.acpSessionId = undefined;
    state.configOptions = [];
    state.lastModelId = undefined;
    state.lastReasoningLevel = undefined;
    return manager;
  }

  async #prepareProfileEnvironment(state: AntigravitySessionState): Promise<void> {
    const baseEnv = this.options.baseEnv ?? process.env;
    const platform = this.options.platform ?? process.platform;
    await prepareAntigravityProfileEnvironment({
      env: baseEnv,
      profileDir: state.profileDir,
    });
    await ensureAntigravityProfileSettings(state.profileDir);
    const composer = new AntigravityProfileHooksComposer(state.profileDir);
    await registerAntigravityBuiltinGuardrailHook({
      composer,
      platform,
      profileDir: state.profileDir,
    });
    await this.options.hooks?.onProfilePrepared?.({
      composer,
      profileDir: state.profileDir,
      profileId: state.profileId,
    });
  }

  async #syncSessionResources(
    state: AntigravitySessionState,
    request: ExternalTurnExecutionRequest,
    invalidateSessionOnMcpChange: boolean,
  ): Promise<void> {
    if (!this.options.syncSource) return;
    if (!state.syncBridge) {
      state.syncBridge = new AntigravityZcodeSyncBridge({
        hooks: this.options.mcpSyncHooks,
        logger: this.options.logger,
        profileDir: state.profileDir,
        source: this.options.syncSource,
      });
    }
    const result = await state.syncBridge.sync({
      signal: request.abortSignal,
      workingDirectory: request.workingDirectory,
    });
    state.syncedMcpServers = result.mcpServers;
    if (
      state.mcpSignature !== undefined &&
      state.mcpSignature !== result.mcpSignature &&
      invalidateSessionOnMcpChange
    ) {
      state.acpSessionId = undefined;
      state.configOptions = [];
      state.lastModelId = undefined;
      state.lastReasoningLevel = undefined;
    }
    state.mcpSignature = result.mcpSignature;
  }

  async #ensureAcpSession(
    manager: AntigravityAcpProcessManager,
    state: AntigravitySessionState,
    initialize: AntigravityAcpInitializeInfo,
    request: ExternalTurnExecutionRequest,
  ): Promise<string> {
    if (state.acpSessionId) return state.acpSessionId;
    const platform = this.options.platform ?? process.platform;
    const hookMcpServers =
      (await this.options.hooks?.resolveMcpServers?.({
        selection: request.selection,
        workingDirectory: request.workingDirectory,
      })) ?? [];
    const mcpServers = filterAntigravityMcpServers([
      ...(state.syncedMcpServers ?? []),
      ...hookMcpServers,
    ]);
    const collaborationMode =
      request.planEnabled || request.mode === "plan" ? "plan" : request.mode;
    const hostSystemPromptAppend = await buildAntigravitySystemPromptAppend({
      collaborationMode,
      env: this.options.baseEnv ?? process.env,
      genUiOutputDirectory: this.options.genUiOutputDirectory,
      platform,
      workingDirectory: request.workingDirectory,
      workspaceRoot: request.workspaceRoot,
    });
    const customSystemPromptAppend = this.options.hooks?.buildSystemPromptAppend?.({
      mode: request.mode,
      platform,
      selection: request.selection,
      workingDirectory: request.workingDirectory,
      workspaceRoot: request.workspaceRoot,
    });
    const systemPromptAppend = [hostSystemPromptAppend, customSystemPromptAppend?.trim()]
      .filter((value): value is string => Boolean(value && value.trim()))
      .join("\n\n");
    const params = withAntigravitySessionMeta(
      {
        cwd: request.workingDirectory,
        mcpServers,
      },
      initialize.raw,
      systemPromptAppend,
    );
    let result: Record<string, unknown>;
    try {
      result = await manager.newSession(params);
    } catch (error) {
      if (!isAntigravityAuthRequiredError(error)) throw error;
      await manager.authenticate();
      result = await manager.newSession(params);
    }
    const acpSessionId = typeof result.sessionId === "string" ? result.sessionId.trim() : "";
    if (!acpSessionId) {
      throw new Error("Antigravity ACP session/new did not return a sessionId");
    }
    state.acpSessionId = acpSessionId;
    state.configOptions = Array.isArray(result.configOptions) ? result.configOptions : [];
    state.lastModelId = undefined;
    state.lastReasoningLevel = undefined;
    return acpSessionId;
  }

  async #applyConfigOptions(
    manager: AntigravityAcpProcessManager,
    state: AntigravitySessionState,
    acpSessionId: string,
    selection: ModelSelection,
  ): Promise<void> {
    if (state.lastModelId !== selection.modelId) {
      const modelConfigId = findConfigOptionId(state.configOptions, ["model"], "model");
      await manager.setConfigOption({
        configId: modelConfigId,
        sessionId: acpSessionId,
        value: selection.modelId,
      });
      state.lastModelId = selection.modelId;
    }
    const reasoningLevel = selection.options?.reasoningLevel;
    if (reasoningLevel && state.lastReasoningLevel !== reasoningLevel) {
      const reasoningConfigId = findConfigOptionId(
        state.configOptions,
        ["thought_level", "thought", "reasoning", "effort", "thinking"],
        "thought_level",
      );
      await manager.setConfigOption({
        configId: reasoningConfigId,
        sessionId: acpSessionId,
        value: reasoningLevel,
      });
      state.lastReasoningLevel = reasoningLevel;
    }
  }

  #discardSessionProcess(state: AntigravitySessionState): void {
    state.manager = undefined;
    state.acpSessionId = undefined;
    state.configOptions = [];
    state.lastModelId = undefined;
    state.lastReasoningLevel = undefined;
  }
}

function normalizeAuthMethod(value: string | undefined): AntigravityProfileAuthMethod {
  return value === "oauth-business" ||
    value === "gemini-api-key" ||
    value === "agent-platform" ||
    value === "oauth-personal"
    ? value
    : "oauth-personal";
}

function findConfigOptionId(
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

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
