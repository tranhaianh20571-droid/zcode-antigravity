import type {
  PermissionBrokerRequest,
  PermissionBrokerResult,
} from "@zcode/contracts";
import type { ZCodeUserInputQuestion, ZCodeUserInputResponse } from "@zcode/shared";
import {
  planReviewActionSchema,
  planReviewActionsForGate,
  planReviewGateSchema,
  planReviewStageSchema,
  type PlanReviewAction,
  type PlanReviewGate,
  type PlanReviewStage,
} from "@zcode/shared/zcode-protocol-v4";
import type { V4InteractionAnswer } from "../zcode-protocol-v4/interaction-registry.js";

// ExitPlanMode 计划审批的问答归一与审阅闸门决议；从 interaction-broker.ts 拆出，
// 原因：Ticket 03 增加阶段出口后 broker 超过 max-lines 上限，这里保持唯一实现、仅移动位置。
const EXIT_PLAN_MODE_APPROVAL_QUESTION = "Review this deliverable.";
const EXIT_PLAN_MODE_APPROVAL_APPROVE = "approve";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function v4AnswerToPlanApprovalResponse(answer: V4InteractionAnswer): ZCodeUserInputResponse {
  // 同 v4AnswerToUserInputResponse——host adapter 收敛路径直传
  // action/content，planApprovalResponseToBrokerResult 继续做 approve/feedback 归一。
  if (answer.action) {
    const content = { ...(answer.content ?? {}) };
    if (answer.reviewAction) content.reviewAction = answer.reviewAction;
    return answer.action === "accept"
      ? { action: "accept", content }
      : { action: answer.action };
  }
  if (answer.reviewAction) {
    const feedback = answer.freeText?.trim();
    return {
      action: "accept",
      content: {
        ...(answer.content ?? {}),
        reviewAction: answer.reviewAction,
        ...(feedback ? { answer: feedback } : {}),
      },
    };
  }
  if (answer.optionId === "allowOnce" || answer.optionId === "allowAlways") {
    return {
      action: "accept",
      content: { answer: EXIT_PLAN_MODE_APPROVAL_APPROVE },
    };
  }
  const feedback = answer.freeText?.trim();
  if (feedback) {
    return { action: "accept", content: { answer: feedback } };
  }
  return { action: "decline" };
}

export function createExitPlanModeApprovalQuestion(): ZCodeUserInputQuestion {
  return {
    header: "Review",
    options: [
      {
        description: "Approve and continue.",
        label: "Approve",
        value: EXIT_PLAN_MODE_APPROVAL_APPROVE,
      },
    ],
    question: EXIT_PLAN_MODE_APPROVAL_QUESTION,
  };
}

export function planApprovalResponseToBrokerResult(
  response: ZCodeUserInputResponse,
  request: PermissionBrokerRequest,
): PermissionBrokerResult {
  if (response.action !== "accept") {
    return {
      decision: "deny",
      reason: response.reason,
      resolvedAt: new Date(),
    };
  }

  const rawAnswer = normalizePlanApprovalAnswer(response.content);
  const reviewAction = readPlanReviewAction(response.reviewAction, response.content);
  if (reviewAction) {
    const gate = readPlanReviewGate(request.input);
    const stage = readPlanReviewStage(request.input);
    const hasNextStage = gate?.hasNextStage ?? stage === "spec";
    if (!planReviewActionsForGate({ stage, hasNextStage }).includes(reviewAction)) {
      return {
        decision: "deny",
        reason: `Review action ${reviewAction} is not available for this review card.`,
        resolvedAt: new Date(),
      };
    }
    if (reviewAction === "refine") {
      const feedback = readPlanRefineFeedback(rawAnswer, response.reason);
      if (feedback) {
        return {
          decision: "deny",
          reason: feedback,
          reasonSource: "plan_approval_feedback",
          resolvedAt: new Date(),
        };
      }
      return {
        decision: "deny",
        reason: response.reason ?? "Review revision requested.",
        resolvedAt: new Date(),
      };
    }
    // 审阅卡片授予 IntentGrant 的唯一写入路径是 ExitPlanMode handler（读取 reviewGate.intentGrant
    // 并带 summary/targetPaths 调 sessionModePort）；broker 结果不再重复携带租约字段。
    return {
      decision: "allow",
      reason: response.reason,
      reviewAction,
      resolvedAt: new Date(),
    };
  }

  if (rawAnswer === EXIT_PLAN_MODE_APPROVAL_APPROVE) {
    return {
      decision: "allow",
      reason: response.reason,
      resolvedAt: new Date(),
    };
  }

  if (!rawAnswer) {
    return {
      decision: "deny",
      reason: response.reason,
      resolvedAt: new Date(),
    };
  }

  return {
    decision: "deny",
    reason: rawAnswer,
    reasonSource: "plan_approval_feedback",
    resolvedAt: new Date(),
  };
}

export function readPlanReviewGate(input: unknown): PlanReviewGate | undefined {
  if (!isRecord(input)) return undefined;
  const parsed = planReviewGateSchema.safeParse(input.reviewGate);
  return parsed.success ? parsed.data : undefined;
}

export function readPlanReviewStage(input: unknown): PlanReviewStage | undefined {
  if (!isRecord(input)) return undefined;
  const gate = readPlanReviewGate(input);
  if (gate?.stage) return gate.stage;
  const parsed = planReviewStageSchema.safeParse(input.stage);
  return parsed.success ? parsed.data : undefined;
}

export function readPlanReviewAction(
  responseAction: unknown,
  content: Record<string, unknown> | undefined,
): PlanReviewAction | undefined {
  const candidate = responseAction ?? content?.reviewAction;
  const parsed = planReviewActionSchema.safeParse(candidate);
  return parsed.success ? parsed.data : undefined;
}

export function readPlanRefineFeedback(
  rawAnswer: string | undefined,
  reason: string | undefined,
): string | undefined {
  const feedback = rawAnswer?.trim();
  if (!feedback) return undefined;
  if (
    feedback === EXIT_PLAN_MODE_APPROVAL_APPROVE ||
    feedback === "approveContinue" ||
    feedback === "approveImplement" ||
    feedback === "saveOnly" ||
    feedback === "refine"
  ) {
    const trimmedReason = reason?.trim();
    return trimmedReason && trimmedReason.length > 0 ? trimmedReason : undefined;
  }
  return feedback;
}

export function normalizePlanApprovalAnswer(
  content: Record<string, unknown> | undefined,
): string | undefined {
  if (!content) {
    return undefined;
  }
  const answers = isRecord(content.answers) ? content.answers : {};
  const answer = normalizeAnswerValue(
    answers[EXIT_PLAN_MODE_APPROVAL_QUESTION] ?? content.answer_0 ?? content.answer,
  )?.trim();
  return answer && answer.length > 0 ? answer : undefined;
}

export function normalizeAnswerValue(value: unknown): string | undefined {
  if (typeof value === "string") {
    // 旧客户端曾用空字符串表示跳过；统一丢弃 blank，避免其进入
    // answers 后被 core 当作用户偏好。非空答案同时在协议边界去除外围空白。
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (Array.isArray(value)) {
    return value
      .map((item) => (typeof item === "string" ? item.trim() : ""))
      .filter((item) => item.length > 0)
      .join(", ");
  }
  return undefined;
}
