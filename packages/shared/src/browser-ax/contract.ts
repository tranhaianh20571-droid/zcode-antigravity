/**
 * browser-ax 对外契约：AX Fast Path 的页面状态读取与 click/type 动作。
 *
 * 意图：把页面读成一份精简、可直接寻址、已过滤假隐藏文本的状态，并让模型凭节点标识
 * 在一次调用内完成滚动/遮挡检测/点击或输入、事件驱动 settle 与状态回显。
 * 规格：docs/browser-use/2026-12-19-browser-ax-fast-path-spec.md。
 *
 * 不变量：
 * - 核心不依赖 Electron、不依赖 Playwright，只依赖 {@link AxCdpSender} 这一个最小接缝。
 * - 核心不创建需要跨命令清理的 CDP 域状态（实测 Accessibility/DOM 查询都无需 enable），
 *   只在单条命令内创建 remote object，并在 finally 中用 objectGroup 一次性释放。
 * - 状态读取只读；动作（click/type/batch）有副作用，取消/超时由 backend 按副作用分类标记 uncertain。
 * - JS 弹窗信息由 tab 所有者注入，核心只负责渲染；核心绝不自动处理或 accept 弹窗。
 * - 密码类字段的值不进入返回值，也不进入日志。
 */
import { z } from "zod";
import {
  axNewTabSchema,
  axBatchOutcomeSchema,
  type AxBatchOutcome,
  type AxBatchStep,
} from "./batchContract.js";
import { axDialogSchema, type AxDialog } from "./dialogContract.js";

export { axDialogSchema, type AxDialog };
export {
  AX_BATCH_MAX_STEPS,
  axBatchAbortReasonSchema,
  axBatchErrorSchema,
  axBatchOutcomeSchema,
  axBatchStepOutcomeSchema,
  axBatchStepSchema,
  axNewTabSchema,
  type AxBatchAbortReason,
  type AxBatchError,
  type AxBatchStep,
  type AxBatchStepOutcome,
  type AxNewTab,
} from "./batchContract.js";

/** 发送一条 CDP 命令的最小接缝；CLI headless 与 Desktop 受控视图各自适配。 */
export interface AxCdpSender {
  send(method: string, params?: unknown): Promise<unknown>;
}

/** tab 所有者探针返回的单个 tab 条目。 */
export interface AxTabListEntry {
  /** 探针内部用于前后对比的稳定 id。 */
  id: string;
  url: string;
  title: string;
  /** 暴露到结果 `newTab.tabId` 的 backend tabId（可选；缺省不填）。 */
  tabId?: string;
}

/**
 * 新 tab 探测探针：当 CDP `Target.getTargets` 被 backend 拒绝时（实测 Edge `chrome.debugger`
 * 返回 `-32000 Not allowed`），由 tab 所有者用自身 tab 列表对比前后快照。
 */
export interface AxTabListProbe {
  /** 列出当前已知 tab；失败/不支持时返回 null。 */
  list(): Promise<readonly AxTabListEntry[] | null>;
}

/** 核心产出的页面状态。 */
export const axStateSchema = z
  .object({
    url: z.string(),
    title: z.string(),
    /** `document.readyState !== "complete"`。 */
    loading: z.boolean(),
    /** 精简文本渲染，模型直接读。 */
    text: z.string(),
    /** 本次实际输出的节点标识；tab 所有者据此计算下次的「新增」标记。 */
    nodeIds: z.array(z.number().int()),
    /** 因超长被裁剪掉的节点数；0 表示完整。 */
    omitted: z.number().int().nonnegative(),
    /** 因可见性判定预算用尽而未输出、也未判定的节点数；0 表示全部判定过。 */
    unverified: z.number().int().nonnegative(),
  })
  .strict();
export type AxState = z.infer<typeof axStateSchema>;

/**
 * click/type 动作的执行结果摘要。
 * `navigated` 与 `settled` 让模型区分「页面已跳转」与「页面仍在加载（到达上限）」：
 * settle 在到达上限时返回 `settled: false`，不假装安静。
 */
export const axActionOutcomeSchema = z
  .object({
    kind: z.enum(["click", "type"]),
    /** 本动作寻址的 AX 节点标识（CDP backendDOMNodeId）。 */
    nodeId: z.number().int(),
    /** 动作后是否发生导航（跨文档加载或 URL 变化）。 */
    navigated: z.boolean(),
    /** 是否在到达上限前等到了安静窗口；false 表示到达上限时页面仍忙。 */
    settled: z.boolean(),
    /** 从开始解析目标到 settle 结束的耗时（不含动作后的状态读取）。 */
    elapsedMs: z.number().nonnegative(),
    /** 动作期间出现的新 tab（如有）；不中断已完成的单步动作。 */
    newTab: axNewTabSchema.optional(),
    /** 动作因 JS 弹窗被立即中止时必为 true；未中止时省略（与 batch 的 aborted 语义一致）。 */
    aborted: z.boolean().optional(),
    /** 单步动作中止原因；目前只有 "dialog"。 */
    abortReason: z.enum(["dialog"]).optional(),
    /** 中止时的 JS 弹窗信息（绝不自动处理）；abortReason === "dialog" 时必有。 */
    dialog: axDialogSchema.optional(),
  })
  .strict();
export type AxActionOutcome = z.infer<typeof axActionOutcomeSchema>;

/** `ax` 动作命令的摘要：单步 click/type 或 batch。 */
export const axCommandActionOutcomeSchema = z.union([axActionOutcomeSchema, axBatchOutcomeSchema]);
export type AxCommandActionOutcome = z.infer<typeof axCommandActionOutcomeSchema>;

/** `ax` 命令结果里的状态：核心产出 + backend 注入的弹窗 + 动作摘要（动作命令时）。 */
export const browserAxResultSchema = axStateSchema.extend({
  dialog: axDialogSchema.nullable().optional(),
  action: axCommandActionOutcomeSchema.optional(),
});
export type BrowserAxResult = z.infer<typeof browserAxResultSchema>;

/** 状态读取的默认字符上限。 */
export const AX_STATE_DEFAULT_MAX_CHARS = 12_000;
/** 状态读取的字符上限边界；与命令 schema 一致。 */
export const AX_STATE_MAX_CHARS_LIMITS = { min: 500, max: 200_000 } as const;

/** settle 默认安静窗口：最后一次 DOM 变更/在途请求结束后需保持静默的时长。 */
export const AX_SETTLE_DEFAULT_QUIET_MS = 80;
/** settle 默认上限（非导航）：安静窗口未到达时最多等待。 */
export const AX_SETTLE_DEFAULT_CAP_MS = 800;
/** 导航场景放宽后的上限；只在检测到导航时启用。 */
export const AX_SETTLE_DEFAULT_NAV_CAP_MS = 3_000;

export interface AxSettleOptions {
  quietMs?: number;
  capMs?: number;
  navCapMs?: number;
}

/** 编辑键名（清空选区/验证失败时可能用到）。 */
export type AxEditingKey = "Backspace" | "Delete";

/**
 * 键盘/文本输入驱动：把「按键怎么发」交给 backend 决定。
 *
 * 既有规则（browserCommandInput.dispatchKeyEvent）：Desktop 扩展 tab 是独立浏览器标签页，走 CDP
 * `Input.dispatchKeyEvent`（`ControlledView.dispatchKeysViaCdp === true`）；内置浏览器 guest 与宿主共用窗口
 * 焦点，必须走 `webContents.sendInputEvent`（跨进程 iframe 用会话 ID 走 CDP）。CLI headless 与扩展
 * 未提供驱动时核心直接走 CDP `Input.insertText` / `Input.dispatchKeyEvent`。
 */
export interface AxInputDriver {
  /** 把文字插入当前焦点（缺省 CDP `Input.insertText`）。 */
  insertText?(text: string): Promise<void>;
  /** 发送一个真实可打印按键（缺省 CDP `Input.dispatchKeyEvent` keyDown+keyUp，携带 text）。 */
  pressTextKey?(char: string): Promise<void>;
  /** 发送编辑键（缺省 CDP `Input.dispatchKeyEvent`）。 */
  pressKey?(key: AxEditingKey): Promise<void>;
}

/** 状态读取与动作共用的输入字段。 */
export interface AxActionBaseInput {
  cdp: AxCdpSender;
  /** 上一次输出的节点标识；不在其中的节点在状态回显里带 `*` 新增标记。 */
  previousNodeIds?: readonly number[];
  /** 输出字符上限；超长时保留头部与尾部。缺省 {@link AX_STATE_DEFAULT_MAX_CHARS}。 */
  maxChars?: number;
  /** backend 已知的 JS 弹窗，渲染在状态顶部。 */
  dialog?: AxDialog | null;
  /**
   * tab 所有者读取当前 JS 弹窗的回调：状态读取、单步动作与 batch 在开始前、执行中（每 15ms 轮询并在每次
   * CDP 发送前同步检查）与结束后检查它；弹窗出现时立即中止在途动作/读取，绝不自动 accept 或 dismiss。
   * 缺省时仅能识别调用前静态注入的 `dialog`。
   */
  readDialog?: () => AxDialog | null;
  /** 弹窗阻塞且 `Page.getNavigationHistory` 不可用时的 url 回退（tab 所有者已知的当前 URL）。 */
  fallbackUrl?: string;
  /** 整体中止信号；中止时抛 `AbortError`，不返回半成品状态。 */
  signal?: AbortSignal;
  /** 动作后是否在同一结果里带回最新状态；默认 true。 */
  returnState?: boolean;
  /** settle 参数覆盖（默认值见 AX_SETTLE_DEFAULT_*）。 */
  settle?: AxSettleOptions;
  /** 键盘/文本输入驱动；缺省走 CDP Input。 */
  input?: AxInputDriver;
  /** 可选的新 tab 探测探针；提供时优先于 CDP `Target.getTargets`。 */
  newTabProbe?: AxTabListProbe;
}

export interface ReadAxStateInput {
  cdp: AxCdpSender;
  /** 上一次输出的节点标识；不在其中的节点在本次输出里带 `*` 新增标记。 */
  previousNodeIds?: readonly number[];
  /** 输出字符上限；超长时保留头部与尾部。缺省 {@link AX_STATE_DEFAULT_MAX_CHARS}。 */
  maxChars?: number;
  /** backend 已知的 JS 弹窗，渲染在状态顶部。 */
  dialog?: AxDialog | null;
  /** tab 所有者读取当前 JS 弹窗的回调；提供时状态读取感知弹窗（阻塞时返回部分状态而不挂起）。 */
  readDialog?: () => AxDialog | null;
  /** 弹窗阻塞且 `Page.getNavigationHistory` 不可用时的 url 回退。 */
  fallbackUrl?: string;
  /** 整体中止信号；中止时抛 `AbortError`，不返回半成品状态。 */
  signal?: AbortSignal;
}

export interface ClickAxInput extends AxActionBaseInput {
  /** AX 状态里的节点标识（CDP backendDOMNodeId）。 */
  nodeId: number;
}

export interface TypeAxInput extends AxActionBaseInput {
  /** AX 状态里的节点标识（CDP backendDOMNodeId）。 */
  nodeId: number;
  /** 要写入的文本；密码框的值不会出现在结果或错误信息里。 */
  text: string;
}

export interface AxActionResult {
  /** 动作后的最新状态；`returnState === false` 或回显读取失败时为 null。 */
  state: AxState | null;
  action: AxActionOutcome;
}

export interface BatchAxInput extends AxActionBaseInput {
  /** 按序执行的 click/type 步骤（1–20 步）。 */
  steps: readonly AxBatchStep[];
}

export interface AxBatchResult {
  /** 中止/完成后的最新状态；`returnState === false` 或回显读取失败时为 null。 */
  state: AxState | null;
  action: AxBatchOutcome;
}

export type AxActionErrorCode = "ref_not_found" | "execution_error";

/**
 * 结构化的动作失败：`code` 与 BrowserErrorCode 对齐，`message` 已包含模型可操作指引
 * （不要重试同一节点，重新取状态）。
 */
export class AxActionError extends Error {
  constructor(
    readonly code: AxActionErrorCode,
    message: string,
    readonly sideEffect?: "none" | "uncertain",
  ) {
    super(message);
    this.name = "AxActionError";
  }
}

/**
 * AX Fast Path 核心契约。
 *
 * - `readAxState`：只读，不产生副作用；传入 `readDialog` 时感知弹窗（阻塞时返回部分状态）。
 * - `clickAx` / `typeAx`：滚入可见 → 命中/遮挡检测 → 分发可信输入 → 事件驱动 settle →
 *   默认回显最新状态；失败抛 {@link AxActionError}；JS 弹窗出现时立即以 `action.aborted: true` +
 *   `action.abortReason: "dialog"` 中止并回显部分状态（绝不自动处理弹窗）。
 * - `batchAx`：同一 CDP 会话内按序执行多步 click/type，遇导航/URL 变化、新 tab、JS 弹窗或步骤错误立即
 *   安全中断并回显最新状态；步骤错误收进摘要而不是抛出。
 */
export interface BrowserAxContract {
  readAxState(input: ReadAxStateInput): Promise<AxState>;
  clickAx(input: ClickAxInput): Promise<AxActionResult>;
  typeAx(input: TypeAxInput): Promise<AxActionResult>;
  batchAx(input: BatchAxInput): Promise<AxBatchResult>;
}
