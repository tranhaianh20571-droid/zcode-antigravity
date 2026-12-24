// Ticket 05 Pass 5A-2：sendText 接纳路径接线（单一入口、CommandInbox 重放 0 次新增、回落主模型）。
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  EntryDeciderOutput,
  EntryDeciderPort,
  EntryDeciderRequest,
  SubagentSteerWorkerResult,
  TraceContext,
} from "@zcode/contracts";
import { parseCommandEnvelope, type CommandEnvelope } from "@zcode/shared/zcode-protocol-v4";
import { CommandInbox } from "../src/zcode-protocol-v4/command-inbox.js";
import { V4CommandExecutor } from "../src/zcode-protocol-v4/commands/executor.js";
import type {
  V4CommandCoreHost,
  V4SessionRecordView,
} from "../src/zcode-protocol-v4/commands/types.js";
import { EntrySubmitRouter } from "../src/zcode-protocol-v4/entry-decider/router.js";

vi.mock("../src/zcode-protocol-v4/commands/prompt-turn.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/zcode-protocol-v4/commands/prompt-turn.js")>();
  return {
    ...actual,
    startPromptTurn: vi.fn(async () => ({
      admission: { kind: "started" as const, messageId: "main-message" },
      turnStarted: Promise.resolve(),
    })),
  };
});

import { startPromptTurn } from "../src/zcode-protocol-v4/commands/prompt-turn.js";

const TRACE = { traceId: "trace-1", sessionId: "s-1" } as TraceContext;
const mountedStartPromptTurn = vi.mocked(startPromptTurn);

function makeRuntime(workers: Array<{ agentId: string; executionId: string }>) {
  const steerWorker = vi.fn(
    async (input: {
      agentId: string;
      executionId: string;
      message: string;
      commandId?: string;
    }): Promise<SubagentSteerWorkerResult> => ({
      status: "accepted",
      agentId: input.agentId,
      executionId: input.executionId,
      messageId: `steer_${input.commandId}`,
      delivery: "steered",
    }),
  );
  const recordExternalUserPrompt = vi.fn(async () => "echo-message");
  return {
    runtime: {
      listRunningWorkerSnapshots: vi.fn(() => workers),
      steerWorker,
      recordExternalUserPrompt,
      getSessionModelSelection: () => ({
        providerId: "provider-a",
        modelId: "model-a",
        options: { reasoningLevel: "high" },
      }),
      getPlanEnabled: () => false,
    } as unknown as V4SessionRecordView["app"]["runtime"],
    steerWorker,
    recordExternalUserPrompt,
  };
}

function makeRecord(
  runtime: V4SessionRecordView["app"]["runtime"],
  overrides: Partial<V4SessionRecordView> = {},
): V4SessionRecordView {
  return {
    app: {
      sessionId: "s-1",
      runtime,
      getMode: () => "build",
      getModel: () => "provider-a/model-a",
    } as unknown as V4SessionRecordView["app"],
    traceContext: TRACE,
    workspace: { workspacePath: "/w" },
    persistence: "immediate",
    entryDecider: {
      enabled: true,
      providerId: "provider-a",
      model: "decider-model",
      timeoutMs: 1_500,
      confidenceThreshold: 0.75,
    },
    ...overrides,
  } as V4SessionRecordView;
}

function makeEnvelope(
  payload: Record<string, unknown>,
  overrides: Record<string, unknown> = {},
): CommandEnvelope {
  const parsed = parseCommandEnvelope({
    commandId: "cmd-1",
    clientId: "client-1",
    sessionId: "s-1",
    type: "sendText",
    payload,
    issuedAt: 1,
    ...overrides,
  });
  if (!parsed.ok) throw new Error(parsed.error.message);
  return parsed.envelope;
}

function makeHost(
  record: V4SessionRecordView,
  options: { port?: EntryDeciderPort; pending?: boolean } = {},
) {
  const debug = vi.fn();
  const router = new EntrySubmitRouter({
    resolvePort: () => options.port,
    hasPendingInteractions: () => options.pending === true,
    logger: { debug, warn: vi.fn() },
  });
  const routeEntrySubmit = vi.fn(async (input: Parameters<EntrySubmitRouter["route"]>[0]) =>
    router.route(input),
  );
  const host: V4CommandCoreHost = {
    getRecord: (sessionId) => (sessionId === "s-1" ? record : undefined),
    logger: { debug },
    routeEntrySubmit,
  };
  return { host, router, routeEntrySubmit, debug };
}

beforeEach(() => {
  mountedStartPromptTurn.mockClear();
});

describe("sendText 接纳路径接入入口 Decider", () => {
  it("协议字段 selectedWorkerId/inkAnchorPurpose 保留并传入路由；明确目标 0 次 Decider", async () => {
    const { runtime, steerWorker } = makeRuntime([
      { agentId: "agent-a", executionId: "exec-a" },
      { agentId: "agent-b", executionId: "exec-b" },
    ]);
    const record = makeRecord(runtime);
    const { port, spy } = makeDeciderPort();
    const { host, routeEntrySubmit } = makeHost(record, { port });
    const envelope = makeEnvelope({
      text: "switch to port 9543",
      selectedWorkerId: "agent-b",
      inkAnchorPurpose: "target",
    });

    expect(envelope.payload).toMatchObject({
      selectedWorkerId: "agent-b",
      inkAnchorPurpose: "target",
    });

    const result = await new V4CommandExecutor(host).execute(envelope);

    expect(result).toEqual({
      type: "inputAccepted",
      delivery: "startNow",
      inputId: "cmd-1",
      messageId: "echo-message",
    });
    expect(routeEntrySubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        commandId: "cmd-1",
        text: "switch to port 9543",
        selectedWorkerId: "agent-b",
        inkAnchorPurpose: "target",
        hasAttachmentsOrContext: false,
      }),
    );
    expect(spy).not.toHaveBeenCalled();
    expect(steerWorker).toHaveBeenCalledTimes(1);
    expect(mountedStartPromptTurn).not.toHaveBeenCalled();
  });

  it("有工具限制时保留主流程，不丢弃限制后投给 Worker", async () => {
    const { runtime, steerWorker } = makeRuntime([{ agentId: "agent-a", executionId: "exec-a" }]);
    const { host } = makeHost(makeRecord(runtime));
    await new V4CommandExecutor(host).execute(
      makeEnvelope({
        text: "change the port",
        selectedWorkerId: "agent-a",
        toolDisallowlist: ["Bash"],
      }),
    );
    expect(steerWorker).not.toHaveBeenCalled();
    expect(mountedStartPromptTurn).toHaveBeenCalledTimes(1);
  });

  it("投递后父会话回显失败也不重复执行或返回子会话消息 ID", async () => {
    const { runtime, steerWorker, recordExternalUserPrompt } = makeRuntime([
      { agentId: "agent-a", executionId: "exec-a" },
    ]);
    recordExternalUserPrompt.mockRejectedValueOnce(new Error("echo unavailable"));
    const { host } = makeHost(makeRecord(runtime));
    const result = await new V4CommandExecutor(host).execute(
      makeEnvelope({
        text: "change the port",
        selectedWorkerId: "agent-a",
      }),
    );
    expect(result).toEqual({ type: "inputAccepted", delivery: "startNow", inputId: "cmd-1" });
    expect(steerWorker).toHaveBeenCalledTimes(1);
    expect(mountedStartPromptTurn).not.toHaveBeenCalled();
  });

  it("歧义输入经 sendText 恰好 1 次 Decider 并走 5A-1 steerWorker 投递", async () => {
    const { runtime, steerWorker, recordExternalUserPrompt } = makeRuntime([
      { agentId: "agent-a", executionId: "exec-a" },
      { agentId: "agent-b", executionId: "exec-b" },
    ]);
    const record = makeRecord(runtime);
    const { port, spy } = makeDeciderPort(async () => ({
      target: { kind: "worker", agentId: "agent-a" },
      intent: "correction",
      confidence: 0.93,
    }));
    const { host } = makeHost(record, { port });
    const envelope = makeEnvelope({ text: "change the port to 9543" });

    const result = await new V4CommandExecutor(host).execute(envelope);

    expect(result).toEqual({
      type: "inputAccepted",
      delivery: "startNow",
      inputId: "cmd-1",
      messageId: "echo-message",
    });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(steerWorker).toHaveBeenCalledWith({
      agentId: "agent-a",
      executionId: "exec-a",
      message: "change the port to 9543",
      commandId: "cmd-1",
      traceContext: TRACE,
    });
    expect(recordExternalUserPrompt).toHaveBeenCalledWith(
      "change the port to 9543",
      expect.objectContaining({ traceContext: TRACE }),
    );
    expect(mountedStartPromptTurn).not.toHaveBeenCalled();
  });

  it("同 commandId 重放经 CommandInbox 返回 duplicate，不新增 Decider 调用或投递", async () => {
    const { runtime, steerWorker } = makeRuntime([
      { agentId: "agent-a", executionId: "exec-a" },
      { agentId: "agent-b", executionId: "exec-b" },
    ]);
    const record = makeRecord(runtime);
    const { port, spy } = makeDeciderPort(async () => ({
      target: { kind: "worker", agentId: "agent-a" },
      intent: "correction",
      confidence: 0.93,
    }));
    const { host } = makeHost(record, { port });
    const envelope = makeEnvelope({ text: "change the port to 9543" });
    const inbox = new CommandInbox({
      getRevision: () => 4,
      getLogEpoch: () => "epoch-1",
      now: () => 1_000,
    });
    const executor = new V4CommandExecutor(host);

    const process = async (raw: unknown) => {
      const outcome = await inbox.handle(raw);
      if (outcome.kind === "ack") return outcome.ack;
      const result = await executor.execute(outcome.envelope, {
        admissionSeq: outcome.admissionSeq,
        admittedAt: outcome.admittedAt,
        queueItemId: outcome.queueItemId,
      });
      outcome.settle({ status: "accepted", ...(result ? { result } : {}) });
      return { ...outcome.ack, status: "accepted", result };
    };

    const first = await process(envelope);
    const replay = await process(envelope);

    expect(first.status).toBe("accepted");
    expect(first.result).toMatchObject({ type: "inputAccepted", inputId: "cmd-1" });
    expect(replay.status).toBe("duplicate");
    expect(replay.result).toEqual(first.result);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(steerWorker).toHaveBeenCalledTimes(1);
  });

  it("Decider 无结果/超时回落主模型：继续走原 startPromptTurn 路径", async () => {
    const { runtime, steerWorker } = makeRuntime([
      { agentId: "agent-a", executionId: "exec-a" },
      { agentId: "agent-b", executionId: "exec-b" },
    ]);
    const record = makeRecord(runtime);
    const { port, spy } = makeDeciderPort(async () => undefined);
    const { host, debug } = makeHost(record, { port });
    const envelope = makeEnvelope({ text: "change the port to 9543" });

    const result = await new V4CommandExecutor(host).execute(envelope);

    expect(result).toEqual({ type: "inputAccepted", delivery: "startNow", inputId: "cmd-1" });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(steerWorker).not.toHaveBeenCalled();
    expect(mountedStartPromptTurn).toHaveBeenCalledTimes(1);
    expect(debug).toHaveBeenCalledWith(
      "Entry decider submit routed",
      expect.objectContaining({ fallbackReason: "decider_no_result", outcome: "main" }),
    );
  });

  it("取消失败/超时经入口返回领域错误，不启动主模型 turn 也不写回显", async () => {
    const { runtime, steerWorker, recordExternalUserPrompt } = makeRuntime([
      { agentId: "agent-a", executionId: "exec-a" },
    ]);
    steerWorker.mockResolvedValueOnce({
      status: "cancellationUnconfirmed",
      agentId: "agent-a",
      executionId: "exec-a",
      cancellation: { toolCallId: "call-slow", status: "unconfirmed", toolName: "Bash" },
    });
    const { host } = makeHost(makeRecord(runtime));
    const run = new V4CommandExecutor(host).execute(
      makeEnvelope({ text: "change the port", selectedWorkerId: "agent-a" }),
    );

    await expect(run).rejects.toMatchObject({
      reasonCode: "fault.command.steerWorkerCancellationUnconfirmed",
    });
    expect(steerWorker).toHaveBeenCalledTimes(1);
    expect(recordExternalUserPrompt).not.toHaveBeenCalled();
    expect(mountedStartPromptTurn).not.toHaveBeenCalled();
  });
});

function makeDeciderPort(
  decide: (request: EntryDeciderRequest) => Promise<EntryDeciderOutput | undefined> = async () =>
    undefined,
) {
  const spy = vi.fn(decide);
  const port: EntryDeciderPort = { decide: spy };
  return { port, spy };
}
