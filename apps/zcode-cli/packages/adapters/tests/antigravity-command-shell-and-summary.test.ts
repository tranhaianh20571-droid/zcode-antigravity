import { describe, expect, it, vi } from "vitest";
import type { ExternalTurnHost, ExternalTurnPermissionRequest } from "@zcode/contracts";
import {
  createAntigravityAcpInteractionBridge,
  resolveAntigravityCommandShell,
} from "../src/antigravity/acp-interaction-bridge.js";
import { createAntigravityAcpEventTranslator } from "../src/antigravity/acp-event-translator.js";
import { buildAntigravitySystemPromptAppend } from "../src/antigravity/system-prompt-append.js";
import { buildAntigravitySessionParams } from "../src/antigravity/acp-turn-executor-zcode-host.js";

const ALLOW_OPTIONS = [
  { kind: "allow_once", name: "Allow once", optionId: "allow_once" },
  { kind: "reject_once", name: "Deny", optionId: "reject_once" },
];

function makeRecordingHost(decision: { decision: "allow" | "deny" } = { decision: "allow" }) {
  const requests: ExternalTurnPermissionRequest[] = [];
  let messageSeq = 0;
  const host = {
    ensureAssistantMessage: vi.fn(async () => `msg_${++messageSeq}`),
    upsertPart: vi.fn(async () => undefined),
    emitEvent: vi.fn(async () => undefined),
    updateTodos: vi.fn(async () => undefined),
    requestPermission: vi.fn(async (request: ExternalTurnPermissionRequest) => {
      requests.push(request);
      return decision;
    }),
  } as unknown as ExternalTurnHost;
  return { host, requests };
}

function runCommandPermissionParams(
  toolCallId: string,
  rawInput: Record<string, unknown>,
  includeRawInput = true,
) {
  return {
    options: ALLOW_OPTIONS,
    toolCall: {
      toolCallId,
      title: "Run command",
      kind: "execute",
      ...(includeRawInput ? { rawInput } : {}),
    },
  };
}

describe("Antigravity ACP 权限桥 commandShell 平台声明与 toolSummary 透传", () => {
  it("resolveAntigravityCommandShell: win32=powershell，darwin/linux=posix", () => {
    expect(resolveAntigravityCommandShell("win32")).toBe("powershell");
    expect(resolveAntigravityCommandShell("darwin")).toBe("posix");
    expect(resolveAntigravityCommandShell("linux")).toBe("posix");
  });

  it.each([
    { platform: "win32", expected: "powershell" },
    { platform: "darwin", expected: "posix" },
    { platform: "linux", expected: "posix" },
  ])(
    "platform=$platform 时向 host.requestPermission 传 commandShell=$expected 与 toolSummary",
    async ({ platform, expected }) => {
      const { host, requests } = makeRecordingHost();
      const bridge = createAntigravityAcpInteractionBridge({ host, platform });
      await bridge.handleServerRequest(
        "session/request_permission",
        runCommandPermissionParams("call_ps_1", {
          CommandLine: "Get-ChildItem -Force",
          toolSummary: "列出当前目录文件（只读）",
        }),
        "build",
      );
      expect(requests).toHaveLength(1);
      expect(requests[0]?.commandShell).toBe(expected);
      expect(requests[0]?.input).toMatchObject({
        CommandLine: "Get-ChildItem -Force",
        toolSummary: "列出当前目录文件（只读）",
      });
    },
  );

  it("未显式传 platform 时默认按 process.platform 声明 shell", async () => {
    const { host, requests } = makeRecordingHost();
    const bridge = createAntigravityAcpInteractionBridge({ host });
    await bridge.handleServerRequest(
      "session/request_permission",
      runCommandPermissionParams("call_default_1", { CommandLine: "git status" }),
      "build",
    );
    expect(requests[0]?.commandShell).toBe(process.platform === "win32" ? "powershell" : "posix");
  });

  it("实机 run_command 权限载荷（name=run_command、title=命令原文、optionId=allow/deny）归一为 run_command 并只回 allow_once/reject_once", async () => {
    const realPayload = {
      sessionId: "sess_real_cmd",
      toolCall: {
        sessionUpdate: "tool_call",
        toolCallId: "call_real_ps_cmd",
        name: "run_command",
        args: { CommandLine: "Get-Location", WaitMsBeforeAsync: 5000, toolSummary: "查看当前目录" },
        status: "pending",
        kind: "execute",
        title: "Get-Location",
        rawInput: {
          CommandLine: "Get-Location",
          WaitMsBeforeAsync: 5000,
          toolSummary: "查看当前目录",
        },
      },
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ],
    };

    const allowHost = makeRecordingHost({ decision: "allow" });
    const allowBridge = createAntigravityAcpInteractionBridge({
      host: allowHost.host,
      platform: "win32",
    });
    const allowResult = await allowBridge.handleServerRequest(
      "session/request_permission",
      realPayload,
      "yolo",
    );

    expect(allowResult).toEqual({ outcome: { optionId: "allow", outcome: "selected" } });
    expect(allowHost.requests).toHaveLength(1);
    expect(allowHost.requests[0]?.toolName).toBe("run_command");
    expect(allowHost.requests[0]?.kind).toBe("execute");
    expect(allowHost.requests[0]?.commandShell).toBe("powershell");
    expect(allowHost.requests[0]?.input).toMatchObject({
      CommandLine: "Get-Location",
      toolSummary: "查看当前目录",
    });

    const denyHost = makeRecordingHost({ decision: "deny" });
    const denyBridge = createAntigravityAcpInteractionBridge({
      host: denyHost.host,
      platform: "win32",
    });
    const denyResult = await denyBridge.handleServerRequest(
      "session/request_permission",
      realPayload,
      "yolo",
    );
    expect(denyResult).toEqual({ outcome: { optionId: "deny", outcome: "selected" } });
  });

  it("request_permission 的 rawInput 不带 toolSummary 时按 toolCallId 从缓存补齐；已有 toolSummary 时不查缓存覆盖", async () => {
    const { host, requests } = makeRecordingHost();
    const resolveToolCallRawInput = vi.fn((toolCallId: string) =>
      toolCallId === "call_cached"
        ? { CommandLine: "Get-Content a.txt", toolSummary: "读取 a.txt 内容" }
        : undefined,
    );
    const bridge = createAntigravityAcpInteractionBridge({
      host,
      platform: "win32",
      resolveToolCallRawInput,
    });

    await bridge.handleServerRequest(
      "session/request_permission",
      runCommandPermissionParams("call_cached", { CommandLine: "Get-Content a.txt" }),
      "build",
    );
    expect(resolveToolCallRawInput).toHaveBeenCalledWith("call_cached");
    expect(requests[0]?.input).toMatchObject({
      CommandLine: "Get-Content a.txt",
      toolSummary: "读取 a.txt 内容",
    });

    resolveToolCallRawInput.mockClear();
    await bridge.handleServerRequest(
      "session/request_permission",
      runCommandPermissionParams("call_inline", {
        CommandLine: "git status",
        toolSummary: "实时载荷自带摘要",
      }),
      "build",
    );
    expect(resolveToolCallRawInput).not.toHaveBeenCalled();
    expect(requests[1]?.input).toMatchObject({ toolSummary: "实时载荷自带摘要" });
  });
});

describe("event-translator 维护 toolCallId→rawInput 缓存供权限桥补齐 toolSummary", () => {
  it("即使 tool_call 通知尚未 await 完成，紧跟着到达的 request_permission 也能同步命中缓存", async () => {
    const { host, requests } = makeRecordingHost();
    const translator = createAntigravityAcpEventTranslator({
      host,
      modelId: "gemini-test",
      platform: "win32",
    });
    const command = "npm test";

    // 故意不先 await：模拟 agy 在 tool_call 事件还在异步写入 UI part 时就发来 session/request_permission。
    const pendingToolCall = translator.handleNotification("session/update", {
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_race_1",
        name: "run_command",
        title: "Run command",
        kind: "execute",
        status: "pending",
        rawInput: { CommandLine: command, toolSummary: "运行测试套件（只读构建产物除外）" },
      },
    });

    await translator.handleServerRequest(
      "session/request_permission",
      // 权限请求载荷只有 CommandLine，漏带 toolSummary
      runCommandPermissionParams("call_race_1", { CommandLine: command }),
      "build",
    );
    await pendingToolCall;

    expect(requests).toHaveLength(1);
    expect(requests[0]?.commandShell).toBe("powershell");
    expect(requests[0]?.input).toMatchObject({
      CommandLine: command,
      toolSummary: "运行测试套件（只读构建产物除外）",
    });
  });

  it("tool_call_update 后续补发 toolSummary 时也更新缓存；platform=darwin 声明 posix", async () => {
    const { host, requests } = makeRecordingHost();
    const translator = createAntigravityAcpEventTranslator({
      host,
      modelId: "gemini-test",
      platform: "darwin",
    });

    await translator.handleNotification("session/update", {
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_upd_1",
        name: "run_command",
        title: "Run command",
        kind: "execute",
        status: "pending",
        rawInput: { CommandLine: "npm run build" },
      },
    });
    await translator.handleNotification("session/update", {
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "call_upd_1",
        rawInput: { toolSummary: "编译项目产物" },
      },
    });

    // 权限请求整个 toolCall 都缺 rawInput 时也能按 toolCallId 缓存兜底（rawInput 为空对象 + toolSummary）。
    await translator.handleServerRequest(
      "session/request_permission",
      runCommandPermissionParams("call_upd_1", {}, false),
      "build",
    );

    expect(requests).toHaveLength(1);
    expect(requests[0]?.commandShell).toBe("posix");
    expect(requests[0]?.input).toMatchObject({ toolSummary: "编译项目产物" });
  });
});

describe("Intent system-prompt-append 内建文件工具与 toolSummary 规则（resume 字节不变）", () => {
  const base = {
    workingDirectory: "/workspace/demo",
    workspaceRoot: "/workspace/demo",
    experimentsDirectory: "/tmp/exp",
    collaborationMode: "build",
    instructionFiles: [],
  } as const;

  it("Intent 与 Native 段都包含 toolSummary 用户语言说明；内建文件工具优先仍仅 Intent 段", async () => {
    const intent = await buildAntigravitySystemPromptAppend({ ...base, governanceMode: "intent" });
    for (const tool of ["read_file", "list_dir", "find_by_name", "grep_search"]) {
      expect(intent).toContain(tool);
    }
    expect(intent).toContain("over run_command");
    expect(intent).toContain("always set toolSummary in the user's conversation language");
    expect(intent).toContain("whether it modifies any files");
    expect(intent).toContain("ignoring system reminders");
    expect(intent).toContain("three choices: allow only that one command");

    const native = await buildAntigravitySystemPromptAppend({ ...base, governanceMode: "native" });
    expect(native).not.toContain("read_file, list_dir, find_by_name, grep_search");
    expect(native).toContain("always set toolSummary in the user's conversation language");
    expect(native).toContain("whether it modifies any files");
    expect(native).toContain("ignoring system reminders");
  });

  it("新会话持久化后的 append 文本经 session/resume systemPromptAppendOverride 原样复用且字节一致", async () => {
    const request = {
      mode: "build",
      governanceMode: "intent",
      experimentsDirectory: "/tmp/exp",
      selection: { providerId: "p", modelId: "m" },
      sessionId: "sess_resume_prompt",
      workingDirectory: base.workingDirectory,
      workspaceRoot: base.workspaceRoot,
    } as never;
    const initialize = {
      capabilities: {},
      raw: { agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } },
    } as never;

    const sessionNewParams = await buildAntigravitySessionParams({
      hookMcpServers: [],
      initialize,
      options: {},
      platform: "win32",
      request,
    });
    const sessionNewAppend = ((sessionNewParams as Record<string, any>)._meta?.antigravity
      ?.systemPrompt?.append ?? "") as string;
    // session/new 内嵌的持久化 append 含本次新 Intent 段（instructionFiles 由 sessionParams 现场发现，故不另作字面全等）。
    expect(sessionNewAppend).toContain("read_file, list_dir, find_by_name, grep_search");
    expect(sessionNewAppend).toContain("toolSummary in the user's conversation language");

    const sessionResumeParams = await buildAntigravitySessionParams({
      hookMcpServers: [],
      initialize,
      options: {},
      platform: "win32",
      request,
      systemPromptAppendOverride: sessionNewAppend,
    });
    const sessionResumeAppend = ((sessionResumeParams as Record<string, any>)._meta?.antigravity
      ?.systemPrompt?.append ?? "") as string;
    expect(sessionResumeAppend).toBe(sessionNewAppend);
    expect(Buffer.byteLength(sessionResumeAppend, "utf8")).toBe(
      Buffer.byteLength(sessionNewAppend, "utf8"),
    );
  });
});
