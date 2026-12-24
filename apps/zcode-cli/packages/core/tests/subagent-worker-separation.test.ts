import { describe, expect, it, vi } from "vitest";
import {
  SessionEventType,
  createSessionId,
  createTraceId,
  isCoreError,
  type ModelCatalogEntry,
  type ModelCatalogPort,
  type ModelSelection,
} from "@zcode/contracts";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestModelFactory } from "./test-runtime-model.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createRecordingSubagentSessionStore } from "./subagent-test-store.js";
import { buildWorkerSystemPrompt, type WorkerSystemPromptOptions } from "../src/subagent/worker.js";
import { buildGeneralPurposeSystemPrompt } from "../src/subagent/general-purpose.js";
import {
  buildContextManagementSection,
  buildDynamicBehaviorSection,
  buildFinishingWorkSection,
} from "../src/context/dynamic-sections.js";
import { buildHarnessBlock } from "../src/context/sections/identity.js";
import {
  SUBAGENT_LAUNCHER_MESSAGES_NOTE,
  SUBAGENT_ROLE_IDENTITY_SAFETY_NOTE,
} from "../src/subagent/system-prompt.js";
import { collectAgentListingAttachment } from "../src/subagent/listing.js";
import { normalizeAgentProfiles } from "../src/subagent/profile.js";
import { createExploreSubagentPort } from "../src/subagent/runner.js";
import { InMemoryRuntimeTaskRegistry } from "../src/runtime-task/registry.js";
import {
  assertWorkerModelAllowed,
  resolveSubagentChildModelSelection,
} from "../src/runtime/helpers/subagent-selection.js";

const USAGE = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const NATIVE_CANDIDATE_A = "native-a/model-a";

function catalogEntry(
  providerId: string,
  modelId: string,
  reasoningLevels: string[],
  extra: { defaultReasoningLevel?: string; providerApiType?: string; current?: boolean } = {},
): ModelCatalogEntry {
  return {
    providerId,
    modelId,
    reasoningLevels,
    current: extra.current ?? false,
    ...(extra.defaultReasoningLevel ? { defaultReasoningLevel: extra.defaultReasoningLevel } : {}),
    ...(extra.providerApiType ? { providerApiType: extra.providerApiType } : {}),
  };
}

const CATALOG_ENTRIES: ModelCatalogEntry[] = [
  catalogEntry("test", "default-runtime-model", ["low", "medium", "high"], {
    defaultReasoningLevel: "medium",
    current: true,
  }),
  catalogEntry("native-a", "model-a", ["low", "medium", "high"], {
    defaultReasoningLevel: "medium",
    providerApiType: "anthropic-messages",
  }),
  catalogEntry("native-b", "model-b", ["low", "high"], {
    defaultReasoningLevel: "high",
    providerApiType: "openai-chat-completions",
  }),
  catalogEntry("native-w", "worker-default", ["low", "high"], { defaultReasoningLevel: "low" }),
  catalogEntry("native-gp", "gp-default", ["low", "high"], { defaultReasoningLevel: "low" }),
  // providerId 不含 antigravity 字样：验证命中 providerApiType === "antigravity-acp" 判据。
  catalogEntry("agy-custom-provider", "gemini-x", ["low", "high"], {
    defaultReasoningLevel: "low",
    providerApiType: "antigravity-acp",
  }),
  catalogEntry("antigravity-acp", "gemini-y", ["low"], { defaultReasoningLevel: "low" }),
];

const CATALOG: ModelCatalogPort = { listModels: () => CATALOG_ENTRIES };

function lastToolResultText(messages: readonly unknown[]): string {
  // 父模型下一轮看到的消息里包含上一轮工具结果；序列化文本便于直接断言错误回执。
  void messages;
  return JSON.stringify(messages);
}

function systemTexts(request: { messages: Array<{ role: string; content: unknown }> }): string[] {
  return request.messages
    .filter((message) => message.role === "system")
    .map((message) =>
      typeof message.content === "string" ? message.content : JSON.stringify(message.content),
    );
}

function makeRunRequest(agentType: string) {
  return {
    sessionId: createSessionId("subagent-port-guard"),
    turnId: "turn_guard",
    parentToolCallId: "call_guard",
    agentType,
    description: "guard check",
    prompt: "do something",
    workingDirectory: "/workspace/guard",
    workspaceRoot: "/workspace/guard",
    trace: {
      traceId: createTraceId(),
      spanId: "span_guard",
      sessionId: createSessionId("subagent-port-guard"),
      turnId: "turn_guard",
    },
  } as never;
}

describe("Native / Intent 内置子代理互斥与列表", () => {
  it("按治理模式过滤 Agent 列表，切模式后产生移除 general-purpose / 新增 worker 的增量公告", () => {
    const activeAgents = normalizeAgentProfiles([
      {
        name: "custom-helper",
        description: "Custom helper",
        source: "user",
        systemPrompt: "help",
      },
    ]);
    const definitions = { activeAgents };
    const tools = [{ name: "Agent" }];

    const nativeListing = collectAgentListingAttachment({
      definitions,
      entries: [],
      tools,
      governanceMode: "native",
    })!;
    expect(nativeListing.content).toContain("general-purpose");
    expect(nativeListing.content).toContain("Explore");
    expect(nativeListing.content).toContain("custom-helper");
    expect(nativeListing.content).not.toContain("worker");

    // activeAgents 保留全量 profile（供 SendMessage 跨模式恢复解析），不只含当前模式类型。
    expect(activeAgents.map((profile) => profile.name)).toEqual(
      expect.arrayContaining(["general-purpose", "Explore", "worker", "custom-helper"]),
    );

    const intentListing = collectAgentListingAttachment({
      definitions,
      entries: [nativeListing],
      tools,
      governanceMode: "intent",
    })!;
    expect(intentListing.metadata.agentListingDelta?.removedTypes).toContain("general-purpose");
    expect(intentListing.metadata.agentListingDelta?.addedTypes).toContain("worker");
    expect(intentListing.content).toContain("New agent types are now available");
    expect(intentListing.content).toContain("no longer available");
  });

  it("Agent 工具描述与 subagent_type schema 随 runtime 治理模式实时投影且同模式引用稳定", async () => {
    const runtime = createTestAgentRuntime(
      createSessionId("agent-contract-mode"),
      { mode: "build", governanceMode: "native", workingDirectory: "/workspace" },
      { eventStore: createTestSessionEventStore() },
    );
    try {
      const findAgent = () => runtime.getTools().find((tool) => tool.name === "Agent")!;
      const native1 = findAgent();
      const native2 = findAgent();
      expect(native1.description).toContain("If omitted, the general-purpose agent is used");
      expect(native1.description).not.toContain("If omitted, the worker agent is used");
      expect((native1.inputSchema as any).properties.subagent_type.description).toContain(
        "Omit to use the default 'general-purpose' agent",
      );
      // 同一模式下 schema 引用不变，避免 tools 段字节抖动破坏 prompt cache。
      expect(native1.inputSchema).toBe(native2.inputSchema);

      await runtime.setExecutionState({ governanceMode: "intent" });
      const intent1 = findAgent();
      const intent2 = findAgent();
      expect(intent1.description).toContain("If omitted, the worker agent is used");
      expect(intent1.description).toContain("general-purpose' is only available in Native mode");
      expect((intent1.inputSchema as any).properties.subagent_type.description).toContain(
        "Omit to use the default 'worker' agent",
      );
      expect(intent1.inputSchema).toBe(intent2.inputSchema);
      expect(intent1.inputSchema).not.toBe(native1.inputSchema);
    } finally {
      runtime.beginShutdown();
    }
  });

  it("Native 拒绝新建 worker（含大小写近似），省略 subagent_type 默认 general-purpose，不弹确认不拉子代理", async () => {
    const permissionRequests: any[] = [];
    const childSystems: string[] = [];
    const parentTurnInputs: string[] = [];
    let mainCalls = 0;
    const runtime = createTestAgentRuntime(
      createSessionId("native-mutex"),
      {
        mode: "yolo",
        governanceMode: "native",
        workingDirectory: "/workspace/native-mutex",
        subagents: { alwaysBackground: false },
      },
      {
        eventStore: createTestSessionEventStore(),
        permissionBroker: {
          async requestPermission(request: any) {
            permissionRequests.push(request);
            return { decision: "allow" as const };
          },
        },
        modelFactory: createTestModelFactory({
          async generateText(request: any, observation: any) {
            if (observation.invocationContext?.metadata?.querySource === "subagent") {
              childSystems.push(systemTexts(request)[1] ?? "");
              return { finishReason: "stop", text: "gp done", usage: USAGE };
            }
            mainCalls++;
            parentTurnInputs.push(lastToolResultText(request.messages));
            if (mainCalls === 1) {
              return {
                finishReason: "tool-calls",
                text: "",
                usage: USAGE,
                toolCalls: [
                  {
                    id: "call_bad_worker",
                    name: "Agent",
                    input: { description: "try worker", prompt: "work", subagent_type: "worker" },
                  },
                  {
                    id: "call_bad_worker_case",
                    name: "Agent",
                    input: { description: "try Worker", prompt: "work", subagent_type: "Worker" },
                  },
                ],
              };
            }
            if (mainCalls === 2) {
              return {
                finishReason: "tool-calls",
                text: "",
                usage: USAGE,
                toolCalls: [
                  {
                    id: "call_default",
                    name: "Agent",
                    input: { description: "default", prompt: "p" },
                  },
                ],
              };
            }
            return { finishReason: "stop", text: "native done", usage: USAGE };
          },
        }),
      },
    );
    try {
      await runtime.executeTurn("go");
      const feedback = parentTurnInputs.join("\n");
      expect(feedback).toContain("subagent_type 'worker' is only available in Intent mode");
      // 互斥错误在确认窗前返回：没有任何 Agent 权限确认被触发。
      expect(permissionRequests).toHaveLength(0);
      // 只有默认 general-purpose 真正启动了子代理。
      expect(childSystems).toHaveLength(1);
      expect(childSystems[0]).toContain("You are an agent for Zeno CLI");
      expect(childSystems[0]).not.toContain("You are a Zeno execution Worker");
    } finally {
      runtime.beginShutdown();
    }
  });

  it("Intent 拒绝新建 general-purpose（含分隔符近似），省略 subagent_type 默认 worker，自定义 agent 两模式均可派发", async () => {
    const permissionRequests: any[] = [];
    const childSystems: string[] = [];
    const parentInputs: string[] = [];
    let mainCalls = 0;
    const customProfile = {
      name: "custom-reader",
      description: "Custom read agent",
      source: "user" as const,
      systemPrompt: "CUSTOM_READER_PROMPT",
      tools: ["Read"],
    };
    const runtime = createTestAgentRuntime(
      createSessionId("intent-mutex"),
      {
        mode: "build",
        governanceMode: "intent",
        workingDirectory: "/workspace/intent-mutex",
        subagents: { alwaysBackground: false, profiles: [customProfile] },
      },
      {
        eventStore: createTestSessionEventStore(),
        permissionBroker: {
          async requestPermission(request: any) {
            permissionRequests.push(request);
            return { decision: "allow" as const };
          },
        },
        modelFactory: createTestModelFactory({
          async generateText(request: any, observation: any) {
            if (observation.invocationContext?.metadata?.querySource === "subagent") {
              childSystems.push(systemTexts(request)[1] ?? "");
              return { finishReason: "stop", text: "child ok", usage: USAGE };
            }
            mainCalls++;
            parentInputs.push(lastToolResultText(request.messages));
            if (mainCalls === 1) {
              return {
                finishReason: "tool-calls",
                text: "",
                usage: USAGE,
                toolCalls: [
                  {
                    id: "call_gp_1",
                    name: "Agent",
                    input: {
                      description: "try gp",
                      prompt: "work",
                      subagent_type: "general-purpose",
                    },
                  },
                  {
                    id: "call_gp_2",
                    name: "Agent",
                    input: {
                      description: "try gp2",
                      prompt: "work",
                      subagent_type: "General Purpose",
                    },
                  },
                ],
              };
            }
            if (mainCalls === 2) {
              return {
                finishReason: "tool-calls",
                text: "",
                usage: USAGE,
                toolCalls: [
                  {
                    id: "call_default_w",
                    name: "Agent",
                    input: { description: "w", prompt: "w task" },
                  },
                  {
                    id: "call_custom",
                    name: "Agent",
                    input: {
                      description: "c",
                      prompt: "c task",
                      subagent_type: "custom-reader",
                    },
                  },
                ],
              };
            }
            return { finishReason: "stop", text: "intent done", usage: USAGE };
          },
        }),
      },
    );
    try {
      await runtime.executeTurn("go");
      expect(parentInputs.join("\n")).toContain(
        "subagent_type 'general-purpose' is only available in Native mode",
      );
      expect(childSystems).toHaveLength(2);
      expect(childSystems.some((text) => text.includes("You are a Zeno execution Worker"))).toBe(
        true,
      );
      expect(childSystems.some((text) => text.includes("CUSTOM_READER_PROMPT"))).toBe(true);

      // 确认弹层只出现可写 worker 派发：custom-reader 只声明 Read（严格只读）免确认。
      const dispatchPrompts = permissionRequests.filter(
        (request) => request.ruleId === "mode.intent.workerDispatch",
      );
      expect(dispatchPrompts).toHaveLength(1);
      expect(dispatchPrompts[0].workerDispatch.agentType).toBe("worker");
    } finally {
      runtime.beginShutdown();
    }
  });

  it("subagentPort.run / start 入口层同样拦截跨模式新建（在 registry.register 前失败）", async () => {
    const registry = new InMemoryRuntimeTaskRegistry();
    const registerSpy = vi.spyOn(registry, "register");
    const port = createExploreSubagentPort({
      runExploreAgent: vi.fn() as never,
      emitParentEvent: vi.fn(async () => undefined),
      runtimeTaskRegistry: registry,
      getGovernanceMode: () => "native",
    });
    await expect(port.run(makeRunRequest("worker"))).rejects.toThrow(
      /only available in Intent mode/,
    );
    await expect(port.start!(makeRunRequest("worker"))).rejects.toThrow(
      /only available in Intent mode/,
    );
    expect(registerSpy).not.toHaveBeenCalled();

    const intentRegistry = new InMemoryRuntimeTaskRegistry();
    const intentRegisterSpy = vi.spyOn(intentRegistry, "register");
    const intentPort = createExploreSubagentPort({
      runExploreAgent: vi.fn() as never,
      emitParentEvent: vi.fn(async () => undefined),
      runtimeTaskRegistry: intentRegistry,
      getGovernanceMode: () => "intent",
    });
    await expect(intentPort.run(makeRunRequest("general-purpose"))).rejects.toThrow(
      /only available in Native mode/,
    );
    expect(intentRegisterSpy).not.toHaveBeenCalled();
  });
});

describe("切模式后 SendMessage 存量续聊兼容", () => {
  it("Native 创建的 general-purpose 切到 Intent 后可用 SendMessage 续接（走恢复确认）", async () => {
    const sessionId = createSessionId("resume-gp-native-to-intent");
    const eventStore = createTestSessionEventStore();
    const permissionRequests: any[] = [];
    const childRequests: Array<{ model: string; texts: string }> = [];
    let mainCalls = 0;
    const runtime = createTestAgentRuntime(
      sessionId,
      {
        mode: "yolo",
        governanceMode: "native",
        workingDirectory: "/workspace/resume-gp",
        subagents: { alwaysBackground: false },
      },
      {
        eventStore,
        sessionStore: createRecordingSubagentSessionStore(),
        permissionBroker: {
          async requestPermission(request: any) {
            permissionRequests.push(request);
            return { decision: "allow" as const };
          },
        },
        modelFactory: createTestModelFactory({
          async generateText(request: any, observation: any) {
            if (observation.invocationContext?.metadata?.querySource === "subagent") {
              const text = lastToolResultText(request.messages);
              childRequests.push({ model: observation.model.modelId, texts: text });
              return {
                finishReason: "stop",
                text: childRequests.length === 1 ? "first report" : "resumed report",
                usage: USAGE,
              };
            }
            mainCalls++;
            if (mainCalls === 1) {
              return {
                finishReason: "tool-calls",
                text: "",
                usage: USAGE,
                toolCalls: [
                  {
                    id: "call_spawn_gp",
                    name: "Agent",
                    input: {
                      description: "spawn gp",
                      prompt: "initial gp task",
                      subagent_type: "general-purpose",
                    },
                  },
                ],
              };
            }
            if (mainCalls === 3) {
              const spawned = (await eventStore.getEvents(sessionId)).find(
                (event) => event.type === SessionEventType.SubagentSpawned,
              );
              const targetId = (spawned?.payload as { agentId?: string } | undefined)?.agentId!;
              return {
                finishReason: "tool-calls",
                text: "",
                usage: USAGE,
                toolCalls: [
                  {
                    id: "call_send_resume_gp",
                    name: "SendMessage",
                    input: {
                      to: targetId,
                      message: "continue after mode switch",
                      summary: "resume gp",
                    },
                  },
                ],
              };
            }
            return { finishReason: "stop", text: "parent finished", usage: USAGE };
          },
        }),
      },
    );
    try {
      await runtime.executeTurn("spawn in native");
      expect(childRequests).toHaveLength(1);
      const spawned = (await eventStore.getEvents(sessionId)).find(
        (event) => event.type === SessionEventType.SubagentSpawned,
      );
      const agentId = (spawned?.payload as { agentId?: string } | undefined)?.agentId;
      expect(agentId).toBeTruthy();

      await runtime.setExecutionState({ governanceMode: "intent" });
      await runtime.executeTurn("send follow-up in intent");
      await (runtime as any).subagentPort.waitForTask(agentId);
      expect(childRequests.length).toBeGreaterThanOrEqual(2);
      expect(childRequests[1]?.texts).toContain("continue after mode switch");
      expect(
        permissionRequests.some(
          (request) =>
            request.workerDispatch?.action === "resume" &&
            request.workerDispatch?.agentType === "general-purpose" &&
            request.workerDispatch?.targetAgentId === agentId,
        ),
      ).toBe(true);
    } finally {
      runtime.beginShutdown();
    }
  });

  it("Intent 创建的 worker 切到 Native 后可用 SendMessage 续接且仍按 worker 身份运行", async () => {
    const sessionId = createSessionId("resume-w-intent-to-native");
    const eventStore = createTestSessionEventStore();
    const childTexts: string[] = [];
    const childSystems: string[] = [];
    const runtime = createTestAgentRuntime(
      sessionId,
      {
        mode: "yolo",
        governanceMode: "intent",
        workingDirectory: "/workspace/resume-w",
        subagents: { alwaysBackground: false },
      },
      {
        eventStore,
        sessionStore: createRecordingSubagentSessionStore(),
        permissionBroker: {
          async requestPermission() {
            return { decision: "allow" as const };
          },
        },
        modelFactory: createTestModelFactory({
          async generateText(request: any, observation: any) {
            if (observation.invocationContext?.metadata?.querySource === "subagent") {
              childSystems.push(systemTexts(request)[1] ?? "");
              childTexts.push(lastToolResultText(request.messages));
              return { finishReason: "stop", text: "worker finished", usage: USAGE };
            }
            return { finishReason: "stop", text: "parent idle", usage: USAGE };
          },
        }),
      },
    );
    try {
      await runtime.executeTurn("start intent session");
      const port = (runtime as any).subagentPort;
      const firstOutput = await port.run({
        sessionId,
        turnId: "turn_seed_w",
        parentToolCallId: "call_seed_w",
        agentType: "worker",
        description: "seed worker",
        prompt: "seed task",
        workingDirectory: "/workspace/resume-w",
        workspaceRoot: "/workspace/resume-w",
        trace: {
          traceId: createTraceId(),
          spanId: "span_seed",
          sessionId,
          turnId: "turn_seed_w",
        },
      });
      expect(firstOutput.status).toBe("completed");
      const agentId = firstOutput.agentId;

      await runtime.setExecutionState({ governanceMode: "native" });
      const resumeResult = await port.sendMessage({
        sessionId,
        turnId: "turn_resume_native",
        parentToolCallId: "call_resume_native",
        to: agentId,
        message: "native-side follow-up for worker",
        workingDirectory: "/workspace/resume-w",
        workspaceRoot: "/workspace/resume-w",
        trace: {
          traceId: createTraceId(),
          spanId: "span_resume",
          sessionId,
          turnId: "turn_resume_native",
        },
      });
      expect(resumeResult.status).toBe("success");
      expect(resumeResult.delivery).toBe("resumed_background");
      await port.waitForTask(agentId);
      expect(childTexts.length).toBeGreaterThanOrEqual(2);
      expect(childTexts[1]).toContain("native-side follow-up for worker");
      // 跨模式续接仍找回全量 activeAgents 里的内置 worker profile。
      expect(childSystems[1]).toContain("You are a Zeno execution Worker");
    } finally {
      runtime.beginShutdown();
    }
  });
});

describe("worker system prompt 组装", () => {
  const options: WorkerSystemPromptOptions = {
    role: "前端视觉精修专家",
    rolePrompt: "你专注像素级布局还原与设计令牌一致性。你优先检查响应式断点与排版层级。",
    acceptanceCriteria: "所有视觉断言通过且报告中附上实测命令结果。",
    midConversationSystem: true,
  };

  it("首段为 role + role_prompt 身份锚点，依次拼接主会话执行模块、协作纪律与验收标准", () => {
    const prompt = buildWorkerSystemPrompt(options);
    expect(
      prompt.startsWith(
        "You are a Zeno execution Worker acting as: 前端视觉精修专家.\n\n你专注像素级布局还原与设计令牌一致性。",
      ),
    ).toBe(true);

    const markers = [
      "# Dynamic Behavior",
      "# Harness",
      "# Context management",
      "# Finishing work",
      "## Worker collaboration and safety",
      "## Verify and report",
      "## Communication and steering",
      "## Acceptance criteria",
    ];
    let previousIndex = prompt.indexOf("You are a Zeno execution Worker acting as:");
    for (const marker of markers) {
      const index = prompt.indexOf(marker);
      expect(index, `marker ${marker} should exist`).toBeGreaterThan(previousIndex);
      previousIndex = index;
    }

    // 复用主会话模块原文（不另写一套缩水版）。
    expect(prompt).toContain(buildDynamicBehaviorSection().content);
    expect(prompt).toContain(buildHarnessBlock(true));
    expect(prompt).toContain(buildContextManagementSection().content);
    expect(prompt).toContain(buildFinishingWorkSection().content);

    // 协作安全纪律：worktree 分支保护、隔离 vs 共享目录并发、纠偏优先级、权限不扩张。
    expect(prompt).toContain("never merge, rebase, push");
    expect(prompt).toContain("worktree isolation");
    expect(prompt).toContain("avoid concurrent edits to the same file");
    expect(prompt).toContain("coordinator_steer");
    expect(prompt).toContain("user_direct_steer");
    expect(prompt).toContain("1-hop direct corrections from the user");
    expect(prompt).toContain(
      "never override permission mode, safety boundaries, or the user's direct corrections",
    );
    expect(prompt).toContain("所有视觉断言通过且报告中附上实测命令结果。");
    expect(prompt).not.toContain("EnterPlanMode");
    expect(prompt).not.toContain("ExitPlanMode");
  });

  it("缺省身份与 midConversationSystem=false 分支：无 role 用通用首句，无验收标准不输出空标题，Harness 与送达通道一致", () => {
    const prompt = buildWorkerSystemPrompt({ midConversationSystem: false });
    expect(prompt.startsWith("You are a Zeno execution Worker.")).toBe(true);
    expect(prompt).not.toContain("## Acceptance criteria");
    expect(prompt).not.toContain("acting as:");
    expect(prompt).toContain(buildHarnessBlock(false));
  });

  it("端到端 child 请求：紧跟 CLI prefix 注入身份，Notes 含安全声明，工具面剔除 EnterPlanMode / ExitPlanMode / Agent", async () => {
    const childRequests: any[] = [];
    const permissionRequests: any[] = [];
    const overrides = {
      worker: {
        providerId: "native-w",
        modelId: "worker-default",
        options: { reasoningLevel: "low" },
      },
    };
    const runtime = createTestAgentRuntime(
      createSessionId("worker-e2e-prompt"),
      {
        mode: "yolo",
        governanceMode: "intent",
        workingDirectory: "/workspace/worker-e2e",
        subagents: {
          alwaysBackground: false,
          builtInModelSelectionOverrides: overrides,
        },
      },
      {
        eventStore: createTestSessionEventStore(),
        modelCatalogPort: CATALOG,
        permissionBroker: {
          async requestPermission(request: any) {
            permissionRequests.push(request);
            return { decision: "allow" as const };
          },
        },
        modelFactory: createTestModelFactory({
          async generateText(request: any, observation: any) {
            if (observation.invocationContext?.metadata?.querySource === "subagent") {
              childRequests.push({ request, model: observation.model });
              return { finishReason: "stop", text: "worker report", usage: USAGE };
            }
            if (childRequests.length === 0) {
              return {
                finishReason: "tool-calls",
                text: "",
                usage: USAGE,
                toolCalls: [
                  {
                    id: "call_worker_prompt",
                    name: "Agent",
                    input: {
                      description: "visual polish",
                      prompt: "Polish the landing hero",
                      subagent_type: "worker",
                      role: options.role,
                      role_prompt: options.rolePrompt,
                      acceptance_criteria: options.acceptanceCriteria,
                    },
                  },
                ],
              };
            }
            return { finishReason: "stop", text: "done", usage: USAGE };
          },
        }),
      },
    );
    try {
      await runtime.executeTurn("delegate visual polish");
      expect(childRequests).toHaveLength(1);
      const { request, model } = childRequests[0]!;
      const systems = systemTexts(request);
      expect(systems).toHaveLength(2);
      expect(systems[0]).toBe("You are Zeno, an interactive agent");
      expect(
        systems[1]!.startsWith(
          `\nYou are a Zeno execution Worker acting as: ${options.role}.\n\n${options.rolePrompt}`,
        ),
      ).toBe(true);
      expect(systems[1]).toContain("# Dynamic Behavior");
      expect(systems[1]).toContain("# Harness");
      expect(systems[1]).toContain("# Finishing work");
      expect(systems[1]).toContain("# Context management");
      expect(systems[1]).toContain("## Acceptance criteria");
      expect(systems[1]).toContain(SUBAGENT_LAUNCHER_MESSAGES_NOTE);
      expect(systems[1]).toContain(SUBAGENT_ROLE_IDENTITY_SAFETY_NOTE);
      expect(systems[1]).not.toContain("EnterPlanMode");
      expect(systems[1]).not.toContain("ExitPlanMode");

      const childToolNames = (request.tools ?? []).map((tool: { name: string }) => tool.name);
      expect(childToolNames).not.toContain("EnterPlanMode");
      expect(childToolNames).not.toContain("ExitPlanMode");
      expect(childToolNames).not.toContain("Agent");

      // 未显式指定 model 时使用设置页独立 worker 默认模型与档位。
      expect(model.modelId).toBe("worker-default");
      expect(model.options.reasoningLevel).toBe("low");

      // 确认弹层携带 role 与 resolvedModelLabel（模型名 + 思考档位）。
      const dispatch = permissionRequests.find(
        (item) => item.workerDispatch?.action === "dispatch",
      );
      expect(dispatch?.workerDispatch).toMatchObject({
        agentType: "worker",
        role: "前端视觉精修专家",
        resolvedModelLabel: "worker-default · low",
      });
    } finally {
      runtime.beginShutdown();
    }
  });

  it("自定义 agent 传入 role / role_prompt / acceptance_criteria 只追加 Task intent，不替换原 prompt 或内置底盘", async () => {
    const childSystems: string[] = [];
    const runtime = createTestAgentRuntime(
      createSessionId("custom-task-intent"),
      {
        mode: "yolo",
        governanceMode: "intent",
        workingDirectory: "/workspace/custom-intent",
        subagents: {
          alwaysBackground: false,
          profiles: [
            {
              name: "my-specialist",
              description: "Specialist",
              source: "user",
              systemPrompt: "ORIGINAL_CUSTOM_SYSTEM_PROMPT",
              tools: ["Read"],
            },
          ],
        },
      },
      {
        eventStore: createTestSessionEventStore(),
        modelCatalogPort: CATALOG,
        modelFactory: createTestModelFactory({
          async generateText(request: any, observation: any) {
            if (observation.invocationContext?.metadata?.querySource === "subagent") {
              childSystems.push(systemTexts(request)[1] ?? "");
              return { finishReason: "stop", text: "ok", usage: USAGE };
            }
            if (childSystems.length === 0) {
              return {
                finishReason: "tool-calls",
                text: "",
                usage: USAGE,
                toolCalls: [
                  {
                    id: "call_custom_intent",
                    name: "Agent",
                    input: {
                      description: "custom",
                      prompt: "p",
                      subagent_type: "my-specialist",
                      role: "数据分析师",
                      role_prompt: "你从异常值角度审视数据。",
                      acceptance_criteria: "给出异常值清单",
                    },
                  },
                ],
              };
            }
            return { finishReason: "stop", text: "done", usage: USAGE };
          },
        }),
      },
    );
    try {
      await runtime.executeTurn("run custom");
      expect(childSystems).toHaveLength(1);
      const text = childSystems[0]!;
      expect(text).toContain("ORIGINAL_CUSTOM_SYSTEM_PROMPT");
      expect(text).toContain("## Task intent");
      expect(text).toContain("Role: 数据分析师");
      expect(text).toContain("你从异常值角度审视数据。");
      expect(text).toContain("给出异常值清单");
      expect(text).not.toContain("You are a Zeno execution Worker");
      expect(text).not.toContain(SUBAGENT_ROLE_IDENTITY_SAFETY_NOTE);
    } finally {
      runtime.beginShutdown();
    }
  });
});

describe("worker 独立模型位、显式模型与 antigravity-acp 排除", () => {
  it("worker 默认链为显式 > worker 覆盖 > 继承主模型，不套用 Flash 替换，也不读写 general-purpose 槽位", () => {
    const codingParent: ModelSelection = {
      providerId: "account:bigmodel-individual-coding-plan",
      modelId: "GLM-5.4",
      options: { reasoningLevel: "max" },
    };
    const flashResolver = (selection: ModelSelection) => ({
      effectiveSelection: selection.modelId.endsWith("Flash")
        ? { ...selection, options: { reasoningLevel: "max" } }
        : selection,
    });
    const gpProfile = normalizeAgentProfiles([], {
      builtInModelSelectionOverrides: {
        "general-purpose": { providerId: "native-gp", modelId: "gp-default" },
      },
    }).find((profile) => profile.name === "general-purpose")!;
    const workerProfile = normalizeAgentProfiles([], {
      builtInModelInheritParent: ["worker"],
    }).find((profile) => profile.name === "worker")!;

    // worker 未覆盖（跟随主模型）时：Coding Plan GLM-5.4 也真实继承 GLM-5.4，不换 Flash。
    const workerResolved = resolveSubagentChildModelSelection({
      profile: workerProfile,
      parentSelection: codingParent,
      catalog: CATALOG,
      resolveSelection: flashResolver,
    });
    expect(workerResolved.selection).toEqual(codingParent);

    // general-purpose 保留 Flash 默认规则（无显式覆盖且不跟随主模型时）。
    const gpDefaultProfile = normalizeAgentProfiles([]).find(
      (profile) => profile.name === "general-purpose",
    )!;
    const gpResolved = resolveSubagentChildModelSelection({
      profile: gpDefaultProfile,
      parentSelection: codingParent,
      catalog: CATALOG,
      resolveSelection: flashResolver,
    });
    expect(gpResolved.selection.modelId).toBe("GLM-5.3-Flash");

    // worker 覆盖不会污染 general-purpose，反之亦然。
    const workerWithOverride = normalizeAgentProfiles([], {
      builtInModelSelectionOverrides: {
        worker: { providerId: "native-w", modelId: "worker-default" },
        "general-purpose": { providerId: "native-gp", modelId: "gp-default" },
      },
    });
    expect(workerWithOverride.find((p) => p.name === "worker")?.modelSelection?.modelId).toBe(
      "worker-default",
    );
    expect(
      workerWithOverride.find((p) => p.name === "general-purpose")?.modelSelection?.modelId,
    ).toBe("gp-default");
    expect(gpProfile.modelSelection?.modelId).toBe("gp-default");
  });

  it("同一 runtime 内 worker 与 general-purpose 各自读取独立覆盖槽位", async () => {
    const childModels: Array<{ modelId: string; agentType: string }> = [];
    const runtime = createTestAgentRuntime(
      createSessionId("independent-slots"),
      {
        mode: "yolo",
        governanceMode: "intent",
        workingDirectory: "/workspace/independent",
        subagents: {
          alwaysBackground: false,
          builtInModelSelectionOverrides: {
            worker: {
              providerId: "native-w",
              modelId: "worker-default",
              options: { reasoningLevel: "high" },
            },
            "general-purpose": { providerId: "native-gp", modelId: "gp-default" },
          },
        },
      },
      {
        eventStore: createTestSessionEventStore(),
        modelCatalogPort: CATALOG,
        modelFactory: createTestModelFactory({
          async generateText(_request: any, observation: any) {
            if (observation.invocationContext?.metadata?.querySource === "subagent") {
              childModels.push({ modelId: observation.model.modelId, agentType: "child" });
              return { finishReason: "stop", text: "done", usage: USAGE };
            }
            return { finishReason: "stop", text: "parent done", usage: USAGE };
          },
        }),
      },
    );
    try {
      const port = (runtime as any).subagentPort;
      await port.run({
        sessionId: runtime.sessionId,
        turnId: "turn_w",
        parentToolCallId: "call_w",
        agentType: "worker",
        description: "w",
        prompt: "w",
        workingDirectory: "/workspace/independent",
        workspaceRoot: "/workspace/independent",
        trace: {
          traceId: createTraceId(),
          spanId: "s1",
          sessionId: runtime.sessionId,
          turnId: "turn_w",
        },
      });
      await runtime.setExecutionState({ governanceMode: "native" });
      await port.run({
        sessionId: runtime.sessionId,
        turnId: "turn_gp",
        parentToolCallId: "call_gp",
        agentType: "general-purpose",
        description: "gp",
        prompt: "gp",
        workingDirectory: "/workspace/independent",
        workspaceRoot: "/workspace/independent",
        trace: {
          traceId: createTraceId(),
          spanId: "s2",
          sessionId: runtime.sessionId,
          turnId: "turn_gp",
        },
      });
      expect(childModels.map((item) => item.modelId)).toEqual(["worker-default", "gp-default"]);
    } finally {
      runtime.beginShutdown();
    }
  });

  it("同会话多 Worker 按任务显式指定模型 A / B 各自生效并准确展示在确认浮层，不改写全局默认", async () => {
    const globalOverrides = {
      worker: {
        providerId: "native-w",
        modelId: "worker-default",
        options: { reasoningLevel: "low" },
      },
    };
    const globalSnapshot = JSON.stringify(globalOverrides);
    const childObservations: Array<{
      providerId: string;
      modelId: string;
      level?: string;
      system: string;
    }> = [];
    const permissionRequests: any[] = [];
    let mainCalls = 0;
    const runtime = createTestAgentRuntime(
      createSessionId("worker-ab-models"),
      {
        mode: "build",
        governanceMode: "intent",
        workingDirectory: "/workspace/ab-models",
        subagents: { alwaysBackground: false, builtInModelSelectionOverrides: globalOverrides },
      },
      {
        eventStore: createTestSessionEventStore(),
        modelCatalogPort: CATALOG,
        permissionBroker: {
          async requestPermission(request: any) {
            permissionRequests.push(request);
            return { decision: "allow" as const };
          },
        },
        modelFactory: createTestModelFactory({
          async generateText(request: any, observation: any) {
            if (observation.invocationContext?.metadata?.querySource === "subagent") {
              childObservations.push({
                providerId: observation.model.providerId,
                modelId: observation.model.modelId,
                level: observation.model.options.reasoningLevel,
                system: systemTexts(request)[1] ?? "",
              });
              return { finishReason: "stop", text: "worker ok", usage: USAGE };
            }
            mainCalls++;
            if (mainCalls === 1) {
              return {
                finishReason: "tool-calls",
                text: "",
                usage: USAGE,
                toolCalls: [
                  {
                    id: "call_model_a",
                    name: "Agent",
                    input: {
                      description: "frontend",
                      prompt: "frontend task",
                      subagent_type: "worker",
                      role: "前端模型A",
                      model: "native-a/model-a",
                      reasoning_effort: "low",
                    },
                  },
                  {
                    id: "call_model_b",
                    name: "Agent",
                    input: {
                      description: "backend",
                      prompt: "backend task",
                      subagent_type: "worker",
                      role: "后端模型B",
                      model: "native-b/model-b",
                      reasoning_effort: "high",
                    },
                  },
                ],
              };
            }
            return { finishReason: "stop", text: "all workers done", usage: USAGE };
          },
        }),
      },
    );
    try {
      await runtime.executeTurn("run A and B");
      expect(childObservations).toHaveLength(2);
      const a = childObservations.find((item) => item.modelId === "model-a")!;
      const b = childObservations.find((item) => item.modelId === "model-b")!;
      expect(a).toMatchObject({ providerId: "native-a", modelId: "model-a", level: "low" });
      expect(a.system).toContain("acting as: 前端模型A.");
      expect(b).toMatchObject({ providerId: "native-b", modelId: "model-b", level: "high" });
      expect(b.system).toContain("acting as: 后端模型B.");

      const dispatches = permissionRequests
        .map((request) => request.workerDispatch)
        .filter(Boolean)
        .filter((item) => item.action === "dispatch");
      expect(dispatches).toHaveLength(2);
      expect(dispatches.find((item) => item.role === "前端模型A")).toMatchObject({
        resolvedModelLabel: "model-a · low",
      });
      expect(dispatches.find((item) => item.role === "后端模型B")).toMatchObject({
        resolvedModelLabel: "model-b · high",
      });

      // 全局默认未被单次显式模型改写：第三路不传 model 的 worker 仍走 worker-default。
      const port = (runtime as any).subagentPort;
      await port.run({
        sessionId: runtime.sessionId,
        turnId: "turn_after",
        parentToolCallId: "call_after",
        agentType: "worker",
        description: "after",
        prompt: "after",
        workingDirectory: "/workspace/ab-models",
        workspaceRoot: "/workspace/ab-models",
        trace: {
          traceId: createTraceId(),
          spanId: "s3",
          sessionId: runtime.sessionId,
          turnId: "turn_after",
        },
      });
      expect(childObservations[2]?.modelId).toBe("worker-default");
      expect(JSON.stringify(globalOverrides)).toBe(globalSnapshot);
    } finally {
      runtime.beginShutdown();
    }
  });

  it("显式把 antigravity-acp 模型指定给 worker（含 providerApiType 识别）在确认窗前拒绝并列出原生候选", async () => {
    const permissionRequests: any[] = [];
    const parentInputs: string[] = [];
    let childCalls = 0;
    const runtime = createTestAgentRuntime(
      createSessionId("reject-explicit-antigravity"),
      {
        mode: "yolo",
        governanceMode: "intent",
        workingDirectory: "/workspace/reject-ag",
        subagents: { alwaysBackground: false },
      },
      {
        eventStore: createTestSessionEventStore(),
        modelCatalogPort: CATALOG,
        permissionBroker: {
          async requestPermission(request: any) {
            permissionRequests.push(request);
            return { decision: "allow" as const };
          },
        },
        modelFactory: createTestModelFactory({
          async generateText(request: any, observation: any) {
            if (observation.invocationContext?.metadata?.querySource === "subagent") {
              childCalls++;
              return { finishReason: "stop", text: "should not run", usage: USAGE };
            }
            parentInputs.push(lastToolResultText(request.messages));
            if (parentInputs.length === 1) {
              return {
                finishReason: "tool-calls",
                text: "",
                usage: USAGE,
                toolCalls: [
                  {
                    id: "call_ag_worker",
                    name: "Agent",
                    input: {
                      description: "bad model",
                      prompt: "task",
                      subagent_type: "worker",
                      model: "agy-custom-provider/gemini-x",
                      reasoning_effort: "low",
                    },
                  },
                ],
              };
            }
            return { finishReason: "stop", text: "rejected", usage: USAGE };
          },
        }),
      },
    );
    try {
      await runtime.executeTurn("try antigravity worker");
      const feedback = parentInputs.at(-1) ?? "";
      expect(feedback).toContain("Antigravity ACP models cannot run as Zeno execution Workers");
      expect(feedback).toContain(NATIVE_CANDIDATE_A);
      expect(childCalls).toBe(0);
      expect(permissionRequests).toHaveLength(0);
    } finally {
      runtime.beginShutdown();
    }
  });

  it("worker 默认覆盖为 antigravity 或继承的父模型为 antigravity 时均拒绝启动并返回原生候选", async () => {
    // 1) 覆盖槽位写入 antigravity（绕过 UI 过滤）：启动背书的 assertWorkerModelAllowed 也必须拦截。
    const runtimeWithBadDefault = createTestAgentRuntime(
      createSessionId("bad-default-antigravity"),
      {
        mode: "yolo",
        governanceMode: "intent",
        workingDirectory: "/workspace/bad-default",
        subagents: {
          alwaysBackground: false,
          builtInModelSelectionOverrides: {
            worker: { providerId: "antigravity-acp", modelId: "gemini-y" },
          },
        },
      },
      {
        eventStore: createTestSessionEventStore(),
        modelCatalogPort: CATALOG,
        permissionBroker: {
          async requestPermission() {
            return { decision: "allow" as const };
          },
        },
      },
    );
    try {
      let caught: unknown;
      try {
        await (runtimeWithBadDefault as any).subagentPort.run({
          sessionId: runtimeWithBadDefault.sessionId,
          turnId: "turn_bad_default",
          parentToolCallId: "call_bad_default",
          agentType: "worker",
          description: "bad default",
          prompt: "p",
          workingDirectory: "/workspace/bad-default",
          workspaceRoot: "/workspace/bad-default",
          trace: {
            traceId: createTraceId(),
            spanId: "s_bad",
            sessionId: runtimeWithBadDefault.sessionId,
            turnId: "turn_bad_default",
          },
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toContain(
        "Antigravity ACP models cannot run as Zeno execution Workers",
      );
      expect((caught as Error).message).toContain(NATIVE_CANDIDATE_A);
      expect(isCoreError(caught)).toBe(true);
      expect((caught as { recoverable?: boolean }).recoverable).toBe(true);
      expect(String((caught as { code?: unknown }).code).toUpperCase()).toContain("CONFIGURATION");
    } finally {
      runtimeWithBadDefault.beginShutdown();
    }

    // 2) 父会话主模型本身是 Antigravity（Intent 层），worker 无覆盖且未显式指定 -> 继承命中 antigravity，可恢复拒绝。
    const parentInputs: string[] = [];
    const permissionRequests: any[] = [];
    const runtimeWithAgParent = createTestAgentRuntime(
      createSessionId("inherited-antigravity"),
      {
        mode: "yolo",
        governanceMode: "intent",
        modelSelection: {
          providerId: "antigravity-acp",
          modelId: "gemini-y",
          options: { reasoningLevel: "low" },
        },
        workingDirectory: "/workspace/inherit-ag",
        subagents: { alwaysBackground: false },
      },
      {
        eventStore: createTestSessionEventStore(),
        modelCatalogPort: CATALOG,
        permissionBroker: {
          async requestPermission(request: any) {
            permissionRequests.push(request);
            return { decision: "allow" as const };
          },
        },
        modelFactory: createTestModelFactory({
          async generateText(request: any, observation: any) {
            if (observation.invocationContext?.metadata?.querySource === "subagent") {
              throw new Error("antigravity child must never start");
            }
            parentInputs.push(lastToolResultText(request.messages));
            if (parentInputs.length === 1) {
              return {
                finishReason: "tool-calls",
                text: "",
                usage: USAGE,
                toolCalls: [
                  {
                    id: "call_inherit_ag",
                    name: "Agent",
                    input: { description: "w", prompt: "p", subagent_type: "worker" },
                  },
                ],
              };
            }
            return { finishReason: "stop", text: "handled", usage: USAGE };
          },
        }),
      },
    );
    try {
      await runtimeWithAgParent.executeTurn("run worker");
      const feedback = parentInputs.at(-1) ?? "";
      expect(feedback).toContain("Antigravity ACP models cannot run as Zeno execution Workers");
      expect(feedback).toContain(NATIVE_CANDIDATE_A);
      expect(permissionRequests).toHaveLength(0);
    } finally {
      runtimeWithAgParent.beginShutdown();
    }
  });

  it("externalTurnExecutor.supportsSelection 命中的外部账号模型同样禁止作为 worker；显式原生模型可在 Antigravity 父会话下正常执行", async () => {
    const externalExecutor = {
      supportsSelection: (selection: ModelSelection) =>
        selection.providerId === "account-antigravity",
    };
    expect(() =>
      assertWorkerModelAllowed(
        { providerId: "account-antigravity", modelId: "gemini-3-pro" },
        { externalTurnExecutor: externalExecutor, catalog: CATALOG },
      ),
    ).toThrow(/Antigravity ACP models cannot run as Zeno execution Workers/);

    // 同会话 Antigravity 意图层派发显式原生模型（前端模型 A）：应成功启动并跑在模型 A 上。
    const childModels: string[] = [];
    const runtime = createTestAgentRuntime(
      createSessionId("ag-parent-native-child"),
      {
        mode: "yolo",
        governanceMode: "intent",
        modelSelection: { providerId: "antigravity-acp", modelId: "gemini-y" },
        workingDirectory: "/workspace/ag-native-child",
        subagents: { alwaysBackground: false },
      },
      {
        eventStore: createTestSessionEventStore(),
        modelCatalogPort: CATALOG,
        permissionBroker: {
          async requestPermission() {
            return { decision: "allow" as const };
          },
        },
        modelFactory: createTestModelFactory({
          async generateText(request: any, observation: any) {
            if (observation.invocationContext?.metadata?.querySource === "subagent") {
              childModels.push(observation.model.modelId);
              return { finishReason: "stop", text: "native worker done", usage: USAGE };
            }
            if (childModels.length === 0) {
              return {
                finishReason: "tool-calls",
                text: "",
                usage: USAGE,
                toolCalls: [
                  {
                    id: "call_native_in_ag",
                    name: "Agent",
                    input: {
                      description: "native A",
                      prompt: "build frontend",
                      subagent_type: "worker",
                      model: "native-a/model-a",
                      reasoning_effort: "high",
                    },
                  },
                ],
              };
            }
            return { finishReason: "stop", text: "parent done", usage: USAGE };
          },
        }),
      },
    );
    try {
      await runtime.executeTurn("delegate native worker");
      expect(childModels).toEqual(["model-a"]);
    } finally {
      runtime.beginShutdown();
    }

    expect(buildGeneralPurposeSystemPrompt()).not.toContain("Zeno execution Worker");
  });
});
