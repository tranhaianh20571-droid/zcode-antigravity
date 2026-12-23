// Ticket 05 Pass 5A-1：V4 steerWorker 协议校验、原生 handler 结果映射、
// CommandInbox 串行接纳/去重/查询回归。
import { describe, expect, it, vi } from "vitest";
import type { TraceContext } from "@zcode/contracts";
import {
  parseCommandEnvelope,
  commandResultSchema,
  type CommandEnvelope,
  type CommandPayloadMap,
} from "@zcode/shared/zcode-protocol-v4";
import { CommandInbox } from "../src/zcode-protocol-v4/command-inbox.js";
import { V4CommandExecutor } from "../src/zcode-protocol-v4/commands/executor.js";
import { V4CapabilityUnsupportedError } from "../src/zcode-protocol-v4/commands/handlers/interaction-background.js";
import type {
  V4CommandCoreHost,
  V4SessionRecordView,
} from "../src/zcode-protocol-v4/commands/types.js";

const TRACE = { traceId: "trace-1", sessionId: "s-1" } as TraceContext;

function payload(overrides: Partial<CommandPayloadMap["steerWorker"]> = {}) {
  return {
    sessionId: "s-1",
    agentId: "agent-1",
    executionId: "exec-1",
    toolCallId: "tool-call-1",
    message: "change the port to 9543",
    commandId: "cmd-1",
    ...overrides,
  };
}

function rawEnvelope(
  overrides: Partial<Record<string, unknown>> & { payload?: unknown } = {},
) {
  return {
    commandId: "cmd-1",
    clientId: "client-1",
    sessionId: "s-1",
    type: "steerWorker",
    payload: payload(),
    issuedAt: 1,
    ...overrides,
  };
}

function parsedEnvelope(
  overrides: Partial<Record<string, unknown>> & { payload?: unknown } = {},
): CommandEnvelope {
  const parsed = parseCommandEnvelope(rawEnvelope(overrides));
  if (!parsed.ok) throw new Error(parsed.error.message);
  return parsed.envelope;
}

function makeRuntime(steerWorker: unknown) {
  return { steerWorker } as unknown as V4SessionRecordView["app"]["runtime"];
}

function makeRecord(
  runtime: V4SessionRecordView["app"]["runtime"],
  overrides: Partial<V4SessionRecordView> = {},
): V4SessionRecordView {
  return {
    app: { sessionId: "s-1", runtime } as unknown as V4SessionRecordView["app"],
    traceContext: TRACE,
    workspace: {
      workspacePath: "/w",
      workspaceKey: "/w",
      workspaceIdentity: "workspace-identity-1",
      remoteSessionId: "remote-session-1",
    },
    persistence: "immediate",
    ...overrides,
  } as V4SessionRecordView;
}

function makeHost(record: V4SessionRecordView): V4CommandCoreHost {
  return { getRecord: (id) => (id === "s-1" ? record : undefined) };
}

describe("steerWorker 协议 schema", () => {
  it("严格校验载荷并拒绝未知字段、空消息及信封/载荷身份不一致", () => {
    expect(parseCommandEnvelope(rawEnvelope()).ok).toBe(true);

    const unknownField = parseCommandEnvelope(
      rawEnvelope({ payload: { ...payload(), unexpected: true } }),
    );
    expect(unknownField.ok).toBe(false);

    const blankMessage = parseCommandEnvelope(rawEnvelope({ payload: payload({ message: "  " }) }));
    expect(blankMessage.ok).toBe(false);

    const sessionMismatch = parseCommandEnvelope(
      rawEnvelope({ payload: payload({ sessionId: "other-session" }) }),
    );
    expect(sessionMismatch.ok).toBe(false);

    const commandMismatch = parseCommandEnvelope(
      rawEnvelope({ payload: payload({ commandId: "other-command" }) }),
    );
    expect(commandMismatch.ok).toBe(false);
  });

  it("toolCallId 可选", () => {
    const { toolCallId: _omit, ...withoutToolCallId } = payload();
    const parsed = parseCommandEnvelope(
      rawEnvelope({ payload: withoutToolCallId as CommandPayloadMap["steerWorker"] }),
    );
    expect(parsed.ok).toBe(true);
  });
});

describe("steerWorker 原生 handler", () => {
  it.each(["accepted", "staleGeneration", "noReceiver", "completed"] as const)(
    "把 runtime 的 %s 状态映射为 ACK.result 并透传父会话 trace/命令身份",
    async (status) => {
      const resultPayload = {
        status,
        agentId: "agent-1",
        executionId: "exec-1",
        ...(status === "accepted" || status === "completed"
          ? { messageId: "steer_cmd-1", delivery: "steered" as const }
          : {}),
        ...(status === "noReceiver" ? { reason: "no_message_sink" } : {}),
      };
      const steerWorker = vi.fn(async () => resultPayload);
      const record = makeRecord(makeRuntime(steerWorker));
      const executor = new V4CommandExecutor(makeHost(record));

      const result = await executor.execute(parsedEnvelope());

      expect(result).toEqual({
        type: "steerWorker",
        status,
        agentId: "agent-1",
        executionId: "exec-1",
        ...(status === "accepted" || status === "completed"
          ? { messageId: "steer_cmd-1", delivery: "steered" }
          : {}),
        ...(status === "noReceiver" ? { reasonCode: "no_message_sink" } : {}),
      });
      expect(steerWorker).toHaveBeenCalledTimes(1);
      expect(steerWorker).toHaveBeenCalledWith({
        agentId: "agent-1",
        executionId: "exec-1",
        toolCallId: "tool-call-1",
        message: "change the port to 9543",
        commandId: "cmd-1",
        traceContext: TRACE,
      });
    },
  );

  it("映射 cancellationUnconfirmed 与精准取消详情，协议结果可校验", async () => {
    const resultPayload = {
      status: "cancellationUnconfirmed" as const,
      agentId: "agent-1",
      executionId: "exec-1",
      cancellation: {
        toolCallId: "tool-call-1",
        status: "unconfirmed" as const,
        toolName: "Bash",
      },
    };
    const steerWorker = vi.fn(async () => resultPayload);
    const record = makeRecord(makeRuntime(steerWorker));
    const executor = new V4CommandExecutor(makeHost(record));

    const result = await executor.execute(parsedEnvelope());

    expect(result).toEqual({
      type: "steerWorker",
      status: "cancellationUnconfirmed",
      agentId: "agent-1",
      executionId: "exec-1",
      cancellation: {
        toolCallId: "tool-call-1",
        status: "unconfirmed",
        toolName: "Bash",
      },
    });
    expect(commandResultSchema.safeParse(result).success).toBe(true);
    expect(steerWorker).toHaveBeenCalledWith({
      agentId: "agent-1",
      executionId: "exec-1",
      toolCallId: "tool-call-1",
      message: "change the port to 9543",
      commandId: "cmd-1",
      traceContext: TRACE,
    });
  });

  it("accepted 结果透传已确认的精准取消详情", async () => {
    const steerWorker = vi.fn(async () => ({
      status: "accepted" as const,
      agentId: "agent-1",
      executionId: "exec-1",
      messageId: "steer_cmd-1",
      delivery: "steered" as const,
      cancellation: {
        toolCallId: "tool-call-1",
        status: "cancelled" as const,
        toolName: "Bash",
      },
    }));
    const record = makeRecord(makeRuntime(steerWorker));
    const executor = new V4CommandExecutor(makeHost(record));

    const result = await executor.execute(parsedEnvelope());

    expect(result).toEqual({
      type: "steerWorker",
      status: "accepted",
      agentId: "agent-1",
      executionId: "exec-1",
      messageId: "steer_cmd-1",
      delivery: "steered",
      cancellation: {
        toolCallId: "tool-call-1",
        status: "cancelled",
        toolName: "Bash",
      },
    });
    expect(commandResultSchema.safeParse(result).success).toBe(true);
  });

  it("远端 workspace 身份与父会话 record 不一致时以 guard.workspaceMismatch 拒绝", async () => {
    const steerWorker = vi.fn(async () => ({
      status: "accepted" as const,
      agentId: "agent-1",
      executionId: "exec-1",
    }));
    const record = makeRecord(makeRuntime(steerWorker));
    const executor = new V4CommandExecutor(makeHost(record));

    await expect(
      executor.execute(
        parsedEnvelope({
          workspace: {
            workspacePath: "/w",
            workspaceKey: "/w",
            workspaceIdentity: "workspace-identity-1",
            remoteSessionId: "other-remote-session",
          },
        }),
      ),
    ).rejects.toMatchObject({ reasonCode: "guard.workspaceMismatch" });
    expect(steerWorker).not.toHaveBeenCalled();
  });

  it("身份 key 一致时不因 workspacePath 书写差异误拒", async () => {
    const steerWorker = vi.fn(async () => ({
      status: "accepted" as const,
      agentId: "agent-1",
      executionId: "exec-1",
    }));
    const record = makeRecord(makeRuntime(steerWorker));
    const executor = new V4CommandExecutor(makeHost(record));

    await executor.execute(
      parsedEnvelope({
        workspace: {
          workspacePath: "/W/",
          workspaceKey: "/W/",
          workspaceIdentity: "workspace-identity-1",
          remoteSessionId: "remote-session-1",
        },
      }),
    );
    expect(steerWorker).toHaveBeenCalledTimes(1);
  });

  it("runtime 不支持 steerWorker 时返回能力不支持错误", async () => {
    const record = makeRecord({} as V4SessionRecordView["app"]["runtime"]);
    const executor = new V4CommandExecutor(makeHost(record));
    const run = executor.execute(parsedEnvelope());
    await expect(run).rejects.toThrow(V4CapabilityUnsupportedError);
    await expect(run).rejects.toMatchObject({
      reasonCode: "fault.command.capabilityUnsupported",
    });
  });
});

describe("steerWorker CommandInbox 串行接纳、去重与查询", () => {
  function processCommand(
    inbox: CommandInbox,
    executor: V4CommandExecutor,
    raw: unknown,
  ): Promise<{
    commandId: string;
    status: string;
    result?: { type: "steerWorker"; status: string; agentId: string; executionId: string };
  }> {
    return (async () => {
      const outcome = await inbox.handle(raw);
      if (outcome.kind === "ack") return outcome.ack;
      const result = await executor.execute(outcome.envelope);
      const final = { status: "accepted" as const, ...(result ? { result } : {}) };
      outcome.settle(final);
      return { ...outcome.ack, ...final };
    })();
  }

  it("同 commandId 重放返回 duplicate + 首次结果，且只投递一次；query 可读回", async () => {
    const steerWorker = vi.fn(async (input: { agentId: string; executionId: string }) => ({
      status: "accepted" as const,
      agentId: input.agentId,
      executionId: input.executionId,
      messageId: "steer_cmd-1",
      delivery: "steered" as const,
    }));
    const record = makeRecord(makeRuntime(steerWorker));
    const executor = new V4CommandExecutor(makeHost(record));
    const inbox = new CommandInbox({
      getRevision: () => 4,
      getLogEpoch: () => "epoch-1",
      now: () => 1000,
    });

    const first = await processCommand(inbox, executor, rawEnvelope());
    expect(first.status).toBe("accepted");
    expect(first.result).toMatchObject({
      type: "steerWorker",
      status: "accepted",
      agentId: "agent-1",
      executionId: "exec-1",
    });

    const replay = await processCommand(inbox, executor, rawEnvelope());
    expect(replay.status).toBe("duplicate");
    expect(replay.result).toEqual(first.result);
    expect(steerWorker).toHaveBeenCalledTimes(1);

    const queried = await inbox.query([{ sessionId: "s-1", commandId: "cmd-1" }]);
    expect(queried[0]?.result).toMatchObject({
      commandId: "cmd-1",
      status: "accepted",
      result: {
        type: "steerWorker",
        status: "accepted",
        agentId: "agent-1",
        executionId: "exec-1",
      },
    });
  });

  it("同父会话两个不同 commandId 按 CommandInbox FIFO 串行接纳", async () => {
    const order: string[] = [];
    const firstGate = Promise.withResolvers<void>();
    const steerWorker = vi.fn(
      async (input: { agentId: string; executionId: string; commandId?: string }) => {
        order.push(`start:${input.agentId}`);
        if (input.agentId === "worker-1") await firstGate.promise;
        order.push(`end:${input.agentId}`);
        return {
          status: "accepted" as const,
          agentId: input.agentId,
          executionId: input.executionId,
          messageId: `steer_${input.commandId}`,
          delivery: "steered" as const,
        };
      },
    );
    const record = makeRecord(makeRuntime(steerWorker));
    const executor = new V4CommandExecutor(makeHost(record));
    const inbox = new CommandInbox({
      getRevision: () => 4,
      getLogEpoch: () => "epoch-1",
      now: () => 1000,
    });
    const firstRaw = rawEnvelope({
      commandId: "cmd-1",
      payload: payload({ agentId: "worker-1", commandId: "cmd-1" }),
    });
    const secondRaw = rawEnvelope({
      commandId: "cmd-2",
      payload: payload({ agentId: "worker-2", commandId: "cmd-2" }),
    });

    const first = processCommand(inbox, executor, firstRaw);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(order).toEqual(["start:worker-1"]);
    const second = processCommand(inbox, executor, secondRaw);
    await new Promise((resolve) => setTimeout(resolve, 0));
    // 第一条命令尚未 settle，session FIFO 不放行第二条的执行。
    expect(order).toEqual(["start:worker-1"]);

    firstGate.resolve();
    const [firstAck, secondAck] = await Promise.all([first, second]);
    expect(firstAck.status).toBe("accepted");
    expect(secondAck.status).toBe("accepted");
    expect(order).toEqual([
      "start:worker-1",
      "end:worker-1",
      "start:worker-2",
      "end:worker-2",
    ]);
  });
});
