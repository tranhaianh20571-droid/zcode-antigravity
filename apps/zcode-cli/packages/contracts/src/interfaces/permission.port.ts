// ============================================================
// Permission Broker Port - async client permission boundary
// ============================================================

import type { PermissionDecision } from "../events/session.events.js";
import type { ModelToolSideEffectScope } from "../model/index.js";
import type { CollaborationMode, RiskLevel } from "./session.port.js";
import type { InteractionRequestOrigin, SessionId, ToolCallId, TraceId, TurnId } from "./shared.js";
import type {
  PermissionDocEditContext,
  PermissionIntentCommandRunContext,
  PermissionWorkerDispatchContext,
} from "@zcode/shared/zcode-protocol-v4";
import type { ExitPlanModeReviewAction } from "../tools/plan-mode.js";

export type PermissionRuleBehavior = "allow" | "deny" | "ask";

export const PermissionCapabilityGroup = {
  OfficialCua: "official_cua",
} as const;

export type PermissionCapabilityGroup =
  (typeof PermissionCapabilityGroup)[keyof typeof PermissionCapabilityGroup];

export interface PermissionRuleValue {
  toolName: string;
  ruleContent?: string;
}

export interface PermissionRuleset {
  /** 群协作任务的记忆授权仅在当前 session 内生效。 */
  scope?: "session";
  version?: 1;
  allow?: PermissionRuleValue[];
  deny?: PermissionRuleValue[];
  ask?: PermissionRuleValue[];
  mode?: CollaborationMode;
  [key: string]: unknown;
}

export type PermissionUpdate = {
  type: "addRules";
  behavior: PermissionRuleBehavior;
  rules: PermissionRuleValue[];
};

// 修改原因：workflow Refine 与 plan 反馈同构——
// deny + reason 只有携带专用 source 才允许被升级为真实 user message。
export type PermissionBrokerReasonSource = "plan_approval_feedback" | "workflow_refine_feedback";

/**
 * Narrows the option set a permission ask may offer. `no-always-allow` drops the
 * persistent project rule option: some tools carry different code on every call
 * (CreateWorkflow scripts), so "always allow" would permanently disable the gate
 * rather than remember a comparable decision. `session-always-allow` replaces the
 * persistent rule with a session-scoped one that lives only in the runtime's memory.
 * `worker-dispatch-turn-allow` offers a turn-scoped Worker dispatch grant on v4 (without any
 * permissionUpdates) and degrades to `no-always-allow` on legacy v3 clients.
 * `command-run-turn-allow` offers [allowOnce (this command only), allowTurn (this turn's commands), deny]
 * on v4 (without any permissionUpdates) and degrades to `no-always-allow` on legacy v3 clients.
 * `doc-edit-batch` offers [allowOnce, deny] only (no allowTurn, no allowAlways, no permissionUpdates)
 * and degrades to `no-always-allow` on legacy v3 clients.
 */
export type PermissionOptionsPolicy =
  | "no-always-allow"
  | "session-always-allow"
  | "worker-dispatch-turn-allow"
  | "command-run-turn-allow"
  | "doc-edit-batch";

export interface PermissionBrokerRequest {
  approvalMode?: "user-once";
  requestId: string;
  sessionId: SessionId;
  turnId?: TurnId;
  traceId: TraceId;
  toolCallId: ToolCallId;
  toolName: string;
  input: unknown;
  mode: CollaborationMode;
  ruleId: string;
  reasonCode?: string;
  reason: string;
  riskLevel: RiskLevel;
  sideEffectScope?: ModelToolSideEffectScope;
  suggestedPermissionUpdates?: PermissionUpdate[];
  optionsPolicy?: PermissionOptionsPolicy;
  /** Intent 执行层 Worker 派发/恢复确认的结构化上下文。 */
  workerDispatch?: PermissionWorkerDispatchContext;
  /** Intent 主 Agent 本轮运行命令确认的结构化上下文。 */
  intentCommandRun?: PermissionIntentCommandRunContext;
  /** Intent 主 Agent 纯文档修改总卡的结构化上下文。 */
  docEdit?: PermissionDocEditContext;
  requestedAt: Date;
  origin?: InteractionRequestOrigin;
  /** Antigravity child/subagent attribution bubbled from a child permission request. */
  childSessionId?: SessionId | string;
  subagentRole?: string;
}

export interface PermissionBrokerResult {
  decision: PermissionDecision;
  reason?: string;
  /** V4 permission feedback 需要保留 provider-visible 原文；只由 broker 结果携带。 */
  preserveReasonFormatting?: boolean;
  reasonSource?: PermissionBrokerReasonSource;
  modifiedInput?: unknown;
  /** 计划审阅闸门用户决议动作（ExitPlanMode）；缺省等同旧的批准/拒绝语义。 */
  reviewAction?: ExitPlanModeReviewAction;
  permissionUpdates?: PermissionUpdate[];
  /**
   * Session-scoped grants ("Always allow in this session"). Applied to the runtime's
   * in-memory session ruleset only; never persisted with `permissionUpdates`. Synthesized
   * by the broker on the answer side because the wire option schema is strict.
   */
  sessionPermissionUpdates?: PermissionUpdate[];
  /**
   * Intent「批准并允许本轮后续派发」信号：由 broker 在 v4 应答侧识别 allowTurn 合成，只写入 Core
   * runtime 的纯内存单轮布尔（不写 permissionUpdates、不落项目规则、不跨轮、不传子代理）。
   */
  grantTurnWorkerDispatch?: boolean;
  /**
   * Intent「允许本轮运行命令」信号：仅当请求 optionsPolicy 为 "command-run-turn-allow" 且用户在 v4 选了
   * allowTurn 时由 broker 合成（不含任何 permissionUpdates）；与 grantTurnWorkerDispatch 严格隔离。
   * 点 allowOnce（只允许这一条）不会携带本字段，Core 因此只放行单条、不授予整轮。
   */
  grantTurnCommandRun?: boolean;
  /**
   * Intent 纯文档修改总卡（optionsPolicy "doc-edit-batch"）用户勾选/批准的路径集合：仅在 allow 且
   * answer.content.approvedPaths 为合法字符串数组时由 broker 透传；缺省表示全选；deny 永远不附带。
   * Core 侧仍会做严格子集二次校验，绝不信任集合外路径。
   */
  approvedDocPaths?: readonly string[];
  /**
   * Fields the user changed in the confirmation window before approving, keyed by the tool's own
   * input field names; `null` means "back to the field's default". Carried only on an allow and
   * applied only by a tool that declares `applyInputAdjustments` (CreateWorkflow and
   * AmendWorkflow: docs/dynamic-workflow/launch.md「Adjusting the settings in the window」).
   * Synthesized by the broker from the v4 answer's `content`.
   */
  inputAdjustments?: Readonly<Record<string, unknown>>;
  resolvedAt?: Date;
}

export interface PermissionBrokerRequestOptions {
  /** 带提交副作用的应答先取得唯一胜者；失败保留用户审批，Hook 不再竞争。 */
  claimResponse?: () => boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface PermissionBrokerPort {
  requestPermission(
    request: PermissionBrokerRequest,
    options?: PermissionBrokerRequestOptions,
  ): Promise<PermissionBrokerResult> & {
    /** 异步登记时必须提供；缺省表示调用内同步登记。仅表示可响应，不持有授权状态。 */
    readonly registered?: Promise<void>;
  };
}
