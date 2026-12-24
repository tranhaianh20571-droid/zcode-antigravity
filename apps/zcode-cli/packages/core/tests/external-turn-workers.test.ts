import { describe, expect, it, vi } from "vitest";
import {
  SessionEventType,
  createSessionId,
  type MessageId,
  type ModelCatalogEntry,
  type ModelSelection,
  type PermissionBrokerRequest,
  type PermissionBrokerResult,
  type SessionEvent,
} from "@zcode/contracts";
import { PermissionService } from "../src/permission/service.js";
import {
  createBuiltInExploreAgentProfile,
  createBuiltInWorkerAgentProfile,
} from "../src/subagent/profile.js";
import { agentToolEntry } from "../src/tool/handlers/agent.js";
import { sendMessageToolEntry } from "../src/tool/handlers/send-message.js";
import {
  EXTERNAL_WORKER_WAKE_MAX_BYTES,
  formatExternalBackgroundWakePrompt,
} from "../src/runtime/helpers/external-wake-prompt.js";
import {
  WORKER_MODELS_LIST_MAX_BYTES,
  WORKER_STATUS_TARGET_MAX_BYTES,
  createExternalTurnWorkerHost,
} from "../src/runtime/methods/external-turn-workers.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";

const SESSION_ID = createSessionId("sess-external-workers");
const NATIVE_SELECTION: ModelSelection = {
  providerId: "native-a",
  modelId: "model-a",
  options: { reasoningLevel: "high" },
};
const AGY_SELECTION: ModelSelection = {
  providerId: "antigravity-profile-acct-a",
  modelId: "gemini-3-pro",
  options: { reasoningLevel: "high" },
};

function catalogEntry(
  providerId: string,
  modelId: string,
  overrides: Partial<ModelCatalogEntry> = {},
): ModelCatalogEntry {
  return {
    providerId,
    modelId,
    providerApiType: providerId.startsWith("antigravity-")
      ? "antigravity-acp"
      : "anthropic-messages",
    reasoningLevels: ["low", "high"],
    defaultReasoningLevel: "high",
    current: false,
    ...overrides,
  } as ModelCatalogEntry;
}

interface FakeTask {
  agentId: string;
  type: string;
  agentType: string;
  description: string;
  status: string;
  parked?: boolean;
  startedAt: Date;
  completedAt?: Date;
  error?: string;
  output?: unknown;
  isBackgrounded?: boolean;
}

interface FakeRuntimeOptions {
  governanceMode?: "native" | "intent";
  parentSelection?: ModelSelection;
  catalog?: ModelCatalogEntry[];
  workerDefaultSelection?: ModelSelection;
  brokerDecision?: (request: PermissionBrokerRequest) => PermissionBrokerResult;
  sessionPermission?: unknown;
}

function createFakeRuntime(options: FakeRuntimeOptions = {}) {
  const governanceMode = options.governanceMode ?? "intent";
  const brokerRequests: PermissionBrokerRequest[] = [];
  const persistedParts: Array<Record<string, unknown>> = [];
  const appendedEvents: SessionEvent[] = [];
  const tasks = new Map<string, FakeTask>();
  const launch = vi.fn(async (request: Record<string, unknown>) => {
    const agentId = `agent_${tasks.size + 1}`;
    const childSessionId = `subagent_${agentId}`;
    const task: FakeTask = {
      agentId,
      type: "local_agent",
      agentType: String(request.agentType ?? "worker"),
      description: String(request.description ?? ""),
      status: "running",
      startedAt: new Date(),
      isBackgrounded: true,
    };
    tasks.set(agentId, task);
    return {
      status: "async_launched" as const,
      isAsync: true,
      agentId,
      childSessionId,
      description: String(request.description ?? ""),
      prompt: String(request.prompt ?? ""),
      outputFile: `/tmp/workers/${agentId}/output.md`,
      canReadOutputFile: false,
    };
  });
  const sendMessage = vi.fn(async (input: { to: string; message: string }) => ({
    status: "success" as const,
    agentId: input.to,
    delivery: "queued",
    message: `Delivered to ${input.to}`,
  }));

  const workerProfile = createBuiltInWorkerAgentProfile(
    options.workerDefaultSelection
      ? { modelSelection: options.workerDefaultSelection, inheritParentModel: false }
      : { inheritParentModel: true },
  );
  const exploreProfile = createBuiltInExploreAgentProfile();

  const permissionService = new PermissionService();
  const runtime = {
    sessionId: SESSION_ID,
    workingDirectory: "/workspace/project",
    workspaceRoot: "/workspace/project",
    experimentsDirectory: "/tmp/experiments",
    config: {
      mode: "build",
      permissionTimeoutMs: 5_000,
      subagents: { enabled: true },
    },
    permissionService,
    permissionBroker: {
      requestPermission(request: PermissionBrokerRequest) {
        brokerRequests.push(request);
        const result = options.brokerDecision
          ? options.brokerDecision(request)
          : ({ decision: "allow" } as PermissionBrokerResult);
        const promise = Promise.resolve(result) as Promise<PermissionBrokerResult> & {
          registered?: Promise<void>;
        };
        promise.registered = Promise.resolve();
        return promise;
      },
    },
    registry: {
      get(name: string) {
        if (name === "Agent") return agentToolEntry;
        if (name === "SendMessage") return sendMessageToolEntry;
        return undefined;
      },
    },
    subagentPort: {
      launch,
      sendMessage,
      getTask: async (agentId: string) => tasks.get(agentId),
    },
    runtimeTaskRegistry: {
      all: () => Object.fromEntries(tasks.entries()),
      get: (agentId: string) => tasks.get(agentId),
    },
    modelCatalogPort: {
      listModels: () =>
        options.catalog ?? [
          catalogEntry("antigravity-profile-acct-a", "gemini-3-pro"),
          catalogEntry("native-a", "model-a"),
          catalogEntry("native-b", "model-b"),
          catalogEntry("disabled-native", "model-x", { disabledReason: "missing key" }),
          catalogEntry("custom-acp", "other-model", { providerApiType: "antigravity-acp" }),
        ],
    },
    externalTurnExecutor: {
      supportsSelection: (selection: ModelSelection) =>
        selection.providerId === "antigravity-profile-acct-a" ||
        selection.providerId === "custom-acp",
    },
    getAgentDefinitions: () => ({ activeAgents: [workerProfile, exploreProfile] }),
    getSessionModelSelection: () => options.parentSelection ?? AGY_SELECTION,
    getGovernanceMode: () => governanceMode,
    getMode: () => "build",
    getPlanEnabled: () => governanceMode === "intent",
    createEvent: (type: string, payload: unknown) =>
      ({
        id: `evt_${appendedEvents.length + 1}`,
        type,
        sessionID: SESSION_ID,
        sessionId: SESSION_ID,
        timestamp: Date.now(),
        payload,
      }) as unknown as SessionEvent,
    appendEvent: async (event: SessionEvent) => {
      appendedEvents.push(event);
    },
    persistPart: async (part: Record<string, unknown>) => {
      persistedParts.push(part);
    },
    logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
    ...(options.sessionPermission !== undefined
      ? {
          sessionStore: {
            getSession: async () => ({ permission: options.sessionPermission }),
            getProjectPermission: async () => options.sessionPermission,
          },
          getProjectId: () => "proj_test",
        }
      : {}),
  } as unknown as AgentRuntimeInternal;

  const events: SessionEvent[] = [];
  const host = createExternalTurnWorkerHost(runtime, {
    traceContext: {
      traceId: "trace_worker_test",
      spanId: "span_worker_test",
      sessionId: SESSION_ID,
    },
    events,
    ensureAssistantMessage: async () => "msg_assistant_1" as MessageId,
  });

  return { brokerRequests, events, host, launch, persistedParts, runtime, sendMessage, tasks };
}

describe("formatExternalBackgroundWakePrompt", () => {
  it("wraps worker result in the shared [Subagent hand-back] frame and unescapes XML once", () => {
    const xml =
      "<task-notification>\n" +
      "<task-id>agent_42</task-id>\n" +
      "<status>completed</status>\n" +
      "<summary>Agent demo finished</summary>\n" +
      "<result>Done &amp; verified: &lt;button&gt; works (literal &amp;lt; stays entity).</result>\n" +
      "</task-notification>";
    const prompt = formatExternalBackgroundWakePrompt(xml);
    expect(prompt).toContain("[Subagent hand-back]");
    expect(prompt).toContain("agent_42");
    expect(prompt).toContain("status: completed");
    expect(prompt).toContain("  Done & verified: <button> works (literal &lt; stays entity).");
    expect(prompt).not.toContain("<task-notification>");
  });

  it("bounds large multi-worker UTF-8 reports to <= 8 KB without splitting code points or losing the frame", () => {
    const block = (index: number) =>
      `<task-notification>\n<task-id>agent_${index}</task-id>\n<status>completed</status>\n` +
      `<summary>worker ${index}</summary>\n<result>${"修改模块✅\n".repeat(2500)}</result>\n</task-notification>`;
    const prompt = formatExternalBackgroundWakePrompt([block(1), block(2), block(3)].join("\n\n"));
    expect(Buffer.byteLength(prompt, "utf8")).toBeLessThanOrEqual(EXTERNAL_WORKER_WAKE_MAX_BYTES);
    expect(prompt).toContain("[Subagent hand-back]");
    expect(prompt).not.toContain("�");
  });
});

describe("createExternalTurnWorkerHost", () => {
  it("listModels filters antigravity-acp (all criteria) and disabled entries, marks default worker and stays <= 2 KB", async () => {
    const { host } = createFakeRuntime({
      workerDefaultSelection: { providerId: "native-b", modelId: "model-b" },
      catalog: [
        catalogEntry("antigravity-profile-acct-a", "gemini-3-pro"),
        catalogEntry("custom-acp", "other-model", { providerApiType: "antigravity-acp" }),
        catalogEntry("disabled-native", "model-x", { disabledReason: "missing key" }),
        ...Array.from({ length: 40 }, (_, i) =>
          catalogEntry("native-many", `model-with-a-very-long-name-${i}-${"x".repeat(60)}`, {
            reasoningLevels: Array.from({ length: 20 }, (_, k) => `level-${k}`),
          }),
        ),
        catalogEntry("native-b", "model-b"),
      ],
    });
    const models = await host.listModels();
    expect(models.length).toBeGreaterThan(0);
    expect(models.some((m) => m.id.includes("antigravity") || m.id.includes("custom-acp"))).toBe(
      false,
    );
    expect(models.some((m) => m.id.startsWith("disabled-native/"))).toBe(false);
    expect(models[0]).toMatchObject({ id: "native-b/model-b", isDefaultWorker: true });
    for (const model of models) {
      expect(Object.keys(model).sort()).toEqual(
        ["id", "isDefaultWorker", "name", "reasoningLevels"].sort(),
      );
    }
    expect(Buffer.byteLength(JSON.stringify(models), "utf8")).toBeLessThanOrEqual(
      WORKER_MODELS_LIST_MAX_BYTES,
    );
  });

  it("refuses dispatch in Native governance mode without prompting or launching", async () => {
    const { brokerRequests, host, launch } = createFakeRuntime({ governanceMode: "native" });
    const result = await host.dispatch({
      role: "执行专家",
      description: "改代码",
      prompt: "修改 app.ts",
      model: "native-a/model-a",
    });
    expect(result.status).toBe("unavailable");
    expect(result.message).toMatch(/Intent/i);
    expect(brokerRequests).toHaveLength(0);
    expect(launch).not.toHaveBeenCalled();
  });

  it("rejects antigravity-acp worker model (explicit or inherited from Antigravity session) before prompting", async () => {
    const explicit = createFakeRuntime({ governanceMode: "intent" });
    const r1 = await explicit.host.dispatch({
      role: "后端专家",
      description: "改接口",
      prompt: "修改接口",
      model: "antigravity-profile-acct-a/gemini-3-pro",
    });
    expect(r1.status).toBe("invalid_request");
    expect(r1.message).toContain("native-a/model-a");
    expect(r1.message).toContain("zcode_worker_dispatch");
    expect(explicit.brokerRequests).toHaveLength(0);
    expect(explicit.launch).not.toHaveBeenCalled();

    // Antigravity 意图层会话未点名模型也未配置 worker 默认模型时继承父会话模型 → 确认前给可恢复原生候选。
    const inherited = createFakeRuntime({ governanceMode: "intent" });
    const r2 = await inherited.host.dispatch({
      role: "后端专家",
      description: "改接口",
      prompt: "修改接口",
    });
    expect(r2.status).toBe("invalid_request");
    expect(r2.message).toContain("Available native Worker models:");
    expect(r2.message).toContain("native-b/model-b");
    expect(inherited.brokerRequests).toHaveLength(0);
    expect(inherited.launch).not.toHaveBeenCalled();
  });

  it("Intent dispatch shows exactly one localized workerDispatch confirmation then launches native worker in background", async () => {
    const ctx = createFakeRuntime({ governanceMode: "intent", parentSelection: NATIVE_SELECTION });
    const result = await ctx.host.dispatch({
      role: "前端视觉精修专家",
      rolePrompt: "你是资深设计系统专家，关注像素级还原与可访问性。",
      description: "精修登录卡片",
      prompt: "调整 LoginCard.tsx 的间距与对比度",
      acceptanceCriteria: "对比度满足 WCAG AA",
      model: "native-a/model-a",
      reasoningEffort: "high",
    });

    expect(ctx.brokerRequests).toHaveLength(1);
    const request = ctx.brokerRequests[0]!;
    expect(request).toMatchObject({
      toolName: "Agent",
      ruleId: "mode.intent.workerDispatch",
      reasonCode: "intentWorkerDispatch",
      approvalMode: "user-once",
      optionsPolicy: "worker-dispatch-turn-allow",
    });
    expect(request.workerDispatch).toMatchObject({
      action: "dispatch",
      agentType: "worker",
      role: "前端视觉精修专家",
      description: "精修登录卡片",
      prompt: "调整 LoginCard.tsx 的间距与对比度",
    });
    expect(request.workerDispatch?.resolvedModelLabel).toContain("model-a");
    expect(request.workerDispatch?.resolvedModelLabel).toContain("high");

    expect(ctx.launch).toHaveBeenCalledTimes(1);
    const [launchRequest, launchOptions] = ctx.launch.mock.calls[0]!;
    expect(launchRequest).toMatchObject({
      agentType: "worker",
      role: "前端视觉精修专家",
      rolePrompt: "你是资深设计系统专家，关注像素级还原与可访问性。",
      acceptanceCriteria: "对比度满足 WCAG AA",
      requestedModel: "native-a/model-a",
      requestedReasoningEffort: "high",
      alwaysBackground: true,
      parentToolCallId: request.toolCallId,
    });
    expect(launchOptions).toBeUndefined();

    expect(result).toEqual({
      status: "launched",
      agentId: "agent_1",
      role: "前端视觉精修专家",
      model: "native-a/model-a",
    });

    expect(ctx.persistedParts).toHaveLength(1);
    const part = ctx.persistedParts[0]!;
    expect(part).toMatchObject({
      type: "tool",
      tool: "Agent",
      callID: request.toolCallId,
      metadata: {
        agentId: "agent_1",
        childSessionId: "subagent_agent_1",
        background: true,
        agentType: "worker",
      },
      state: { status: "completed" },
    });
    expect(typeof (part.metadata as Record<string, unknown>).outputFile).toBe("string");

    const eventTypes = ctx.events.map((e) => e.type);
    expect(eventTypes).toEqual([
      SessionEventType.PermissionRequested,
      SessionEventType.PermissionResolved,
    ]);
    expect(ctx.events[0]?.payload).toMatchObject({
      ruleId: "mode.intent.workerDispatch",
      workerDispatch: expect.objectContaining({ role: "前端视觉精修专家" }),
    });

    // 进程池 pinned 探针：在跑时为 true，完成后为 false。
    expect(ctx.host.hasRunningWorkers?.()).toBe(true);
    ctx.tasks.get("agent_1")!.status = "completed";
    expect(ctx.host.hasRunningWorkers?.()).toBe(false);
  });

  it("respects broker denial and project deny rules without launching", async () => {
    const denied = createFakeRuntime({
      governanceMode: "intent",
      brokerDecision: () =>
        ({ decision: "deny", reason: "用户拒绝本次派发" }) as PermissionBrokerResult,
    });
    const deniedResult = await denied.host.dispatch({
      role: "测试专家",
      description: "写测试",
      prompt: "写单测",
      model: "native-a/model-a",
    });
    expect(deniedResult).toMatchObject({ status: "denied", message: "用户拒绝本次派发" });
    expect(denied.launch).not.toHaveBeenCalled();

    const projectDenied = createFakeRuntime({
      governanceMode: "intent",
      sessionPermission: {
        version: 1,
        scope: "session",
        allow: [],
        ask: [],
        deny: [{ toolName: "Agent" }],
      },
    });
    const projectResult = await projectDenied.host.dispatch({
      role: "测试专家",
      description: "写测试",
      prompt: "写单测",
      model: "native-a/model-a",
    });
    expect(projectResult.status).toBe("denied");
    expect(projectDenied.brokerRequests).toHaveLength(0);
    expect(projectDenied.launch).not.toHaveBeenCalled();
  });

  it("message routes through SendMessage permission semantics and subagentPort.sendMessage", async () => {
    const intent = createFakeRuntime({ governanceMode: "intent" });
    // 先登记一个可写 worker 任务供 SendMessage 目标识别。
    intent.tasks.set("agent_w1", {
      agentId: "agent_w1",
      type: "local_agent",
      agentType: "worker",
      description: "可写 worker",
      status: "completed",
      startedAt: new Date(),
    });
    const writableResult = await intent.host.message({
      agentId: "agent_w1",
      message: "再补一个边界测试",
      summary: "补充边界测试",
    });
    expect(writableResult).toMatchObject({ status: "sent", agentId: "agent_w1" });
    expect(intent.brokerRequests).toHaveLength(1);
    expect(intent.brokerRequests[0]).toMatchObject({
      toolName: "SendMessage",
      ruleId: "mode.intent.workerDispatch",
      workerDispatch: expect.objectContaining({ action: "resume", targetAgentId: "agent_w1" }),
    });
    expect(intent.sendMessage).toHaveBeenCalledTimes(1);

    // 只读 Explore 目标在 Intent 下免确认。
    const readOnly = createFakeRuntime({ governanceMode: "intent" });
    readOnly.tasks.set("agent_exp", {
      agentId: "agent_exp",
      type: "local_agent",
      agentType: "Explore",
      description: "只读探索",
      status: "completed",
      startedAt: new Date(),
    });
    const readOnlyResult = await readOnly.host.message({ agentId: "agent_exp", message: "继续查" });
    expect(readOnlyResult.status).toBe("sent");
    expect(readOnly.brokerRequests).toHaveLength(0);

    // Native 下 SendMessage 保持原生免确认语义。
    const native = createFakeRuntime({ governanceMode: "native" });
    const nativeResult = await native.host.message({ agentId: "agent_old", message: "继续" });
    expect(nativeResult.status).toBe("sent");
    expect(native.brokerRequests).toHaveLength(0);
  });

  it("status is read-only and bounds total JSON payload well under 8 KB", async () => {
    const { host, tasks } = createFakeRuntime();
    for (let i = 0; i < 30; i += 1) {
      const agentId = `agent_s${i}`;
      tasks.set(agentId, {
        agentId,
        type: "local_agent",
        agentType: "worker",
        description: `任务 ${i}`,
        status: i % 2 === 0 ? "completed" : "running",
        startedAt: new Date(1_700_000_000_000 + i * 1000),
        output: { content: [{ type: "text", text: "结果✅".repeat(8000) }] },
      });
    }
    const status = await host.status({});
    expect(status.total).toBe(30);
    expect(status.truncated).toBe(true);
    expect(status.workers.length).toBeLessThanOrEqual(16);
    expect(Buffer.byteLength(JSON.stringify(status), "utf8")).toBeLessThanOrEqual(
      WORKER_STATUS_TARGET_MAX_BYTES,
    );

    const single = await host.status({ agentId: "agent_s0" });
    expect(single.workers).toHaveLength(1);
    expect(single.workers[0]).toMatchObject({ agentId: "agent_s0", status: "completed" });
    expect(single.workers[0]?.report).toBeDefined();
  });
});
