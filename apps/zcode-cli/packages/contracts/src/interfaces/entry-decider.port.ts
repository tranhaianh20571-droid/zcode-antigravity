// ============================================================
// Entry Decider Port - one-shot ambiguous user-submit routing boundary
// ============================================================

/**
 * Ticket 05 Pass 5A-2：入口单次 Decider 端口。
 *
 * 该端口只负责在「主模型」与「运行中 Worker」之间给出一次路由建议；不接受完整对话/文件内容或凭据，
 * 也不授予权限、租约或审批。调用方必须对返回值做本地复核与回落。
 */

export type EntryDeciderIntent = "reference" | "execute" | "correction";

export type EntryDeciderTarget =
  | { readonly kind: "main" }
  | { readonly kind: "worker"; readonly agentId: string };

/** 运行中 Worker 的最小只读摘要；`executionId` 复用 Core RuntimeTaskSnapshot。 */
export interface EntryDeciderWorkerSnapshot {
  readonly agentId: string;
  readonly executionId: string;
  /** 启动时的任务描述（适配器会再次截断，不携带完整 prompt）。 */
  readonly description?: string;
  readonly parked?: boolean;
}

export type EntryDeciderEntryKind = "user_submit" | "tool_loop" | "automation" | "system";

/** 门控与适配器共享的本地事实摘要；禁止在此加入对话历史、文件正文、工具输出或凭据。 */
export interface EntryDeciderFacts {
  readonly entry: EntryDeciderEntryKind;
  readonly permissionMode?: string;
  readonly readOnlyVerify: boolean;
  readonly pendingInteractions: number;
  readonly selectedWorkerId?: string;
  readonly inkAnchorPurpose?: "reference" | "target";
  readonly runningWorkers: readonly EntryDeciderWorkerSnapshot[];
}

export interface EntryDeciderRequest {
  readonly commandId: string;
  readonly sessionId: string;
  /** 引用已配置 Provider；API key 由适配器从该 Provider 配置读取，不出现在请求载荷中。 */
  readonly providerId: string;
  readonly model: string;
  readonly endpointPath?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  /** 本次用户提交正文（适配器按上限截断，不携带完整历史）。 */
  readonly userText: string;
  readonly facts: EntryDeciderFacts;
}

export interface EntryDeciderOutput {
  readonly target: EntryDeciderTarget;
  readonly intent: EntryDeciderIntent;
  /** 0..1；多问决策为目标与意图联合置信度（两题最高选项概率的较小值）。 */
  readonly confidence: number;
  readonly rationale?: string;
}

export interface EntryDeciderPort {
  /**
   * 最多一次单次决策。无可用服务、超时、网络/解析异常一律返回 `undefined`，由调用方安全回落主模型。
   */
  decide(request: EntryDeciderRequest): Promise<EntryDeciderOutput | undefined>;
}
