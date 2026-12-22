import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { evaluateExternalPermission } from "../src/runtime/helpers/external-permission.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "zcode-external-permission-"));
  roots.push(root);
  const workspace = join(root, "workspace");
  const experiments = join(root, "data", ".zcode", "experiments", "workspace-0123456789ab");
  mkdirSync(join(workspace, "src"), { recursive: true });
  mkdirSync(experiments, { recursive: true });
  return { root, workspace, experiments };
}

describe("Antigravity ACP external permission evaluation (T3 core)", () => {
  it("Native Guarded auto-allows ordinary operations and requires user-once for dangerous commands", () => {
    const { workspace } = fixture();
    const ordinary = evaluateExternalPermission({
      mode: "guarded",
      governanceMode: "native",
      toolName: "edit_file",
      input: { FilePath: join(workspace, "src", "a.ts") },
      kind: "edit",
      workingDirectory: workspace,
      workspaceRoot: workspace,
    });
    expect(ordinary).toMatchObject({ outcome: "allow", ruleId: "mode.guarded" });

    const dangerous = evaluateExternalPermission({
      mode: "guarded",
      governanceMode: "native",
      toolName: "run_command",
      input: { CommandLine: "rm -rf /" },
      kind: "execute",
      workingDirectory: workspace,
      workspaceRoot: workspace,
      bashDialect: "posix",
    });
    expect(dangerous).toMatchObject({
      outcome: "ask",
      approvalMode: "user-once",
      optionsPolicy: "no-always-allow",
      skipHooks: true,
    });
  });

  it("Native Build asks for side effects and YOLO allows them", () => {
    const { workspace } = fixture();
    const build = evaluateExternalPermission({
      mode: "build",
      governanceMode: "native",
      toolName: "edit_file",
      input: { FilePath: join(workspace, "src", "a.ts") },
      kind: "edit",
      workingDirectory: workspace,
      workspaceRoot: workspace,
    });
    expect(build.outcome).toBe("ask");

    const yolo = evaluateExternalPermission({
      mode: "yolo",
      governanceMode: "native",
      toolName: "edit_file",
      input: { FilePath: join(workspace, "src", "a.ts") },
      kind: "edit",
      workingDirectory: workspace,
      workspaceRoot: workspace,
    });
    expect(yolo.outcome).toBe("allow");
  });

  it("Intent allows read-only operations and any extension inside the experiments directory", () => {
    const { workspace, experiments } = fixture();
    const read = evaluateExternalPermission({
      mode: "build",
      governanceMode: "intent",
      toolName: "read_file",
      input: { FilePath: join(workspace, "src", "a.ts") },
      kind: "read",
      workingDirectory: workspace,
      workspaceRoot: workspace,
      experimentsDirectory: experiments,
    });
    expect(read).toMatchObject({ outcome: "allow", ruleId: "mode.intent.readOnly" });

    const experimentWrite = evaluateExternalPermission({
      mode: "build",
      governanceMode: "intent",
      toolName: "write_file",
      input: { FilePath: join(experiments, "prototype.py") },
      kind: "write",
      workingDirectory: workspace,
      workspaceRoot: workspace,
      experimentsDirectory: experiments,
    });
    expect(experimentWrite).toMatchObject({
      outcome: "allow",
      ruleId: "mode.intent.experimentWrite",
    });
  });

  it("Intent asks with source_files scope for out-of-bounds edits and honors an active IntentGrant", () => {
    const { workspace, experiments } = fixture();
    const target = join(workspace, "src", "a.ts");
    const denied = evaluateExternalPermission({
      mode: "build",
      governanceMode: "intent",
      toolName: "edit_file",
      input: { FilePath: target },
      kind: "edit",
      workingDirectory: workspace,
      workspaceRoot: workspace,
      experimentsDirectory: experiments,
    });
    expect(denied).toMatchObject({
      outcome: "ask",
      ruleId: "mode.intent.sourceWrite",
      intentGrantScopes: ["source_files"],
      optionsPolicy: "no-always-allow",
      intentGrantTargetPaths: [target],
    });

    const granted = evaluateExternalPermission({
      mode: "build",
      governanceMode: "intent",
      toolName: "edit_file",
      input: { FilePath: target },
      kind: "edit",
      workingDirectory: workspace,
      workspaceRoot: workspace,
      experimentsDirectory: experiments,
      intentGrants: [{ scope: "source_files", targetPaths: [join(workspace, "src")] }],
    });
    expect(granted).toMatchObject({ outcome: "allow", ruleId: "mode.intent.grant.sourceFiles" });

    const crossBoundaryCommand = evaluateExternalPermission({
      mode: "build",
      governanceMode: "intent",
      toolName: "run_command",
      input: { CommandLine: "npm test" },
      kind: "execute",
      workingDirectory: workspace,
      workspaceRoot: workspace,
      experimentsDirectory: experiments,
    });
    expect(crossBoundaryCommand).toMatchObject({
      outcome: "ask",
      ruleId: "mode.intent.crossBoundaryCommand",
      intentGrantScopes: ["experiment_exec"],
    });

    const grantedCommand = evaluateExternalPermission({
      mode: "build",
      governanceMode: "intent",
      toolName: "run_command",
      input: { CommandLine: "npm test" },
      kind: "execute",
      workingDirectory: workspace,
      workspaceRoot: workspace,
      experimentsDirectory: experiments,
      intentGrants: [{ scope: "experiment_exec" }],
    });
    expect(grantedCommand).toMatchObject({
      outcome: "allow",
      ruleId: "mode.intent.grant.experimentExec",
    });
  });

  it("Intent never exempts a dangerous command even with active intent grants", () => {
    const { workspace, experiments } = fixture();
    const dangerous = evaluateExternalPermission({
      mode: "build",
      governanceMode: "intent",
      toolName: "run_command",
      input: { CommandLine: "rm -rf /" },
      kind: "execute",
      workingDirectory: workspace,
      workspaceRoot: workspace,
      experimentsDirectory: experiments,
      intentGrants: [{ scope: "experiment_exec" }, { scope: "implementation" }],
      bashDialect: "posix",
    });
    expect(dangerous).toMatchObject({
      outcome: "ask",
      approvalMode: "user-once",
      optionsPolicy: "no-always-allow",
      skipHooks: true,
    });
  });

  it("keeps dangerous-command user-once approval in every mode including Native YOLO", () => {
    const { workspace } = fixture();
    for (const mode of ["build", "guarded", "yolo"] as const) {
      const result = evaluateExternalPermission({
        mode,
        governanceMode: "native",
        toolName: "run_command",
        input: { CommandLine: "rm -rf /" },
        kind: "execute",
        workingDirectory: workspace,
        workspaceRoot: workspace,
        bashDialect: "posix",
      });
      expect(result, mode).toMatchObject({
        outcome: "ask",
        approvalMode: "user-once",
        optionsPolicy: "no-always-allow",
        skipHooks: true,
      });
    }
  });

  it("rejects traversal paths against a narrowed IntentGrant targetPaths", () => {
    const { workspace, experiments } = fixture();
    const result = evaluateExternalPermission({
      mode: "build",
      governanceMode: "intent",
      toolName: "write_file",
      input: { FilePath: join(workspace, "src", "..", "outside.txt"), Content: "x" },
      kind: "write",
      workingDirectory: workspace,
      workspaceRoot: workspace,
      experimentsDirectory: experiments,
      intentGrants: [{ scope: "source_files", targetPaths: [join(workspace, "src")] }],
    });
    expect(result).toMatchObject({
      outcome: "ask",
      ruleId: "mode.intent.sourceWrite",
    });
  });
});
