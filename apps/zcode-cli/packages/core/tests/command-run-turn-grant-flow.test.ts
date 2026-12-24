import { describe, expect, it, vi } from "vitest";
import {
  createSessionId,
  createToolCallId,
  type CollaborationMode,
  type ExecutionPort,
  type PermissionBrokerRequest,
  type PermissionBrokerResult,
  type SessionModePort,
} from "@zcode/contracts";
import { PermissionService } from "../src/permission/service.js";
import { createToolExecutor } from "../src/tool/executor.js";
import { createToolRegistry } from "../src/tool/registry.js";
import { bashToolEntry } from "../src/tool/handlers/bash.js";
import type { ToolEntry } from "../src/tool/types.js";

const {
  validateInput: _validateInput,
  resolvePermissionCapability: _resolvePermissionCapability,
  resolvePermissionRulePolicy: _resolvePermissionRulePolicy,
  runtimeInputSchema: _runtimeInputSchema,
  runtimeOutputSchema: _runtimeOutputSchema,
  resolveTimeoutBudgetMs: _resolveTimeoutBudgetMs,
  formatModelContent: _formatModelContent,
  formatPersistedModelContent: _formatPersistedModelContent,
  isModelContentBounded: _isModelContentBounded,
  ...agentBaseEntry
} = bashToolEntry;

// 不触发真实子代理或子进程：handler 为纯内存桩，仅用于走通 permission-flow 授权门。
const stubAgentToolEntry: ToolEntry = {
  ...agentBaseEntry,
  metadata: { ...agentBaseEntry.metadata, name: "Agent", riskLevel: "medium" },
  inputSchema: { type: "object", properties: { prompt: { type: "string" } } },
  handler: async () => ({ content: "stub worker completed" }),
};

const WORKER_DISPATCH_CONTEXT = {
  action: "dispatch" as const,
  agentType: "plan-worker",
  effectivePermissionMode: "plan" as const,
  permissionSource: "user-profile" as const,
};

interface HarnessState {
  commandRunAuthorized: boolean;
  workerDispatchAuthorized: boolean;
  grantCommandRunCalls: number;
  grantWorkerDispatchCalls: number;
}

function createHarness(options: {
  mode?: CollaborationMode;
  governanceMode?: "native" | "intent";
  respond: (
    request: PermissionBrokerRequest,
    callIndex: number,
  ) => PermissionBrokerResult | Promise<PermissionBrokerResult>;
}) {
  const mode = options.mode ?? "yolo";
  const state: HarnessState = {
    commandRunAuthorized: false,
    workerDispatchAuthorized: false,
    grantCommandRunCalls: 0,
    grantWorkerDispatchCalls: 0,
  };
  const registry = createToolRegistry();
  registry.register(bashToolEntry);
  registry.register(stubAgentToolEntry);

  const requests: PermissionBrokerRequest[] = [];
  const requestPermission = vi.fn(async (request: PermissionBrokerRequest) => {
    requests.push(request);
    const result = await options.respond(request, requests.length);
    return { ...result, resolvedAt: new Date() };
  });
  const executionRun = vi.fn(async () => {
    const now = new Date();
    return {
      status: "completed" as const,
      exitCode: 0,
      stdout: { text: "ok", bytes: 2, truncated: false },
      stderr: { text: "", bytes: 0, truncated: false },
      durationMs: 1,
      timedOut: false,
      cancelled: false,
      startedAt: now,
      completedAt: now,
    };
  });

  const governanceMode = options.governanceMode ?? "intent";
  const sessionModePort = {
    getMode: () => mode,
    getPrePlanMode: () => undefined,
    getGovernanceMode: () => governanceMode,
    isIntentCommandRunAuthorized: () => state.commandRunAuthorized,
    grantIntentCommandRun: () => {
      state.grantCommandRunCalls += 1;
      state.commandRunAuthorized = true;
    },
    isIntentWorkerDispatchAuthorized: () => state.workerDispatchAuthorized,
    grantIntentWorkerDispatch: () => {
      state.grantWorkerDispatchCalls += 1;
      state.workerDispatchAuthorized = true;
    },
    enterPlanMode: async () => {
      throw new Error("not used in test");
    },
    exitPlanMode: async () => {
      throw new Error("not used in test");
    },
  } as unknown as SessionModePort;

  const executor = createToolExecutor({
    registry,
    permissionService: new PermissionService(),
    permissionBroker: { requestPermission },
    executionPort: { run: executionRun } as unknown as ExecutionPort,
    mode,
    bashShellSelection: {
      dialect: "posix",
      source: "auto-detected",
      display: { name: "bash" },
    },
    workingDirectory: process.cwd(),
    workspaceRoot: process.cwd(),
    sessionId: createSessionId(`intent-turn-grant-${Date.now()}`),
    sessionModePort,
    resolveSubagentAction: () => ({
      action: "worker_dispatch",
      workerDispatch: WORKER_DISPATCH_CONTEXT,
    }),
    emitEvent: async () => {},
  });

  let toolSeq = 0;
  const runBash = (command: string) =>
    executor.execute({
      id: createToolCallId(`cmd-${++toolSeq}`),
      name: "Bash",
      input: { command, description: "test command" },
    });
  const runWorkerDispatch = () =>
    executor.execute({
      id: createToolCallId(`agent-${++toolSeq}`),
      name: "Agent",
      input: { prompt: "do work" },
    });

  return {
    state,
    requests,
    requestPermission,
    executionRun,
    runBash,
    runWorkerDispatch,
    // 模拟 runtime 在轮末/中止时清空两个单轮布尔（真实 executeTurn 轮末清理由 intent-grant-runtime.test.ts 覆盖）。
    endTurn: () => {
      state.commandRunAuthorized = false;
      state.workerDispatchAuthorized = false;
    },
  };
}

describe("Native permission-flow command-run turn grant vs allowOnce", () => {
  it("allowOnce only executes the single command and asks again on the next command in the same turn", async () => {
    const h = createHarness({
      mode: "yolo",
      // broker 对 allowOnce 只返回 decision: "allow"（无 grantTurnCommandRun）。
      respond: () => ({ decision: "allow" }),
    });

    const first = await h.runBash("npm test");
    const second = await h.runBash("npm run build");

    expect(first.success).toBe(true);
    expect(second.success).toBe(true);
    expect(h.executionRun).toHaveBeenCalledTimes(2);
    // 两条非只读命令各自询问一次 broker；从未授予整轮布尔。
    expect(h.requestPermission).toHaveBeenCalledTimes(2);
    expect(h.state.grantCommandRunCalls).toBe(0);
    expect(h.state.commandRunAuthorized).toBe(false);
    for (const request of h.requests) {
      expect(request).toMatchObject({
        ruleId: "mode.intent.commandRun",
        optionsPolicy: "command-run-turn-allow",
        approvalMode: "user-once",
      });
      expect(request.intentCommandRun?.confirmReason?.kind).toBeTruthy();
    }
  });

  it("allowTurn (grantTurnCommandRun=true) grants the turn, skips broker for later commands, and clears on turn end", async () => {
    let allowTurnChoice = false;
    const h = createHarness({
      mode: "yolo",
      respond: () =>
        allowTurnChoice ? { decision: "allow", grantTurnCommandRun: true } : { decision: "allow" },
    });

    // 第一条点 allowOnce：只执行本条。
    await h.runBash("npm run build");
    expect(h.requestPermission).toHaveBeenCalledTimes(1);
    expect(h.state.commandRunAuthorized).toBe(false);

    // 第二条改点 allowTurn：授予本轮布尔，本轮后续命令不再询问 broker。
    allowTurnChoice = true;
    await h.runBash("npm test");
    await h.runBash("npm run lint");
    await h.runBash("npm run typecheck");
    expect(h.requestPermission).toHaveBeenCalledTimes(2);
    expect(h.state.grantCommandRunCalls).toBe(1);
    expect(h.state.commandRunAuthorized).toBe(true);
    expect(h.executionRun).toHaveBeenCalledTimes(4);

    // 轮末清零后，新一轮第一条重新询问。
    h.endTurn();
    allowTurnChoice = false;
    await h.runBash("npm pack");
    expect(h.requestPermission).toHaveBeenCalledTimes(3);
    expect(h.executionRun).toHaveBeenCalledTimes(5);
  });

  it("keeps commandRun and workerDispatch turn grants strictly isolated against cross/mismatched flags", async () => {
    // 1) 命令确认卡收到 Worker 派发标记（伪造/串权）：既不给命令整轮授权，也不给派发整轮授权。
    const h = createHarness({
      mode: "yolo",
      respond: () => ({ decision: "allow", grantTurnWorkerDispatch: true }),
    });

    await h.runBash("npm test");
    await h.runBash("npm run build");
    expect(h.requestPermission).toHaveBeenCalledTimes(2);
    expect(h.state.grantCommandRunCalls).toBe(0);
    expect(h.state.grantWorkerDispatchCalls).toBe(0);
    expect(h.state.workerDispatchAuthorized).toBe(false);

    // 2) Worker 派发确认卡：即使 broker 错带 grantTurnCommandRun 也不授予命令整轮（须 Worker 自己的 ruleId/optionsPolicy 匹配 grantTurnWorkerDispatch）。
    // 单独起一个 harness，让请求为 mode.intent.workerDispatch：
    let workerRespond: PermissionBrokerResult = {
      decision: "allow",
      grantTurnCommandRun: true,
    };
    const hw = createHarness({
      mode: "yolo",
      respond: (request) => {
        if (request.ruleId === "mode.intent.workerDispatch") return workerRespond;
        return { decision: "allow" };
      },
    });

    await hw.runWorkerDispatch();
    expect(hw.requests[0]).toMatchObject({
      ruleId: "mode.intent.workerDispatch",
      optionsPolicy: "worker-dispatch-turn-allow",
    });
    expect(hw.state.grantWorkerDispatchCalls).toBe(0);
    expect(hw.state.grantCommandRunCalls).toBe(0);

    // Worker 派发选真正的 allowTurn（grantTurnWorkerDispatch=true）：只授予 Worker 派发，不授予运行命令。
    workerRespond = { decision: "allow", grantTurnWorkerDispatch: true };
    await hw.runWorkerDispatch();
    await hw.runWorkerDispatch();
    expect(hw.requests.filter((r) => r.ruleId === "mode.intent.workerDispatch")).toHaveLength(2);
    expect(hw.state.grantWorkerDispatchCalls).toBe(1);
    expect(hw.state.grantCommandRunCalls).toBe(0);

    // Worker 派发已授权，主 Agent 跑命令仍然要弹命令确认卡（Worker 授权绝不洗白命令执行）。
    await hw.runBash("npm test");
    const commandRequests = hw.requests.filter((r) => r.ruleId === "mode.intent.commandRun");
    expect(commandRequests).toHaveLength(1);
    expect(commandRequests[0]?.optionsPolicy).toBe("command-run-turn-allow");
    expect(hw.state.grantCommandRunCalls).toBe(0);
  });

  it("never grants turn via generic allow optionsPolicy or non-commandRun ruleId", async () => {
    const h = createHarness({
      mode: "build",
      governanceMode: "native",
      respond: () => ({ decision: "allow", grantTurnCommandRun: true }),
    });
    await h.runBash("npm test");
    await h.runBash("npm run build");
    // Native Build 策略下 ask 不是 command-run-turn-allow，即使伪造 grantTurnCommandRun 也不授予 Intent 整轮。
    expect(h.requests.every((r) => r.ruleId !== "mode.intent.commandRun")).toBe(true);
    expect(h.requestPermission).toHaveBeenCalledTimes(2);
    expect(h.state.grantCommandRunCalls).toBe(0);
  });
});
