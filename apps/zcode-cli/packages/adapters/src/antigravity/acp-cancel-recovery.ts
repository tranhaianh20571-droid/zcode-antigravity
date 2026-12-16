import type { AntigravityAcpProcessManager } from "./acp-process-manager.js";

export const ANTIGRAVITY_CANCEL_SETTLE_TIMEOUT_MS = 5_000;

export type AntigravityPromptRunOutcome =
  | { readonly outcome: "completed"; readonly result: unknown }
  | {
      readonly outcome: "cancelled";
      readonly settle: "settled" | "recycled";
      readonly stopReason?: string;
    };

export interface RunAntigravityPromptWithCancelInput {
  readonly manager: AntigravityAcpProcessManager;
  readonly sessionId: string;
  readonly promptPromise: Promise<unknown>;
  readonly abortSignal?: AbortSignal;
  readonly settleTimeoutMs?: number;
  readonly terminateProcessTree?: () => Promise<void>;
}

/**
 * 发送 session/cancel 后在有界 settle 预算内等待 prompt 收口；
 * 超时（或进程已死）时回收整棵进程树，下一步由执行器重建干净会话。
 */
export async function runAntigravityPromptWithCancel(
  input: RunAntigravityPromptWithCancelInput,
): Promise<AntigravityPromptRunOutcome> {
  const settleTimeoutMs = input.settleTimeoutMs ?? ANTIGRAVITY_CANCEL_SETTLE_TIMEOUT_MS;
  const terminate =
    input.terminateProcessTree ?? (() => input.manager.terminate());
  const promptSettled = input.promptPromise.then(
    (value) => ({ status: "fulfilled" as const, value }),
    (error: unknown) => ({ status: "rejected" as const, error }),
  );
  const signal = input.abortSignal;
  if (!signal) {
    const settled = await promptSettled;
    if (settled.status === "rejected") throw settled.error;
    return { outcome: "completed", result: settled.value };
  }
  if (signal.aborted) {
    return await cancelAndSettle({ input, promptSettled, terminate, settleTimeoutMs });
  }
  let abortListener: (() => void) | undefined;
  try {
    const winner = await Promise.race([
      promptSettled.then((settled) => ({ kind: "prompt" as const, settled })),
      new Promise<{ kind: "abort" }>((resolve) => {
        abortListener = () => resolve({ kind: "abort" });
        signal.addEventListener("abort", abortListener, { once: true });
      }),
    ]);
    if (winner.kind === "abort") {
      return await cancelAndSettle({ input, promptSettled, terminate, settleTimeoutMs });
    }
    if (winner.settled.status === "rejected") throw winner.settled.error;
    return { outcome: "completed", result: winner.settled.value };
  } finally {
    if (abortListener) signal.removeEventListener("abort", abortListener);
  }
}

async function cancelAndSettle(input: {
  input: RunAntigravityPromptWithCancelInput & { sessionId: string };
  promptSettled: Promise<
    { status: "fulfilled"; value: unknown } | { status: "rejected"; error: unknown }
  >;
  terminate: () => Promise<void>;
  settleTimeoutMs: number;
}): Promise<AntigravityPromptRunOutcome> {
  input.input.manager.cancel(input.input.sessionId);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<{ kind: "timeout" }>((resolve) => {
    timer = setTimeout(() => resolve({ kind: "timeout" }), input.settleTimeoutMs);
    timer.unref?.();
  });
  const settled = await Promise.race([
    input.promptSettled.then((result) => ({ kind: "settled" as const, result })),
    timeout,
  ]);
  if (timer) clearTimeout(timer);
  if (settled.kind === "settled" && settled.result.status === "fulfilled") {
    return {
      outcome: "cancelled",
      settle: "settled",
      ...(getStopReason(settled.result.value)
        ? { stopReason: getStopReason(settled.result.value) }
        : {}),
    };
  }
  if (settled.kind === "settled" && settled.result.status === "rejected") {
    // 取消后进程退出导致的 reject 属于回收路径；仍需清理进程树。
    if (input.input.manager.alive) await input.terminate();
    return { outcome: "cancelled", settle: "settled" };
  }
  // 超时卡死：回收进程树并吞掉随后必然到来的 pending reject。
  await input.terminate();
  return { outcome: "cancelled", settle: "recycled" };
}

function getStopReason(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const stopReason = (value as { stopReason?: unknown }).stopReason;
  return typeof stopReason === "string" ? stopReason : undefined;
}
