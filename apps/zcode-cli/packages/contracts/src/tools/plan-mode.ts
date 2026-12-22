// ============================================================
// Plan Mode Tools - generic review/confirm card (ExitPlanMode) & retired EnterPlanMode
// ============================================================

import { z } from "zod";
import {
  planReviewActionSchema,
  planReviewIntentGrantSchema,
  planReviewStageSchema,
} from "@zcode/shared/zcode-protocol-v4";
import type { CollaborationMode } from "../interfaces/session.port.js";
import type { TraceContext } from "../tracing/tracer.js";
import { toToolJsonSchema } from "./json-schema.js";

export const ENTER_PLAN_MODE_TOOL_NAME = "EnterPlanMode";
export const EXIT_PLAN_MODE_TOOL_NAME = "ExitPlanMode";

export const PLAN_MODE_MAX_PLAN_CHARS = 20_000;

export const EnterPlanModeInputSchema = z.object({}).strict();
export type EnterPlanModeInput = z.infer<typeof EnterPlanModeInputSchema>;
export const EnterPlanModeInputJsonSchema = toToolJsonSchema(EnterPlanModeInputSchema);

export const EnterPlanModeOutputSchema = z
  .object({
    message: z.string().min(1).describe("Retirement notice for EnterPlanMode."),
    previousMode: z
      .enum(["plan", "build", "edit", "yolo", "guarded", "auto"])
      .describe("Session mode before EnterPlanMode ran."),
    mode: z
      .enum(["plan", "build", "edit", "yolo", "guarded", "auto"])
      .describe("Current permission mode."),
    planEnabled: z.boolean().optional(),
    previousPlanEnabled: z.boolean().optional(),
  })
  .strict();
export type EnterPlanModeOutput = z.infer<typeof EnterPlanModeOutputSchema>;
export const EnterPlanModeOutputJsonSchema = toToolJsonSchema(EnterPlanModeOutputSchema);

export const ExitPlanModeAllowedPromptSchema = z
  .object({
    tool: z.enum(["Bash"]).describe("The tool this prompt applies to"),
    prompt: z
      .string()
      .describe('Semantic description of the action, e.g. "run tests", "install dependencies"'),
  })
  .strict();
export type ExitPlanModeAllowedPrompt = z.infer<typeof ExitPlanModeAllowedPromptSchema>;

// plan file 需要保存最终批准的原始字符串；空白校验只看 trim 后内容，不在 schema transform 阶段改写 plan。
const ExitPlanModePlanSchema = z
  .string()
  .min(1)
  .max(PLAN_MODE_MAX_PLAN_CHARS)
  .refine((value) => value.trim().length > 0, {
    message: "String must contain at least 1 character(s)",
  })
  .describe(
    "The summary, plan, or workflow deliverable to present to the user in the conversation.",
  );

export type ExitPlanModeStage = z.infer<typeof planReviewStageSchema>;
export type ExitPlanModeReviewAction = z.infer<typeof planReviewActionSchema>;
export type ExitPlanModeIntentGrant = z.infer<typeof planReviewIntentGrantSchema>;

export const ExitPlanModeInputSchema = z
  .object({
    plan: ExitPlanModePlanSchema,
    allowedPrompts: z
      .array(ExitPlanModeAllowedPromptSchema)
      .optional()
      .describe(
        "Prompt-based permissions needed to implement the plan. These describe categories of actions rather than specific commands.",
      ),
    label: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .optional()
      .describe(
        'Free-form card label such as "Plan", "Spec", "Tickets", "PRD", or "Design". Defaults from legacy stage or "Plan".',
      ),
    hasNextStage: z
      .boolean()
      .optional()
      .describe(
        "Legacy compatibility field; accepted silently and no longer adds approval actions.",
      ),
    intentGrant: planReviewIntentGrantSchema
      .optional()
      .describe(
        "Legacy compatibility field; accepted silently. Intent authorization is granted only by the authorization overlay when an out-of-bounds action is attempted.",
      ),
    stage: planReviewStageSchema
      .optional()
      .describe(
        'Legacy review stage kept for compatibility: "spec" maps to label="Spec", hasNextStage=true; "tickets" maps to label="Tickets"; "plan" maps to label="Plan".',
      ),
    artifacts: z
      .array(z.string().trim().min(1).max(1024))
      .max(64)
      .optional()
      .describe(
        "Read-only artifact file paths: any existing file inside the workspace, the experiments directory, or the session Gen UI directory. Invalid paths fail the tool call.",
      ),
  })
  .catchall(z.unknown());
export type ExitPlanModeInput = z.infer<typeof ExitPlanModeInputSchema>;
export const ExitPlanModeInputJsonSchema = toToolJsonSchema(ExitPlanModeInputSchema);

export const ExitPlanModeOutputSchema = z
  .object({
    plan: z.string().nullable().describe("The deliverable that was presented to the user."),
    approved: z
      .boolean()
      .describe(
        "Always false for ExitPlanMode: presenting a card is non-blocking and never means the user approved implementation.",
      ),
    presented: z
      .literal(true)
      .optional()
      .describe("True once the deliverable has been presented in the conversation."),
    previousMode: z
      .enum(["plan", "build", "edit", "yolo", "guarded", "auto"])
      .describe("Previous permission mode."),
    planEnabled: z.boolean().optional(),
    previousPlanEnabled: z.boolean().optional(),
    mode: z
      .enum(["plan", "build", "edit", "yolo", "guarded", "auto"])
      .describe("Current session mode after the review action."),
    allowedPrompts: z.array(ExitPlanModeAllowedPromptSchema).optional(),
    stage: planReviewStageSchema.optional(),
    label: z.string().optional(),
    hasNextStage: z.boolean().optional(),
    intentGrant: planReviewIntentGrantSchema.optional(),
    reviewAction: planReviewActionSchema.optional(),
    stayedInPlanMode: z.boolean().optional(),
  })
  .strict();
export type ExitPlanModeOutput = z.infer<typeof ExitPlanModeOutputSchema>;
export const ExitPlanModeOutputJsonSchema = toToolJsonSchema(ExitPlanModeOutputSchema);

export interface SessionModeTransitionInput {
  toolCallId?: string;
  traceContext?: TraceContext;
}

export interface EnterPlanModeTransitionResult {
  mode: CollaborationMode;
  previousMode: CollaborationMode;
  planEnabled?: boolean;
  previousPlanEnabled?: boolean;
}

export interface ExitPlanModeTransitionResult {
  mode: Exclude<CollaborationMode, "plan">;
  previousMode: CollaborationMode;
  planEnabled?: boolean;
  previousPlanEnabled?: boolean;
}

export interface SessionModePort {
  supportsPermissionFullAccess?(): boolean;
  isPlanEnabled?(): boolean;
  getGovernanceMode?(): "native" | "intent";
  getMode(): CollaborationMode;
  getPrePlanMode(): Exclude<CollaborationMode, "plan"> | undefined;
  /** 授予本 turn 有界意图租约（Intent 模式审阅/授权批准后调用）。 */
  grantIntentScopes?(
    scopes: readonly string[],
    options?: { summary?: string; targetPaths?: readonly string[] },
  ): void;
  enterPlanMode(input?: SessionModeTransitionInput): Promise<EnterPlanModeTransitionResult>;
  exitPlanMode(input?: SessionModeTransitionInput): Promise<ExitPlanModeTransitionResult>;
}
