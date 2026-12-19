/**
 * 在途工具调用登记表与单调用精准取消（Ticket 05 Pass 5A-3b）。
 *
 * 唯一 owner：每个 `ToolExecutorImpl`（= 每个 runtime）一份。call-runner 在 handler 即将执行前登记，
 * 调用完全结束（结果/错误事件已发出、在途文件 IO 已结算，且精准取消时 handler 已 settle）后注销。
 *
 * 「确认停止」的唯一判据：本次调用的生命周期已结束 **并且** handler promise 已 settle。
 * 工具声明 `cancellation.preciseStop` 才允许精准取消：只有这样的工具保证自己在动作/子进程
 * 确认结束之后才 settle。未确认（超时）时调用方不得据此启动替代动作。
 */

/** 本次调用最终如何结束。 */
export type ActiveToolCallOutcome = "cancelled" | "completed" | "failed";

/** 只读投影：给调用方定位「当前卡住的那个调用」。 */
export interface ActiveToolCallSnapshot {
  toolCallId: string;
  toolName: string;
  startedAt: number;
  /** 工具是否声明可确认停止；false 时取消请求返回 `unsupported`。 */
  preciseStop: boolean;
}

export interface ActiveToolCallHandle extends ActiveToolCallSnapshot {
  /** 只 abort 本次调用的 controller；turn 与会话继续。重复调用无副作用。 */
  requestCancel(): void;
  /** 生命周期结束（且精准取消时 handler 已 settle）后 resolve；只 resolve，不 reject。 */
  settled: Promise<ActiveToolCallOutcome>;
}

/**
 * - `cancelled` / `completed` / `failed`：已确认结束（调用确实不再运行）。
 * - `unsupported`：工具没有声明可确认停止，不参与精准取消。
 * - `notRunning`：登记表里没有这个调用（未开始或已结束）。
 * - `unconfirmed`：超过等待窗口仍未确认结束；调用方严禁据此放行后续动作。
 */
export type PreciseToolCallCancellationStatus =
  | "cancelled"
  | "completed"
  | "failed"
  | "unsupported"
  | "notRunning"
  | "unconfirmed";

export interface PreciseToolCallCancellationResult {
  status: PreciseToolCallCancellationStatus;
  toolCallId: string;
  toolName?: string;
}

/** 等待确认停止的默认窗口；超时只影响调用方决策，不改变被取消调用的收尾。 */
export const DEFAULT_PRECISE_CANCELLATION_CONFIRM_TIMEOUT_MS = 10_000;

export class ActiveToolCallRegistry {
  private readonly calls = new Map<string, ActiveToolCallHandle>();
  private readonly cancellations = new Map<
    string,
    Promise<PreciseToolCallCancellationResult>
  >();

  /** 登记一个在途调用；返回注销函数（幂等）。 */
  register(handle: ActiveToolCallHandle): () => void {
    this.calls.set(handle.toolCallId, handle);
    return () => {
      if (this.calls.get(handle.toolCallId) !== handle) return;
      this.calls.delete(handle.toolCallId);
      this.cancellations.delete(handle.toolCallId);
    };
  }

  list(): ActiveToolCallSnapshot[] {
    return [...this.calls.values()].map(({ toolCallId, toolName, startedAt, preciseStop }) => ({
      toolCallId,
      toolName,
      startedAt,
      preciseStop,
    }));
  }

  /**
   * 请求精准取消一个在途调用并等待确认。
   * 同一 toolCallId 的并发请求共享同一次取消；上一次结果已出（仍未确认）时可以再次等待。
   */
  cancel(
    toolCallId: string,
    options?: { timeoutMs?: number },
  ): Promise<PreciseToolCallCancellationResult> {
    const inFlight = this.cancellations.get(toolCallId);
    if (inFlight) return inFlight;
    const call = this.calls.get(toolCallId);
    if (!call) return Promise.resolve({ status: "notRunning", toolCallId });
    if (!call.preciseStop)
      return Promise.resolve({ status: "unsupported", toolCallId, toolName: call.toolName });
    const cancellation = this.runCancellation(
      call,
      options?.timeoutMs ?? DEFAULT_PRECISE_CANCELLATION_CONFIRM_TIMEOUT_MS,
    );
    this.cancellations.set(toolCallId, cancellation);
    void cancellation.then(() => {
      if (this.cancellations.get(toolCallId) === cancellation) {
        this.cancellations.delete(toolCallId);
      }
    });
    return cancellation;
  }

  private async runCancellation(
    call: ActiveToolCallHandle,
    timeoutMs: number,
  ): Promise<PreciseToolCallCancellationResult> {
    const base = { toolCallId: call.toolCallId, toolName: call.toolName };
    try {
      call.requestCancel();
      const outcome = await raceWithTimeout(call.settled, timeoutMs);
      // 超时即未确认：被取消的调用可能还在收尾，调用方不得放行替代动作。
      if (outcome === undefined) return { ...base, status: "unconfirmed" };
      return { ...base, status: outcome };
    } catch {
      // settled 理论上只 resolve；异常同样按未确认处理（安全方向）。
      return { ...base, status: "unconfirmed" };
    }
  }
}

/** 超时返回 undefined；不会让原 promise 变成 unhandled rejection。 */
async function raceWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), Math.max(1, timeoutMs));
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
