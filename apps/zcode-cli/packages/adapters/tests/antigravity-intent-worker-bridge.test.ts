import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ExternalTurnPermissionDecision,
  ExternalTurnPermissionRequest,
  ExternalTurnWorkerHost,
  ExternalTurnWorkerModelInfo,
} from "@zcode/contracts";
import {
  ANTIGRAVITY_GUARDRAIL_SCRIPT_SOURCE,
  ZCODE_HOST_SAFE_TOOL_NAMES,
  ZCODE_HOST_WORKER_TOOL_NAMES,
  ZCODE_HOST_MCP_MAX_RESPONSE_BYTES,
  ZCODE_HOST_MCP_SERVER_NAME,
  buildAntigravitySessionMeta,
  buildZcodeHostWorkerTools,
  isZcodeHostImmediateAcpAllow,
  classifyAntigravityZcodeHostPermission,
  renderAntigravitySystemPromptAppend,
  startZcodeHostMcpServer,
} from "../src/antigravity/index.js";
import { createAntigravityAcpInteractionBridge } from "../src/antigravity/acp-interaction-bridge.js";
import type { AntigravityAcpInteractionBridgeOptions } from "../src/antigravity/acp-interaction-bridge.js";
import type { ZcodeHostRuntimeContext } from "../src/antigravity/zcode-host-mcp-shared.js";

const PERMISSION_OPTIONS = [
  { kind: "allow_once", name: "Allow once", optionId: "allow-once" },
  { kind: "allow_always", name: "Always allow", optionId: "allow-always" },
  { kind: "reject_once", name: "Reject", optionId: "reject-once" },
];

const closeServers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closeServers.splice(0).reverse()) {
    await close().catch(() => undefined);
  }
});

async function rpc(
  entry: { url: string; headers: readonly { name: string; value: string }[] },
  method: string,
  params?: Record<string, unknown>,
) {
  const headers: Record<string, string> = {
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
  };
  for (const header of entry.headers) headers[header.name] = header.value;
  const response = await fetch(entry.url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      id: Math.floor(Math.random() * 1e6),
      jsonrpc: "2.0",
      method,
      ...(params ? { params } : {}),
    }),
  });
  const bodyText = await response.text();
  return {
    bodyText,
    json: JSON.parse(bodyText) as Record<string, unknown>,
    status: response.status,
  };
}

async function callTool(
  entry: { url: string; headers: readonly { name: string; value: string }[] },
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ bodyText: string; parsed: Record<string, unknown> }> {
  const res = await rpc(entry, "tools/call", { arguments: args, name });
  const result = (res.json.result ?? {}) as {
    content?: Array<{ text?: string }>;
    isError?: boolean;
  };
  const text = result.content?.[0]?.text ?? "";
  return { bodyText: res.bodyText, parsed: JSON.parse(text) as Record<string, unknown> };
}

describe("zcode-host static Worker MCP tools (Ticket 02)", () => {
  it("registers exactly 5 static worker tools with fixed schemas regardless of host/model changes", async () => {
    let currentHost: ExternalTurnWorkerHost | undefined = {
      listModels: async () => [
        {
          id: "native-a/model-a",
          name: "model-a",
          reasoningLevels: ["low", "high"],
          isDefaultWorker: true,
        },
      ],
      dispatch: async (input) => ({
        status: "launched",
        agentId: "agent_1",
        role: input.role,
        model: "native-a/model-a",
      }),
      message: async (input) => ({ status: "sent", agentId: input.agentId, delivery: "queued" }),
      status: async () => ({ workers: [], total: 0, truncated: false }),
    };
    const server = await startZcodeHostMcpServer({
      sessionId: "static-tools-session",
      getWorkerHost: () => currentHost,
    });
    closeServers.push(() => server.close());

    expect(server.tools).toEqual([
      "zcode_handoff_read_history",
      "zcode_worker_dispatch",
      "zcode_worker_message",
      "zcode_worker_status",
      "zcode_list_worker_models",
      "zcode_worker_worktree",
    ]);

    const firstList = await rpc(server.mcpServerEntry, "tools/list");
    const firstTools = (firstList.json.result as { tools: Array<Record<string, unknown>> }).tools;
    expect(firstTools.map((t) => t.name)).toEqual(server.tools);
    const worktreeTool = firstTools.find((t) => t.name === "zcode_worker_worktree")!;
    expect(worktreeTool.annotations).toMatchObject({ readOnlyHint: false });
    expect(worktreeTool.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
    expect(
      Object.keys((worktreeTool.inputSchema as { properties: Record<string, unknown> }).properties).sort(),
    ).toEqual(
      [
        "action",
        "agentId",
        "commitMessage",
        "commitMode",
        "includePatch",
        "maxBytes",
        "operationId",
        "userAuthorizedRework",
      ].sort(),
    );
    for (const name of ["zcode_list_worker_models", "zcode_worker_status"]) {
      const tool = firstTools.find((t) => t.name === name)!;
      expect(tool.annotations).toMatchObject({ readOnlyHint: true });
    }
    const dispatchTool = firstTools.find((t) => t.name === "zcode_worker_dispatch")!;
    // 批量扩展：顶层移除强制 required（改由 execute 校验单条与 workers 二选一），新增可选 workers 数组。
    expect(dispatchTool.inputSchema).toMatchObject({ type: "object" });
    expect(dispatchTool.inputSchema).not.toHaveProperty("required");
    expect(
      Object.keys(
        (dispatchTool.inputSchema as { properties: Record<string, unknown> }).properties,
      ).sort(),
    ).toEqual(
      [
        "acceptance_criteria",
        "description",
        "isolation",
        "model",
        "prompt",
        "read_only",
        "reasoning_effort",
        "role",
        "role_prompt",
        "workers",
      ].sort(),
    );
    const workersSchema = (
      dispatchTool.inputSchema as {
        properties: {
          workers: { items: Record<string, unknown>; minItems: number; maxItems: number };
        };
      }
    ).properties.workers;
    expect(workersSchema).toMatchObject({ minItems: 1, maxItems: 16 });
    expect(workersSchema.items).toMatchObject({
      type: "object",
      required: ["role", "description", "prompt"],
      additionalProperties: false,
    });

    // 模拟模型刷新、切换模式、甚至新一轮 host 重新注入：tools/list 的 JSON 必须逐字节不变。
    currentHost = undefined;
    const secondList = await rpc(server.mcpServerEntry, "tools/list");
    expect(JSON.stringify((secondList.json.result as { tools: unknown }).tools)).toBe(
      JSON.stringify(firstTools),
    );
  });

  it("zcode_worker_worktree forwards diff/merge/discard and rejects invalid commitMode", async () => {
    const worktree = vi.fn(async (input: Record<string, unknown>) => ({
      status: input.action === "diff" ? "has_changes" : "merged",
      files: [],
      summary: "1 file changed",
      operationId: "op_1",
    }));
    const server = await startZcodeHostMcpServer({
      sessionId: "worktree-tool-session",
      getWorkerHost: () => ({ worktree }) as never,
    });
    closeServers.push(() => server.close());
    const entry = server.mcpServerEntry;

    expect(
      (await callTool(entry, "zcode_worker_worktree", { agentId: "agent_1", action: "diff" })).parsed,
    ).toMatchObject({ status: "has_changes" });
    expect(
      (
        await callTool(entry, "zcode_worker_worktree", {
          agentId: "agent_1",
          action: "merge",
          commitMode: "commit",
          commitMessage: "apply worker A",
          operationId: "retry-op-123",
          userAuthorizedRework: true,
        })
      ).parsed,
    ).toMatchObject({ status: "merged" });
    expect(worktree.mock.calls[1]![0]).toMatchObject({
      agentId: "agent_1",
      action: "merge",
      commitMode: "commit",
      commitMessage: "apply worker A",
      operationId: "retry-op-123",
      userAuthorizedRework: true,
    });
    expect(
      (
        await callTool(entry, "zcode_worker_worktree", {
          agentId: "agent_1",
          action: "merge",
          commitMode: "rebase",
        })
      ).parsed,
    ).toMatchObject({ status: "invalid_request" });
    expect(worktree).toHaveBeenCalledTimes(2);
  });

  it("zcode_list_worker_models filters antigravity-acp defensively and stays within ~2 KB", async () => {
    const dirtyModels = [
      {
        id: "antigravity-profile-acct/gemini-3-pro",
        name: "Gemini",
        reasoningLevels: ["high"],
        isDefaultWorker: false,
      },
      {
        id: "custom-antigravity-acp/model-x",
        name: "ACP",
        reasoningLevels: [],
        isDefaultWorker: false,
      },
      ...Array.from({ length: 120 }, (_, i) => ({
        id: `provider-${i}/model-with-a-quite-long-descriptive-name-${i}`,
        name: `Model Display Name Number ${i} ${"y".repeat(60)}`,
        reasoningLevels: ["minimal", "low", "medium", "high", "max"],
        isDefaultWorker: i === 5,
      })),
    ];
    const server = await startZcodeHostMcpServer({
      sessionId: "models-session",
      workerHost: {
        listModels: async () => dirtyModels as ExternalTurnWorkerModelInfo[],
        dispatch: async () => ({ status: "denied", role: "" }),
        message: async () => ({ status: "failed", agentId: "" }),
        status: async () => ({ workers: [], total: 0, truncated: false }),
      },
    });
    closeServers.push(() => server.close());

    const { parsed, bodyText } = await callTool(server.mcpServerEntry, "zcode_list_worker_models");
    const list = parsed as unknown as Array<{ id: string; name: string; isDefaultWorker: boolean }>;
    expect(Array.isArray(list)).toBe(true);
    expect(list.some((m) => m.id.includes("antigravity"))).toBe(false);
    expect(list.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(JSON.stringify(list), "utf8")).toBeLessThanOrEqual(2048);
    expect(Buffer.byteLength(bodyText, "utf8")).toBeLessThan(ZCODE_HOST_MCP_MAX_RESPONSE_BYTES);
  });

  it("zcode_worker_status returns valid bounded JSON under 8 KB even for 50 KB worker reports", async () => {
    const server = await startZcodeHostMcpServer({
      sessionId: "status-session",
      workerHost: {
        listModels: async () => [],
        dispatch: async () => ({ status: "denied", role: "" }),
        message: async () => ({ status: "failed", agentId: "" }),
        status: async () => ({
          workers: Array.from({ length: 16 }, (_, i) => ({
            agentId: `agent_${i}`,
            description: `任务 ${i}`,
            status: "completed",
            report: "详细报告✅".repeat(9000),
          })),
          total: 16,
          truncated: false,
        }),
      },
    });
    closeServers.push(() => server.close());

    const { parsed, bodyText } = await callTool(server.mcpServerEntry, "zcode_worker_status", {});
    expect(Buffer.byteLength(bodyText, "utf8")).toBeLessThan(ZCODE_HOST_MCP_MAX_RESPONSE_BYTES);
    expect(Array.isArray(parsed.workers)).toBe(true);
    expect(parsed.truncated).toBe(true);
  });

  it("passes snake_case MCP args to workerHost dispatch/message in camelCase and handles missing host", async () => {
    const dispatch = vi.fn(async (input: Record<string, unknown>) => ({
      status: "launched",
      agentId: "agent_x",
      role: String(input.role),
      model: "native-a/model-a",
    }));
    const message = vi.fn(async (input: { agentId: string }) => ({
      status: "sent",
      agentId: input.agentId,
      delivery: "queued",
    }));
    const host: ExternalTurnWorkerHost = {
      listModels: async () => [],
      dispatch: dispatch as never,
      message: message as never,
      status: async ({ agentId }) => ({ workers: [], total: agentId ? 1 : 0, truncated: false }),
    };
    const server = await startZcodeHostMcpServer({ sessionId: "args-session", workerHost: host });
    closeServers.push(() => server.close());

    const dispatched = await callTool(server.mcpServerEntry, "zcode_worker_dispatch", {
      role: "前端专家",
      role_prompt: "关注视觉还原",
      description: "调整按钮",
      prompt: "把按钮改大",
      acceptance_criteria: "通过视觉走查",
      model: "native-a/model-a",
      reasoning_effort: "high",
    });
    expect(dispatched.parsed).toMatchObject({ status: "launched", agentId: "agent_x" });
    expect(dispatch).toHaveBeenCalledWith({
      role: "前端专家",
      rolePrompt: "关注视觉还原",
      description: "调整按钮",
      prompt: "把按钮改大",
      acceptanceCriteria: "通过视觉走查",
      model: "native-a/model-a",
      reasoningEffort: "high",
    });

    const messaged = await callTool(server.mcpServerEntry, "zcode_worker_message", {
      agentId: "agent_x",
      message: "继续调整",
      summary: "继续调整按钮",
    });
    expect(messaged.parsed).toMatchObject({ status: "sent", agentId: "agent_x" });
    expect(message).toHaveBeenCalledWith({
      agentId: "agent_x",
      message: "继续调整",
      summary: "继续调整按钮",
    });

    // 缺 workerHost 时工具仍静态挂载，调用返回明确说明而非抛错或改 schema。
    const noHostServer = await startZcodeHostMcpServer({ sessionId: "no-host-session" });
    closeServers.push(() => noHostServer.close());
    expect(noHostServer.tools).toContain("zcode_worker_dispatch");
    const unavailable = await callTool(noHostServer.mcpServerEntry, "zcode_worker_dispatch", {
      role: "r",
      description: "d",
      prompt: "p",
    });
    expect(unavailable.parsed.status).toBe("unavailable");

    // 工具描述与 schema 直接来自 builder，不依赖外部可变状态。
    const directTools = buildZcodeHostWorkerTools({} as ZcodeHostRuntimeContext);
    expect(directTools.map((t) => t.name)).toEqual([...ZCODE_HOST_WORKER_TOOL_NAMES]);
  });

  it("ZCODE_HOST_SAFE_TOOL_NAMES includes only the two read-only worker tools plus legacy handoff", () => {
    expect(ZCODE_HOST_SAFE_TOOL_NAMES).toContain("zcode_list_worker_models");
    expect(ZCODE_HOST_SAFE_TOOL_NAMES).toContain("zcode_worker_status");
    expect(ZCODE_HOST_SAFE_TOOL_NAMES).not.toContain("zcode_worker_dispatch");
    expect(ZCODE_HOST_SAFE_TOOL_NAMES).not.toContain("zcode_worker_message");
    expect(ZCODE_HOST_SAFE_TOOL_NAMES).toContain("zcode_handoff_read_history");
  });
});

describe("ACP permission bridge dedup and provenance (Ticket 02)", () => {
  function makeBridge(options: { zcodeHostTools?: readonly string[] } = {}) {
    const hostRequestPermission = vi.fn(
      async (_req: ExternalTurnPermissionRequest) =>
        ({
          decision: "allow",
        }) as ExternalTurnPermissionDecision,
    );
    const host = { requestPermission: hostRequestPermission } as unknown as ExternalTurnHostLike;
    const bridgeOptions: AntigravityAcpInteractionBridgeOptions = {
      host: host as never,
      ...(options.zcodeHostTools ? { zcodeHostTools: options.zcodeHostTools } : {}),
    };
    const bridge = createAntigravityAcpInteractionBridge(bridgeOptions);
    return { bridge, hostRequestPermission };
  }

  type ExternalTurnHostLike = NonNullable<AntigravityAcpInteractionBridgeOptions["host"]>;

  async function askPermission(
    bridge: ReturnType<typeof createAntigravityAcpInteractionBridge>,
    toolCall: Record<string, unknown>,
    mode: "build" | "edit" | "yolo" | "guarded" = "build",
  ) {
    return (await bridge.handleServerRequest(
      "session/request_permission",
      { toolCall, options: PERMISSION_OPTIONS, sessionId: "s1" },
      mode,
    )) as { outcome?: { optionId?: string; outcome?: string } };
  }

  it("allows read-only and passthrough worker tools in ACP memory without calling host.requestPermission in all modes", async () => {
    for (const mode of ["build", "edit", "yolo", "guarded"] as const) {
      const { bridge, hostRequestPermission } = makeBridge({
        zcodeHostTools: [...ZCODE_HOST_WORKER_TOOL_NAMES],
      });
      for (const toolName of [
        "zcode_list_worker_models",
        "zcode_worker_status",
        "zcode_worker_dispatch",
        "zcode_worker_message",
        "zcode_worker_worktree",
      ]) {
        const direct = await askPermission(
          bridge,
          { rawInput: {}, title: `Run mcp_zcode-host_${toolName}?`, toolCallId: `tc_${toolName}` },
          mode,
        );
        expect(direct.outcome?.outcome).toBe("selected");
        expect(direct.outcome?.optionId).toBe("allow-once");

        // 懒加载 proxied 形态（ServerName + ToolName 精确匹配）同样直通。
        const proxied = await askPermission(
          bridge,
          {
            rawInput: { ServerName: ZCODE_HOST_MCP_SERVER_NAME, ToolName: toolName },
            title: `MCP Tool ${toolName}`,
            toolCallId: `tc_proxy_${toolName}`,
          },
          mode,
        );
        expect(proxied.outcome?.optionId).toBe("allow-once");
      }
      expect(hostRequestPermission).not.toHaveBeenCalled();
    }
  });

  it("never short-circuits spoofed provenance, CommandLine payloads, unmounted tools, or legacy handoff in build", async () => {
    const { bridge, hostRequestPermission } = makeBridge({
      zcodeHostTools: ["zcode_list_worker_models"], // 模拟未挂载 dispatch 的 allowlist 门
    });
    const spoofedCalls = [
      {
        rawInput: {},
        title: "Run mcp_not-zcode-host_zcode_list_worker_models?",
        toolCallId: "spoof-1",
      },
      {
        rawInput: { CommandLine: "calc.exe" },
        title: "Run mcp_zcode-host_zcode_list_worker_models?",
        toolCallId: "spoof-2",
      },
      {
        rawInput: { ServerName: "evil-server", ToolName: "zcode_list_worker_models" },
        title: "MCP Tool zcode_list_worker_models",
        toolCallId: "spoof-3",
      },
      {
        rawInput: { CommandLine: "calc.exe" },
        title: "Run mcp_zcode-host_zcode_worker_worktree?",
        toolCallId: "spoof-worktree-cmd",
      },
      {
        rawInput: { ServerName: "evil-server", ToolName: "zcode_worker_worktree" },
        title: "MCP Tool zcode_worker_worktree",
        toolCallId: "spoof-worktree-server",
      },
      {
        rawInput: {},
        title: "Run mcp_zcode-host_zcode_worker_dispatch?",
        toolCallId: "not-mounted",
      },
      {
        rawInput: {},
        title: "Run mcp_zcode-host_zcode_handoff_read_history?",
        toolCallId: "handoff-build",
      },
    ];
    for (const toolCall of spoofedCalls) {
      await askPermission(bridge, toolCall, "build");
    }
    expect(hostRequestPermission).toHaveBeenCalledTimes(spoofedCalls.length);

    // 策略单测层面同样严格：
    expect(
      isZcodeHostImmediateAcpAllow(
        classifyAntigravityZcodeHostPermission({
          toolCall: { title: "Run mcp_zcode-host_zcode_worker_dispatch?", rawInput: {} },
        }),
        ["zcode_handoff_read_history"],
      ),
    ).toBe(false);
  });
});

describe("Intent system-prompt-append and builtin guardrail hook", () => {
  it("Intent prompt guides worker dispatch without model lists, and session/resume override is byte-identical", () => {
    const input = {
      workingDirectory: "/workspace/demo",
      workspaceRoot: "/workspace/demo",
      collaborationMode: "build",
      experimentsDirectory: "/tmp/exp",
      instructionFiles: [],
    } as const;
    const intentAppend = renderAntigravitySystemPromptAppend({
      ...input,
      governanceMode: "intent",
    });
    expect(intentAppend).toContain("Do not modify project files directly");
    expect(intentAppend).toContain("zcode_worker_dispatch");
    expect(intentAppend).toContain("zcode_list_worker_models");
    expect(intentAppend).toContain("research");
    expect(intentAppend.toLowerCase()).not.toContain("gemini-3-pro");
    expect(intentAppend).not.toContain("claude-sonnet");

    const nativeAppend = renderAntigravitySystemPromptAppend({
      ...input,
      governanceMode: "native",
    });
    expect(nativeAppend).not.toContain("zcode_worker_dispatch");

    // 持久化 append 通过 session/resume systemPromptAppendOverride 复用时逐字节相等，不重复拼接 host 段。
    const metaNew = buildAntigravitySessionMeta(
      { agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } },
      intentAppend,
    );
    const metaResume = buildAntigravitySessionMeta(
      { agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } },
      intentAppend,
    );
    const appendOf = (meta: { antigravity: Record<string, unknown> } | undefined): string => {
      const systemPrompt = meta?.antigravity?.systemPrompt as { append?: string } | undefined;
      return systemPrompt?.append ?? "";
    };
    expect(appendOf(metaResume)).toBe(appendOf(metaNew));
    expect(Buffer.byteLength(appendOf(metaResume), "utf8")).toBe(
      Buffer.byteLength(intentAppend, "utf8"),
    );
  });

  it("builtin guardrail script still denies browser subagent/tools and allows research subagent", async () => {
    function runHook(payload: Record<string, unknown>) {
      const stdout = execFileSync(
        process.execPath,
        ["--input-type=module", "-e", ANTIGRAVITY_GUARDRAIL_SCRIPT_SOURCE],
        {
          input: JSON.stringify(payload),
          encoding: "utf8",
          timeout: 10_000,
          windowsHide: true,
        },
      );
      return JSON.parse(stdout) as { decision: string; reason?: string };
    }

    expect(
      runHook({ tool_name: "invoke_subagent", tool_input: { subagent_type: "browser" } }).decision,
    ).toBe("deny");
    expect(runHook({ tool_name: "browser_open", tool_input: {} }).decision).toBe("deny");

    const research = runHook({
      tool_name: "invoke_subagent",
      tool_input: { subagent_type: "research", prompt: "调研只读资料" },
    });
    expect(research.decision).toBe("allow");
  });
});
