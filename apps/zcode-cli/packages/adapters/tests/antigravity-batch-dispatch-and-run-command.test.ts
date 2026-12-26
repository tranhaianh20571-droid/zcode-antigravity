import { describe, expect, it, vi } from "vitest";
import type {
  ExternalTurnHost,
  ExternalTurnWorkerDispatchInput,
  ExternalTurnWorkerHost,
} from "@zcode/contracts";
import { createAntigravityAcpEventTranslator } from "../src/antigravity/acp-event-translator.js";
import { buildZcodeHostWorkerTools } from "../src/antigravity/zcode-host-worker-tools.js";
import {
  MAX_TOOL_TEXT_BYTES,
  type ToolDefinition,
  type ZcodeHostRuntimeContext,
} from "../src/antigravity/zcode-host-mcp-shared.js";

function makeWorkerTools(host?: Partial<ExternalTurnWorkerHost>): {
  tools: ToolDefinition[];
  dispatchTool: ToolDefinition;
  host: ExternalTurnWorkerHost;
} {
  const fullHost: ExternalTurnWorkerHost = {
    listModels: vi.fn(async () => []),
    dispatch: vi.fn(async (input: ExternalTurnWorkerDispatchInput) => ({
      status: "launched" as const,
      agentId: `agent_${input.role}`,
      role: input.role,
      model: input.model ?? "native-a/model-a",
    })),
    message: vi.fn(async () => ({ status: "failed" as const, agentId: "" })),
    status: vi.fn(async () => ({ workers: [], total: 0, truncated: false })),
    ...host,
  };
  const context = {
    sessionId: "sess_batch_tools",
    getWorkerHost: () => fullHost,
  } as unknown as ZcodeHostRuntimeContext;
  const tools = buildZcodeHostWorkerTools(context);
  return {
    tools,
    dispatchTool: tools.find((t) => t.name === "zcode_worker_dispatch")!,
    host: fullHost,
  };
}

describe("zcode_worker_dispatch 批量 workers schema 与二选一校验", () => {
  it("保持固定 5 工具与静态 schema 引用，单条参数与 workers 二选一", async () => {
    const { tools, dispatchTool, host } = makeWorkerTools();
    expect(tools.map((t) => t.name)).toEqual([
      "zcode_worker_dispatch",
      "zcode_worker_message",
      "zcode_worker_status",
      "zcode_list_worker_models",
      "zcode_worker_worktree",
    ]);
    const again = buildZcodeHostWorkerTools({
      sessionId: "sess_batch_tools",
      getWorkerHost: () => host,
    } as unknown as ZcodeHostRuntimeContext);
    expect(again[0]!.inputSchema).toBe(dispatchTool.inputSchema);

    const single = await dispatchTool.execute({
      role: "前端",
      description: "改卡片",
      prompt: "调整卡片间距",
      model: "native-a/model-a",
    });
    expect(single.payload).toMatchObject({ status: "launched", role: "前端" });
    expect(host.dispatch).toHaveBeenCalledTimes(1);
    expect(host.dispatch).toHaveBeenCalledWith({
      role: "前端",
      description: "改卡片",
      prompt: "调整卡片间距",
      model: "native-a/model-a",
    });
  });

  it("workers 长度 >1 走 dispatchBatch（camelCase 转换）并透传批量结果；长度 1 复用单条", async () => {
    const dispatchBatch = vi.fn(async () => ({
      status: "launched" as const,
      workers: [
        { agentId: "a1", role: "前端", model: "native-a/model-a", status: "launched" as const },
        { agentId: "a2", role: "后端", model: "native-b/model-b", status: "launched" as const },
      ],
    }));
    const { dispatchTool, host } = makeWorkerTools({ dispatchBatch });

    const batch = await dispatchTool.execute({
      workers: [
        {
          role: "前端",
          role_prompt: "视觉专家",
          description: "前端页面",
          prompt: "写前端",
          acceptance_criteria: "无报错",
          model: "native-a/model-a",
          reasoning_effort: "high",
        },
        { role: "后端", description: "后端接口", prompt: "写后端", model: "native-b/model-b" },
      ],
    });
    expect(dispatchBatch).toHaveBeenCalledTimes(1);
    expect(dispatchBatch).toHaveBeenCalledWith({
      workers: [
        {
          role: "前端",
          rolePrompt: "视觉专家",
          description: "前端页面",
          prompt: "写前端",
          acceptanceCriteria: "无报错",
          model: "native-a/model-a",
          reasoningEffort: "high",
        },
        { role: "后端", description: "后端接口", prompt: "写后端", model: "native-b/model-b" },
      ],
    });
    expect(host.dispatch).not.toHaveBeenCalled();
    expect(batch.payload).toMatchObject({
      status: "launched",
      workers: [
        { agentId: "a1", role: "前端" },
        { agentId: "a2", role: "后端" },
      ],
    });

    const oneItem = await dispatchTool.execute({
      workers: [{ role: "单条", description: "任务", prompt: "执行" }],
    });
    expect(oneItem.payload).toMatchObject({ status: "launched", role: "单条" });
    expect(host.dispatch).toHaveBeenCalledTimes(1);
    expect(dispatchBatch).toHaveBeenCalledTimes(1);
  });

  it("混传、均缺失、空 workers、超 16 项、条目缺字段均返回 invalid_request 且不调用 host", async () => {
    const { dispatchTool, host } = makeWorkerTools();
    const cases: Array<Record<string, unknown>> = [
      // 混传：顶层 role 与 workers 同传
      {
        role: "顶层角色",
        workers: [{ role: "子角色", description: "d", prompt: "p" }],
      },
      // 混传：顶层 model 与 workers 同传
      {
        model: "native-a/model-a",
        workers: [{ role: "子角色", description: "d", prompt: "p" }],
      },
      // 均缺失 / 缺 description
      { role: "r" },
      {},
      // workers 非数组 / 空数组 / 超 16 项
      { workers: "not-array" },
      { workers: [] },
      {
        workers: Array.from({ length: 17 }, (_, i) => ({
          role: `r${i}`,
          description: "d",
          prompt: "p",
        })),
      },
      // 条目非对象 / 条目缺 prompt
      { workers: ["bad-item"] },
      {
        workers: [
          { role: "r", description: "d", prompt: "p" },
          { role: "r2", description: "d2" },
        ],
      },
    ];
    for (const args of cases) {
      const result = await dispatchTool.execute(args);
      expect(result.payload).toMatchObject({ status: "invalid_request" });
      expect(
        typeof (result.payload as { message?: unknown }).message === "string" &&
          (result.payload as { message: string }).message.length > 0,
      ).toBe(true);
    }
    expect(
      (await dispatchTool.execute({ workers: [{ role: "r", description: "d" }] })).payload,
    ).toMatchObject({
      status: "invalid_request",
      message: expect.stringContaining("workers[0].prompt"),
    });
    expect(host.dispatch).not.toHaveBeenCalled();
    expect(host.dispatchBatch).toBeUndefined();
  });

  it("旧宿主未实现 dispatchBatch 时降级逐项 dispatch 汇总，且响应受 8KB 预算保护", async () => {
    const { dispatchTool, host } = makeWorkerTools();
    const fallback = await dispatchTool.execute({
      workers: [
        { role: "a", description: "da", prompt: "pa" },
        { role: "b", description: "db", prompt: "pb" },
      ],
    });
    expect(host.dispatch).toHaveBeenCalledTimes(2);
    expect(fallback.payload).toMatchObject({
      status: "launched",
      workers: [
        { role: "a", status: "launched" },
        { role: "b", status: "launched" },
      ],
    });

    const hugeMessage = "超长错误详情".repeat(5_000);
    const hugeHost = makeWorkerTools({
      dispatchBatch: async () => ({
        status: "launched",
        workers: [
          { role: "a", status: "failed", message: hugeMessage },
          { role: "b", status: "failed", message: hugeMessage },
        ],
      }),
    });
    const bounded = await hugeHost.dispatchTool.execute({
      workers: [
        { role: "a", description: "da", prompt: "pa" },
        { role: "b", description: "db", prompt: "pb" },
      ],
    });
    expect(Buffer.byteLength(JSON.stringify(bounded.payload), "utf8")).toBeLessThanOrEqual(
      MAX_TOOL_TEXT_BYTES,
    );
  });
});

describe("acp-event-translator run_command / CommandLine 归一化为 Bash", () => {
  function createRecorderHost() {
    const upsertedParts: Array<Record<string, unknown>> = [];
    const scheduledTools: string[] = [];
    let messageSeq = 0;
    const host = {
      ensureAssistantMessage: vi.fn(async () => `msg_${++messageSeq}`),
      upsertPart: vi.fn(async (part: Record<string, unknown>) => {
        upsertedParts.push(part);
      }),
      emitEvent: vi.fn(async (type: string, payload: Record<string, unknown>) => {
        if (type === "tool_call.scheduled" || payload.toolName !== undefined) {
          if (typeof payload.toolName === "string") scheduledTools.push(payload.toolName);
        }
      }),
      updateTodos: vi.fn(async () => undefined),
    } as unknown as ExternalTurnHost;
    return { host, upsertedParts, scheduledTools };
  }

  it("name=run_command 或大写 CommandLine 归一化为 Bash，input.command 取 CommandLine 且保留原字段与 title", async () => {
    const { host, upsertedParts } = createRecorderHost();
    const translator = createAntigravityAcpEventTranslator({ host, modelId: "gemini-test" });
    const command =
      'Get-ChildItem -Force "C:\\Users\\Test User\\default" | Select-Object Name, Mode, Length';

    await translator.handleNotification("session/update", {
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_run_1",
        name: "run_command",
        title: command,
        kind: "execute",
        status: "completed",
        rawInput: { CommandLine: command, Cwd: "C:\\Users\\Test User\\default" },
        rawOutput: "ok",
      },
    });
    // 无 name 但有非空大写 CommandLine 也归一化为 Bash
    await translator.handleNotification("session/update", {
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_run_2",
        title: "npm run build",
        kind: "execute",
        status: "completed",
        rawInput: { CommandLine: "npm run build" },
        rawOutput: "built",
      },
    });
    await translator.finalize();

    const toolParts = upsertedParts.filter((part) => part.type === "tool");
    const byCall = new Map(toolParts.map((part) => [String(part.callId), part]));
    const part1 = byCall.get("call_run_1")!;
    expect(part1.tool).toBe("Bash");
    expect(part1.state).toMatchObject({
      input: { CommandLine: command, Cwd: "C:\\Users\\Test User\\default", command },
      title: command,
    });
    const part2 = byCall.get("call_run_2")!;
    expect(part2.tool).toBe("Bash");
    expect(part2.state).toMatchObject({
      input: { CommandLine: "npm run build", command: "npm run build" },
    });
  });

  it("pending 首发只有 name，后续 tool_call_update 补 CommandLine 时同步刷新 input.command", async () => {
    const { host, upsertedParts } = createRecorderHost();
    const translator = createAntigravityAcpEventTranslator({ host, modelId: "gemini-test" });

    await translator.handleNotification("session/update", {
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_stream_cmd",
        name: "run_command",
        title: "run_command",
        kind: "execute",
        status: "pending",
        rawInput: {},
      },
    });
    await translator.handleNotification("session/update", {
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "call_stream_cmd",
        status: "in_progress",
        rawInput: { CommandLine: "dir /b" },
      },
    });
    await translator.handleNotification("session/update", {
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "call_stream_cmd",
        status: "completed",
        rawOutput: "file.txt",
      },
    });
    await translator.finalize();

    const parts = upsertedParts.filter(
      (part) => part.type === "tool" && part.callId === "call_stream_cmd",
    );
    const last = parts.at(-1)!;
    expect(last.tool).toBe("Bash");
    expect((last.state as { input: Record<string, unknown> }).input).toMatchObject({
      CommandLine: "dir /b",
      command: "dir /b",
    });
  });

  it("兼容既有小写 commandLine 且无 name 的负载：tool 保持 title（npm test）", async () => {
    const { host, upsertedParts } = createRecorderHost();
    const translator = createAntigravityAcpEventTranslator({ host, modelId: "gemini-test" });

    await translator.handleNotification("session/update", {
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_legacy_cmdline",
        title: "npm test",
        kind: "execute",
        status: "completed",
        rawInput: { commandLine: "npm test" },
        rawOutput: "passed",
      },
    });
    await translator.finalize();

    const part = upsertedParts.find(
      (p) => p.type === "tool" && p.callId === "call_legacy_cmdline",
    )!;
    expect(part.tool).toBe("npm test");
  });
});
