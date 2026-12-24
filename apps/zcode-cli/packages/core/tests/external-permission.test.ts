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

  it("Intent denies out-of-bounds edits directly and asks once for the first non-read-only command", () => {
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
      outcome: "deny",
      ruleId: "mode.intent.directProjectMutationDenied",
      reasonCode: "intentDirectProjectMutationDenied",
    });
    expect(denied.reason).toContain("experiments directory");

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
      ruleId: "mode.intent.commandRun",
      reasonCode: "intentCommandRun",
      approvalMode: "user-once",
      optionsPolicy: "command-run-turn-allow",
      skipHooks: true,
      intentCommandRun: {
        command: "npm test",
        cwd: workspace,
        dangerous: false,
        executionMode: "build",
      },
    });

    // 本轮已授权：按执行策略裁决（YOLO 放行、Build 逐条询问）。
    const authorizedYolo = evaluateExternalPermission({
      mode: "yolo",
      governanceMode: "intent",
      toolName: "run_command",
      input: { CommandLine: "npm test" },
      kind: "execute",
      workingDirectory: workspace,
      workspaceRoot: workspace,
      experimentsDirectory: experiments,
      intentCommandRunAuthorized: true,
    });
    expect(authorizedYolo).toMatchObject({ outcome: "allow", ruleId: "mode.yolo" });
    const authorizedBuild = evaluateExternalPermission({
      mode: "build",
      governanceMode: "intent",
      toolName: "run_command",
      input: { CommandLine: "npm test" },
      kind: "execute",
      workingDirectory: workspace,
      workspaceRoot: workspace,
      experimentsDirectory: experiments,
      intentCommandRunAuthorized: true,
    });
    expect(authorizedBuild).toMatchObject({ outcome: "ask", ruleId: "mode.build.sideEffect" });
  });

  it("Intent flags dangerous first commands once and only re-confirms them under authorized Guarded", () => {
    const { workspace, experiments } = fixture();
    const firstDangerous = evaluateExternalPermission({
      mode: "guarded",
      governanceMode: "intent",
      toolName: "run_command",
      input: { CommandLine: "rm -rf /" },
      kind: "execute",
      workingDirectory: workspace,
      workspaceRoot: workspace,
      experimentsDirectory: experiments,
      bashDialect: "posix",
    });
    expect(firstDangerous).toMatchObject({
      outcome: "ask",
      ruleId: "mode.intent.commandRun",
      reasonCode: "intentCommandRun",
      approvalMode: "user-once",
      skipHooks: true,
      optionsPolicy: "command-run-turn-allow",
      intentCommandRun: { dangerous: true, executionMode: "guarded" },
    });

    const authorizedDangerous = evaluateExternalPermission({
      mode: "guarded",
      governanceMode: "intent",
      toolName: "run_command",
      input: { CommandLine: "rm -rf /" },
      kind: "execute",
      workingDirectory: workspace,
      workspaceRoot: workspace,
      experimentsDirectory: experiments,
      intentCommandRunAuthorized: true,
      bashDialect: "posix",
    });
    expect(authorizedDangerous).toMatchObject({
      outcome: "ask",
      ruleId: "safety.bash.remove-critical-path",
      reasonCode: "dangerousCommand",
      approvalMode: "user-once",
      skipHooks: true,
    });

    const authorizedYolo = evaluateExternalPermission({
      mode: "yolo",
      governanceMode: "intent",
      toolName: "run_command",
      input: { CommandLine: "rm -rf /" },
      kind: "execute",
      workingDirectory: workspace,
      workspaceRoot: workspace,
      experimentsDirectory: experiments,
      intentCommandRunAuthorized: true,
      bashDialect: "posix",
    });
    expect(authorizedYolo).toMatchObject({ outcome: "allow", ruleId: "mode.yolo" });
  });

  it("lets Native YOLO allow dangerous commands and keeps Guarded-only user-once", () => {
    const { workspace } = fixture();
    const yolo = evaluateExternalPermission({
      mode: "yolo",
      governanceMode: "native",
      toolName: "run_command",
      input: { CommandLine: "rm -rf /" },
      kind: "execute",
      workingDirectory: workspace,
      workspaceRoot: workspace,
      bashDialect: "posix",
    });
    expect(yolo).toMatchObject({ outcome: "allow", ruleId: "mode.yolo" });
    const guarded = evaluateExternalPermission({
      mode: "guarded",
      governanceMode: "native",
      toolName: "run_command",
      input: { CommandLine: "rm -rf /" },
      kind: "execute",
      workingDirectory: workspace,
      workspaceRoot: workspace,
      bashDialect: "posix",
    });
    expect(guarded).toMatchObject({
      outcome: "ask",
      approvalMode: "user-once",
      optionsPolicy: "no-always-allow",
      skipHooks: true,
      reasonCode: "dangerousCommand",
    });
    const build = evaluateExternalPermission({
      mode: "build",
      governanceMode: "native",
      toolName: "run_command",
      input: { CommandLine: "rm -rf /" },
      kind: "execute",
      workingDirectory: workspace,
      workspaceRoot: workspace,
      bashDialect: "posix",
    });
    expect(build).toMatchObject({ outcome: "ask", ruleId: "mode.build.sideEffect" });
    expect(build.approvalMode).toBeUndefined();
  });

  it("passes Bash description and risk_note from raw input into intentCommandRun context", () => {
    const { workspace } = fixture();
    const result = evaluateExternalPermission({
      mode: "build",
      governanceMode: "intent",
      toolName: "run_command",
      input: {
        CommandLine: "npm install",
        description: "安装项目依赖",
        risk_note: "会更新依赖目录与 lockfile。",
      },
      kind: "execute",
      workingDirectory: workspace,
      workspaceRoot: workspace,
      bashDialect: "posix",
    });
    expect(result.outcome).toBe("ask");
    expect(result.intentCommandRun).toMatchObject({
      command: "npm install",
      description: "安装项目依赖",
      riskNote: "会更新依赖目录与 lockfile。",
    });
  });

  it("rejects traversal paths outside allowed directories under Intent", () => {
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
    });
    expect(result).toMatchObject({
      outcome: "deny",
      ruleId: "mode.intent.directProjectMutationDenied",
    });
  });
});
