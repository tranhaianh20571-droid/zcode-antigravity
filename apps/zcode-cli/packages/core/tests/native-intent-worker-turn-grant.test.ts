import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createSessionId,
  type ExternalTurnExecutorPort,
  type ExternalTurnWorkerHost,
  type ModelCatalogEntry,
  type ModelSelection,
  type PermissionBrokerRequest,
  type PermissionBrokerResult,
  type SubagentPort,
} from "@zcode/contracts";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestModelFactory } from "./test-runtime-model.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { PermissionService } from "../src/permission/service.js";

const tempRuntimes: Array<{ beginShutdown: () => void }> = [];
afterEach(() => {
  for (const runtime of tempRuntimes.splice(0)) {
    try {
      runtime.beginShutdown();
    } catch {
      // 清理阶段忽略已关闭 runtime 异常
    }
  }
});

const AGY_SELECTION: ModelSelection = {
  providerId: "antigravity-profile-acct-turn",
  modelId: "gemini-3-pro",
};

function catalogEntry(providerId: string, modelId: string, apiType: string): ModelCatalogEntry {
  return {
    providerId,
    modelId,
    providerApiType: apiType,
    reasoningLevels: ["low", "high"],
    defaultReasoningLevel: "high",
    contextWindow: 200_000,
    current: false,
  } as ModelCatalogEntry;
}

function makeFakeSubagentPort() {
  let seq = 0;
  const launch = vi.fn(async (request: { description: string; prompt: string }) => {
    seq += 1;
    const agentId = `native_child_${seq}`;
    return {
      status: "async_launched" as const,
      isAsync: true,
      agentId,
      childSessionId: `child_sess_${seq}`,
      description: request.description,
      prompt: request.prompt,
      outputFile: `/tmp/${agentId}.md`,
      canReadOutputFile: false,
    };
  });
  const port = {
    launch,
    sendMessage: vi.fn(async () => ({ status: "success" as const, agentId: "x" })),
  } as unknown as SubagentPort;
  return { port, launch };
}

describe("Native 路径（Agent 工具 + permission-flow）：allowTurn 单轮派发授权", () => {
  function buildNativeRuntime(grantTurn: boolean) {
    const sessionId = createSessionId(
      `native-worker-turn-${grantTurn}-${Date.now()}-${Math.random()}`,
    );
    const workerPrompts: PermissionBrokerRequest[] = [];
    let mainStep = 0;
    let childRuns = 0;
    const agentInputs = [
      { subagent_type: "worker", role: "前端", description: "前端任务", prompt: "写前端" },
      { subagent_type: "worker", role: "后端", description: "后端任务", prompt: "写后端" },
      { subagent_type: "worker", role: "测试", description: "测试任务", prompt: "写测试" },
    ];

    const runtime = createTestAgentRuntime(
      sessionId,
      {
        mode: "build",
        governanceMode: "intent",
        workingDirectory: "/workspace/native-turn-grant",
        titleGeneration: { enabled: false },
        subagents: { alwaysBackground: false },
      },
      {
        eventStore: createTestSessionEventStore(),
        permissionBroker: {
          async requestPermission(request: PermissionBrokerRequest) {
            if (request.ruleId === "mode.intent.workerDispatch") {
              workerPrompts.push(request);
              return grantTurn && workerPrompts.length === 1
                ? { decision: "allow", grantTurnWorkerDispatch: true }
                : { decision: "allow" };
            }
            return { decision: "deny", reason: `unexpected prompt ${request.ruleId}` };
          },
        },
        modelFactory: createTestModelFactory({
          async generateText(_request, observation) {
            const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
            const isChild =
              (observation.invocationContext?.metadata as { querySource?: string } | undefined)
                ?.querySource === "subagent";
            if (isChild) {
              childRuns += 1;
              return { finishReason: "stop", text: "child done", usage };
            }
            // 严格串行模型步骤：上一个 Agent 结算并返回 tool result 后才发下一个 Agent 调用。
            const currentTurnDispatchCount = mainStep % 4;
            mainStep += 1;
            if (currentTurnDispatchCount < 3) {
              const idx = currentTurnDispatchCount;
              return {
                finishReason: "tool-calls",
                text: "",
                usage,
                toolCalls: [
                  {
                    id: `call_worker_${mainStep}`,
                    name: "Agent",
                    input: agentInputs[idx]!,
                  },
                ],
              };
            }
            return { finishReason: "stop", text: "turn done", usage };
          },
        }),
      },
    );
    tempRuntimes.push(runtime);
    return {
      runtime,
      workerPrompts,
      getChildRuns: () => childRuns,
    };
  }

  it("allowTurn 后同一 turn 内连续 3 次 Agent(worker) 只弹 1 次确认；turn 结束清零、下一轮重新确认", async () => {
    const { runtime, workerPrompts, getChildRuns } = buildNativeRuntime(true);

    const first = await runtime.executeTurn("一句话派发 3 个 Worker");
    expect(first.response).toBe("turn done");
    expect(getChildRuns()).toBe(3);
    expect(workerPrompts).toHaveLength(1);
    expect(workerPrompts[0]).toMatchObject({
      ruleId: "mode.intent.workerDispatch",
      approvalMode: "user-once",
      optionsPolicy: "worker-dispatch-turn-allow",
    });
    // turn 结束 finally 立即清零，绝不跨轮保留
    expect(runtime.isIntentWorkerDispatchAuthorized?.()).toBe(false);
    expect(
      (runtime as unknown as { intentWorkerDispatchAuthorized?: boolean })
        .intentWorkerDispatchAuthorized,
    ).toBe(false);

    // 下一轮未授权时 PermissionService 回到 ask（本轮布尔已清零，不再免审）：
    const decision = runtime.permissionService.checkPermission(
      {
        toolName: "Agent",
        input: { subagent_type: "worker", description: "next", prompt: "next" },
        riskLevel: "low",
        mode: runtime.getMode(),
        governanceMode: runtime.getGovernanceMode(),
        intentWorkerDispatchAuthorized: runtime.isIntentWorkerDispatchAuthorized?.() ?? false,
        runtimeScope: "main",
      },
      { intentSubagentAction: "worker_dispatch" },
    );
    expect(decision.decision).toBe("ask");
    expect(decision.ruleId).toBe("mode.intent.workerDispatch");
  });

  it("普通 allowOnce（grantTurnWorkerDispatch 缺省）不置本轮授权：3 次 Agent(worker) 弹 3 次确认", async () => {
    const { runtime, workerPrompts, getChildRuns } = buildNativeRuntime(false);
    await runtime.executeTurn("连续派发 3 个 Worker");
    expect(workerPrompts).toHaveLength(3);
    expect(getChildRuns()).toBe(3);
    expect(runtime.isIntentWorkerDispatchAuthorized?.()).toBe(false);
  });

  it("切治理模式（setExecutionState / updateConfig）与 clearIntentWorkerDispatch 同步清零，Native 下不可授予", async () => {
    const { runtime } = buildNativeRuntime(true);
    runtime.grantIntentWorkerDispatch?.();
    expect(runtime.isIntentWorkerDispatchAuthorized?.()).toBe(true);

    await runtime.setExecutionState({ governanceMode: "native", planEnabled: false });
    expect(runtime.isIntentWorkerDispatchAuthorized?.()).toBe(false);
    runtime.grantIntentWorkerDispatch?.();
    expect(runtime.isIntentWorkerDispatchAuthorized?.()).toBe(false);

    await runtime.setExecutionState({ governanceMode: "intent", planEnabled: true });
    runtime.grantIntentWorkerDispatch?.();
    expect(runtime.isIntentWorkerDispatchAuthorized?.()).toBe(true);
    runtime.updateConfig({ governanceMode: "native" });
    expect(runtime.isIntentWorkerDispatchAuthorized?.()).toBe(false);

    await runtime.setExecutionState({ governanceMode: "intent" });
    runtime.grantIntentWorkerDispatch?.();
    expect(runtime.isIntentWorkerDispatchAuthorized?.()).toBe(true);
    runtime.clearIntentWorkerDispatch?.();
    expect(runtime.isIntentWorkerDispatchAuthorized?.()).toBe(false);
  });
});

describe("Antigravity 外部 turn 真实生命周期：串行多次 zcode_worker_dispatch 与轮末/异常清零", () => {
  function buildExternalRuntime(
    executeScript: (input: {
      workers: ExternalTurnWorkerHost;
      callIndex: number;
    }) => Promise<{ response: string; stopReason?: string; toolCallCount?: number }>,
    brokerDecision: (index: number) => PermissionBrokerResult,
  ) {
    const sessionId = createSessionId(`ext-turn-grant-${Date.now()}-${Math.random()}`);
    const brokerRequests: PermissionBrokerRequest[] = [];
    const { port, launch } = makeFakeSubagentPort();
    const eventStore = createTestSessionEventStore();

    let turnCall = 0;
    const externalTurnExecutor = {
      supportsSelection: (selection: ModelSelection) =>
        selection.providerId === AGY_SELECTION.providerId,
      executeTurn: async (
        req: Parameters<NonNullable<ExternalTurnExecutorPort["executeTurn"]>>[0],
      ) => {
        turnCall += 1;
        const workers = req.host.workers;
        if (!workers) throw new Error("host.workers bridge missing");
        const result = await executeScript({
          workers,
          callIndex: turnCall,
        });
        return {
          response: result.response,
          stopReason: (result.stopReason ?? "end_turn") as never,
          toolCallCount: result.toolCallCount ?? 0,
        };
      },
    } as unknown as ExternalTurnExecutorPort;

    const runtime = createTestAgentRuntime(
      sessionId,
      {
        mode: "build",
        governanceMode: "intent",
        modelSelection: AGY_SELECTION,
        workingDirectory: "/workspace/external-turn-grant",
        experimentsDirectory: "/tmp/external-turn-grant-experiments",
        titleGeneration: { enabled: false },
        subagents: { alwaysBackground: false },
      },
      {
        eventStore,
        modelCatalogPort: {
          listModels: () => [
            catalogEntry(AGY_SELECTION.providerId, AGY_SELECTION.modelId, "antigravity-acp"),
            catalogEntry("native-a", "model-a", "anthropic-messages"),
            catalogEntry("native-b", "model-b", "anthropic-messages"),
          ],
        },
        externalTurnExecutor,
        permissionBroker: {
          async requestPermission(request: PermissionBrokerRequest) {
            brokerRequests.push(request);
            return brokerDecision(brokerRequests.length);
          },
        },
        subagentPort: port,
      },
    );
    tempRuntimes.push(runtime);
    return { runtime, brokerRequests, launch };
  }

  it("外部 turn 内模拟 agy 串行 5ms 间隔调用两次 zcode_worker_dispatch：allowTurn 只弹 1 次并全部启动，轮末清零，第二轮重新确认", async () => {
    let persistedAgentParts = 0;
    const { runtime, brokerRequests, launch } = buildExternalRuntime(
      async ({ workers, callIndex }) => {
        const r1 = await workers.dispatch({
          role: "前端",
          description: "改前端",
          prompt: "写前端组件",
          model: "native-a/model-a",
        });
        expect(r1.status).toBe("launched");
        // 模拟实机 agy.exe 第 1 次批准返回 5ms 后才发第 2 个调用
        await new Promise((resolve) => setTimeout(resolve, 5));
        if (callIndex === 1) {
          const r2 = await workers.dispatch({
            role: "后端",
            description: "改后端",
            prompt: "写后端接口",
            model: "native-b/model-b",
          });
          expect(r2.status).toBe("launched");
          expect(runtime.isIntentWorkerDispatchAuthorized?.()).toBe(true);
          return { response: "turn1 done", toolCallCount: 2 };
        }
        return { response: "turn2 done", toolCallCount: 1 };
      },
      () => ({ decision: "allow", grantTurnWorkerDispatch: true }),
    );
    const originalPersistPart = runtime.persistPart.bind(runtime);
    vi.spyOn(runtime, "persistPart").mockImplementation(async (part, trace) => {
      if (part.type === "tool" && part.tool === "Agent") persistedAgentParts += 1;
      return originalPersistPart(part, trace);
    });

    await runtime.executeTurn("前端用模型 A，后端用模型 B");
    expect(brokerRequests).toHaveLength(1);
    expect(launch).toHaveBeenCalledTimes(2);
    expect(runtime.isIntentWorkerDispatchAuthorized?.()).toBe(false);

    // 下一轮：脚本只 dispatch 1 次（callIndex=2），因轮末已清零所以再次弹卡
    await runtime.executeTurn("再来一个 Worker");
    expect(brokerRequests).toHaveLength(2);
    expect(launch).toHaveBeenCalledTimes(3);
    expect(runtime.isIntentWorkerDispatchAuthorized?.()).toBe(false);
    expect(persistedAgentParts).toBe(3);
  });

  it("外部 turn 抛错/中止时立即收回本轮派发授权，绝不泄漏到后续轮", async () => {
    const { runtime, brokerRequests } = buildExternalRuntime(
      async ({ workers, callIndex }) => {
        if (callIndex === 1) {
          await workers.dispatch({
            role: "前端",
            description: "d",
            prompt: "p",
            model: "native-a/model-a",
          });
          expect(runtime.isIntentWorkerDispatchAuthorized?.()).toBe(true);
          throw new Error("simulated ACP transport abort");
        }
        return { response: "ok", toolCallCount: 0 };
      },
      () => ({ decision: "allow", grantTurnWorkerDispatch: true }),
    );

    const error = await runtime.executeTurn("触发异常").catch((caught: unknown) => caught);
    const messages: string[] = [];
    let cursor: unknown = error;
    while (cursor && typeof cursor === "object") {
      messages.push(String((cursor as { message?: unknown }).message ?? ""));
      cursor = (cursor as { cause?: unknown }).cause;
    }
    expect(messages.join(" | ")).toContain("simulated ACP transport abort");
    expect(runtime.isIntentWorkerDispatchAuthorized?.()).toBe(false);
    expect(runtime.isIntentCommandRunAuthorized?.()).toBe(false);
    expect(brokerRequests).toHaveLength(1);
  });

  it("PermissionService：项目 deny / ask 规则优先于 intentWorkerDispatchAuthorized（Native 同源规则顺序）", () => {
    const service = new PermissionService();
    const context = {
      toolName: "Agent",
      input: { subagent_type: "worker", description: "d", prompt: "p" },
      riskLevel: "low" as const,
      mode: "build" as const,
      governanceMode: "intent" as const,
      intentWorkerDispatchAuthorized: true,
      runtimeScope: "main" as const,
    };
    const capability = { intentSubagentAction: "worker_dispatch" as const };
    const denyRules = { version: 1 as const, deny: [{ toolName: "Agent" }] };
    const askRules = { version: 1 as const, ask: [{ toolName: "Agent" }] };

    expect(service.checkPermission(context, capability, denyRules)).toMatchObject({
      decision: "deny",
      ruleId: "rule.project.deny",
    });
    expect(service.checkPermission(context, capability, askRules)).toMatchObject({
      decision: "ask",
      ruleId: "rule.project.ask",
      reasonCode: "projectAsk",
    });
  });
});
