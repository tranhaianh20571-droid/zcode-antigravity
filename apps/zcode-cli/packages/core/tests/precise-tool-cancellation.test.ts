// Ticket 05 Pass 5A-3b：单调用精准取消与「确认停止」语义。
// 钉住四条纪律：
//   1. 只有声明 cancellation.preciseStop 的调用可被精准取消；其余一律 unsupported，不 abort。
//   2. 取消只 abort 本次调用：turn signal 不受影响，本次调用以 ToolCancelled 结果结算。
//   3. 「确认停止」= 生命周期结束 **且** handler 已 settle；executor 立即 reject 不算确认。
//   4. 窗口内未确认返回 unconfirmed，调用方不得据此放行替代动作；未确认后可再次等待。
import {
  CoreErrorType,
  createRootTraceContext,
  createSessionId,
  createToolCallId,
  createTurnId,
} from "@zcode/contracts";
import { describe, expect, it } from "vitest";
import { PermissionService, defaultPermissionConfig } from "../src/permission/service.js";
import { createToolExecutor } from "../src/tool/executor.js";
import { escalateToolEntry } from "../src/tool/handlers/escalate.js";
import { createToolRegistry } from "../src/tool/registry.js";
import type { ToolEntry, ToolHandler } from "../src/tool/types.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";

const PROBE_NAME = "PreciseCancelProbe";

function probeEntry(options: {
  preciseStop: boolean;
  handler: ToolHandler;
  name?: string;
}): ToolEntry {
  const name = options.name ?? PROBE_NAME;
  return {
    ...escalateToolEntry,
    capability: name,
    metadata: {
      ...escalateToolEntry.metadata,
      name,
      readOnly: true,
      destructive: false,
      concurrentSafe: true,
      needsApproval: false,
    },
    inputSchema: {},
    outputSchema: {},
    runtimeInputSchema: undefined,
    runtimeOutputSchema: undefined,
    timeout: { kind: "none" },
    cancellation: {
      supported: true,
      cleanup: "none",
      userVisibleMessage: "Probe was cancelled",
      ...(options.preciseStop ? { preciseStop: true } : {}),
    },
    handler: options.handler,
  };
}

interface ProbeControl {
  /** handler 已开始执行。 */
  started: Promise<void>;
  /** handler 观察到自身 abortSignal 的次数。 */
  aborts: number;
  /** 让 handler settle（模拟「动作确认结束」）。 */
  release: () => void;
}

function controlledHandler(): { handler: ToolHandler; control: ProbeControl } {
  let resolveStarted: () => void = () => undefined;
  const started = new Promise<void>((resolve) => {
    resolveStarted = resolve;
  });
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const control: ProbeControl = { started, aborts: 0, release: () => release() };
  const handler: ToolHandler = async (_input, context) => {
    context.abortSignal.addEventListener(
      "abort",
      () => {
        control.aborts += 1;
      },
      { once: true },
    );
    resolveStarted();
    await released;
    return { ok: true };
  };
  return { handler, control };
}

function createExecutor(entries: ToolEntry | ToolEntry[]) {
  const sessionId = createSessionId("precise-cancel");
  const turnId = createTurnId("precise-cancel");
  const traceContext = createRootTraceContext({ sessionId, turnId });
  const registry = createToolRegistry();
  for (const entry of Array.isArray(entries) ? entries : [entries]) registry.register(entry);
  const executor = createToolExecutor({
    emitEvent: async () => undefined,
    mode: "build",
    permissionBroker: {
      async requestPermission() {
        return { decision: "allow" as const };
      },
    },
    permissionService: new PermissionService(defaultPermissionConfig),
    registry,
    sessionId,
    turnId,
    traceContext,
    workingDirectory: "/workspace/never-read",
  });
  return { executor, traceContext };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("单调用精准取消", () => {
  it("未声明 preciseStop 的调用不参与精准取消，handler 不被 abort", async () => {
    const { handler, control } = controlledHandler();
    const { executor, traceContext } = createExecutor(
      probeEntry({ preciseStop: false, handler }),
    );
    const callId = createToolCallId("call-unsupported");
    const execution = executor.execute(
      { id: callId, input: {}, name: PROBE_NAME },
      { traceContext },
    );
    await control.started;

    await expect(executor.cancelToolCall(callId, { timeoutMs: 50 })).resolves.toMatchObject({
      status: "unsupported",
      toolName: PROBE_NAME,
    });

    control.release();
    const result = await execution;
    expect(result.success).toBe(true);
    expect(control.aborts).toBe(0);
  });

  it("确认停止必须等 handler 真正结束；结果不提前结算，turn 不受影响", async () => {
    const { handler, control } = controlledHandler();
    const { executor, traceContext } = createExecutor(probeEntry({ preciseStop: true, handler }));
    const callId = createToolCallId("call-confirmed");
    const turnController = new AbortController();
    const execution = executor.execute(
      { id: callId, input: {}, name: PROBE_NAME },
      { traceContext, signal: turnController.signal },
    );
    await control.started;
    expect(executor.listActiveToolCalls()).toEqual([
      expect.objectContaining({ toolCallId: callId, preciseStop: true }),
    ]);

    const cancellation = executor.cancelToolCall(callId, { timeoutMs: 5_000 });
    // Ticket 05 Pass 5A-3c：handler 未 settle 前执行器不结算本次调用（避免提前推进）；
    // 不得报告确认停止，也不能把 ToolCancelled 结果交回 turn loop。
    const resultBeforeRelease = await Promise.race([
      execution.then(() => "settled" as const),
      delay(20).then(() => "pending" as const),
    ]);
    expect(resultBeforeRelease).toBe("pending");
    expect(turnController.signal.aborted).toBe(false);
    expect(control.aborts).toBe(1);
    expect(executor.listActiveToolCalls()).toHaveLength(1);
    const early = await Promise.race([
      cancellation.then(() => "resolved" as const),
      delay(20).then(() => "pending" as const),
    ]);
    expect(early).toBe("pending");

    control.release();
    const result = await execution;
    expect(result.success).toBe(false);
    expect(result.error?.type).toBe(CoreErrorType.ToolCancelled);
    await expect(cancellation).resolves.toMatchObject({
      status: "cancelled",
      toolCallId: callId,
    });
    expect(executor.listActiveToolCalls()).toHaveLength(0);
  });

  it("窗口内未确认返回 unconfirmed，结果仍未放行，之后可再次等待到确认", async () => {
    const { handler, control } = controlledHandler();
    const { executor, traceContext } = createExecutor(probeEntry({ preciseStop: true, handler }));
    const callId = createToolCallId("call-unconfirmed");
    const execution = executor.execute(
      { id: callId, input: {}, name: PROBE_NAME },
      { traceContext },
    );
    await control.started;

    await expect(executor.cancelToolCall(callId, { timeoutMs: 30 })).resolves.toMatchObject({
      status: "unconfirmed",
    });
    // 未确认期间调用仍在登记表里且结果不返回：调用方不得据此放行替代动作。
    expect(executor.listActiveToolCalls().map((call) => call.toolCallId)).toContain(callId);
    const stillPending = await Promise.race([
      execution.then(() => "settled" as const),
      delay(10).then(() => "pending" as const),
    ]);
    expect(stillPending).toBe("pending");

    control.release();
    const second = executor.cancelToolCall(callId, { timeoutMs: 1_000 });
    const result = await execution;
    expect(result.success).toBe(false);
    expect(result.error?.type).toBe(CoreErrorType.ToolCancelled);
    await expect(second).resolves.toMatchObject({
      status: "cancelled",
      toolCallId: callId,
    });
    expect(executor.listActiveToolCalls()).toHaveLength(0);
  });

  it("确认停止前执行器不推进下一调度组", async () => {
    const { handler, control } = controlledHandler();
    const secondName = "PreciseCancelProbeSecond";
    let secondStarted = 0;
    const secondHandler: ToolHandler = async () => {
      secondStarted += 1;
      return { ok: true };
    };
    const { executor, traceContext } = createExecutor([
      probeEntry({ preciseStop: true, handler }),
      probeEntry({ preciseStop: false, handler: secondHandler, name: secondName }),
    ]);
    const firstCallId = createToolCallId("call-group-first");
    const secondCallId = createToolCallId("call-group-second");
    const schedule = {
      items: [
        {
          toolCallId: firstCallId,
          toolName: PROBE_NAME,
          dependencies: [],
          canRunParallel: false,
        },
        {
          toolCallId: secondCallId,
          toolName: secondName,
          dependencies: [firstCallId],
          canRunParallel: false,
        },
      ],
      parallelGroups: [[firstCallId], [secondCallId]],
      executionOrder: [firstCallId, secondCallId],
    };
    const generator = executor.executeSchedule(
      [
        { id: firstCallId, name: PROBE_NAME, input: {} },
        { id: secondCallId, name: secondName, input: {} },
      ],
      schedule,
      { traceContext },
    );
    expect((await generator.next()).value).toMatchObject({
      type: "batch_start",
      toolCallIds: [firstCallId],
    });
    const firstBatch = generator.next();
    await control.started;
    const cancellation = executor.cancelToolCall(firstCallId, { timeoutMs: 5_000 });
    await delay(20);
    // 旧进程 handler 未确认结束前，后续调度组不得启动。
    expect(secondStarted).toBe(0);

    control.release();
    expect((await firstBatch).value).toMatchObject({
      type: "batch_complete",
      parallelGroupIndex: 0,
    });
    expect((await generator.next()).value).toMatchObject({
      type: "batch_start",
      toolCallIds: [secondCallId],
    });
    expect((await generator.next()).value).toMatchObject({
      type: "batch_complete",
      parallelGroupIndex: 1,
    });
    const done = await generator.next();
    expect(done.done).toBe(true);
    expect(done.value?.find((result) => result.toolCallId === secondCallId)?.success).toBe(true);
    expect(secondStarted).toBe(1);
    await expect(cancellation).resolves.toMatchObject({ status: "cancelled" });
  });

  it("runtime 暴露 cancelToolCall / listActiveToolCalls 委托其 executor", async () => {
    const sessionId = createSessionId("precise-cancel-runtime");
    const runtime = createTestAgentRuntime(
      sessionId,
      { mode: "yolo", workingDirectory: "/workspace/never-read" },
      { eventStore: createTestSessionEventStore() },
    );
    try {
      expect(runtime.listActiveToolCalls()).toEqual([]);
      await expect(runtime.cancelToolCall(createToolCallId("missing"))).resolves.toMatchObject({
        status: "notRunning",
      });
    } finally {
      await runtime.close();
    }
  });

  it("同一调用的并发取消共享同一次 abort", async () => {
    const { handler, control } = controlledHandler();
    const { executor, traceContext } = createExecutor(probeEntry({ preciseStop: true, handler }));
    const callId = createToolCallId("call-idempotent");
    const execution = executor.execute(
      { id: callId, input: {}, name: PROBE_NAME },
      { traceContext },
    );
    await control.started;

    const first = executor.cancelToolCall(callId, { timeoutMs: 5_000 });
    const second = executor.cancelToolCall(callId, { timeoutMs: 5_000 });
    expect(second).toBe(first);
    const beforeRelease = await Promise.race([
      execution.then(() => "settled" as const),
      delay(20).then(() => "pending" as const),
    ]);
    expect(beforeRelease).toBe("pending");
    control.release();
    const result = await execution;
    expect(result.error?.type).toBe(CoreErrorType.ToolCancelled);
    await expect(first).resolves.toMatchObject({ status: "cancelled" });
    await expect(second).resolves.toMatchObject({ status: "cancelled" });
    expect(control.aborts).toBe(1);
  });

  it("不在登记表里的调用返回 notRunning；已结束的调用不再可取消", async () => {
    const { handler, control } = controlledHandler();
    const { executor, traceContext } = createExecutor(probeEntry({ preciseStop: true, handler }));
    await expect(executor.cancelToolCall("never-started")).resolves.toMatchObject({
      status: "notRunning",
    });

    const callId = createToolCallId("call-finished");
    const execution = executor.execute(
      { id: callId, input: {}, name: PROBE_NAME },
      { traceContext },
    );
    await control.started;
    control.release();
    await execution;

    await expect(executor.cancelToolCall(callId)).resolves.toMatchObject({
      status: "notRunning",
    });
  });

  it("普通 turn 取消不等待 handler（既有行为不变）", async () => {
    const { handler, control } = controlledHandler();
    const { executor, traceContext } = createExecutor(probeEntry({ preciseStop: true, handler }));
    const callId = createToolCallId("call-turn-abort");
    const turnController = new AbortController();
    const execution = executor.execute(
      { id: callId, input: {}, name: PROBE_NAME },
      { traceContext, signal: turnController.signal },
    );
    await control.started;
    turnController.abort(new Error("turn cancelled"));

    const result = await execution;
    expect(result.error?.type).toBe(CoreErrorType.ToolCancelled);
    // handler 仍在跑，但普通取消路径不等待它；登记表随之注销。
    expect(executor.listActiveToolCalls()).toHaveLength(0);
    control.release();
  });
});
