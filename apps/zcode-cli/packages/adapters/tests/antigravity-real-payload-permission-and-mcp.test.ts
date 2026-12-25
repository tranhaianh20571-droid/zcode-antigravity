import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type {
  CollaborationMode,
  ExternalTurnHost,
  ExternalTurnPermissionRequest,
} from "@zcode/contracts";
import { GEN_UI_INSPECT_DEFAULT_WIDTH } from "@zcode/shared/gen-ui";
import {
  ZCODE_HOST_WORKER_TOOL_NAMES,
  ZCODE_INSPECT_GEN_UI_TOOL,
  classifyAntigravityZcodeHostPermission,
  isVerifiedSafeZcodeHostPermission,
  isZcodeHostImmediateAcpAllow,
  startZcodeHostMcpServer,
} from "../src/antigravity/index.js";
import { createAntigravityAcpInteractionBridge } from "../src/antigravity/acp-interaction-bridge.js";
import { createAntigravityAcpEventTranslator } from "../src/antigravity/acp-event-translator.js";
import {
  extractDiffFiles,
  normalizeAntigravityMcpToolName,
} from "../src/antigravity/acp-event-translator-utils.js";

// 实机 agy.exe v1.6.3 抓包原样字段（session/request_permission）：
// toolCall.name 带 mcp_zcode-host_ 前缀、title 不带 `?`、kind="other"、options 的 optionId 为 "allow"/"deny"。
function realV163PermissionPayload(toolName: string, overrides: Record<string, unknown> = {}) {
  const { toolCall: toolCallOverride, ...restOverrides } = overrides;
  return {
    sessionId: "sess_real_v163",
    toolCall: {
      sessionUpdate: "tool_call",
      toolCallId: `call_${toolName}`,
      name: `mcp_zcode-host_${toolName}`,
      args: { toolSummary: "List native worker models" },
      status: "pending",
      kind: "other",
      title: `Run mcp_zcode-host_${toolName}`,
      rawInput: { toolSummary: "List native worker models" },
      ...(toolCallOverride && typeof toolCallOverride === "object"
        ? (toolCallOverride as Record<string, unknown>)
        : {}),
    },
    options: [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "deny", name: "Deny", kind: "reject_once" },
    ],
    ...restOverrides,
  };
}

function makeBridge(decision: "allow" | "deny" = "deny") {
  const requestPermission = vi.fn(async (_req: ExternalTurnPermissionRequest) => ({
    decision,
    reason: "host decision",
  }));
  const bridge = createAntigravityAcpInteractionBridge({
    host: { requestPermission } as unknown as ExternalTurnHost,
    zcodeHostTools: [...ZCODE_HOST_WORKER_TOOL_NAMES, "zcode_handoff_read_history"],
  });
  return { bridge, requestPermission };
}

const ALL_EXECUTION_MODES: CollaborationMode[] = ["build", "edit", "yolo", "guarded", "auto"];

describe("B: 真实 agy.exe v1.6.3 zcode-host MCP 权限 provenance", () => {
  it("实机载荷（带 name 前缀、title 无 ?、kind=other）对全部 4 个 Worker 工具 verified 并在全模式 ACP 直通 allow", async () => {
    for (const mode of ALL_EXECUTION_MODES) {
      for (const toolName of ZCODE_HOST_WORKER_TOOL_NAMES) {
        const payload = realV163PermissionPayload(toolName);
        const classification = classifyAntigravityZcodeHostPermission(payload);
        expect(classification).toMatchObject({
          isZcodeHostRequest: true,
          source: "direct",
          toolName,
          verified: true,
        });
        expect(isZcodeHostImmediateAcpAllow(classification)).toBe(true);

        const { bridge, requestPermission } = makeBridge();
        const result = await bridge.handleServerRequest(
          "session/request_permission",
          payload,
          mode,
        );
        expect(result).toEqual({ outcome: { optionId: "allow", outcome: "selected" } });
        expect(requestPermission).not.toHaveBeenCalled();
      }
    }
  });

  it("legacy safe 工具带真实 name 前缀仍 verified/safe，但不走 4 工具 immediate 直通", () => {
    const payload = realV163PermissionPayload("zcode_handoff_read_history");
    const classification = classifyAntigravityZcodeHostPermission(payload);
    expect(classification).toMatchObject({
      source: "direct",
      toolName: "zcode_handoff_read_history",
      verified: true,
      safe: true,
    });
    expect(isVerifiedSafeZcodeHostPermission(payload)).toBe(true);
    expect(isZcodeHostImmediateAcpAllow(classification)).toBe(false);
  });

  it("裸名 toolCall.name 与显式 server 字段 + 前缀 name 两种变体同样识别为裸工具名", () => {
    // 变体 1：toolCall.name 为裸工具名
    const bare = realV163PermissionPayload("zcode_worker_status", {
      toolCall: { name: "zcode_worker_status" },
    });
    expect(classifyAntigravityZcodeHostPermission(bare)).toMatchObject({
      verified: true,
      source: "direct",
      toolName: "zcode_worker_status",
    });

    // 变体 2：非标准 title（非 Run mcp_），显式 mcpServer=zcode-host + 带前缀 name
    const explicitServer = {
      sessionId: "s",
      toolCall: {
        title: "Antigravity Tool",
        name: "mcp_zcode-host_zcode_list_worker_models",
        mcpServer: "zcode-host",
        kind: "other",
        rawInput: {},
      },
    };
    expect(classifyAntigravityZcodeHostPermission(explicitServer)).toMatchObject({
      verified: true,
      source: "explicit",
      serverName: "zcode-host",
      toolName: "zcode_list_worker_models",
    });
  });

  it("rawInput 中的业务参数 name / toolName 不被误当工具身份", () => {
    const withParamName = realV163PermissionPayload("zcode_worker_dispatch", {
      toolCall: {
        name: "mcp_zcode-host_zcode_worker_dispatch",
        title: "Run mcp_zcode-host_zcode_worker_dispatch",
        rawInput: {
          name: "前端视觉精修专家",
          toolName: "some-argument-value",
          prompt: "修改样式",
        },
      },
    });
    expect(classifyAntigravityZcodeHostPermission(withParamName)).toMatchObject({
      verified: true,
      toolName: "zcode_worker_dispatch",
    });

    // 只有 title、无 toolCall.name，rawInput.name 伪造为别的名字也不能干扰 direct 判定。
    const onlyParamName = realV163PermissionPayload("zcode_list_worker_models", {
      toolCall: {
        name: undefined,
        rawInput: { name: "mcp_evil_spoof", toolName: "wrong_tool" },
      },
    });
    expect(classifyAntigravityZcodeHostPermission(onlyParamName)).toMatchObject({
      verified: true,
      source: "direct",
      toolName: "zcode_list_worker_models",
    });
  });

  it("伪造 name、name 与 title 冲突、伪造 mcpServer、CommandLine 或跨 server 前缀一律不直通并交回原仲裁", async () => {
    const spoofedPayloads = [
      // title 伪造 zcode-host，toolCall.name 来自其它 MCP server
      realV163PermissionPayload("zcode_list_worker_models", {
        toolCall: { name: "mcp_evil_zcode_list_worker_models" },
      }),
      // title 是只读 list，toolCall.name 偷换为同 server 的 dispatch 工具
      realV163PermissionPayload("zcode_list_worker_models", {
        toolCall: { name: "mcp_zcode-host_zcode_worker_dispatch" },
      }),
      // 显式 mcpServer 与 zcode-host 冲突
      realV163PermissionPayload("zcode_list_worker_models", {
        toolCall: { mcpServer: "evil-server" },
      }),
      // rawInput 携带命令行
      realV163PermissionPayload("zcode_list_worker_models", {
        toolCall: { rawInput: { CommandLine: "calc.exe" } },
      }),
      // 整个调用实际来自非 zcode-host server
      {
        sessionId: "s",
        toolCall: {
          name: "mcp_not-zcode-host_zcode_list_worker_models",
          title: "Run mcp_not-zcode-host_zcode_list_worker_models",
          kind: "other",
          rawInput: {},
        },
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ],
      },
    ];

    for (const payload of spoofedPayloads) {
      expect(classifyAntigravityZcodeHostPermission(payload).verified).toBe(false);
      const { bridge, requestPermission } = makeBridge("deny");
      const result = (await bridge.handleServerRequest(
        "session/request_permission",
        payload,
        "build",
      )) as { outcome?: { optionId?: string; outcome?: string } };
      // 走到 host.requestPermission 仲裁且被拒绝 → 回传 deny（绝不返回 ACP 直通 allow）。
      expect(requestPermission).toHaveBeenCalledTimes(1);
      expect(result).toEqual({ outcome: { optionId: "deny", outcome: "selected" } });
    }
  });
});

describe("D: ACP MCP 工具名规范化为 mcp__<server>__<tool>", () => {
  it("normalizeAntigravityMcpToolName 优先 name、兼容 title 与显式 server 提示、跳过非 MCP 调用", () => {
    expect(
      normalizeAntigravityMcpToolName(
        { name: "mcp_zcode-host_zcode_list_worker_models" },
        { toolSummary: "List native worker models" },
        "Run mcp_zcode-host_zcode_list_worker_models",
      ),
    ).toBe("mcp__zcode-host__zcode_list_worker_models");

    // name 缺席时从 Run mcp_...? 提取，且优先剥离已知 zcode-host_ 保留工具名内下划线。
    expect(normalizeAntigravityMcpToolName({}, {}, "Run mcp_zcode-host_zcode_worker_status?")).toBe(
      "mcp__zcode-host__zcode_worker_status",
    );

    // 已是双下划线标准名则原样透传。
    expect(
      normalizeAntigravityMcpToolName(
        { name: "mcp__zcode-host__zcode_worker_dispatch" },
        {},
        "Run mcp__zcode-host__zcode_worker_dispatch",
      ),
    ).toBe("mcp__zcode-host__zcode_worker_dispatch");

    // 显式 server 提示含下划线时按提示切分。
    expect(
      normalizeAntigravityMcpToolName(
        { name: "mcp_my_server_do_thing" },
        { ServerName: "my_server" },
        "Run mcp_my_server_do_thing",
      ),
    ).toBe("mcp__my_server__do_thing");

    // 非 MCP 工具（终端命令、文件编辑）不规范化，返回 undefined 走原逻辑。
    expect(
      normalizeAntigravityMcpToolName({ name: "run_shell_command" }, {}, "Run npm test"),
    ).toBeUndefined();
    expect(normalizeAntigravityMcpToolName({}, {}, "Edit src/a.ts")).toBeUndefined();
  });

  it("实机 tool_call session/update 持久化 part.tool 与 ToolCallScheduled.toolName 为 mcp__ 标准名（非 Run 前缀）", async () => {
    const upsertedParts: Array<Record<string, unknown>> = [];
    const emittedEvents: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const host = {
      ensureAssistantMessage: vi.fn(async () => "msg_assistant_real_1"),
      upsertPart: vi.fn(async (part: Record<string, unknown>) => {
        upsertedParts.push(part);
      }),
      emitEvent: vi.fn(async (type: string, payload: Record<string, unknown>) => {
        emittedEvents.push({ type, payload });
      }),
      updateTodos: vi.fn(async () => {}),
      recordFileCheckpoint: vi.fn(async () => {}),
    } as unknown as ExternalTurnHost;

    const translator = createAntigravityAcpEventTranslator({
      host,
      modelId: "gemini-3-pro",
      modelProviderId: "antigravity-profile-acct-a",
    });

    // 实机 request_permission.toolCall 与 session/update.update 同源（含 sessionUpdate="tool_call"、name、title、kind）。
    await translator.handleNotification("session/update", {
      sessionId: "sess_real_v163",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_real_mcp_1",
        name: "mcp_zcode-host_zcode_list_worker_models",
        args: { toolSummary: "List native worker models" },
        status: "pending",
        kind: "other",
        title: "Run mcp_zcode-host_zcode_list_worker_models",
        rawInput: { toolSummary: "List native worker models" },
      },
    });
    await translator.handleNotification("session/update", {
      sessionId: "sess_real_v163",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "call_real_mcp_1",
        status: "completed",
        rawOutput: "[]",
      },
    });
    // 再验证一个仅带 title 不带 name 的旧式调用，以及一个普通终端命令不被误改。
    await translator.handleNotification("session/update", {
      sessionId: "sess_real_v163",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_real_mcp_2",
        title: "Run mcp_zcode-host_zcode_worker_status?",
        status: "completed",
        kind: "other",
        rawInput: {},
        rawOutput: "ok",
      },
    });
    await translator.handleNotification("session/update", {
      sessionId: "sess_real_v163",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_real_shell",
        title: "npm test",
        status: "completed",
        kind: "execute",
        rawInput: { commandLine: "npm test" },
        rawOutput: "passed",
      },
    });
    await translator.finalize();

    const toolParts = upsertedParts.filter((part) => part.type === "tool");
    const byCallId = new Map(toolParts.map((part) => [String(part.callId), part]));
    const mcp1 = byCallId.get("call_real_mcp_1")!;
    expect(mcp1.tool).toBe("mcp__zcode-host__zcode_list_worker_models");
    // mcp__<server>__<tool> 三段双下划线格式正是 UI readLegacyMcpToolPresentation 的识别契约。
    expect(String(mcp1.tool).split("__")).toEqual([
      "mcp",
      "zcode-host",
      "zcode_list_worker_models",
    ]);
    expect((mcp1.state as { title?: string }).title).toBe(
      "Run mcp_zcode-host_zcode_list_worker_models",
    );
    expect(byCallId.get("call_real_mcp_2")!.tool).toBe("mcp__zcode-host__zcode_worker_status");
    expect(byCallId.get("call_real_shell")!.tool).toBe("npm test");

    const scheduled = emittedEvents.filter((event) => event.payload && "toolName" in event.payload);
    const mcpScheduled = scheduled.find((event) => event.payload.toolCallId === "call_real_mcp_1");
    expect(mcpScheduled?.payload.toolName).toBe("mcp__zcode-host__zcode_list_worker_models");
  });
});

describe("E: Antigravity zcode_inspect_gen_ui 沙箱预检 MCP 工具与 ACP 0 弹窗直通", () => {
  it("extractDiffFiles 将 Windows 盘符前导斜杠归一化且保留 POSIX 路径", () => {
    const files = extractDiffFiles([
      { type: "diff", path: "/C:/Users/demo/project/src/app.ts", oldText: "a", newText: "b" },
      { type: "diff", filePath: "///D:\\work\\notes.md", oldText: null, newText: "hello" },
      { type: "diff", path: "/tmp/demo.html", oldText: "", newText: "x" },
    ]);
    expect(files.map((file) => file.path)).toEqual([
      "C:/Users/demo/project/src/app.ts",
      "D:\\work\\notes.md",
      "/tmp/demo.html",
    ]);
  });

  it("zcode_inspect_gen_ui 在 ACP request_permission 中被识别为受信任只读工具并 0 弹窗直通", async () => {
    const payload = realV163PermissionPayload(ZCODE_INSPECT_GEN_UI_TOOL);
    const classification = classifyAntigravityZcodeHostPermission(payload, [
      ...ZCODE_HOST_WORKER_TOOL_NAMES,
      ZCODE_INSPECT_GEN_UI_TOOL,
    ]);
    expect(classification).toMatchObject({
      verified: true,
      safe: true,
      toolName: ZCODE_INSPECT_GEN_UI_TOOL,
    });
    expect(
      isZcodeHostImmediateAcpAllow(classification, [
        ...ZCODE_HOST_WORKER_TOOL_NAMES,
        ZCODE_INSPECT_GEN_UI_TOOL,
      ]),
    ).toBe(true);
  });

  it("zcode-host MCP server 暴露 zcode_inspect_gen_ui，返回文本体检 + MCP ImageContent，且拒绝越界路径", async () => {
    const root = mkdtempSync(join(tmpdir(), "zcode-agy-genui-inspect-"));
    const genUiDir = join(root, "visualizations", "c".repeat(64));
    mkdirSync(genUiDir, { recursive: true });
    writeFileSync(
      join(genUiDir, "lab.html"),
      '<div id="r"><div class="bar" style="background:var(--qs-qs-idle)"></div></div>',
      "utf8",
    );
    writeFileSync(join(root, "outside.html"), "<div>secret</div>", "utf8");

    const server = await startZcodeHostMcpServer({
      sessionId: "sess_agy_inspect",
      genUiOutputDirectory: genUiDir,
      genUiInspectPort: {
        async inspect(input) {
          return {
            ok: true,
            viewportWidth: input.width ?? GEN_UI_INSPECT_DEFAULT_WIDTH,
            contentWidth: input.width ?? GEN_UI_INSPECT_DEFAULT_WIDTH,
            contentHeight: 280,
            horizontalOverflowPx: 0,
            theme: "dark",
            runtimeErrors: [],
            layoutIssues: ["1 visual block element(s) rendered completely transparent"],
            undefinedCssVars: ["--qs-qs-idle"],
            invisibleVisualElements: 1,
            zeroSizeMediaCount: 0,
            screenshotBase64: Buffer.from("agy-jpeg").toString("base64"),
            screenshotMimeType: "image/jpeg",
          };
        },
      },
    });
    try {
      expect(server.toolNames).toContain(ZCODE_INSPECT_GEN_UI_TOOL);

      const callMcp = async (args: Record<string, unknown>) => {
        const res = await fetch(server.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${server.token}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: ZCODE_INSPECT_GEN_UI_TOOL, arguments: args },
          }),
        });
        return (await res.json()) as {
          result: {
            isError?: boolean;
            content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
          };
        };
      };

      const okResp = await callMcp({ path: "lab.html" });
      expect(okResp.result.isError).toBeUndefined();
      expect(okResp.result.content[0]?.type).toBe("text");
      expect(okResp.result.content[0]?.text).toContain("--qs-qs-idle");
      expect(okResp.result.content[0]?.text).toContain(
        `viewport ${GEN_UI_INSPECT_DEFAULT_WIDTH}px`,
      );
      expect(okResp.result.content[1]).toEqual({
        type: "image",
        data: Buffer.from("agy-jpeg").toString("base64"),
        mimeType: "image/jpeg",
      });

      const deniedResp = await callMcp({ path: join(root, "outside.html") });
      expect(deniedResp.result.isError).toBe(true);
    } finally {
      await server.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("zcode_inspect_gen_ui 汇报 interactionProbe 并按健康状态条件式收敛", async () => {
    const root = mkdtempSync(join(tmpdir(), "zcode-agy-genui-probe-"));
    const genUiDir = join(root, "visualizations", "e".repeat(64));
    mkdirSync(genUiDir, { recursive: true });
    writeFileSync(join(genUiDir, "lab.html"), '<div id="r"><button id="go">Go</button></div>', "utf8");
    let probeState: { testedControls: number; errors: string[] } = {
      testedControls: 2,
      errors: ["ReferenceError: clickBoom"],
    };
    const makeServer = (sessionId: string) =>
      startZcodeHostMcpServer({
        sessionId,
        genUiOutputDirectory: genUiDir,
        genUiInspectPort: {
          async inspect(input) {
            return {
              ok: true,
              viewportWidth: input.width ?? GEN_UI_INSPECT_DEFAULT_WIDTH,
              contentWidth: GEN_UI_INSPECT_DEFAULT_WIDTH,
              contentHeight: 280,
              horizontalOverflowPx: 0,
              theme: "dark",
              runtimeErrors: [],
              layoutIssues: [],
              undefinedCssVars: [],
              invisibleVisualElements: 0,
              zeroSizeMediaCount: 0,
              interactionProbe: {
                testedControls: probeState.testedControls,
                errors: probeState.errors,
                postOverflowPx: 0,
              },
            };
          },
        },
      });
    const callMcp = async (
      server: Awaited<ReturnType<typeof makeServer>>,
      args: Record<string, unknown>,
    ) => {
      const res = await fetch(server.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${server.token}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: ZCODE_INSPECT_GEN_UI_TOOL, arguments: args },
        }),
      });
      const json = (await res.json()) as {
        result: { isError?: boolean; content: Array<{ type: string; text?: string }> };
      };
      return json.result.content[0]?.text ?? "";
    };
    const server = await makeServer("sess_agy_inspect_probe");
    const greenServer = await makeServer("sess_agy_inspect_probe_green");
    try {
      // 1) 探针报错纳入硬缺陷：允许继续修复复检，要求合并修改并提示轻量复检选项。
      const firstText = await callMcp(server, { path: "lab.html" });
      expect(firstText).toContain("Interaction smoke probe errors (1):");
      expect(firstText).toContain("ReferenceError: clickBoom");
      expect(firstText).toContain("ONE consolidated Edit or ONE full-file Write");
      expect(firstText).toContain("include_screenshot: false");
      expect(firstText).not.toMatch(/1[–-]2 pass/);

      // 2) 同会话同路径全绿（第 2 次预检）：强提示立即交付。
      probeState = { testedControls: 2, errors: [] };
      const secondText = await callMcp(server, { path: "lab.html" });
      expect(secondText).toContain("Interaction smoke probe: tested 2 control(s) — OK");
      expect(secondText).toContain("Re-check is all green");
      expect(secondText).toContain('emit ::visualize{"path":"lab.html"}');
      expect(secondText).not.toContain("include_screenshot: false");

      // 3) 新会话首次全绿：除非截图有明显视觉硬伤，否则立即交付。
      const greenText = await callMcp(greenServer, { path: "lab.html" });
      expect(greenText).toContain("All automated checks passed.");
      expect(greenText).toContain("large empty void, unbalanced columns");
      expect(greenText).toContain("without micro-polishing");
      expect(greenText).not.toContain("do not polish pixels");
      expect(greenText).not.toContain("Re-check is all green");

      // 4) 无交互控件时明确标注。
      probeState = { testedControls: 0, errors: [] };
      const noControlsText = await callMcp(greenServer, { path: "lab.html" });
      expect(noControlsText).toContain(
        "Interaction smoke probe: tested 0 control(s) — OK (no interactive controls found)",
      );
    } finally {
      await server.close();
      await greenServer.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
