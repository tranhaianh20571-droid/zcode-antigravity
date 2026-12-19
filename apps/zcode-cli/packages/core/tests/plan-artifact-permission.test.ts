import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSessionId } from "@zcode/contracts";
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
  // Windows 上优先创建 junction（无需管理员权限）；无法创建时回退普通符号链接。
  try {
    symlinkSync(target, linkPath, process.platform === "win32" ? "junction" : "dir");
  } catch {
    symlinkSync(target, linkPath, "dir");
  }
}

describe("Plan 专用非源码产物写入", () => {
  let root: string;
  let workspace: string;
  let outside: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "zcode-plan-artifact-"));
    workspace = join(root, "repo");
    outside = join(root, "outside");
    mkdirSync(join(workspace, "src"), { recursive: true });
    mkdirSync(join(workspace, "docs", "issues"), { recursive: true });
    mkdirSync(outside, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { force: true, recursive: true });
  });

  function planContext(overrides: Partial<PermissionContext> & { toolName: string; input: unknown }): PermissionContext {
    return {
      mode: "plan",
      riskLevel: "medium",
      workingDirectory: workspace,
      workspaceRoot: workspace,
      ...overrides,
    };
  }

  it("passes whitelisted workspace artifact writes through the plan gate to original mode rules", () => {
    const service = serviceWith();
    const writeTarget = join(workspace, ".zcode", "plans", "plan-session.md");

    expect(
      service.checkPermission(
        planContext({
          input: { content: "# Plan", file_path: writeTarget },
          mode: "plan",
          planEnabled: true,
          toolName: "Write",
        }),
        writeCapability,
      ),
    ).toMatchObject({
      allowed: false,
      decision: "ask",
      ruleId: "mode.build.sideEffect",
    });

    expect(
      service.checkPermission(
        planContext({
          input: { content: "# Plan", file_path: writeTarget },
          mode: "yolo",
          planEnabled: true,
          toolName: "Write",
        }),
        writeCapability,
      ),
    ).toMatchObject({
      allowed: true,
      decision: "allow",
      ruleId: "mode.yolo",
    });

    expect(
      service.checkPermission(
        planContext({
          input: { file_path: "docs/issues/03-note.txt", new_string: "b", old_string: "a" },
          mode: "edit",
          planEnabled: true,
          toolName: "Edit",
        }),
        editCapability,
      ),
    ).toMatchObject({
      allowed: true,
      decision: "allow",
      ruleId: "mode.edit.fileEdit",
    });
  });

  it("allows every ApplyPatch target only when all targets stay inside the whitelist", () => {
    const service = serviceWith();
    const safePatch = [
      "*** Begin Patch",
      "*** Add File: docs/issues/spec.md",
      "+spec",
      "*** Add File: .scratch/notes.yaml",
      "+note: ok",
      "*** End Patch",
    ].join("\n");
    expect(
      service.checkPermission(
        planContext({
          input: { patch_text: safePatch },
          mode: "build",
          planEnabled: true,
          toolName: "ApplyPatch",
        }),
        applyPatchCapability,
      ),
    ).toMatchObject({ decision: "ask", ruleId: "mode.build.sideEffect" });

    const mixedPatch = [
      "*** Begin Patch",
      "*** Add File: docs/issues/spec.md",
      "+spec",
      "*** Update File: src/index.ts",
      "@@",
      "-old",
      "+new",
      "*** End Patch",
    ].join("\n");
    expect(
      service.checkPermission(
        planContext({
          input: { patch_text: mixedPatch },
          planEnabled: true,
          toolName: "ApplyPatch",
        }),
        applyPatchCapability,
      ),
    ).toMatchObject({ allowed: false, decision: "deny", ruleId: "mode.plan.nonReadOnly" });
  });

  it("denies source writes, traversal escapes, disallowed extensions, and directories", () => {
    const service = serviceWith();
    const deniedTargets = [
      join(workspace, "src", "index.ts"),
      "../outside/leak.md",
      "docs/issues/../../outside/leak.md",
      "docs/issues/../src/index.ts",
      join(workspace, ".zcode", "plans", "evil.ts"),
      join(workspace, ".zcode", "plans", "README"),
    ];
    for (const filePath of deniedTargets) {
      expect({
        decision: service.checkPermission(
          planContext({
            input: { content: "x", file_path: filePath },
            planEnabled: true,
            toolName: "Write",
          }),
          writeCapability,
        ),
        filePath,
      }).toMatchObject({
        decision: { allowed: false, decision: "deny", ruleId: "mode.plan.nonReadOnly" },
      });
    }

    mkdirSync(join(workspace, "docs", "issues", "directory.md"));
    expect(
      service.checkPermission(
        planContext({
          input: { content: "x", file_path: "docs/issues/directory.md" },
          planEnabled: true,
          toolName: "Write",
        }),
        writeCapability,
      ),
    ).toMatchObject({ allowed: false, decision: "deny", ruleId: "mode.plan.nonReadOnly" });
  });

  it("denies symlink or junction ancestors that resolve to source or outside the whitelist", () => {
    const service = serviceWith();
    // 覆盖 Windows 联接点与 POSIX 目录符号链接：父目录链接指向源码目录时，realpath 落到白名单外。
    createDirectoryLink(join(workspace, "src"), join(workspace, "docs", "issues", "escape"));

    expect(
      service.checkPermission(
        planContext({
          input: { content: "x", file_path: "docs/issues/escape/index.md" },
          planEnabled: true,
          toolName: "Write",
        }),
        writeCapability,
      ),
    ).toMatchObject({ allowed: false, decision: "deny", ruleId: "mode.plan.nonReadOnly" });
  });

  it("allows session Gen UI output directory writes with front-end and image extensions only", () => {
    const service = serviceWith();
    const genUiDir = join(outside, "gen-ui");
    mkdirSync(genUiDir);

    for (const fileName of ["index.html", "styles.css", "preview.svg", "shot.png", "notes.md"]) {
      expect(
        service.checkPermission(
          planContext({
            genUiOutputDirectory: genUiDir,
            input: { content: "x", file_path: join(genUiDir, fileName) },
            mode: "yolo",
            planEnabled: true,
            toolName: "Write",
          }),
          writeCapability,
        ),
      ).toMatchObject({ allowed: true, decision: "allow", ruleId: "mode.yolo" });
    }

    expect(
      service.checkPermission(
        planContext({
          genUiOutputDirectory: genUiDir,
          input: { content: "x", file_path: join(genUiDir, "app.ts") },
          planEnabled: true,
          toolName: "Write",
        }),
        writeCapability,
      ),
    ).toMatchObject({ allowed: false, decision: "deny", ruleId: "mode.plan.nonReadOnly" });
  });

  it("honors valid configured planArtifactDirectories and ignores unsafe entries", () => {
    const valid = serviceWith({ planArtifactDirectories: ["custom-plans"] });
    expect(
      valid.checkPermission(
        planContext({
          input: { content: "x", file_path: "custom-plans/spec.md" },
          mode: "yolo",
          planEnabled: true,
          toolName: "Write",
        }),
        writeCapability,
      ),
    ).toMatchObject({ allowed: true, decision: "allow" });

    const unsafeEntries = [
      ["../outside"],
      ["."],
      [workspace],
      [outside],
    ];
    for (const planArtifactDirectories of unsafeEntries) {
      const service = serviceWith({ planArtifactDirectories });
      const target = planArtifactDirectories[0] === "." || planArtifactDirectories[0] === workspace
        ? join(workspace, "leak.md")
        : join(outside, "leak.md");
      expect({
        decision: service.checkPermission(
          planContext({
            input: { content: "x", file_path: target },
            mode: "yolo",
            planEnabled: true,
            toolName: "Write",
          }),
          writeCapability,
        ),
        planArtifactDirectories,
      }).toMatchObject({
        decision: { allowed: false, decision: "deny", ruleId: "mode.plan.nonReadOnly" },
      });
    }

    const linkedConfig = serviceWith({ planArtifactDirectories: ["linked-plans"] });
    createDirectoryLink(outside, join(workspace, "linked-plans"));
    expect(
      linkedConfig.checkPermission(
        planContext({
          input: { content: "x", file_path: "linked-plans/leak.md" },
          mode: "yolo",
          planEnabled: true,
          toolName: "Write",
        }),
        writeCapability,
      ),
    ).toMatchObject({ allowed: false, decision: "deny", ruleId: "mode.plan.nonReadOnly" });
  });

  it("does not relax Bash, MCP, or subagent writes in plan mode", () => {
    const service = serviceWith();

    expect(
      service.checkPermission(
        planContext({
          input: { command: "echo hi > docs/issues/leak.md" },
          planEnabled: true,
          toolName: "Bash",
        }),
        bashCapability,
      ),
    ).toMatchObject({ allowed: false, decision: "deny", ruleId: "mode.plan.nonReadOnly" });

    expect(
      service.checkPermission(
        planContext({
          input: { content: "x", file_path: join(workspace, "docs", "issues", "spec.md") },
          planEnabled: true,
          toolName: "mcp__notes__write",
        }),
        mcpCapability,
      ),
    ).toMatchObject({ decision: "ask", ruleId: "mode.plan.mcp" });

    expect(
      service.checkPermission(
        planContext({
          input: { content: "# Plan", file_path: ".zcode/plans/plan.md" },
          planEnabled: true,
          runtimeScope: "subagent",
          toolName: "Write",
        }),
        writeCapability,
      ),
    ).toMatchObject({ allowed: false, decision: "deny", ruleId: "mode.plan.nonReadOnly" });
  });
});

describe("Plan 开关前后工具列表不变", () => {
  it("keeps model-visible tools byte-for-byte stable when plan mode switches", () => {
    const runtime = new AgentRuntime(
      createSessionId("plan-tools-static"),
      { mode: "build", planEnabled: false },
      { eventStore: createTestSessionEventStore(), toolRegistry: createToolRegistry() },
    );
    const initial = runtime.getTools().map((tool) => tool.name);
    expect(initial).toContain("EnterPlanMode");

    runtime.updateConfig({ mode: "build", planEnabled: true });
    expect(runtime.getTools().map((tool) => tool.name)).toEqual(initial);

    runtime.updateConfig({ mode: "build", planEnabled: false });
    expect(runtime.getTools().map((tool) => tool.name)).toEqual(initial);
  });
});
