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
  /**
   * Ticket 05 Pass 5A-3c：由 `ActiveToolCallRegistry.register` 分配的进程内唯一、不复用登记身份。
   * 只经进程内快照 → 目标绑定 → 取消选项传递，不进入模型可见内容、持久化或 V4；
   * 旧四字段快照/mock 省略该字段时保持兼容。
   */
  registrationId?: string;
}

export interface ActiveToolCallHandle extends ActiveToolCallSnapshot {
  /** 只 abort 本次调用的 controller；turn 与会话继续。重复调用无副作用。 */
  requestCancel(): void;
  /** 生命周期结束（且精准取消时 handler 已 settle）后 resolve；只 resolve，不 reject。 */
  settled: Promise<ActiveToolCallOutcome>;
}

export interface PreciseToolCallCancellationOptions {
  timeoutMs?: number;
  /**
   * 期望的登记实例身份。提供时 registry 必须在同一个同步段内核对当前句柄与期望身份，
   * 不匹配（旧快照、同 ID 新登记、已注销）返回 `notRunning` 且绝不触碰新登记。
   */
  registrationId?: string;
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

interface RegisteredToolCall {
  registrationId: string;
  handle: ActiveToolCallHandle;
}

// 进程内单调递增：登记身份永不复用，即使旧登记已注销或被同 ID 新登记替换。
let nextActiveToolCallRegistrationNumber = 0;

function allocateRegistrationId(): string {
  nextActiveToolCallRegistrationNumber += 1;
  return `tool-call-registration-${nextActiveToolCallRegistrationNumber}`;
}

export class ActiveToolCallRegistry {
  private readonly calls = new Map<string, RegisteredToolCall>();
  private readonly cancellations = new Map<
    string,
    Promise<PreciseToolCallCancellationResult>
  >();

  /** 登记一个在途调用；返回注销函数（幂等）。登记身份只由本登记表分配，忽略调用方自带的同名字段。 */
  register(handle: ActiveToolCallHandle): () => void {
    const entry: RegisteredToolCall = {
      registrationId: allocateRegistrationId(),
      handle,
    };
    this.calls.set(handle.toolCallId, entry);
    return () => {
      if (this.calls.get(handle.toolCallId) === entry) {
        this.calls.delete(handle.toolCallId);
      }
      // 只清理本次登记自己的在途取消：旧登记晚到的注销/settle 不得影响同 ID 新登记及其取消。
      this.cancellations.delete(entry.registrationId);
    };
  }

  list(): ActiveToolCallSnapshot[] {
    return [...this.calls.values()].map(({ registrationId, handle }) => ({
      toolCallId: handle.toolCallId,
      toolName: handle.toolName,
      startedAt: handle.startedAt,
      preciseStop: handle.preciseStop,
      registrationId,
    }));
  }

  /**
   * 请求精准取消一个在途调用并等待确认。
   * 同一登记实例的并发请求共享同一次取消；上一次结果已出（仍未确认）时可以再次等待。
   * 取消前必须在同一同步段核对当前句柄与期望 `registrationId`，绝不把旧目标的取消落到同 ID 新登记上。
   */
  cancel(
    toolCallId: string,
    options?: PreciseToolCallCancellationOptions,
  ): Promise<PreciseToolCallCancellationResult> {
    const call = this.calls.get(toolCallId);
    if (!call) return Promise.resolve({ status: "notRunning", toolCallId });
    // Ticket 05 Pass 5A-3c 退修：旧快照或同 ID 新登记的身份不匹配时立即返回，绝不共享/触碰新登记。
    if (options?.registrationId !== undefined && call.registrationId !== options.registrationId) {
      return Promise.resolve({ status: "notRunning", toolCallId });
    }
    const inFlight = this.cancellations.get(call.registrationId);
    if (inFlight) return inFlight;
    if (!call.handle.preciseStop) {
      return Promise.resolve({
        status: "unsupported",
        toolCallId,
        toolName: call.handle.toolName,
      });
    }
    const cancellation = this.runCancellation(
      call.handle,
      options?.timeoutMs ?? DEFAULT_PRECISE_CANCELLATION_CONFIRM_TIMEOUT_MS,
    );
    this.cancellations.set(call.registrationId, cancellation);
    void cancellation.then(() => {
      if (this.cancellations.get(call.registrationId) === cancellation) {
        this.cancellations.delete(call.registrationId);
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
