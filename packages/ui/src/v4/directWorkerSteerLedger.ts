// Ticket 05 Pass 5B-2：运行中 Worker 直达纠偏的 renderer 对账账本。
// 只保存本窗口发起的 steerWorker 命令身份/绑定目标/业务结果，用于传输失败或断线后按原
// commandId 查询（commands/query）与 UI 状态展示；不保存正文、不保存 CLI 队列、绝不自动重放。
import type {
  CommandAck,
  SteerWorkerResultStatus,
} from "@zcode/shared/zcode-protocol-v4";

export interface DirectWorkerSteerTarget {
  sessionId: string;
  taskId: string;
  agentId: string;
  executionId: string;
  childSessionId: string;
  title: string;
  /** 仅当存在可信的 Worker 内部在途工具调用标识时携带；父 Agent toolCallId 不可伪作此字段。 */
  toolCallId?: string;
}

/**
 * 直达纠偏的作用域：现有三元组 key
 * `workspaceIdentity?.trim() || workspacePath` + `remoteSessionId` + `sessionId`。
 * 同一路径不同工作区或远端会话的命令互不读写、查询或阻塞。
 */
export interface DirectWorkerSteerScope {
  /** `workspaceIdentity?.trim() || workspacePath`。 */
  workspaceKey: string;
  /** 远端会话 ID；本地会话为空串。 */
  remoteSessionId: string;
  sessionId: string;
}

export function directWorkerSteerScopeKey(scope: DirectWorkerSteerScope): string {
  return `${scope.workspaceKey}\u0000${scope.remoteSessionId}\u0000${scope.sessionId}`;
}

export interface DirectWorkerSteerReconcileTarget {
  scopeKey: string;
  subscriptionId: string;
}

export interface DirectWorkerSteerReconcileDecision {
  /** 当前已对账订阅标记；非 live/离线/不可用时为 null，恢复后允许同一订阅再次对账。 */
  key: string | null;
  /** 仅在作用域或订阅代次变化、或离线/不可用后重新恢复时触发一次原命令查询。 */
  shouldQuery: boolean;
}

/**
 * 直达纠偏连接恢复对账资格的唯一判定：同一作用域+订阅持续 live 时只查一次，避免重复查询风暴；
 * 离线/非 live/远端不可用时清除标记，同一订阅重新 live 或 remoteAvailable 恢复后按原 commandId
 * 对未决命令再查一次；只返回查询资格，绝不触发重发。
 */
export function resolveDirectWorkerSteerReconcile(
  previousKey: string | null,
  target: DirectWorkerSteerReconcileTarget | null,
): DirectWorkerSteerReconcileDecision {
  if (!target) return { key: null, shouldQuery: false };
  const key = `${target.scopeKey}\u0000${target.subscriptionId}`;
  if (previousKey === key) return { key, shouldQuery: false };
  return { key, shouldQuery: true };
}

export type DirectWorkerSteerLedgerStatus =
  | "pending"
  | "accepted"
  | "staleGeneration"
  | "noReceiver"
  | "completed"
  | "cancellationUnconfirmed"
  | "unknown"
  | "rejected";

export interface DirectWorkerSteerCancellation {
  toolCallId: string;
  status: "cancelled" | "completed" | "failed" | "unsupported" | "notRunning" | "unconfirmed";
  toolName?: string;
}

export interface DirectWorkerSteerEntry {
  commandId: string;
  sessionId: string;
  /** 作用域 key（见 directWorkerSteerScopeKey），同路径不同工作区/远端互不干扰。 */
  scopeKey: string;
  target: DirectWorkerSteerTarget;
  issuedAt: number;
  status: DirectWorkerSteerLedgerStatus;
  delivery?: "steered" | "queued";
  reasonCode?: string;
  messageId?: string;
  cancellation?: DirectWorkerSteerCancellation;
  /** ACK.status=duplicate 时保留首次业务结果；不表示第二次投递。 */
  replayed?: boolean;
  querying?: boolean;
}

/** 账本将某条命令首次收敛为 accepted（已送达）时广播，供 Composer 结算已恢复的原文草稿。 */
export interface DirectWorkerSteerSettledEvent {
  commandId: string;
  scopeKey: string;
}

const MAX_ENTRIES = 128;

class DirectWorkerSteerLedger {
  private readonly entries = new Map<string, DirectWorkerSteerEntry>();
  private readonly listeners = new Set<() => void>();
  private readonly settledListeners = new Set<(event: DirectWorkerSteerSettledEvent) => void>();
  private version = 0;

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** 订阅「首次收敛为 accepted」事件；只用于已送达原文草稿的结算，不触发任何重发。 */
  subscribeSettled(listener: (event: DirectWorkerSteerSettledEvent) => void): () => void {
    this.settledListeners.add(listener);
    return () => this.settledListeners.delete(listener);
  }

  getVersion(): number {
    return this.version;
  }

  list(scope: DirectWorkerSteerScope): DirectWorkerSteerEntry[] {
    const scopeKey = directWorkerSteerScopeKey(scope);
    return [...this.entries.values()]
      .filter((entry) => entry.scopeKey === scopeKey)
      .sort((left, right) => left.issuedAt - right.issuedAt);
  }

  get(scope: DirectWorkerSteerScope, commandId: string): DirectWorkerSteerEntry | undefined {
    return this.entries.get(this.keyOf(scope, commandId));
  }

  latestForTarget(
    scope: DirectWorkerSteerScope,
    target: { agentId: string; executionId: string },
  ): DirectWorkerSteerEntry | undefined {
    return this.list(scope)
      .filter(
        (entry) =>
          entry.target.agentId === target.agentId &&
          entry.target.executionId === target.executionId,
      )
      .at(-1);
  }

  recordPending(
    scope: DirectWorkerSteerScope,
    commandId: string,
    target: DirectWorkerSteerTarget,
  ): DirectWorkerSteerEntry {
    const key = this.keyOf(scope, commandId);
    const existing = this.entries.get(key);
    if (existing) return existing;
    const entry: DirectWorkerSteerEntry = {
      commandId,
      sessionId: target.sessionId,
      scopeKey: directWorkerSteerScopeKey(scope),
      target,
      issuedAt: Date.now(),
      status: "pending",
    };
    this.entries.set(key, entry);
    this.prune();
    this.commit();
    return entry;
  }

  markQuerying(scope: DirectWorkerSteerScope, commandId: string, querying: boolean): void {
    const key = this.keyOf(scope, commandId);
    const entry = this.entries.get(key);
    if (!entry || entry.querying === querying) return;
    this.entries.set(key, { ...entry, querying });
    this.commit();
  }

  markTransportUnknown(scope: DirectWorkerSteerScope, commandId: string): void {
    const key = this.keyOf(scope, commandId);
    const entry = this.entries.get(key);
    if (!entry) return;
    // 本地在发送前抛错（如未绑定会话）不进入未知态；调用方只在已登记且上行可能发生后调用。
    // 已确认的终态结果（经查询/回放先到）不能被晚到的传输失败/上行异常抹回 unknown，
    // 也不能抹掉取消详情或 cancellationUnconfirmed（显式整体停止）状态；终态仅收敛查询中标记。
    if (isTerminalResult(entry.status)) {
      if (!entry.querying) return;
      this.entries.set(key, { ...entry, querying: false });
      this.commit();
      return;
    }
    this.entries.set(key, { ...entry, status: "unknown", querying: false });
    this.commit();
  }

  applyAck(scope: DirectWorkerSteerScope, commandId: string, ack: CommandAck): void {
    const key = this.keyOf(scope, commandId);
    const entry = this.entries.get(key);
    if (!entry) return;
    const next = mapAckToEntry(entry, ack);
    this.entries.set(key, next);
    this.notifyAcceptedIfNew(entry, next, scope);
    // 解除阻塞（如 pending→accepted）时立即回收可淘汰历史；保护本条刚结算的记录，
    // 避免发送者随后的 get(commandId) 读不到自身而误判为 blocked。
    this.prune(key);
    this.commit();
  }

  applyQueryResult(
    scope: DirectWorkerSteerScope,
    commandId: string,
    result: CommandAck | "unknown",
  ): void {
    const key = this.keyOf(scope, commandId);
    const entry = this.entries.get(key);
    if (!entry) return;
    let next: DirectWorkerSteerEntry;
    if (result === "unknown") {
      // 查询未命中不是拒绝；保持/进入 unknown，等待下一次连接或用户手动查询，绝不重发。
      next = {
        ...entry,
        status: entry.status === "pending" ? "unknown" : entry.status,
        querying: false,
      };
    } else if (
      result.status === "failed" &&
      result.reasonCode === "fault.command.queryUnavailable"
    ) {
      next = {
        ...entry,
        status: entry.status === "pending" ? "unknown" : entry.status,
        querying: false,
      };
    } else {
      next = mapAckToEntry(entry, result);
    }
    this.entries.set(key, next);
    this.notifyAcceptedIfNew(entry, next, scope);
    this.prune(key);
    this.commit();
  }

  clearScope(scope: DirectWorkerSteerScope): void {
    const scopeKey = directWorkerSteerScopeKey(scope);
    let changed = false;
    for (const [key, entry] of this.entries) {
      if (entry.scopeKey === scopeKey) {
        this.entries.delete(key);
        changed = true;
      }
    }
    if (changed) this.commit();
  }

  private keyOf(scope: DirectWorkerSteerScope, commandId: string): string {
    return `${directWorkerSteerScopeKey(scope)}\u0000${commandId}`;
  }

  private notifyAcceptedIfNew(
    previous: DirectWorkerSteerEntry,
    next: DirectWorkerSteerEntry,
    scope: DirectWorkerSteerScope,
  ): void {
    if (next.status !== "accepted" || previous.status === "accepted") return;
    if (this.settledListeners.size === 0) return;
    const event: DirectWorkerSteerSettledEvent = {
      commandId: next.commandId,
      scopeKey: directWorkerSteerScopeKey(scope),
    };
    for (const listener of this.settledListeners) listener(event);
  }

  private prune(protectKey?: string): void {
    if (this.entries.size <= MAX_ENTRIES) return;
    // 只淘汰最旧的可淘汰（非阻塞）条目。pending/unknown/cancellationUnconfirmed 是阻塞态，
    // 静默淘汰会令 isDirectWorkerSteerBlocking 误判为 false（把已知结果/取消详情/显式停止选择抹掉），
    // 从而错误放行重复提交并制造替代动作。容量边界只作用于可淘汰的终态历史；
    // 受保护条目在状态解除（收敛为终态）后，在本次结算的 prune 中及时安全回收，
    // 但刚结算的当前条目受保护，保证发送者立即回读自身记录时不会误判。
    for (const [key, entry] of this.entries) {
      if (key !== protectKey && !isDirectWorkerSteerBlocking(entry)) {
        this.entries.delete(key);
        if (this.entries.size <= MAX_ENTRIES) return;
      }
    }
  }

  private commit(): void {
    this.version += 1;
    for (const listener of this.listeners) listener();
  }
}

function mapSteerStatus(status: SteerWorkerResultStatus): DirectWorkerSteerLedgerStatus {
  // CommandInbox 的 duplicate 在 ACK.status 回放；结果里的同值沿用首次 accepted 语义。
  return status === "duplicate" ? "accepted" : status;
}

/**
 * 校验 steerWorker 业务结果是否确实属于本条记录：ACK 命令身份、目标 Worker 与执行代次
 * 必须与登记时一致。任何不匹配都不得伪造送达、误解锁或覆盖首次权威结果。
 */
function isMatchingSteerResult(
  entry: DirectWorkerSteerEntry,
  ack: CommandAck,
): ack is CommandAck & {
  result: Extract<NonNullable<CommandAck["result"]>, { type: "steerWorker" }>;
} {
  const result = ack.result;
  if (!result || result.type !== "steerWorker") return false;
  if (ack.commandId !== entry.commandId) return false;
  if (result.agentId !== entry.target.agentId) return false;
  if (result.executionId !== entry.target.executionId) return false;
  return true;
}

function mapAckToEntry(entry: DirectWorkerSteerEntry, ack: CommandAck): DirectWorkerSteerEntry {
  if (isMatchingSteerResult(entry, ack)) {
    const result = ack.result;
    // 终态首次权威业务结果一经写入即锁定：后续即使身份/目标/代次匹配，业务状态不同的
    // 过期/迟到结果也不得覆盖首次状态或混入旧取消详情；仅合法 duplicate 同结果回放标记 replayed。
    if (isTerminalResult(entry.status)) {
      const sameStatus = mapSteerStatus(result.status) === entry.status;
      const replayed = entry.replayed === true || (ack.status === "duplicate" && sameStatus);
      if (entry.querying === false && replayed === (entry.replayed === true)) return entry;
      return {
        ...entry,
        ...(replayed ? { replayed: true } : {}),
        querying: false,
      };
    }
    return {
      ...entry,
      status: mapSteerStatus(result.status),
      ...(result.delivery === undefined ? {} : { delivery: result.delivery }),
      ...(result.messageId === undefined ? {} : { messageId: result.messageId }),
      ...(result.reasonCode === undefined ? {} : { reasonCode: result.reasonCode }),
      ...(result.cancellation === undefined
        ? {}
        : {
            cancellation: {
              toolCallId: result.cancellation.toolCallId,
              status: result.cancellation.status,
              ...(result.cancellation.toolName === undefined
                ? {}
                : { toolName: result.cancellation.toolName }),
            },
          }),
      ...(ack.status === "duplicate" ? { replayed: true } : {}),
      querying: false,
    };
  }
  // 弱信号（无 steerWorker 结果 / 命令、目标或代次不匹配 / 查询未命中 / 重复或不匹配 ACK）：
  // 不得把已确认终态结果抹回 unknown，不得抹掉取消详情或 cancellationUnconfirmed（显式整体停止）
  // 状态，也不得把不匹配的 accepted 当成已送达；终态仅收敛查询中标记。
  if (isTerminalResult(entry.status)) {
    return entry.querying ? { ...entry, querying: false } : entry;
  }
  if (ack.status === "failed" && ack.reasonCode === "fault.command.queryUnavailable") {
    return { ...entry, status: "unknown", querying: false };
  }
  if (ack.status === "accepted" || ack.status === "duplicate") {
    // steerWorker 的终态业务结果必须随 ACK.result 返回（且身份/目标/代次匹配）；
    // 缺失或不匹配结果不能当作已送达。
    return { ...entry, status: "unknown", querying: false };
  }
  if (ack.commandId !== entry.commandId || ack.result !== undefined) {
    // 命令身份不匹配或携带不匹配业务结果的 ACK 不是权威领域拒绝；只按弱信号收敛，避免误解锁。
    return {
      ...entry,
      status: entry.status === "pending" ? "unknown" : entry.status,
      querying: false,
    };
  }
  return {
    ...entry,
    status: "rejected",
    ...(ack.reasonCode === undefined ? {} : { reasonCode: ack.reasonCode }),
    querying: false,
  };
}

/**
 * 已确认的终态业务结果（含 domain 拒绝与 cancellationUnconfirmed）。这类结果一旦写入，
 * 任何弱信号（晚到传输失败、无结果 ACK、查询未命中/不可用、过时/重复/不匹配 ACK）都不得降级。
 */
function isTerminalResult(status: DirectWorkerSteerLedgerStatus): boolean {
  return status !== "pending" && status !== "unknown";
}

export function isDirectWorkerSteerBlocking(
  entry: DirectWorkerSteerEntry | undefined,
): boolean {
  return (
    entry !== undefined &&
    (entry.status === "pending" ||
      entry.status === "unknown" ||
      entry.status === "cancellationUnconfirmed")
  );
}

export const directWorkerSteerLedger = new DirectWorkerSteerLedger();
