import type { BrowserDialog } from "@zcode/shared";
import type { AxTabListProbe } from "@zcode/shared/browser-ax";

/**
 * 受控视图的最小抽象：executor 只依赖这些方法，便于用 stub 单测（无需真 Electron webContents）。
 * 真实实现由 browserGuestManager 用 `<webview>` guest 的 webContents + webContents.debugger 提供。
 */
export interface ControlledViewWebContents {
  loadURL(url: string): Promise<void>;
  getURL(): string;
  getTitle(): string;
  canGoBack(): boolean;
  canGoForward(): boolean;
  goBack(): void;
  goForward(): void;
  reload(): void;
  /**
   * 在页面上下文执行脚本并返回最后一个表达式的值（结构化克隆）。
   * 由 browserGuestManager wire 到 `guest.executeJavaScript(script, true)`（userGesture=true，与 element-picker 一致）。
   */
  executeJavaScript(script: string): Promise<unknown>;
  sendInputEvent(event: ControlledViewKeyInputEvent): void;
  /**
   * 把文本插入当前焦点（AX type 在内置浏览器 guest 上使用）。可选：既有 stub/视图没有该方法时
   * AX 核心退回 CDP `Input.insertText`。
   */
  insertText?(text: string): void;
}

export interface ControlledViewKeyInputEvent {
  type: "keyDown" | "keyUp" | "char";
  keyCode: string;
  modifiers?: Array<"alt" | "control" | "meta" | "shift">;
}

export interface ControlledViewCdp {
  /** webContents.debugger.sendCommand 的直通；sessionId 用于跨进程 iframe/OOPIF target。 */
  send(method: string, params?: unknown, sessionId?: string): Promise<unknown>;
}

export interface ControlledView {
  webContents: ControlledViewWebContents;
  cdp: ControlledViewCdp;
  /**
   * 已由宿主 compositor 合成的 viewport 截图。仅用于无 clip、非 fullPage 的普通截图；
   * Desktop 生产实现从 main 进程直接读取 guest surface，避开 Windows 下 CDP 对小 surface 的平铺。
   */
  captureViewportScreenshot?: () => Promise<string | undefined>;
  /**
   * 自由尺寸 guest 的 visible surface 保留宿主 backing scale；截图目标仍按 CSS px 计算。
   * executor 仅在该标记开启时读取 CDP layout metrics 并校验实际 raster。
   */
  normalizeScreenshotToCssPixels?: boolean;
  /**
   * 宿主图像引擎提供的高质量降采样能力。核心 executor 不直接依赖 Electron，
   * Desktop 生产装配使用 nativeImage，测试和其它宿主可注入等价实现。
   */
  resizeScreenshotToCssPixels?: (
    base64Png: string,
    target: { height: number; width: number },
  ) => Promise<string | undefined> | string | undefined;
  /**
   * 键盘事件统一走 CDP `Input.dispatchKeyEvent`。内置浏览器的 guest 与 ZCode 宿主共用窗口焦点，
   * 只能用 sendInputEvent；Chrome 扩展 tab 是独立的浏览器标签页，CDP 键盘事件直接投给该 tab，
   * 也没有可用的 sendInputEvent。
   */
  dispatchKeysViaCdp?: boolean;
}

export interface BrowserPoint {
  cx: number;
  cy: number;
}

/**
 * AX 状态读取由 tab 所有者提供的上下文：上次输出的节点标识（计算「新增」标记）、已知 JS 弹窗，
 * 以及读取当前弹窗的回调（状态读取、单步动作与 batch 在开始前、执行中轮询与每次 CDP 发送前检查它，
 * 弹窗出现立即安全中止；核心绝不自动处理弹窗）。
 * 记忆的唯一所有者是 tab 所有者，executor 与核心都不保存（规格 §3）。
 */
export interface BrowserAxCommandContext {
  previousNodeIds?: readonly number[];
  dialog?: BrowserDialog | null;
  /** tab 所有者读取当前弹窗的新鲜闭包（IAB：pendingDialogs；扩展：tab.view.dialog）。 */
  readDialog?: () => BrowserDialog | null;
  /**
   * 新 tab 探测探针：扩展 backend 的 chrome.debugger 会话拒绝 `Target.getTargets`
   * （实测 Edge：-32000 Not allowed），改为注入基于 `tabs.list` 的探针。
   */
  newTabProbe?: AxTabListProbe;
}

export interface BrowserViewCommandOptions {
  navigateSettleMs?: number;
  signal?: AbortSignal;
  ax?: BrowserAxCommandContext;
}
