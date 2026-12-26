import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSessionId } from "@zcode/contracts";
import { resolveWorkspacePlansDir } from "@zcode/shared/managed-worktree";
import {
  PermissionService,
  defaultPermissionConfig,
  type PermissionConfig,
  type PermissionContext,
  type PermissionToolCapability,
} from "../src/permission/service.js";
import { AgentRuntime } from "../src/runtime.js";
import { createToolRegistry } from "../src/tool/registry.js";
import { createTestSessionEventStore } from "./test-event-store.js";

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

const applyPatchCapability: PermissionToolCapability = {
  ...writeCapability,
  permission: {
    denyPriority: "beforeAsk",
    needsApproval: true,
    permission: "edit",
    reason: "ApplyPatch modifies files",
    riskLevel: "medium",
    sideEffectScope: "workspace",
  },
};

const bashCapability: PermissionToolCapability = {
  destructive: true,
  needsApproval: true,
  readOnly: false,
  riskLevel: "high",
  sideEffectScope: "workspace",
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

function serviceWith(config: Partial<PermissionConfig> = {}): PermissionService {
  return new PermissionService({ ...defaultPermissionConfig, ...config });
}

function createDirectoryLink(target: string, linkPath: string): void {
  try {
    symlinkSync(target, linkPath, process.platform === "win32" ? "junction" : "dir");
  } catch {
    symlinkSync(target, linkPath, "dir");
  }
}

describe("Intent 模式 Gen UI 写入边界（外部实验目录已移除）", () => {
  let root: string;
  let workspace: string;
  let outside: string;
  let legacyExperiments: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "zcode-plan-artifact-"));
    workspace = join(root, "workspace");
    outside = join(root, "outside");
    legacyExperiments = join(root, "data", ".zcode", "experiments", "repo-0123456789ab");
    mkdirSync(join(workspace, "src"), { recursive: true });
    mkdirSync(join(workspace, "docs", "issues"), { recursive: true });
    mkdirSync(legacyExperiments, { recursive: true });
    mkdirSync(outside, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { force: true, recursive: true });
  });

  function intentContext(
    overrides: Partial<PermissionContext> & { toolName: string; input: unknown },
  ): PermissionContext {
    return {
      mode: "build",
      governanceMode: "intent",
      riskLevel: "medium",
      workingDirectory: workspace,
      workspaceRoot: workspace,
      ...overrides,
    };
  }

  it("no longer grants any write allowance inside the removed experiments directory", () => {
    const service = serviceWith();
    for (const relative of [
      "index.html",
      "notes.md",
      "script.py",
      "styles.css",
      "diagram.svg",
      "data.json",
      "Makefile",
      "nested/dir/prototype.tsx",
    ]) {
      expect(
        service.checkPermission(
          intentContext({
            input: { content: "x", file_path: join(legacyExperiments, relative) },
            toolName: "Write",
          }),
          writeCapability,
        ),
        relative,
      ).toMatchObject({
        allowed: false,
        decision: "deny",
        ruleId: "mode.intent.directProjectMutationDenied",
      });
    }
  });

  it("denies source writes and traversal escapes", () => {
    const service = serviceWith();
    const boundaryTargets = [
      join(workspace, "src", "index.ts"),
      "../outside/leak.md",
      "docs/issues/../../../outside/leak.md",
      "docs/issues/../src/index.ts",
      join(legacyExperiments, "..", "escape.md"),
    ];
    for (const filePath of boundaryTargets) {
      expect({
        decision: service.checkPermission(
          intentContext({ input: { content: "x", file_path: filePath }, toolName: "Write" }),
          writeCapability,
        ),
        filePath,
      }).toMatchObject({
        decision: {
          allowed: false,
          decision: "deny",
          ruleId: "mode.intent.directProjectMutationDenied",
        },
      });
    }
  });

  it("allows session Gen UI output directory writes without approval", () => {
    const service = serviceWith();
    const genUiDir = join(outside, "gen-ui");
    mkdirSync(genUiDir);

    for (const fileName of ["index.html", "styles.css", "preview.svg", "shot.png", "notes.md"]) {
      expect(
        service.checkPermission(
          intentContext({
            genUiOutputDirectory: genUiDir,
            input: { content: "x", file_path: join(genUiDir, fileName) },
            toolName: "Write",
          }),
          writeCapability,
        ),
      ).toMatchObject({ allowed: true, decision: "allow", ruleId: "mode.intent.genUiWrite" });
    }

    expect(
      service.checkPermission(
        intentContext({
          genUiOutputDirectory: genUiDir,
          input: { content: "x", file_path: join(outside, "outside-gen-ui.ts") },
          toolName: "Write",
        }),
        writeCapability,
      ),
    ).toMatchObject({
      allowed: false,
      decision: "deny",
      ruleId: "mode.intent.directProjectMutationDenied",
    });
  });

  it("allows every ApplyPatch target only when all targets stay inside the Gen UI directory", () => {
    const service = serviceWith();
    const genUiDir = join(outside, "gen-ui");
    mkdirSync(genUiDir);
    const safePatch = [
      "*** Begin Patch",
      "*** Add File: " + join(genUiDir, "prototype.html"),
      "+<html></html>",
      "*** Add File: " + join(genUiDir, "sub", "notes.yaml"),
      "+note: ok",
      "*** End Patch",
    ].join("\n");
    expect(
      service.checkPermission(
        intentContext({
          genUiOutputDirectory: genUiDir,
          input: { patch_text: safePatch },
          toolName: "ApplyPatch",
        }),
        applyPatchCapability,
      ),
    ).toMatchObject({ allowed: true, decision: "allow", ruleId: "mode.intent.genUiWrite" });

    const mixedPatch = [
      "*** Begin Patch",
      "*** Add File: " + join(genUiDir, "ok.md"),
      "+ok",
      "*** Update File: src/index.ts",
      "@@",
      "-old",
      "+new",
      "*** End Patch",
    ].join("\n");
    expect(
      service.checkPermission(
        intentContext({
          genUiOutputDirectory: genUiDir,
          input: { patch_text: mixedPatch },
          toolName: "ApplyPatch",
        }),
        applyPatchCapability,
      ),
    ).toMatchObject({
      allowed: false,
      decision: "deny",
      ruleId: "mode.intent.directProjectMutationDenied",
    });
  });

  it("blocks symlink or junction ancestors that escape the Gen UI directory", () => {
    const service = serviceWith();
    const genUiDir = join(outside, "gen-ui");
    mkdirSync(genUiDir);
    createDirectoryLink(join(workspace, "src"), join(genUiDir, "escape"));

    expect(
      service.checkPermission(
        intentContext({
          genUiOutputDirectory: genUiDir,
          input: { content: "x", file_path: join(genUiDir, "escape", "index.ts") },
          toolName: "Write",
        }),
        writeCapability,
      ),
    ).toMatchObject({
      allowed: false,
      decision: "deny",
      ruleId: "mode.intent.directProjectMutationDenied",
    });
  });

  it("does not relax arbitrary project directories for Intent mode source writes", () => {
    // 已移除可配置的规划文档目录白名单；Intent 模式下项目 .md 须先经 RequestDocEdit 总卡批准，源码直接 deny。
    const service = serviceWith();
    expect(
      service.checkPermission(
        intentContext({
          input: { content: "x", file_path: "custom-plans/spec.md" },
          toolName: "Write",
        }),
        writeCapability,
      ),
    ).toMatchObject({
      allowed: false,
      decision: "deny",
      ruleId: "mode.intent.docEditApprovalRequired",
      reasonCode: "intentDocEditApprovalRequired",
    });
    expect(
      service.checkPermission(
        intentContext({
          input: { content: "x", file_path: "custom-plans/spec.ts" },
          toolName: "Write",
        }),
        writeCapability,
      ),
    ).toMatchObject({
      allowed: false,
      decision: "deny",
      ruleId: "mode.intent.directProjectMutationDenied",
    });
  });

  it("asks once for non-read-only Bash and denies MCP / subagent Intent writes", () => {
    const service = serviceWith();

    expect(
      service.checkPermission(
        intentContext({
          input: { command: "echo hi > docs/issues/leak.md" },
          toolName: "Bash",
        }),
        bashCapability,
      ),
    ).toMatchObject({
      allowed: false,
      decision: "ask",
      ruleId: "mode.intent.commandRun",
      reasonCode: "intentCommandRun",
    });

    expect(
      service.checkPermission(
        intentContext({
          input: { content: "x", file_path: join(workspace, "docs", "issues", "spec.md") },
          toolName: "mcp__notes__write",
        }),
        mcpCapability,
      ),
    ).toMatchObject({ decision: "deny", ruleId: "mode.intent.directExecutionDenied" });

    const genUiDir = join(outside, "gen-ui");
    mkdirSync(genUiDir);
    expect(
      service.checkPermission(
        intentContext({
          genUiOutputDirectory: genUiDir,
          input: { content: "# Plan", file_path: join(genUiDir, "plan.md") },
          runtimeScope: "subagent",
          toolName: "Write",
        }),
        writeCapability,
      ),
    ).toMatchObject({
      allowed: false,
      decision: "deny",
      ruleId: "mode.intent.directProjectMutationDenied",
    });
  });

  it("derives deterministic external plans directories from workspaceIdentity priority", () => {
    const dataBaseDir = join(root, "data");
    const byIdentity = resolveWorkspacePlansDir({
      dataBaseDir,
      workspaceKey: "remote:ssh:host:/repo",
      workspacePath: "/workspace/a",
    });
    const bySameIdentity = resolveWorkspacePlansDir({
      dataBaseDir,
      workspaceKey: "remote:ssh:host:/repo",
      workspacePath: "/workspace/b",
    });
    const byPath = resolveWorkspacePlansDir({
      dataBaseDir,
      workspaceKey: "/workspace/a",
      workspacePath: "/workspace/a",
    });
    const hash = (value: string) => value.slice(-12);
    expect(hash(byIdentity)).toBe(hash(bySameIdentity));
    expect(hash(byIdentity)).not.toBe(hash(byPath));
    expect(byIdentity.replace(/\\/g, "/")).toMatch(/\/data\/\.zcode\/plans\//u);
  });
});

describe("入口治理模式切换前后工具列表不变", () => {
  it("keeps model-visible tools byte-for-byte stable when switching Native/Intent", () => {
    const runtime = new AgentRuntime(
      createSessionId("plan-tools-static"),
      { mode: "build", planEnabled: false, governanceMode: "native" },
      { eventStore: createTestSessionEventStore(), toolRegistry: createToolRegistry() },
    );
    const initial = runtime.getTools().map((tool) => tool.name);
    // EnterPlanMode 已退役：默认主会话 tools 不再注册；ExitPlanMode 作为通用审阅卡片保留。
    expect(initial).not.toContain("EnterPlanMode");
    expect(initial).toContain("ExitPlanMode");

    runtime.updateConfig({ governanceMode: "intent" });
    expect(runtime.getTools().map((tool) => tool.name)).toEqual(initial);

    runtime.updateConfig({ governanceMode: "native" });
    expect(runtime.getTools().map((tool) => tool.name)).toEqual(initial);
  });
});
