import {
  CoreErrorType,
  createCoreError,
  type CollaborationMode,
  type ExternalTurnExecutionRequest,
  type ExternalTurnExecutionResult,
  type ExternalTurnExecutorPort,
  type ExternalTurnHost,
  type ExternalTurnBindingInvalidationOptions,
  type ExternalTurnSteerResult,
  type ExternalTurnDocEditHost,
  type ExternalTurnWorkerHost,
  type ModelSelection,
  type SessionId,
} from "@zcode/contracts";
import type { AntigravityProfileAuthMethod } from "@zcode/provider";
import { ANTIGRAVITY_ZCODE_CLIENT_VERSION } from "@zcode/provider-node";
import type { AntigravityAcpProcessManagerOptions } from "./acp-process-manager.js";
import { AntigravityAcpProcessManager } from "./acp-process-manager.js";
import { AntigravityProcessPoolController } from "./acp-process-pool.js";
import {
  AntigravityClaudeMemRuntime,
  applyAntigravitySmartRulesToPrompt,
  completeAntigravityClaudeMemTurn,
  createAntigravityToolCaptureCollector,
  resolveAntigravityClaudeMemTurnContext,
} from "./antigravity-claude-mem.js";
import { resolveAntigravityProvider } from "./antigravity-provider-selection.js";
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
import { syncClaudeMemIntegrationIfConfigured } from "./claude-mem-sync.js";
import { prepareAntigravityProfileEnvironment } from "./profile-isolation.js";
import { ensureAntigravityProfileSettings } from "./profile-settings.js";
import type { AntigravityAcpMcpServer } from "./plain-mcp-sync.js";
import type { AntigravityUiPluginMcpProxy } from "./ui-plugin-mcp-proxy.js";
import { AntigravityZcodeSyncBridge } from "./zcode-sync-bridge.js";
import { ensureAntigravityZcodeHostServer } from "./acp-turn-executor-zcode-host.js";
import type { ZcodeHostMcpServerHandle } from "./zcode-host-mcp-server.js";
import {
  AntigravitySessionBindingsStore,
  type AntigravitySessionEntryStorage,
} from "./acp-session-bindings.js";
import {
  buildBudgetedHandoff,
  composeHandoffPrompt,
  isSlashCommandPrompt,
  type BuildHandoffResult,
} from "./handoff-builder.js";
import type { AntigravityChildWorkProjector } from "./child-work-projector.js";
import {
  AntigravityPromptSteeringStateMachine,
  delayWithAbort,
  waitForPromisesOrAbort,
} from "./prompt-steering.js";
import {
  appendAntigravityUiModelContextPrompt,
  applyAntigravityConfigOptions,
  asRecord,
  createAntigravityChildWorkController,
  createAntigravityRiskCoreError,
  createAntigravitySteerInputHandler,
  createAntigravityUiPluginMcpSyncHooks,
  createAntigravityUiPluginProxyRuntime,
  dispatchAntigravityUiPluginPanelEvent,
  ensureAntigravityAcpSession,
  hostSessionEntryStorage,
  nodeLogWarn,
  persistAntigravityHandoffIndex,
  persistSyncedAntigravityBinding,
  resolveAntigravityManagedEnv,
  resolveHandoffMode,
  type AntigravityAcpTurnExecutorHooks,
  type AntigravityAcpTurnExecutorOptions,
  type AntigravityHostCapabilitiesSnapshot,
  type AntigravityProviderLike,
  type AntigravityProviderRegistrySource,
  type AntigravityUiPluginProxyRuntime,
} from "./acp-turn-executor-helpers.js";

export type {
  AntigravityAcpTurnExecutorHooks,
  AntigravityAcpTurnExecutorOptions,
  AntigravityHostCapabilitiesSnapshot,
  AntigravityProviderLike,
  AntigravityProviderRegistrySource,
};

interface ActiveTurnTranslator {
  readonly translator: ReturnType<typeof createAntigravityAcpEventTranslator>;
  readonly projector: AntigravityChildWorkProjector;
  readonly steering: AntigravityPromptSteeringStateMachine;
  readonly pendingSteerPrompts: Set<Promise<unknown>>;
  readonly manager: AntigravityAcpProcessManager;
  readonly acpSessionId: string;
  readonly request: ExternalTurnExecutionRequest;
  backgroundAborted: boolean;
  steerInput(input: string): Promise<ExternalTurnSteerResult>;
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
  /** 该 ZCode 会话是否有任一回合通过统一记忆门控（关闭时决定是否发送 session-end）。 */
  claudeMemGated?: boolean;
  configOptions: unknown[];
  lastModelId?: string;
  lastReasoningLevel?: string;
  activeTurn?: ActiveTurnTranslator;
  activeHost?: ExternalTurnHost;
  /** 跨 turn 保留最近一轮注入的 Core Worker 桥接宿主，供空闲回收 pinned 判定与 zcode-host 工具调用。 */
  workerHost?: ExternalTurnWorkerHost;
  docEditHost?: ExternalTurnDocEditHost;
  /** 在途的权限确认 / 问答交互数量（> 0 视为 pinned）。 */
  pendingInteractionCount: number;
  panelEventQueue?: Promise<void>;
  idleTimer?: ReturnType<typeof setTimeout>;
  lastUsedAt: number;
  syncBridge?: AntigravityZcodeSyncBridge;
  syncedMcpServers?: readonly AntigravityAcpMcpServer[];
  mcpSignature?: string;
  zcodeHost?: ZcodeHostMcpServerHandle;
  zcodeHostStartPromise?: Promise<ZcodeHostMcpServerHandle>;
}

export class AntigravityAcpTurnExecutor implements ExternalTurnExecutorPort {
  readonly options: AntigravityAcpTurnExecutorOptions;
  readonly #sessions = new Map<string, AntigravitySessionState>();
  readonly #sessionStores = new Map<string, AntigravitySessionBindingsStore>();
  readonly #uiPluginRuntime: AntigravityUiPluginProxyRuntime;
  readonly #claudeMem: AntigravityClaudeMemRuntime;
  readonly #processPool: AntigravityProcessPoolController;
  #sharedStore?: AntigravitySessionBindingsStore;

  constructor(options: AntigravityAcpTurnExecutorOptions) {
    this.options = options;
    this.#claudeMem = new AntigravityClaudeMemRuntime({
      ...(options.claudeMemClient ? { client: options.claudeMemClient } : {}),
      ...(options.claudeMemBridge ? { bridge: options.claudeMemBridge } : {}),
      env: options.baseEnv ?? process.env,
      ...(options.logger ? { logger: options.logger } : {}),
      zcodeHome: options.zcodeHome,
    });
    this.#processPool = new AntigravityProcessPoolController(
      {
        sessions: this.#sessions,
        logger: options.logger,
        getPersistedBinding: (id, pid) =>
          this.#bindingStore(id as SessionId)
            .get(id as SessionId, pid)
            .catch(() => undefined),
        discardSessionProcess: (id) => this.#discardSessionById(id),
      },
      options.processPool,
    );
    this.#uiPluginRuntime = createAntigravityUiPluginProxyRuntime(options, (event) =>
      dispatchAntigravityUiPluginPanelEvent(
        event,
        this.options,
        this.#sessions.get(event.sessionId),
      ),
    );
  }

  /** 宿主标记当前聚焦会话：聚焦会话不被 TTL/LRU 主动回收，至少保活 1 个；传 undefined 取消标记。 */
  setFocusedSession(sessionId: SessionId | string | undefined): void {
    this.#processPool.setFocusedSession(sessionId === undefined ? undefined : String(sessionId));
  }

  /** 进程池维护扫描（TTL 30min + maxWarmProcesses LRU）；定时器、turn 收口与测试共用同一入口。 */
  async runProcessPoolMaintenance(): Promise<void> {
    return this.#processPool.runMaintenance();
  }

  #discardSessionById(sessionId: string): void {
    const state = this.#sessions.get(sessionId);
    if (state) this.#discardSessionProcess(state);
  }

  /** Ticket 08: live loopback MCP proxy backing proxied UI plugin servers for this executor. */
  get uiPluginMcpProxy(): AntigravityUiPluginMcpProxy | undefined {
    return this.#uiPluginRuntime.proxy;
  }

  supportsSelection(selection: ModelSelection): boolean {
    const config = this.options.providerRegistry.getProvider?.(selection.providerId)?.config;
    return config?.api?.type === "antigravity-acp";
  }

  async executeTurn(request: ExternalTurnExecutionRequest): Promise<ExternalTurnExecutionResult> {
    const resolved = resolveAntigravityProvider(this.options, request.selection);
    const state = this.#sessionStateFor(request.sessionId, resolved.profileId, resolved.profileDir);
    await this.#processPool.waitForPendingEviction(String(request.sessionId));
    if (state.idleTimer) {
      clearTimeout(state.idleTimer);
      state.idleTimer = undefined;
    }
    state.lastUsedAt = this.#processPool.now();
    state.workerHost = request.host.workers;
    state.docEditHost = request.host.docEdit;
    const claudeMem = await resolveAntigravityClaudeMemTurnContext(this.#claudeMem, request);
    if (claudeMem) state.claudeMemGated = true;
    const reusedLiveProcess = state.manager?.alive === true;
    const manager = await this.#ensureProcess(state, request, resolved.authMethod);
    if (reusedLiveProcess) {
      await this.#syncSessionResources(state, request, true);
    }
    const initialize = await manager.initialize();
    const sessionEntryStorage = this.#entryStorage(request);
    await ensureAntigravityZcodeHostServer({
      options: this.options,
      sessionId: String(request.sessionId),
      state,
      getWorkerHost: () => state.workerHost,
      getDocEditHost: () => state.docEditHost,
      ...(sessionEntryStorage ? { sessionEntryStorage } : {}),
      ...(claudeMem ? { claudeMem } : {}),
    });
    const bindings = this.#bindingStore(request.sessionId, request.host);
    const existingBinding = await bindings.get(request.sessionId, resolved.profileId);
    const canonicalBefore = (await request.host.readCanonicalMessages?.()) ?? [];
    const sessionOutcome = await ensureAntigravityAcpSession({
      canonicalBefore,
      existingBinding,
      initialize,
      manager,
      options: this.options,
      request,
      resolved,
      state,
      ...(claudeMem ? { claudeMem } : {}),
    });
    const acpSessionId = sessionOutcome.acpSessionId;
    // 同账号切模型/思考档位：原地调用 session/set_config_option，不重启进程、不丢 ACP 会话；
    // 调用失败直接向上抛错，当前 live session 在 catch 中因 manager.alive 保持不被销毁。
    await applyAntigravityConfigOptions(manager, state, acpSessionId, request.selection);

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
          await persistAntigravityHandoffIndex({
            entries: result.entries,
            logger: this.options.logger,
            request,
            storage: this.#entryStorage(request),
          });
        }
      }
    }
    const drainHookContexts = (): readonly string[] =>
      state.syncBridge?.drainAdditionalContexts() ?? [];
    const withHookContexts = (baseText: string): string => {
      const contexts = drainHookContexts();
      if (contexts.length === 0) return baseText;
      return [
        baseText,
        "<hook_additional_context>",
        ...contexts,
        "</hook_additional_context>",
      ].join("\n");
    };
    const promptText = withHookContexts(
      handoff ? composeHandoffPrompt(handoff.text, request.input) : request.input,
    );
    const { pollIntervalMs, projector, runPoll, schedulePoll, stopPolling } =
      createAntigravityChildWorkController({
        acpSessionId,
        options: this.options,
        profileDir: resolved.profileDir,
        request,
      });

    const toolCapture = createAntigravityToolCaptureCollector();
    const translator = createAntigravityAcpEventTranslator({
      host: request.host,
      modelId: request.selection.modelId,
      modelProviderId: request.selection.providerId,
      onToolCallFinalized: toolCapture.onToolCallFinalized,
      resolveChildAttribution: (input) =>
        projector.resolveChildAttribution(input.nativeChildId, input.roleHint),
      subagentProjector: projector,
      ...(state.zcodeHost ? { zcodeHostTools: state.zcodeHost.tools } : {}),
    });
    const steering = new AntigravityPromptSteeringStateMachine({
      supported: initialize.capabilities.supportsPromptSteering === true,
    });
    let activeTurn!: ActiveTurnTranslator;
    const enqueue = (task: () => Promise<void>): Promise<void> => {
      const next = activeTurn.queue.then(task).catch((error: unknown) => {
        this.options.logger?.warn("Antigravity ACP notification processing failed", {
          errorMessage: error instanceof Error ? error.message : String(error),
          event: "antigravity.acp.notification.failed",
          module: "adapters.antigravity",
          sessionId: String(request.sessionId),
        });
      });
      activeTurn.queue = next;
      return next;
    };
    const pendingSteerPrompts = new Set<Promise<unknown>>();
    const steerInput = createAntigravitySteerInputHandler({
      acpSessionId,
      beginSteeringSegment: translator.beginSteeringSegment,
      enqueueBoundary: enqueue,
      initialize,
      logger: this.options.logger,
      manager,
      pendingSteerPrompts,
      sessionId: request.sessionId,
      steering,
    });
    const activeTurnBuilder: ActiveTurnTranslator = {
      acpSessionId,
      backgroundAborted: false,
      finalize: translator.finalize,
      handleNotification: translator.handleNotification,
      handleServerRequest: translator.handleServerRequest,
      manager,
      mode: request.mode,
      pendingSteerPrompts,
      projector,
      queue: Promise.resolve(),
      request,
      steerInput,
      steering,
      translator,
    };
    activeTurn = activeTurnBuilder;
    state.activeTurn = activeTurn;
    state.activeHost = request.host;
    manager.setHandlersForTurn({
      onNotification: (method, params) => {
        state.lastUsedAt = this.#processPool.now();
        void enqueue(() => activeTurn.handleNotification(method, params));
      },
      onServerRequest: async (method, params) => {
        const turn = state.activeTurn;
        if (!turn) throw new Error(`No active Antigravity turn for ${method}`);
        if (method === "session/request_permission") await runPoll();
        // 权限确认 / 问答交互在途期间会话 pinned，进程池绝不回收其 agy.exe。
        const isInteraction = method !== "fs/read_text_file";
        if (isInteraction) state.pendingInteractionCount += 1;
        state.lastUsedAt = this.#processPool.now();
        try {
          return await turn.handleServerRequest(method, params, turn.mode);
        } finally {
          if (isInteraction)
            state.pendingInteractionCount = Math.max(0, state.pendingInteractionCount - 1);
          state.lastUsedAt = this.#processPool.now();
        }
      },
    });

    let abortListener: (() => void) | undefined;
    const abortPromise = new Promise<"abort">((resolve) => {
      if (request.abortSignal.aborted) {
        resolve("abort");
        return;
      }
      abortListener = () => resolve("abort");
      request.abortSignal.addEventListener("abort", abortListener, { once: true });
    });
    const waitForPendingSteers = () =>
      waitForPromisesOrAbort(activeTurn.pendingSteerPrompts, abortPromise);

    schedulePoll();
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
      let effectivePromptText = appendAntigravityUiModelContextPrompt(
        promptText,
        this.#uiPluginRuntime.proxy,
        String(request.sessionId),
      );
      effectivePromptText = await applyAntigravitySmartRulesToPrompt(
        this.#claudeMem,
        claudeMem,
        request.input,
        effectivePromptText,
      );
      const promptPromise = manager.prompt({
        prompt: [{ text: effectivePromptText, type: "text" }],
        sessionId: acpSessionId,
      });
      const outcome = await runAntigravityPromptWithCancel({
        abortSignal: request.abortSignal,
        manager,
        promptPromise,
        sessionId: acpSessionId,
        settleTimeoutMs: this.options.cancelSettleTimeoutMs ?? ANTIGRAVITY_CANCEL_SETTLE_TIMEOUT_MS,
        terminateProcessTree: async () => {
          this.#discardSessionProcess(state);
          await manager.terminate();
        },
      });
      if (outcome.outcome === "cancelled") {
        await stopPolling();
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
      const stopReason =
        typeof promptResult?.stopReason === "string" ? promptResult.stopReason : "end_turn";
      await waitForPendingSteers();
      // 父 turn end_turn 先不结算：查询磁盘子代理/swarm 状态与未读高优先级回调消息；
      // 仍有后台工作时保持 agy 进程存活并挂起终态，直到全部结算或用户显式停止。
      while (true) {
        if (request.abortSignal.aborted) {
          activeTurn.backgroundAborted = true;
          throw createCoreError(CoreErrorType.TurnCancelled, "Antigravity turn was cancelled.", {
            recoverable: true,
          });
        }
        await runPoll();
        await waitForPendingSteers();
        await activeTurn.queue;
        if (!projector.hasPendingBackgroundWork()) break;
        // 活跃后台子代理期间刷新活动时间并抑制空闲回收/主会话无活动看门狗。
        state.lastUsedAt = this.#processPool.now();
        await delayWithAbort(pollIntervalMs, request.abortSignal);
      }
      await stopPolling();
      await activeTurn.queue;
      await waitForPendingSteers();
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
        throw createAntigravityRiskCoreError(risk);
      }
      if (stopReason === "refusal") {
        throw createCoreError(
          CoreErrorType.ModelError,
          "Antigravity stopped this turn with a refusal.",
          {
            context: {
              providerCode: "REFUSAL",
              reason: "REFUSAL",
              retryable: false,
              source: "provider",
            },
            recoverable: true,
            retryable: false,
          },
        );
      }
      completeAntigravityClaudeMemTurn(this.#claudeMem, claudeMem, toolCapture.tools, {
        modelId: request.selection.modelId,
        response: finalized.response,
        stopReason,
        userPrompt: request.input,
      });
      const result: ExternalTurnExecutionResult = {
        response: finalized.response,
        stopReason,
        toolCallCount: finalized.toolCallCount,
        ...(finalized.usage ? { usage: finalized.usage } : {}),
      };
      const canonicalAfter = (await request.host.readCanonicalMessages?.()) ?? canonicalBefore;
      await persistSyncedAntigravityBinding({
        bindings,
        request,
        profileId: resolved.profileId,
        acpSessionId,
        sessionMode: sessionOutcome.mode,
        existingBinding,
        deferredHandoff,
        canonicalAfter,
        ...(sessionOutcome.systemPromptAppend
          ? { systemPromptAppend: sessionOutcome.systemPromptAppend }
          : {}),
      });
      await this.options.hooks?.onTurnAfterPrompt?.({
        acpSessionId,
        profileDir: resolved.profileDir,
        request,
        result,
      });
      return result;
    } catch (error) {
      if (activeTurn.backgroundAborted) {
        // 用户显式停止/中止挂起中的后台子代理轮：回收进程树，后台子代理一并停止。
        this.#discardSessionProcess(state);
        if (manager.alive) await manager.terminate().catch(() => undefined);
      }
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
      await stopPolling();
      if (abortListener) request.abortSignal.removeEventListener("abort", abortListener);
      if (state.activeTurn === activeTurn) state.activeTurn = undefined;
      if (state.activeHost === request.host) state.activeHost = undefined;
      manager.clearHandlersForTurn?.();
      this.#scheduleIdleEviction(request.sessionId, state);
      // turn 收口后立刻按容量 LRU 修剪 warm 池（本 session 为 MRU 不会被立即误踢；其它空闲超龄会话一并检查）。
      this.#processPool.notifyTurnSettled();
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
    this.#claudeMem.resetSession(String(sessionId));
    const result = await store.invalidate(sessionId, reason, {
      ...(options?.rewindTargetMessageId
        ? { rewindTargetMessageId: String(options.rewindTargetMessageId) }
        : {}),
      ...(options?.keptMessageIds
        ? { keptMessageIds: options.keptMessageIds.map((id) => String(id)) }
        : {}),
    });
    const state = this.#sessions.get(String(sessionId));
    const shouldRecycleLive =
      state !== undefined &&
      (!options?.keptMessageIds || result.changed || result.bindings.get(state.profileId)?.broken);
    if (state && shouldRecycleLive) {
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

  async supportsTurnSteering(sessionId: SessionId): Promise<boolean> {
    const state = this.#sessions.get(String(sessionId));
    const active = state?.activeTurn;
    if (!state || !active || !state.manager?.alive) return false;
    return state.manager.initialized?.capabilities.supportsPromptSteering === true;
  }

  async steerTurn(sessionId: SessionId, input: string): Promise<ExternalTurnSteerResult> {
    const state = this.#sessions.get(String(sessionId));
    const active = state?.activeTurn;
    if (!state || !active) return { accepted: false, reason: "no_active_turn" };
    return await active.steerInput(input);
  }

  async closeSession(sessionId: SessionId): Promise<void> {
    const state = this.#sessions.get(String(sessionId));
    if (!state) return;
    if (state.claudeMemGated) {
      this.#claudeMem.endSession(String(sessionId), "session_closed");
    }
    if (state.idleTimer) clearTimeout(state.idleTimer);
    this.#sessions.delete(String(sessionId));
    const manager = state.manager;
    const zcodeHost = state.zcodeHost;
    state.zcodeHost = undefined;
    state.zcodeHostStartPromise = undefined;
    this.#discardSessionProcess(state);
    await Promise.all([
      manager?.terminate(),
      state.syncBridge?.dispose().catch(() => undefined),
      this.#uiPluginRuntime.proxy?.releaseSession(String(sessionId)).catch(() => undefined),
      state.panelEventQueue?.catch(() => undefined),
      zcodeHost?.close().catch(() => undefined),
    ]);
  }

  async close(): Promise<void> {
    this.#processPool.dispose();
    const sessionEntries = [...this.#sessions.entries()];
    const states = sessionEntries.map(([, state]) => state);
    this.#sessions.clear();
    for (const [sessionId, state] of sessionEntries) {
      // 与捕获共用同一门控：未通过门控（子代理/工作流/禁用）的会话不发送任何记忆请求。
      if (state.claudeMemGated) {
        this.#claudeMem.endSession(sessionId, "runtime_disposed");
      }
    }
    for (const state of states) {
      if (state.idleTimer) clearTimeout(state.idleTimer);
    }
    const managers = states.flatMap((state) => (state.manager ? [state.manager] : []));
    const zcodeHosts = states.flatMap((state) => (state.zcodeHost ? [state.zcodeHost] : []));
    for (const state of states) {
      state.zcodeHost = undefined;
      state.zcodeHostStartPromise = undefined;
      this.#discardSessionProcess(state);
    }
    this.#uiPluginRuntime.unsubscribe?.();
    await Promise.all([
      ...managers.map((manager) => manager.terminate().catch(() => undefined)),
      ...states.map((state) => state.syncBridge?.dispose().catch(() => undefined)),
      ...states.map((state) => state.panelEventQueue?.catch(() => undefined)),
      ...zcodeHosts.map((handle) => handle.close().catch(() => undefined)),
      this.#uiPluginRuntime.ownedProxy?.close().catch(() => undefined),
      this.#claudeMem.flushPendingCaptures().catch(() => undefined),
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

  #sessionStateFor(sessionId: SessionId, profileId: string, profileDir: string) {
    const key = String(sessionId);
    const existing = this.#sessions.get(key);
    if (existing && existing.profileId === profileId) return existing;
    if (existing) {
      this.#discardSessionProcess(existing);
      void existing.manager?.terminate().catch(() => undefined);
      void existing.syncBridge?.dispose().catch(() => undefined);
      const previousHost = existing.zcodeHost;
      existing.zcodeHost = undefined;
      existing.zcodeHostStartPromise = undefined;
      void previousHost?.close().catch(() => undefined);
    }
    const state: AntigravitySessionState = {
      acpSessionId: undefined,
      claudeMemGated: false,
      configOptions: [],
      lastModelId: undefined,
      lastReasoningLevel: undefined,
      lastUsedAt: this.#processPool.now(),
      manager: undefined,
      pendingInteractionCount: 0,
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
    const managedEnv = await resolveAntigravityManagedEnv({
      authMethod,
      options: this.options,
      profileId: state.profileId,
      providerId: request.selection.providerId,
    });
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
      managedEnv,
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
    await syncClaudeMemIntegrationIfConfigured({
      env: baseEnv,
      platform,
      zcodeHome: this.options.zcodeHome,
      antigravityProfileDirs: [state.profileDir],
    }).catch((error: unknown) => {
      this.options.logger?.warn?.("Antigravity claude-mem hook/MCP sync failed", {
        error: error instanceof Error ? error.message : String(error),
        module: "adapters.antigravity",
      });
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
      mode: request.mode,
      sessionId: request.sessionId,
      signal: request.abortSignal,
      traceContext: request.traceContext,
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

  #entryStorage(request: ExternalTurnExecutionRequest): AntigravitySessionEntryStorage | undefined {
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
