/**
 * JS 弹窗阻塞期间的部分状态构造与有界等待。
 *
 * 实测（Chrome 147 / Edge 159，2026-12-19）：真实 JS 弹窗打开期间 `Runtime.evaluate` /
 * `Page.getFrameTree` / `Input.dispatchMouseEvent(mouseReleased)` / `CDPSession.detach()` 都会挂起，
 * 而 `Page.getNavigationHistory` 立即返回。因此弹窗中止后的状态回显必须先做有界完整读取尝试，
 * 失败/超时则构造诚实的部分状态：`text` 顶部保留 `[dialog <type>: "<message>"]` 与不可用说明，
 * `nodeIds: []`（tab 所有者清空旧记忆后下次状态会保守地重标新增）。
 *
 * 规格：docs/browser-use/2026-12-19-browser-ax-fast-path-spec.md §2 规则 22/25/26。
 */
import type { AxCdpSender, AxDialog, AxState } from "./contract.js";
import { asString } from "./cdp.js";

/** 弹窗阻塞时尝试读取完整状态的等待上限；超时后用 Page.getNavigationHistory 构造部分状态。 */
export const AX_DIALOG_STATE_READ_TIMEOUT_MS = 250;
/** 部分状态取 url/title 的等待上限（实测弹窗期间 Page.getNavigationHistory 立即可用）。 */
const AX_PARTIAL_IDENTITY_TIMEOUT_MS = 250;

export const AX_DIALOG_STATE_UNAVAILABLE_NOTE =
  "… AX state is unavailable while a JavaScript dialog is open; handle the dialog with tab.handleDialog() and re-read state …";

export interface AxPageIdentity {
  url: string;
  title: string;
}

/** 给无法取消的 CDP 调用加有界等待；底层 promise 最终落定时由已挂的 then 吸收。 */
export function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
  onTimeout?: () => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      onTimeout?.();
      reject(new Error(`AX ${label} timed out after ${ms}ms`));
    }, ms);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** 读取 tab 所有者注入的弹窗表；回调抛错按「当前没有弹窗」处理，不掩盖原动作结果。 */
export function safeReadDialog(readDialog?: () => AxDialog | null): AxDialog | null {
  if (!readDialog) return null;
  try {
    return readDialog();
  } catch {
    return null;
  }
}

/** 弹窗阻塞时 `Page.getNavigationHistory` 仍可用：用它给出部分状态的 url/title。 */
export async function readAxPageIdentity(
  cdp: AxCdpSender,
  fallbackUrl = "",
): Promise<AxPageIdentity> {
  try {
    const response = (await withTimeout(
      cdp.send("Page.getNavigationHistory"),
      AX_PARTIAL_IDENTITY_TIMEOUT_MS,
      "navigation history",
    )) as { currentIndex?: unknown; entries?: Array<{ url?: unknown; title?: unknown }> };
    const entries = Array.isArray(response?.entries) ? response.entries : [];
    const index =
      typeof response?.currentIndex === "number" ? response.currentIndex : entries.length - 1;
    const current = entries[index];
    return {
      url: asString(current?.url) || fallbackUrl,
      title: asString(current?.title),
    };
  } catch {
    return { url: fallbackUrl, title: "" };
  }
}

export function buildPartialDialogState(identity: AxPageIdentity, dialog: AxDialog): AxState {
  // 与 readAxState 的头部格式保持一致：url/title/loading 之后紧接弹窗行（第 4 行），随后一行说明状态不可用。
  const header = [
    `url: ${identity.url}`,
    `title: ${identity.title}`,
    "loading: false",
    `[dialog ${dialog.type}: ${JSON.stringify(dialog.message)}]`,
  ];
  return {
    url: identity.url,
    title: identity.title,
    loading: false,
    text: [...header, AX_DIALOG_STATE_UNAVAILABLE_NOTE].join("\n"),
    // 节点可能已失效：不返回任何节点标识，tab 所有者写回空记忆后下次状态会保守地重标新增。
    nodeIds: [],
    omitted: 0,
    unverified: 0,
  };
}
