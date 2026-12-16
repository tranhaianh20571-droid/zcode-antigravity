import {
  CoreErrorType,
  createCoreError,
  type CollaborationMode,
  type ExternalTurnExecutionRequest,
  type ExternalTurnExecutionResult,
  type ExternalTurnExecutorPort,
  type ExternalTurnHost,
  type ExternalTurnBindingInvalidationOptions,
  type MessageWithParts,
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
import { createAntigravityAcpEventTranslator } from "./acp-event-translator.js";
import {
  inspectAntigravityTurnSteps,
  readAntigravitySessionStepWatermark,
} from "./acp-sqlite-inspector.js";
import { registerAntigravityBuiltinGuardrailHook } from "./builtin-guardrail-hook.js";
import { AntigravityProfileHooksComposer } from "./profile-hooks-composer.js";
import { prepareAntigravityProfileEnvironment } from "./profile-isolation.js";
import { ensureAntigravityProfileSettings } from "./profile-settings.js";
import type { AntigravityAcpMcpServer } from "./plain-mcp-sync.js";
import type { AntigravityUiPluginMcpProxy } from "./ui-plugin-mcp-proxy.js";
import { AntigravityZcodeSyncBridge } from "./zcode-sync-bridge.js";
import {
  buildAntigravitySystemPromptAppend,
  withAntigravitySessionMeta,
} from "./system-prompt-append.js";
import { filterAntigravityMcpServers } from "./tool-boundary.js";
import {
  AntigravitySessionBindingsStore,
  type AntigravitySessionBinding,
  type AntigravitySessionEntryStorage,
} from "./acp-session-bindings.js";
import {
  buildBudgetedHandoff,
  composeHandoffPrompt,
  isSlashCommandPrompt,
  type BuildHandoffResult,
} from "./handoff-builder.js";
import {
  appendAntigravityUiModelContextPrompt,
  applyAntigravityConfigOptions,
  asRecord,
  createAntigravityUiPluginMcpSyncHooks,
  createAntigravityUiPluginProxyRuntime,
  dispatchAntigravityUiPluginPanelEvent,
  hasUnsyncedCanonicalMessages,
  hostSessionEntryStorage,
  nodeLogWarn,
  normalizeAuthMethod,
  persistAntigravityHandoffIndex,
  persistSyncedAntigravityBinding,
  resolveHandoffMode,
  type AntigravityAcpTurnExecutorHooks,
  type AntigravityAcpTurnExecutorOptions,
  type AntigravityProviderLike,
  type AntigravityProviderRegistrySource,
  type AntigravityUiPluginProxyRuntime,
  type EnsureAcpSessionOutcome,
} from "./acp-turn-executor-helpers.js";

export type {
  AntigravityAcpTurnExecutorHooks,
  AntigravityAcpTurnExecutorOptions,
  AntigravityProviderLike,
  AntigravityProviderRegistrySource,
};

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
  activeHost?: ExternalTurnHost;
  panelEventQueue?: Promise<void>;
  idleTimer?: ReturnType<typeof setTimeout>;
  lastUsedAt: number;
  syncBridge?: AntigravityZcodeSyncBridge;
  syncedMcpServers?: readonly AntigravityAcpMcpServer[];
  mcpSignature?: string;
}

export class AntigravityAcpTurnExecutor implements ExternalTurnExecutorPort {
  readonly options: AntigravityAcpTurnExecutorOptions;
  readonly #sessions = new Map<string, AntigravitySessionState>();
  readonly #sessionStores = new Map<string, AntigravitySessionBindingsStore>();
  readonly #uiPluginRuntime: AntigravityUiPluginProxyRuntime;
  #sharedStore?: AntigravitySessionBindingsStore;

  constructor(options: AntigravityAcpTurnExecutorOptions) {
    this.options = options;
    this.#uiPluginRuntime = createAntigravityUiPluginProxyRuntime(options, (event) =>
      dispatchAntigravityUiPluginPanelEvent(event, this.options, this.#sessions.get(event.sessionId)),
    );
  }

  /** Ticket 08: live loopback MCP proxy backing proxied UI plugin servers for this executor. */
  get uiPluginMcpProxy(): AntigravityUiPluginMcpProxy | undefined {
    return this.#uiPluginRuntime.proxy;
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
    const bindings = this.#bindingStore(request.sessionId, request.host);
    const existingBinding = await bindings.get(request.sessionId, resolved.profileId);
    const canonicalBefore = (await request.host.readCanonicalMessages?.()) ?? [];
    const sessionOutcome = await this.#ensureAcpSession(
      manager,
      state,
      initialize,
      request,
      resolved,
      existingBinding,
      canonicalBefore,
    );
    const acpSessionId = sessionOutcome.acpSessionId;
    // 同账号切模型/思考档位：原地调用 session/set_config_option，不重启进程、不丢 ACP 会话；
    // 调用失败直接向上抛错，当前 live session 在 catch 中因 manager.alive 保持不被销毁。
    await this.#applyConfigOptions(manager, state, acpSessionId, request.selection);

    const handoffMode = resolveHandoffMode(sessionOutcome.mode, existingBinding);
    const exclusion = request.userMessageId ? [String(request.userMessageId)] : [];
    const slashPrompt = isSlashCommandPrompt(request.input);
    let deferredHandoff = false;
    let handoff: BuildHandoffResult | undefined;
    if (handoffMode !== "none") {
      const result = buildBudgetedHandoff(canonicalBefore, {
        sessionId: request.sessionId,
        mode: handoffMode,
        ...(handoffMode === "delta" && existingBinding?.lastSyncedMessageId
          ? { lastSyncedMessageId: existingBinding.lastSyncedMessageId }
          : {}),
        excludeMessageIds: exclusion,
      });
      const hasPendingHistory =
        result.includedEntryIds.length > 0 || result.omittedEntryIds.length > 0;
      if (hasPendingHistory) {
        if (slashPrompt) {
          // 当前输入是斜杠命令：延迟注入 Handoff，避免破坏 agy 的原生命令解析。
          deferredHandoff = true;
        } else {
          handoff = result;
          await this.#persistHandoffIndex(request, result.entries);
        }
      }
    }
    const promptText = handoff ? composeHandoffPrompt(handoff.text, request.input) : request.input;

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
    state.activeHost = request.host;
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
      // Ticket 08：画布侧 updateModelContext 队列在下一次 Antigravity 回合开始时注入 prompt 尾块并消费。
      const effectivePromptText = appendAntigravityUiModelContextPrompt(promptText, this.#uiPluginRuntime.proxy, String(request.sessionId));
      const promptPromise = manager.prompt({
        prompt: [{ text: effectivePromptText, type: "text" }],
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
          await bindings.invalidate(request.sessionId, risk.code, {
            profileId: resolved.profileId,
          });
          await manager.terminate().catch(() => undefined);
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
      const canonicalAfter = (await request.host.readCanonicalMessages?.()) ?? canonicalBefore;
      await this.#persistSyncedBinding({
        bindings,
        request,
        profileId: resolved.profileId,
        acpSessionId,
        sessionMode: sessionOutcome.mode,
        existingBinding,
        deferredHandoff,
        canonicalAfter,
      });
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
      if (state.activeHost === request.host) state.activeHost = undefined;
      manager.clearHandlersForTurn?.();
      this.#scheduleIdleEviction(request.sessionId, state);
    }
  }

  /**
   * 作废 ZCode 会话的所有/Antigravity profile 绑定并清理 live 进程，下一轮重新从规范历史
   * session/new + 完整 Handoff 重建；用于编辑、重试、撤回、压缩与签名损坏。
   */
  async invalidateSessionBindings(
    sessionId: SessionId,
    reason: string,
    options?: ExternalTurnBindingInvalidationOptions,
  ): Promise<void> {
    const store = this.#bindingStore(sessionId);
    const result = await store.invalidate(sessionId, reason, {
      ...(options?.rewindTargetMessageId
        ? { rewindTargetMessageId: String(options.rewindTargetMessageId) }
        : {}),
    });
    const state = this.#sessions.get(String(sessionId));
    if (state) {
      if (state.idleTimer) {
        clearTimeout(state.idleTimer);
        state.idleTimer = undefined;
      }
      const manager = state.manager;
      this.#discardSessionProcess(state);
      nodeLogWarn(this.options.logger, "Antigravity session bindings invalidated", {
        event: "antigravity.bindings.invalidated",
        module: "adapters.antigravity",
        profileId: state.profileId,
        reason,
        sessionId: String(sessionId),
        changedProfiles: result.bindings.size,
      });
      await manager?.terminate().catch(() => undefined);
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
      this.#uiPluginRuntime.proxy?.releaseSession(String(sessionId)).catch(() => undefined),
      state.panelEventQueue?.catch(() => undefined),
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
    this.#uiPluginRuntime.unsubscribe?.();
    await Promise.all([
      ...managers.map((manager) => manager.terminate().catch(() => undefined)),
      ...states.map((state) => state.syncBridge?.dispose().catch(() => undefined)),
      ...states.map((state) => state.panelEventQueue?.catch(() => undefined)),
      this.#uiPluginRuntime.ownedProxy?.close().catch(() => undefined),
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

  #bindingStore(sessionId: SessionId, host?: ExternalTurnHost): AntigravitySessionBindingsStore {
    if (this.options.sessionEntryStore) {
      this.#sharedStore ??= new AntigravitySessionBindingsStore(this.options.sessionEntryStore);
      return this.#sharedStore;
    }
    const key = String(sessionId);
    const hostStorage = host ? hostSessionEntryStorage(host) : undefined;
    const existing = this.#sessionStores.get(key);
    if (existing && (!hostStorage || existing.hasStorage)) return existing;
    const store = new AntigravitySessionBindingsStore(hostStorage);
    this.#sessionStores.set(key, store);
    return store;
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
        hooks: createAntigravityUiPluginMcpSyncHooks(
          this.options,
          this.#uiPluginRuntime.proxy,
          String(request.sessionId),
        ),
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
    resolved: {
      profileId: string;
      profileDir: string;
      authMethod: AntigravityProfileAuthMethod;
    },
    existingBinding: AntigravitySessionBinding | undefined,
    canonicalBefore: readonly MessageWithParts[],
  ): Promise<EnsureAcpSessionOutcome> {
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
    const baseParams = withAntigravitySessionMeta(
      {
        cwd: request.workingDirectory,
        mcpServers,
      },
      initialize.raw,
      systemPromptAppend,
    );

    let attemptedResume = false;
    if (state.acpSessionId) {
      // 同一 Antigravity 账号在原生模型回合之后返回：规范历史存在 lastSynced 之后的增量，
      // 必须走 session/resume + Delta Handoff；同账号连续切模型/档位则保持原地 set_config_option。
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
        return { acpSessionId: state.acpSessionId, mode: "reused-live" };
      }
      attemptedResume = true;
      const resumed = await this.#tryResumeSession(
        manager,
        state,
        baseParams,
        liveStoredSessionId,
        resolved.profileId,
        request.sessionId,
      );
      if (resumed) return resumed;
      state.acpSessionId = undefined;
      state.configOptions = [];
      state.lastModelId = undefined;
      state.lastReasoningLevel = undefined;
    }

    const resumable = existingBinding?.acpSessionId && !existingBinding.broken;
    if (!attemptedResume && resumable && existingBinding?.acpSessionId) {
      attemptedResume = true;
      const resumed = await this.#tryResumeSession(
        manager,
        state,
        baseParams,
        existingBinding.acpSessionId,
        resolved.profileId,
        request.sessionId,
      );
      if (resumed) return resumed;
    }

    const result = await this.#requestWithAuthRecovery(manager, "session/new", () =>
      manager.newSession(baseParams),
    );
    const acpSessionId = typeof result.sessionId === "string" ? result.sessionId.trim() : "";
    if (!acpSessionId) {
      throw new Error("Antigravity ACP session/new did not return a sessionId");
    }
    state.acpSessionId = acpSessionId;
    state.configOptions = Array.isArray(result.configOptions) ? result.configOptions : [];
    state.lastModelId = undefined;
    state.lastReasoningLevel = undefined;
    return { acpSessionId, mode: "created" };
  }

  async #tryResumeSession(
    manager: AntigravityAcpProcessManager,
    state: AntigravitySessionState,
    baseParams: Record<string, unknown>,
    storedSessionId: string,
    profileId: string,
    sessionId: SessionId,
  ): Promise<EnsureAcpSessionOutcome | undefined> {
    const resumeParams: Record<string, unknown> = {
      ...baseParams,
      sessionId: storedSessionId,
    };
    try {
      const result = await this.#requestWithAuthRecovery(manager, "session/resume", () =>
        manager.resumeSession(resumeParams),
      );
      const acpSessionId =
        typeof result.sessionId === "string" && result.sessionId.trim()
          ? result.sessionId.trim()
          : storedSessionId;
      state.acpSessionId = acpSessionId;
      state.configOptions = Array.isArray(result.configOptions) ? result.configOptions : [];
      state.lastModelId = undefined;
      state.lastReasoningLevel = undefined;
      return { acpSessionId, mode: "resumed" };
    } catch (error) {
      // session/resume 失败或不支持：清理状态并回退到全新 session/new + 完整 Handoff。
      this.options.logger?.warn(
        "Antigravity session/resume failed; rebuilding from canonical history",
        {
          errorMessage: error instanceof Error ? error.message : String(error),
          event: "antigravity.acp.session_resume.fallback",
          module: "adapters.antigravity",
          profileId,
          sessionId: String(sessionId),
        },
      );
      return undefined;
    }
  }

  async #requestWithAuthRecovery<T>(
    manager: AntigravityAcpProcessManager,
    _kind: string,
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

  async #applyConfigOptions(
    manager: AntigravityAcpProcessManager,
    state: AntigravitySessionState,
    acpSessionId: string,
    selection: ModelSelection,
  ): Promise<void> {
    await applyAntigravityConfigOptions(manager, state, acpSessionId, selection);
  }

  async #persistSyncedBinding(input: {
    bindings: AntigravitySessionBindingsStore;
    request: ExternalTurnExecutionRequest;
    profileId: string;
    acpSessionId: string;
    sessionMode: EnsureAcpSessionOutcome["mode"];
    existingBinding: AntigravitySessionBinding | undefined;
    deferredHandoff: boolean;
    canonicalAfter: readonly MessageWithParts[];
  }): Promise<void> {
    await persistSyncedAntigravityBinding(input);
  }

  async #persistHandoffIndex(
    request: ExternalTurnExecutionRequest,
    entries: BuildHandoffResult["entries"],
  ): Promise<void> {
    await persistAntigravityHandoffIndex({
      entries,
      logger: this.options.logger,
      request,
      storage: this.#entryStorage(request),
    });
  }

  #entryStorage(
    request: ExternalTurnExecutionRequest,
  ): AntigravitySessionEntryStorage | undefined {
    if (this.options.sessionEntryStore) return this.options.sessionEntryStore;
    return hostSessionEntryStorage(request.host);
  }

  #discardSessionProcess(state: AntigravitySessionState): void {
    state.manager = undefined;
    state.acpSessionId = undefined;
    state.configOptions = [];
    state.lastModelId = undefined;
    state.lastReasoningLevel = undefined;
  }
}
