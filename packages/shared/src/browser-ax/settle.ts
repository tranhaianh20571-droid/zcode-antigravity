/**
 * AX Fast Path 事件驱动 settle。
 *
 * 接缝只有 `AxCdpSender`（发 CDP 命令，没有事件订阅），因此 settle 在页面里安装一个轻量监视器：
 * - MutationObserver 记录 DOM 变更（childList/attributes/characterData，子树）；
 * - 包裹 fetch 与 XMLHttpRequest 记录在途请求数（动作前安装，才能捕获动作同步触发的请求）；
 * - 每次活动更新 `lastActivity`，宿主按 ~20ms 轮询快照，直到「无在途请求 + 静默 ≥ quietMs」（settled），
 *   或到达上限（capMs；检测到导航后放宽到 navCapMs）。
 *
 * 导航（整页加载/刷新）会销毁旧 document 的监视器与 evaluate 上下文：快照求值失败或监视器消失即判定
 * navigated，在新 document 上重新安装监视器并等 readyState=complete + 安静窗口。整个过程不是固定 sleep，
 * 页面安静时尽早结束；轮询在宿主侧进行，因此 AbortSignal 可以立即中断等待。
 */
import {
  AX_SETTLE_DEFAULT_CAP_MS,
  AX_SETTLE_DEFAULT_NAV_CAP_MS,
  AX_SETTLE_DEFAULT_QUIET_MS,
  type AxCdpSender,
  type AxSettleOptions,
} from "./contract.js";
import { asNumber, asString, delay, evaluateValue, isAbortError, throwIfAborted } from "./cdp.js";
import { isAxDialogDetectedError } from "./dialogWatch.js";

/** 宿主轮询间隔：足够快让安静即结束，又不至于压满 chrome.debugger 往返。 */
const SETTLE_POLL_MS = 20;
const MONITOR_KEY_PREFIX = "__zcodeAxSettleMonitor__";
let settleTokenCounter = 0;

/** 单条命令内唯一的监视器 token（避免并发/迟到清理串到别的动作）。 */
export function createAxSettleToken(): string {
  return `${Date.now().toString(36)}${(settleTokenCounter++).toString(36)}`;
}

function monitorKey(token: string): string {
  return `${MONITOR_KEY_PREFIX}${token}`;
}

function normalizeMs(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.trunc(value));
}

/**
 * 页面侧安装监视器。保存原始 fetch / XHR.send 与 observer，清理时逐个还原，
 * 不把补丁留在页面里。监视器对页面不可枚举、只挂在 window 的一个唯一键上。
 */
function installExpression(token: string): string {
  const key = JSON.stringify(monitorKey(token));
  return `(() => {
    const key = ${key};
    if (window[key]) {
      return { present: true, url: location.href, readyState: document.readyState };
    }
    const state = {
      startedAt: performance.now(),
      lastActivity: performance.now(),
      pending: 0,
      mutations: 0,
    };
    const bump = () => { state.lastActivity = performance.now(); };
    const restore = [];
    try {
      const observer = new MutationObserver((records) => {
        state.mutations += records.length;
        bump();
      });
      observer.observe(document, {
        subtree: true,
        childList: true,
        attributes: true,
        characterData: true,
      });
      state.observer = observer;
    } catch (error) {}
    try {
      const originalFetch = window.fetch;
      if (typeof originalFetch === "function") {
        const wrappedFetch = function (...args) {
          state.pending += 1;
          bump();
          let result;
          try {
            result = originalFetch.apply(this, args);
          } catch (error) {
            state.pending = Math.max(0, state.pending - 1);
            throw error;
          }
          Promise.resolve(result)
            .then(
              (value) => {
                state.pending = Math.max(0, state.pending - 1);
                bump();
                return value;
              },
              (error) => {
                state.pending = Math.max(0, state.pending - 1);
                bump();
                throw error;
              },
            )
            .catch(() => undefined);
          return result;
        };
        try {
          window.fetch = wrappedFetch;
          if (window.fetch === wrappedFetch) {
            restore.push(() => {
              if (window.fetch === wrappedFetch) window.fetch = originalFetch;
            });
          }
        } catch (error) {}
      }
    } catch (error) {}
    try {
      const XHR = window.XMLHttpRequest;
      if (XHR && XHR.prototype) {
        const originalSend = XHR.prototype.send;
        const wrappedSend = function (...args) {
          state.pending += 1;
          bump();
          let finished = false;
          const finish = () => {
            if (finished) return;
            finished = true;
            state.pending = Math.max(0, state.pending - 1);
            bump();
          };
          try {
            this.addEventListener("loadend", finish, { once: true });
            this.addEventListener("error", finish, { once: true });
            this.addEventListener("abort", finish, { once: true });
            this.addEventListener("timeout", finish, { once: true });
            return originalSend.apply(this, args);
          } catch (error) {
            finish();
            throw error;
          }
        };
        XHR.prototype.send = wrappedSend;
        if (XHR.prototype.send === wrappedSend) {
          restore.push(() => {
            if (XHR.prototype.send === wrappedSend) XHR.prototype.send = originalSend;
          });
        }
      }
    } catch (error) {}
    state.restore = () => {
      try {
        if (state.observer) state.observer.disconnect();
      } catch (error) {}
      for (const undo of restore) {
        try {
          undo();
        } catch (error) {}
      }
    };
    window[key] = state;
    return { present: true, url: location.href, readyState: document.readyState };
  })()`;
}

/** 页面侧清理监视器并还原被包裹的 fetch / XHR.send。 */
function disposeExpression(token: string): string {
  const key = JSON.stringify(monitorKey(token));
  return `(() => {
    const key = ${key};
    const state = window[key];
    if (!state) return true;
    try {
      if (typeof state.restore === "function") state.restore();
    } catch (error) {}
    try {
      delete window[key];
    } catch (error) {
      window[key] = undefined;
    }
    return true;
  })()`;
}

/**
 * 读取监视器快照。`touch=true` 时把 lastActivity 抬到当前时刻，保证 settle 至少等一个安静窗口
 * （点击后通过 setTimeout 等方式延迟触发的处理函数也落在窗口内）。
 */
function snapshotExpression(token: string, touch: boolean): string {
  const key = JSON.stringify(monitorKey(token));
  const touchStatement = touch ? "state.lastActivity = performance.now();" : "";
  return `(() => {
    const key = ${key};
    const state = window[key];
    if (!state) {
      return { present: false, url: location.href, readyState: document.readyState, now: performance.now() };
    }
    ${touchStatement}
    return {
      present: true,
      url: location.href,
      readyState: document.readyState,
      now: performance.now(),
      pending: state.pending,
      lastActivity: state.lastActivity,
      mutations: state.mutations,
    };
  })()`;
}

interface MonitorSnapshot {
  present: boolean;
  url: string;
  readyState: string;
  now: number;
  pending: number;
  lastActivity: number;
}

function normalizeSnapshot(raw: unknown): MonitorSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.present !== "boolean") return null;
  const now = asNumber(value.now);
  return {
    present: value.present,
    url: asString(value.url),
    readyState: asString(value.readyState),
    now,
    pending: Math.max(0, asNumber(value.pending)),
    lastActivity: asNumber(value.lastActivity) || now,
  };
}

export interface AxSettleMonitorStart {
  /** 安装监视器时的 URL；用于识别同文档导航（pushState/hash）。 */
  startUrl: string;
}

export interface AxSettleResult {
  settled: boolean;
  navigated: boolean;
  elapsedMs: number;
}

/**
 * 在分发动作之前安装 settle 监视器（动作同步触发的 DOM 变更/fetch/XHR 才能被捕获）。
 * 规格：docs/browser-use/2026-12-19-browser-ax-fast-path-spec.md §5。
 */
export async function beginAxSettleMonitor(
  cdp: AxCdpSender,
  token: string,
  signal?: AbortSignal,
): Promise<AxSettleMonitorStart> {
  const value = await evaluateValue<Record<string, unknown>>(cdp, installExpression(token), {
    signal,
  });
  return { startUrl: asString(value?.url) };
}

/**
 * 动作后等待页面安静（DOM 变更 + 在途请求）。`touch=false` 时首次快照不抬高 lastActivity。
 * 到达上限返回 `settled: false`，不假装页面已经稳定。
 */
export async function finishAxSettle(
  cdp: AxCdpSender,
  token: string,
  start: AxSettleMonitorStart,
  options: AxSettleOptions & { signal?: AbortSignal } = {},
): Promise<AxSettleResult> {
  const signal = options.signal;
  const quietMs = normalizeMs(options.quietMs, AX_SETTLE_DEFAULT_QUIET_MS);
  const capMs = normalizeMs(options.capMs, AX_SETTLE_DEFAULT_CAP_MS);
  const navCapMs = Math.max(capMs, normalizeMs(options.navCapMs, AX_SETTLE_DEFAULT_NAV_CAP_MS));
  const startedAt = Date.now();
  let navigated = false;
  let touched = false;

  for (;;) {
    throwIfAborted(signal);
    const elapsed = Date.now() - startedAt;
    const effectiveCap = navigated ? navCapMs : capMs;
    let snapshot: MonitorSnapshot | null = null;
    try {
      const raw = await evaluateValue<Record<string, unknown>>(
        cdp,
        snapshotExpression(token, !touched),
        { signal },
      );
      touched = true;
      snapshot = normalizeSnapshot(raw);
    } catch (error) {
      // 批次弹窗观察器的中止信号必须向上传播，不能被当作「页面导航中」继续轮询到上限。
      if (isAbortError(error) || isAxDialogDetectedError(error)) throw error;
      // 求值失败最常见的原因是旧 document 被新 document 替换（整页导航）；按导航继续等待新文档。
      touched = true;
      snapshot = null;
    }

    if (!snapshot) {
      navigated = true;
      if (elapsed >= (navigated ? navCapMs : capMs)) {
        return { settled: false, navigated, elapsedMs: Date.now() - startedAt };
      }
      await delay(SETTLE_POLL_MS, signal);
      continue;
    }

    if (!snapshot.present) {
      // 监视器只在整页导航/刷新后消失（动作前一定装过）：判定为导航，在新 document 上重装监视器。
      navigated = true;
      if (snapshot.url && snapshot.url !== start.startUrl) navigated = true;
      try {
        await evaluateValue(cdp, installExpression(token), { signal });
      } catch (error) {
        if (isAbortError(error) || isAxDialogDetectedError(error)) throw error;
        // 新 document 还在切换中；下一轮快照再尝试安装。
      }
      if (elapsed >= navCapMs) {
        return { settled: false, navigated, elapsedMs: Date.now() - startedAt };
      }
      await delay(SETTLE_POLL_MS, signal);
      continue;
    }

    if (snapshot.url !== start.startUrl) navigated = true;
    const idleMs = snapshot.now - snapshot.lastActivity;
    const networkQuiet = snapshot.pending <= 0;
    const ready = navigated
      ? snapshot.readyState === "complete"
      : snapshot.readyState !== "loading";
    if (networkQuiet && ready && idleMs >= quietMs) {
      return { settled: true, navigated, elapsedMs: Date.now() - startedAt };
    }
    if (elapsed >= effectiveCap) {
      return { settled: false, navigated, elapsedMs: Date.now() - startedAt };
    }
    await delay(SETTLE_POLL_MS, signal);
  }
}

/** 动作结束后清理页面监视器；导航或页面异常时静默忽略。 */
export async function disposeAxSettleMonitor(cdp: AxCdpSender, token: string): Promise<void> {
  await evaluateValue(cdp, disposeExpression(token)).catch(() => undefined);
}
