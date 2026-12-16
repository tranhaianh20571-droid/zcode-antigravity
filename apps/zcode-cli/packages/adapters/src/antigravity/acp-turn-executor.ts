import {
  CoreErrorType,
  createCoreError,
  type CollaborationMode,
  type ExternalTurnExecutionRequest,
  type ExternalTurnExecutionResult,
  type ExternalTurnExecutorPort,
  type ExternalTurnSteerResult,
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
import {
  buildAntigravitySystemPromptAppend,
  withAntigravitySessionMeta,
} from "./system-prompt-append.js";
import { filterAntigravityMcpServers } from "./tool-boundary.js";
import {
  AntigravityChildWorkWatcher,
} from "./child-work-watcher.js";
import {
  AntigravityChildWorkProjector,
} from "./child-work-projector.js";
import {
  AntigravityPromptSteeringStateMachine,
  delayWithAbort,
  waitForPromisesOrAbort,
} from "./prompt-steering.js";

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
  /** 子代理磁盘追踪轮询间隔（测试可调小）。 */
  readonly childWorkPollIntervalMs?: number;
  /** 单子代理 transcript 最大保留字节预算（默认 256 KB）。 */
  readonly childTranscriptByteBudget?: number;
  /** 端 turn 后等待首次发现磁盘子代理记录的宽限期。 */
  readonly childWorkDiscoveryGraceMs?: number;
  /** Session-scoped Gen UI output directory propagated from ZCode bootstrap. */
  readonly genUiOutputDirectory?: string;
  readonly logger?: Logger;
  readonly hooks?: AntigravityAcpTurnExecutorHooks;
  readonly createProcessManager?: (
    options: AntigravityAcpProcessManagerOptions,
  ) => AntigravityAcpProcessManager;
}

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
  configOptions: unknown[];
  lastModelId?: string;
  lastReasoningLevel?: string;
  activeTurn?: ActiveTurnTranslator;
  idleTimer?: ReturnType<typeof setTimeout>;
  lastUsedAt: number;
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
    const manager = await this.#ensureProcess(state, request, resolved.authMethod);
    const initialize = await manager.initialize();
    const acpSessionId = await this.#ensureAcpSession(
      manager,
      state,
      initialize,
      request,
    );
    await this.#applyConfigOptions(manager, state, acpSessionId, request.selection);

    const pollIntervalMs = Math.max(5, this.options.childWorkPollIntervalMs ?? 50);
    const watcher = new AntigravityChildWorkWatcher({
      profileDir: resolved.profileDir,
      rootConversationId: acpSessionId,
      ...(this.options.childTranscriptByteBudget !== undefined
        ? { transcriptByteBudget: this.options.childTranscriptByteBudget }
        : {}),
    });
    const projector = new AntigravityChildWorkProjector({
      host: request.host,
      modelId: request.selection.modelId,
      providerId: request.selection.providerId,
      watcher,
      ...(this.options.childWorkDiscoveryGraceMs !== undefined
        ? { discoveryGraceMs: this.options.childWorkDiscoveryGraceMs }
        : {}),
    });
    let pollStopped = false;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    let pollChain: Promise<void> = Promise.resolve();
    const pollOnce = async () => {
      await projector.poll();
      try {
        await this.options.hooks?.onChildWorkEvent?.({
          acpSessionId,
          event: projector.latestScan,
          profileDir: resolved.profileDir,
          sessionId: request.sessionId,
        });
      } catch {
        // Hook failures must not interrupt child projection.
      }
    };
    const runPoll = (): Promise<void> => {
      pollChain = pollChain.then(pollOnce).catch((error: unknown) => {
        this.options.logger?.warn("Antigravity child work poll failed", {
          errorMessage: error instanceof Error ? error.message : String(error),
          event: "antigravity.child_work.poll_failed",
          module: "adapters.antigravity",
          sessionId: String(request.sessionId),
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

    const translator = createAntigravityAcpEventTranslator({
      host: request.host,
      modelId: request.selection.modelId,
      modelProviderId: request.selection.providerId,
      planEnabled: request.planEnabled === true,
      resolveChildAttribution: (input) =>
        projector.resolveChildAttribution(input.nativeChildId, input.roleHint),
      subagentProjector: projector,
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
    const steerInput = async (input: string): Promise<ExternalTurnSteerResult> => {
      if (!manager.alive) return { accepted: false, reason: "process_not_running" };
      const capabilities = manager.initialized?.capabilities ?? initialize.capabilities;
      if (!steering.supported || capabilities.supportsPromptSteering !== true) {
        return { accepted: false, reason: "prompt_steering_unsupported" };
      }
      const decision = steering.requestSteer();
      if (!decision.accepted) return { accepted: false, reason: "prompt_steering_unsupported" };
      const boundaryPromise = activeTurn.queue
        .then(async () => {
          await translator.beginSteeringSegment();
        })
        .catch((error: unknown) => {
          this.options.logger?.warn("Antigravity steering boundary failed", {
            errorMessage: error instanceof Error ? error.message : String(error),
            event: "antigravity.prompt_steering.boundary_failed",
            module: "adapters.antigravity",
            sessionId: String(request.sessionId),
          });
        });
      activeTurn.queue = boundaryPromise;
      await boundaryPromise;
      const promptPromise = manager.prompt({
        prompt: [{ text: input, type: "text" }],
        sessionId: acpSessionId,
      });
      const tracked = promptPromise.then(
        (value) => ({ status: "fulfilled" as const, value }),
        (error: unknown) => ({ status: "rejected" as const, error }),
      );
      activeTurn.pendingSteerPrompts.add(tracked);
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
        activeTurn.pendingSteerPrompts.delete(tracked);
        steering.settleSteer();
      }
    };
    const activeTurnBuilder: ActiveTurnTranslator = {
      acpSessionId,
      backgroundAborted: false,
      finalize: translator.finalize,
      handleNotification: translator.handleNotification,
      handleServerRequest: translator.handleServerRequest,
      manager,
      mode: request.mode,
      pendingSteerPrompts: new Set<Promise<unknown>>(),
      projector,
      queue: Promise.resolve(),
      request,
      steerInput,
      steering,
      translator,
    };
    activeTurn = activeTurnBuilder;
    state.activeTurn = activeTurn;
    manager.setHandlersForTurn({
      onNotification: (method, params) => {
        void enqueue(() => activeTurn.handleNotification(method, params));
      },
      onServerRequest: async (method, params) => {
        const turn = state.activeTurn;
        if (!turn) {
          throw new Error(`No active Antigravity turn for ${method}`);
        }
        if (method === "session/request_permission") await runPoll();
        return await turn.handleServerRequest(method, params, turn.mode);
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
      const stopReason = typeof promptResult?.stopReason === "string" ? promptResult.stopReason : "end_turn";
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
        state.lastUsedAt = Date.now();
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
      manager.clearHandlersForTurn?.();
      this.#scheduleIdleEviction(request.sessionId, state);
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
    if (state.idleTimer) clearTimeout(state.idleTimer);
    this.#sessions.delete(String(sessionId));
    const manager = state.manager;
    this.#discardSessionProcess(state);
    await manager?.terminate();
  }

  async close(): Promise<void> {
    const states = [...this.#sessions.values()];
    this.#sessions.clear();
    for (const state of states) {
      if (state.idleTimer) clearTimeout(state.idleTimer);
    }
    const managers = states.flatMap((state) => (state.manager ? [state.manager] : []));
    for (const state of states) this.#discardSessionProcess(state);
    await Promise.all(managers.map((manager) => manager.terminate().catch(() => undefined)));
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

  async #ensureAcpSession(
    manager: AntigravityAcpProcessManager,
    state: AntigravitySessionState,
    initialize: AntigravityAcpInitializeInfo,
    request: ExternalTurnExecutionRequest,
  ): Promise<string> {
    if (state.acpSessionId) return state.acpSessionId;
    const platform = this.options.platform ?? process.platform;
    const mcpServers = filterAntigravityMcpServers(
      (await this.options.hooks?.resolveMcpServers?.({
        selection: request.selection,
        workingDirectory: request.workingDirectory,
      })) ?? [],
    );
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
