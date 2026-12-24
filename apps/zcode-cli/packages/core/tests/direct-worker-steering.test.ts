// Ticket 05 Pass 5A-1：V4 steerWorker 直达 Worker、状态边界与父会话静默尾注回归。
import { describe, expect, it, vi } from "vitest";
import {
  createSessionId,
  modelMessageContentToText,
  type Logger,
  type SubagentPort,
  type SubagentSteerWorkerResult,
  type TraceContext,
} from "@zcode/contracts";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestModelFactory } from "./test-runtime-model.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import {
  InMemoryRuntimeTaskRegistry,
  type RuntimeTaskMessageSink,
  type RuntimeTaskSnapshot,
} from "../src/runtime-task/registry.js";
import {
  ActiveToolCallRegistry,
  type ActiveToolCallSnapshot,
  type PreciseToolCallCancellationResult,
} from "../src/tool/executor/active-tool-calls.js";
import { createExploreSubagentPort } from "../src/subagent/runner.js";
import { createSubagentMessageSink } from "../src/subagent/message-steering.js";
import { formatIncomingMessage } from "../src/system-reminder/incoming-message.js";
import { buildGeneralPurposeSystemPrompt } from "../src/subagent/general-purpose.js";
import { buildWorkerSystemPrompt } from "../src/subagent/worker.js";
import type { RuntimeMessageEntry } from "../src/agent/message-history.js";

const USAGE = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

function runtimeMessageEntries(runtime: unknown): readonly RuntimeMessageEntry[] {
  return (
    runtime as { messageHistory: { toRuntimeEntries(): readonly RuntimeMessageEntry[] } }
  ).messageHistory.toRuntimeEntries();
}

function pendingDirectWorkerSteerNotes(runtime: unknown): readonly string[] {
  return (
    (runtime as { pendingDirectWorkerSteerNotes?: readonly string[] })
      .pendingDirectWorkerSteerNotes ?? []
  );
}

function traceContext(sessionId: ReturnType<typeof createSessionId>): TraceContext {
  return {
    traceId: "trace-parent" as TraceContext["traceId"],
    spanId: "span-parent",
    sessionId,
  };
}

function runningWorker(
  sessionId: ReturnType<typeof createSessionId>,
  overrides: Partial<RuntimeTaskSnapshot> = {},
): RuntimeTaskSnapshot {
  return {
    taskId: "agent_1",
    agentId: "agent_1",
    executionId: "exec-1",
    agentType: "general-purpose",
    description: "implement worker",
    isBackgrounded: true,
    status: "running",
    type: "local_agent",
    taskType: "local_agent",
    startedAt: new Date(0),
    parentSessionId: sessionId,
    ...overrides,
  };
}

function createPort(
  sessionId: ReturnType<typeof createSessionId>,
  registry: InMemoryRuntimeTaskRegistry,
  emitParentEvent = vi.fn(async () => {}),
) {
  return createExploreSubagentPort({
    runExploreAgent: async () => ({ response: "", traceId: "trace-1" as never, events: [] }),
    emitParentEvent,
    runtimeTaskRegistry: registry,
  });
}

describe("steerWorker 投递通道", () => {
  it("accepted：运行中 Worker 经同一 messageSink 收到 user_direct_steer", async () => {
    const sessionId = createSessionId("steer-worker-accepted");
    const trace = traceContext(sessionId);
    const childSteerTurn = vi.fn(async () => ({
      kind: "queued" as const,
      pendingInputId: "pending-1",
      queueLength: 1,
      turnId: "turn-1" as never,
    }));
    const registry = new InMemoryRuntimeTaskRegistry();
    const sink = createSubagentMessageSink({ steerTurn: childSteerTurn }, { traceContext: trace });
    registry.register(runningWorker(sessionId, { messageSink: sink }));
    const port = createPort(sessionId, registry);

    const result = await port.steerWorker!({
      sessionId,
      agentId: "agent_1",
      executionId: "exec-1",
      toolCallId: "tool-call-7",
      message: "change the port to 9543",
      commandId: "cmd-steer-1",
      trace,
    });

    expect(result).toMatchObject({
      status: "accepted",
      agentId: "agent_1",
      executionId: "exec-1",
      messageId: "steer_cmd-steer-1",
      delivery: "steered",
    });
    expect(childSteerTurn).toHaveBeenCalledTimes(1);
    expect(childSteerTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        delivery: "guide",
        inputPresentation: "user_direct_steer",
        input: "change the port to 9543",
        inputId: "steer_cmd-steer-1",
      }),
    );
    expect(formatIncomingMessage("change the port to 9543", "user_direct_steer")).toContain(
      "The user sent a direct correction to you while you were working",
    );
    expect(formatIncomingMessage("change the port to 9543", "user_direct_steer")).toContain(
      "takes priority over any conflicting part of your original task description",
    );
  });

  it("执行 Worker 启动提示区分 coordinator 转述与用户 1 跳直达纠偏", () => {
    // Ticket 01 分离后，纠偏优先级纪律属于 Intent 专属 worker；general-purpose 恢复原通用提示。
    const prompt = buildWorkerSystemPrompt();
    expect(prompt).toContain("coordinator_steer");
    expect(prompt).toContain("user_direct_steer");
    expect(prompt).toContain("1-hop direct corrections from the user");
    expect(prompt).toContain(
      "take priority over any conflicting part of your original task description",
    );
    expect(buildGeneralPurposeSystemPrompt()).not.toContain("coordinator_steer");
    // 注入纠偏只作为新增消息，系统提示文本由启动参数固定，不随消息改变。
    expect(buildWorkerSystemPrompt()).toBe(prompt);
  });

  it("SendMessage 既有投递仍使用 coordinator_steer", async () => {
    const sessionId = createSessionId("steer-worker-coordinator");
    const trace = traceContext(sessionId);
    const childSteerTurn = vi.fn(async () => ({
      kind: "queued" as const,
      pendingInputId: "pending-coordinator",
      queueLength: 1,
      turnId: "turn-1" as never,
    }));
    const sink = createSubagentMessageSink({ steerTurn: childSteerTurn }, { traceContext: trace });
    await sink.send({ id: "msg-1", message: "coordinator note" });
    expect(childSteerTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        inputPresentation: "coordinator_steer",
        input: "coordinator note",
      }),
    );
  });

  it("staleGeneration：代次不匹配绝不投给新运行", async () => {
    const sessionId = createSessionId("steer-worker-stale");
    const trace = traceContext(sessionId);
    const sinkSend = vi.fn<RuntimeTaskMessageSink["send"]>();
    const registry = new InMemoryRuntimeTaskRegistry();
    registry.register(
      runningWorker(sessionId, { executionId: "exec-new", messageSink: { send: sinkSend } }),
    );
    const port = createPort(sessionId, registry);

    const result = await port.steerWorker!({
      sessionId,
      agentId: "agent_1",
      executionId: "exec-old",
      message: "late correction",
      trace,
    });

    expect(result).toMatchObject({
      status: "staleGeneration",
      agentId: "agent_1",
      executionId: "exec-old",
    });
    expect(sinkSend).not.toHaveBeenCalled();
    expect(registry.get("agent_1")?.executionId).toBe("exec-new");
  });

  it("noReceiver：agent 不存在、无 sink 或 sink 当次无法接收时不投递、不排队", async () => {
    const sessionId = createSessionId("steer-worker-no-receiver");
    const trace = traceContext(sessionId);
    const registry = new InMemoryRuntimeTaskRegistry();
    const port = createPort(sessionId, registry);

    expect(
      await port.steerWorker!({
        sessionId,
        agentId: "missing",
        executionId: "exec-1",
        message: "hello",
        trace,
      }),
    ).toMatchObject({ status: "noReceiver", agentId: "missing", reason: "agent_not_found" });

    registry.register(runningWorker(sessionId, { agentId: "no_sink", taskId: "no_sink" }));
    expect(
      await port.steerWorker!({
        sessionId,
        agentId: "no_sink",
        executionId: "exec-1",
        message: "hello",
        trace,
      }),
    ).toMatchObject({ status: "noReceiver", agentId: "no_sink", reason: "no_message_sink" });

    const rejectedSend = vi.fn<RuntimeTaskMessageSink["send"]>(async () => {
      throw new Error("Subagent message rejected: turn_not_steerable");
    });
    registry.register(
      runningWorker(sessionId, {
        agentId: "rejecting",
        taskId: "rejecting",
        messageSink: { send: rejectedSend },
      }),
    );
    const rejected = await port.steerWorker!({
      sessionId,
      agentId: "rejecting",
      executionId: "exec-1",
      message: "hello",
      trace,
    });
    expect(rejected).toMatchObject({ status: "noReceiver", agentId: "rejecting" });
    expect(rejected.reason).toContain("turn_not_steerable");
    expect(rejectedSend).toHaveBeenCalledTimes(1);
  });

  it("completed：已收尾任务不投递、不冷恢复、不复活", async () => {
    const sessionId = createSessionId("steer-worker-completed");
    const trace = traceContext(sessionId);
    const emitParentEvent = vi.fn(async () => {});
    const sinkSend = vi.fn<RuntimeTaskMessageSink["send"]>();
    const registry = new InMemoryRuntimeTaskRegistry();
    registry.register(
      runningWorker(sessionId, {
        executionId: "exec-done",
        status: "completed",
        completedAt: new Date(1),
        messageSink: { send: sinkSend },
      }),
    );
    const port = createPort(sessionId, registry, emitParentEvent);

    const result = await port.steerWorker!({
      sessionId,
      agentId: "agent_1",
      executionId: "exec-done",
      message: "do not revive",
      trace,
    });

    expect(result).toMatchObject({
      status: "completed",
      agentId: "agent_1",
      executionId: "exec-done",
    });
    expect(sinkSend).not.toHaveBeenCalled();
    expect(emitParentEvent).not.toHaveBeenCalled();
    expect(registry.get("agent_1")).toMatchObject({
      status: "completed",
      executionId: "exec-done",
    });
    expect(Object.keys(registry.all())).toEqual(["agent_1"]);
  });
});

describe("父会话静默尾注", () => {
  it("accepted 只写入内存尾注；下一次用户 turn 落盘一次且历史前缀逐字节稳定", async () => {
    const sessionId = createSessionId("steer-worker-tail-note");
    const captured: Array<{ messages: Array<{ role?: string; content?: unknown }> }> = [];
    let modelCall = 0;
    const fakeSteerWorker = vi.fn(async (request: { agentId: string; executionId: string }) => ({
      status: "accepted" as const,
      agentId: request.agentId,
      executionId: request.executionId,
      messageId: "steer_cmd-tail-1",
      delivery: "steered" as const,
    }));
    const runtime = createTestAgentRuntime(
      sessionId,
      {
        mode: "yolo",
        workingDirectory: "/workspace/steer-worker-tail-note",
      },
      {
        eventStore: createTestSessionEventStore(),
        subagentPort: {
          steerWorker: fakeSteerWorker,
          launch: vi.fn(),
          run: vi.fn(),
        } as unknown as SubagentPort,
        modelFactory: createTestModelFactory({
          async generateText(request) {
            captured.push(structuredClone(request) as (typeof captured)[number]);
            modelCall += 1;
            if (modelCall === 2) {
              return {
                finishReason: "tool-calls",
                text: "",
                usage: USAGE,
                toolCalls: [{ id: "glob-1", name: "Glob", input: { pattern: "*.none" } }],
              };
            }
            return { finishReason: "stop", text: `reply-${modelCall}`, usage: USAGE };
          },
        }),
      },
    );

    try {
      await runtime.executeTurn("first question");
      expect(captured).toHaveLength(1);

      const result = await runtime.steerWorker({
        agentId: "agent_1",
        executionId: "exec-1",
        message: "use port 9543",
        commandId: "cmd-tail-1",
      });
      expect(result).toMatchObject({ status: "accepted", agentId: "agent_1" });
      expect(fakeSteerWorker).toHaveBeenCalledTimes(1);
      // 接纳后不唤醒主模型、不新开 turn。
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(captured).toHaveLength(1);
      expect(runtime.hasActiveOrQueuedTurnWork()).toBe(false);

      await runtime.executeTurn("second question");
      expect(captured).toHaveLength(3);

      const stripCacheControl = (value: string) =>
        value.replace(/,"cacheControl":\{"type":"ephemeral"\}/gu, "");
      const serialized = captured.map((request) =>
        request.messages.map((message) => JSON.stringify(message)),
      );
      // 第二次请求的开头完整保留第一次请求的全部消息（尾注只做尾部追加）。
      for (const [index, message] of serialized[0]!.entries()) {
        expect(stripCacheControl(serialized[1]![index]!)).toBe(stripCacheControl(message));
      }
      // 工具循环/后续请求逐字节重放加入尾注后的第二次请求。
      for (const [index, message] of serialized[1]!.entries()) {
        expect(stripCacheControl(serialized[2]![index]!)).toBe(stripCacheControl(message));
      }

      const secondTurnText = captured[1]!.messages
        .filter((message) => message.role !== "assistant" && message.role !== "system")
        .map((message) => modelMessageContentToText(message.content as never))
        .join("\n");
      const note = "User sent a direct correction to worker agent_1: use port 9543";
      expect(secondTurnText.split(note).length - 1).toBe(1);
      // 持久化的是原文，投影时才按 task_status 包装 system-reminder。
      const persistedAttachment = runtimeMessageEntries(runtime).find(
        (entry) =>
          entry.kind === "attachment" &&
          entry.metadata?.source === "task_status" &&
          entry.content.includes(note),
      );
      expect(persistedAttachment).toBeDefined();
      expect(persistedAttachment?.kind).toBe("attachment");
      if (persistedAttachment?.kind === "attachment") {
        expect(persistedAttachment.content).toBe(note);
        expect(persistedAttachment.content).not.toContain("<system-reminder>");
      }
      expect(JSON.stringify(captured[2]!.messages)).toContain("<system-reminder>");

      // 下一用户 turn 不重复同一尾注，且消费后内存缓冲清空。
      await runtime.executeTurn("third question");
      expect(captured).toHaveLength(4);
      const allText = JSON.stringify(captured[3]!.messages);
      expect(allText.split(note).length - 1).toBe(1);
      expect(pendingDirectWorkerSteerNotes(runtime)).toEqual([]);
    } finally {
      await runtime.close();
    }
  });

  it("非 accepted 结果不写尾注", async () => {
    const sessionId = createSessionId("steer-worker-tail-stale");
    const fakeSteerWorker = vi.fn(async (request: { agentId: string; executionId: string }) => ({
      status: "staleGeneration" as const,
      agentId: request.agentId,
      executionId: request.executionId,
    }));
    const runtime = createTestAgentRuntime(
      sessionId,
      { mode: "yolo", workingDirectory: "/workspace/steer-worker-tail-stale" },
      {
        eventStore: createTestSessionEventStore(),
        subagentPort: {
          steerWorker: fakeSteerWorker,
          launch: vi.fn(),
          run: vi.fn(),
        } as unknown as SubagentPort,
        modelFactory: createTestModelFactory({
          async generateText() {
            return { finishReason: "stop", text: "plain reply", usage: USAGE };
          },
        }),
      },
    );
    try {
      const result = await runtime.steerWorker({
        agentId: "agent_1",
        executionId: "exec-old",
        message: "should not be noted",
      });
      expect(result.status).toBe("staleGeneration");
      expect(pendingDirectWorkerSteerNotes(runtime)).toEqual([]);
      await runtime.executeTurn("next user turn");
    } finally {
      await runtime.close();
    }
  });
});

describe("Worker 侧精准取消接入（5A-3c）", () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  }

  function cancellationPort(options: {
    active?: ActiveToolCallSnapshot[];
    listActiveToolCalls?: () => ActiveToolCallSnapshot[];
    cancel?: (
      toolCallId: string,
      options?: { timeoutMs?: number },
    ) => Promise<PreciseToolCallCancellationResult>;
  }) {
    const started = deferred<void>();
    const cancel =
      options.cancel ??
      (async (toolCallId: string) => ({ status: "cancelled" as const, toolCallId }));
    const cancelToolCall = vi.fn(
      async (toolCallId: string, cancelOptions?: { timeoutMs?: number }) => {
        started.resolve();
        return await cancel(toolCallId, cancelOptions);
      },
    );
    const listActiveToolCalls = vi.fn(options.listActiveToolCalls ?? (() => options.active ?? []));
    return { cancelToolCall, listActiveToolCalls, started: started.promise };
  }

  function createLiveSteerRuntime(options: {
    sessionId: ReturnType<typeof createSessionId>;
    registry: InMemoryRuntimeTaskRegistry;
    port: SubagentPort;
    readWorkerToolCancellationEnabled: NonNullable<
      Parameters<typeof createTestAgentRuntime>[2]["readWorkerToolCancellationEnabled"]
    >;
  }) {
    return createTestAgentRuntime(
      options.sessionId,
      {
        mode: "yolo",
        workingDirectory: "/workspace/steer-worker-cancel-race",
      },
      {
        eventStore: createTestSessionEventStore(),
        runtimeTaskRegistry: options.registry,
        readWorkerToolCancellationEnabled: options.readWorkerToolCancellationEnabled,
        subagentPort: {
          // 测试隔离：只把真实 port 的 steerWorker 接到 runtime，仍共享同一 registry。
          steerWorker: options.port.steerWorker!.bind(options.port),
        } as unknown as SubagentPort,
      },
    );
  }

  function gatedPreferenceRead() {
    const entered = deferred<void>();
    const gate = deferred<boolean>();
    const readWorkerToolCancellationEnabled = vi.fn(async () => {
      entered.resolve();
      return await gate.promise;
    });
    return {
      readWorkerToolCancellationEnabled,
      entered: entered.promise,
      release: (enabled: boolean) => gate.resolve(enabled),
    };
  }

  it.each([
    {
      label: "A→A（唯一在途未变）仍精准取消 A",
      initial: [{ toolCallId: "call-a", toolName: "Bash", startedAt: 1, preciseStop: true }],
      next: [{ toolCallId: "call-a", toolName: "Bash", startedAt: 1, preciseStop: true }],
      cancelled: ["call-a"],
    },
    {
      label: "A→B 不得取消 B，沿安全边界投递",
      initial: [{ toolCallId: "call-a", toolName: "Bash", startedAt: 1, preciseStop: true }],
      next: [{ toolCallId: "call-b", toolName: "Bash", startedAt: 2, preciseStop: true }],
      cancelled: [],
    },
    {
      label: "无在途→B（idle→B）不得取消 B，沿安全边界投递",
      initial: [],
      next: [{ toolCallId: "call-b", toolName: "Bash", startedAt: 2, preciseStop: true }],
      cancelled: [],
    },
    {
      label: "多在途→B 不得取消 B，沿安全边界投递",
      initial: [
        { toolCallId: "call-a1", toolName: "Bash", startedAt: 1, preciseStop: true },
        { toolCallId: "call-a2", toolName: "Read", startedAt: 1, preciseStop: false },
      ],
      next: [{ toolCallId: "call-b", toolName: "Bash", startedAt: 2, preciseStop: true }],
      cancelled: [],
    },
    {
      label: "同 ID 新调用（startedAt 变化）不得取消新调用",
      initial: [{ toolCallId: "call-a", toolName: "Bash", startedAt: 1, preciseStop: true }],
      next: [{ toolCallId: "call-a", toolName: "Bash", startedAt: 2, preciseStop: true }],
      cancelled: [],
    },
  ])(
    "偏好读取等待期间目标变化：$label",
    async ({ initial, next, cancelled: expectedCancelled }) => {
      const sessionId = createSessionId(
        `steer-worker-cancel-race-${expectedCancelled.length}-${initial.length}-${next.length}-${next[0]?.toolCallId ?? "none"}-${next[0]?.startedAt ?? 0}`,
      );
      const registry = new InMemoryRuntimeTaskRegistry();
      let active: ActiveToolCallSnapshot[] = [...initial];
      const cancelled: string[] = [];
      const sinkSend = vi.fn<RuntimeTaskMessageSink["send"]>(async () => "steered");
      const fake = cancellationPort({
        listActiveToolCalls: () => active,
        cancel: async (toolCallId) => {
          cancelled.push(toolCallId);
          return { status: "cancelled", toolCallId, toolName: "Bash" };
        },
      });
      registry.register(
        runningWorker(sessionId, {
          messageSink: { send: sinkSend },
          toolCancellation: {
            cancelToolCall: fake.cancelToolCall,
            listActiveToolCalls: fake.listActiveToolCalls,
          },
        }),
      );
      const port = createPort(sessionId, registry);
      const pref = gatedPreferenceRead();
      const runtime = createLiveSteerRuntime({
        sessionId,
        registry,
        port,
        readWorkerToolCancellationEnabled: pref.readWorkerToolCancellationEnabled,
      });
      const commandId = `cmd-race-${expectedCancelled.length}`;
      let steering: Promise<SubagentSteerWorkerResult> | undefined;
      try {
        steering = runtime.steerWorker({
          agentId: "agent_1",
          executionId: "exec-1",
          message: "change the port to 9543",
          commandId,
        });
        await pref.entered;
        // 绑定必须已经在等待偏好读取前完成，当前快照仍是读取前的在途调用。
        const listCallsBeforeRelease = fake.listActiveToolCalls.mock.calls.length;
        active = [...next];
        pref.release(true);

        const result = await steering;
        expect(cancelled).toEqual(expectedCancelled);
        expect(sinkSend).toHaveBeenCalledTimes(1);
        expect(active).toEqual(next);
        expect(registry.get("agent_1")?.status).toBe("running");
        if (expectedCancelled.length > 0) {
          expect(fake.cancelToolCall).toHaveBeenCalledTimes(1);
          expect(fake.cancelToolCall).toHaveBeenCalledWith("call-a", undefined);
          expect(result).toMatchObject({
            status: "accepted",
            agentId: "agent_1",
            executionId: "exec-1",
            messageId: `steer_${commandId}`,
            delivery: "steered",
            cancellation: { toolCallId: "call-a", status: "cancelled", toolName: "Bash" },
          });
        } else {
          expect(fake.cancelToolCall).not.toHaveBeenCalled();
          expect(result).toMatchObject({
            status: "accepted",
            agentId: "agent_1",
            executionId: "exec-1",
            messageId: `steer_${commandId}`,
            delivery: "steered",
          });
          expect(result).not.toHaveProperty("cancellation");
        }
        expect(listCallsBeforeRelease).toBe(1);
        expect(pendingDirectWorkerSteerNotes(runtime)).toHaveLength(1);
      } finally {
        pref.release(false);
        await steering?.catch(() => {});
        await runtime.close();
      }
    },
  );

  it("偏好读取前显式 toolCallId 绑定确切快照：多在途只取消指定调用", async () => {
    const sessionId = createSessionId("steer-worker-cancel-race-explicit-hit");
    const registry = new InMemoryRuntimeTaskRegistry();
    const active: ActiveToolCallSnapshot[] = [
      { toolCallId: "call-a", toolName: "Bash", startedAt: 1, preciseStop: true },
      { toolCallId: "call-b", toolName: "Bash", startedAt: 2, preciseStop: true },
    ];
    const cancelled: string[] = [];
    const sinkSend = vi.fn<RuntimeTaskMessageSink["send"]>(async () => "steered");
    const fake = cancellationPort({
      listActiveToolCalls: () => active,
      cancel: async (toolCallId) => {
        cancelled.push(toolCallId);
        return { status: "cancelled", toolCallId, toolName: "Bash" };
      },
    });
    registry.register(
      runningWorker(sessionId, {
        messageSink: { send: sinkSend },
        toolCancellation: {
          cancelToolCall: fake.cancelToolCall,
          listActiveToolCalls: fake.listActiveToolCalls,
        },
      }),
    );
    const port = createPort(sessionId, registry);
    const pref = gatedPreferenceRead();
    const runtime = createLiveSteerRuntime({
      sessionId,
      registry,
      port,
      readWorkerToolCancellationEnabled: pref.readWorkerToolCancellationEnabled,
    });
    let steering: Promise<SubagentSteerWorkerResult> | undefined;
    try {
      steering = runtime.steerWorker({
        agentId: "agent_1",
        executionId: "exec-1",
        toolCallId: "call-b",
        message: "stop b only",
        commandId: "cmd-explicit-hit",
      });
      await pref.entered;
      pref.release(true);

      const result = await steering;
      expect(cancelled).toEqual(["call-b"]);
      expect(fake.cancelToolCall).toHaveBeenCalledWith("call-b", undefined);
      expect(result).toMatchObject({
        status: "accepted",
        cancellation: { toolCallId: "call-b", status: "cancelled", toolName: "Bash" },
      });
      expect(sinkSend).toHaveBeenCalledTimes(1);
      expect(pendingDirectWorkerSteerNotes(runtime)).toHaveLength(1);
    } finally {
      pref.release(false);
      await steering?.catch(() => {});
      await runtime.close();
    }
  });

  it("显式 toolCallId 未命中或在等待期间变为同 ID 新调用：不取消、安全投递", async () => {
    for (const scenario of ["missing", "same-id-new-call"] as const) {
      const sessionId = createSessionId(`steer-worker-cancel-race-explicit-${scenario}`);
      const registry = new InMemoryRuntimeTaskRegistry();
      let active: ActiveToolCallSnapshot[] = [
        { toolCallId: "call-a", toolName: "Bash", startedAt: 1, preciseStop: true },
      ];
      const sinkSend = vi.fn<RuntimeTaskMessageSink["send"]>(async () => "steered");
      const fake = cancellationPort({ listActiveToolCalls: () => active });
      registry.register(
        runningWorker(sessionId, {
          messageSink: { send: sinkSend },
          toolCancellation: {
            cancelToolCall: fake.cancelToolCall,
            listActiveToolCalls: fake.listActiveToolCalls,
          },
        }),
      );
      const port = createPort(sessionId, registry);
      const pref = gatedPreferenceRead();
      const runtime = createLiveSteerRuntime({
        sessionId,
        registry,
        port,
        readWorkerToolCancellationEnabled: pref.readWorkerToolCancellationEnabled,
      });
      const toolCallId = scenario === "missing" ? "call-missing" : "call-a";
      let steering: Promise<SubagentSteerWorkerResult> | undefined;
      try {
        steering = runtime.steerWorker({
          agentId: "agent_1",
          executionId: "exec-1",
          toolCallId,
          message: "use another approach",
          commandId: `cmd-explicit-${scenario}`,
        });
        await pref.entered;
        if (scenario === "same-id-new-call") {
          active = [{ toolCallId: "call-a", toolName: "Bash", startedAt: 2, preciseStop: true }];
        }
        pref.release(true);

        const result = await steering;
        expect(fake.cancelToolCall).not.toHaveBeenCalled();
        expect(sinkSend).toHaveBeenCalledTimes(1);
        expect(result).toMatchObject({
          status: "accepted",
          agentId: "agent_1",
          executionId: "exec-1",
          delivery: "steered",
        });
        expect(result).not.toHaveProperty("cancellation");
        expect(pendingDirectWorkerSteerNotes(runtime)).toHaveLength(1);
      } finally {
        pref.release(false);
        await steering?.catch(() => {});
        await runtime.close();
      }
    }
  });

  it("偏好读取等待期间代次变化或任务收尾：不取消、不投递、不写尾注", async () => {
    for (const outcome of ["stale", "completed"] as const) {
      const sessionId = createSessionId(`steer-worker-cancel-race-${outcome}`);
      const registry = new InMemoryRuntimeTaskRegistry();
      const sinkSend = vi.fn<RuntimeTaskMessageSink["send"]>(async () => "steered");
      const fake = cancellationPort({
        active: [{ toolCallId: "call-a", toolName: "Bash", startedAt: 1, preciseStop: true }],
      });
      registry.register(
        runningWorker(sessionId, {
          messageSink: { send: sinkSend },
          toolCancellation: {
            cancelToolCall: fake.cancelToolCall,
            listActiveToolCalls: fake.listActiveToolCalls,
          },
        }),
      );
      const port = createPort(sessionId, registry);
      const pref = gatedPreferenceRead();
      const runtime = createLiveSteerRuntime({
        sessionId,
        registry,
        port,
        readWorkerToolCancellationEnabled: pref.readWorkerToolCancellationEnabled,
      });
      try {
        const steering = runtime.steerWorker({
          agentId: "agent_1",
          executionId: "exec-1",
          message: "late correction",
          commandId: `cmd-race-${outcome}`,
        });
        await pref.entered;
        if (outcome === "stale") {
          registry.update("agent_1", (task) => ({ ...task, executionId: "exec-2" }));
        } else {
          registry.update("agent_1", (task) => ({
            ...task,
            status: "completed",
            completedAt: new Date(1),
          }));
        }
        pref.release(true);

        await expect(steering).resolves.toMatchObject({
          status: outcome === "stale" ? "staleGeneration" : "completed",
          agentId: "agent_1",
          executionId: "exec-1",
        });
        expect(fake.cancelToolCall).not.toHaveBeenCalled();
        expect(sinkSend).not.toHaveBeenCalled();
        expect(pendingDirectWorkerSteerNotes(runtime)).toEqual([]);
      } finally {
        await runtime.close();
      }
    }
  });

  it("偏好读取等待期间 runtime 关闭：不调用 port、不取消、不投递", async () => {
    const sessionId = createSessionId("steer-worker-cancel-race-close");
    const registry = new InMemoryRuntimeTaskRegistry();
    const sinkSend = vi.fn<RuntimeTaskMessageSink["send"]>(async () => "steered");
    const fake = cancellationPort({
      active: [{ toolCallId: "call-a", toolName: "Bash", startedAt: 1, preciseStop: true }],
    });
    registry.register(
      runningWorker(sessionId, {
        messageSink: { send: sinkSend },
        toolCancellation: {
          cancelToolCall: fake.cancelToolCall,
          listActiveToolCalls: fake.listActiveToolCalls,
        },
      }),
    );
    const port = createPort(sessionId, registry);
    const steerWorkerSpy = vi.spyOn(port, "steerWorker");
    const pref = gatedPreferenceRead();
    const runtime = createLiveSteerRuntime({
      sessionId,
      registry,
      port,
      readWorkerToolCancellationEnabled: pref.readWorkerToolCancellationEnabled,
    });
    try {
      const steering = runtime.steerWorker({
        agentId: "agent_1",
        executionId: "exec-1",
        message: "late correction",
        commandId: "cmd-race-close",
      });
      await pref.entered;
      runtime.beginShutdown();
      pref.release(true);

      await expect(steering).resolves.toMatchObject({
        status: "noReceiver",
        agentId: "agent_1",
        executionId: "exec-1",
        reason: "session_closed",
      });
      expect(steerWorkerSpy).not.toHaveBeenCalled();
      expect(fake.cancelToolCall).not.toHaveBeenCalled();
      expect(sinkSend).not.toHaveBeenCalled();
      expect(pendingDirectWorkerSteerNotes(runtime)).toEqual([]);
    } finally {
      await runtime.close();
    }
  });

  it("偏好读取前目标绑定失败：启用取消时返回结构化 cancellationUnconfirmed，不投递、不自动停止", async () => {
    const sessionId = createSessionId("steer-worker-cancel-bind-failed");
    const registry = new InMemoryRuntimeTaskRegistry();
    const sinkSend = vi.fn<RuntimeTaskMessageSink["send"]>(async () => "steered");
    const cancelToolCall = vi.fn(async (toolCallId: string) => ({
      status: "cancelled" as const,
      toolCallId,
      toolName: "Bash",
    }));
    const listActiveToolCalls = vi.fn((): ActiveToolCallSnapshot[] => {
      throw new Error("binding list failed");
    });
    registry.register(
      runningWorker(sessionId, {
        messageSink: { send: sinkSend },
        toolCancellation: { cancelToolCall, listActiveToolCalls },
      }),
    );
    const port = createPort(sessionId, registry);
    const runtime = createLiveSteerRuntime({
      sessionId,
      registry,
      port,
      readWorkerToolCancellationEnabled: vi.fn(async () => true),
    });
    try {
      const result = await runtime.steerWorker({
        agentId: "agent_1",
        executionId: "exec-1",
        message: "use another approach",
        commandId: "cmd-bind-failed",
      });
      expect(result).toMatchObject({
        status: "cancellationUnconfirmed",
        agentId: "agent_1",
        executionId: "exec-1",
      });
      expect(result).not.toHaveProperty("messageId");
      expect(result).not.toHaveProperty("delivery");
      expect(listActiveToolCalls).toHaveBeenCalledTimes(1);
      expect(cancelToolCall).not.toHaveBeenCalled();
      expect(sinkSend).not.toHaveBeenCalled();
      expect(registry.get("agent_1")?.status).toBe("running");
      expect(pendingDirectWorkerSteerNotes(runtime)).toEqual([]);
    } finally {
      await runtime.close();
    }
  });

  it("取消前等待 listActiveToolCalls 时代次变化：不取消、不投递给新代次", async () => {
    const sessionId = createSessionId("steer-worker-cancel-list-stale");
    const registry = new InMemoryRuntimeTaskRegistry();
    const sinkSend = vi.fn<RuntimeTaskMessageSink["send"]>(async () => "steered");
    const listGate = deferred<ActiveToolCallSnapshot[]>();
    let listCalls = 0;
    const active: ActiveToolCallSnapshot[] = [
      { toolCallId: "call-a", toolName: "Bash", startedAt: 1, preciseStop: true },
    ];
    const fake = cancellationPort({
      listActiveToolCalls: () => {
        listCalls += 1;
        if (listCalls === 1) return active;
        return listGate.promise as unknown as ActiveToolCallSnapshot[];
      },
    });
    registry.register(
      runningWorker(sessionId, {
        messageSink: { send: sinkSend },
        toolCancellation: {
          cancelToolCall: fake.cancelToolCall,
          listActiveToolCalls: fake.listActiveToolCalls,
        },
      }),
    );
    const port = createPort(sessionId, registry);
    const runtime = createLiveSteerRuntime({
      sessionId,
      registry,
      port,
      readWorkerToolCancellationEnabled: vi.fn(async () => true),
    });
    try {
      const steering = runtime.steerWorker({
        agentId: "agent_1",
        executionId: "exec-1",
        message: "late correction",
        commandId: "cmd-list-stale",
      });
      await vi.waitFor(() => expect(listCalls).toBe(2));
      registry.update("agent_1", (task) => ({ ...task, executionId: "exec-2" }));
      listGate.resolve(active);

      await expect(steering).resolves.toMatchObject({
        status: "staleGeneration",
        agentId: "agent_1",
        executionId: "exec-1",
      });
      expect(fake.cancelToolCall).not.toHaveBeenCalled();
      expect(sinkSend).not.toHaveBeenCalled();
      expect(pendingDirectWorkerSteerNotes(runtime)).toEqual([]);
    } finally {
      await runtime.close();
    }
  });

  it("无 Host 读取回调时回退启动期配置：默认关闭，显式 true 才向 port 请求取消", async () => {
    const sessionId = createSessionId("steer-worker-cancel-pref");
    const makeRuntime = (enabled: boolean | undefined) => {
      const steerWorker = vi.fn(async () => ({
        status: "noReceiver" as const,
        agentId: "agent_1",
        executionId: "exec-1",
      }));
      const runtime = createTestAgentRuntime(
        sessionId,
        {
          mode: "yolo",
          workingDirectory: "/workspace/steer-worker-cancel-pref",
          ...(enabled === undefined ? {} : { workerToolCancellationEnabled: enabled }),
        },
        {
          eventStore: createTestSessionEventStore(),
          subagentPort: {
            steerWorker,
            launch: vi.fn(),
            run: vi.fn(),
          } as unknown as SubagentPort,
        },
      );
      return { runtime, steerWorker };
    };

    const defaultRuntime = makeRuntime(undefined);
    const offRuntime = makeRuntime(false);
    const onRuntime = makeRuntime(true);
    try {
      await defaultRuntime.runtime.steerWorker({
        agentId: "agent_1",
        executionId: "exec-1",
        message: "ordinary steer",
        commandId: "cmd-default",
      });
      await offRuntime.runtime.steerWorker({
        agentId: "agent_1",
        executionId: "exec-1",
        message: "ordinary steer",
        commandId: "cmd-off",
      });
      await onRuntime.runtime.steerWorker({
        agentId: "agent_1",
        executionId: "exec-1",
        message: "ordinary steer",
        commandId: "cmd-on",
      });

      expect(defaultRuntime.steerWorker).toHaveBeenCalledTimes(1);
      expect(defaultRuntime.steerWorker.mock.calls[0]?.[0]).not.toHaveProperty("cancelRunningTool");
      expect(offRuntime.steerWorker.mock.calls[0]?.[0]).not.toHaveProperty("cancelRunningTool");
      expect(onRuntime.steerWorker).toHaveBeenCalledWith(
        expect.objectContaining({ cancelRunningTool: true }),
      );
    } finally {
      await Promise.all([
        defaultRuntime.runtime.close(),
        offRuntime.runtime.close(),
        onRuntime.runtime.close(),
      ]);
    }
  });

  it("同一活跃 runtime 每次纠偏实时读取 Host 偏好，true→false 后的新请求不再请求取消", async () => {
    const sessionId = createSessionId("steer-worker-cancel-live");
    const trace = traceContext(sessionId);
    let hostEnabled: boolean | undefined = true;
    const readWorkerToolCancellationEnabled = vi.fn(async () => hostEnabled);
    const steerWorker = vi.fn(
      async (input: { agentId: string; executionId: string; commandId?: string }) => ({
        status: "accepted" as const,
        agentId: input.agentId,
        executionId: input.executionId,
        messageId: `steer_${input.commandId}`,
        delivery: "steered" as const,
      }),
    );
    const runtime = createTestAgentRuntime(
      sessionId,
      {
        mode: "yolo",
        workingDirectory: "/workspace/steer-worker-cancel-live",
        // 启动期配置保持 true：若每次读取仍走启动快照，下面关闭 Host 后不会生效。
        workerToolCancellationEnabled: true,
      },
      {
        eventStore: createTestSessionEventStore(),
        readWorkerToolCancellationEnabled,
        subagentPort: {
          steerWorker,
          launch: vi.fn(),
          run: vi.fn(),
        } as unknown as SubagentPort,
      },
    );
    try {
      await runtime.steerWorker({
        agentId: "agent_1",
        executionId: "exec-1",
        message: "first steer",
        commandId: "cmd-live-on",
        traceContext: trace,
      });
      expect(readWorkerToolCancellationEnabled).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId, traceContext: trace }),
      );
      expect(steerWorker.mock.calls[0]?.[0]).toMatchObject({ cancelRunningTool: true });

      hostEnabled = false;
      await runtime.steerWorker({
        agentId: "agent_1",
        executionId: "exec-1",
        message: "second steer",
        commandId: "cmd-live-off",
        traceContext: trace,
      });

      expect(readWorkerToolCancellationEnabled).toHaveBeenCalledTimes(2);
      expect(steerWorker).toHaveBeenCalledTimes(2);
      expect(steerWorker.mock.calls[1]?.[0]).not.toHaveProperty("cancelRunningTool");
      expect(
        (runtime as unknown as { config: { workerToolCancellationEnabled?: boolean } }).config
          .workerToolCancellationEnabled,
      ).toBe(true);
      expect(pendingDirectWorkerSteerNotes(runtime)).toHaveLength(2);
    } finally {
      await runtime.close();
    }
  });

  it("Host 偏好读取抛错、reject 或返回缺失值时按 false 降级，不阻断纠偏", async () => {
    const sessionId = createSessionId("steer-worker-cancel-read-fail");
    const debug = vi.fn();
    const logger = {
      child: () => logger,
      debug,
      error: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
    } as unknown as Logger;
    const readWorkerToolCancellationEnabled =
      vi.fn<
        NonNullable<
          Parameters<typeof createTestAgentRuntime>[2]["readWorkerToolCancellationEnabled"]
        >
      >();
    readWorkerToolCancellationEnabled
      .mockImplementationOnce(() => {
        throw new Error("sync preference read failure");
      })
      .mockRejectedValueOnce(new Error("preference read timeout"))
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(true);
    const steerWorker = vi.fn(
      async (input: { agentId: string; executionId: string; commandId?: string }) => ({
        status: "accepted" as const,
        agentId: input.agentId,
        executionId: input.executionId,
        messageId: `steer_${input.commandId}`,
        delivery: "steered" as const,
      }),
    );
    const runtime = createTestAgentRuntime(
      sessionId,
      { mode: "yolo", workingDirectory: "/workspace/steer-worker-cancel-read-fail" },
      {
        eventStore: createTestSessionEventStore(),
        logger,
        readWorkerToolCancellationEnabled,
        subagentPort: {
          steerWorker,
          launch: vi.fn(),
          run: vi.fn(),
        } as unknown as SubagentPort,
      },
    );
    try {
      for (let index = 0; index < 5; index++) {
        await expect(
          runtime.steerWorker({
            agentId: "agent_1",
            executionId: "exec-1",
            message: `steer ${index}`,
            commandId: `cmd-read-${index}`,
          }),
        ).resolves.toMatchObject({ status: "accepted" });
      }
      expect(steerWorker).toHaveBeenCalledTimes(5);
      for (let index = 0; index < 4; index++) {
        expect(steerWorker.mock.calls[index]?.[0]).not.toHaveProperty("cancelRunningTool");
      }
      expect(steerWorker.mock.calls[4]?.[0]).toMatchObject({ cancelRunningTool: true });
      expect(debug).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ event: "subagent.steer_worker.preference_read_failed" }),
      );
      expect(pendingDirectWorkerSteerNotes(runtime)).toHaveLength(5);
    } finally {
      await runtime.close();
    }
  });

  it("旧请求的异步偏好读取只绑定本次调用，不取消或混淆更晚发起的纠偏", async () => {
    const sessionId = createSessionId("steer-worker-cancel-stale-read");
    const firstRead = deferred<boolean | null>();
    let readCount = 0;
    const readWorkerToolCancellationEnabled = vi.fn(async () => {
      readCount++;
      return readCount === 1 ? await firstRead.promise : false;
    });
    const steerWorker = vi.fn(
      async (input: {
        agentId: string;
        executionId: string;
        commandId?: string;
        message: string;
      }) => ({
        status: "accepted" as const,
        agentId: input.agentId,
        executionId: input.executionId,
        messageId: `steer_${input.commandId}`,
        delivery: "steered" as const,
      }),
    );
    const runtime = createTestAgentRuntime(
      sessionId,
      { mode: "yolo", workingDirectory: "/workspace/steer-worker-cancel-stale-read" },
      {
        eventStore: createTestSessionEventStore(),
        readWorkerToolCancellationEnabled,
        subagentPort: {
          steerWorker,
          launch: vi.fn(),
          run: vi.fn(),
        } as unknown as SubagentPort,
      },
    );
    try {
      const first = runtime.steerWorker({
        agentId: "agent_1",
        executionId: "exec-1",
        message: "first steer",
        commandId: "cmd-stale-first",
      });
      await vi.waitFor(() => expect(readWorkerToolCancellationEnabled).toHaveBeenCalledTimes(1));
      expect(steerWorker).not.toHaveBeenCalled();

      const second = await runtime.steerWorker({
        agentId: "agent_2",
        executionId: "exec-2",
        message: "second steer",
        commandId: "cmd-stale-second",
      });
      expect(second).toMatchObject({ status: "accepted", messageId: "steer_cmd-stale-second" });
      expect(steerWorker).toHaveBeenCalledTimes(1);
      expect(steerWorker.mock.calls[0]?.[0]).toMatchObject({
        agentId: "agent_2",
        executionId: "exec-2",
        message: "second steer",
      });
      expect(steerWorker.mock.calls[0]?.[0]).not.toHaveProperty("cancelRunningTool");

      firstRead.resolve(true);
      await expect(first).resolves.toMatchObject({
        status: "accepted",
        messageId: "steer_cmd-stale-first",
      });
      expect(steerWorker).toHaveBeenCalledTimes(2);
      expect(steerWorker.mock.calls[1]?.[0]).toMatchObject({
        agentId: "agent_1",
        executionId: "exec-1",
        message: "first steer",
        cancelRunningTool: true,
      });
      expect(pendingDirectWorkerSteerNotes(runtime)).toHaveLength(2);
    } finally {
      await runtime.close();
    }
  });

  it("偏好读取绑定各自 runtime 的 sessionId 与输入 trace", async () => {
    const sessionA = createSessionId("steer-worker-cancel-session-a");
    const sessionB = createSessionId("steer-worker-cancel-session-b");
    const readA = vi.fn(async () => false);
    const readB = vi.fn(async () => false);
    const makeRuntime = (sessionId: typeof sessionA, read: typeof readA) =>
      createTestAgentRuntime(
        sessionId,
        { mode: "yolo", workingDirectory: "/workspace/steer-worker-cancel-session" },
        {
          eventStore: createTestSessionEventStore(),
          readWorkerToolCancellationEnabled: read,
          subagentPort: {
            steerWorker: vi.fn(async () => ({
              status: "noReceiver" as const,
              agentId: "agent_1",
              executionId: "exec-1",
            })),
            launch: vi.fn(),
            run: vi.fn(),
          } as unknown as SubagentPort,
        },
      );
    const runtimeA = makeRuntime(sessionA, readA);
    const runtimeB = makeRuntime(sessionB, readB);
    try {
      const traceA = traceContext(sessionA);
      await runtimeA.steerWorker({
        agentId: "agent_1",
        executionId: "exec-1",
        message: "steer a",
        traceContext: traceA,
      });
      await runtimeB.steerWorker({
        agentId: "agent_1",
        executionId: "exec-1",
        message: "steer b",
      });
      expect(readA).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: sessionA, traceContext: traceA }),
      );
      expect(readB).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: sessionB,
          traceContext: expect.objectContaining({ sessionId: sessionB }),
        }),
      );
    } finally {
      await Promise.all([runtimeA.close(), runtimeB.close()]);
    }
  });

  it("等待中关闭开关仍按原请求等确认收尾，之后的新纠偏不再请求取消", async () => {
    const sessionId = createSessionId("steer-worker-cancel-toggle");
    const pending = deferred<SubagentSteerWorkerResult>();
    let hostEnabled = true;
    const readWorkerToolCancellationEnabled = vi.fn(async () => hostEnabled);
    const steerWorker = vi.fn<SubagentPort["steerWorker"]>(() => pending.promise);
    const runtime = createTestAgentRuntime(
      sessionId,
      {
        mode: "yolo",
        workingDirectory: "/workspace/steer-worker-cancel-toggle",
      },
      {
        eventStore: createTestSessionEventStore(),
        readWorkerToolCancellationEnabled,
        subagentPort: {
          steerWorker,
          launch: vi.fn(),
          run: vi.fn(),
        } as unknown as SubagentPort,
      },
    );
    try {
      const steering = runtime.steerWorker({
        agentId: "agent_1",
        executionId: "exec-1",
        message: "use port 9543",
        commandId: "cmd-toggle",
      });
      await vi.waitFor(() => expect(steerWorker).toHaveBeenCalledTimes(1));
      expect(steerWorker).toHaveBeenCalledWith(
        expect.objectContaining({ cancelRunningTool: true }),
      );
      // 等待确认期间 Host 关闭开关：已发起的取消不得被中途放弃或提前放行。
      hostEnabled = false;
      expect(pendingDirectWorkerSteerNotes(runtime)).toEqual([]);

      pending.resolve({
        status: "accepted",
        agentId: "agent_1",
        executionId: "exec-1",
        messageId: "steer_cmd-toggle",
        delivery: "steered",
      });
      await expect(steering).resolves.toMatchObject({
        status: "accepted",
        messageId: "steer_cmd-toggle",
        delivery: "steered",
      });
      expect(pendingDirectWorkerSteerNotes(runtime)).toHaveLength(1);

      steerWorker.mockClear();
      steerWorker.mockImplementationOnce(async () => ({
        status: "noReceiver" as const,
        agentId: "agent_1",
        executionId: "exec-1",
      }));
      await runtime.steerWorker({
        agentId: "agent_1",
        executionId: "exec-1",
        message: "later steer",
        commandId: "cmd-after-off",
      });
      expect(steerWorker.mock.calls[0]?.[0]).not.toHaveProperty("cancelRunningTool");
      expect(readWorkerToolCancellationEnabled).toHaveBeenCalledTimes(2);
    } finally {
      await runtime.close();
    }
  });

  it("显式 toolCallId 只取消目标调用，确认后才投递且不误停并行调用", async () => {
    const sessionId = createSessionId("steer-worker-cancel-explicit");
    const trace = traceContext(sessionId);
    const childSteerTurn = vi.fn(async () => ({
      kind: "queued" as const,
      pendingInputId: "pending-cancel-1",
      queueLength: 1,
      turnId: "turn-1" as never,
    }));
    const sink = createSubagentMessageSink({ steerTurn: childSteerTurn }, { traceContext: trace });
    const registry = new InMemoryRuntimeTaskRegistry();
    const pendingCancel = deferred<PreciseToolCallCancellationResult>();
    const fake = cancellationPort({
      active: [
        { toolCallId: "call-other", toolName: "Grep", startedAt: 1, preciseStop: false },
        { toolCallId: "call-target", toolName: "Bash", startedAt: 1, preciseStop: true },
      ],
      cancel: () => pendingCancel.promise,
    });
    registry.register(
      runningWorker(sessionId, {
        messageSink: sink,
        toolCancellation: {
          cancelToolCall: fake.cancelToolCall,
          listActiveToolCalls: fake.listActiveToolCalls,
        },
      }),
    );
    const port = createPort(sessionId, registry);

    const steering = port.steerWorker!({
      sessionId,
      agentId: "agent_1",
      executionId: "exec-1",
      toolCallId: "call-target",
      cancelRunningTool: true,
      cancelTimeoutMs: 1_234,
      message: "change the port to 9543",
      commandId: "cmd-cancel-1",
      trace,
    });
    await fake.started;
    expect(fake.cancelToolCall).toHaveBeenCalledTimes(1);
    expect(fake.cancelToolCall).toHaveBeenCalledWith("call-target", { timeoutMs: 1_234 });
    expect(fake.listActiveToolCalls).toHaveBeenCalledTimes(1);
    expect(childSteerTurn).not.toHaveBeenCalled();

    pendingCancel.resolve({ status: "cancelled", toolCallId: "call-target", toolName: "Bash" });
    const result = await steering;
    expect(result).toMatchObject({
      status: "accepted",
      agentId: "agent_1",
      executionId: "exec-1",
      messageId: "steer_cmd-cancel-1",
      delivery: "steered",
      cancellation: { toolCallId: "call-target", status: "cancelled", toolName: "Bash" },
    });
    expect(childSteerTurn).toHaveBeenCalledTimes(1);
    expect(childSteerTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        delivery: "guide",
        inputPresentation: "user_direct_steer",
        input: "change the port to 9543",
        inputId: "steer_cmd-cancel-1",
      }),
    );
  });

  it("无显式目标且多个在途调用时不猜、不调用取消，沿安全边界投递", async () => {
    const sessionId = createSessionId("steer-worker-cancel-multi");
    const trace = traceContext(sessionId);
    const childSteerTurn = vi.fn(async () => ({
      kind: "queued" as const,
      pendingInputId: "pending-cancel-2",
      queueLength: 1,
      turnId: "turn-1" as never,
    }));
    const sink = createSubagentMessageSink({ steerTurn: childSteerTurn }, { traceContext: trace });
    const registry = new InMemoryRuntimeTaskRegistry();
    const fake = cancellationPort({
      active: [
        { toolCallId: "call-a", toolName: "Bash", startedAt: 1, preciseStop: true },
        { toolCallId: "call-b", toolName: "Bash", startedAt: 2, preciseStop: true },
      ],
    });
    registry.register(
      runningWorker(sessionId, {
        messageSink: sink,
        toolCancellation: {
          cancelToolCall: fake.cancelToolCall,
          listActiveToolCalls: fake.listActiveToolCalls,
        },
      }),
    );
    const port = createPort(sessionId, registry);

    const result = await port.steerWorker!({
      sessionId,
      agentId: "agent_1",
      executionId: "exec-1",
      cancelRunningTool: true,
      message: "use a different port",
      commandId: "cmd-cancel-multi",
      trace,
    });

    expect(result).toMatchObject({ status: "accepted", delivery: "steered" });
    expect(result.cancellation).toBeUndefined();
    expect(fake.cancelToolCall).not.toHaveBeenCalled();
    expect(childSteerTurn).toHaveBeenCalledTimes(1);
  });

  it("无显式目标且仅一个在途调用时取消该调用", async () => {
    const sessionId = createSessionId("steer-worker-cancel-single");
    const trace = traceContext(sessionId);
    const sinkSend = vi.fn<RuntimeTaskMessageSink["send"]>(async () => "steered");
    const registry = new InMemoryRuntimeTaskRegistry();
    const fake = cancellationPort({
      active: [{ toolCallId: "call-only", toolName: "Bash", startedAt: 1, preciseStop: true }],
      cancel: async (toolCallId) => ({ status: "cancelled", toolCallId, toolName: "Bash" }),
    });
    registry.register(
      runningWorker(sessionId, {
        messageSink: { send: sinkSend },
        toolCancellation: {
          cancelToolCall: fake.cancelToolCall,
          listActiveToolCalls: fake.listActiveToolCalls,
        },
      }),
    );
    const port = createPort(sessionId, registry);

    const result = await port.steerWorker!({
      sessionId,
      agentId: "agent_1",
      executionId: "exec-1",
      cancelRunningTool: true,
      message: "use a different port",
      trace,
    });

    expect(fake.cancelToolCall).toHaveBeenCalledWith("call-only", undefined);
    expect(result).toMatchObject({
      status: "accepted",
      cancellation: { toolCallId: "call-only", status: "cancelled", toolName: "Bash" },
    });
    expect(sinkSend).toHaveBeenCalledTimes(1);
  });

  it.each(["cancelled", "completed", "failed", "unsupported", "notRunning"] as const)(
    "取消结果为 %s 时按确认/不可取消边界继续投递并透传 cancellation",
    async (status) => {
      const sessionId = createSessionId(`steer-worker-cancel-${status}`);
      const trace = traceContext(sessionId);
      const sinkSend = vi.fn<RuntimeTaskMessageSink["send"]>(async () => "steered");
      const registry = new InMemoryRuntimeTaskRegistry();
      const fake = cancellationPort({
        active: [{ toolCallId: "call-1", toolName: "Bash", startedAt: 1, preciseStop: true }],
        cancel: async (toolCallId) => ({ status, toolCallId, toolName: "Bash" }),
      });
      registry.register(
        runningWorker(sessionId, {
          messageSink: { send: sinkSend },
          toolCancellation: {
            cancelToolCall: fake.cancelToolCall,
            listActiveToolCalls: fake.listActiveToolCalls,
          },
        }),
      );
      const port = createPort(sessionId, registry);

      const result = await port.steerWorker!({
        sessionId,
        agentId: "agent_1",
        executionId: "exec-1",
        toolCallId: "call-1",
        cancelRunningTool: true,
        message: "change it",
        trace,
      });
      expect(result).toMatchObject({
        status: "accepted",
        cancellation: { toolCallId: "call-1", status, toolName: "Bash" },
      });
      expect(sinkSend).toHaveBeenCalledTimes(1);
    },
  );

  it("未确认停止不投递纠偏，不自动整体停止 Worker，保持 running", async () => {
    const sessionId = createSessionId("steer-worker-cancel-unconfirmed");
    const trace = traceContext(sessionId);
    const sinkSend = vi.fn<RuntimeTaskMessageSink["send"]>(async () => "steered");
    const registry = new InMemoryRuntimeTaskRegistry();
    const fake = cancellationPort({
      active: [{ toolCallId: "call-slow", toolName: "Bash", startedAt: 1, preciseStop: true }],
      cancel: async (toolCallId) => ({
        status: "unconfirmed",
        toolCallId,
        toolName: "Bash",
      }),
    });
    registry.register(
      runningWorker(sessionId, {
        executionId: "exec-1",
        messageSink: { send: sinkSend },
        toolCancellation: {
          cancelToolCall: fake.cancelToolCall,
          listActiveToolCalls: fake.listActiveToolCalls,
        },
      }),
    );
    const port = createPort(sessionId, registry);
    const stopTask = vi.spyOn(port, "stopTask");

    const result = await port.steerWorker!({
      sessionId,
      agentId: "agent_1",
      executionId: "exec-1",
      toolCallId: "call-slow",
      cancelRunningTool: true,
      message: "use another approach",
      commandId: "cmd-cancel-unconfirmed",
      trace,
    });

    expect(result).toMatchObject({
      status: "cancellationUnconfirmed",
      agentId: "agent_1",
      executionId: "exec-1",
      cancellation: { toolCallId: "call-slow", status: "unconfirmed", toolName: "Bash" },
    });
    expect(sinkSend).not.toHaveBeenCalled();
    expect(stopTask).not.toHaveBeenCalled();
    expect(registry.get("agent_1")?.status).toBe("running");
  });

  it("取消等待中保持运行且不投递，延迟未确认到达后仍不自动整体停止", async () => {
    const sessionId = createSessionId("steer-worker-cancel-delayed-unconfirmed");
    const trace = traceContext(sessionId);
    const sinkSend = vi.fn<RuntimeTaskMessageSink["send"]>(async () => "steered");
    const registry = new InMemoryRuntimeTaskRegistry();
    const pendingCancel = deferred<PreciseToolCallCancellationResult>();
    const fake = cancellationPort({
      active: [{ toolCallId: "call-slow", toolName: "Bash", startedAt: 1, preciseStop: true }],
      cancel: () => pendingCancel.promise,
    });
    registry.register(
      runningWorker(sessionId, {
        executionId: "exec-1",
        messageSink: { send: sinkSend },
        toolCancellation: {
          cancelToolCall: fake.cancelToolCall,
          listActiveToolCalls: fake.listActiveToolCalls,
        },
      }),
    );
    const port = createPort(sessionId, registry);

    const steering = port.steerWorker!({
      sessionId,
      agentId: "agent_1",
      executionId: "exec-1",
      toolCallId: "call-slow",
      cancelRunningTool: true,
      message: "use another approach",
      commandId: "cmd-cancel-delayed",
      trace,
    });
    await fake.started;
    expect(sinkSend).not.toHaveBeenCalled();
    expect(registry.get("agent_1")?.status).toBe("running");

    pendingCancel.resolve({ status: "unconfirmed", toolCallId: "call-slow", toolName: "Bash" });
    await expect(steering).resolves.toMatchObject({
      status: "cancellationUnconfirmed",
      cancellation: { toolCallId: "call-slow", status: "unconfirmed", toolName: "Bash" },
    });
    expect(sinkSend).not.toHaveBeenCalled();
    expect(registry.get("agent_1")?.status).toBe("running");
  });

  it.each([
    ["listActiveToolCalls 同步抛错", "list_sync_throw"],
    ["listActiveToolCalls 返回 reject", "list_reject"],
    ["目标解析抛错", "resolve_throw"],
    ["cancelToolCall 同步抛错", "cancel_sync_throw"],
    ["cancelToolCall reject", "cancel_reject"],
  ] as const)(
    "取消通道异常（%s）返回结构化 cancellationUnconfirmed，不落入抛错",
    async (_label, mode) => {
      const sessionId = createSessionId(`steer-worker-cancel-port-${mode}`);
      const trace = traceContext(sessionId);
      const debug = vi.fn();
      const warn = vi.fn();
      const sinkSend = vi.fn<RuntimeTaskMessageSink["send"]>(async () => "steered");
      const registry = new InMemoryRuntimeTaskRegistry();
      const cancelToolCall = vi.fn(async () => ({
        status: "cancelled" as const,
        toolCallId: "call-1",
      }));
      let listActiveToolCalls: () => ActiveToolCallSnapshot[] = () => [
        { toolCallId: "call-1", toolName: "Bash", startedAt: 1, preciseStop: true },
      ];
      if (mode === "list_sync_throw") {
        listActiveToolCalls = () => {
          throw new Error("list failed synchronously");
        };
      } else if (mode === "list_reject") {
        listActiveToolCalls = (() =>
          Promise.reject(new Error("list rejected"))) as unknown as () => ActiveToolCallSnapshot[];
      } else if (mode === "resolve_throw") {
        listActiveToolCalls = () =>
          new Proxy([] as ActiveToolCallSnapshot[], {
            get(target, property, receiver) {
              if (property === "length") throw new Error("target resolve failed");
              return Reflect.get(target, property, receiver);
            },
          });
      } else if (mode === "cancel_sync_throw") {
        cancelToolCall.mockImplementation((() => {
          throw new Error("cancel failed synchronously");
        }) as never);
      } else {
        cancelToolCall.mockRejectedValue(new Error("cancel rejected"));
      }
      const explicitToolCallId = mode.startsWith("cancel_") ? "call-1" : undefined;
      registry.register(
        runningWorker(sessionId, {
          executionId: "exec-1",
          messageSink: { send: sinkSend },
          toolCancellation: { cancelToolCall, listActiveToolCalls },
        }),
      );
      const port = createExploreSubagentPort({
        runExploreAgent: async () => ({ response: "", traceId: "trace-1" as never, events: [] }),
        emitParentEvent: vi.fn(async () => {}),
        runtimeTaskRegistry: registry,
        logger: { child: () => ({}) as never, debug, info: vi.fn(), warn, error: vi.fn() } as never,
      });

      const result = await port.steerWorker!({
        sessionId,
        agentId: "agent_1",
        executionId: "exec-1",
        ...(explicitToolCallId ? { toolCallId: explicitToolCallId } : {}),
        cancelRunningTool: true,
        message: "use another approach",
        commandId: `cmd-port-fail-${mode}`,
        trace,
      });

      expect(result).toMatchObject({
        status: "cancellationUnconfirmed",
        agentId: "agent_1",
        executionId: "exec-1",
      });
      expect(result).not.toHaveProperty("messageId");
      expect(result).not.toHaveProperty("delivery");
      expect(sinkSend).not.toHaveBeenCalled();
      expect(registry.get("agent_1")?.status).toBe("running");
      expect(warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          event: "subagent.steer_worker.cancellation_port_failed",
          module: "core.subagent",
        }),
      );
    },
  );

  it("取消等待期间任务收尾：确认后返回 completed 且不投递给终态任务", async () => {
    const sessionId = createSessionId("steer-worker-cancel-completed-during-wait");
    const trace = traceContext(sessionId);
    const sinkSend = vi.fn<RuntimeTaskMessageSink["send"]>(async () => "steered");
    const registry = new InMemoryRuntimeTaskRegistry();
    const pendingCancel = deferred<PreciseToolCallCancellationResult>();
    const fake = cancellationPort({
      active: [{ toolCallId: "call-1", toolName: "Bash", startedAt: 1, preciseStop: true }],
      cancel: () => pendingCancel.promise,
    });
    registry.register(
      runningWorker(sessionId, {
        executionId: "exec-1",
        messageSink: { send: sinkSend },
        toolCancellation: {
          cancelToolCall: fake.cancelToolCall,
          listActiveToolCalls: fake.listActiveToolCalls,
        },
      }),
    );
    const port = createPort(sessionId, registry);

    const steering = port.steerWorker!({
      sessionId,
      agentId: "agent_1",
      executionId: "exec-1",
      toolCallId: "call-1",
      cancelRunningTool: true,
      message: "late correction",
      trace,
    });
    await fake.started;
    registry.update("agent_1", (task) => ({
      ...task,
      status: "completed",
      completedAt: new Date(1),
    }));
    pendingCancel.resolve({ status: "cancelled", toolCallId: "call-1", toolName: "Bash" });
    await expect(steering).resolves.toMatchObject({
      status: "completed",
      agentId: "agent_1",
      executionId: "exec-1",
      cancellation: { toolCallId: "call-1", status: "cancelled" },
    });
    expect(sinkSend).not.toHaveBeenCalled();
  });

  it("runtime 收到 cancellationUnconfirmed 时直接返回结果，不自动整体停止也不写尾注", async () => {
    const sessionId = createSessionId("steer-worker-cancel-runtime-no-stop");
    const stopTask = vi.fn(async (taskId: string) => ({
      taskId,
      agentId: taskId,
      agentType: "general-purpose",
      description: "worker",
      status: "killed" as const,
      startedAt: new Date(0),
    }));
    const steerWorker = vi.fn(async () => ({
      status: "cancellationUnconfirmed" as const,
      agentId: "agent_1",
      executionId: "exec-1",
      cancellation: { toolCallId: "call-slow", status: "unconfirmed" as const, toolName: "Bash" },
    }));
    const runtime = createTestAgentRuntime(
      sessionId,
      {
        mode: "yolo",
        workingDirectory: "/workspace/steer-worker-cancel-runtime-no-stop",
        workerToolCancellationEnabled: true,
      },
      {
        eventStore: createTestSessionEventStore(),
        subagentPort: {
          steerWorker,
          stopTask,
          launch: vi.fn(),
          run: vi.fn(),
        } as unknown as SubagentPort,
      },
    );
    const registry = (runtime as unknown as { runtimeTaskRegistry: InMemoryRuntimeTaskRegistry })
      .runtimeTaskRegistry;
    registry.register(runningWorker(sessionId, { executionId: "exec-1" }));
    try {
      const result = await runtime.steerWorker({
        agentId: "agent_1",
        executionId: "exec-1",
        message: "use another approach",
        commandId: "cmd-runtime-no-stop",
      });
      expect(result).toMatchObject({
        status: "cancellationUnconfirmed",
        cancellation: { toolCallId: "call-slow", status: "unconfirmed" },
      });
      expect(stopTask).not.toHaveBeenCalled();
      expect(registry.get("agent_1")?.status).toBe("running");
      expect(pendingDirectWorkerSteerNotes(runtime)).toEqual([]);
    } finally {
      await runtime.close();
    }
  });

  it("用户显式选择整体停止时才走 strict stopTask(expectedExecutionId) 路径", async () => {
    const sessionId = createSessionId("steer-worker-explicit-whole-stop");
    const stopTask = vi.fn(async (taskId: string) => ({
      taskId,
      agentId: taskId,
      agentType: "general-purpose",
      description: "worker",
      status: "killed" as const,
      startedAt: new Date(0),
    }));
    const runtime = createTestAgentRuntime(
      sessionId,
      {
        mode: "yolo",
        workingDirectory: "/workspace/steer-worker-explicit-whole-stop",
      },
      {
        eventStore: createTestSessionEventStore(),
        subagentPort: {
          steerWorker: vi.fn(),
          stopTask,
          launch: vi.fn(),
          run: vi.fn(),
        } as unknown as SubagentPort,
      },
    );
    const registry = (runtime as unknown as { runtimeTaskRegistry: InMemoryRuntimeTaskRegistry })
      .runtimeTaskRegistry;
    registry.register(runningWorker(sessionId, { executionId: "exec-1" }));
    try {
      await expect(
        runtime.stopBackgroundTask("agent_1", {
          expectedExecutionId: "exec-1",
          initiator: "user",
          strict: true,
        }),
      ).resolves.toMatchObject({ ok: true, status: "killed" });
      expect(stopTask).toHaveBeenCalledWith("agent_1", {
        initiator: "user",
        expectedExecutionId: "exec-1",
      });
    } finally {
      await runtime.close();
    }
  });

  it("代次不一致时不取消、不投递；取消等待后换代次也不投给新运行", async () => {
    const sessionId = createSessionId("steer-worker-cancel-generation");
    const trace = traceContext(sessionId);
    const registry = new InMemoryRuntimeTaskRegistry();
    const sinkSend = vi.fn<RuntimeTaskMessageSink["send"]>(async () => "steered");
    const pendingCancel = deferred<PreciseToolCallCancellationResult>();
    const fake = cancellationPort({
      active: [{ toolCallId: "call-1", toolName: "Bash", startedAt: 1, preciseStop: true }],
      cancel: () => pendingCancel.promise,
    });
    registry.register(
      runningWorker(sessionId, {
        executionId: "exec-new",
        messageSink: { send: sinkSend },
        toolCancellation: {
          cancelToolCall: fake.cancelToolCall,
          listActiveToolCalls: fake.listActiveToolCalls,
        },
      }),
    );
    const port = createPort(sessionId, registry);

    const stale = await port.steerWorker!({
      sessionId,
      agentId: "agent_1",
      executionId: "exec-old",
      cancelRunningTool: true,
      message: "late correction",
      trace,
    });
    expect(stale).toMatchObject({ status: "staleGeneration" });
    expect(fake.cancelToolCall).not.toHaveBeenCalled();
    expect(sinkSend).not.toHaveBeenCalled();

    registry.register(
      runningWorker(sessionId, {
        agentId: "agent_2",
        taskId: "agent_2",
        executionId: "exec-1",
        messageSink: { send: sinkSend },
        toolCancellation: {
          cancelToolCall: fake.cancelToolCall,
          listActiveToolCalls: fake.listActiveToolCalls,
        },
      }),
    );
    const steering = port.steerWorker!({
      sessionId,
      agentId: "agent_2",
      executionId: "exec-1",
      toolCallId: "call-1",
      cancelRunningTool: true,
      message: "correction",
      trace,
    });
    await fake.started;
    registry.update("agent_2", (task) => ({ ...task, executionId: "exec-2" }));
    pendingCancel.resolve({ status: "cancelled", toolCallId: "call-1", toolName: "Bash" });

    const changed = await steering;
    expect(changed).toMatchObject({
      status: "staleGeneration",
      agentId: "agent_2",
      executionId: "exec-1",
      cancellation: { toolCallId: "call-1", status: "cancelled" },
    });
    expect(sinkSend).not.toHaveBeenCalled();
  });

  // Ticket 05 Pass 5A-3c 第三次退修回归：取消目标必须精确到登记实例（registrationId），
  // 仅凭 toolCallId/toolName/startedAt/preciseStop 四字段会在同毫秒替换或快照后微任务替换时误停新调用。
  it.each(["same-millisecond", "after-snapshot", "unchanged", "later"] as const)(
    "真实登记表 + runner/runtime 保护确切登记实例：%s",
    async (mode) => {
      const sessionId = createSessionId(`review-live-target-${mode}`);
      const registry = new InMemoryRuntimeTaskRegistry();
      const calls = new ActiveToolCallRegistry();
      const stopped: string[] = [];
      const install = (label: string, startedAt: number) =>
        calls.register({
          toolName: "Bash",
          toolCallId: "same",
          startedAt,
          preciseStop: true,
          requestCancel() {
            stopped.push(label);
          },
          settled: Promise.resolve("cancelled" as const),
        });
      let remove = install("old", 1000);
      function replace() {
        remove();
        remove = install("new", mode === "same-millisecond" ? 1000 : 1001);
      }
      let reads = 0;
      const list = () => {
        const snapshot = calls.list();
        if (++reads === 2 && mode === "after-snapshot") queueMicrotask(replace);
        return snapshot;
      };
      let release!: (value: boolean) => void;
      const gate = new Promise<boolean>((resolve) => {
        release = resolve;
      });
      const reader = vi.fn(() => gate);
      registry.register(
        runningWorker(sessionId, {
          messageSink: { send: async () => "steered" as const },
          toolCancellation: {
            listActiveToolCalls: list,
            cancelToolCall: calls.cancel.bind(calls),
          },
        }),
      );
      const port = createPort(sessionId, registry);
      const runtime = createLiveSteerRuntime({
        sessionId,
        registry,
        port,
        readWorkerToolCancellationEnabled: reader,
      });
      try {
        const pending = runtime.steerWorker({
          agentId: "agent_1",
          executionId: "exec-1",
          message: "adjust",
          commandId: "cmd-1",
        });
        await vi.waitFor(() => expect(reader).toHaveBeenCalledTimes(1));
        if (mode === "same-millisecond" || mode === "later") replace();
        release(true);
        const result = await pending;
        expect(result).toMatchObject({ status: "accepted" });
        expect(stopped).toEqual(mode === "unchanged" ? ["old"] : []);
      } finally {
        release(true);
        remove();
        await runtime.close();
      }
    },
  );

  it("直接 port 路径把命中快照的 registrationId 传回，快照后同 ID 替换不误停新登记", async () => {
    const sessionId = createSessionId("steer-worker-cancel-direct-registration");
    const trace = traceContext(sessionId);
    const sinkSend = vi.fn<RuntimeTaskMessageSink["send"]>(async () => "steered");
    const registry = new InMemoryRuntimeTaskRegistry();
    const calls = new ActiveToolCallRegistry();
    const stopped: string[] = [];
    const install = (label: string, startedAt: number) =>
      calls.register({
        toolName: "Bash",
        toolCallId: "same",
        startedAt,
        preciseStop: true,
        requestCancel() {
          stopped.push(label);
        },
        settled: Promise.resolve("cancelled" as const),
      });
    let remove = install("old", 1000);
    const listActiveToolCalls = vi.fn(() => {
      const snapshot = calls.list();
      remove();
      remove = install("new", 1001);
      return snapshot;
    });
    const cancelToolCall = vi.fn(
      (toolCallId: string, options?: { timeoutMs?: number; registrationId?: string }) =>
        calls.cancel(toolCallId, options),
    );
    registry.register(
      runningWorker(sessionId, {
        messageSink: { send: sinkSend },
        toolCancellation: { cancelToolCall, listActiveToolCalls },
      }),
    );
    const port = createPort(sessionId, registry);
    try {
      const result = await port.steerWorker!({
        sessionId,
        agentId: "agent_1",
        executionId: "exec-1",
        cancelRunningTool: true,
        message: "adjust",
        commandId: "cmd-direct-registration",
        trace,
      });
      expect(listActiveToolCalls).toHaveBeenCalledTimes(1);
      expect(cancelToolCall).toHaveBeenCalledWith("same", {
        registrationId: expect.any(String),
      });
      expect(stopped).toEqual([]);
      expect(result).toMatchObject({
        status: "accepted",
        cancellation: { toolCallId: "same", status: "notRunning" },
      });
      expect(calls.list()).toHaveLength(1);
    } finally {
      remove();
    }
  });

  it("登记表分配不复用的 registrationId，旧快照无法通过最终原子校验取消同 ID 新登记", async () => {
    const calls = new ActiveToolCallRegistry();
    const stopped: string[] = [];
    const install = (label: string) =>
      calls.register({
        toolName: "Bash",
        toolCallId: "same",
        startedAt: 1000,
        preciseStop: true,
        requestCancel() {
          stopped.push(label);
        },
        settled: Promise.resolve("cancelled" as const),
      });
    const removeOld = install("old");
    const [oldSnapshot] = calls.list();
    if (!oldSnapshot?.registrationId) throw new Error("missing old registrationId");
    removeOld();
    const removeNew = install("new");
    const [newSnapshot] = calls.list();
    if (!newSnapshot?.registrationId) throw new Error("missing new registrationId");
    expect(newSnapshot.registrationId).not.toBe(oldSnapshot.registrationId);

    await expect(
      calls.cancel("same", { registrationId: oldSnapshot.registrationId }),
    ).resolves.toMatchObject({ status: "notRunning", toolCallId: "same" });
    expect(stopped).toEqual([]);
    expect(calls.list().map((call) => call.registrationId)).toEqual([newSnapshot.registrationId]);

    await expect(
      calls.cancel("same", { registrationId: newSnapshot.registrationId }),
    ).resolves.toMatchObject({ status: "cancelled", toolCallId: "same" });
    expect(stopped).toEqual(["new"]);
    removeNew();
  });

  it("旧登记的注销、settle 与在途取消不影响同 ID 新登记，也不把旧取消共享给新登记", async () => {
    const calls = new ActiveToolCallRegistry();
    const stopped: string[] = [];
    const oldSettled = deferred<"cancelled" | "completed" | "failed">();
    const newSettled = deferred<"cancelled" | "completed" | "failed">();
    const removeOld = calls.register({
      toolName: "Bash",
      toolCallId: "same",
      startedAt: 1000,
      preciseStop: true,
      requestCancel() {
        stopped.push("old");
      },
      settled: oldSettled.promise,
    });
    const [oldSnapshot] = calls.list();
    if (!oldSnapshot?.registrationId) throw new Error("missing old registrationId");
    const oldCancellation = calls.cancel("same", { registrationId: oldSnapshot.registrationId });
    expect(stopped).toEqual(["old"]);
    expect(calls.cancel("same", { registrationId: oldSnapshot.registrationId })).toBe(
      oldCancellation,
    );

    const removeNew = calls.register({
      toolName: "Bash",
      toolCallId: "same",
      startedAt: 1000,
      preciseStop: true,
      requestCancel() {
        stopped.push("new");
      },
      settled: newSettled.promise,
    });
    const [newSnapshot] = calls.list();
    if (!newSnapshot?.registrationId) throw new Error("missing new registrationId");
    expect(newSnapshot.registrationId).not.toBe(oldSnapshot.registrationId);
    expect(calls.list().map((call) => call.registrationId)).toEqual([newSnapshot.registrationId]);

    // 旧登记晚到的注销不得删除同 ID 新登记。
    removeOld();
    expect(calls.list().map((call) => call.registrationId)).toEqual([newSnapshot.registrationId]);

    await expect(
      calls.cancel("same", { registrationId: oldSnapshot.registrationId }),
    ).resolves.toMatchObject({ status: "notRunning" });

    // 新登记取消独立发起，不共享旧登记的在途取消。
    const newCancellation = calls.cancel("same", { registrationId: newSnapshot.registrationId });
    expect(newCancellation).not.toBe(oldCancellation);
    expect(stopped).toEqual(["old", "new"]);

    // 旧调用 settle 与旧取消完成只清理旧条目，不影响新登记及其在途取消。
    oldSettled.resolve("completed");
    await expect(oldCancellation).resolves.toMatchObject({
      status: "completed",
      toolCallId: "same",
    });
    expect(calls.list().map((call) => call.registrationId)).toEqual([newSnapshot.registrationId]);
    expect(calls.cancel("same", { registrationId: newSnapshot.registrationId })).toBe(
      newCancellation,
    );

    newSettled.resolve("cancelled");
    await expect(newCancellation).resolves.toMatchObject({
      status: "cancelled",
      toolCallId: "same",
    });
    expect(calls.list().map((call) => call.registrationId)).toEqual([newSnapshot.registrationId]);
    removeNew();
    expect(calls.list()).toEqual([]);
  });
});
