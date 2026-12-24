import { describe, expect, it, vi } from "vitest";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import { createRuntimeSessionModePort } from "../src/runtime/session-mode-port.js";
import { PermissionService } from "../src/permission/service.js";

describe("Intent 独立入口治理模式", () => {
  it("持久化失败时不退出 Intent，也不发布成功事件", async () => {
    const fixture = {
      sessionId: "session",
      config: { mode: "yolo", planEnabled: true, governanceMode: "intent" },
      sessionPersisted: true,
      sessionStore: { saveSessionEntry: vi.fn().mockRejectedValue(new Error("disk full")) },
      rootTraceContext: {},
      appendEvent: vi.fn(),
    };
    const port = createRuntimeSessionModePort(fixture as unknown as AgentRuntimeInternal);
    // exitPlanMode 在 Intent 模式下是幂等兼容转换：不写状态、不发事件。
    await expect(port.exitPlanMode({ toolCallId: "exit" as never })).resolves.toMatchObject({
      mode: "yolo",
      planEnabled: true,
    });
    expect(fixture.sessionStore.saveSessionEntry).not.toHaveBeenCalled();
    expect(fixture.appendEvent).not.toHaveBeenCalled();
  });

  it("工具进入（已退役）不改状态；显式切回 Native 才保存状态并发布事件", async () => {
    const fixture = {
      sessionId: "session",
      config: { mode: "yolo", planEnabled: false, governanceMode: "native" },
      sessionPersisted: true,
      sessionStore: { saveSessionEntry: vi.fn().mockResolvedValue(undefined) },
      rootTraceContext: {},
      createEvent: vi.fn((_type, payload) => ({ payload })),
      appendEvent: vi.fn().mockResolvedValue(undefined),
    };
    const port = createRuntimeSessionModePort(fixture as unknown as AgentRuntimeInternal);
    await port.enterPlanMode({ toolCallId: "enter" as never });
    expect(fixture.config).toMatchObject({
      mode: "yolo",
      planEnabled: false,
      governanceMode: "native",
    });
    await port.exitPlanMode({ toolCallId: "exit" as never });
    expect(fixture.config).toMatchObject({
      mode: "yolo",
      planEnabled: false,
      governanceMode: "native",
    });
  });

  it("yolo 不能绕过 Intent 写入限制，ExitPlanMode 非阻塞展示可直接放行", () => {
    const service = new PermissionService();
    const context = {
      toolName: "Write",
      input: { content: "x", file_path: "/workspace/src/a.ts" },
      riskLevel: "low" as const,
      mode: "yolo" as const,
      governanceMode: "intent" as const,
      workingDirectory: "/workspace",
      workspaceRoot: "/workspace",
    };
    expect(service.checkPermission(context, { readOnly: false })).toMatchObject({
      decision: "deny",
      ruleId: "mode.intent.directProjectMutationDenied",
    });
    const exitPresentationCapability = {
      allowedInPlanMode: true,
      destructive: false,
      disallowedToolsAlwaysApply: true,
      needsApproval: false,
      permission: {
        needsApproval: false,
        sideEffectScope: "session" as const,
        riskLevel: "low" as const,
      },
      readOnly: false,
      requiresUserInteraction: false,
      riskLevel: "low" as const,
      sideEffectScope: "session" as const,
    };
    expect(
      service.checkPermission(
        { ...context, input: { plan: "Present the plan." }, toolName: "ExitPlanMode" },
        exitPresentationCapability,
      ).decision,
    ).toBe("allow");
    expect(
      service.checkPermission({ ...context, governanceMode: "native" }, { readOnly: false })
        .decision,
    ).toBe("allow");
  });
});
