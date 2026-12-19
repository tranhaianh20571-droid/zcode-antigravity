/**
 * 纯 CDP 小工具：objectGroup 命名、abort 感知的延时、Runtime.evaluate / callFunctionOn 封装。
 * 只依赖 `AxCdpSender`，与 Electron / Playwright 无关。
 */
import type { AxCdpSender } from "./contract.js";

let objectGroupCounter = 0;

/** 单条命令内唯一的 objectGroup 名；finally 中一次性释放。 */
export function nextObjectGroup(): string {
  return `zcode-ax-action-${Date.now().toString(36)}-${(objectGroupCounter++).toString(36)}`;
}

export function abortError(): Error {
  return new DOMException("AX action cancelled", "AbortError");
}

export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortError();
}

/** 不依赖 realm 的 AbortError 判定（DOMException 在部分运行时不是 Error 子类）。 */
export function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "AbortError"
  );
}

export function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function asNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** 可中止的轮询延时；中止时抛 AbortError。 */
export async function delay(ms: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  if (ms <= 0) return;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve();
    };
    const onAbort = () => finish(abortError());
    const timer = setTimeout(() => finish(), ms);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

interface RuntimeResponse {
  result?: { value?: unknown };
  exceptionDetails?: {
    text?: string;
    exception?: { description?: string };
  };
}

function runtimeExceptionMessage(response: RuntimeResponse): string | undefined {
  const details = response?.exceptionDetails;
  if (!details) return undefined;
  return details.exception?.description ?? details.text ?? "AX page script evaluation failed";
}

export interface EvaluateValueOptions {
  signal?: AbortSignal;
}

/** 在页面主世界求值并按值返回；页面异常转成普通 Error。 */
export async function evaluateValue<T = unknown>(
  cdp: AxCdpSender,
  expression: string,
  options: EvaluateValueOptions = {},
): Promise<T> {
  throwIfAborted(options.signal);
  const response = (await cdp.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
  })) as RuntimeResponse;
  const message = runtimeExceptionMessage(response);
  if (message) throw new Error(message);
  return response?.result?.value as T;
}

/** 在已解析的远程对象上调用函数并按值返回；对象已销毁/页面异常转成普通 Error。 */
export async function callFunctionValue<T = unknown>(
  cdp: AxCdpSender,
  objectId: string,
  functionDeclaration: string,
  args: readonly unknown[] = [],
  options: EvaluateValueOptions = {},
): Promise<T> {
  throwIfAborted(options.signal);
  const response = (await cdp.send("Runtime.callFunctionOn", {
    objectId,
    functionDeclaration,
    returnByValue: true,
    ...(args.length > 0 ? { arguments: args.map((value) => ({ value })) } : {}),
  })) as RuntimeResponse;
  const message = runtimeExceptionMessage(response);
  if (message) throw new Error(message);
  return response?.result?.value as T;
}

/** 释放本次命令创建的 remote object；失败不影响已得到的结果。 */
export async function releaseObjectGroup(cdp: AxCdpSender, objectGroup: string): Promise<void> {
  await cdp.send("Runtime.releaseObjectGroup", { objectGroup }).catch(() => undefined);
}
