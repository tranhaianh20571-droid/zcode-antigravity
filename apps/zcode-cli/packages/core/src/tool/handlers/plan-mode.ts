// ============================================================
// Plan Mode Tool Handlers — generic review/confirm card (ExitPlanMode)
// EnterPlanMode is retired: mode switching is owned by the user in the composer.
// ============================================================

import nodePath from "node:path";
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
  planReviewActionsForGate,
  planReviewActionSchema,
  planReviewGateSchema,
  planReviewLabelForStage,
  type PlanReviewAction,
  type PlanReviewGate,
  type PlanReviewIntentGrant,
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
  EXIT_PLAN_MODE_MODEL_INSTRUCTIONS,
} from "./plan-mode-prompts.js";

const MAX_PLAN_MODE_MODEL_BYTES = 100_000;
const EXIT_PLAN_MODE_RESOLVE_FAILURE_CODE = 1;
const PLAN_ARTIFACT_CHANGED_MESSAGE =
  "Review artifacts changed after review. Call ExitPlanMode again to submit the updated artifacts for review.";

const EXIT_PLAN_MODE_DESCRIPTION = EXIT_PLAN_MODE_MODEL_INSTRUCTIONS[0];

/**
 * EnterPlanMode 已退役：默认主会话 tools 不再注册；历史会话或旧脚本调用时稳定返回退役提示，
 * 请用户在输入框手动切换 Native / Intent，不再由模型自动切换模式。
 */
export const enterPlanModeHandler: ToolHandler = async (_input, context) => {
  EnterPlanModeInputSchema.parse(_input);
  const currentMode = context.sessionModePort?.getMode() ?? "build";
  return {
    message:
      "EnterPlanMode is retired. Mode switching between Native and Intent is controlled by the user in the composer; ask the user to switch manually if needed. Continue in the current mode.",
    mode: currentMode,
    previousMode: currentMode,
    planEnabled: context.sessionModePort?.isPlanEnabled?.() ?? false,
    previousPlanEnabled: context.sessionModePort?.isPlanEnabled?.() ?? false,
  } satisfies EnterPlanModeOutput;
};

export const exitPlanModeHandler: ToolHandler = async (input, context) => {
  const parsed = ExitPlanModeInputSchema.parse(input) as ExitPlanModeInput;
  assertSessionModePort(context, EXIT_PLAN_MODE_TOOL_NAME);

  const reviewGate = readExitPlanModeReviewGate(input);
  const stage: PlanReviewStage | undefined =
    reviewGate?.stage ?? parsed.stage ?? undefined;
  const label = resolveReviewGateLabel(reviewGate, parsed, stage);
  const hasNextStage =
    reviewGate?.hasNextStage ??
    parsed.hasNextStage ??
    stage === "spec";
  const intentGrant = reviewGate?.intentGrant ?? parsed.intentGrant;

  const reviewAction =
    readExitPlanModeReviewAction(input) ??
    // 旧客户端未携带 reviewAction 的普通批准：中间阶段按主操作 approveContinue 处理，
    // 不能把 stage="spec" 的兼容批准误判为会授予 implementation 租约的 approveImplement。
    (hasNextStage ? "approveContinue" : "approveImplement");
  const allowedActions = planReviewActionsForGate({ stage, hasNextStage });
  if (!allowedActions.includes(reviewAction)) {
    throw createCoreError(
      CoreErrorType.InvalidStateTransition,
      `Review action ${reviewAction} is not available for this review card.`,
      {
        context: {
          toolCallId: context.toolCallId,
          toolName: EXIT_PLAN_MODE_TOOL_NAME,
          reviewAction,
          ...(stage ? { stage } : {}),
        },
        recoverable: true,
      },
    );
  }
  if (reviewAction === "refine") {
    throw createCoreError(
      CoreErrorType.InvalidStateTransition,
      "Review refinement must be resolved as review feedback before tool execution.",
      {
        context: {
          toolCallId: context.toolCallId,
          toolName: EXIT_PLAN_MODE_TOOL_NAME,
          reviewAction,
          ...(stage ? { stage } : {}),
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

  // saveOnly / approveContinue：不授予越界源码写入权限，也不改变当前入口模式。
  // 在 Intent 模式下不授予 IntentGrant；在 Native 模式下不退出任何状态。
  if (reviewAction === "approveContinue" || reviewAction === "saveOnly") {
    const currentMode = context.sessionModePort.getMode();
    const currentPlanEnabled = context.sessionModePort.isPlanEnabled?.() ?? false;
    return {
      allowedPrompts: parsed.allowedPrompts,
      approved: true,
      planEnabled: currentPlanEnabled,
      previousPlanEnabled: currentPlanEnabled,
      mode: currentMode,
      plan: parsed.plan,
      previousMode: currentMode,
      ...(stage ? { stage } : {}),
      label,
      hasNextStage,
      ...(intentGrant ? { intentGrant } : {}),
      reviewAction,
      stayedInPlanMode: currentPlanEnabled,
    } satisfies ExitPlanModeOutput;
  }

  // approveImplement：
  // - Intent 模式：不强迫切离 Intent；若声明或隐含 intentGrant，授予本 turn 有界意图租约。
  // - Native 模式：直接允许继续实施（不再要求先进入 Plan 状态）。
  const isIntentMode =
    context.sessionModePort.getGovernanceMode?.() === "intent" ||
    (context.sessionModePort.isPlanEnabled?.() ?? false);
  if (isIntentMode) {
    const scopes = resolveIntentGrantScopes(intentGrant);
    if (scopes.length > 0) {
      context.sessionModePort.grantIntentScopes?.(scopes, {
        ...(intentGrant?.summary ? { summary: intentGrant.summary } : {}),
        ...(intentGrant?.targetPaths?.length
          ? {
              targetPaths: intentGrant.targetPaths.map((targetPath) =>
                nodePath.resolve(context.workingDirectory, targetPath),
              ),
            }
          : {}),
      });
    }
    const currentMode = context.sessionModePort.getMode();
    const currentPlanEnabled = context.sessionModePort.isPlanEnabled?.() ?? true;
    return {
      allowedPrompts: parsed.allowedPrompts,
      approved: true,
      planEnabled: currentPlanEnabled,
      previousPlanEnabled: currentPlanEnabled,
      mode: currentMode,
      plan: parsed.plan,
      previousMode: currentMode,
      ...(stage ? { stage } : {}),
      label,
      hasNextStage,
      ...(intentGrant ? { intentGrant } : {}),
      reviewAction,
      stayedInPlanMode: currentPlanEnabled,
    } satisfies ExitPlanModeOutput;
  }

  // Native 模式：不再绑定 Plan 状态；保留 sessionModePort 的兼容转换（若旧调用方仍以 plan 态运行）。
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
    ...(stage ? { stage } : {}),
    label,
    hasNextStage,
    ...(intentGrant ? { intentGrant } : {}),
    reviewAction,
    stayedInPlanMode: false,
  } satisfies ExitPlanModeOutput;
};

function resolveReviewGateLabel(
  reviewGate: PlanReviewGate | undefined,
  parsed: ExitPlanModeInput,
  stage: PlanReviewStage | undefined,
): string {
  if (reviewGate?.label?.trim()) return reviewGate.label.trim();
  if (parsed.label?.trim()) return parsed.label.trim();
  if (stage) return planReviewLabelForStage(stage);
  return "Review";
}

/** 由 approveImplement 的 intentGrant 推导本 turn 意图租约范围；缺省按 implementation。 */
export function resolveIntentGrantScopes(
  intentGrant: PlanReviewIntentGrant | undefined,
): readonly PlanReviewIntentGrant["scope"][] {
  if (!intentGrant) return ["implementation"];
  return [intentGrant.scope];
}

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
  const stage: PlanReviewStage | undefined = parsed.data.stage;
  const label =
    parsed.data.label?.trim() ||
    (stage ? planReviewLabelForStage(stage) : undefined) ||
    undefined;
  const hasNextStage = parsed.data.hasNextStage ?? (stage === "spec" ? true : undefined);
  const artifacts: PlanReviewGate["artifacts"] = [];
  for (const rawPath of parsed.data.artifacts ?? []) {
    const resolved = resolvePlanReviewArtifactPath({
      rawPath,
      workingDirectory,
      workspaceRoot,
      planArtifactDirectories: resolutionContext.planArtifactDirectories,
      genUiOutputDirectory: resolutionContext.genUiOutputDirectory,
      experimentsDirectory: resolutionContext.experimentsDirectory,
      runtimeScope: resolutionContext.runtimeScope,
    });
    if (!resolved.ok) {
      return {
        result: false,
        errorCode: EXIT_PLAN_MODE_RESOLVE_FAILURE_CODE,
        message: `Invalid review artifact path "${rawPath}": ${resolved.reason}`,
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
        message: `Invalid review artifact path "${rawPath}": the file could not be read.`,
      };
    }
    artifacts.push({
      path: resolved.absolutePath,
      contentHash: hashPlanReviewArtifactContent(content),
    });
  }
  // 内容自适应视图：旧 stage="tickets" 或正文含可识别任务/依赖结构时呈现任务视图，否则文档视图。
  const taskGraphRequested = stage === "tickets" || looksLikeTaskStructure(parsed.data.plan);
  const reviewGate: PlanReviewGate = {
    ...(stage ? { stage } : {}),
    ...(label ? { label } : {}),
    ...(hasNextStage !== undefined ? { hasNextStage } : {}),
    view: taskGraphRequested ? "task_graph" : "document",
    artifacts,
    ...(parsed.data.intentGrant ? { intentGrant: parsed.data.intentGrant } : {}),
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
      ...(stage ? { stage } : {}),
      ...(label ? { label } : {}),
      ...(hasNextStage !== undefined ? { hasNextStage } : {}),
      reviewGate,
    },
  };
}

/**
 * 轻量内容结构探测：若正文出现「任务/票/步骤 + 依赖边」信号，提前标记 task_graph 供 UI 解析；
 * 解析失败时 UI 自动回退 document 视图，因此这里只做保守预判。
 */
function looksLikeTaskStructure(plan: string): boolean {
  return (
    /(?:^|\n)\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s*)?(?:ticket|task|story|slice|step|票|任务|t\d+|#\d+)/iu.test(
      plan,
    ) || /(?:blocked\s+by|depends\s+on|依赖|阻塞于)/iu.test(plan)
  );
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
  capability: "Retired: EnterPlanMode no longer switches modes (mode switching is controlled by the user)",
  requiresUserInteraction: false,
  metadata: {
    shouldDefer: true,
    // 已退役：不进入 provider-visible tools；仅保留 registry 入口让历史会话/旧脚本调用
    // 稳定返回退役提示，而不是变成 "No such tool available"。
    providerVisible: false,
    name: ENTER_PLAN_MODE_TOOL_NAME,
    searchHint: "retired plan mode entry",
    description:
      "EnterPlanMode is retired. Switching between Native and Intent modes is controlled by the user in the composer.",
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
  permission: planModePermission("plan.enter", "EnterPlanMode is retired", false),
  resultBudget: planModeResultBudget(),
  timeout: planModeTimeout(),
  cancellation: {
    supported: true,
    cleanup: "none",
    userVisibleMessage: "EnterPlanMode was cancelled before returning",
  },
  trace: planModeTracePolicy(),
};

export const exitPlanModeToolEntry: ToolEntry = {
  capability: "Present a plan, workflow deliverable, or intent authorization request for user review",
  requiresUserInteraction: true,
  metadata: {
    shouldDefer: true,
    name: EXIT_PLAN_MODE_TOOL_NAME,
    searchHint: "present summary, workflow deliverable, or intent request for confirmation",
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
    "ExitPlanMode asks the user to confirm a deliverable or intent request",
  ),
  resultBudget: planModeResultBudget(),
  timeout: planModeTimeout(),
  cancellation: {
    supported: true,
    cleanup: "none",
    userVisibleMessage: "ExitPlanMode was cancelled before the review was resolved",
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
        "ExitPlanMode was cancelled before the review was resolved",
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

Mode switching is controlled by the user in the composer (Native / Intent). Do not try to switch modes yourself; continue with the current mode and the tools you have.`;
}

function formatExitPlanModeModelContent(output: unknown): string {
  const result = output as ExitPlanModeOutput;
  const plan = result.plan?.trim();
  const label = result.label ?? (result.stage ? planReviewLabelForStage(result.stage) : "Review");
  if (result.reviewAction === "approveContinue") {
    return `User approved the ${label} review and chose to continue. Do not start implementation; continue the current workflow step.${
      plan ? `\n\n## Approved Output:\n${plan}` : ""
    }`;
  }
  if (result.reviewAction === "saveOnly") {
    return `User chose to save this ${label} without implementing. Do not modify project source files or start implementation. End your turn now.${
      plan ? `\n\n## Saved Output:\n${plan}` : ""
    }`;
  }
  if (!plan) {
    return "User has approved. You can now proceed.";
  }
  return `User has approved. You can now start coding. Start with updating your todo list if applicable.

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

