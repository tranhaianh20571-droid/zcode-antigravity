// ============================================================
// Plan Mode Tool Handlers — non-blocking plan / deliverable presentation card (ExitPlanMode)
// EnterPlanMode is retired: mode switching is owned by the user in the composer.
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
  planReviewLabelForStage,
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
import { EXIT_PLAN_MODE_MODEL_INSTRUCTIONS } from "./plan-mode-prompts.js";

const MAX_PLAN_MODE_MODEL_BYTES = 100_000;
const EXIT_PLAN_MODE_RESOLVE_FAILURE_CODE = 1;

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

  const stage: PlanReviewStage | undefined = parsed.stage ?? undefined;
  const label = resolveExitPlanModeLabel(parsed, stage);
  const hasNextStage = parsed.hasNextStage ?? stage === "spec";

  await persistPlanFileBeforePresentation({
    context,
    plan: parsed.plan,
  });

  // ExitPlanMode 为非阻塞展示工具：不校验审批动作/产物版本，不伪造用户批准，也不授予任何意图
  // 租约或授权（Intent 授权由本轮运行命令确认与执行层 Worker 派发确认浮层单独获得）。展示后由
  // executor 挂结束本轮 turn control，交还控制权等待用户自然回复。
  const currentMode = context.sessionModePort.getMode();
  const currentPlanEnabled = context.sessionModePort.isPlanEnabled?.() ?? false;
  return {
    allowedPrompts: parsed.allowedPrompts,
    approved: false,
    presented: true,
    planEnabled: currentPlanEnabled,
    previousPlanEnabled: currentPlanEnabled,
    mode: currentMode,
    plan: parsed.plan,
    previousMode: currentMode,
    ...(stage ? { stage } : {}),
    label,
    hasNextStage,
  } satisfies ExitPlanModeOutput;
};

function resolveExitPlanModeLabel(
  parsed: ExitPlanModeInput,
  stage: PlanReviewStage | undefined,
): string {
  if (parsed.label?.trim()) return parsed.label.trim();
  if (stage) return planReviewLabelForStage(stage);
  return "Plan";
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
  const workspaceRoot =
    resolutionContext.workspaceRoot ?? resolutionContext.workingDirectory ?? ".";
  const workingDirectory = resolutionContext.workingDirectory ?? workspaceRoot;
  const stage: PlanReviewStage | undefined = parsed.data.stage;
  const label =
    parsed.data.label?.trim() || (stage ? planReviewLabelForStage(stage) : undefined) || undefined;
  const hasNextStage = parsed.data.hasNextStage ?? (stage === "spec" ? true : undefined);
  const artifacts: PlanReviewGate["artifacts"] = [];
  for (const rawPath of parsed.data.artifacts ?? []) {
    const resolved = resolvePlanReviewArtifactPath({
      rawPath,
      workingDirectory,
      workspaceRoot,
      genUiOutputDirectory: resolutionContext.genUiOutputDirectory,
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
  const reviewGate: PlanReviewGate = {
    ...(stage ? { stage } : {}),
    ...(label ? { label } : {}),
    ...(hasNextStage !== undefined ? { hasNextStage } : {}),
    view: "document",
    artifacts,
  };
  // 审阅元数据只由 runtime 计算；模型入参里的 reviewGate/reviewAction 一律丢弃，避免伪造。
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

export const enterPlanModeToolEntry: ToolEntry = {
  capability:
    "Retired: EnterPlanMode no longer switches modes (mode switching is controlled by the user)",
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
    // 退役提示是无副作用的会话信息，Intent 模式下不应弹意图授权浮层。
    allowedInPlanMode: true,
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
  capability: "Present a plan or workflow deliverable as a non-blocking card in the conversation",
  requiresUserInteraction: false,
  metadata: {
    shouldDefer: true,
    name: EXIT_PLAN_MODE_TOOL_NAME,
    searchHint: "present a plan or workflow deliverable to the user",
    description: EXIT_PLAN_MODE_DESCRIPTION,
    readOnly: false,
    destructive: false,
    concurrentSafe: false,
    requiresUserInteraction: false,
    allowedInPlanMode: true,
    // disallowedTools 是用户/宿主的硬禁用边界；ExitPlanMode 在 requiresUserInteraction 改为
    // 非阻塞后仍必须在所有执行策略（含 Native YOLO）下被 disallowedTools 拦截。
    disallowedToolsAlwaysApply: true,
    timeoutMs: 30000,
    maxOutputBytes: MAX_PLAN_MODE_MODEL_BYTES,
    sideEffectScope: "session",
    riskLevel: "low",
    needsApproval: false,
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
    "ExitPlanMode presents a plan or deliverable as a non-blocking card",
    false,
  ),
  resultBudget: planModeResultBudget(),
  timeout: planModeTimeout(),
  cancellation: {
    supported: true,
    cleanup: "none",
    userVisibleMessage: "ExitPlanMode was cancelled before the deliverable was presented",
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

async function persistPlanFileBeforePresentation(input: {
  context: ToolExecutionContext;
  plan: string;
}): Promise<void> {
  const { context } = input;
  if (!context.fileSystemPort) return;

  try {
    await writeApprovedPlanFile({
      abortSignal: context.abortSignal,
      ...(context.dataBaseDir === undefined ? {} : { dataBaseDir: context.dataBaseDir }),
      fileSystemPort: context.fileSystemPort,
      plan: input.plan,
      sessionId: context.sessionId,
      traceContext: createPlanModeToolTraceContext(context),
      ...(context.workspaceKey === undefined ? {} : { workspaceKey: context.workspaceKey }),
      ...(context.workspaceIdentity === undefined
        ? {}
        : { workspaceIdentity: context.workspaceIdentity }),
      workspaceRoot: context.workspaceRoot,
    });
  } catch (error) {
    if (isPlanFilePersistenceCancellation(error, context.abortSignal)) {
      throw createCoreError(
        CoreErrorType.ToolCancelled,
        "ExitPlanMode was cancelled before the deliverable was presented",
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
  const label = result.label ?? (result.stage ? planReviewLabelForStage(result.stage) : "Plan");
  const header = `Presented the ${label} to the user as a non-blocking card in the conversation. Your turn ends here: wait for the user's next message before making any further changes or starting implementation. Do not ask the user to click any approval button; they will reply naturally in the conversation.`;
  return plan ? `${header}\n\n## Presented Output:\n${plan}` : header;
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
