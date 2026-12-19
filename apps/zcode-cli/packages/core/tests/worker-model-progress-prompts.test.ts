import { describe, expect, it, vi } from "vitest";
import {
  CoreErrorType,
  SessionEventType,
  createSessionId,
  isCoreError,
  modelMessageContentToText,
  type ExecutionPort,
  type ModelCatalogEntry,
  type SessionEvent,
} from "@zcode/contracts";
import { resolveWorkerModelSelection } from "../src/runtime/helpers/subagent-selection.js";
import {
  SUBAGENT_RECENT_ACTIONS_LIMIT,
  formatBackgroundWorkerProgressTail,
  noteSubagentActivity,
  BACKGROUND_WORKER_PROGRESS_MAX_CHARS,
} from "../src/subagent/background-stall.js";
import {
  InMemoryRuntimeTaskRegistry,
  type RuntimeTaskSnapshot,
} from "../src/runtime-task/registry.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestModelFactory } from "./test-runtime-model.js";
import { createTestSessionEventStore } from "./test-event-store.js";

function catalogEntry(
  providerId: string,
  modelId: string,
  reasoningLevels: string[],
  options: { defaultReasoningLevel?: string; current?: boolean } = {},
): ModelCatalogEntry {
  return {
    providerId,
    modelId,
    reasoningLevels,
    ...(options.defaultReasoningLevel
      ? { defaultReasoningLevel: options.defaultReasoningLevel }
      : {}),
    current: options.current ?? false,
  };
}

const CATALOG: ModelCatalogEntry[] = [
  catalogEntry("test", "main", ["low", "medium", "high"], {
    defaultReasoningLevel: "medium",
    current: true,
  }),
  catalogEntry("acme", "worker", ["low", "high"], { defaultReasoningLevel: "low" }),
  catalogEntry("acme", "text-only", []),
];

function captureError(action: () => unknown): Error {
  try {
    action();
  } catch (error) {
    return error as Error;
  }
  throw new Error("Expected action to throw");
}

describe("Worker 模型解析链", () => {
  it("显式 model + reasoning_effort 走目录校验并返回匹配档位", () => {
    const listModels = vi.fn(() => CATALOG);
    const result = resolveWorkerModelSelection({
      explicitModel: "acme/worker",
      explicitReasoningEffort: "HIGH",
      parentSelection: { providerId: "test", modelId: "main" },
      catalog: { listModels },
    });
    expect(result).toEqual({
      source: "explicit",
      hasConcreteModel: true,
      selection: {
        providerId: "acme",
        modelId: "worker",
        options: { reasoningLevel: "high" },
      },
    });
    expect(listModels).toHaveBeenCalledTimes(1);
  });

  it("显式只给 reasoning_effort 时对父会话/默认模型校验档位", () => {
    const result = resolveWorkerModelSelection({
      explicitReasoningEffort: "low",
      parentSelection: {
        providerId: "test",
        modelId: "main",
        options: { reasoningLevel: "high" },
      },
      catalog: { listModels: () => CATALOG },
    });
    expect(result).toMatchObject({
      source: "explicit",
      hasConcreteModel: true,
      selection: {
        providerId: "test",
        modelId: "main",
        options: { reasoningLevel: "low" },
      },
    });
  });

  it("显式模型非法时报错并列出候选，不静默回落父模型", () => {
    const error = captureError(() =>
      resolveWorkerModelSelection({
        explicitModel: "missing/model",
        parentSelection: { providerId: "test", modelId: "main" },
        catalog: { listModels: () => CATALOG },
      }),
    );
    expect(isCoreError(error)).toBe(true);
    expect((error as { type?: string }).type).toBe(CoreErrorType.ConfigurationError);
    expect(error.message).toContain("missing/model");
    expect(error.message).toContain("Available models");
    expect(error.message).toContain("acme/worker");
    expect(error.message).toContain("test/main [current]");
  });

  it("显式思考档位非法时报错并列出该模型支持的档位，不静默回落", () => {
    const error = captureError(() =>
      resolveWorkerModelSelection({
        explicitModel: "acme/worker",
        explicitReasoningEffort: "turbo",
        parentSelection: { providerId: "test", modelId: "main" },
        catalog: { listModels: () => CATALOG },
      }),
    );
    expect(isCoreError(error)).toBe(true);
    expect(error.message).toContain('"turbo"');
    expect(error.message).toContain("acme/worker");
    expect(error.message).toContain("low, high");
    const noLevels = captureError(() =>
      resolveWorkerModelSelection({
        explicitModel: "acme/text-only",
        explicitReasoningEffort: "high",
        catalog: { listModels: () => CATALOG },
      }),
    );
    expect(noLevels.message).toContain("has no reasoning efforts");
    expect(noLevels.message).toContain("omit");
  });

  it("未显式指定时读取 runtime Worker 默认，且不查询模型目录", () => {
    const listModels = vi.fn(() => CATALOG);
    const result = resolveWorkerModelSelection({
      defaultModel: "acme/worker",
      defaultReasoningEffort: "high",
      parentSelection: { providerId: "test", modelId: "main" },
      catalog: { listModels },
    });
    expect(result).toEqual({
      source: "default",
      hasConcreteModel: true,
      selection: {
        providerId: "acme",
        modelId: "worker",
        options: { reasoningLevel: "high" },
      },
    });
    expect(listModels).not.toHaveBeenCalled();
  });

  it("无显式与默认时继承主会话，且不查询模型目录", () => {
    const listModels = vi.fn(() => CATALOG);
    const parent = {
      providerId: "test",
      modelId: "main",
      options: { reasoningLevel: "medium" },
    };
    const result = resolveWorkerModelSelection({
      parentSelection: parent,
      catalog: { listModels },
    });
    expect(result).toEqual({ source: "inherited", hasConcreteModel: false, selection: parent });
    expect(result.selection).not.toBe(parent);
    expect(listModels).not.toHaveBeenCalled();
  });

  it("非法默认模型直接配置错误，不回落父模型", () => {
    const error = captureError(() =>
      resolveWorkerModelSelection({
        defaultModel: "not-a-picker-value",
        parentSelection: { providerId: "test", modelId: "main" },
      }),
    );
    expect(isCoreError(error)).toBe(true);
    expect(error.message).toContain("Invalid workerDefaultModel");
  });
});

function createBackgroundWorker(
  overrides: Partial<RuntimeTaskSnapshot> = {},
): RuntimeTaskSnapshot {
  return {
    taskId: "worker_1",
    agentId: "worker_1",
    agentType: "general-purpose",
    description: "Implement Ticket 04",
    isBackgrounded: true,
    status: "running",
    type: "local_agent",
    startedAt: new Date(0),
    ...overrides,
  };
}

function childEvent(type: SessionEvent["type"], payload: Record<string, unknown>): SessionEvent {
  return {
    id: `event-${type}` as never,
    sessionId: "child" as never,
    type,
    timestamp: new Date(),
    traceId: "trace" as never,
    sequenceNumber: 1,
    payload,
  };
}

describe("后台 Worker 进度尾", () => {
  it("没有运行中的后台 Worker 时返回 undefined（零追加）", () => {
    const registry = new InMemoryRuntimeTaskRegistry();
    expect(formatBackgroundWorkerProgressTail(registry)).toBeUndefined();

    registry.register(createBackgroundWorker({ isBackgrounded: false, taskId: "fg", agentId: "fg" }));
    expect(formatBackgroundWorkerProgressTail(registry)).toBeUndefined();

    registry.register(createBackgroundWorker({ status: "completed", taskId: "done", agentId: "done" }));
    expect(formatBackgroundWorkerProgressTail(registry)).toBeUndefined();
  });

  it("只保留最近 5 步动作摘要并限制总量约 150 token", () => {
    const registry = new InMemoryRuntimeTaskRegistry();
    registry.register(createBackgroundWorker());
    for (let index = 1; index <= 8; index++) {
      const toolCallId = `call-${index}`;
      noteSubagentActivity(
        registry,
        "worker_1",
        childEvent(SessionEventType.ToolCallScheduled, {
          toolCallId,
          toolName: index % 2 === 0 ? "Read" : "Bash",
          input: { command: `command-${index}`, file_path: `/repo/file-${index}.ts` },
        }),
        1_000 + index,
      );
      noteSubagentActivity(
        registry,
        "worker_1",
        childEvent(SessionEventType.ToolCallResult, {
          toolCallId,
          toolName: index % 2 === 0 ? "Read" : "Bash",
        }),
        1_050 + index,
      );
    }
    const task = registry.get("worker_1");
    expect(task?.activity?.recentActions).toHaveLength(SUBAGENT_RECENT_ACTIONS_LIMIT);
    expect(task?.activity?.recentActions?.some((action) => action.summary.includes("command-1"))).toBe(
      false,
    );
    const tail = formatBackgroundWorkerProgressTail(registry);
    expect(tail).toBeDefined();
    // 落盘的是原始正文，投影时按 task_status 来源统一包裹 system-reminder。
    expect(tail).not.toContain("<system-reminder>");
    expect(tail).toContain("worker_1");
    expect(tail).toContain("Implement Ticket 04");
    expect(tail).toContain("command-8");
    expect(tail).not.toContain("command-1 ");
    expect(tail!.length).toBeLessThanOrEqual(BACKGROUND_WORKER_PROGRESS_MAX_CHARS + 40);
  });
});

describe("Worker 模型与进度尾接线", () => {
  it("runtime config Worker 默认经 Agent 工具传给子代理", async () => {
    const childModels: Array<{
      providerId: string;
      modelId: string;
      reasoningLevel: string | undefined;
    }> = [];
    let parentCalls = 0;
    const runtime = createTestAgentRuntime(
      createSessionId("worker-default-wiring"),
      {
        mode: "yolo",
        workingDirectory: "/workspace/worker-default",
        workerDefaultModel: "acme/worker",
        workerDefaultReasoningEffort: "high",
        subagents: { alwaysBackground: false },
      },
      {
        eventStore: createTestSessionEventStore(),
        modelFactory: createTestModelFactory({
          async generateText(_request, observation) {
            const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
            const child =
              (observation.invocationContext?.metadata as { querySource?: string })
                ?.querySource === "subagent";
            if (child) {
              childModels.push({
                providerId: observation.model.providerId,
                modelId: observation.model.modelId,
                reasoningLevel: observation.model.options.reasoningLevel,
              });
              return { finishReason: "stop", text: "worker done", usage };
            }
            if (++parentCalls === 1) {
              return {
                finishReason: "tool-calls",
                text: "",
                usage,
                toolCalls: [
                  {
                    id: "worker-default-call",
                    name: "Agent",
                    input: {
                      description: "Use default worker",
                      prompt: "Do the delegated work.",
                      role: "Implementer",
                    },
                  },
                ],
              };
            }
            return { finishReason: "stop", text: "done", usage };
          },
        }),
      },
    );
    await runtime.executeTurn("delegate");
    expect(childModels).toEqual([
      { providerId: "acme", modelId: "worker", reasoningLevel: "high" },
    ]);
  });

  it("非法显式模型经 Agent 工具返回候选错误且不启动子代理", async () => {
    const parentMessages: unknown[][] = [];
    let parentCalls = 0;
    let childCalls = 0;
    const runtime = createTestAgentRuntime(
      createSessionId("worker-explicit-invalid"),
      { mode: "yolo", workingDirectory: "/workspace/worker-invalid" },
      {
        eventStore: createTestSessionEventStore(),
        modelCatalogPort: { listModels: () => CATALOG },
        modelFactory: createTestModelFactory({
          async generateText(request, observation) {
            const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
            const child =
              (observation.invocationContext?.metadata as { querySource?: string })
                ?.querySource === "subagent";
            if (child) {
              childCalls++;
              return { finishReason: "stop", text: "child done", usage };
            }
            parentMessages.push(request.messages);
            if (++parentCalls === 1) {
              return {
                finishReason: "tool-calls",
                text: "",
                usage,
                toolCalls: [
                  {
                    id: "worker-explicit-invalid-call",
                    name: "Agent",
                    input: {
                      description: "Bad explicit model",
                      prompt: "Do the delegated work.",
                      model: "missing/model",
                    },
                  },
                ],
              };
            }
            return { finishReason: "stop", text: "done", usage };
          },
        }),
      },
    );
    await runtime.executeTurn("delegate");
    expect(childCalls).toBe(0);
    const errorText = JSON.stringify(parentMessages)
      .replace(/\\n/gu, " ")
      .replace(/\\"/gu, '"');
    expect(errorText).toContain("missing/model");
    expect(errorText).toContain("Available models");
    expect(errorText).toContain("acme/worker");
  });

  it("用户发起新一轮时把运行中后台 Worker 进度作为持久化提醒追加一次", async () => {
    const registry = new InMemoryRuntimeTaskRegistry();
    registry.register(
      createBackgroundWorker({
        activity: {
          lastProgressAt: 1,
          runningTools: [],
          waitingForPermission: false,
          recentActions: [
            { at: 1, summary: "Bash: pnpm test" },
            { at: 2, summary: "Read: src/runtime/methods/subagent.ts" },
          ],
        },
      }),
    );
    const captured: Array<{ messages: Array<{ role?: string; content: unknown }> }> = [];
    const runtime = createTestAgentRuntime(
      createSessionId("worker-progress-tail-wiring"),
      { mode: "yolo", workingDirectory: "/workspace/worker-progress" },
      {
        eventStore: createTestSessionEventStore(),
        runtimeTaskRegistry: registry,
        modelFactory: createTestModelFactory({
          async generateText(request) {
            captured.push(request as typeof captured[number]);
            return {
              finishReason: "stop",
              text: "the worker is running",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          },
        }),
      },
    );
    await runtime.executeTurn("What is the worker doing?");
    expect(captured).toHaveLength(1);
    const messages = captured[0]!.messages;
    const systemText = JSON.stringify(messages.filter((message) => message.role === "system"));
    expect(systemText).not.toContain("worker_1");
    const userText = messages
      .filter((message) => message.role === "user")
      .map((message) => modelMessageContentToText(message.content as never))
      .join("\n");
    expect(userText).toContain("What is the worker doing?");
    expect(userText).toContain("Background Workers still running (1)");
    expect(userText).toContain("worker_1");
    expect(userText).toContain("pnpm test");
  });

  it("工具循环与下一轮请求逐字节重放上一请求的全部消息，进度变化不改写历史", async () => {
    const registry = new InMemoryRuntimeTaskRegistry();
    registry.register(
      createBackgroundWorker({
        activity: {
          lastProgressAt: 1,
          runningTools: [],
          waitingForPermission: false,
          recentActions: [{ at: 1, summary: "Bash: step-one" }],
        },
      }),
    );
    const requests: Array<{ messages: unknown[] }> = [];
    let call = 0;
    const runtime = createTestAgentRuntime(
      createSessionId("worker-progress-tail-cache"),
      { mode: "yolo", workingDirectory: "/workspace/worker-progress-cache" },
      {
        eventStore: createTestSessionEventStore(),
        runtimeTaskRegistry: registry,
        modelFactory: createTestModelFactory({
          async generateText(request) {
            requests.push(structuredClone(request) as (typeof requests)[number]);
            call += 1;
            // 每次请求之间 Worker 都在推进：旧实现会把新快照拼进同一条 user 消息，破坏前缀。
            registry.update("worker_1", (task) => ({
              ...task,
              activity: {
                ...task.activity!,
                recentActions: [{ at: call + 1, summary: `Bash: step-${call + 1}` }],
              },
            }));
            if (call === 1) {
              return {
                finishReason: "tool-calls",
                text: "",
                toolCalls: [{ id: "glob-1", name: "Glob", input: { pattern: "*.none" } }],
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              };
            }
            return {
              finishReason: "stop",
              text: "done",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          },
        }),
      },
    );
    await runtime.executeTurn("first question");
    await runtime.executeTurn("second question");
    expect(requests).toHaveLength(3);
    const serialized = requests.map((request) => request.messages.map((message) => JSON.stringify(message)));
    // 同一轮工具循环：第一次请求的全部消息原样是第二次请求的前缀（最后一条可能被打上缓存标记，按内容比较）。
    const stripCache = (value: string) =>
      value.replace(/,"cacheControl":\{"type":"ephemeral"\}/gu, "");
    for (const [index, message] of serialized[0]!.entries()) {
      expect(stripCache(serialized[1]![index]!)).toBe(stripCache(message));
    }
    // 下一轮：上一轮请求的全部消息仍原样保留在前缀里。
    for (const [index, message] of serialized[1]!.entries()) {
      expect(stripCache(serialized[2]![index]!)).toBe(stripCache(message));
    }
    const allText = serialized[2]!.join("\n");
    // 第一轮只追加 step-one 一次；工具循环中途的进度变化（step-2）不写入历史；第二轮追加新快照。
    expect(allText.split("step-one").length - 1).toBe(1);
    expect(allText).not.toContain("step-2");
    expect(allText).toContain("step-3");
  });
});

describe("通用 Worker 的 role 与验收要求", () => {
  it("进入系统提示且 role 不扩大 Plan 父会话的权限天花板", async () => {
    const executedCommands: string[] = [];
    const readerChildResults: string[] = [];
    const childSystemPrompts: string[] = [];
    let mainCalls = 0;
    let childCalls = 0;
    const executionPort: ExecutionPort = {
      async run(request) {
        executedCommands.push(JSON.stringify(request.command));
        const now = new Date();
        return {
          status: "completed",
          exitCode: 0,
          stdout: { text: "ok", bytes: 2, truncated: false },
          stderr: { text: "", bytes: 0, truncated: false },
          durationMs: 1,
          timedOut: false,
          cancelled: false,
          startedAt: now,
          completedAt: now,
        };
      },
    } as ExecutionPort;
    const runtime = createTestAgentRuntime(createSessionId("worker-role-plan"), {
      mode: "build",
      planEnabled: true,
      workingDirectory: "/workspace/worker-role-plan",
      bashShellSelection: { dialect: "posix", source: "auto-detected", display: { name: "bash" } },
      subagents: { alwaysBackground: false },
    }, {
      eventStore: createTestSessionEventStore(),
      executionPort,
      permissionBroker: {
        async requestPermission() {
          throw new Error("Plan-denied tool must not ask for approval");
        },
      },
      modelFactory: createTestModelFactory({
        async generateText(request, observation) {
          const child =
            (observation.invocationContext?.metadata as { querySource?: string })?.querySource ===
            "subagent";
          const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
          if (child) {
            childCalls++;
            if (childCalls === 1) {
              childSystemPrompts.push(JSON.stringify(request.messages));
              return {
                finishReason: "tool-calls",
                text: "",
                usage,
                toolCalls: [
                  { id: "worker-plan-rm", name: "Bash", input: { command: "rm -rf fixture" } },
                ],
              };
            }
            readerChildResults.push(JSON.stringify(request.messages));
            return { finishReason: "stop", text: "child done", usage };
          }
          if (++mainCalls === 1) {
            return {
              finishReason: "tool-calls",
              text: "",
              usage,
              toolCalls: [
                {
                  id: "worker-agent",
                  name: "Agent",
                  input: {
                    description: "Implement worker",
                    prompt: "Do the delegated work.",
                    role: "Backend implementer",
                    acceptance_criteria: "Tests pass and report real commands",
                  },
                },
              ],
            };
          }
          return { finishReason: "stop", text: "done", usage };
        },
      }),
    });
    await runtime.executeTurn("delegate");

    const childSystem = childSystemPrompts[0] ?? "";
    expect(childSystem).toContain("Backend implementer");
    expect(childSystem).toContain("Tests pass and report real commands");
    expect(childSystem).toContain("never merge, rebase, push");
    expect(childSystem).toContain("Never call ExitPlanMode");
    expect(executedCommands).toEqual([]);
    expect(
      readerChildResults.some((text) =>
        text.includes("Plan mode only allows read-only, non-destructive tools"),
      ),
    ).toBe(true);
  });
});

