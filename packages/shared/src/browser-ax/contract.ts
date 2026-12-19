/**
 * browser-ax 对外契约：AX Fast Path 的状态读取。
 *
 * 意图：把页面读成一份精简、可直接寻址、已过滤假隐藏文本的状态，供模型在动作前后观察页面。
 * 规格：docs/browser-use/2026-12-19-browser-ax-fast-path-spec.md。
 *
 * 不变量：
 * - 核心不依赖 Electron、不依赖 Playwright，只依赖 {@link AxCdpSender} 这一个最小接缝。
 * - 核心不创建需要跨命令清理的 CDP 域状态（实测 Accessibility/DOM/Page 查询都无需 enable），
 *   只在单条命令内创建 remote object，并在 finally 中用 objectGroup 一次性释放。
 * - 核心只读：不改变页面状态；JS 弹窗信息由 tab 所有者注入，核心只负责渲染。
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

/** `ax` 命令结果里的状态：核心产出 + backend 注入的弹窗。 */
export const browserAxResultSchema = axStateSchema.extend({
  dialog: axDialogSchema.nullable().optional(),
});
export type BrowserAxResult = z.infer<typeof browserAxResultSchema>;

/** 状态读取的默认字符上限。 */
export const AX_STATE_DEFAULT_MAX_CHARS = 12_000;
/** 状态读取的字符上限边界；与命令 schema 一致。 */
export const AX_STATE_MAX_CHARS_LIMITS = { min: 500, max: 200_000 } as const;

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

/**
 * 读取当前页面的 AX 状态。
 *
 * 前置：`cdp` 指向目标 tab 的 CDP 会话（CLI headless 为 `newCDPSession(page)`）。
 * 后置：返回的 `nodeIds` 只包含实际输出的节点；被裁剪的计入 `omitted`，未判定的计入 `unverified`。
 * 幂等：同一页面连续调用返回等价状态（`previousNodeIds` 只影响新增标记）。
 * 副作用：无。只创建并释放自己的 remote object。
 */
export interface BrowserAxContract {
  readAxState(input: ReadAxStateInput): Promise<AxState>;
}
