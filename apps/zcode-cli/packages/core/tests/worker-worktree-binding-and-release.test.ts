// 票 06：隔离 Worker 的 Host 绑定代次（worktreeExecutionId）、冷恢复 metadata、续接防串槽与权限边界。
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSessionId,
  type SessionId,
  type TraceContext,
  type WorkerWorktreePort,
} from "@zcode/contracts";
import { PermissionService, ReadOnlySubagentPermissionService, defaultPermissionConfig } from "../src/permission/service.js";
import { createBuiltInWorkerAgentProfile } from "../src/subagent/profile.js";
import { workerWorktreeToolEntry } from "../src/tool/handlers/agent.js";
import type { ToolExecutionContext } from "../src/tool/types.js";
import {
  resolveRuntimePermissionCapability,
} from "../src/tool/executor/permission-capability.js";
import { resolveRuntimeSubagentAction } from "../src/runtime/helpers/runtime-tools.js";
import { createExternalTurnWorkerHost } from "../src/runtime/methods/external-turn-workers.js";
import { createExploreSubagentPort } from "../src/subagent/runner.js";
import {
  InMemoryRuntimeTaskRegistry,
  isTerminalRuntimeTask,
} from "../src/runtime-task/registry.js";
import type { RuntimeTaskSnapshot } from "../src/runtime-task/registry.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)),
  );
});

function trace(sessionId: SessionId): TraceContext {
  return { traceId: "trace-wt-1" as TraceContext["traceId"], spanId: "span-wt-1", sessionId };
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for background subagent");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function makeHostPort(overrides: Partial<WorkerWorktreePort> = {}): WorkerWorktreePort & {
  inspect: ReturnType<typeof vi.fn>;
  discard: ReturnType<typeof vi.fn>;
  acquire: ReturnType<typeof vi.fn>;
} {
  return {
    acquire: vi.fn(async (input: { agentId: string }) => ({
      ok: true as const,
      worktreeRoot: `/wt/${input.agentId}`,
      cwd: `/wt/${input.agentId}/sub`,
      baselineHead: "head-1",
      baselineTreeOid: "tree-base-1",
      carriedCount: 0,
      hasDependencies: false,
      dependencyNote: "offline fallback note",
    })),
    inspect: vi.fn(async () => ({
      status: "has_changes" as const,
      files: [{ path: "a.ts", additions: 1, deletions: 0 }],
      summary: "1 file changed (+1/-0)",
    })),
    merge: vi.fn(async () => ({
      status: "merged" as const,
      operationId: "op-1",
      appliedFiles: ["a.ts"],
      cleaned: true,
    })),
    discard: vi.fn(async () => ({ status: "discarded" as const })),
    ...overrides,
  } as WorkerWorktreePort & {
    inspect: ReturnType<typeof vi.fn>;
    discard: ReturnType<typeof vi.fn>;
    acquire: ReturnType<typeof vi.fn>;
  };
}

describe("WorkerWorktree 权限与参数边界", () => {
  const service = new PermissionService();

  function checkIntent(action: string, runtimeScope?: "subagent") {
    const input = { agentId: "agent_1", action };
    const capability = resolveRuntimePermissionCapability(workerWorktreeToolEntry, input, {
      governanceMode: "intent",
    });
    return service.checkPermission(
      {
        toolName: "WorkerWorktree",
        input,
        mode: "build",
        governanceMode: "intent",
        workingDirectory: "/ws",
        workspaceRoot: "/ws",
        ...(runtimeScope ? { runtimeScope } : {}),
      },
      capability,
    );
  }

  it("Intent 下 diff 只读放行、主 runtime 的 merge/discard 免二次弹卡放行", () => {
    expect(checkIntent("diff")).toMatchObject({ decision: "allow", ruleId: "mode.intent.readOnly" });
    expect(checkIntent("merge")).toMatchObject({
      decision: "allow",
      ruleId: "mode.intent.workerWorktreeDispose",
    });
    expect(checkIntent("discard")).toMatchObject({
      decision: "allow",
      ruleId: "mode.intent.workerWorktreeDispose",
    });
  });

  it("子代理 runtime 或非 merge/discard 动作不得借 WorkerWorktree 绕过 Intent 直接写入拦截", () => {
    expect(checkIntent("merge", "subagent").decision).not.toBe("allow");
    expect(checkIntent("discard", "subagent").decision).not.toBe("allow");
    expect(checkIntent("write_file").decision).toBe("deny");
  });

  it("只读 Worker 硬只读权限门：Bash 非只读与写工具直接 deny（YOLO 父模式也不放行），只读命令照常走父规则", () => {
    const parent = new PermissionService(defaultPermissionConfig);
    const guarded = new ReadOnlySubagentPermissionService(parent);
    const yoloContext = {
      toolName: "Bash",
      input: { command: "rm -rf fixture" },
      mode: "yolo" as const,
      riskLevel: "high" as const,
    };
    // 父 YOLO 服务本身会放行非只读 Bash；只读 Worker 门必须先 deny，绝不弹窗。
    expect(parent.checkPermission(yoloContext, { readOnly: false, destructive: true }).decision).toBe(
      "allow",
    );
    expect(
      guarded.checkPermission(yoloContext, { readOnly: false, destructive: true }),
    ).toMatchObject({ decision: "deny", allowed: false, escalated: false, ruleId: "rule.readOnlySubagent" });
    expect(
      guarded.checkPermission(
        { ...yoloContext, toolName: "Write", riskLevel: "medium" },
        { readOnly: false, destructive: false, sideEffectScope: "workspace" },
      ).decision,
    ).toBe("deny");

    // 只读 Bash（AST 判定 readOnly: true，真实 capability 带 needsApproval: false）继续交父服务按既有模式规则放行。
    expect(
      guarded.checkPermission(
        {
          toolName: "Bash",
          input: { command: "grep -n needle file.txt" },
          mode: "build",
          riskLevel: "low",
        },
        {
          readOnly: true,
          destructive: false,
          needsApproval: false,
          sideEffectScope: "none",
          riskLevel: "low",
        },
      ),
    ).toMatchObject({ decision: "allow", ruleId: "mode.build.readOnly" });
    // TodoWrite / Read 等只读工具（readOnly: true）不被误伤。
    expect(
      guarded.checkPermission(
        { toolName: "TodoWrite", input: {}, mode: "build", riskLevel: "low" },
        { readOnly: true, destructive: false, sideEffectScope: "session", riskLevel: "low" },
      ).decision,
    ).toBe("allow");
  });

  it("WorkerWorktree 透传显式 operationId 与 userAuthorizedRework", async () => {
    const port = {
      merge: vi.fn(async (_agentId: string, input: { operationId: string }) => ({
        status: "merged",
        operationId: input.operationId,
        appliedFiles: [],
        cleaned: true,
      })),
      discard: vi.fn(async () => ({ status: "discarded" })),
    };
    const context = {
      toolCallId: "toolu_default_op",
      workerWorktreeControlPort: port,
    } as unknown as ToolExecutionContext;
    await workerWorktreeToolEntry.handler!(
      { agentId: "agent_1", action: "merge", operationId: "explicit-op", userAuthorizedRework: true },
      context,
    );
    expect(port.merge).toHaveBeenCalledWith("agent_1", {
      operationId: "explicit-op",
      userAuthorizedRework: true,
    });
  });
});

describe("只读 Worker 权限分流（read_only_ok）", () => {
  it("派发 read_only=true 与续接 readOnly 任务免审批；与 isolation 混传不给 read_only_ok", () => {
    const registry = new InMemoryRuntimeTaskRegistry();
    const sessionId = createSessionId("sess-ro");
    const workerProfile = createBuiltInWorkerAgentProfile();
    const runtime = {
      config: { mode: "build" },
      getGovernanceMode: () => "intent",
      getAgentDefinitions: () => ({ activeAgents: [workerProfile] }),
      getSessionModelSelection: () => undefined,
      runtimeTaskRegistry: registry,
    } as unknown as AgentRuntimeInternal;
    registry.register({
      taskId: "agent_ro",
      agentId: "agent_ro",
      executionId: "exec-ro",
      agentType: "worker",
      readOnly: true,
      description: "review",
      isBackgrounded: false,
      status: "completed",
      type: "local_agent",
      taskType: "local_agent",
      startedAt: new Date(),
      parentSessionId: sessionId,
    } as RuntimeTaskSnapshot);

    expect(
      resolveRuntimeSubagentAction(
        runtime,
        { subagent_type: "worker", read_only: true, prompt: "audit" },
        "Agent",
      ),
    ).toEqual({ action: "read_only_ok" });
    expect(
      resolveRuntimeSubagentAction(
        runtime,
        { to: "agent_ro", message: "follow up review" },
        "SendMessage",
      ),
    ).toEqual({ action: "read_only_ok" });
    expect(
      resolveRuntimeSubagentAction(
        runtime,
        { subagent_type: "worker", read_only: true, isolation: "worktree", prompt: "bad" },
        "Agent",
      )?.action,
    ).toBe("worker_dispatch");
  });
});

describe("隔离 Worker 绑定代次、冷恢复与 releaseUnderDirectory", () => {
  function baseRequest(sessionId: SessionId, overrides: Record<string, unknown> = {}) {
    return {
      sessionId,
      parentToolCallId: "toolu_agent_1",
      agentType: "worker",
      description: "implement feature",
      prompt: "build feature",
      workingDirectory: "/ws",
      workspaceRoot: "/ws",
      trace: trace(sessionId),
      ...overrides,
    };
  }

  it("acquire 绑定 worktreeExecutionId 后跨续接保持不变；已合入/回收后拒绝续接防写串槽位", async () => {
    const outputRootDir = await mkdtemp(join(tmpdir(), "zcode-wt-runner-"));
    tempDirs.push(outputRootDir);
    const sessionId = createSessionId("sess-wt-bind");
    const host = makeHostPort();
    const runExploreAgent = vi.fn(async (request: { agentId: string }) => ({
      response: "worker report body",
      traceId: "trace-child" as TraceContext["traceId"],
      events: [],
      _cwd: request.agentId,
    }));
    const registry = new InMemoryRuntimeTaskRegistry();
    const port = createExploreSubagentPort({
      runExploreAgent: runExploreAgent as never,
      emitParentEvent: vi.fn(async () => {}),
      runtimeTaskRegistry: registry,
      profiles: [createBuiltInWorkerAgentProfile()],
      getGovernanceMode: () => "intent",
      outputRootDir,
      workerWorktreePort: host,
    });

    const first = await port.run(baseRequest(sessionId, { isolation: "worktree" }));
    // 前台完成也附带净变更摘要。
    expect(first.content.map((b) => b.text).join("\n")).toContain("Isolated worktree: has_changes");
    expect(host.acquire).toHaveBeenCalledTimes(1);
    const agentId = first.agentId;
    const boundExecutionId = host.acquire.mock.calls[0]![0].executionId as string;
    // 首个执行传给子 runtime 的 workingDirectory 是隔离 worktree 的 cwd。
    expect(runExploreAgent.mock.calls[0]![0]).toMatchObject({
      isolation: "worktree",
      worktreeCwd: `/wt/${agentId}/sub`,
      worktreeHasDependencies: false,
      worktreeDependencyNote: "offline fallback note",
    });

    const metaDir = join(outputRootDir, String(sessionId), agentId);
    const metadata = JSON.parse(await readFile(join(metaDir, "metadata.json"), "utf8"));
    expect(metadata).toMatchObject({
      isolation: "worktree",
      worktreeCwd: `/wt/${agentId}/sub`,
      worktreeExecutionId: boundExecutionId,
      status: "completed",
    });

    // 第一次原位续接：不再 acquire，inspect 仍用首次绑定的 worktreeExecutionId。
    const resume = await port.sendMessage!({
      sessionId,
      parentToolCallId: "toolu_msg_1",
      to: agentId,
      message: "please refine",
      workingDirectory: "/ws",
      workspaceRoot: "/ws",
      trace: trace(sessionId),
    });
    expect(resume).toMatchObject({ status: "success", delivery: "resumed_background" });
    await waitFor(() => {
      const task = registry.get(agentId);
      return isTerminalRuntimeTask(task) && runExploreAgent.mock.calls.length >= 2;
    });
    expect(host.acquire).toHaveBeenCalledTimes(1);
    for (const call of host.inspect.mock.calls) {
      expect(call[0]).toMatchObject({ agentId, executionId: boundExecutionId });
    }

    // 合入或丢弃后（本地 worktreeDisposed 标记）拒绝续接，绝不写进复用热槽位。
    registry.update(agentId, (current) => ({ ...current, worktreeDisposed: true }));
    const refused = await port.sendMessage!({
      sessionId,
      parentToolCallId: "toolu_msg_2",
      to: agentId,
      message: "more changes",
      workingDirectory: "/ws",
      workspaceRoot: "/ws",
      trace: trace(sessionId),
    });
    expect(refused.status).toBe("failed");
    expect(refused.error).toMatch(/already merged, discarded, or recycled/);
    expect(runExploreAgent).toHaveBeenCalledTimes(2);
    await port.close?.();
  });

  it("read_only Worker 的 metadata.json 持久化 readOnly，冷恢复 SendMessage 续接仍按只读变体运行", async () => {
    const outputRootDir = await mkdtemp(join(tmpdir(), "zcode-ro-cold-"));
    tempDirs.push(outputRootDir);
    const sessionId = createSessionId("sess-ro-cold");
    const firstRun = vi.fn(async () => ({
      response: "review findings",
      traceId: "trace-child" as TraceContext["traceId"],
      events: [],
    }));
    const firstRegistry = new InMemoryRuntimeTaskRegistry();
    const port = createExploreSubagentPort({
      runExploreAgent: firstRun as never,
      emitParentEvent: vi.fn(async () => {}),
      enqueueParentTaskNotification: () => undefined,
      runtimeTaskRegistry: firstRegistry,
      profiles: [createBuiltInWorkerAgentProfile()],
      getGovernanceMode: () => "intent",
      outputRootDir,
      createAgentId: () => "agent_ro_cold",
    });
    await port.run({
      sessionId,
      parentToolCallId: "toolu_ro_1",
      agentType: "worker",
      description: "independent review",
      prompt: "review the change",
      readOnly: true,
      workingDirectory: "/ws",
      workspaceRoot: "/ws",
      trace: trace(sessionId),
    });
    expect((firstRun.mock.calls[0] as unknown as [{ readOnly?: boolean }])[0].readOnly).toBe(true);
    const metadata = JSON.parse(
      await readFile(join(outputRootDir, String(sessionId), "agent_ro_cold", "metadata.json"), "utf8"),
    );
    expect(metadata).toMatchObject({ readOnly: true, status: "completed" });
    await port.close?.();

    const coldRun = vi.fn(async () => ({
      response: "follow-up review",
      traceId: "trace-child" as TraceContext["traceId"],
      events: [],
    }));
    const coldRegistry = new InMemoryRuntimeTaskRegistry();
    const coldPort = createExploreSubagentPort({
      runExploreAgent: coldRun as never,
      emitParentEvent: vi.fn(async () => {}),
      enqueueParentTaskNotification: () => undefined,
      runtimeTaskRegistry: coldRegistry,
      profiles: [createBuiltInWorkerAgentProfile()],
      getGovernanceMode: () => "intent",
      outputRootDir,
      findTranscriptAgentOutputFile: () =>
        join(outputRootDir, String(sessionId), "agent_ro_cold", "output.txt"),
    });
    const resumed = await coldPort.sendMessage!({
      sessionId,
      parentToolCallId: "toolu_ro_2",
      to: "agent_ro_cold",
      message: "check error paths too",
      workingDirectory: "/ws",
      workspaceRoot: "/ws",
      trace: trace(sessionId),
    });
    expect(resumed.status).toBe("success");
    await waitFor(() => coldRun.mock.calls.length === 1);
    expect((coldRun.mock.calls[0] as unknown as [{ readOnly?: boolean }])[0].readOnly).toBe(true);
    await waitFor(() => isTerminalRuntimeTask(coldRegistry.get("agent_ro_cold")));
    await coldPort.close?.();
  });

  it("进程重启后从 metadata.json 冷恢复仍保留 worktreeExecutionId 与隔离 cwd，且 Host 状态已回收时拒绝续接", async () => {
    const outputRootDir = await mkdtemp(join(tmpdir(), "zcode-wt-cold-"));
    tempDirs.push(outputRootDir);
    const sessionId = createSessionId("sess-wt-cold");
    const host = makeHostPort();
    const firstPort = createExploreSubagentPort({
      runExploreAgent: vi.fn(async () => ({
        response: "initial report",
        traceId: "trace-child" as TraceContext["traceId"],
        events: [],
      })),
      emitParentEvent: vi.fn(async () => {}),
      runtimeTaskRegistry: new InMemoryRuntimeTaskRegistry(),
      profiles: [createBuiltInWorkerAgentProfile()],
      getGovernanceMode: () => "intent",
      outputRootDir,
      workerWorktreePort: host,
      createAgentId: () => "agent_cold_fixed",
    });
    await firstPort.run(baseRequest(sessionId, { isolation: "worktree" }));
    const boundExecutionId = host.acquire.mock.calls[0]![0].executionId as string;
    const outputFile = join(outputRootDir, String(sessionId), "agent_cold_fixed", "output.txt");
    await firstPort.close?.();

    // 模拟新进程：全新 registry，inspect 报告 Host 侧该 worktree 已 merged。
    const hostAfterMerge = makeHostPort({
      inspect: vi.fn(async () => ({
        status: "merged" as const,
        files: [],
        summary: "Worker worktree already merged.",
      })),
    });
    const coldRun = vi.fn(async () => ({
      response: "should not run",
      traceId: "trace-child" as TraceContext["traceId"],
      events: [],
    }));
    const coldPort = createExploreSubagentPort({
      runExploreAgent: coldRun as never,
      emitParentEvent: vi.fn(async () => {}),
      runtimeTaskRegistry: new InMemoryRuntimeTaskRegistry(),
      profiles: [createBuiltInWorkerAgentProfile()],
      getGovernanceMode: () => "intent",
      outputRootDir,
      workerWorktreePort: hostAfterMerge,
      findTranscriptAgentOutputFile: () => outputFile,
    });
    const refused = await coldPort.sendMessage!({
      sessionId,
      parentToolCallId: "toolu_cold_1",
      to: "agent_cold_fixed",
      message: "rework after restart",
      workingDirectory: "/ws",
      workspaceRoot: "/ws",
      trace: trace(sessionId),
    });
    expect(refused.status).toBe("failed");
    expect(refused.error).toMatch(/Host is merged|already merged/);
    expect(hostAfterMerge.inspect).toHaveBeenCalledWith({
      agentId: "agent_cold_fixed",
      executionId: boundExecutionId,
    });
    expect(coldRun).not.toHaveBeenCalled();
    await coldPort.close?.();

    // Host 侧仍有净变更时：冷恢复可续接，且续接的 inspect 仍使用原 worktreeExecutionId。
    const hostStillActive = makeHostPort();
    const coldRunOk = vi.fn(async () => ({
      response: "reworked",
      traceId: "trace-child" as TraceContext["traceId"],
      events: [],
    }));
    const coldRegistry = new InMemoryRuntimeTaskRegistry();
    const coldPortOk = createExploreSubagentPort({
      runExploreAgent: coldRunOk as never,
      emitParentEvent: vi.fn(async () => {}),
      runtimeTaskRegistry: coldRegistry,
      profiles: [createBuiltInWorkerAgentProfile()],
      getGovernanceMode: () => "intent",
      outputRootDir,
      workerWorktreePort: hostStillActive,
      findTranscriptAgentOutputFile: () => outputFile,
    });
    const resumed = await coldPortOk.sendMessage!({
      sessionId,
      parentToolCallId: "toolu_cold_2",
      to: "agent_cold_fixed",
      message: "rework with latest main",
      workingDirectory: "/ws",
      workspaceRoot: "/ws",
      trace: trace(sessionId),
    });
    expect(resumed.status).toBe("success");
    await waitFor(() => coldRunOk.mock.calls.length === 1);
    expect(hostStillActive.acquire).not.toHaveBeenCalled();
    expect(coldRunOk.mock.calls[0]![0]).toMatchObject({
      workingDirectory: `/wt/agent_cold_fixed/sub`,
      worktreeCwd: `/wt/agent_cold_fixed/sub`,
      isolation: "worktree",
    });
    await waitFor(() => {
      const task = coldRegistry.get("agent_cold_fixed");
      return isTerminalRuntimeTask(task);
    });
    expect(hostStillActive.inspect).toHaveBeenCalledWith(
      expect.objectContaining({ executionId: boundExecutionId }),
    );
    await coldPortOk.close?.();
  });

  it("零净变更的隔离 Worker 完成时自动 discard 回收热槽位并标记 worktreeDisposed", async () => {
    const outputRootDir = await mkdtemp(join(tmpdir(), "zcode-wt-clean-"));
    tempDirs.push(outputRootDir);
    const sessionId = createSessionId("sess-wt-clean");
    const host = makeHostPort({
      inspect: vi.fn(async () => ({ status: "clean" as const, files: [], summary: "No net changes." })),
    });
    const port = createExploreSubagentPort({
      runExploreAgent: vi.fn(async () => ({
        response: "nothing changed",
        traceId: "trace-child" as TraceContext["traceId"],
        events: [],
      })),
      emitParentEvent: vi.fn(async () => {}),
      runtimeTaskRegistry: new InMemoryRuntimeTaskRegistry(),
      profiles: [createBuiltInWorkerAgentProfile()],
      getGovernanceMode: () => "intent",
      outputRootDir,
      workerWorktreePort: host,
    });
    const result = await port.run(baseRequest(sessionId, { isolation: "worktree" }));
    expect(result.content[0]!.text).toContain("clean");
    expect(host.discard).toHaveBeenCalledTimes(1);
    await port.close?.();
  });

  it("releaseUnderDirectory 只释放该目录内终态隔离任务并关闭其驻留 runtime；运行中任务返回 busy 不释放", async () => {
    const closeUnder = vi.fn(async () => {});
    const sessionId = createSessionId("sess-wt-rel");
    const registry = new InMemoryRuntimeTaskRegistry();
    registry.register({
      taskId: "agent_done",
      agentId: "agent_done",
      executionId: "exec-done",
      agentType: "worker",
      description: "done worker",
      isBackgrounded: true,
      status: "completed",
      isolation: "worktree",
      worktreeCwd: "/wt/a",
      type: "local_agent",
      taskType: "local_agent",
      startedAt: new Date(),
      parentSessionId: sessionId,
    } as RuntimeTaskSnapshot);
    registry.register({
      taskId: "agent_shared",
      agentId: "agent_shared",
      executionId: "exec-shared",
      agentType: "worker",
      description: "shared worker",
      isBackgrounded: true,
      status: "completed",
      type: "local_agent",
      taskType: "local_agent",
      startedAt: new Date(),
      parentSessionId: sessionId,
    } as RuntimeTaskSnapshot);
    const port = createExploreSubagentPort({
      runExploreAgent: vi.fn(),
      emitParentEvent: vi.fn(async () => {}),
      enqueueParentTaskNotification: () => undefined,
      runtimeTaskRegistry: registry,
      closeOwnedRuntimesUnder: closeUnder,
    });

    expect(await port.releaseUnderDirectory!("/wt/a")).toEqual({
      released: ["agent_done"],
      busy: [],
    });
    expect(closeUnder).toHaveBeenCalledWith("/wt/a");
    // 共享目录子代理无 worktreeCwd，不在受管目录释放范围内。
    expect(closeUnder).toHaveBeenCalledTimes(1);

    closeUnder.mockClear();
    registry.register({
      taskId: "agent_live",
      agentId: "agent_live",
      executionId: "exec-live",
      agentType: "worker",
      description: "live worker",
      isBackgrounded: true,
      status: "running",
      isolation: "worktree",
      worktreeCwd: "/wt/b",
      type: "local_agent",
      taskType: "local_agent",
      startedAt: new Date(),
      parentSessionId: sessionId,
    } as RuntimeTaskSnapshot);
    expect(await port.releaseUnderDirectory!("/wt/b")).toEqual({
      released: [],
      busy: ["agent_live"],
    });
    expect(closeUnder).not.toHaveBeenCalled();
    await port.close?.();
  });
});

describe("Antigravity worktree 桥（zcode_worker_worktree → host.worktree）", () => {
  function makeBridgeRuntime(overrides: Record<string, unknown> = {}) {
    const sessionId = createSessionId("sess-agwt");
    const tasks: Record<string, RuntimeTaskSnapshot> = {
      agent_iso: {
        taskId: "agent_iso",
        agentId: "agent_iso",
        executionId: "exec-turn-3",
        worktreeExecutionId: "exec-bind-1",
        agentType: "worker",
        isolation: "worktree",
        worktreeCwd: "/wt/iso",
        description: "isolated",
        isBackgrounded: true,
        status: "completed",
        type: "local_agent",
        taskType: "local_agent",
        startedAt: new Date(),
        parentSessionId: sessionId,
      } as RuntimeTaskSnapshot,
      agent_other: {
        taskId: "agent_other",
        agentId: "agent_other",
        executionId: "exec-other",
        worktreeExecutionId: "exec-other-bind",
        agentType: "worker",
        isolation: "worktree",
        description: "other session",
        isBackgrounded: true,
        status: "completed",
        type: "local_agent",
        taskType: "local_agent",
        startedAt: new Date(),
        parentSessionId: createSessionId("sess-foreign"),
      } as RuntimeTaskSnapshot,
    };
    const port = {
      acquire: vi.fn(),
      inspect: vi.fn(async () => ({ status: "clean", files: [], summary: "clean" })),
      merge: vi.fn(async (input: { operationId: string }) => ({
        status: "merged",
        operationId: input.operationId,
        appliedFiles: ["x.ts"],
        cleaned: true,
      })),
      discard: vi.fn(async () => ({ status: "discarded" })),
    };
    const runtime = {
      sessionId,
      workingDirectory: "/ws",
      workspaceRoot: "/ws",
      config: { mode: "build", governanceMode: "intent" },
      workerWorktreePort: port,
      runtimeTaskRegistry: {
        get: (id: string) => tasks[id],
        all: () => tasks,
        update: (id: string, fn: (t: RuntimeTaskSnapshot) => RuntimeTaskSnapshot) => {
          tasks[id] = fn(tasks[id]!);
        },
      },
      getGovernanceMode: () => "intent",
      getAgentDefinitions: () => ({ activeAgents: [createBuiltInWorkerAgentProfile()] }),
      getSessionModelSelection: () => undefined,
      subagentPort: { launch: vi.fn(), sendMessage: vi.fn() },
      ...overrides,
    } as unknown as AgentRuntimeInternal;
    const host = createExternalTurnWorkerHost(runtime, {
      traceContext: trace(sessionId),
      events: [],
    } as never);
    return { host, port, tasks, sessionId };
  }

  it("寻址使用首次绑定的 worktreeExecutionId 而非续接轮次 executionId；透传 operationId 并在合入/丢弃后打 disposed 标记", async () => {
    const { host, port, tasks } = makeBridgeRuntime();
    const merged = await host.worktree!({
      agentId: "agent_iso",
      action: "merge",
      operationId: "ag-op-merge-1",
    });
    expect(merged).toMatchObject({ status: "merged", operationId: "ag-op-merge-1" });
    expect(port.merge).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: "agent_iso",
        executionId: "exec-bind-1",
        operationId: "ag-op-merge-1",
      }),
    );
    expect(tasks.agent_iso!.worktreeDisposed).toBe(true);

    const discarded = await host.worktree!({
      agentId: "agent_iso",
      action: "discard",
      operationId: "ag-op-discard-1",
    });
    expect(discarded).toMatchObject({ status: "discarded" });
    expect(port.discard).toHaveBeenCalledWith(
      expect.objectContaining({ executionId: "exec-bind-1", operationId: "ag-op-discard-1" }),
    );
  });

  it("拒绝非本会话或非隔离 Worker，绝不触碰 Host 端口；显式 isolation 遇到无端口 Host fail-closed", async () => {
    const { host, port } = makeBridgeRuntime();
    expect(
      await host.worktree!({ agentId: "agent_other", action: "merge" }),
    ).toMatchObject({ status: "invalid_request" });
    expect(
      await host.worktree!({ agentId: "agent_unknown", action: "discard" }),
    ).toMatchObject({ status: "invalid_request" });
    expect(port.merge).not.toHaveBeenCalled();
    expect(port.discard).not.toHaveBeenCalled();

    const noPort = makeBridgeRuntime({ workerWorktreePort: undefined });
    const result = await noPort.host.dispatch({
      role: "实现",
      description: "隔离实现",
      prompt: "改代码",
      isolation: "worktree",
    });
    expect(result.status).toBe("invalid_request");
  });
});
