// Ticket 05 Pass 5A-1：V4 steerWorker 直达 Worker、状态边界与父会话静默尾注回归。
import { describe, expect, it, vi } from "vitest";
import {
  createSessionId,
  modelMessageContentToText,
  type SubagentPort,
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
import { createExploreSubagentPort } from "../src/subagent/runner.js";
import { createSubagentMessageSink } from "../src/subagent/message-steering.js";
import { formatIncomingMessage } from "../src/system-reminder/incoming-message.js";
import { buildGeneralPurposeSystemPrompt } from "../src/subagent/general-purpose.js";
import type { RuntimeMessageEntry } from "../src/agent/message-history.js";

const USAGE = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

function runtimeMessageEntries(runtime: unknown): readonly RuntimeMessageEntry[] {
  return (
    runtime as { messageHistory: { toRuntimeEntries(): readonly RuntimeMessageEntry[] } }
  ).messageHistory.toRuntimeEntries();
}

function pendingDirectWorkerSteerNotes(runtime: unknown): readonly string[] {
  return (runtime as { pendingDirectWorkerSteerNotes?: readonly string[] })
    .pendingDirectWorkerSteerNotes ?? [];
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

  it("通用 Worker 启动提示区分 coordinator 转述与用户 1 跳直达纠偏", () => {
    const prompt = buildGeneralPurposeSystemPrompt();
    expect(prompt).toContain("coordinator_steer");
    expect(prompt).toContain("user_direct_steer");
    expect(prompt).toContain("1-hop direct corrections from the user");
    expect(prompt).toContain("take priority over any conflicting part of your original task description");
    // 注入纠偏只作为新增消息，系统提示文本由启动参数固定，不随消息改变。
    expect(buildGeneralPurposeSystemPrompt()).toBe(prompt);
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
      expect.objectContaining({ inputPresentation: "coordinator_steer", input: "coordinator note" }),
    );
  });

  it("staleGeneration：代次不匹配绝不投给新运行", async () => {
    const sessionId = createSessionId("steer-worker-stale");
    const trace = traceContext(sessionId);
    const sinkSend = vi.fn<RuntimeTaskMessageSink["send"]>();
    const registry = new InMemoryRuntimeTaskRegistry();
    registry.register(runningWorker(sessionId, { executionId: "exec-new", messageSink: { send: sinkSend } }));
    const port = createPort(sessionId, registry);

    const result = await port.steerWorker!({
      sessionId,
      agentId: "agent_1",
      executionId: "exec-old",
      message: "late correction",
      trace,
    });

    expect(result).toMatchObject({ status: "staleGeneration", agentId: "agent_1", executionId: "exec-old" });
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

    expect(result).toMatchObject({ status: "completed", agentId: "agent_1", executionId: "exec-done" });
    expect(sinkSend).not.toHaveBeenCalled();
    expect(emitParentEvent).not.toHaveBeenCalled();
    expect(registry.get("agent_1")).toMatchObject({ status: "completed", executionId: "exec-done" });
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
