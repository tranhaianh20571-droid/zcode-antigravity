// Ticket 05 Pass 5A-2：入口单次 Decider 路由器单测（幂等、回落、目标变化、5A-1 steerWorker 复用）。
import { describe, expect, it, vi } from "vitest";
import type {
  EntryDeciderOutput,
  EntryDeciderPort,
  EntryDeciderRequest,
  SubagentSteerWorkerResult,
  TraceContext,
  TurnInputIntentMetadata,
} from "@zcode/contracts";
import { EntrySubmitRouter } from "../src/zcode-protocol-v4/entry-decider/router.js";
import type {
  V4EntrySubmitRoutingInput,
  V4SessionRecordView,
} from "../src/zcode-protocol-v4/commands/types.js";

const TRACE = { traceId: "trace-1", sessionId: "s-1" } as TraceContext;
const INTENT = {
  sourceCommandId: "cmd-1",
  text: "change the port to 9543",
} as TurnInputIntentMetadata;

interface WorkerFixture {
  agentId: string;
  executionId: string;
  description?: string;
}

function makeRuntime(options: {
  workers?: WorkerFixture[];
  getWorkers?: () => WorkerFixture[];
  steerResult?: SubagentSteerWorkerResult | (() => Promise<SubagentSteerWorkerResult>);
}) {
  const workers = options.workers ?? [
    { agentId: "agent-a", executionId: "exec-a", description: "update settings" },
    { agentId: "agent-b", executionId: "exec-b", description: "fix cli" },
  ];
  const steerWorker = vi.fn(
    async (input: {
      agentId: string;
      executionId: string;
      message: string;
      commandId?: string;
    }): Promise<SubagentSteerWorkerResult> => {
      if (typeof options.steerResult === "function") return await options.steerResult();
      if (options.steerResult) return options.steerResult;
      return {
        status: "accepted",
        agentId: input.agentId,
        executionId: input.executionId,
        messageId: `steer_${input.commandId}`,
        delivery: "steered",
      };
    },
  );
  const recordExternalUserPrompt = vi.fn(async () => "msg-1");
  return {
    runtime: {
      listRunningWorkerSnapshots: vi.fn(() => options.getWorkers?.() ?? workers),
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

function routingInput(
  record: V4SessionRecordView,
  overrides: Partial<V4EntrySubmitRoutingInput> = {},
): V4EntrySubmitRoutingInput {
  return {
    record,
    commandId: "cmd-1",
    text: "change the port to 9543",
    entry: "user_submit",
    hasAttachmentsOrContext: false,
    intent: INTENT,
    ...overrides,
  };
}

function makePort(
  decide: (request: EntryDeciderRequest) => Promise<EntryDeciderOutput | undefined>,
) {
  const spy = vi.fn(decide);
  const port: EntryDeciderPort = { decide: spy };
  return { port, spy };
}

function debugLogger() {
  const debug = vi.fn();
  return { debug, warn: vi.fn() };
}

describe("EntrySubmitRouter 门控与 0 次调用", () => {
  it("普通文本、只读核对、急停、工具循环：Decider 调用 0 次", async () => {
    const { runtime, steerWorker } = makeRuntime({ workers: [] });
    const record = makeRecord(runtime);
    const { port, spy } = makePort(async () => ({
      target: { kind: "worker", agentId: "agent-a" },
      intent: "correction",
      confidence: 0.99,
    }));
    const router = new EntrySubmitRouter({
      resolvePort: () => port,
      hasPendingInteractions: () => false,
    });

    const ordinary = await router.route(
      routingInput(record, { commandId: "cmd-ordinary", text: "what does this do?" }),
    );
    expect(ordinary).toEqual({ kind: "main", reason: "no_running_workers" });

    const readonlyRecord = makeRecord(runtime, { readOnlyVerify: true });
    const readonly = await router.route(
      routingInput(readonlyRecord, { commandId: "cmd-readonly", text: "change the port" }),
    );
    expect(readonly).toEqual({ kind: "main", reason: "read_only_verify" });

    const stop = await router.route(routingInput(record, { commandId: "cmd-stop", text: "急停" }));
    expect(stop).toEqual({ kind: "main", reason: "stop_or_emergency" });

    const toolLoop = await router.route(
      routingInput(record, { commandId: "cmd-tool", entry: "tool_loop" }),
    );
    expect(toolLoop).toEqual({ kind: "main", reason: "not_user_submit" });

    expect(spy).not.toHaveBeenCalled();
    expect(steerWorker).not.toHaveBeenCalled();
  });

  it("明确目标用户选中 Worker：0 次 Decider，直接走 5A-1 steerWorker 并写 controlOnly 回显", async () => {
    const { runtime, steerWorker, recordExternalUserPrompt } = makeRuntime({});
    const record = makeRecord(runtime);
    const { port, spy } = makePort(async () => undefined);
    const logger = debugLogger();
    const router = new EntrySubmitRouter({
      resolvePort: () => port,
      hasPendingInteractions: () => false,
      logger,
    });

    const outcome = await router.route(
      routingInput(record, {
        commandId: "cmd-selected",
        selectedWorkerId: "agent-b",
        text: "switch to port 9543",
        intent: { ...INTENT, sourceCommandId: "cmd-selected" } as TurnInputIntentMetadata,
      }),
    );

    expect(outcome).toEqual({
      kind: "steeredWorker",
      agentId: "agent-b",
      executionId: "exec-b",
      messageId: "msg-1",
      delivery: "steered",
    });
    expect(spy).not.toHaveBeenCalled();
    expect(steerWorker).toHaveBeenCalledTimes(1);
    expect(steerWorker).toHaveBeenCalledWith({
      agentId: "agent-b",
      executionId: "exec-b",
      message: "switch to port 9543",
      commandId: "cmd-selected",
      traceContext: TRACE,
    });
    expect(recordExternalUserPrompt).toHaveBeenCalledTimes(1);
    expect(recordExternalUserPrompt).toHaveBeenCalledWith("switch to port 9543", {
      intent: { ...INTENT, sourceCommandId: "cmd-selected" },
      traceContext: TRACE,
    });
  });

  it("歧义输入恰好调用 1 次；同 commandId 重放 0 次新增调用且不重复投递", async () => {
    const { runtime, steerWorker, recordExternalUserPrompt } = makeRuntime({});
    const record = makeRecord(runtime);
    const { port, spy } = makePort(async (request) => {
      expect(request.commandId).toBe("cmd-ambiguous");
      expect(request.facts.runningWorkers.map((worker) => worker.agentId)).toEqual([
        "agent-a",
        "agent-b",
      ]);
      return {
        target: { kind: "worker", agentId: "agent-a" },
        intent: "correction",
        confidence: 0.91,
        rationale: "user corrects the running settings worker",
      };
    });
    const logger = debugLogger();
    const router = new EntrySubmitRouter({
      resolvePort: () => port,
      hasPendingInteractions: () => false,
      logger,
    });

    const input = routingInput(record, { commandId: "cmd-ambiguous" });
    const first = await router.route(input);
    const replay = await router.route({ ...input });

    expect(first).toEqual({
      kind: "steeredWorker",
      agentId: "agent-a",
      executionId: "exec-a",
      messageId: "msg-1",
      delivery: "steered",
    });
    expect(replay).toEqual(first);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(steerWorker).toHaveBeenCalledTimes(1);
    expect(recordExternalUserPrompt).toHaveBeenCalledTimes(1);
    expect(logger.debug).toHaveBeenCalledWith(
      "Entry decider submit routed",
      expect.objectContaining({
        deciderCalled: true,
        confidence: 0.91,
        deciderIntent: "correction",
        outcome: "steeredWorker",
      }),
    );
  });
});

describe("EntrySubmitRouter 安全回落主模型", () => {
  it.each([
    ["超时/无结果（undefined）", async () => undefined],
    [
      "端口抛错",
      async () => {
        throw new Error("decider offline");
      },
    ],
  ] as const)("%s → main decider_no_result，并记录 debug 回落原因", async (_label, decide) => {
    const { runtime, steerWorker } = makeRuntime({});
    const record = makeRecord(runtime);
    const { port } = makePort(decide as EntryDeciderPort["decide"]);
    const logger = debugLogger();
    const router = new EntrySubmitRouter({
      resolvePort: () => port,
      hasPendingInteractions: () => false,
      logger,
    });

    const outcome = await router.route(routingInput(record, { commandId: "cmd-fallback" }));
    expect(outcome).toEqual({ kind: "main", reason: "decider_no_result" });
    expect(steerWorker).not.toHaveBeenCalled();
    expect(logger.debug).toHaveBeenCalledWith(
      "Entry decider submit routed",
      expect.objectContaining({
        deciderCalled: true,
        fallbackReason: "decider_no_result",
        outcome: "main",
      }),
    );
  });

  it("低置信（默认阈值 0.75 可配置）→ main decider_low_confidence，不投递", async () => {
    const { runtime, steerWorker } = makeRuntime({});
    const record = makeRecord(runtime);
    const { port } = makePort(async () => ({
      target: { kind: "worker", agentId: "agent-a" },
      intent: "execute",
      confidence: 0.74,
    }));
    const router = new EntrySubmitRouter({
      resolvePort: () => port,
      hasPendingInteractions: () => false,
    });

    const low = await router.route(routingInput(record, { commandId: "cmd-low" }));
    expect(low).toEqual({ kind: "main", reason: "decider_low_confidence" });
    expect(steerWorker).not.toHaveBeenCalled();

    const strictRecord = makeRecord(runtime, {
      entryDecider: {
        enabled: true,
        providerId: "provider-a",
        model: "decider-model",
        confidenceThreshold: 0.95,
      },
    });
    const strict = await new EntrySubmitRouter({
      resolvePort: () =>
        makePort(async () => ({
          target: { kind: "worker", agentId: "agent-a" },
          intent: "execute",
          confidence: 0.9,
        })).port,
      hasPendingInteractions: () => false,
    }).route(routingInput(strictRecord, { commandId: "cmd-strict" }));
    expect(strict).toEqual({ kind: "main", reason: "decider_low_confidence" });
  });

  it("intent=reference / 目标不存在 → main，不投递", async () => {
    const { runtime, steerWorker } = makeRuntime({});
    const record = makeRecord(runtime);
    const reference = await new EntrySubmitRouter({
      resolvePort: () =>
        makePort(async () => ({
          target: { kind: "worker", agentId: "agent-a" },
          intent: "reference",
          confidence: 0.99,
        })).port,
      hasPendingInteractions: () => false,
    }).route(routingInput(record, { commandId: "cmd-reference" }));
    expect(reference).toEqual({ kind: "main", reason: "decider_reference_intent" });

    const unknown = await new EntrySubmitRouter({
      resolvePort: () =>
        makePort(async () => ({
          target: { kind: "worker", agentId: "agent-unknown" },
          intent: "execute",
          confidence: 0.99,
        })).port,
      hasPendingInteractions: () => false,
    }).route(routingInput(record, { commandId: "cmd-unknown" }));
    expect(unknown).toEqual({ kind: "main", reason: "decider_target_unknown" });
    expect(steerWorker).not.toHaveBeenCalled();
  });

  it("决策期间新出现的审批阻止直达投递", async () => {
    const { runtime, steerWorker } = makeRuntime({});
    let pending = false;
    const { port } = makePort(async () => {
      pending = true;
      return { target: { kind: "worker", agentId: "agent-a" }, intent: "execute", confidence: 1 };
    });
    const router = new EntrySubmitRouter({
      resolvePort: () => port,
      hasPendingInteractions: () => pending,
    });
    expect(await router.route(routingInput(makeRecord(runtime)))).toEqual({
      kind: "main",
      reason: "pending_interaction",
    });
    expect(steerWorker).not.toHaveBeenCalled();
  });

  it("决策后目标已结束或代次变化 → main decider_target_changed，不猜投 Worker", async () => {
    let workers: WorkerFixture[] = [
      { agentId: "agent-a", executionId: "exec-old" },
      { agentId: "agent-b", executionId: "exec-b" },
    ];
    const { runtime, steerWorker } = makeRuntime({ getWorkers: () => workers });
    const record = makeRecord(runtime);
    const { port } = makePort(async () => {
      // 决策返回前 Worker 已换新代次：复核发现 executionId 已变化。
      workers = [
        { agentId: "agent-a", executionId: "exec-new" },
        { agentId: "agent-b", executionId: "exec-b" },
      ];
      return {
        target: { kind: "worker", agentId: "agent-a" },
        intent: "correction",
        confidence: 0.99,
      };
    });
    const logger = debugLogger();
    const router = new EntrySubmitRouter({
      resolvePort: () => port,
      hasPendingInteractions: () => false,
      logger,
    });

    const outcome = await router.route(routingInput(record, { commandId: "cmd-stale" }));
    expect(outcome).toEqual({ kind: "main", reason: "decider_target_changed" });
    expect(steerWorker).not.toHaveBeenCalled();
    expect(logger.debug).toHaveBeenCalledWith(
      "Entry decider submit routed",
      expect.objectContaining({ fallbackReason: "decider_target_changed", outcome: "main" }),
    );
  });

  it("高置信路由走 steerWorker；steer 返回 staleGeneration → 回落主模型且不重复投递", async () => {
    const { runtime, steerWorker, recordExternalUserPrompt } = makeRuntime({
      steerResult: {
        status: "staleGeneration",
        agentId: "agent-a",
        executionId: "exec-old",
      },
    });
    const record = makeRecord(runtime);
    const { port } = makePort(async () => ({
      target: { kind: "worker", agentId: "agent-a" },
      intent: "correction",
      confidence: 0.95,
    }));
    const logger = debugLogger();
    const router = new EntrySubmitRouter({
      resolvePort: () => port,
      hasPendingInteractions: () => false,
      logger,
    });

    const outcome = await router.route(routingInput(record, { commandId: "cmd-gen" }));
    expect(outcome).toEqual({ kind: "main", reason: "steer_staleGeneration" });
    expect(steerWorker).toHaveBeenCalledTimes(1);
    expect(steerWorker).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: "agent-a", executionId: "exec-a" }),
    );
    expect(recordExternalUserPrompt).not.toHaveBeenCalled();
    expect(logger.debug).toHaveBeenCalledWith(
      "Entry decider submit routed",
      expect.objectContaining({
        fallbackReason: "steer_staleGeneration",
        outcome: "main",
        steerStatus: "staleGeneration",
      }),
    );
  });

  it("steerWorker 取消失败/超时 → workerStopping，不回落主模型也不写回显", async () => {
    const { runtime, steerWorker, recordExternalUserPrompt } = makeRuntime({
      steerResult: {
        status: "cancellationUnconfirmed",
        agentId: "agent-a",
        executionId: "exec-a",
        cancellation: { toolCallId: "call-slow", status: "unconfirmed", toolName: "Bash" },
      },
    });
    const record = makeRecord(runtime);
    const logger = debugLogger();
    const router = new EntrySubmitRouter({
      resolvePort: () => undefined,
      hasPendingInteractions: () => false,
      logger,
    });

    const outcome = await router.route(
      routingInput(record, {
        commandId: "cmd-unconfirmed",
        selectedWorkerId: "agent-a",
        text: "switch to port 9543",
      }),
    );

    expect(outcome).toEqual({
      kind: "workerStopping",
      agentId: "agent-a",
      executionId: "exec-a",
      reason: "cancellationUnconfirmed",
    });
    expect(steerWorker).toHaveBeenCalledTimes(1);
    expect(recordExternalUserPrompt).not.toHaveBeenCalled();
    expect(logger.debug).toHaveBeenCalledWith(
      "Entry decider submit routed",
      expect.objectContaining({
        outcome: "workerStopping",
        steerStatus: "cancellationUnconfirmed",
      }),
    );
  });
});
