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
    "The summary, plan, or workflow deliverable to present to the user for review or intent authorization.",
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
        'Free-form card label such as "Review", "Spec", "Tickets", "PRD", or "Intent". Defaults from legacy stage or "Review".',
      ),
    hasNextStage: z
      .boolean()
      .optional()
      .describe(
        "True when this is an intermediate step of a user multi-step workflow; adds an approve-and-continue action.",
      ),
    intentGrant: planReviewIntentGrantSchema
      .optional()
      .describe(
        "In Intent mode, request a turn-scoped intent grant (scope, summary, optional targetPaths) when the user approves implementation.",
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
        "Reviewable artifact file paths inside the experiments directory, session Gen UI directory, or configured planning artifact directories. Invalid paths fail the tool call.",
      ),
  })
  .catchall(z.unknown());
export type ExitPlanModeInput = z.infer<typeof ExitPlanModeInputSchema>;
export const ExitPlanModeInputJsonSchema = toToolJsonSchema(ExitPlanModeInputSchema);

export const ExitPlanModeOutputSchema = z
  .object({
    plan: z.string().nullable().describe("The deliverable that was approved by the user."),
    approved: z.literal(true).describe("True when the user approved or saved the reviewed output."),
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
