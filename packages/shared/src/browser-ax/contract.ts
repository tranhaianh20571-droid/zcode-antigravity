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
 * - 状态读取只读；动作（click/type）有副作用，取消/超时由 backend 按副作用分类标记 uncertain。
 * - JS 弹窗信息由 tab 所有者注入，核心只负责渲染；核心绝不自动处理弹窗。
 * - 密码类字段的值不进入返回值，也不进入日志。
 */
import { z } from "zod";

/** 发送一条 CDP 命令的最小接缝；CLI headless 与 Desktop 受控视图各自适配。 */
export interface AxCdpSender {
  send(method: string, params?: unknown): Promise<unknown>;
}

/** backend 已知的 JS 弹窗；与 browser-use 的 dialog 形状一致，核心不负责探测或处理。 */
export const axDialogSchema = z
  .object({
    type: z.enum(["alert", "confirm", "prompt", "beforeunload"]),
    message: z.string(),
    defaultPrompt: z.string().optional(),
  })
  .strict();
export type AxDialog = z.infer<typeof axDialogSchema>;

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
  })
  .strict();
export type AxActionOutcome = z.infer<typeof axActionOutcomeSchema>;

/** `ax` 命令结果里的状态：核心产出 + backend 注入的弹窗 + 动作摘要（动作命令时）。 */
export const browserAxResultSchema = axStateSchema.extend({
  dialog: axDialogSchema.nullable().optional(),
  action: axActionOutcomeSchema.optional(),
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
  /** 整体中止信号；中止时抛 `AbortError`，不返回半成品状态。 */
  signal?: AbortSignal;
  /** 动作后是否在同一结果里带回最新状态；默认 true。 */
  returnState?: boolean;
  /** settle 参数覆盖（默认值见 AX_SETTLE_DEFAULT_*）。 */
  settle?: AxSettleOptions;
  /** 键盘/文本输入驱动；缺省走 CDP Input。 */
  input?: AxInputDriver;
}

export interface ReadAxStateInput {
  cdp: AxCdpSender;
  /** 上一次输出的节点标识；不在其中的节点在本次输出里带 `*` 新增标记。 */
  previousNodeIds?: readonly number[];
  /** 输出字符上限；超长时保留头部与尾部。缺省 {@link AX_STATE_DEFAULT_MAX_CHARS}。 */
  maxChars?: number;
  /** backend 已知的 JS 弹窗，渲染在状态顶部。 */
  dialog?: AxDialog | null;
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
 * - `readAxState`：只读，不产生副作用。
 * - `clickAx` / `typeAx`：滚入可见 → 命中/遮挡检测 → 分发可信输入 → 事件驱动 settle →
 *   默认回显最新状态；失败抛 {@link AxActionError}。
 */
export interface BrowserAxContract {
  readAxState(input: ReadAxStateInput): Promise<AxState>;
  clickAx(input: ClickAxInput): Promise<AxActionResult>;
  typeAx(input: TypeAxInput): Promise<AxActionResult>;
}
