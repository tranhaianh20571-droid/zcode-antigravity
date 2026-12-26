// ============================================================
// Subagent Port - child agent execution boundary
// ============================================================

import type { AgentBackgroundedOutput, AgentOutput } from "../tools/agent.js";
import type { InputPreemptionControl } from "../tools/contract.js";
import type { Model, ModelSelection } from "../model/index.js";
import type { ModelRequestDependencies } from "../model/invocation-context.js";
import type { SessionId, ToolCallId, TurnId } from "./shared.js";
import type { TraceContext } from "../tracing/tracer.js";

export interface SubagentRunRequest {
  sessionId: SessionId;
  turnId?: TurnId;
  parentToolCallId: ToolCallId | string;
  agentType: string;
  description: string;
  prompt: string;
  /** Short responsibility label for an execution worker (`worker`); prompt-only, never a permission grant. */
  role?: string;
  /** Optional expert identity/methodology prompt shaping the worker's opening identity; prompt-only. */
  rolePrompt?: string;
  /** Optional acceptance criteria for a worker; prompt-only. */
  acceptanceCriteria?: string;
  /** User-explicit model reference for this call (only set when the user named a model). */
  requestedModel?: string;
  /** User-explicit reasoning effort for this call (only set when the user named an effort). */
  requestedReasoningEffort?: string;
  /** Built-in Intent worker strict read-only variant (no write tools, no worktree, no dispatch confirmation). */
  readOnly?: boolean;
  /** Explicit Host-managed isolated worktree request for a writable Worker (mutually exclusive with readOnly). */
  isolation?: "worktree";
  /** Groups isolated Workers that must share one dirty baseline snapshot. */
  isolationBatchId?: string;
  /** Bound Host-managed worktree cwd for an isolated Worker (set by the dispatcher; also reused on resume). */
  worktreeCwd?: string;
  /**
   * Host worktree binding executionId captured at first acquire; stable across SendMessage rework
   * (unlike per-turn lifecycle.executionId which rotates on each resume).
   */
  worktreeExecutionId?: string;
  /** Whether the bound worktree already has dependency directories (from Host acquire). */
  worktreeHasDependencies?: boolean;
  /** Optional dependency preparation note from Host acquire (offline miss, cross-drive copy, etc.). */
  worktreeDependencyNote?: string;
  callerCanReadOutputFile?: boolean;
  workingDirectory: string;
  workspaceRoot: string;
  trace: TraceContext;
}

/** 一次 Agent 调用派生的子代理身份；`agentId`、`childSessionId` 与 `SubagentSpawned` 载荷里的同名字段是同一份值。 */
export interface SubagentIdentity {
  agentId: string;
  childSessionId: SessionId;
  /** runner 为这次运行定下的输出文件，`metadata.json` 在同一目录；冷恢复按它找，不按当前存储配置推算。 */
  outputFile: string;
}

export interface SubagentRunOptions {
  signal?: AbortSignal;
  /** 未显式选模的 child 从父 Agent Loop 继承的不可变 Model。 */
  model?: Model;
  /** Core Server 对前台 child 的最高优先级 Selection；每个 child 仍自行创建 Model。 */
  modelOverride?: {
    selection: ModelSelection;
    requestDependencies?: ModelRequestDependencies;
    background: "deny" | "allow";
  };
  /**
   * child session 就绪、发出 `SubagentSpawned` 时同步回报身份，调用时刻一定早于 launch 返回或抛错。
   * child session 就绪之前就失败时不调用。Agent 工具据此把身份结构化写进父 transcript 的 tool part；
   * 有这份记录的 part，冷恢复的 SendMessage、启动对账、冷加载和子代理会话查询都只读它，不解析模型可见文本。
   * 升级前写下的旧 part 没有这份记录，冷加载、子代理会话查询与启动对账按原来的方式读回执文本。
   */
  onChildSessionReady?: (identity: SubagentIdentity) => void;
  /**
   * 调用方工具的输入抢占接管点。只有传了它，立即发送时前台等待中的 run 才会转后台；
   * 缺省时父级 abort 一律取消 child。
   */
  inputPreemption?: InputPreemptionControl;
}

export interface SubagentLaunchRequest extends SubagentRunRequest {
  /** 开关关闭时模型显式请求后台（run_in_background）。 */
  runInBackground?: boolean;
  /**
   * Agent 总在后台运行（开关打开，07-subagent.md「ZCode 当前实现」）：不看 runInBackground 与 profile；
   * 本次执行禁止后台时改为前台运行，不报错。
   */
  alwaysBackground?: boolean;
}

export type SubagentLaunchOptions = SubagentRunOptions;

export type SubagentStartRequest = SubagentRunRequest;

export type SubagentStartOptions = SubagentRunOptions;

export interface SubagentWaitOptions {
  signal?: AbortSignal;
}

export interface SubagentStopOptions {
  /** 胶囊只允许停止自己观察到的执行；SendMessage 恢复后旧身份失效。 */
  expectedExecutionId?: string;
  /**
   * 谁在停：TaskStop 传 "model"，App 停止传 "user"，系统路径（rewind、闲时任务收尾）不传。
   * 后台 agent 的 killed 通知据此写 "was stopped by ZCode" / "by user" / "was stopped"。
   */
  initiator?: "user" | "model";
  signal?: AbortSignal;
}

export interface SubagentSendMessageRequest {
  sessionId: SessionId;
  turnId?: TurnId;
  parentToolCallId: ToolCallId | string;
  to: string;
  /** 可选：只用于 UI 预览，缺省时用 message 的第一行；交付给 child 的只有 message。 */
  summary?: string;
  message: string;
  workingDirectory: string;
  workspaceRoot: string;
  trace: TraceContext;
}

export type SubagentSendMessageOptions = SubagentRunOptions;

export type SubagentSendMessageDelivery = "queued" | "steered" | "resumed_background";

export interface SubagentSendMessageResult {
  status: "success" | "failed";
  messageId: string;
  delivery?: SubagentSendMessageDelivery;
  message?: string;
  error?: string;
  agentId?: string;
  taskId?: string;
  outputFile?: string;
}

/** 用户 1 跳直达运行中 Worker 的结果；duplicate 由 V4 CommandInbox 在 ACK 层回放。 */
export type SubagentSteerWorkerStatus =
  | "accepted"
  | "staleGeneration"
  | "noReceiver"
  | "completed"
  /**
   * Ticket 05 Pass 5A-3c：已请求精准取消目标工具调用，但等待窗口内未确认停止（含取消通道异常）。
   * 纠偏**没有投递**；Worker 保持运行且不自动整体停止，是否整体停止只由用户显式操作决定。
   * 调用方不得据此放行替代动作，也不得把用户正文回落投给父模型或返回已接纳。
   */
  | "cancellationUnconfirmed";

/** Ticket 05 Pass 5A-3c：Worker 侧单调用精准取消的结果状态（cancelled/completed/failed 都表示已确认结束）。 */
export type WorkerToolCancellationStatus =
  | "cancelled"
  | "completed"
  | "failed"
  | "unsupported"
  | "notRunning"
  | "unconfirmed";

export interface WorkerToolCancellationResult {
  toolCallId: string;
  status: WorkerToolCancellationStatus;
  toolName?: string;
}

/** Ticket 05 Pass 5A-3c：父 runtime 在等待偏好读取前同步绑定的单次工具调用实例身份。 */
export interface WorkerToolCancellationTarget {
  toolCallId: string;
  toolName: string;
  startedAt: number;
  preciseStop: boolean;
  /**
   * Ticket 05 Pass 5A-3c：登记表分配的内部登记实例身份；只随绑定/取消选项进程内透传，
   * 不进入结果、模型、持久化或 V4。旧四字段快照/mock 省略时保持兼容。
   */
  registrationId?: string;
}

/**
 * Ticket 05 Pass 5A-3c：父 runtime 在异步偏好读取前同步锁定的取消目标。
 * - status="bound" 且 target=null：开始时没有可取消的唯一目标（无在途、多个并行、显式 toolCallId 不在快照），
 *   runner 绝不重新猜测，沿既有安全边界投递。
 * - status="failed"：绑定期取消通道（listActiveToolCalls）异常；启用取消时按 cancellationUnconfirmed 收口。
 * 省略整个字段表示直接 SubagentPort.steerWorker 调用者，沿用 runner 内显式/唯一在途选择。
 */
export type SubagentCancelTargetBinding =
  | { status: "bound"; target: WorkerToolCancellationTarget | null }
  | { status: "failed" };

export interface SubagentSteerWorkerRequest {
  /** 父会话；Worker 必须属于它。 */
  sessionId: SessionId;
  agentId: string;
  /** 目标运行代次；复用 RuntimeTaskSnapshot.executionId。 */
  executionId: string;
  /** 可选目标工具调用关联；5A-1 仅记录，5A-3c 起作为精准取消目标。 */
  toolCallId?: string;
  message: string;
  /** 幂等命令 ID；用于派生稳定的 steer inputId。 */
  commandId?: string;
  /**
   * Ticket 05 Pass 5A-3c：投递前先精准取消目标工具调用并等待确认停止。
   * 未确认停止时绝不投递（并发启动替代动作）。缺省/false = 只按既有安全边界投递。
   */
  cancelRunningTool?: boolean;
  /**
   * Ticket 05 Pass 5A-3c：父 runtime 在异步偏好读取前同步绑定的取消目标。
   * 存在时 runner 只复核该目标的确切身份，绝不重新猜测；省略时兼容直接 port 调用者的既有选择。
   */
  cancelTargetBinding?: SubagentCancelTargetBinding;
  /** Ticket 05 Pass 5A-3c：等待确认停止的窗口；缺省用执行器默认值。 */
  cancelTimeoutMs?: number;
  trace: TraceContext;
}

export interface SubagentSteerWorkerResult {
  status: SubagentSteerWorkerStatus;
  agentId: string;
  executionId: string;
  messageId?: string;
  delivery?: "steered" | "queued";
  /** noReceiver 等结果的机器可读原因，不用于流程分支以外的文案猜测。 */
  reason?: string;
  /** Ticket 05 Pass 5A-3c：实际发起过的精准取消结果（仅请求取消时存在）。 */
  cancellation?: WorkerToolCancellationResult;
}

export type SubagentTaskStatus =
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "killed"
  | "stopped"
  | "lost";

export interface SubagentTaskSnapshot {
  taskId: string;
  executionId?: string;
  agentId: string;
  agentType: string;
  description: string;
  status: SubagentTaskStatus;
  startedAt: Date;
  completedAt?: Date;
  childSessionId?: SessionId;
  parentToolCallId?: ToolCallId | string;
  /** Built-in Intent worker strict read-only variant; preserved across SendMessage resume. */
  readOnly?: boolean;
  /** Host-managed worktree isolation state; preserved across SendMessage resume. */
  isolation?: "worktree";
  worktreeCwd?: string;
  /** Host slot binding generation from first acquire; never rotated on SendMessage resume. */
  worktreeExecutionId?: string;
  /** Set once the worktree is merged/discarded and recycled; blocks SendMessage resume into a reused slot. */
  worktreeDisposed?: boolean;
  worktreeHasDependencies?: boolean;
  worktreeDependencyNote?: string;
  pid?: number;
  error?: string;
  output?: AgentOutput;
  outputFile?: string;
  notified?: boolean;
  /**
   * 后台启动的子代理这一轮已结束、还有自己的后台工作在运行（07-subagent.md「子代理自己的后台工作」）。
   * 任务仍是 running；child runtime 开始新的一轮时去掉，进入终态时去掉。
   */
  parked?: boolean;
}

export interface SubagentPort {
  /** 关闭准入，取消所属执行并等待真实执行和资源清理；不删除历史。 */
  close?(): Promise<void>;
  launch(request: SubagentLaunchRequest, options?: SubagentLaunchOptions): Promise<AgentOutput>;
  run(request: SubagentRunRequest, options?: SubagentRunOptions): Promise<AgentOutput>;
  start?(
    request: SubagentStartRequest,
    options?: SubagentStartOptions,
  ): Promise<AgentBackgroundedOutput>;
  backgroundTask?(taskId: string): Promise<SubagentTaskSnapshot | undefined>;
  getTask?(taskId: string): Promise<SubagentTaskSnapshot | undefined>;
  waitForTask?(
    taskId: string,
    options?: SubagentWaitOptions,
  ): Promise<SubagentTaskSnapshot | undefined>;
  stopTask?(
    taskId: string,
    options?: SubagentStopOptions,
  ): Promise<SubagentTaskSnapshot | undefined>;
  sendMessage?(
    request: SubagentSendMessageRequest,
    options?: SubagentSendMessageOptions,
  ): Promise<SubagentSendMessageResult>;
  /**
   * 用户 1 跳直达运行中 Worker：复用与 SendMessage 相同的 messageSink / steer 通道，
   * 只投递给当前执行代次运行中的任务，不冷恢复、不复活终态。
   */
  steerWorker?(request: SubagentSteerWorkerRequest): Promise<SubagentSteerWorkerResult>;
  /**
   * 释放 cwd / worktreeCwd 位于 directory 内的驻留子代理资源（docs/git/worktree.md §8.3 session/releaseUnderDirectory 扩展）：
   * 先等待已终态任务在 agentWork 中的 childRuntime.close() 收尾；仍有运行中轮次的子任务时全部不释放并返回 busy。
   * 只处理本端口管理的子代理，不修改 worktree 归属/回收状态。
   */
  releaseUnderDirectory?(directory: string): Promise<{ released: string[]; busy: string[] }>;
}

// ============================================================
// Worker Worktree Port - Host-managed isolated worktree boundary
// ============================================================
export interface WorkerWorktreeAcquireInput {
  agentId: string;
  executionId: string;
  batchId?: string;
}

export type WorkerWorktreeAcquireResult =
  | {
      ok: true;
      worktreeRoot: string;
      cwd: string;
      baselineHead: string;
      baselineTreeOid: string;
      carriedCount: number;
      hasDependencies: boolean;
      warmReused?: boolean;
      dependencyStatus?: "ready" | "installed" | "unchanged" | "unavailable" | "none";
      dependencyNote?: string;
    }
  | { ok: false; code: string; detail?: string };

export interface WorkerWorktreeInspectInput {
  agentId: string;
  executionId: string;
  includePatch?: boolean;
  maxBytes?: number;
}

export interface WorkerWorktreeFileChange {
  path: string;
  additions?: number;
  deletions?: number;
}

export interface WorkerWorktreeConflict {
  path: string;
  hunks?: string[];
}

export interface WorkerWorktreeInspectResult {
  status: "clean" | "has_changes" | "merged" | "discarded" | "missing";
  files: WorkerWorktreeFileChange[];
  summary: string;
  patch?: string;
  conflicts?: WorkerWorktreeConflict[];
}

export interface WorkerWorktreeMergeInput {
  agentId: string;
  executionId: string;
  operationId: string;
  commitMode?: "patch" | "commit";
  commitMessage?: string;
  /** 用户显式再授权 1 轮额外冲突返工（仅在用户明确同意后传入）。 */
  userAuthorizedRework?: boolean;
}

export type WorkerWorktreeMergeResult =
  | {
      status: "merged";
      operationId: string;
      appliedFiles: string[];
      commitSha?: string;
      cleaned: boolean;
    }
  | {
      status: "conflict";
      operationId: string;
      conflicts: WorkerWorktreeConflict[];
      autoReworkAvailable?: boolean;
      requiresUserDecision?: boolean;
      reworkRoundsUsed?: number;
    }
  | {
      status: "failed";
      operationId: string;
      code: string;
      detail?: string;
      unrecoveredPaths?: string[];
    };

export interface WorkerWorktreeDiscardInput {
  agentId: string;
  executionId: string;
  operationId?: string;
}

export interface WorkerWorktreeDiscardResult {
  status: "discarded" | "removal_leftover" | "already_absent" | "busy";
  detail?: string;
}

/** Host-side reverse port: the device Host alone owns directories, records, merge and cleanup. */
export interface WorkerWorktreePort {
  acquire(input: WorkerWorktreeAcquireInput): Promise<WorkerWorktreeAcquireResult>;
  inspect(input: WorkerWorktreeInspectInput): Promise<WorkerWorktreeInspectResult>;
  merge(input: WorkerWorktreeMergeInput): Promise<WorkerWorktreeMergeResult>;
  discard(input: WorkerWorktreeDiscardInput): Promise<WorkerWorktreeDiscardResult>;
}
