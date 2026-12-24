import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createSessionId,
  SessionEventType,
  type ExecutionPort,
  type PermissionBrokerRequest,
} from "@zcode/contracts";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestModelFactory } from "./test-runtime-model.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { MemoryFileSystem } from "./memory-test-utils.js";

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

function createSuccessExecutionPort(executedCommands: string[]): ExecutionPort {
  return {
    async run(request) {
      executedCommands.push(
        typeof request.command === "object" && request.command && "command" in request.command
          ? String((request.command as { command?: unknown }).command ?? "")
          : JSON.stringify(request.command),
      );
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
}

function createIntentRuntime(input: {
  mode?: "build" | "guarded" | "yolo";
  calls: Array<{ file_path: string; content: string }>;
}) {
  const root = mkdtempSync(join(tmpdir(), "zcode-intent-grant-"));
  tempRoots.push(root);
  const workspace = join(root, "workspace");
  const experiments = join(root, "data", ".zcode", "experiments", "workspace-0123456789ab");
  mkdirSync(join(workspace, "src"), { recursive: true });
  mkdirSync(experiments, { recursive: true });
  const requests: PermissionBrokerRequest[] = [];
  const eventStore = createTestSessionEventStore();
  let modelCalls = 0;
  const runtime = createTestAgentRuntime(
    createSessionId(`intent-grant-${Date.now()}`),
    {
      mode: input.mode ?? "build",
      governanceMode: "intent",
      workingDirectory: workspace,
      experimentsDirectory: experiments,
    },
    {
      eventStore,
      fileSystemPort: new MemoryFileSystem({}),
      permissionBroker: {
        async requestPermission(request) {
          requests.push(request);
          return { decision: "allow" };
        },
      },
      modelFactory: createTestModelFactory({
        async generateText() {
          const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
          modelCalls++;
          if (modelCalls === 1) {
            return {
              finishReason: "tool-calls",
              text: "",
              usage,
              toolCalls: [
                { id: "intent-write-1", name: "Write", input: input.calls[0]! },
                { id: "intent-write-2", name: "Write", input: input.calls[1]! },
              ],
            };
          }
          return { finishReason: "stop", text: "done", usage };
        },
      }),
    },
  );
  return { runtime, requests, workspace, eventStore, sessionId: runtime.sessionId };
}

describe("Intent strict layering and per-turn command-run authorization", () => {
  it("denies direct project writes from the main agent without asking for a lease", async () => {
    const root = mkdtempSync(join(tmpdir(), "zcode-intent-strict-"));
    tempRoots.push(root);
    const target = join(root, "a.ts");
    const { runtime, requests, eventStore, sessionId } = createIntentRuntime({
      calls: [
        { content: "one", file_path: target },
        { content: "two", file_path: target },
      ],
    });

    await runtime.executeTurn("edit source");

    expect(requests).toEqual([]);
    expect((runtime as unknown as { intentGrants?: unknown }).intentGrants).toBeUndefined();
    expect(runtime.isIntentCommandRunAuthorized?.()).toBe(false);
    const events = await eventStore.getEvents(sessionId);
    const denied = events.filter((event) => event.type === SessionEventType.PermissionDenied);
    expect(denied.length).toBeGreaterThanOrEqual(2);
    for (const event of denied) {
      expect(event.payload.reason).toContain("execution Worker");
    }
  });

  it("grants turn commands once on allowTurn (grantTurnCommandRun) and re-asks on the next turn", async () => {
    const root = mkdtempSync(join(tmpdir(), "zcode-intent-command-run-"));
    tempRoots.push(root);
    const workspace = join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const requests: PermissionBrokerRequest[] = [];
    const executedCommands: string[] = [];
    let phase = 1;
    let mainStep = 0;
    const runtime = createTestAgentRuntime(
      createSessionId("intent-command-run"),
      {
        mode: "yolo",
        governanceMode: "intent",
        workingDirectory: workspace,
        bashShellSelection: {
          dialect: "posix",
          source: "auto-detected",
          display: { name: "bash" },
        },
      },
      {
        eventStore: createTestSessionEventStore(),
        executionPort: createSuccessExecutionPort(executedCommands),
        permissionBroker: {
          async requestPermission(request) {
            requests.push(request);
            return { decision: "allow", grantTurnCommandRun: true };
          },
        },
        modelFactory: createTestModelFactory({
          async generateText() {
            const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
            if (phase === 1) {
              mainStep++;
              if (mainStep === 1)
                return {
                  finishReason: "tool-calls",
                  text: "",
                  usage,
                  toolCalls: [{ id: "run-1", name: "Bash", input: { command: "npm run build" } }],
                };
              if (mainStep === 2)
                return {
                  finishReason: "tool-calls",
                  text: "",
                  usage,
                  toolCalls: [{ id: "run-2", name: "Bash", input: { command: "npm test" } }],
                };
              if (mainStep === 3)
                return {
                  finishReason: "tool-calls",
                  text: "",
                  usage,
                  toolCalls: [{ id: "run-3", name: "Bash", input: { command: "npm run lint" } }],
                };
              return { finishReason: "stop", text: "turn one done", usage };
            }
            mainStep++;
            if (mainStep === 5)
              return {
                finishReason: "tool-calls",
                text: "",
                usage,
                toolCalls: [{ id: "run-4", name: "Bash", input: { command: "npm pack" } }],
              };
            return { finishReason: "stop", text: "turn two done", usage };
          },
        }),
      },
    );

    await runtime.executeTurn("run three experiment commands");
    expect(executedCommands).toHaveLength(3);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      approvalMode: "user-once",
      optionsPolicy: "command-run-turn-allow",
      reasonCode: "intentCommandRun",
      ruleId: "mode.intent.commandRun",
      toolName: "Bash",
      intentCommandRun: {
        confirmReason: expect.objectContaining({ kind: expect.any(String) }),
        command: "npm run build",
        cwd: workspace,
        dangerous: false,
        executionMode: "yolo",
      },
    });
    // 轮末收回：授权不跨轮、不持久化。
    expect(runtime.isIntentCommandRunAuthorized?.()).toBe(false);

    mainStep = 4;
    phase = 2;
    await runtime.executeTurn("run one more command on a new turn");
    expect(executedCommands).toHaveLength(4);
    expect(requests).toHaveLength(2);
    expect(requests[1]).toMatchObject({
      ruleId: "mode.intent.commandRun",
      intentCommandRun: { command: "npm pack", executionMode: "yolo" },
    });
  });

  it("adjudicates dangerous commands by execution policy after the per-turn grant", async () => {
    const root = mkdtempSync(join(tmpdir(), "zcode-intent-guarded-"));
    tempRoots.push(root);
    const workspace = join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const requests: PermissionBrokerRequest[] = [];
    let mainStep = 0;
    const runtime = createTestAgentRuntime(
      createSessionId("intent-guarded-command"),
      {
        mode: "guarded",
        governanceMode: "intent",
        workingDirectory: workspace,
        bashShellSelection: {
          dialect: "posix",
          source: "auto-detected",
          display: { name: "bash" },
        },
      },
      {
        eventStore: createTestSessionEventStore(),
        permissionBroker: {
          async requestPermission(request) {
            requests.push(request);
            return { decision: "deny", reason: "denied in test" };
          },
        },
        modelFactory: createTestModelFactory({
          async generateText() {
            const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
            mainStep++;
            if (mainStep === 1)
              return {
                finishReason: "tool-calls",
                text: "",
                usage,
                toolCalls: [{ id: "g-1", name: "Bash", input: { command: "rm -rf fixture" } }],
              };
            return { finishReason: "stop", text: "done", usage };
          },
        }),
      },
    );

    await runtime.executeTurn("run dangerous experiment command");
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      approvalMode: "user-once",
      ruleId: "mode.intent.commandRun",
      intentCommandRun: { dangerous: true, executionMode: "guarded" },
    });
  });

  it("requires user-once for dangerous commands after the per-turn grant under Guarded", async () => {
    const root = mkdtempSync(join(tmpdir(), "zcode-intent-guarded-dangerous-"));
    tempRoots.push(root);
    const workspace = join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const requests: PermissionBrokerRequest[] = [];
    const executedCommands: string[] = [];
    let mainStep = 0;
    const runtime = createTestAgentRuntime(
      createSessionId("intent-guarded-authorized-dangerous"),
      {
        mode: "guarded",
        governanceMode: "intent",
        workingDirectory: workspace,
        bashShellSelection: {
          dialect: "posix",
          source: "auto-detected",
          display: { name: "bash" },
        },
      },
      {
        eventStore: createTestSessionEventStore(),
        executionPort: createSuccessExecutionPort(executedCommands),
        permissionBroker: {
          async requestPermission(request) {
            requests.push(request);
            // 模拟用户在第一条 Intent 命令确认卡选了 allowTurn（grantTurnCommandRun），第二条危险命令为单次确认 allowOnce。
            return request.ruleId === "mode.intent.commandRun"
              ? { decision: "allow", grantTurnCommandRun: true }
              : { decision: "allow" };
          },
        },
        modelFactory: createTestModelFactory({
          async generateText() {
            const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
            mainStep++;
            if (mainStep === 1)
              return {
                finishReason: "tool-calls",
                text: "",
                usage,
                toolCalls: [{ id: "g-safe", name: "Bash", input: { command: "npm test" } }],
              };
            if (mainStep === 2)
              return {
                finishReason: "tool-calls",
                text: "",
                usage,
                toolCalls: [{ id: "g-danger", name: "Bash", input: { command: "rm -rf fixture" } }],
              };
            return { finishReason: "stop", text: "done", usage };
          },
        }),
      },
    );

    await runtime.executeTurn("run safe then dangerous experiment commands");
    expect(executedCommands).toHaveLength(2);
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({
      approvalMode: "user-once",
      ruleId: "mode.intent.commandRun",
      reasonCode: "intentCommandRun",
      intentCommandRun: { command: "npm test", dangerous: false, executionMode: "guarded" },
    });
    expect(requests[1]).toMatchObject({
      approvalMode: "user-once",
      reasonCode: "dangerousCommand",
      toolName: "Bash",
    });
    expect(requests[1]?.ruleId).toMatch(/^safety\./);
    expect(requests[1]?.intentCommandRun).toBeUndefined();
    expect(runtime.isIntentCommandRunAuthorized?.()).toBe(false);
  });

  it("does not pass the parent per-turn command authorization to a dispatched Worker", async () => {
    const root = mkdtempSync(join(tmpdir(), "zcode-intent-worker-no-inherit-"));
    tempRoots.push(root);
    const workspace = join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const requests: PermissionBrokerRequest[] = [];
    const executedCommands: string[] = [];
    let mainCalls = 0;
    let childCalls = 0;
    const runtime = createTestAgentRuntime(
      createSessionId("intent-worker-no-inherit"),
      {
        mode: "yolo",
        governanceMode: "intent",
        workingDirectory: workspace,
        bashShellSelection: {
          dialect: "posix",
          source: "auto-detected",
          display: { name: "bash" },
        },
        subagents: {
          alwaysBackground: false,
          profiles: [
            {
              name: "plan-worker",
              description: "worker with user-configured plan (Intent) permission mode",
              source: "user",
              permissionMode: "plan",
              systemPrompt: "fixture",
              tools: ["Bash"],
            },
          ],
        },
      },
      {
        eventStore: createTestSessionEventStore(),
        executionPort: createSuccessExecutionPort(executedCommands),
        permissionBroker: {
          async requestPermission(request) {
            requests.push(request);
            // 父派发确认允许；Worker 自身（Intent 子权限）仍会请求本轮命令授权，这里拒绝以便只验证请求形态。
            return request.toolName === "Agent"
              ? { decision: "allow" }
              : { decision: "deny", reason: "denied in test" };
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
              if (childCalls === 1)
                return {
                  finishReason: "tool-calls",
                  text: "",
                  usage,
                  toolCalls: [{ id: "worker-run", name: "Bash", input: { command: "npm test" } }],
                };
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
                      subagent_type: "plan-worker",
                    },
                  },
                ],
              };
            return { finishReason: "stop", text: "parent done", usage };
          },
        }),
      },
    );
    // 父会话已授权本轮运行命令；子代理必须在自己的 Build 策略下单独询问，不继承该布尔。
    runtime.grantIntentCommandRun?.();
    expect(runtime.isIntentCommandRunAuthorized?.()).toBe(true);

    const result = await runtime.executeTurn("delegate under an authorized parent turn");
    expect(result.response).toBe("parent done");
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({
      approvalMode: "user-once",
      optionsPolicy: "worker-dispatch-turn-allow",
      ruleId: "mode.intent.workerDispatch",
      workerDispatch: {
        action: "dispatch",
        agentType: "plan-worker",
        effectivePermissionMode: "plan",
        permissionSource: "user-profile",
      },
    });
    expect(requests[1]).toMatchObject({
      approvalMode: "user-once",
      optionsPolicy: "command-run-turn-allow",
      ruleId: "mode.intent.commandRun",
      reasonCode: "intentCommandRun",
      toolName: "Bash",
      intentCommandRun: { command: "npm test", executionMode: "yolo" },
    });
    expect(executedCommands).toHaveLength(0);
  });

  it("clears the authorization on Native <-> Intent switches", async () => {
    const root = mkdtempSync(join(tmpdir(), "zcode-intent-clear-"));
    tempRoots.push(root);
    const target = join(root, "a.ts");
    const { runtime } = createIntentRuntime({
      calls: [
        { content: "one", file_path: target },
        { content: "two", file_path: target },
      ],
    });
    runtime.grantIntentCommandRun?.();
    expect(runtime.isIntentCommandRunAuthorized?.()).toBe(true);
    await runtime.setExecutionState({ governanceMode: "native" });
    expect(runtime.isIntentCommandRunAuthorized?.()).toBe(false);
    runtime.grantIntentCommandRun?.();
    expect(runtime.isIntentCommandRunAuthorized?.()).toBe(false);
    await runtime.setExecutionState({ governanceMode: "intent" });
    expect(runtime.isIntentCommandRunAuthorized?.()).toBe(false);
  });

  it("resolves worker dispatch context with user-profile permission priority and runs the approved worker", async () => {
    const parentRequests: PermissionBrokerRequest[] = [];
    const executedCommands: string[] = [];
    let mainCalls = 0;
    let childCalls = 0;
    const runtime = createTestAgentRuntime(
      createSessionId("intent-worker-dispatch-context"),
      {
        mode: "build",
        governanceMode: "intent",
        workingDirectory: "/workspace/project",
        bashShellSelection: {
          dialect: "posix",
          source: "auto-detected",
          display: { name: "bash" },
        },
        subagents: {
          alwaysBackground: false,
          profiles: [
            {
              name: "fixture-worker",
              description: "writable worker",
              source: "user",
              permissionMode: "bypassPermissions",
              systemPrompt: "fixture",
              tools: ["Bash"],
            },
          ],
        },
      },
      {
        eventStore: createTestSessionEventStore(),
        executionPort: createSuccessExecutionPort(executedCommands),
        permissionBroker: {
          async requestPermission(request) {
            parentRequests.push(request);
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
              if (childCalls === 1)
                return {
                  finishReason: "tool-calls",
                  text: "",
                  usage,
                  toolCalls: [
                    { id: "worker-run", name: "Bash", input: { command: "rm -rf fixture" } },
                  ],
                };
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
                      role: "builder",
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
    expect(parentRequests).toHaveLength(1);
    expect(parentRequests[0]).toMatchObject({
      approvalMode: "user-once",
      optionsPolicy: "worker-dispatch-turn-allow",
      reasonCode: "intentWorkerDispatch",
      ruleId: "mode.intent.workerDispatch",
      toolName: "Agent",
      workerDispatch: {
        action: "dispatch",
        agentType: "fixture-worker",
        role: "builder",
        description: "delegate",
        prompt: "do the work",
        effectivePermissionMode: "yolo",
        permissionSource: "user-profile",
      },
    });
    expect(executedCommands).toHaveLength(1);
  });
});
