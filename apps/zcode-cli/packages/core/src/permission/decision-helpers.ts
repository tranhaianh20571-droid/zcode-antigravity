import {
  AMEND_WORKFLOW_TOOL_NAME,
  FILL_WORKFLOW_HOLE_TOOL_NAME,
  isAmendWorkflowOwnedPredecessor,
  isFillWorkflowHoleOwnedRun,
} from "@zcode/contracts";
import type {
  PermissionIntentCommandRunContext,
  PermissionWorkerDispatchContext,
} from "@zcode/shared/zcode-protocol-v4";
import type { PermissionContext, PermissionDecisionResult } from "./service.js";

/**
 * PermissionService 的结构化产出与工作流归属辅助（05d R4）：把稳定 reasonCode、单次确认
 * 选项策略、语言中立展示上下文与纯谓词从主仲裁流程拆出，保持服务主体可读。
 */
export function withIntentWorkerDispatch(
  base: PermissionDecisionResult,
  workerDispatch?: PermissionWorkerDispatchContext,
): PermissionDecisionResult {
  return {
    ...base,
    approvalMode: "user-once",
    optionsPolicy: "no-always-allow",
    reasonCode: "intentWorkerDispatch",
    ...(workerDispatch ? { workerDispatch } : {}),
  };
}

export function buildIntentCommandRunContext(
  context: PermissionContext,
  dangerous: boolean,
): PermissionIntentCommandRunContext {
  const input = context.input;
  const command =
    input && typeof input === "object" && !Array.isArray(input)
      ? (input as Record<string, unknown>).command
      : undefined;
  return {
    command: typeof command === "string" ? command : "",
    cwd: context.workingDirectory ?? context.workspaceRoot ?? "",
    dangerous,
    executionMode:
      context.mode === "guarded" || context.mode === "yolo" ? context.mode : "build",
  };
}

export function withIntentCommandRun(
  base: PermissionDecisionResult,
  context: PermissionContext,
  dangerous: boolean,
): PermissionDecisionResult {
  return {
    ...base,
    approvalMode: "user-once",
    optionsPolicy: "no-always-allow",
    reasonCode: "intentCommandRun",
    intentCommandRun: buildIntentCommandRunContext(context, dangerous),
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
