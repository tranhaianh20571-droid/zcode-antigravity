import {
  AMEND_WORKFLOW_TOOL_NAME,
  FILL_WORKFLOW_HOLE_TOOL_NAME,
  isAmendWorkflowOwnedPredecessor,
  isFillWorkflowHoleOwnedRun,
} from "@zcode/contracts";
import type {
  PermissionIntentCommandRunConfirmReason,
  PermissionIntentCommandRunContext,
  PermissionWorkerDispatchContext,
} from "@zcode/shared/zcode-protocol-v4";
import { assessBashCommandReadOnly } from "../tool/handlers/bash-semantics.js";
import type { PermissionContext, PermissionDecisionResult } from "./service.js";

/**
 * PermissionService 的结构化产出与工作流归属辅助（05d R4）：把稳定 reasonCode、单次确认
 * 选项策略、语言中立展示上下文与纯谓词从主仲裁流程拆出，保持服务主体可读。
 */
export function withIntentWorkerDispatch(
  base: PermissionDecisionResult,
  workerDispatch?: PermissionWorkerDispatchContext,
): PermissionDecisionResult {
  // 保留 approvalMode=user-once（跳 Hook、无持久建议规则），由 v4 选项策略额外投放纯内存单轮的 allowTurn；
  // v3 legacy 客户端经 toLegacyPermissionOptionsPolicy 降级为 no-always-allow，不会看到半实现选项。
  return {
    ...base,
    approvalMode: "user-once",
    optionsPolicy: "worker-dispatch-turn-allow",
    reasonCode: "intentWorkerDispatch",
    ...(workerDispatch ? { workerDispatch } : {}),
  };
}

/**
 * Intent 子代理派发分流（先于只读放行判定，防权限洗白）：
 * - read_only_ok：只读子代理免审批；
 * - worker_dispatch：本轮已获 allowTurn 内存布尔且非子代理 runtimeScope 时直接放行（ruleId: mode.intent.workerDispatchTurnAuthorized），
 *   否则走带 allowTurn 选项的单轮 Worker 派发确认（项目 deny/ask 在 checkPermission 顶部已先行判定）。
 * 拆在 decision-helpers 中以避免 permission/service.ts 超过单文件 800 行上限。
 */
export function resolveIntentSubagentPermissionDecision(
  context: PermissionContext,
  intentSubagentAction: "read_only_ok" | "worker_dispatch" | undefined,
  workerDispatch: PermissionWorkerDispatchContext | undefined,
  allow: (ruleId: string, reason: string) => PermissionDecisionResult,
  ask: (ruleId: string, reason: string) => PermissionDecisionResult,
): PermissionDecisionResult | undefined {
  if (intentSubagentAction === "read_only_ok") {
    return allow(
      "mode.intent.readOnlySubagent",
      "Intent mode allows read-only subagents without approval",
    );
  }
  if (intentSubagentAction === "worker_dispatch") {
    if (context.intentWorkerDispatchAuthorized === true && context.runtimeScope !== "subagent") {
      return allow(
        "mode.intent.workerDispatchTurnAuthorized",
        "Intent mode turn-scoped Worker dispatch authorization allows this Worker action",
      );
    }
    return withIntentWorkerDispatch(
      ask(
        "mode.intent.workerDispatch",
        "Intent mode requires confirmation before dispatching or resuming a writable execution Worker",
      ),
      workerDispatch,
    );
  }
  return undefined;
}

function readTrimmedNonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * 原生命令确认上下文：confirmReason 优先取只读能力判定时同一次解析写入的 intentCommandConfirmReason；
 * 仅当外部手工构造 capability（未走 resolveBashPermissionCapability）缺该字段时，用同源单次解析补齐。
 */
export function buildIntentCommandRunContext(
  context: PermissionContext,
  dangerous: boolean,
  capability?: { intentCommandConfirmReason?: PermissionIntentCommandRunConfirmReason },
): PermissionIntentCommandRunContext {
  const input = context.input;
  const record =
    input && typeof input === "object" && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : undefined;
  const description = readTrimmedNonEmpty(record?.description);
  const riskNote = readTrimmedNonEmpty(record?.risk_note);
  const command = typeof record?.command === "string" ? record.command : "";
  const parsedFallback = command ? assessBashCommandReadOnly(command).confirmReason : undefined;
  const confirmReason: PermissionIntentCommandRunConfirmReason =
    capability?.intentCommandConfirmReason ??
      parsedFallback ?? {
        kind: "unknown_command",
        ...(command.trim() ? { segment: command.trim().slice(0, 80) } : {}),
      };
  return {
    command,
    cwd: context.workingDirectory ?? context.workspaceRoot ?? "",
    dangerous,
    executionMode: context.mode === "guarded" || context.mode === "yolo" ? context.mode : "build",
    ...(description ? { description } : {}),
    ...(riskNote ? { riskNote } : {}),
    confirmReason,
  };
}

export function withIntentCommandRun(
  base: PermissionDecisionResult,
  context: PermissionContext,
  dangerous: boolean,
  capability?: { intentCommandConfirmReason?: PermissionIntentCommandRunConfirmReason },
): PermissionDecisionResult {
  return {
    ...base,
    approvalMode: "user-once",
    // v4 三选项：只允许这一条（allowOnce，不授予整轮）/ 允许本轮运行命令（allowTurn）/ 拒绝；v3 降级 no-always-allow。
    optionsPolicy: "command-run-turn-allow",
    reasonCode: "intentCommandRun",
    intentCommandRun: buildIntentCommandRunContext(context, dangerous, capability),
  };
}

export function withIntentDirectProjectMutationDenied(
  base: PermissionDecisionResult,
): PermissionDecisionResult {
  return { ...base, reasonCode: "intentDirectProjectMutationDenied" };
}

export function withIntentDirectExecutionDenied(
  base: PermissionDecisionResult,
): PermissionDecisionResult {
  return { ...base, reasonCode: "intentDirectExecutionDenied" };
}

export function withGuardedSingleUseAsk(base: PermissionDecisionResult): PermissionDecisionResult {
  // 危险命令单次确认由 approvalMode=user-once 约束（UI 裁掉始终允许/持久化更新）；
  // 不写 optionsPolicy，保留既有 Guarded 弹窗的「切换到完全访问」入口语义。
  return {
    ...base,
    approvalMode: "user-once",
    reasonCode: "dangerousCommand",
  };
}

export function isOwnedWorkflowAmend(context: PermissionContext): boolean {
  if (!context.input || typeof context.input !== "object") return false;
  const input = context.input as Record<string, unknown>;
  // 谓词本体住在契约里：就地调并发落回修订时读的必须是同一条规则，不能各写一遍。
  if (context.toolName === AMEND_WORKFLOW_TOOL_NAME) {
    return isAmendWorkflowOwnedPredecessor(input.predecessor);
  }
  if (context.toolName === FILL_WORKFLOW_HOLE_TOOL_NAME) {
    return isFillWorkflowHoleOwnedRun(input.hole);
  }
  return false;
}
