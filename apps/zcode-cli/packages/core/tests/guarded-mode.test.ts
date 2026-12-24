import { describe, expect, it } from "vitest";
import {
  CronAutomationSchema,
  inheritPermissionMode,
  restrictPermissionMode,
  type CollaborationMode,
} from "@zcode/contracts";
import { PermissionService } from "../src/permission/service.js";
import { bashToolEntry } from "../src/tool/handlers/bash.js";

describe("Guarded is an opt-in mode, not a global gate", () => {
  it("Intent mode asks once for the per-turn command run before guarded dangerous-command policy applies", () => {
    const service = new PermissionService();
    const context = {
      toolName: "Bash",
      input: { command: "rm -rf build" },
      mode: "guarded" as const,
      riskLevel: "high" as const,
    };
    const capability = {
      ...bashToolEntry.metadata,
      userApprovalRule: "safety.bash.remove-critical-path",
    };
    // Intent 首次非只读命令：弹本地化「允许本轮运行命令」，携带危险风险提示，只确认一次。
    expect(
      service.checkPermission(
        { ...context, mode: "build", planEnabled: true },
        capability,
      ),
    ).toMatchObject({
      decision: "ask",
      approvalMode: "user-once",
      ruleId: "mode.intent.commandRun",
      reasonCode: "intentCommandRun",
      intentCommandRun: { dangerous: true, executionMode: "build" },
    });
    // Native Guarded：危险命令单次确认，不提供始终允许。
    expect(service.checkPermission({ ...context, planEnabled: false }, capability)).toMatchObject({
      decision: "ask",
      approvalMode: "user-once",
      ruleId: "safety.bash.remove-critical-path",
      reasonCode: "dangerousCommand",
    });
  });
  it("guarded retains workflow alwaysAsk and ordinary session grants", () => {
    const service = new PermissionService();
    const context = {
      toolName: "CreateWorkflow",
      input: {},
      mode: "guarded" as const,
      riskLevel: "high" as const,
    };
    const capability = { alwaysAsk: true };
    expect(service.checkPermission(context, capability).decision).toBe("ask");
    service.grantSessionPermission([
      { type: "addRules", behavior: "allow", rules: [{ toolName: "CreateWorkflow" }] },
    ]);
    expect(service.checkPermission(context, capability).decision).toBe("allow");
  });
  it("automation records preserve explicit guarded/yolo and do not migrate absence", () => {
    const record = {
      automationId: "guarded-fixture",
      title: "fixture",
      cronExpr: "0 * * * *",
      prompt: "fixture",
      enabled: true,
      lifecycleStatus: "active",
      runCount: 0,
      recurring: true,
    };
    for (const mode of ["guarded", "yolo", undefined]) {
      const parsed = CronAutomationSchema.parse({ ...record, ...(mode ? { mode } : {}) });
      expect(parsed.mode).toBe(mode);
    }
  });
  it.each(["guarded", "yolo", "build", "edit", "plan", "auto"] as CollaborationMode[])(
    "user-configured child permission mode is not clamped by the parent global policy (%s)",
    (parent) => {
      for (const child of [
        "yolo",
        "build",
        "edit",
        "plan",
        "auto",
        "guarded",
      ] as CollaborationMode[]) {
        expect(inheritPermissionMode(parent, child)).toBe(child);
      }
    },
  );
  // 插件 profile 的 permissionMode 只能收紧：从严到宽 plan、build、edit、guarded、yolo；
  // auto 未实现，任一方是 auto 时都继承父会话模式。
  it.each([
    ["build", "yolo", "build"],
    ["build", "guarded", "build"],
    ["build", "edit", "build"],
    ["build", "build", "build"],
    ["build", "plan", "plan"],
    ["build", "auto", "build"],
    ["plan", "edit", "plan"],
    ["plan", "yolo", "plan"],
    ["edit", "yolo", "edit"],
    ["edit", "build", "build"],
    ["edit", "plan", "plan"],
    ["guarded", "yolo", "guarded"],
    ["guarded", "edit", "edit"],
    ["yolo", "yolo", "yolo"],
    ["yolo", "guarded", "guarded"],
    ["yolo", "plan", "plan"],
    ["yolo", "auto", "yolo"],
    ["auto", "plan", "auto"],
    ["auto", "yolo", "auto"],
  ] as Array<[CollaborationMode, CollaborationMode, CollaborationMode]>)(
    "restricting parent %s with child %s yields %s",
    (parent, child, expected) => {
      expect(restrictPermissionMode(parent, child)).toBe(expected);
    },
  );
  it("requires once approval for dangerous commands only in Guarded and preserves the YOLO baseline", () => {
    const service = new PermissionService();
    for (const command of ["rm -rf build", "echo hello", "bash -c 'rm -rf build'"]) {
      const input = { command };
      const capability = bashToolEntry.resolvePermissionCapability?.(input, {
        mode: "guarded",
        bashShellSelection: {
          dialect: "posix",
          source: "auto-detected",
          display: { name: "bash" },
        },
      });
      const dangerous = command === "rm -rf build";
      const guarded = service.checkPermission(
        { toolName: "Bash", input, mode: "guarded", riskLevel: "high" },
        { ...bashToolEntry.metadata, ...capability },
      );
      expect(guarded.decision).toBe(dangerous ? "ask" : "allow");
      expect(guarded.approvalMode).toBe(dangerous ? "user-once" : undefined);
      // YOLO 不再强弹危险命令单次确认，直接按执行策略放行。
      const yolo = service.checkPermission(
        { toolName: "Bash", input, mode: "yolo", riskLevel: "high" },
        { ...bashToolEntry.metadata, ...capability },
      );
      expect(yolo.decision).toBe("allow");
      expect(yolo.approvalMode).toBeUndefined();
    }
  });

  // 2026-09-17 review：selection 缺失是基础设施状态，不能让 guarded 静默退回 YOLO。
  it("matches with POSIX grammar when the session shell selection is not yet available", () => {
    const input = { command: "rm -rf build" };
    const capability = bashToolEntry.resolvePermissionCapability?.(input, {
      mode: "guarded",
    });
    expect(capability).toMatchObject({
      userApprovalRule: "safety.bash.remove-critical-path",
    });
    const legacy = bashToolEntry.resolvePermissionCapability?.(input, {
      mode: "guarded",
      bashShellSelection: {
        dialect: "legacy-shell",
        source: "legacy-fallback",
        display: { name: "system shell" },
      },
    });
    expect(legacy).toBeUndefined();
  });
});
