// Ticket 05 Pass 5A-2：入口单次 Decider 分流路由器。
// 本地门控 -> 可选单次 Decider -> 主模型或 5A-1 steerWorker；同一 commandId 幂等，异常一律回落主模型。
import type {
  EntryDeciderOutput,
  EntryDeciderPort,
  EntryDeciderRequest,
  EntryDeciderWorkerSnapshot,
  SubagentSteerWorkerResult,
} from "@zcode/contracts";
import { entryDeciderSettingsSchema } from "@zcode/shared";
import type {
  V4EntrySubmitRoutingInput,
  V4EntrySubmitRoutingOutcome,
  V4SessionRecordView,
} from "../commands/types.js";
import { decideEntryGate, type EntryDeciderGateDecision } from "./gate.js";

export interface EntrySubmitRouterLogger {
  debug?(message: string, fields?: Record<string, unknown>): void;
  warn?(message: string, fields?: Record<string, unknown>): void;
}

export interface EntrySubmitRouterDeps {
  /** 解析远端 Decider 端口；缺省返回 undefined 会安全回落主模型。 */
  resolvePort(record: V4SessionRecordView): EntryDeciderPort | undefined;
  /** 当前 session 是否存在挂起阻塞交互（不绕过审批/提问）。 */
  hasPendingInteractions(sessionId: string): boolean;
  logger?: EntrySubmitRouterLogger;
  now?: () => number;
  maxCachedCommands?: number;
}

export type EntrySubmitRouteReason =
  | "not_user_submit"
  | "read_only_verify"
  | "pending_interaction"
  | "stop_or_emergency"
  | "attachments_require_main"
  | "no_running_workers"
  | "explicit_target_unavailable"
  | "ordinary_text"
  | "decider_disabled"
  | "decider_unconfigured"
  | "no_decider_port"
  | "decider_no_result"
  | "decider_main"
  | "decider_reference_intent"
  | "decider_low_confidence"
  | "decider_target_unknown"
  | "decider_target_changed"
  | "steer_staleGeneration"
  | "steer_noReceiver"
  | "steer_completed"
  | "steer_error"
  | "route_error";

const DEFAULT_MAX_CACHED_COMMANDS = 512;

export class EntrySubmitRouter {
  private readonly decisions = new Map<string, Promise<V4EntrySubmitRoutingOutcome>>();
  private readonly now: () => number;
  private readonly maxCachedCommands: number;

  constructor(private readonly deps: EntrySubmitRouterDeps) {
    this.now = deps.now ?? Date.now;
    this.maxCachedCommands = deps.maxCachedCommands ?? DEFAULT_MAX_CACHED_COMMANDS;
  }

  /**
   * 同一 {sessionId, commandId} 只执行一次路由（含 Decider 调用与 steerWorker 投递）。
   * CommandInbox 负责协议层 duplicate；这里是 handler/测试直调时的第二道幂等保护。
   */
  async route(input: V4EntrySubmitRoutingInput): Promise<V4EntrySubmitRoutingOutcome> {
    const key = `${input.record.app.sessionId}\0${input.commandId}`;
    const cached = this.decisions.get(key);
    if (cached) return cached;
    const startedAt = this.now();
    const decision = this.routeOnce(input).catch((error: unknown) => {
      this.log(input, {
        durationMs: Math.max(0, this.now() - startedAt),
        entry: input.entry,
        errorType: error instanceof Error ? error.name : "unknown",
        event: "v4.entry_decider.route",
        fallbackReason: "route_error",
        module: "bootstrap.zcode_protocol_v4.entry_decider",
        outcome: "main",
      });
      return { kind: "main" as const, reason: "route_error" as const };
    });
    this.decisions.set(key, decision);
    while (this.decisions.size > this.maxCachedCommands) {
      const oldest = this.decisions.keys().next().value;
      if (oldest === undefined) break;
      this.decisions.delete(oldest);
    }
    return decision;
  }

  private async routeOnce(
    input: V4EntrySubmitRoutingInput,
  ): Promise<V4EntrySubmitRoutingOutcome> {
    const startedAt = this.now();
    const record = input.record;
    const explicitWorkers = this.readRunningWorkers(record);
    const pendingInteractions = this.deps.hasPendingInteractions(record.app.sessionId) ? 1 : 0;
    const config = entryDeciderSettingsSchema.parse(record.entryDecider ?? {});
    const gate = decideEntryGate({
      entry: input.entry,
      readOnlyVerify: record.readOnlyVerify === true,
      pendingInteractions,
      runningWorkers: explicitWorkers,
      ...(input.selectedWorkerId !== undefined
        ? { selectedWorkerId: input.selectedWorkerId }
        : {}),
      ...(input.inkAnchorPurpose !== undefined
        ? { inkAnchorPurpose: input.inkAnchorPurpose }
        : {}),
      userText: input.text,
      hasAttachmentsOrContext: input.hasAttachmentsOrContext,
      deciderEnabled: config.enabled,
      deciderConfigured: Boolean(config.providerId?.trim() && config.model?.trim()),
    });
    const context = {
      startedAt,
      gate,
      deciderCalled: false,
      confidence: undefined as number | undefined,
      deciderIntent: undefined as string | undefined,
      steerStatus: undefined as string | undefined,
    };

    if (gate.kind === "main") {
      return this.finishMain(input, context, gate.reason);
    }
    if (gate.kind === "worker") {
      const worker = explicitWorkers.find(
        (candidate) =>
          candidate.agentId === gate.agentId && candidate.executionId === gate.executionId,
      );
      if (!worker) {
        return this.finishMain(input, context, "decider_target_changed");
      }
      return await this.steerToWorker(input, context, worker);
    }

    const port = this.deps.resolvePort(record);
    if (!port || !config.providerId || !config.model) {
      return this.finishMain(input, context, "no_decider_port");
    }
    context.deciderCalled = true;
    const request: EntryDeciderRequest = {
      commandId: input.commandId,
      sessionId: record.app.sessionId,
      providerId: config.providerId,
      model: config.model,
      ...(config.endpointPath ? { endpointPath: config.endpointPath } : {}),
      timeoutMs: config.timeoutMs,
      userText: input.text,
      facts: {
        entry: input.entry,
        ...(typeof record.app.getMode === "function"
          ? { permissionMode: record.app.getMode() }
          : {}),
        readOnlyVerify: record.readOnlyVerify === true,
        pendingInteractions,
        ...(input.selectedWorkerId !== undefined
          ? { selectedWorkerId: input.selectedWorkerId }
          : {}),
        ...(input.inkAnchorPurpose !== undefined
          ? { inkAnchorPurpose: input.inkAnchorPurpose }
          : {}),
        runningWorkers: explicitWorkers,
      },
    };
    let decision: EntryDeciderOutput | undefined;
    try {
      decision = await port.decide(request);
    } catch {
      decision = undefined;
    }
    if (!decision) {
      return this.finishMain(input, context, "decider_no_result");
    }
    context.confidence = decision.confidence;
    context.deciderIntent = decision.intent;
    if (decision.target.kind === "main") {
      return this.finishMain(input, context, "decider_main");
    }
    const target = decision.target;
    if (decision.intent === "reference") {
      return this.finishMain(input, context, "decider_reference_intent");
    }
    if (
      !Number.isFinite(decision.confidence) ||
      decision.confidence > 1 ||
      decision.confidence < config.confidenceThreshold
    ) {
      return this.finishMain(input, context, "decider_low_confidence");
    }
    // 远端请求期间可能出现新审批，投递前必须重新读取阻塞状态。
    if (this.deps.hasPendingInteractions(record.app.sessionId)) {
      return this.finishMain(input, context, "pending_interaction");
    }
    const targetWorker = explicitWorkers.find((worker) => worker.agentId === target.agentId);
    if (!targetWorker) {
      return this.finishMain(input, context, "decider_target_unknown");
    }
    // 决策耗时窗口内目标可能已结束或换了代次：必须复核当前 registry，不得猜投新运行。
    const currentWorker = this.readRunningWorkers(record).find(
      (worker) =>
        worker.agentId === targetWorker.agentId &&
        worker.executionId === targetWorker.executionId,
    );
    if (!currentWorker) {
      return this.finishMain(input, context, "decider_target_changed");
    }
    return await this.steerToWorker(input, context, currentWorker);
  }

  private readRunningWorkers(record: V4SessionRecordView): EntryDeciderWorkerSnapshot[] {
    const runtime = record.app.runtime;
    if (typeof runtime?.listRunningWorkerSnapshots !== "function") return [];
    try {
      return runtime
        .listRunningWorkerSnapshots()
        .filter(
          (worker) =>
            typeof worker?.agentId === "string" &&
            worker.agentId.length > 0 &&
            typeof worker.executionId === "string" &&
            worker.executionId.length > 0,
        )
        .map((worker) => ({
          agentId: worker.agentId,
          executionId: worker.executionId,
          ...(typeof worker.description === "string" && worker.description
            ? { description: worker.description }
            : {}),
          ...(worker.parked === true ? { parked: true } : {}),
        }));
    } catch {
      return [];
    }
  }

  private async steerToWorker(
    input: V4EntrySubmitRoutingInput,
    context: RouteContext,
    worker: EntryDeciderWorkerSnapshot,
  ): Promise<V4EntrySubmitRoutingOutcome> {
    const runtime = input.record.app.runtime;
    if (typeof runtime?.steerWorker !== "function") {
      context.steerStatus = "noReceiver";
      return this.finishMain(input, context, "steer_noReceiver");
    }
    let result: SubagentSteerWorkerResult;
    try {
      result = await runtime.steerWorker({
        agentId: worker.agentId,
        executionId: worker.executionId,
        message: input.text,
        commandId: input.commandId,
        traceContext: input.record.traceContext,
      });
    } catch {
      context.steerStatus = "error";
      return this.finishMain(input, context, "steer_error");
    }
    context.steerStatus = result.status;
    if (result.status !== "accepted") {
      if (result.status === "cancellationUnconfirmed") {
        // Ticket 05 Pass 5A-3c：取消未确认（超时/失败/取消通道异常）只保留结构化结果：Worker 保持运行、
        // 纠偏未投递；绝不回落父模型重复执行用户纠偏，也不写 controlOnly 回显。
        const outcome: V4EntrySubmitRoutingOutcome = {
          kind: "workerStopping",
          agentId: result.agentId || worker.agentId,
          executionId: result.executionId || worker.executionId,
          reason: "cancellationUnconfirmed",
        };
        this.finishLog(input, context, outcome);
        return outcome;
      }
      const reason: EntrySubmitRouteReason =
        result.status === "staleGeneration"
          ? "steer_staleGeneration"
          : result.status === "noReceiver"
            ? "steer_noReceiver"
            : "steer_completed";
      return this.finishMain(input, context, reason);
    }
    // 父会话 ACK 只能关联本会话的回显 ID，避免将 Worker 内部消息误当成父会话消息。
    const messageId = await this.recordVisibleEcho(input, context);
    const outcome: V4EntrySubmitRoutingOutcome = {
      kind: "steeredWorker",
      agentId: result.agentId || worker.agentId,
      executionId: result.executionId || worker.executionId,
      ...(messageId ? { messageId } : {}),
      ...(result.delivery ? { delivery: result.delivery } : {}),
    };
    this.finishLog(input, context, outcome);
    return outcome;
  }

  /**
   * 路由到 Worker 后沿用既有 controlOnly 用户轮回显/记录路径：提升 durable session_input 并写可见 user 消息，
   * 不启动模型 turn、不唤醒主模型。回显失败不能把已投递给 Worker 的纠偏再回落主模型造成重复。
   */
  private async recordVisibleEcho(input: V4EntrySubmitRoutingInput, context: RouteContext): Promise<string | undefined> {
    const runtime = input.record.app.runtime;
    if (typeof runtime?.recordExternalUserPrompt !== "function") return;
    try {
      const messageId = await runtime.recordExternalUserPrompt(input.text, {
        intent: input.intent,
        traceContext: input.record.traceContext,
      });
      // controlOnly 回显已持久化会话；同步协议 record 标记，避免 draft 会话已落库却被列表过滤。
      if (input.record.persistence === "deferred") input.record.persistence = "immediate";
      return messageId;
    } catch (error) {
      this.log(input, {
        durationMs: Math.max(0, this.now() - context.startedAt),
        entry: input.entry,
        errorType: error instanceof Error ? error.name : "unknown",
        event: "v4.entry_decider.echo_failed",
        module: "bootstrap.zcode_protocol_v4.entry_decider",
        outcome: "steeredWorker",
      });
    }
  }

  private finishMain(
    input: V4EntrySubmitRoutingInput,
    context: RouteContext,
    reason: EntrySubmitRouteReason,
  ): V4EntrySubmitRoutingOutcome {
    const outcome: V4EntrySubmitRoutingOutcome = { kind: "main", reason };
    this.finishLog(input, context, outcome);
    return outcome;
  }

  private finishLog(
    input: V4EntrySubmitRoutingInput,
    context: RouteContext,
    outcome: V4EntrySubmitRoutingOutcome,
  ): void {
    const gate = context.gate;
    this.log(input, {
      commandId: input.commandId,
      deciderCalled: context.deciderCalled,
      ...(context.confidence !== undefined ? { confidence: context.confidence } : {}),
      ...(context.deciderIntent !== undefined ? { deciderIntent: context.deciderIntent } : {}),
      durationMs: Math.max(0, this.now() - context.startedAt),
      entry: input.entry,
      event: "v4.entry_decider.route",
      ...(outcome.kind === "main" ? { fallbackReason: outcome.reason } : {}),
      gate: gate.kind,
      gateReason: gate.reason,
      module: "bootstrap.zcode_protocol_v4.entry_decider",
      outcome: outcome.kind,
      ...(outcome.kind === "steeredWorker" || outcome.kind === "workerStopping"
        ? { agentId: outcome.agentId, executionId: outcome.executionId }
        : {}),
      ...(outcome.kind === "workerStopping"
        ? { workerStoppingReason: outcome.reason }
        : {}),
      ...(context.steerStatus !== undefined ? { steerStatus: context.steerStatus } : {}),
    });
  }

  private log(input: V4EntrySubmitRoutingInput, fields: Record<string, unknown>): void {
    this.deps.logger?.debug?.("Entry decider submit routed", {
      sessionId: input.record.app.sessionId,
      ...fields,
    });
  }
}

interface RouteContext {
  startedAt: number;
  gate: EntryDeciderGateDecision;
  deciderCalled: boolean;
  confidence?: number;
  deciderIntent?: string;
  steerStatus?: string;
}
