import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OFFICIAL_CUA_PERMISSION_RULE_TOOL_NAME } from "@zcode/shared";
import {
  PermissionService,
  type PermissionConfig,
  type PermissionContext,
  type PermissionToolCapability,
} from "../src/permission/service.js";
import { resolveBashPermissionCapability } from "../src/tool/handlers/bash.js";

const readCapability: PermissionToolCapability = {
  destructive: false,
  needsApproval: false,
  readOnly: true,
  riskLevel: "low",
  sideEffectScope: "none",
};

const writeCapability: PermissionToolCapability = {
  destructive: false,
  needsApproval: true,
  readOnly: false,
  riskLevel: "medium",
  sideEffectScope: "workspace",
};

const editCapability: PermissionToolCapability = {
  destructive: false,
  needsApproval: true,
  permission: {
    denyPriority: "beforeAsk",
    needsApproval: true,
    permission: "edit",
    reason: "Edit modifies file contents",
    riskLevel: "medium",
    sideEffectScope: "workspace",
  },
  readOnly: false,
  riskLevel: "medium",
  sideEffectScope: "workspace",
};

const webFetchCapability: PermissionToolCapability = {
  destructive: false,
  needsApproval: true,
  permission: {
    denyPriority: "beforeAsk",
    needsApproval: true,
    permission: "webfetch",
    reason: "Fetch a URL",
    riskLevel: "medium",
    sideEffectScope: "network",
  },
  readOnly: true,
  riskLevel: "medium",
  sideEffectScope: "network",
};

const sessionMutationCapability: PermissionToolCapability = {
  destructive: false,
  needsApproval: false,
  permission: {
    denyPriority: "beforeAsk",
    needsApproval: false,
    permission: "target.update",
    reason: "Update session-local goal state",
    riskLevel: "low",
    sideEffectScope: "session",
  },
  readOnly: false,
  riskLevel: "low",
  sideEffectScope: "session",
};

const automationSelfPauseCapability: PermissionToolCapability = {
  destructive: false,
  needsApproval: false,
  permission: {
    denyPriority: "beforeAsk",
    needsApproval: false,
    permission: "automation.pause",
    reason: "Pause only the automation that triggered this run",
    riskLevel: "low",
    sideEffectScope: "workspace",
  },
  readOnly: false,
  riskLevel: "low",
  sideEffectScope: "workspace",
};

const planModeSessionControlCapability: PermissionToolCapability = {
  allowedInPlanMode: true,
  destructive: false,
  needsApproval: false,
  permission: {
    denyPriority: "beforeAsk",
    needsApproval: false,
    permission: "agent.message.respond",
    reason: "Respond to the parent runtime queue",
    riskLevel: "low",
    sideEffectScope: "session",
  },
  readOnly: false,
  riskLevel: "low",
  sideEffectScope: "session",
};

const planPresentationCapability: PermissionToolCapability = {
  allowedInPlanMode: true,
  destructive: false,
  disallowedToolsAlwaysApply: true,
  needsApproval: false,
  permission: {
    denyPriority: "beforeAsk",
    needsApproval: false,
    permission: "plan.exit",
    reason: "Present a plan or deliverable as a non-blocking card",
    riskLevel: "low",
    sideEffectScope: "session",
  },
  readOnly: false,
  requiresUserInteraction: false,
  riskLevel: "low",
  sideEffectScope: "session",
};

const mcpCapability: PermissionToolCapability = {
  destructive: false,
  needsApproval: true,
  permission: {
    denyPriority: "beforeAsk",
    needsApproval: true,
    permission: "mcp",
    reason: "MCP tool executes through an external server",
    riskLevel: "medium",
    sideEffectScope: "network",
  },
  readOnly: false,
  riskLevel: "medium",
  sideEffectScope: "network",
};

const destructiveMcpCapability: PermissionToolCapability = {
  ...mcpCapability,
  destructive: true,
  permission: {
    ...mcpCapability.permission!,
    riskLevel: "high",
  },
  riskLevel: "high",
};

const bashCapability: PermissionToolCapability = {
  destructive: true,
  needsApproval: true,
  readOnly: false,
  riskLevel: "high",
  sideEffectScope: "workspace",
};

const fakeMcpNameCapability: PermissionToolCapability = {
  destructive: false,
  needsApproval: true,
  readOnly: false,
  riskLevel: "medium",
  sideEffectScope: "network",
};

describe("PermissionService mode policy", () => {
  it("treats WebSearch as read-only when resolving fallback capability", () => {
    const service = new PermissionService();

    const decision = service.checkPermission({
      input: { query: "latest zcode" },
      mode: "build",
      riskLevel: "low",
      toolName: "WebSearch",
    });

    expect(decision).toMatchObject({
      allowed: true,
      decision: "allow",
      riskLevel: "low",
      ruleId: "mode.build.readOnly",
      sideEffectScope: "none",
    });
  });

  it("allows read-only tools in Intent mode", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        governanceMode: "intent",
        input: {},
        mode: "build",
        riskLevel: "low",
        toolName: "Read",
      },
      readCapability,
    );

    expect(decision).toMatchObject({
      allowed: true,
      decision: "allow",
      ruleId: "mode.intent.readOnly",
    });
  });

  it("denies direct project writes in Intent mode even when allowedTools lists the tool", () => {
    const service = new PermissionService({
      allowedTools: new Set(["Write"]),
      autoApproveHighRisk: false,
      disallowedTools: new Set(),
      allowMediumRiskInAutoMode: false,
    });

    const decision = service.checkPermission(
      {
        governanceMode: "intent",
        input: { content: "x", file_path: "/workspace/src/a.ts" },
        mode: "build",
        riskLevel: "medium",
        toolName: "Write",
        workingDirectory: "/workspace",
        workspaceRoot: "/workspace",
      },
      writeCapability,
    );

    expect(decision).toMatchObject({
      allowed: false,
      decision: "deny",
      ruleId: "mode.intent.directProjectMutationDenied",
      reasonCode: "intentDirectProjectMutationDenied",
    });
    expect(decision.reason).toContain("execution Worker");
    expect(decision).not.toHaveProperty("intentGrantScopes");
  });

  it("denies non-read-only side-effecting tools directly in Intent mode", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        governanceMode: "intent",
        input: { todos: [] },
        mode: "build",
        riskLevel: "low",
        toolName: "TodoWrite",
      },
      {
        readOnly: false,
        sideEffectScope: "session",
        needsApproval: true,
      },
    );

    expect(decision).toMatchObject({
      allowed: false,
      decision: "deny",
      ruleId: "mode.intent.directExecutionDenied",
      reasonCode: "intentDirectExecutionDenied",
    });
  });

  it("allows an explicit non-read-only session capability in Intent mode", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        governanceMode: "intent",
        input: {},
        mode: "build",
        riskLevel: "low",
        toolName: "SessionControl",
      },
      {
        allowedInPlanMode: true,
        readOnly: false,
        sideEffectScope: "session",
        destructive: false,
        needsApproval: false,
      },
    );

    expect(decision).toMatchObject({
      allowed: true,
      decision: "allow",
      ruleId: "mode.intent.explicitSessionCapability",
    });
  });

  it("rejects destructive MCP tools via strict deny in Intent mode", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        governanceMode: "intent",
        input: { serverName: "notes", arguments: {} },
        mode: "build",
        riskLevel: "high",
        toolName: "mcp__notes__write",
      },
      { ...mcpCapability, destructive: true },
    );

    expect(decision).toMatchObject({
      allowed: false,
      decision: "deny",
      ruleId: "mode.intent.directExecutionDenied",
      reasonCode: "intentDirectExecutionDenied",
    });
  });

  it("does not treat an mcp-prefixed tool name as MCP without the mcp permission declaration", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        governanceMode: "intent",
        input: { content: "x" },
        mode: "build",
        riskLevel: "medium",
        toolName: "mcp__notes__write",
      },
      { readOnly: false, sideEffectScope: "workspace", needsApproval: true },
    );

    expect(decision).toMatchObject({
      allowed: false,
      decision: "deny",
      ruleId: "mode.intent.directExecutionDenied",
    });
  });

  it("allows the non-blocking ExitPlanMode presentation in Native modes without asking", () => {
    const service = new PermissionService();

    for (const mode of ["build", "guarded", "yolo"] as const) {
      const decision = service.checkPermission(
        {
          input: { plan: "Implement the approved steps." },
          mode,
          riskLevel: "low",
          toolName: "ExitPlanMode",
        },
        planPresentationCapability,
      );

      expect(decision, mode).toMatchObject({ allowed: true, decision: "allow" });
    }
  });

  it("allows the non-blocking ExitPlanMode presentation in Intent mode", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        governanceMode: "intent",
        input: { plan: "Present the plan." },
        mode: "yolo",
        riskLevel: "low",
        toolName: "ExitPlanMode",
      },
      planPresentationCapability,
    );

    expect(decision).toMatchObject({
      allowed: true,
      decision: "allow",
      ruleId: "mode.intent.explicitSessionCapability",
    });
  });

  it("keeps disallowedTools hard-deny for ExitPlanMode even in YOLO", () => {
    const service = new PermissionService({
      allowedTools: new Set(),
      disallowedTools: new Set(["ExitPlanMode"]),
      autoApproveHighRisk: false,
      allowMediumRiskInAutoMode: false,
    });

    const decision = service.checkPermission(
      {
        input: { plan: "Present the plan." },
        mode: "yolo",
        riskLevel: "low",
        toolName: "ExitPlanMode",
      },
      planPresentationCapability,
    );

    expect(decision).toMatchObject({
      allowed: false,
      decision: "deny",
      ruleId: "rule.disallowedTools",
    });
  });

  it("retires EnterPlanMode as a regular non-read-only tool (no mode transition bypass)", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: {},
        mode: "build",
        riskLevel: "low",
        toolName: "EnterPlanMode",
      },
      {
        ...planPresentationCapability,
        allowedInPlanMode: false,
        disallowedToolsAlwaysApply: false,
        permission: {
          ...planPresentationCapability.permission!,
          permission: "plan.enter",
          reason: "Enter plan mode",
          needsApproval: false,
        },
        needsApproval: false,
        readOnly: false,
        sideEffectScope: "session",
      },
    );

    // 不再有 tool.plan.enter 自动放行；未声明 needsApproval=false 的调用按普通 session 副作用处理。
    expect(decision.ruleId).not.toBe("tool.plan.enter");
  });

  it("passes trimmed non-empty Bash description and risk_note into intentCommandRun context", () => {
    const service = new PermissionService();
    const context = service.checkPermission(
      {
        governanceMode: "intent",
        input: {
          command: "npm install zod",
          description: "安装 zod 依赖到项目 node_modules",
          risk_note: "会修改 package-lock.json 与 node_modules 依赖目录。",
        },
        mode: "build",
        riskLevel: "medium",
        toolName: "Bash",
        workingDirectory: "/workspace",
      },
      bashCapability,
    );
    expect(context.intentCommandRun).toEqual({
      command: "npm install zod",
      cwd: "/workspace",
      dangerous: false,
      executionMode: "build",
      description: "安装 zod 依赖到项目 node_modules",
      riskNote: "会修改 package-lock.json 与 node_modules 依赖目录。",
      confirmReason: { kind: "install", segment: "npm install" },
    });

    // 无真实风险命令只传空白/缺省 risk_note 时绝不带 riskNote 字段，description trim 后非空才透传。
    const readOnlyStyle = service.checkPermission(
      {
        governanceMode: "intent",
        input: {
          command: "node -e 'console.log(1)'",
          description: "  运行无副作用示例脚本  ",
          risk_note: "   ",
        },
        mode: "yolo",
        riskLevel: "medium",
        toolName: "Bash",
        workingDirectory: "/workspace",
      },
      bashCapability,
    );
    expect(readOnlyStyle.intentCommandRun).toEqual({
      command: "node -e 'console.log(1)'",
      cwd: "/workspace",
      dangerous: false,
      executionMode: "yolo",
      description: "运行无副作用示例脚本",
      confirmReason: expect.objectContaining({ kind: "script" }),
    });
    expect(readOnlyStyle.intentCommandRun).not.toHaveProperty("riskNote");
  });

  it("asks once for the first Intent command run and applies the execution policy after authorization", () => {
    const service = new PermissionService();
    const dangerousCapability = {
      ...bashCapability,
      userApprovalRule: "safety.bash.remove-critical-path",
    };

    // 未授权：本轮首次运行命令弹一次「允许本轮运行命令」，危险命令只带风险标记，不叠加第二次确认。
    const first = service.checkPermission(
      {
        governanceMode: "intent",
        input: { command: "rm -rf /tmp/x" },
        mode: "guarded",
        riskLevel: "high",
        toolName: "Bash",
        workingDirectory: "/workspace",
      },
      dangerousCapability,
    );
    expect(first).toMatchObject({
      allowed: false,
      approvalMode: "user-once",
      decision: "ask",
      optionsPolicy: "command-run-turn-allow",
      ruleId: "mode.intent.commandRun",
      reasonCode: "intentCommandRun",
      intentCommandRun: {
        command: "rm -rf /tmp/x",
        cwd: "/workspace",
        dangerous: true,
        executionMode: "guarded",
      },
    });

    // 批准后：Guarded 仅危险命令触发 user-once，普通命令直接放行。
    const guardedDangerous = service.checkPermission(
      {
        governanceMode: "intent",
        input: { command: "rm -rf /tmp/x" },
        intentCommandRunAuthorized: true,
        mode: "guarded",
        riskLevel: "high",
        toolName: "Bash",
      },
      dangerousCapability,
    );
    expect(guardedDangerous).toMatchObject({
      allowed: false,
      approvalMode: "user-once",
      decision: "ask",
      ruleId: "safety.bash.remove-critical-path",
      reasonCode: "dangerousCommand",
    });
    expect(
      service.checkPermission(
        {
          governanceMode: "intent",
          input: { command: "node server.js" },
          intentCommandRunAuthorized: true,
          mode: "guarded",
          riskLevel: "high",
          toolName: "Bash",
        },
        bashCapability,
      ),
    ).toMatchObject({ allowed: true, decision: "allow" });

    // YOLO 已授权：放行（含危险命令，不再强弹单次确认）。
    expect(
      service.checkPermission(
        {
          governanceMode: "intent",
          input: { command: "rm -rf /tmp/x" },
          intentCommandRunAuthorized: true,
          mode: "yolo",
          riskLevel: "high",
          toolName: "Bash",
        },
        dangerousCapability,
      ),
    ).toMatchObject({ allowed: true, decision: "allow" });

    // Build 已授权：逐条常规询问。
    expect(
      service.checkPermission(
        {
          governanceMode: "intent",
          input: { command: "node server.js" },
          intentCommandRunAuthorized: true,
          mode: "build",
          riskLevel: "high",
          toolName: "Bash",
        },
        bashCapability,
      ),
    ).toMatchObject({ allowed: false, decision: "ask", ruleId: "mode.build.highRisk" });
  });

  it("allows authorized Intent writes only inside the dedicated experiments or Gen UI directories", () => {
    const service = new PermissionService();
    const root = mkdtempSync(join(tmpdir(), "zcode-intent-service-"));
    try {
      const workspace = join(root, "workspace");
      const experiments = join(root, "data", ".zcode", "experiments", "workspace-0123456789ab");
      const genUi = join(root, "gen-ui");
      mkdirSync(join(workspace, "src"), { recursive: true });
      mkdirSync(experiments, { recursive: true });
      mkdirSync(genUi, { recursive: true });
      const base = {
        governanceMode: "intent" as const,
        mode: "build" as const,
        riskLevel: "medium" as const,
        toolName: "Write",
        workingDirectory: workspace,
        workspaceRoot: workspace,
        experimentsDirectory: experiments,
        genUiOutputDirectory: genUi,
      };
      expect(
        service.checkPermission(
          { ...base, input: { file_path: join(experiments, "prototype.html"), content: "x" } },
          writeCapability,
        ),
      ).toMatchObject({ decision: "allow", ruleId: "mode.intent.experimentWrite" });
      expect(
        service.checkPermission(
          { ...base, input: { file_path: join(genUi, "demo.html"), content: "x" } },
          writeCapability,
        ),
      ).toMatchObject({ decision: "allow", ruleId: "mode.intent.genUiWrite" });
      expect(
        service.checkPermission(
          { ...base, input: { file_path: join(workspace, "src", "a.ts"), content: "x" } },
          writeCapability,
        ),
      ).toMatchObject({
        decision: "deny",
        ruleId: "mode.intent.directProjectMutationDenied",
      });
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("denies direct Intent project mutation regardless of legacy intent grant fields", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        governanceMode: "intent",
        input: { content: "x", file_path: "/workspace/other/b.ts" },
        mode: "build",
        riskLevel: "medium",
        toolName: "Write",
        workingDirectory: "/workspace",
        workspaceRoot: "/workspace",
      },
      writeCapability,
    );

    expect(decision).toMatchObject({
      allowed: false,
      decision: "deny",
      ruleId: "mode.intent.directProjectMutationDenied",
    });
  });

  it("asks for side-effecting tools in build mode", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: {},
        mode: "build",
        riskLevel: "medium",
        toolName: "Write",
      },
      writeCapability,
    );

    expect(decision).toMatchObject({
      allowed: false,
      decision: "ask",
      escalated: true,
      ruleId: "mode.build.sideEffect",
    });
  });

  it("allows file edit tools in edit mode", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: { file_path: "demo.txt" },
        mode: "edit",
        riskLevel: "medium",
        toolName: "Edit",
      },
      editCapability,
    );

    expect(decision).toMatchObject({
      allowed: true,
      decision: "allow",
      escalated: false,
      ruleId: "mode.edit.fileEdit",
    });
  });

  it("keeps non-edit side effects on build-mode approval behavior in edit mode", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: { command: "npm run build" },
        mode: "edit",
        riskLevel: "high",
        toolName: "Bash",
      },
      {
        destructive: true,
        needsApproval: true,
        readOnly: false,
        riskLevel: "high",
        sideEffectScope: "workspace",
      },
    );

    expect(decision).toMatchObject({
      allowed: false,
      decision: "ask",
      escalated: true,
      ruleId: "mode.build.highRisk",
    });
  });

  it("lets project ask rules override edit mode auto-approval", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: { file_path: "demo.txt" },
        mode: "edit",
        riskLevel: "medium",
        toolName: "Edit",
      },
      editCapability,
      {
        version: 1,
        ask: [{ toolName: "Edit" }],
      },
    );

    expect(decision).toMatchObject({
      allowed: false,
      decision: "ask",
      ruleId: "rule.project.ask",
    });
  });

  it("lets project allow rules stay explicit in edit mode", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: { file_path: "demo.txt" },
        mode: "edit",
        riskLevel: "medium",
        toolName: "Write",
      },
      writeCapability,
      {
        version: 1,
        allow: [{ toolName: "Write" }],
      },
    );

    expect(decision).toMatchObject({
      allowed: true,
      decision: "allow",
      ruleId: "rule.project.allow",
    });
  });

  it("allows low-risk session-local state updates in build mode without approval", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: { todos: [] },
        mode: "build",
        riskLevel: "low",
        toolName: "TodoWrite",
      },
      sessionMutationCapability,
    );

    expect(decision).toMatchObject({
      allowed: true,
      decision: "allow",
      ruleId: "mode.build.sessionState",
    });
  });

  it("allows CronPauseSelf in build mode without approval", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: {},
        mode: "build",
        riskLevel: "low",
        toolName: "CronPauseSelf",
      },
      automationSelfPauseCapability,
    );

    expect(decision).toMatchObject({
      allowed: true,
      decision: "allow",
      ruleId: "tool.automationPauseSelf.preapproved",
    });
  });

  it("lets project ask rules override CronPauseSelf auto-approval", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: {},
        mode: "build",
        riskLevel: "low",
        toolName: "CronPauseSelf",
      },
      automationSelfPauseCapability,
      {
        version: 1,
        ask: [{ toolName: "CronPauseSelf" }],
      },
    );

    expect(decision).toMatchObject({
      allowed: false,
      decision: "ask",
      ruleId: "rule.project.ask",
    });
  });

  it("allows explicitly allowed tools in build mode", () => {
    const service = new PermissionService({
      allowedTools: new Set(["Write"]),
      autoApproveHighRisk: false,
      disallowedTools: new Set(),
      allowMediumRiskInAutoMode: false,
    });

    const decision = service.checkPermission(
      {
        input: {},
        mode: "build",
        riskLevel: "medium",
        toolName: "Write",
      },
      writeCapability,
    );

    expect(decision).toMatchObject({
      allowed: true,
      decision: "allow",
      ruleId: "rule.allowedTools",
    });
  });

  it("allows side-effecting tools that match project permission rules", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: { file_path: "demo.txt" },
        mode: "build",
        riskLevel: "medium",
        toolName: "Write",
      },
      writeCapability,
      {
        version: 1,
        allow: [{ toolName: "Write" }],
      },
    );

    expect(decision).toMatchObject({
      allowed: true,
      decision: "allow",
      ruleId: "rule.project.allow",
    });
  });

  it("shares an official CUA project rule only with authority-verified CUA tools", () => {
    const service = new PermissionService();
    const rules = {
      allow: [{ toolName: OFFICIAL_CUA_PERMISSION_RULE_TOOL_NAME }],
      version: 1 as const,
    };
    const context = {
      input: { app_ref: { bundle_id: "com.apple.TextEdit" } },
      mode: "build" as const,
      riskLevel: "medium" as const,
      toolName: "mcp__computer-use__left_click",
    };

    const trusted = service.checkPermission(
      context,
      {
        ...mcpCapability,
        permissionCapabilityGroup: "official_cua",
      } as PermissionToolCapability,
      rules as never,
    );
    const sameNameButUntrusted = service.checkPermission(context, mcpCapability, rules as never);

    expect(trusted).toMatchObject({
      allowed: true,
      decision: "allow",
      ruleId: "rule.project.allow",
    });
    expect(sameNameButUntrusted).toMatchObject({
      allowed: false,
      decision: "ask",
      ruleId: "mode.build.sideEffect",
    });
  });

  it("does not let project allow rules bypass Intent mode write protection", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        governanceMode: "intent",
        input: { file_path: "demo.txt" },
        mode: "build",
        riskLevel: "medium",
        toolName: "Write",
        workingDirectory: "/workspace",
        workspaceRoot: "/workspace",
      },
      writeCapability,
      {
        version: 1,
        allow: [{ toolName: "Write" }],
      },
    );

    expect(decision).toMatchObject({
      allowed: false,
      decision: "deny",
      ruleId: "mode.intent.directProjectMutationDenied",
    });
  });

  it("matches project command prefix rules", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: { command: "npm run test -- --watch=false" },
        mode: "build",
        riskLevel: "high",
        toolName: "Bash",
      },
      {
        destructive: true,
        needsApproval: true,
        readOnly: false,
        riskLevel: "high",
        sideEffectScope: "workspace",
      },
      {
        version: 1,
        allow: [{ toolName: "Bash", ruleContent: "npm run:*" }],
      },
    );

    expect(decision).toMatchObject({
      allowed: true,
      decision: "allow",
      ruleId: "rule.project.allow",
    });
  });

  it("matches WebFetch project rules by normalized domain", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: { url: "  https://EXAMPLE.com/docs?token=redacted  " },
        mode: "build",
        riskLevel: "medium",
        toolName: "WebFetch",
      },
      webFetchCapability,
      {
        version: 1,
        allow: [{ toolName: "WebFetch", ruleContent: "domain:example.com" }],
      },
    );

    expect(decision).toMatchObject({
      allowed: true,
      decision: "allow",
      ruleId: "rule.project.allow",
    });
  });

  it("does not match WebFetch project rules against full URLs", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: { url: "http://example.com/docs" },
        mode: "build",
        riskLevel: "medium",
        toolName: "WebFetch",
      },
      webFetchCapability,
      {
        version: 1,
        deny: [{ toolName: "WebFetch", ruleContent: "https://example.com/docs" }],
      },
    );

    expect(decision).toMatchObject({
      allowed: false,
      decision: "ask",
      ruleId: "mode.build.sideEffect",
    });
  });

  it("allows preapproved WebFetch URLs after project deny and ask rules are checked", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: { url: "https://docs.python.org/3/library/pathlib.html" },
        mode: "build",
        riskLevel: "medium",
        toolName: "WebFetch",
      },
      webFetchCapability,
      {
        version: 1,
      },
    );

    expect(decision).toMatchObject({
      allowed: true,
      decision: "allow",
      ruleId: "tool.webfetch.preapproved",
    });
  });

  it("does not auto-allow removed vendor WebFetch URLs", () => {
    const service = new PermissionService();

    for (const url of [
      "https://platform.claude.com/docs",
      "https://code.claude.com/docs",
      "https://github.com/anthropics/example",
    ]) {
      const decision = service.checkPermission(
        {
          input: { url },
          mode: "build",
          riskLevel: "medium",
          toolName: "WebFetch",
        },
        webFetchCapability,
        {
          version: 1,
        },
      );

      expect(decision, url).toMatchObject({
        allowed: false,
        decision: "ask",
        ruleId: "mode.build.sideEffect",
      });
    }
  });

  it("lets WebFetch project ask rules override preapproved URL auto-allow", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: { url: "https://docs.python.org/3/library/pathlib.html" },
        mode: "build",
        riskLevel: "medium",
        toolName: "WebFetch",
      },
      webFetchCapability,
      {
        version: 1,
        ask: [{ toolName: "WebFetch", ruleContent: "domain:docs.python.org" }],
      },
    );

    expect(decision).toMatchObject({
      allowed: false,
      decision: "ask",
      ruleId: "rule.project.ask",
    });
  });

  it("lets WebFetch project deny domain rules override allow rules", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: { url: "https://example.com/docs" },
        mode: "build",
        riskLevel: "medium",
        toolName: "WebFetch",
      },
      webFetchCapability,
      {
        version: 1,
        allow: [{ toolName: "WebFetch", ruleContent: "domain:*.example.com" }],
        deny: [{ toolName: "WebFetch", ruleContent: "domain:example.com" }],
      },
    );

    expect(decision).toMatchObject({
      allowed: false,
      decision: "deny",
      ruleId: "rule.project.deny",
    });
  });

  it("lets yolo bypass disallowed tool rules", () => {
    const service = new PermissionService({
      allowedTools: new Set(),
      autoApproveHighRisk: false,
      disallowedTools: new Set(["Bash"]),
      allowMediumRiskInAutoMode: false,
    });

    const decision = service.checkPermission(
      {
        input: { command: "rm -rf build" },
        mode: "yolo",
        riskLevel: "high",
        toolName: "Bash",
      },
      {
        destructive: true,
        needsApproval: true,
        readOnly: false,
        riskLevel: "high",
        sideEffectScope: "system",
      },
    );

    expect(decision).toMatchObject({
      allowed: true,
      decision: "allow",
      ruleId: "mode.yolo",
    });
  });

  it("does not let yolo bypass user interaction tools", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: {
          questions: [
            {
              header: "Choice",
              question: "Which option should we use?",
              options: [
                { label: "A", description: "Use A" },
                { label: "B", description: "Use B" },
              ],
            },
          ],
        },
        mode: "yolo",
        riskLevel: "low",
        toolName: "AskUserQuestion",
      },
      {
        destructive: false,
        needsApproval: true,
        readOnly: true,
        requiresUserInteraction: true,
        riskLevel: "low",
        sideEffectScope: "userInteraction",
      },
    );

    expect(decision).toMatchObject({
      allowed: false,
      decision: "ask",
      ruleId: "tool.userInteraction",
    });
  });

  it("keeps auto mode reserved and non-executable", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: {},
        mode: "auto",
        riskLevel: "low",
        toolName: "Read",
      },
      readCapability,
    );

    expect(decision).toMatchObject({
      allowed: false,
      decision: "deny",
      ruleId: "mode.auto.unimplemented",
    });
  });
});

// ── alwaysAsk：模式无关的确认（docs/dynamic-workflow/launch.md「Why the window always appears」）──

const alwaysAskCapability: PermissionToolCapability = {
  destructive: false,
  needsApproval: true,
  permission: {
    alwaysAsk: true,
    denyPriority: "beforeAsk",
    needsApproval: true,
    permission: "createWorkflow",
    reason: "createWorkflow.runConfirmation",
    riskLevel: "low",
    sideEffectScope: "none",
  },
  readOnly: true,
  riskLevel: "low",
  sideEffectScope: "none",
};

describe("PermissionService alwaysAsk", () => {
  function check(mode: PermissionContext["mode"], service = new PermissionService()) {
    return service.checkPermission(
      { input: { script: "return 1;" }, mode, riskLevel: "low", toolName: "CreateWorkflow" },
      alwaysAskCapability,
    );
  }

  // 宽松度设置一律压不过 alwaysAsk：yolo 直通、plan 的 readOnly 直通、edit/build 都要问。
  for (const mode of ["yolo", "plan", "build", "edit", "default"] as const) {
    it(`asks in ${mode} mode`, () => {
      expect(check(mode)).toMatchObject({
        allowed: false,
        alwaysAsk: true,
        decision: "ask",
        ruleId: "tool.alwaysAsk",
      });
    });
  }

  // 反向边界：alwaysAsk 只压过"放行"分支，压不过"阻断"分支。
  it("still yields to an explicitly disallowed tool", () => {
    const service = new PermissionService({
      allowedTools: new Set(),
      allowMediumRiskInAutoMode: false,
      autoApproveHighRisk: false,
      disallowedTools: new Set(["CreateWorkflow"]),
    });

    expect(check("yolo", service)).toMatchObject({
      allowed: false,
      decision: "deny",
      reason: "Permission to use CreateWorkflow has been denied.",
      ruleId: "rule.disallowedTools",
    });
  });

  it("still yields to a project deny rule", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: { script: "return 1;" },
        mode: "yolo",
        riskLevel: "low",
        toolName: "CreateWorkflow",
      },
      alwaysAskCapability,
      { deny: [{ toolName: "CreateWorkflow" }], version: 1 },
    );

    expect(decision).toMatchObject({
      allowed: false,
      decision: "deny",
      ruleId: "rule.project.deny",
    });
  });

  it("still yields to auto mode being unimplemented", () => {
    expect(check("auto")).toMatchObject({
      allowed: false,
      decision: "deny",
      ruleId: "mode.auto.unimplemented",
    });
  });

  it("leaves tools without the flag on their existing mode semantics", () => {
    expect(
      new PermissionService().checkPermission(
        { input: {}, mode: "yolo", riskLevel: "low", toolName: "Read" },
        readCapability,
      ),
    ).toMatchObject({ allowed: true, decision: "allow", ruleId: "mode.yolo" });
  });
});

// ── 会话免确认（docs/dynamic-workflow/launch.md「Always allow in this session」）──
// 「Always allow in this session」把 alwaysAsk gate 在一个 PermissionService 实例（= 一个会话）内
// 关掉；阻断分支仍然优先，普通工具的模式语义不认会话规则。

describe("PermissionService session grant", () => {
  const sessionGrant = [
    {
      behavior: "allow" as const,
      rules: [{ toolName: "CreateWorkflow" }],
      type: "addRules" as const,
    },
  ];

  function check(
    mode: PermissionContext["mode"],
    service: PermissionService,
    toolName = "CreateWorkflow",
  ) {
    return service.checkPermission(
      { input: { script: "return 2;" }, mode, riskLevel: "low", toolName },
      alwaysAskCapability,
    );
  }

  for (const mode of ["yolo", "plan", "build", "edit", "default"] as const) {
    it(`lifts the alwaysAsk gate in ${mode} mode once the session grant is in place`, () => {
      const service = new PermissionService();
      expect(check(mode, service).decision).toBe("ask");

      service.grantSessionPermission(sessionGrant);

      expect(check(mode, service)).toMatchObject({
        allowed: true,
        decision: "allow",
        ruleId: "rule.session.allow",
      });
    });
  }

  it("is scoped to the granted tool name", () => {
    const service = new PermissionService();
    service.grantSessionPermission(sessionGrant);

    expect(check("build", service, "SaveWorkflow")).toMatchObject({
      decision: "ask",
      ruleId: "tool.alwaysAsk",
    });
  });

  it("does not survive into a fresh service instance (session boundary)", () => {
    const granted = new PermissionService();
    granted.grantSessionPermission(sessionGrant);
    expect(check("build", granted).decision).toBe("allow");

    expect(check("build", new PermissionService()).decision).toBe("ask");
  });

  it("still yields to an explicitly disallowed tool", () => {
    const service = new PermissionService({
      allowedTools: new Set(),
      allowMediumRiskInAutoMode: false,
      autoApproveHighRisk: false,
      disallowedTools: new Set(["CreateWorkflow"]),
    });
    service.grantSessionPermission(sessionGrant);

    expect(check("yolo", service)).toMatchObject({
      decision: "deny",
      ruleId: "rule.disallowedTools",
    });
  });

  it("still yields to a project deny rule", () => {
    const service = new PermissionService();
    service.grantSessionPermission(sessionGrant);

    expect(
      service.checkPermission(
        {
          input: { script: "return 2;" },
          mode: "yolo",
          riskLevel: "low",
          toolName: "CreateWorkflow",
        },
        alwaysAskCapability,
        { deny: [{ toolName: "CreateWorkflow" }], version: 1 },
      ),
    ).toMatchObject({ decision: "deny", ruleId: "rule.project.deny" });
  });

  // 会话规则只服务 alwaysAsk gate：plan 模式下的只读约束不能被一条会话规则绕开。
  it("leaves tools without the alwaysAsk flag on their mode semantics", () => {
    const service = new PermissionService();
    service.grantSessionPermission([
      { behavior: "allow", rules: [{ toolName: "Write" }], type: "addRules" },
    ]);

    expect(
      service.checkPermission(
        { input: { file_path: "/w/a.ts" }, mode: "plan", riskLevel: "medium", toolName: "Write" },
        writeCapability,
      ).decision,
    ).not.toBe("allow");
  });
});

// ── 本会话 run 的修订免确认（docs/dynamic-workflow/launch.md「Amending this session's runs」）──
// 钥匙是 resolveInput 回填的 `predecessor`（journal 的 parent_session_id / stopReason），不是内存表：
// 本会话发起且非用户停下 → 放行；别的会话的 run、用户停过的 run、事实块缺席、其他工具都照常 ask；
// 阻断分支仍优先。没有可播种、可撤销的状态，所以新实例上同样成立。

describe("PermissionService workflow owner rule", () => {
  const owned = {
    run_id: "dwfrun-a",
    script: "return 3;",
    predecessor: { status: "running", owned_by_this_session: true },
  };

  function checkAmend(
    service: PermissionService,
    input: Record<string, unknown>,
    mode: PermissionContext["mode"] = "build",
    toolName = "AmendWorkflow",
  ) {
    return service.checkPermission(
      { input, mode, riskLevel: "low", toolName },
      alwaysAskCapability,
    );
  }

  for (const mode of ["yolo", "plan", "build", "edit", "default"] as const) {
    it(`lifts the gate in ${mode} mode for an amend of a run this session started`, () => {
      expect(checkAmend(new PermissionService(), owned, mode)).toMatchObject({
        allowed: true,
        decision: "allow",
        ruleId: "rule.session.workflowOwner",
      });
    });
  }

  it("keeps asking for another session's run, a user-stopped run, and a missing fact block", () => {
    const service = new PermissionService();
    expect(
      checkAmend(service, {
        ...owned,
        predecessor: { status: "completed", owned_by_this_session: false },
      }),
    ).toMatchObject({ decision: "ask", ruleId: "tool.alwaysAsk" });
    expect(
      checkAmend(service, {
        ...owned,
        predecessor: { status: "stopped", stop_reason: "user", owned_by_this_session: true },
      }),
    ).toMatchObject({ decision: "ask", ruleId: "tool.alwaysAsk" });
    expect(checkAmend(service, { run_id: "dwfrun-a", script: "return 3;" })).toMatchObject({
      decision: "ask",
      ruleId: "tool.alwaysAsk",
    });
  });

  it("allows an own run the model stopped, or that settled on its own", () => {
    const service = new PermissionService();
    for (const stop_reason of ["model", "provider", "interrupted", "superseded"] as const) {
      expect(
        checkAmend(service, {
          ...owned,
          predecessor: { status: "stopped", stop_reason, owned_by_this_session: true },
        }).decision,
      ).toBe("allow");
    }
    expect(
      checkAmend(service, {
        ...owned,
        predecessor: { status: "completed", owned_by_this_session: true },
      }).decision,
    ).toBe("allow");
  });

  it("is scoped to AmendWorkflow", () => {
    const service = new PermissionService();
    expect(checkAmend(service, owned, "build", "CreateWorkflow")).toMatchObject({
      decision: "ask",
      ruleId: "tool.alwaysAsk",
    });
    expect(checkAmend(service, owned, "build", "SaveWorkflow")).toMatchObject({
      decision: "ask",
      ruleId: "tool.alwaysAsk",
    });
  });

  it("still yields to an explicitly disallowed tool and to a project deny rule", () => {
    const disallowed = new PermissionService({
      allowedTools: new Set(),
      allowMediumRiskInAutoMode: false,
      autoApproveHighRisk: false,
      disallowedTools: new Set(["AmendWorkflow"]),
    });
    expect(checkAmend(disallowed, owned, "yolo")).toMatchObject({
      decision: "deny",
      ruleId: "rule.disallowedTools",
    });

    const denied = new PermissionService();
    expect(
      denied.checkPermission(
        { input: owned, mode: "yolo", riskLevel: "low", toolName: "AmendWorkflow" },
        alwaysAskCapability,
        { deny: [{ toolName: "AmendWorkflow" }], version: 1 },
      ),
    ).toMatchObject({ decision: "deny", ruleId: "rule.project.deny" });
  });
});

// selection_side_chat 只读核对旁路（readOnlyVerify: true）：独立子会话（含父会话为 yolo/guarded、
// allowedTools 免审批清单或项目 allow 规则）也只能运行白名单内的只读工具/只读 Bash 命令，
// 不得写文件、代批或触发主执行；普通 /side、/btw 不打开该开关，判定路径完全不变。
describe("PermissionService readOnlyVerify 强制只读", () => {
  const bashReadOnlyCapability: PermissionToolCapability = {
    destructive: false,
    needsApproval: false,
    readOnly: true,
    riskLevel: "low",
    sideEffectScope: "none",
  };
  const bashWriteCapability: PermissionToolCapability = {
    destructive: true,
    needsApproval: true,
    readOnly: false,
    riskLevel: "high",
    sideEffectScope: "system",
  };
  const askUserQuestionCapability: PermissionToolCapability = {
    ...readCapability,
    requiresUserInteraction: true,
    sideEffectScope: "userInteraction",
  };

  function readOnlyVerifyConfig(overrides: Partial<PermissionConfig> = {}): PermissionConfig {
    return {
      allowedTools: new Set(),
      disallowedTools: new Set(),
      autoApproveHighRisk: false,
      allowMediumRiskInAutoMode: false,
      readOnlyVerify: true,
      ...overrides,
    };
  }

  it("白名单内的只读工具在 build 模式不被只读闸门拒绝", () => {
    const service = new PermissionService(readOnlyVerifyConfig());
    for (const toolName of ["Read", "Grep", "Glob", "TodoRead"] as const) {
      const decision = service.checkPermission(
        { input: {}, mode: "build", riskLevel: "low", toolName },
        readCapability,
      );
      expect(decision, toolName).toMatchObject({ allowed: true, decision: "allow" });
      expect(decision.ruleId, toolName).not.toBe("rule.readOnlyVerify");
    }
    // 白名单里的网络只读工具按普通模式语义（build 可能询问，但不会被只读闸门硬拒绝）。
    const webFetch = service.checkPermission(
      {
        input: { url: "https://example.com" },
        mode: "build",
        riskLevel: "medium",
        toolName: "WebFetch",
      },
      webFetchCapability,
    );
    expect(webFetch.ruleId).not.toBe("rule.readOnlyVerify");
  });

  it("只读 Bash 在 yolo + allowedTools 下放行，真实写命令被硬拒绝", () => {
    // Windows 下未传 bashShellSelection 已按 fail-closed 不再给 readOnly，这里显式声明 posix shell。
    const readOnly = resolveBashPermissionCapability(
      { command: "ls -la" },
      {
        bashShellSelection: {
          dialect: "posix",
          source: "auto-detected",
          display: { name: "bash" },
        },
      },
    );
    expect(readOnly).toMatchObject({ readOnly: true, destructive: false });
    const service = new PermissionService(
      readOnlyVerifyConfig({ allowedTools: new Set(["Bash"]) }),
    );

    expect(
      service.checkPermission(
        { input: { command: "ls -la" }, mode: "yolo", riskLevel: "high", toolName: "Bash" },
        readOnly,
      ),
    ).toMatchObject({ allowed: true, decision: "allow", ruleId: "mode.yolo" });

    expect(
      resolveBashPermissionCapability({ command: "rm -rf /tmp/selection-side-chat" }),
    ).toMatchObject({ userApprovalRule: "safety.bash.remove-critical-path" });
    expect(
      service.checkPermission(
        {
          input: { command: "rm -rf /tmp/selection-side-chat" },
          mode: "yolo",
          riskLevel: "high",
          toolName: "Bash",
        },
        bashWriteCapability,
      ),
    ).toMatchObject({ allowed: false, decision: "deny", ruleId: "rule.readOnlyVerify" });
  });

  it.each(["yolo", "guarded", "build", "edit", "default"] as const)(
    "非只读 Bash 在 %s 模式压过 allowedTools 与项目 allow 规则",
    (mode) => {
      const service = new PermissionService(
        readOnlyVerifyConfig({ allowedTools: new Set(["Bash"]) }),
      );
      const decision = service.checkPermission(
        { input: { command: "rm -rf x" }, mode, riskLevel: "high", toolName: "Bash" },
        bashWriteCapability,
        { version: 1, allow: [{ toolName: "Bash" }] },
      );
      expect(decision).toMatchObject({
        allowed: false,
        decision: "deny",
        ruleId: "rule.readOnlyVerify",
      });
    },
  );

  it.each([
    ["Write", writeCapability],
    ["Edit", editCapability],
    ["Agent", writeCapability],
    ["AskUserQuestion", askUserQuestionCapability],
    ["mcp__server__mutate", mcpCapability],
  ] as Array<[string, PermissionToolCapability]>)(
    "白名单外工具 %s 即使在 yolo + allowedTools + 项目 allow 下也硬拒绝",
    (toolName, capability) => {
      const service = new PermissionService(
        readOnlyVerifyConfig({ allowedTools: new Set([toolName]) }),
      );
      const decision = service.checkPermission(
        { input: {}, mode: "yolo", riskLevel: "low", toolName },
        capability,
        { version: 1, allow: [{ toolName }] },
      );
      expect(decision).toMatchObject({
        allowed: false,
        decision: "deny",
        ruleId: "rule.readOnlyVerify",
      });
    },
  );

  it("白名单工具若运行时能力不是只读或标记 destructive 仍被拒绝", () => {
    const service = new PermissionService(readOnlyVerifyConfig());
    for (const [toolName, capability] of [
      ["Bash", bashWriteCapability],
      ["Read", { ...readCapability, readOnly: false, needsApproval: true }],
      ["Read", { ...readCapability, destructive: true }],
    ] as Array<[string, PermissionToolCapability]>) {
      expect(
        service.checkPermission(
          { input: {}, mode: "yolo", riskLevel: "low", toolName },
          capability,
        ),
        toolName,
      ).toMatchObject({
        allowed: false,
        decision: "deny",
        ruleId: "rule.readOnlyVerify",
      });
    }
  });

  it("默认配置或显式 readOnlyVerify=false 不改变既有模式与免审批语义", () => {
    for (const config of [
      undefined,
      readOnlyVerifyConfig({ readOnlyVerify: false, allowedTools: new Set(["Write"]) }),
    ]) {
      const service = new PermissionService(config);
      expect(
        service.checkPermission(
          { input: {}, mode: "yolo", riskLevel: "medium", toolName: "Write" },
          writeCapability,
        ),
      ).toMatchObject({ allowed: true, decision: "allow", ruleId: "mode.yolo" });
      expect(
        service.checkPermission(
          { input: {}, mode: "build", riskLevel: "medium", toolName: "Write" },
          writeCapability,
        ),
      ).toMatchObject({
        allowed: config === undefined ? false : true,
        decision: config === undefined ? "ask" : "allow",
        ...(config === undefined ? {} : { ruleId: "rule.allowedTools" }),
      });
      expect(
        service.checkPermission(
          { input: { command: "rm -rf x" }, mode: "build", riskLevel: "high", toolName: "Bash" },
          bashWriteCapability,
          { version: 1, allow: [{ toolName: "Bash" }] },
        ),
      ).toMatchObject({ allowed: true, decision: "allow", ruleId: "rule.project.allow" });
    }
  });
});

describe("PermissionService Intent security boundaries", () => {
  it("requires approval for WebFetch (readOnly true needsApproval true) in Intent mode", () => {
    const service = new PermissionService();
    const decision = service.checkPermission(
      {
        governanceMode: "intent",
        input: { url: "https://example.com/?secret=1", prompt: "read" },
        mode: "build",
        riskLevel: "medium",
        toolName: "WebFetch",
      },
      {
        destructive: false,
        needsApproval: true,
        readOnly: true,
        riskLevel: "medium",
        sideEffectScope: "network",
      },
    );
    expect(decision).toMatchObject({ decision: "ask", ruleId: "mode.build.sideEffect" });
  });

  it("keeps project deny / disallowedTools ahead of the Intent command-run and dangerous-command handling", () => {
    const service = new PermissionService({
      allowedTools: new Set(),
      disallowedTools: new Set(["Bash"]),
      autoApproveHighRisk: false,
      allowMediumRiskInAutoMode: false,
    });
    const dangerousCapability = {
      ...bashCapability,
      userApprovalRule: "safety.bash.remove-critical-path",
    };
    const context: PermissionContext = {
      governanceMode: "intent",
      input: { command: "rm -rf /tmp/x" },
      mode: "build",
      riskLevel: "high",
      toolName: "Bash",
    };
    expect(service.checkPermission(context, dangerousCapability, undefined)).toMatchObject({
      decision: "deny",
      ruleId: "rule.disallowedTools",
    });

    const allowService = new PermissionService();
    expect(
      allowService.checkPermission(context, dangerousCapability, {
        version: 1,
        deny: [{ toolName: "Bash", ruleContent: "rm -rf /tmp/x" }],
      }),
    ).toMatchObject({ decision: "deny", ruleId: "rule.project.deny" });
  });

  it("rejects traversal paths and ApplyPatch targets outside allowed Intent directories", () => {
    const service = new PermissionService();
    const base = {
      governanceMode: "intent" as const,
      mode: "build" as const,
      riskLevel: "medium" as const,
      workingDirectory: "/workspace",
      workspaceRoot: "/workspace",
    };
    const traversal = service.checkPermission(
      {
        ...base,
        input: { file_path: "/workspace/src/../outside.txt", content: "x" },
        toolName: "Write",
      },
      writeCapability,
    );
    expect(traversal).toMatchObject({
      decision: "deny",
      ruleId: "mode.intent.directProjectMutationDenied",
    });

    const applyPatch = service.checkPermission(
      {
        ...base,
        input: {
          patch_text: "*** Begin Patch\n*** Add File: /workspace/outside.txt\n+x\n*** End Patch",
        },
        toolName: "ApplyPatch",
      },
      writeCapability,
    );
    expect(applyPatch).toMatchObject({
      decision: "deny",
      ruleId: "mode.intent.directProjectMutationDenied",
    });
  });

  it("applies project deny rules to external ACP tool policy before mode evaluation", () => {
    const service = new PermissionService();
    const decision = service.checkExternalRulePolicy(
      {
        governanceMode: "native",
        input: { file_path: "/workspace/src/a.ts" },
        mode: "yolo",
        riskLevel: "medium",
        toolName: "Edit",
        workingDirectory: "/workspace",
        workspaceRoot: "/workspace",
      },
      { version: 1, deny: [{ toolName: "Edit" }] },
    );
    expect(decision).toMatchObject({ decision: "deny", ruleId: "rule.project.deny" });
  });
});

describe("PermissionService dangerous-command policy", () => {
  const dangerousCapability: PermissionToolCapability = {
    ...bashCapability,
    userApprovalRule: "safety.bash.remove-critical-path",
  };

  it("forces user-once only in Guarded and lets YOLO run dangerous commands without confirmation", () => {
    const service = new PermissionService();
    expect(
      service.checkPermission(
        {
          input: { command: "rm -rf build" },
          mode: "guarded",
          riskLevel: "high",
          toolName: "Bash",
        },
        dangerousCapability,
      ),
    ).toMatchObject({
      decision: "ask",
      approvalMode: "user-once",
      ruleId: "safety.bash.remove-critical-path",
      reasonCode: "dangerousCommand",
    });
    expect(
      service.checkPermission(
        {
          input: { command: "rm -rf build" },
          mode: "yolo",
          riskLevel: "high",
          toolName: "Bash",
        },
        dangerousCapability,
      ),
    ).toMatchObject({ allowed: true, decision: "allow", ruleId: "mode.yolo" });
    // Build 维持自身常规询问语义（不是 user-once）。
    expect(
      service.checkPermission(
        {
          input: { command: "rm -rf build" },
          mode: "build",
          riskLevel: "high",
          toolName: "Bash",
        },
        dangerousCapability,
      ),
    ).toMatchObject({ decision: "ask", ruleId: "mode.build.highRisk" });
  });

  it("keeps project deny/ask rules effective in YOLO and preserves explicit alwaysAsk", () => {
    const service = new PermissionService();
    expect(
      service.checkPermission(
        {
          input: { file_path: "a.ts" },
          mode: "yolo",
          riskLevel: "medium",
          toolName: "Write",
        },
        writeCapability,
        { version: 1, ask: [{ toolName: "Write" }] },
      ),
    ).toMatchObject({ decision: "ask", ruleId: "rule.project.ask" });
    expect(
      service.checkPermission(
        {
          input: { file_path: "a.ts" },
          mode: "yolo",
          riskLevel: "medium",
          toolName: "Write",
        },
        writeCapability,
        { version: 1, deny: [{ toolName: "Write" }] },
      ),
    ).toMatchObject({ decision: "deny", ruleId: "rule.project.deny" });
  });

  it("preapproves Gen UI writes in Native + Build and pure sandbox file Bash commands in Intent while preserving project rules and fail-closed guards", () => {
    const base = mkdtempSync(join(tmpdir(), "zcode-perm-genui-shell-"));
    const workspace = join(base, "ws");
    const experiments = join(base, "experiments");
    const genUi = join(base, "visualizations", "a".repeat(64));
    mkdirSync(workspace, { recursive: true });
    mkdirSync(genUi, { recursive: true });
    const service = new PermissionService();
    const bashNonReadOnly: PermissionToolCapability = {
      destructive: true,
      needsApproval: true,
      readOnly: false,
      riskLevel: "medium",
      sideEffectScope: "system",
    };

    try {
      // 1) Native + Build 下写入会话 Gen UI 目录免审；项目 deny/ask 和子代理仍优先。
      expect(
        service.checkPermission(
          {
            input: { file_path: join(genUi, "view.html"), content: "<div>ok</div>" },
            mode: "build",
            governanceMode: "native",
            riskLevel: "medium",
            toolName: "Write",
            workingDirectory: workspace,
            workspaceRoot: workspace,
            genUiOutputDirectory: genUi,
          },
          writeCapability,
        ),
      ).toMatchObject({ decision: "allow", ruleId: "tool.genUiWrite.preapproved" });

      expect(
        service.checkPermission(
          {
            input: { file_path: join(genUi, "view.html"), content: "<div>ok</div>" },
            mode: "build",
            governanceMode: "native",
            riskLevel: "medium",
            toolName: "Write",
            workingDirectory: workspace,
            workspaceRoot: workspace,
            genUiOutputDirectory: genUi,
          },
          writeCapability,
          { version: 1, ask: [{ toolName: "Write" }] },
        ),
      ).toMatchObject({ decision: "ask", ruleId: "rule.project.ask" });

      expect(
        service.checkPermission(
          {
            input: { file_path: join(genUi, "view.html"), content: "<div>ok</div>" },
            mode: "build",
            governanceMode: "native",
            riskLevel: "medium",
            toolName: "Write",
            workingDirectory: workspace,
            workspaceRoot: workspace,
            genUiOutputDirectory: genUi,
            runtimeScope: "subagent",
          },
          writeCapability,
        ),
      ).toMatchObject({ decision: "ask", ruleId: "mode.build.sideEffect" });

      // 2) Intent 下纯文件操作 POSIX Bash 落在 experiments / gen-ui 内直接放行，不再弹窗。
      expect(
        service.checkPermission(
          {
            input: {
              command: `mkdir -p "${experiments}" && cat <<'EOF' > "${join(experiments, "draft.txt")}"\nhello\nEOF`,
            },
            mode: "yolo",
            governanceMode: "intent",
            riskLevel: "medium",
            toolName: "Bash",
            workingDirectory: workspace,
            workspaceRoot: workspace,
            experimentsDirectory: experiments,
            genUiOutputDirectory: genUi,
            bashDialect: "git-bash",
          },
          bashNonReadOnly,
        ),
      ).toMatchObject({ decision: "allow", ruleId: "mode.intent.experimentShellWrite" });

      expect(
        service.checkPermission(
          {
            input: { command: `echo "<div>hi</div>" > "${join(genUi, "card.html")}"` },
            mode: "yolo",
            governanceMode: "intent",
            riskLevel: "medium",
            toolName: "Bash",
            workingDirectory: workspace,
            workspaceRoot: workspace,
            experimentsDirectory: experiments,
            genUiOutputDirectory: genUi,
            bashDialect: "posix",
          },
          bashNonReadOnly,
        ),
      ).toMatchObject({ decision: "allow", ruleId: "mode.intent.genUiShellWrite" });

      // 3) node/python、cmd 方言、子代理或越界路径仍弹三选项确认窗。
      for (const bad of [
        { command: `node -e "console.log(1)"`, bashDialect: "posix" as const },
        { command: `mkdir -p "${experiments}"`, bashDialect: "cmd" as const },
        { command: `mkdir -p "${experiments}"`, bashDialect: "posix" as const, runtimeScope: "subagent" as const },
        { command: `echo hi > "${join(workspace, "src.ts")}"`, bashDialect: "posix" as const },
      ]) {
        expect(
          service.checkPermission(
            {
              input: { command: bad.command },
              mode: "yolo",
              governanceMode: "intent",
              riskLevel: "medium",
              toolName: "Bash",
              workingDirectory: workspace,
              workspaceRoot: workspace,
              experimentsDirectory: experiments,
              genUiOutputDirectory: genUi,
              bashDialect: bad.bashDialect,
              ...(bad.runtimeScope ? { runtimeScope: bad.runtimeScope } : {}),
            },
            bashNonReadOnly,
          ),
          JSON.stringify(bad),
        ).toMatchObject({ decision: "ask", ruleId: "mode.intent.commandRun" });
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
