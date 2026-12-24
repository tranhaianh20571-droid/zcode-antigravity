import { describe, expect, it, vi } from "vitest";
import {
  SessionEventType,
  createRootTraceContext,
  createSessionId,
  type Model,
  type ModelCatalogEntry,
  type ModelSelection,
  type PermissionBrokerRequest,
  type PermissionBrokerResult,
} from "@zcode/contracts";
import { PermissionService } from "../src/permission/service.js";
import { createBuiltInWorkerAgentProfile } from "../src/subagent/profile.js";
import { agentToolEntry } from "../src/tool/handlers/agent.js";
import { sendMessageToolEntry } from "../src/tool/handlers/send-message.js";
import { createExternalTurnWorkerHost } from "../src/runtime/methods/external-turn-workers.js";
import { generateTitleCandidate } from "../src/runtime/methods/title-generation-sidecar.js";
import {
  previewSubagentWorkerModel,
  resolveWorkerModelSelection,
} from "../src/runtime/helpers/subagent-selection.js";
import { isExternalTurnModelSelection } from "../src/runtime/model-selection.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createTestRuntimeModel } from "./test-runtime-model.js";

const AGY_SELECTION: ModelSelection = {
  providerId: "antigravity-profile-acct-a",
  modelId: "gemini-3-pro",
  options: { reasoningLevel: "high" },
};

function agyCatalogEntry(
  providerId: string,
  modelId: string,
  overrides: Partial<ModelCatalogEntry> = {},
): ModelCatalogEntry {
  return {
    providerId,
    modelId,
    providerApiType: "antigravity-acp",
    reasoningLevels: ["low", "medium", "high"],
    defaultReasoningLevel: "high",
    contextWindow: 1_000_000,
    current: false,
    ...overrides,
  };
}

function nativeCatalogEntry(
  providerId: string,
  modelId: string,
  overrides: Partial<ModelCatalogEntry> = {},
): ModelCatalogEntry {
  return {
    providerId,
    modelId,
    providerApiType: "anthropic-messages",
    reasoningLevels: ["low", "high"],
    defaultReasoningLevel: "high",
    contextWindow: 200_000,
    current: false,
    ...overrides,
  };
}

describe("A: 外部执行器选型不触碰 AI SDK createRuntimeModel", () => {
  it("isExternalTurnModelSelection 综合 providerId、supportsSelection 与目录 providerApiType 判定", () => {
    const runtime = {
      externalTurnExecutor: {
        supportsSelection: (s: ModelSelection) => s.providerId === "executor-only-account",
      },
      modelCatalogPort: {
        listModels: () => [
          agyCatalogEntry("catalog-only-account", "m", {
            providerApiType: undefined,
          }),
        ],
      },
    };
    expect(isExternalTurnModelSelection(runtime, { ...AGY_SELECTION })).toBe(true);
    expect(
      isExternalTurnModelSelection(runtime, { providerId: "executor-only-account", modelId: "m" }),
    ).toBe(true);
    expect(
      isExternalTurnModelSelection(runtime, { providerId: "native-a", modelId: "model-a" }),
    ).toBe(false);
    expect(
      isExternalTurnModelSelection(
        {
          ...runtime,
          modelCatalogPort: {
            listModels: () => [agyCatalogEntry("custom-acp-account", "m")],
          },
        },
        { providerId: "custom-acp-account", modelId: "m" },
      ),
    ).toBe(true);
  });

  it("emitModelSelected 对外部执行器选型读目录 contextWindow，不调用 modelFactory 并发出 ModelSelected", async () => {
    const sessionId = createSessionId("emit-antigravity-model-selected");
    const eventStore = createTestSessionEventStore();
    const modelFactory = vi.fn(() => {
      throw new Error("Antigravity ACP Provider 不能通过 AI SDK model factory 执行");
    });
    const runtime = createTestAgentRuntime(
      sessionId,
      { modelSelection: AGY_SELECTION, titleGeneration: { enabled: false } },
      {
        eventStore,
        modelFactory,
        modelCatalogPort: {
          listModels: () => [
            agyCatalogEntry(AGY_SELECTION.providerId, AGY_SELECTION.modelId, {
              contextWindow: 1_048_576,
            }),
          ],
        },
        externalTurnExecutor: {
          supportsSelection: (s: ModelSelection) => s.providerId === AGY_SELECTION.providerId,
        } as never,
      },
    );

    await runtime.emitModelSelected({
      modelSelection: AGY_SELECTION,
      effectiveReasoningLevel: "high",
      previousModelSelection: {
        providerId: "antigravity-profile-acct-b",
        modelId: "gemini-3-pro",
        options: { reasoningLevel: "high" },
      },
      supportedThoughtLevels: ["low", "medium", "high"],
      traceContext: createRootTraceContext({ sessionId }),
    });

    expect(modelFactory).not.toHaveBeenCalled();
    const events = (await eventStore.getEvents(sessionId)).filter(
      (event) => event.type === SessionEventType.ModelSelected,
    );
    expect(events).toHaveLength(1);
    expect(events[0]!.payload).toMatchObject({
      contextWindow: 1_048_576,
      modelSelection: AGY_SELECTION,
      effectiveReasoningLevel: "high",
    });
  });

  it("emitModelSelected 目录缺席/未命中时 contextWindow 回退 null；传 options.model 时优先用 model", async () => {
    const sessionId = createSessionId("emit-antigravity-no-catalog");
    const eventStore = createTestSessionEventStore();
    const modelFactory = vi.fn(() => {
      throw new Error("should not call modelFactory");
    });
    const runtime = createTestAgentRuntime(
      sessionId,
      { modelSelection: AGY_SELECTION, titleGeneration: { enabled: false } },
      { eventStore, modelFactory },
    );

    await runtime.emitModelSelected({
      modelSelection: AGY_SELECTION,
      traceContext: createRootTraceContext({ sessionId }),
    });

    const explicitModel: Model = createTestRuntimeModel({
      contextWindow: 777_777,
      generateText: async () => {
        throw new Error("not executed");
      },
    });
    await runtime.emitModelSelected({
      modelSelection: AGY_SELECTION,
      model: explicitModel,
      traceContext: createRootTraceContext({ sessionId }),
    });

    expect(modelFactory).not.toHaveBeenCalled();
    const events = (await eventStore.getEvents(sessionId)).filter(
      (event) => event.type === SessionEventType.ModelSelected,
    );
    expect(
      events.map((event) => (event.payload as { contextWindow: number | null }).contextWindow),
    ).toEqual([null, 777_777]);
  });

  it("getContextComposition 对外部执行器选型在无 request composition 时返回 null 而不抛错", async () => {
    const sessionId = createSessionId("context-composition-antigravity");
    const modelFactory = vi.fn(() => {
      throw new Error("Antigravity ACP Provider 不能通过 AI SDK model factory 执行");
    });
    const runtime = createTestAgentRuntime(
      sessionId,
      { modelSelection: AGY_SELECTION, titleGeneration: { enabled: false } },
      { eventStore: createTestSessionEventStore(), modelFactory },
    );

    await expect(runtime.getContextComposition()).resolves.toBeNull();
    await expect(
      runtime.getContextComposition({ modelSelection: AGY_SELECTION }),
    ).resolves.toBeNull();
    expect(modelFactory).not.toHaveBeenCalled();
    await runtime.beginShutdown();
  });

  it("generateTitleCandidate 对外部执行器选型直接返回 null 且不创建 AI SDK model / ModelRequest", async () => {
    const sessionId = createSessionId("title-sidecar-antigravity");
    const eventStore = createTestSessionEventStore();
    const modelFactory = vi.fn(() => {
      throw new Error("Antigravity ACP Provider 不能通过 AI SDK model factory 执行");
    });
    const runtime = createTestAgentRuntime(
      sessionId,
      { modelSelection: AGY_SELECTION },
      { eventStore, modelFactory },
    );

    const candidate = await generateTitleCandidate.call(
      runtime as unknown as AgentRuntimeInternal,
      "帮我重构登录模块",
      {
        querySource: "session_title",
        traceContext: createRootTraceContext({ sessionId }),
      },
    );

    expect(candidate).toBeNull();
    expect(modelFactory).not.toHaveBeenCalled();
    const events = await eventStore.getEvents(sessionId);
    expect(events.some((event) => event.type === SessionEventType.ModelRequest)).toBe(false);
    await runtime.beginShutdown();
  });
});

describe("C: Worker 显式模型未命中不泄露 Antigravity 候选且不指引错误工具", () => {
  const catalog = [
    agyCatalogEntry(AGY_SELECTION.providerId, AGY_SELECTION.modelId, { current: true }),
    agyCatalogEntry("custom-acp", "other-model"),
    nativeCatalogEntry("native-a", "model-a", { contextWindow: 200_000 }),
    nativeCatalogEntry("native-b", "model-b"),
    nativeCatalogEntry("disabled-native", "model-x", { disabledReason: "missing key" }),
  ];
  const catalogPort = { listModels: () => catalog };

  it("resolveWorkerModelSelection 未命中候选只列原生模型（含 providerApiType 识别的非 antigravity 前缀 ACP）", () => {
    let error: Error | undefined;
    try {
      resolveWorkerModelSelection({
        explicitModel: "does-not-exist",
        catalog: catalogPort,
      });
    } catch (cause) {
      error = cause as Error;
    }
    expect(error).toBeDefined();
    expect(error!.message).toContain("native-a/model-a");
    expect(error!.message).toContain("native-b/model-b");
    expect(error!.message).not.toContain("antigravity-profile-acct-a");
    expect(error!.message).not.toContain("gemini-3-pro");
    expect(error!.message).not.toContain("custom-acp");
    expect(error!.message).not.toContain("other-model");
    // 禁用原生条目照旧不进 not_found 可用清单。
    expect(error!.message).not.toContain("disabled-native/model-x");
  });

  it("父会话为 Antigravity 时裸原生模型名不再被误判为 other_provider", () => {
    const result = resolveWorkerModelSelection({
      explicitModel: "model-a",
      baseSelection: AGY_SELECTION,
      catalog: catalogPort,
    });
    expect(result.selection.providerId).toBe("native-a");
    expect(result.selection.modelId).toBe("model-a");
  });

  it("显式点名目录内 Antigravity 模型仍走专属拒绝文案与原生候选", () => {
    const preview = previewSubagentWorkerModel({
      agentType: "worker",
      explicitModel: "custom-acp/other-model",
      catalog: catalogPort,
    });
    expect(preview.ok).toBe(false);
    if (!preview.ok) {
      expect(preview.message).toContain(
        "Antigravity ACP models cannot run as Zeno execution Workers",
      );
      expect(preview.message).toContain("native-a/model-a");
    }
  });

  it("zcode_worker_dispatch 模型未命中文案指引 zcode_list_worker_models 且不弹确认框", async () => {
    const brokerRequests: PermissionBrokerRequest[] = [];
    const launch = vi.fn();
    const workerProfile = createBuiltInWorkerAgentProfile({ inheritParentModel: true });
    const runtime = {
      sessionId: createSessionId("ext-worker-model-miss"),
      workingDirectory: "/workspace/project",
      workspaceRoot: "/workspace/project",
      config: { mode: "build", permissionTimeoutMs: 5_000, subagents: { enabled: true } },
      permissionService: new PermissionService(),
      permissionBroker: {
        requestPermission(request: PermissionBrokerRequest) {
          brokerRequests.push(request);
          return Promise.resolve({ decision: "allow" } as PermissionBrokerResult);
        },
      },
      registry: {
        get: (name: string) =>
          name === "Agent"
            ? agentToolEntry
            : name === "SendMessage"
              ? sendMessageToolEntry
              : undefined,
      },
      subagentPort: { launch, sendMessage: vi.fn() },
      modelCatalogPort: catalogPort,
      externalTurnExecutor: {
        supportsSelection: (s: ModelSelection) => s.providerId === AGY_SELECTION.providerId,
      },
      getAgentDefinitions: () => ({ activeAgents: [workerProfile] }),
      getSessionModelSelection: () => AGY_SELECTION,
      getGovernanceMode: () => "intent",
      getMode: () => "build",
      getPlanEnabled: () => true,
      logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
    } as unknown as AgentRuntimeInternal;

    const host = createExternalTurnWorkerHost(runtime, {
      traceContext: { traceId: "trace-miss", spanId: "span-miss" } as never,
      events: [],
      ensureAssistantMessage: async () => "msg_1" as never,
    });
    const result = await host.dispatch({
      role: "后端专家",
      description: "改接口",
      prompt: "修改接口",
      model: "missing/model",
    });

    expect(result.status).toBe("invalid_request");
    expect(result.message).toContain("call zcode_list_worker_models");
    expect(result.message).not.toContain("ListModels");
    expect(result.message).not.toContain("antigravity-profile-acct-a/");
    expect(result.message).not.toContain("custom-acp/");
    expect(result.message).toContain("native-a/model-a");
    expect(brokerRequests).toHaveLength(0);
    expect(launch).not.toHaveBeenCalled();
  });
});
