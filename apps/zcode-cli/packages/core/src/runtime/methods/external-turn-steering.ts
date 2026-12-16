import type {
  ExternalTurnExecutorPort,
  PendingTurnInput,
  SessionEvent,
  SessionId,
  TraceContext,
} from "@zcode/contracts";
import { traceContextToLogContext } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";

export interface StartExternalTurnSteeringPumpInput {
  readonly sessionId: SessionId;
  readonly turnId: string;
  readonly abortSignal: AbortSignal;
  readonly events: SessionEvent[];
  readonly traceContext: TraceContext;
}

export interface ExternalTurnSteeringPump {
  notifyPendingInput(): void;
  stop(): Promise<void>;
}

function isSteerCandidate(input: PendingTurnInput): boolean {
  if (input.commandKind === "compact" || input.commandKind === "sendGoalCommand") return false;
  return (
    input.delivery === "guide" ||
    input.delivery === undefined ||
    input.inputPresentation === "user_steer"
  );
}

/**
 * 外部执行器（Antigravity）运行中插话泵：
 * `steerTurn` 接纳输入后通过 `runtime.externalTurnSteering` 唤醒，这里先把规范 user message /
 * TurnSteerDrained 落到父会话时间线，再交给 `executor.steerTurn` 以新 session/prompt 注入 ACP。
 * 不发送 session/cancel，后台子代理因此不会被误杀。旧版本执行器不支持 steering 时保持排队。
 */
export function startExternalTurnSteeringPump(
  runtime: AgentRuntimeInternal,
  executor: ExternalTurnExecutorPort,
  input: StartExternalTurnSteeringPumpInput,
): ExternalTurnSteeringPump {
  let stopped = false;
  let wakePending = false;
  let wake: (() => void) | undefined;
  const signalWake = () => {
    wakePending = true;
    const resolve = wake;
    wake = undefined;
    resolve?.();
  };
  const waitForWake = () =>
    new Promise<void>((resolve) => {
      if (stopped || input.abortSignal.aborted) {
        resolve();
        return;
      }
      if (wakePending) {
        wakePending = false;
        resolve();
        return;
      }
      wake = () => {
        wakePending = false;
        resolve();
      };
    });

  const pump = (async () => {
    while (!stopped && !input.abortSignal.aborted) {
      await waitForWake();
      if (stopped || input.abortSignal.aborted) break;
      const activeTurn = runtime.activeTurn;
      if (!activeTurn || activeTurn.turnId !== input.turnId) continue;
      const candidates = activeTurn.pendingInputs.filter(isSteerCandidate);
      if (candidates.length === 0) continue;
      if (typeof executor.steerTurn !== "function") continue;
      let supported = true;
      try {
        supported =
          executor.supportsTurnSteering === undefined
            ? true
            : await executor.supportsTurnSteering(input.sessionId);
      } catch {
        supported = false;
      }
      if (!supported) continue;
      for (const pendingInput of candidates) {
        pendingInput.delivery = "guide";
        if (pendingInput.intent) {
          pendingInput.intent = { ...pendingInput.intent, admittedDelivery: "guide" };
        }
      }
      const steerInputs = candidates.map((pendingInput) => pendingInput.input);
      try {
        await runtime.drainPendingInput({
          abortSignal: input.abortSignal,
          activeTurn,
          events: input.events,
          traceContext: input.traceContext,
        });
      } catch (error) {
        runtime.logger?.warn("External turn steering input drain failed", {
          ...traceContextToLogContext(input.traceContext),
          errorMessage: error instanceof Error ? error.message : String(error),
          event: "external_turn.steer.drain_failed",
          module: "core.runtime",
        });
        continue;
      }
      for (const text of steerInputs) {
        if (stopped || input.abortSignal.aborted) break;
        try {
          const result = await executor.steerTurn(input.sessionId, text);
          if (!result.accepted) {
            runtime.logger?.warn("External turn steering was not accepted", {
              ...traceContextToLogContext(input.traceContext),
              event: "external_turn.steer.rejected",
              module: "core.runtime",
              reason: result.reason,
            });
          }
        } catch (error) {
          runtime.logger?.warn("External turn steering failed", {
            ...traceContextToLogContext(input.traceContext),
            errorMessage: error instanceof Error ? error.message : String(error),
            event: "external_turn.steer.failed",
            module: "core.runtime",
          });
        }
      }
    }
  })();
  // 避免后台泵因未消费 rejection 拖垮进程；循环内已捕获每个可恢复错误。
  void pump.catch(() => undefined);

  const onAbort = () => signalWake();
  input.abortSignal.addEventListener("abort", onAbort, { once: true });

  return {
    notifyPendingInput: signalWake,
    async stop() {
      stopped = true;
      input.abortSignal.removeEventListener("abort", onAbort);
      signalWake();
      await pump.catch(() => undefined);
    },
  };
}
