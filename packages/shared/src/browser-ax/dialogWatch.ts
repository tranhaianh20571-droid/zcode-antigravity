/**
 * 批次执行期间的 JS 弹窗观察器。
 *
 * 接缝只有 `AxCdpSender`（没有事件订阅），而真实 JS 弹窗打开期间 `Runtime.evaluate` /
 * `Page.getFrameTree` / `Input.dispatchMouseEvent(mouseReleased)` 都会挂起（实测 Chrome 147
 * Playwright CDPSession 2026-12-19）。因此由 tab 所有者注入 `readDialog` 回调（CLI headless：
 * `ManagedCdpSession.dialogInfoFor`；IAB：`pendingDialogs`；扩展：`ChromeExtensionTabView.dialog`），
 * 观察器每 15ms 轮询并在每次 `send` 前同步检查：一旦发现弹窗，所有在途 CDP 调用立即以
 * {@link AxDialogDetectedError} 拒绝，批次得以及时安全中止而不是等到命令预算耗尽。
 *
 * 核心绝不 accept/dismiss 弹窗；被放弃的底层 CDP 调用在弹窗关闭后自然落定，其 rejection 已被吸收。
 */
import type { AxCdpSender, AxDialog } from "./contract.js";
import { throwIfAborted } from "./cdp.js";

/** 轮询 backend 弹窗表的间隔：配合每次 send 前同步检查，挂起的 CDP 调用在一个周期内被中止。 */
const AX_DIALOG_POLL_MS = 15;

/** 弹窗被侦测到时用来立即拒绝在途 CDP 调用的内部错误（不对外暴露 code）。 */
export class AxDialogDetectedError extends Error {
  constructor(readonly dialog: AxDialog) {
    super("AX action aborted: a JavaScript dialog opened");
    this.name = "AxDialogDetectedError";
  }
}

export function isAxDialogDetectedError(error: unknown): error is AxDialogDetectedError {
  return error instanceof AxDialogDetectedError;
}

export interface AxDialogWatch {
  /** 包装后的 CDP 发送：弹窗出现时立即以 {@link AxDialogDetectedError} 拒绝。 */
  cdp: AxCdpSender;
  /** 当前已侦测到的弹窗；没有则返回 null（每次调用会同步复查 readDialog）。 */
  detected(): AxDialog | null;
  /** 停止轮询并丢弃等待者。 */
  dispose(): void;
}

export function createAxDialogWatch(
  base: AxCdpSender,
  readDialog?: () => AxDialog | null,
  signal?: AbortSignal,
): AxDialogWatch {
  if (!readDialog) {
    return { cdp: base, detected: () => null, dispose: () => undefined };
  }
  let detectedDialog: AxDialog | null = null;
  const listeners = new Set<(dialog: AxDialog) => void>();

  const check = (): AxDialog | null => {
    if (detectedDialog) return detectedDialog;
    let dialog: AxDialog | null = null;
    try {
      dialog = readDialog();
    } catch {
      dialog = null;
    }
    if (!dialog) return null;
    detectedDialog = dialog;
    for (const listener of listeners) listener(dialog);
    listeners.clear();
    return detectedDialog;
  };

  check();
  const timer = setInterval(check, AX_DIALOG_POLL_MS);
  (timer as unknown as { unref?: () => void }).unref?.();

  const cdp: AxCdpSender = {
    send: (method: string, params?: unknown): Promise<unknown> => {
      const known = check();
      if (known) return Promise.reject(new AxDialogDetectedError(known));
      try {
        throwIfAborted(signal);
      } catch (error) {
        return Promise.reject(error);
      }
      return new Promise<unknown>((resolve, reject) => {
        let settled = false;
        const onDialog = (dialog: AxDialog) => {
          if (settled) return;
          settled = true;
          listeners.delete(onDialog);
          reject(new AxDialogDetectedError(dialog));
        };
        listeners.add(onDialog);
        let pending: Promise<unknown>;
        try {
          pending = base.send(method, params);
        } catch (error) {
          settled = true;
          listeners.delete(onDialog);
          reject(error);
          return;
        }
        pending.then(
          (value) => {
            if (settled) return;
            settled = true;
            listeners.delete(onDialog);
            resolve(value);
          },
          (error) => {
            if (settled) return;
            settled = true;
            listeners.delete(onDialog);
            reject(error);
          },
        );
      });
    },
  };

  return {
    cdp,
    detected: check,
    dispose: () => {
      clearInterval(timer);
      listeners.clear();
    },
  };
}
