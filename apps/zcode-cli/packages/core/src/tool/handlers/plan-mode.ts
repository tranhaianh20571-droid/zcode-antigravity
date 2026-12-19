// ============================================================
// Plan Mode Tool Handlers
// ============================================================

import { readFile } from "node:fs/promises";
import {
  CoreErrorType,
  ENTER_PLAN_MODE_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
  EnterPlanModeInputJsonSchema,
  EnterPlanModeInputSchema,
  EnterPlanModeOutputJsonSchema,
  EnterPlanModeOutputSchema,
  ExitPlanModeInputJsonSchema,
  ExitPlanModeInputSchema,
  ExitPlanModeOutputJsonSchema,
  ExitPlanModeOutputSchema,
  createCoreError,
  isFileSystemPortError,
  type EnterPlanModeOutput,
  type ExitPlanModeInput,
  type ExitPlanModeOutput,
  type ToolPermissionSpec,
} from "@zcode/contracts";
import {
  isPlanReviewActionAllowedForStage,
  planReviewActionSchema,
  planReviewGateSchema,
  planReviewGateViewForStage,
  type PlanReviewAction,
  type PlanReviewGate,
  type PlanReviewStage,
} from "@zcode/shared/zcode-protocol-v4";
import type {
  ToolEntry,
  ToolExecutionContext,
  ToolHandler,
  ToolInputResolutionContext,
  ToolInputResolutionResult,
} from "../types.js";
import { writeApprovedPlanFile } from "../../runtime/helpers/plan-file-continuity.js";
import {
  hashPlanReviewArtifactContent,
  resolvePlanReviewArtifactPath,
} from "../../permission/plan-mode-policy.js";
import {
  ENTER_PLAN_MODE_PROVIDER_DESCRIPTION,
  createEnterPlanModeProviderDescription,
  EXIT_PLAN_MODE_MODEL_INSTRUCTIONS,
} from "./plan-mode-prompts.js";

const MAX_PLAN_MODE_MODEL_BYTES = 100_000;
const EXIT_PLAN_MODE_RESOLVE_FAILURE_CODE = 1;
const PLAN_ARTIFACT_CHANGED_MESSAGE =
  "Plan artifacts changed after review. Call ExitPlanMode again to submit the updated artifacts for review.";

const EXIT_PLAN_MODE_DESCRIPTION = EXIT_PLAN_MODE_MODEL_INSTRUCTIONS[0];

export const enterPlanModeHandler: ToolHandler = async (input, context) => {
  EnterPlanModeInputSchema.parse(input);
  assertSessionModePort(context, ENTER_PLAN_MODE_TOOL_NAME);

  const transition = await context.sessionModePort.enterPlanMode({
    toolCallId: context.toolCallId,
    traceContext: {
      traceId: context.traceId,
      spanId: context.spanId,
      parentSpanId: context.parentSpanId,
      turnId: context.turnId,
    },
  });

  return {
    message:
      "Entered plan mode. You should now focus on exploring the codebase and designing an implementation approach.",
    mode: transition.mode,
    previousMode: transition.previousMode,
    planEnabled: transition.planEnabled,
    previousPlanEnabled: transition.previousPlanEnabled,
  } satisfies EnterPlanModeOutput;
};

export const exitPlanModeHandler: ToolHandler = async (input, context) => {
  const parsed = ExitPlanModeInputSchema.parse(input) as ExitPlanModeInput;
  assertSessionModePort(context, EXIT_PLAN_MODE_TOOL_NAME);

  if (
    !(context.sessionModePort.isPlanEnabled?.() ?? context.sessionModePort.getMode() === "plan")
  ) {
    throw createCoreError(
      CoreErrorType.InvalidStateTransition,
      "You are not in plan mode. This tool is only for exiting plan mode after writing a plan. If your plan was already approved, continue with implementation.",
      {
        context: {
          toolCallId: context.toolCallId,
          toolName: EXIT_PLAN_MODE_TOOL_NAME,
        },
        recoverable: true,
      },
    );
  }

  const reviewGate = readExitPlanModeReviewGate(input);
  const stage: PlanReviewStage = reviewGate?.stage ?? parsed.stage ?? "plan";
  // 修复原因：不认识阶段按钮的客户端（旧 UI、3B 落地前的桌面端）只会回一个「批准」。
  // Spec 阶段若按旧语义默认 approveImplement，批准 Spec 就会退出 Plan 直接实施，正是
  // 两段审阅要避免的问题；Spec 阶段的默认批准因此是「继续拆 Tickets」，其余阶段保持旧语义。
  const reviewAction =
    readExitPlanModeReviewAction(input) ??
    (stage === "spec" ? "approveContinue" : "approveImplement");
  if (!isPlanReviewActionAllowedForStage(stage, reviewAction)) {
    throw createCoreError(
      CoreErrorType.InvalidStateTransition,
      `Review action ${reviewAction} is not available for plan review stage ${stage}.`,
      {
        context: {
          toolCallId: context.toolCallId,
          toolName: EXIT_PLAN_MODE_TOOL_NAME,
          reviewAction,
          stage,
        },
        recoverable: true,
      },
    );
  }
  if (reviewAction === "refine") {
    throw createCoreError(
      CoreErrorType.InvalidStateTransition,
      "Plan refinement must be resolved as plan approval feedback before tool execution.",
      {
        context: {
          toolCallId: context.toolCallId,
          toolName: EXIT_PLAN_MODE_TOOL_NAME,
          reviewAction,
          stage,
        },
        recoverable: true,
      },
    );
  }

  await assertPlanReviewArtifactsUnchanged({
    context,
    reviewGate,
  });

  await persistApprovedPlanFileBeforeExitPlanMode({
    context,
    plan: parsed.plan,
  });

  if (reviewAction === "approveContinue" || reviewAction === "saveOnly") {
    const currentMode = context.sessionModePort.getMode();
    return {
      allowedPrompts: parsed.allowedPrompts,
      approved: true,
      planEnabled: true,
      previousPlanEnabled: true,
      mode: currentMode,
      plan: parsed.plan,
      previousMode: currentMode,
      stage,
      reviewAction,
      stayedInPlanMode: true,
    } satisfies ExitPlanModeOutput;
  }

  const transition = await context.sessionModePort.exitPlanMode({
    toolCallId: context.toolCallId,
    traceContext: {
      traceId: context.traceId,
      spanId: context.spanId,
      parentSpanId: context.parentSpanId,
      turnId: context.turnId,
    },
  });

  return {
    allowedPrompts: parsed.allowedPrompts,
    approved: true,
    planEnabled: transition.planEnabled,
    previousPlanEnabled: transition.previousPlanEnabled,
    mode: transition.mode,
    plan: parsed.plan,
    previousMode: transition.previousMode,
    stage,
    reviewAction,
    stayedInPlanMode: false,
  } satisfies ExitPlanModeOutput;
};

async function resolveExitPlanModeInput(
  input: unknown,
  resolutionContext: ToolInputResolutionContext,
): Promise<ToolInputResolutionResult> {
  const parsed = ExitPlanModeInputSchema.safeParse(input);
  if (!parsed.success) {
    return {
      result: false,
      errorCode: EXIT_PLAN_MODE_RESOLVE_FAILURE_CODE,
      message: `Invalid ExitPlanMode input: ${
        parsed.error.issues[0]?.message ?? "schema validation failed"
      }`,
    };
  }
  const workspaceRoot = resolutionContext.workspaceRoot ?? resolutionContext.workingDirectory ?? ".";
  const workingDirectory = resolutionContext.workingDirectory ?? workspaceRoot;
  const stage: PlanReviewStage = parsed.data.stage ?? "plan";
  const artifacts: PlanReviewGate["artifacts"] = [];
  for (const rawPath of parsed.data.artifacts ?? []) {
    const resolved = resolvePlanReviewArtifactPath({
      rawPath,
      workingDirectory,
      workspaceRoot,
      planArtifactDirectories: resolutionContext.planArtifactDirectories,
      genUiOutputDirectory: resolutionContext.genUiOutputDirectory,
      runtimeScope: resolutionContext.runtimeScope,
    });
    if (!resolved.ok) {
      return {
        result: false,
        errorCode: EXIT_PLAN_MODE_RESOLVE_FAILURE_CODE,
        message: `Invalid plan artifact path "${rawPath}": ${resolved.reason}`,
      };
    }
    const content = await readPlanReviewArtifactContent(
      { fileSystemPort: resolutionContext.fileSystemPort },
      resolved.absolutePath,
    );
    if (content === undefined) {
      return {
        result: false,
        errorCode: EXIT_PLAN_MODE_RESOLVE_FAILURE_CODE,
        message: `Invalid plan artifact path "${rawPath}": the file could not be read.`,
      };
    }
    artifacts.push({
      path: resolved.absolutePath,
      contentHash: hashPlanReviewArtifactContent(content),
    });
  }
  const reviewGate: PlanReviewGate = {
    stage,
    view: planReviewGateViewForStage(stage),
    artifacts,
  };
  // 审阅元数据只由 runtime 计算；模型入参里的 reviewGate/reviewAction 一律丢弃，避免自报决议。
  const {
    reviewGate: _ignoredReviewGate,
    reviewAction: _ignoredReviewAction,
    ...base
  } = parsed.data as Record<string, unknown>;
  return {
    result: true,
    input: {
      ...base,
      stage,
      reviewGate,
    },
  };
}

async function assertPlanReviewArtifactsUnchanged(input: {
  context: ToolExecutionContext;
  reviewGate: PlanReviewGate | undefined;
}): Promise<void> {
  const artifacts = input.reviewGate?.artifacts ?? [];
  for (const artifact of artifacts) {
    const content = await readPlanReviewArtifactContent(input.context, artifact.path);
    if (
      content === undefined ||
      hashPlanReviewArtifactContent(content) !== artifact.contentHash
    ) {
      throw createCoreError(CoreErrorType.InvalidStateTransition, PLAN_ARTIFACT_CHANGED_MESSAGE, {
        context: {
          toolCallId: input.context.toolCallId,
          toolName: EXIT_PLAN_MODE_TOOL_NAME,
        },
        recoverable: true,
      });
    }
  }
}

async function readPlanReviewArtifactContent(
  context: { fileSystemPort?: ToolExecutionContext["fileSystemPort"] },
  path: string,
): Promise<string | undefined> {
  if (context.fileSystemPort) {
    try {
      const read = await context.fileSystemPort.readTextFile({ path });
      return read.content;
    } catch {
      // 端口可能只覆盖工作区/内存文件；继续回退真实文件系统读取。
    }
  }
  try {
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
}

function readExitPlanModeReviewGate(input: unknown): PlanReviewGate | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const parsed = planReviewGateSchema.safeParse((input as Record<string, unknown>).reviewGate);
  return parsed.success ? parsed.data : undefined;
}

function readExitPlanModeReviewAction(input: unknown): PlanReviewAction | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const parsed = planReviewActionSchema.safeParse(
    (input as Record<string, unknown>).reviewAction,
  );
  return parsed.success ? parsed.data : undefined;
}

export const enterPlanModeToolEntry: ToolEntry = {
  capability: "Enter read-only planning mode before implementation",
  requiresUserInteraction: false,
  metadata: {
    shouldDefer: true,
    name: ENTER_PLAN_MODE_TOOL_NAME,
    searchHint: "switch to plan mode to design an approach before coding",
    description: ENTER_PLAN_MODE_PROVIDER_DESCRIPTION,
    readOnly: false,
    destructive: false,
    concurrentSafe: false,
    requiresUserInteraction: false,
    timeoutMs: 30000,
    maxOutputBytes: MAX_PLAN_MODE_MODEL_BYTES,
    sideEffectScope: "session",
    riskLevel: "low",
    needsApproval: false,
  },
  handler: enterPlanModeHandler,
  formatModelContent: formatEnterPlanModeModelContent,
  inputSchema: EnterPlanModeInputJsonSchema,
  outputSchema: EnterPlanModeOutputJsonSchema,
  runtimeInputSchema: EnterPlanModeInputSchema,
  runtimeOutputSchema: EnterPlanModeOutputSchema,
  permission: planModePermission("plan.enter", "EnterPlanMode changes session mode to plan", false),
  resultBudget: planModeResultBudget(),
  timeout: planModeTimeout(),
  cancellation: {
    supported: true,
    cleanup: "none",
    userVisibleMessage: "EnterPlanMode was cancelled before plan mode was entered",
  },
  trace: planModeTracePolicy(),
};

export function createEnterPlanModeToolEntry(
  options: {
    embeddedSearchEnabled?: boolean;
  } = {},
): ToolEntry {
  return {
    ...enterPlanModeToolEntry,
    metadata: {
      ...enterPlanModeToolEntry.metadata,
      description: createEnterPlanModeProviderDescription(options),
    },
  };
}

export const exitPlanModeToolEntry: ToolEntry = {
  capability: "Request user approval for the plan and exit planning mode before coding",
  requiresUserInteraction: true,
  metadata: {
    shouldDefer: true,
    name: EXIT_PLAN_MODE_TOOL_NAME,
    searchHint: "present plan for approval and start coding (plan mode only)",
    description: EXIT_PLAN_MODE_DESCRIPTION,
    readOnly: false,
    destructive: false,
    concurrentSafe: false,
    requiresUserInteraction: true,
    timeoutMs: 30000,
    maxOutputBytes: MAX_PLAN_MODE_MODEL_BYTES,
    sideEffectScope: "session",
    riskLevel: "low",
    needsApproval: true,
  },
  handler: exitPlanModeHandler,
  resolveInput: resolveExitPlanModeInput,
  formatModelContent: formatExitPlanModeModelContent,
  inputSchema: ExitPlanModeInputJsonSchema,
  outputSchema: ExitPlanModeOutputJsonSchema,
  runtimeInputSchema: ExitPlanModeInputSchema,
  runtimeOutputSchema: ExitPlanModeOutputSchema,
  permission: planModePermission(
    "plan.exit",
    "ExitPlanMode changes session mode after user plan approval",
  ),
  resultBudget: planModeResultBudget(),
  timeout: planModeTimeout(),
  cancellation: {
    supported: true,
    cleanup: "none",
    userVisibleMessage: "ExitPlanMode was cancelled before plan mode was exited",
  },
  trace: planModeTracePolicy(),
};

function assertSessionModePort(
  context: ToolExecutionContext,
  toolName: typeof ENTER_PLAN_MODE_TOOL_NAME | typeof EXIT_PLAN_MODE_TOOL_NAME,
): asserts context is ToolExecutionContext & {
  sessionModePort: NonNullable<ToolExecutionContext["sessionModePort"]>;
} {
  if (context.sessionModePort) return;

  throw createCoreError(
    CoreErrorType.ConfigurationError,
    `SessionModePort is not configured for ${toolName}`,
    {
      context: {
        toolCallId: context.toolCallId,
        toolName,
      },
      recoverable: false,
    },
  );
}

async function persistApprovedPlanFileBeforeExitPlanMode(input: {
  context: ToolExecutionContext;
  plan: string;
}): Promise<void> {
  const { context } = input;
  if (!context.fileSystemPort) return;

  try {
    await writeApprovedPlanFile({
      abortSignal: context.abortSignal,
      fileSystemPort: context.fileSystemPort,
      plan: input.plan,
      sessionId: context.sessionId,
      traceContext: createPlanModeToolTraceContext(context),
      workspaceRoot: context.workspaceRoot,
    });
  } catch (error) {
    if (isPlanFilePersistenceCancellation(error, context.abortSignal)) {
      throw createCoreError(
        CoreErrorType.ToolCancelled,
        "ExitPlanMode was cancelled before plan mode was exited",
        {
          cause: error instanceof Error ? error : undefined,
          context: {
            toolCallId: context.toolCallId,
            toolName: EXIT_PLAN_MODE_TOOL_NAME,
          },
          recoverable: true,
        },
      );
    }
  }
}

function createPlanModeToolTraceContext(context: ToolExecutionContext) {
  return {
    traceId: context.traceId,
    spanId: context.spanId,
    parentSpanId: context.parentSpanId,
    turnId: context.turnId,
  };
}

function isPlanFilePersistenceCancellation(error: unknown, abortSignal: AbortSignal): boolean {
  return abortSignal.aborted || (isFileSystemPortError(error) && error.code === "cancelled");
}

function formatEnterPlanModeModelContent(output: unknown): string {
  const result = output as EnterPlanModeOutput;
  return `${result.message}

In plan mode, you should:
1. Thoroughly explore the codebase to understand existing patterns
2. Identify similar features and architectural approaches
3. Consider multiple approaches and their trade-offs
4. Use AskUserQuestion if you need to clarify the approach
5. Design a concrete implementation strategy
6. When ready, use ExitPlanMode to present your plan for approval

Remember: DO NOT write or edit any files yet. This is a read-only exploration and planning phase.`;
}

function formatExitPlanModeModelContent(output: unknown): string {
  const result = output as ExitPlanModeOutput;
  const plan = result.plan?.trim();
  if (result.reviewAction === "approveContinue") {
    return `User approved the ${result.stage ?? "spec"} review and chose to continue in plan mode. Do not start implementation. Break the work into Tickets as planning artifacts and call ExitPlanMode again with stage="tickets" and the artifact paths in artifacts.${
      plan ? `\n\n## Approved Plan:\n${plan}` : ""
    }`;
  }
  if (result.reviewAction === "saveOnly") {
    return `User chose to save this plan without implementing. Plan mode remains active; do not modify project source files or start implementation. End your turn now.${
      plan ? `\n\n## Saved Plan:\n${plan}` : ""
    }`;
  }
  if (!plan) {
    return "User has approved exiting plan mode. You can now proceed.";
  }

  return `User has approved your plan. You can now start coding. Start with updating your todo list if applicable.

## Approved Plan:
${plan}`;
}

function planModePermission(
  permission: string,
  reason: string,
  needsApproval = true,
): ToolPermissionSpec {
  return {
    permission,
    reason,
    riskLevel: "low" as const,
    sideEffectScope: "session" as const,
    needsApproval,
    patternSources: ["toolName", "input"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk" as const,
  };
}

function planModeResultBudget() {
  return {
    maxInlineBytes: MAX_PLAN_MODE_MODEL_BYTES,
    maxModelBytes: MAX_PLAN_MODE_MODEL_BYTES,
    strategy: "truncate" as const,
    preview: {
      maxBytes: MAX_PLAN_MODE_MODEL_BYTES,
      direction: "head" as const,
    },
  };
}

function planModeTimeout() {
  return {
    defaultMs: 30000,
    maxMs: 30000,
    allowCallOverride: false,
  };
}

function planModeTracePolicy() {
  return {
    required: true as const,
    propagateToAdapters: false,
    recordInput: "summary" as const,
    recordOutput: "summary" as const,
  };
}
