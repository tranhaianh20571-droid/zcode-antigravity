/**
 * AX Fast Path batch 契约：步骤 schema、中止原因与 batch 动作摘要。
 *
 * 单独成文件是为了让 `contract.ts` 保持在契约行数上限（300 行）内；对外仍经 `contract.ts` /
 * `index.ts` 统一导出，`browser-use/commands.ts` 只从公开入口 `contract.ts` 引入。
 * 规格：docs/browser-use/2026-12-19-browser-ax-fast-path-spec.md。
 */
import { z } from "zod";
import { axDialogSchema } from "./dialogContract.js";

/** batch 单次调用允许的最大步骤数：静态表单够用，且最坏 settle 预算仍在 host 30s 命令预算内。 */
export const AX_BATCH_MAX_STEPS = 20;

/** 单个步骤允许的最大文本长度；与 `ax type` 命令的 text 上限一致。 */
const AX_BATCH_STEP_TEXT_MAX = 100_000;

/**
 * 动作期间出现的新 tab 提示。
 * - `targetId`：CDP target id（来自 `Target.getTargets`；不是 backend 的 tabId）；
 * - `tabId`：backend tabId（来自 tab 所有者探针，如扩展 `chrome-tab:<id>`；尚未被本会话控制时仍需 claim）。
 */
export const axNewTabSchema = z
  .object({
    targetId: z.string().optional(),
    tabId: z.string().optional(),
    url: z.string(),
    title: z.string(),
  })
  .strict();
export type AxNewTab = z.infer<typeof axNewTabSchema>;

/** batch 的有序步骤：只支持 click / type，与单步动作寻址方式一致。 */
export const axBatchStepSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("click"),
      /** AX 状态里的节点标识（CDP backendDOMNodeId）。 */
      nodeId: z.number().int().positive(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("type"),
      /** AX 状态里的节点标识（CDP backendDOMNodeId）。 */
      nodeId: z.number().int().positive(),
      /** 要写入的文本；密码框的值不进入结果或日志。 */
      text: z.string().max(AX_BATCH_STEP_TEXT_MAX),
    })
    .strict(),
]);
export type AxBatchStep = z.infer<typeof axBatchStepSchema>;

/** 已完整执行（分发 + settle）的一步摘要。 */
export const axBatchStepOutcomeSchema = z
  .object({
    index: z.number().int().nonnegative(),
    kind: z.enum(["click", "type"]),
    nodeId: z.number().int(),
    navigated: z.boolean(),
    settled: z.boolean(),
    elapsedMs: z.number().nonnegative(),
  })
  .strict();
export type AxBatchStepOutcome = z.infer<typeof axBatchStepOutcomeSchema>;

/** batch 安全中断原因。 */
export const axBatchAbortReasonSchema = z.enum(["navigated", "new_tab", "dialog", "step_error"]);
export type AxBatchAbortReason = z.infer<typeof axBatchAbortReasonSchema>;

/** 步骤错误摘要；`message` 已包含模型可操作指引。 */
export const axBatchErrorSchema = z
  .object({
    code: z.enum(["ref_not_found", "execution_error"]),
    message: z.string(),
    sideEffect: z.enum(["none", "uncertain"]).optional(),
  })
  .strict();
export type AxBatchError = z.infer<typeof axBatchErrorSchema>;

/** batch 动作的执行摘要；`aborted: false` 表示全部步骤完成且未触发中断。 */
export const axBatchOutcomeSchema = z
  .object({
    kind: z.literal("batch"),
    /** 已完整执行（分发 + settle）的步骤数，等于 `steps.length`。 */
    completed: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
    /** 已完成步骤的执行摘要（按序）。 */
    steps: z.array(axBatchStepOutcomeSchema),
    aborted: z.boolean(),
    abortReason: axBatchAbortReasonSchema.optional(),
    /** 触发/遭遇中止的步骤下标（0 起）；全部完成时省略。 */
    abortStepIndex: z.number().int().nonnegative().optional(),
    /** `abortReason === "step_error"` 时的错误（来自 `AxActionError`）。 */
    error: axBatchErrorSchema.optional(),
    /** 动作期间出现的新 tab；`abortReason === "new_tab"` 时必有。 */
    newTab: axNewTabSchema.optional(),
    /** `abortReason === "dialog"` 时的 JS 弹窗信息（绝不自动处理）。 */
    dialog: axDialogSchema.optional(),
    /** 任一步是否发生导航（或因此中止）。 */
    navigated: z.boolean(),
    /** 已执行步骤是否在安静窗口内稳定结束；因弹窗中途中断时为 false。 */
    settled: z.boolean(),
    elapsedMs: z.number().nonnegative(),
  })
  .strict();
export type AxBatchOutcome = z.infer<typeof axBatchOutcomeSchema>;
