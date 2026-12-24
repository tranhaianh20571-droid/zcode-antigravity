import { describe, expect, it, vi } from "vitest";
import type { ExternalTurnHost, ExternalTurnPermissionRequest } from "@zcode/contracts";
import { createAntigravityAcpInteractionBridge } from "../../adapters/src/antigravity/acp-interaction-bridge.js";
import { buildAntigravitySystemPromptAppend } from "../../adapters/src/antigravity/system-prompt-append.js";
import { buildAntigravitySessionParams } from "../../adapters/src/antigravity/acp-turn-executor-zcode-host.js";

function permissionParams(options: Array<{ kind: string; name: string; optionId: string }>) {
  return {
    options,
    toolCall: {
      kind: "edit",
      rawInput: { path: "src/a.ts" },
      title: "Edit file",
      toolCallId: "perm-1",
    },
  };
}

function makeHost(decision: Awaited<ReturnType<ExternalTurnHost["requestPermission"]>>): {
  host: ExternalTurnHost;
  requests: ExternalTurnPermissionRequest[];
} {
  const requests: ExternalTurnPermissionRequest[] = [];
  const host = {
    requestPermission: vi.fn(async (request: ExternalTurnPermissionRequest) => {
      requests.push(request);
      return decision;
    }),
  } as unknown as ExternalTurnHost;
  return { host, requests };
}

describe("Antigravity ACP 权限桥接（T3）", () => {
  const options = [
    { kind: "allow_once", name: "Allow once", optionId: "allow_once" },
    { kind: "allow_always", name: "Allow always", optionId: "allow_always" },
    { kind: "reject_once", name: "Deny", optionId: "reject_once" },
  ];

  it("批准时只回传 allow_once，即使宿主带有持久规则更新也绝不回传 allow_always", async () => {
    const { host, requests } = makeHost({
      decision: "allow",
      permissionUpdates: [{ type: "addRules", behavior: "allow", rules: [{ toolName: "Edit" }] }],
    });
    const bridge = createAntigravityAcpInteractionBridge({ host });
    const result = await bridge.handleServerRequest(
      "session/request_permission",
      permissionParams(options),
      "build",
    );
    expect(result).toEqual({ outcome: { optionId: "allow_once", outcome: "selected" } });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      input: { path: "src/a.ts" },
      kind: "edit",
      mode: "build",
      toolName: "Edit file",
      zcodeHostSafe: false,
    });
  });

  it("拒绝时回传 reject_once", async () => {
    const { host } = makeHost({ decision: "deny", reason: "denied" });
    const bridge = createAntigravityAcpInteractionBridge({ host });
    const result = await bridge.handleServerRequest(
      "session/request_permission",
      permissionParams(options),
      "build",
    );
    expect(result).toEqual({ outcome: { optionId: "reject_once", outcome: "selected" } });
  });

  it("ACP 只提供 allow_always 时不回传 allow_always（宁可按取消处理）", async () => {
    const { host } = makeHost({ decision: "allow" });
    const bridge = createAntigravityAcpInteractionBridge({ host });
    const result = await bridge.handleServerRequest(
      "session/request_permission",
      permissionParams([
        { kind: "allow_always", name: "Allow always", optionId: "allow_always" },
        { kind: "reject_once", name: "Deny", optionId: "reject_once" },
      ]),
      "build",
    );
    expect(result).toEqual({ outcome: { outcome: "cancelled" } });
  });

  it("mode=plan 兼容映射为 Intent 治理模式并保持执行策略传入宿主", async () => {
    const { host, requests } = makeHost({ decision: "allow" });
    const bridge = createAntigravityAcpInteractionBridge({ host });
    await bridge.handleServerRequest(
      "session/request_permission",
      permissionParams(options),
      "plan",
    );
    expect(requests[0]).toMatchObject({ mode: "build" });
  });
});

describe("Antigravity 系统提示权限规则同步（T3）", () => {
  const base = {
    env: {},
    instructionFiles: [],
    platform: "linux" as const,
    workingDirectory: "/workspace/project",
    workspaceRoot: "/workspace/project",
  };

  it("Native Guarded / YOLO 渲染对应执行策略规则", async () => {
    const guarded = await buildAntigravitySystemPromptAppend({
      ...base,
      collaborationMode: "guarded",
      governanceMode: "native",
    });
    expect(guarded).toContain("Governance mode: native");
    expect(guarded).toContain("Execution policy: guarded");
    expect(guarded).toContain("## Permission rules (Native mode)");
    expect(guarded).toContain("Guarded policy: ordinary operations run without prompts");
    expect(guarded).not.toContain("Experiments directory");

    const yolo = await buildAntigravitySystemPromptAppend({
      ...base,
      collaborationMode: "yolo",
      governanceMode: "native",
    });
    expect(yolo).toContain("YOLO policy: tools run without prompts");
  });

  it("Intent 模式渲染独立实验目录路径与越界确认规则", async () => {
    const experimentsDirectory = "/data/.zcode/experiments/project-0123456789ab";
    const text = await buildAntigravitySystemPromptAppend({
      ...base,
      collaborationMode: "build",
      governanceMode: "intent",
      experimentsDirectory,
    });
    expect(text).toContain("Governance mode: intent");
    expect(text).toContain(`Experiments directory: ${experimentsDirectory}`);
    expect(text).toContain("## Permission rules (Intent mode)");
    expect(text).toContain(
      `Writes, edits, and deletes inside the experiments directory (${experimentsDirectory}) need no approval.`,
    );
    expect(text).toContain("Do not modify project files directly");
    expect(text).toContain("asks for permission with three choices");
    expect(text).toContain("read_file, list_dir, find_by_name, grep_search");
    expect(text).toContain("toolSummary in the user's conversation language");
    expect(text).toContain(
      "Dangerous commands require a single confirmation only under the Guarded",
    );
    expect(text).not.toContain("intent grant");
  });

  it("session/resume 复用持久化 append 文本，不重复拼接", async () => {
    const request = {
      mode: "build",
      governanceMode: "intent",
      experimentsDirectory: "/data/.zcode/experiments/project-0123456789ab",
      selection: { providerId: "p", modelId: "m" },
      sessionId: "sess_1",
      workingDirectory: base.workingDirectory,
      workspaceRoot: base.workspaceRoot,
    } as never;
    const initialize = {
      capabilities: {},
      raw: { agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } },
    } as never;
    const stored = "STORED_APPEND_ONCE";
    const params = await buildAntigravitySessionParams({
      hookMcpServers: [],
      initialize,
      options: {},
      platform: "linux",
      request,
      systemPromptAppendOverride: stored,
    });
    const meta = (params as Record<string, any>)._meta ?? {};
    const antigravity = meta.antigravity ?? {};
    const systemPrompt = antigravity.systemPrompt ?? {};
    expect(systemPrompt.append).toBe(stored);
  });
});
