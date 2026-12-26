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
  const genUi = join(root, "data", ".zcode", "v2", "visualizations", "a".repeat(64));
  mkdirSync(join(workspace, "src"), { recursive: true });
  mkdirSync(experiments, { recursive: true });
  mkdirSync(genUi, { recursive: true });
  return { root, workspace, experiments, genUi };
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

  it("Intent allows read-only operations and writes inside the session Gen UI directory only", () => {
    const { workspace, experiments, genUi } = fixture();
    const read = evaluateExternalPermission({
      mode: "build",
      governanceMode: "intent",
      toolName: "read_file",
      input: { FilePath: join(workspace, "src", "a.ts") },
      kind: "read",
      workingDirectory: workspace,
      workspaceRoot: workspace,
    });
    expect(read).toMatchObject({ outcome: "allow", ruleId: "mode.intent.readOnly" });

    const genUiWrite = evaluateExternalPermission({
      mode: "build",
      governanceMode: "intent",
      toolName: "write_file",
      input: { FilePath: join(genUi, "prototype.html") },
      kind: "write",
      workingDirectory: workspace,
      workspaceRoot: workspace,
      genUiOutputDirectory: genUi,
    });
    expect(genUiWrite).toMatchObject({
      outcome: "allow",
      ruleId: "mode.intent.genUiWrite",
    });

    // 外部实验目录已移除：历史遗留目录内的写入不再免审批，直接 deny。
    const legacyExperimentWrite = evaluateExternalPermission({
      mode: "build",
      governanceMode: "intent",
      toolName: "write_file",
      input: { FilePath: join(experiments, "prototype.py") },
      kind: "write",
      workingDirectory: workspace,
      workspaceRoot: workspace,
    });
    expect(legacyExperimentWrite).toMatchObject({
      outcome: "deny",
      ruleId: "mode.intent.directProjectMutationDenied",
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
    });
    expect(denied).toMatchObject({
      outcome: "deny",
      ruleId: "mode.intent.directProjectMutationDenied",
      reasonCode: "intentDirectProjectMutationDenied",
    });
    expect(denied.reason).toContain("Gen UI output directory");

    const crossBoundaryCommand = evaluateExternalPermission({
      mode: "build",
      governanceMode: "intent",
      toolName: "run_command",
      input: { CommandLine: "npm test" },
      kind: "execute",
      workingDirectory: workspace,
      workspaceRoot: workspace,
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
      input: { FilePath: join(workspace, "src", "..", "outside.ts"), Content: "x" },
      kind: "write",
      workingDirectory: workspace,
      workspaceRoot: workspace,
    });
    expect(result).toMatchObject({
      outcome: "deny",
      ruleId: "mode.intent.directProjectMutationDenied",
    });
  });

  it("preapproves writes inside genUiOutputDirectory in Native + Build mode while keeping subagent blocked", () => {
    const { workspace, genUi } = fixture();
    const allowed = evaluateExternalPermission({
      mode: "build",
      governanceMode: "native",
      toolName: "write_file",
      input: { FilePath: join(genUi, "demo.html"), Content: "<div>ok</div>" },
      kind: "write",
      workingDirectory: workspace,
      workspaceRoot: workspace,
      genUiOutputDirectory: genUi,
    });
    expect(allowed).toMatchObject({
      outcome: "allow",
      ruleId: "tool.genUiWrite.preapproved",
    });

    const subagent = evaluateExternalPermission({
      mode: "build",
      governanceMode: "native",
      toolName: "write_file",
      input: { FilePath: join(genUi, "demo.html"), Content: "<div>ok</div>" },
      kind: "write",
      workingDirectory: workspace,
      workspaceRoot: workspace,
      genUiOutputDirectory: genUi,
      runtimeScope: "subagent",
    });
    expect(subagent.outcome).toBe("ask");

    const projectFile = evaluateExternalPermission({
      mode: "build",
      governanceMode: "native",
      toolName: "write_file",
      input: { FilePath: join(workspace, "index.html"), Content: "<div>x</div>" },
      kind: "write",
      workingDirectory: workspace,
      workspaceRoot: workspace,
      genUiOutputDirectory: genUi,
    });
    expect(projectFile.outcome).toBe("ask");
  });

  it("allows pure file-mutation PowerShell/POSIX commands strictly inside gen-ui under Intent and fails closed otherwise", () => {
    const { workspace, experiments, genUi } = fixture();
    const allowedCommands: Array<{
      commandShell: "powershell" | "posix";
      command: string;
      expectedRule: string;
    }> = [
      {
        commandShell: "powershell",
        command: `New-Item -ItemType Directory -Force -Path '${genUi}'`,
        expectedRule: "mode.intent.genUiShellWrite",
      },
      {
        commandShell: "powershell",
        command: `Set-Content -Path '${join(genUi, "demo.html")}' -Value '<div>ok</div>'`,
        expectedRule: "mode.intent.genUiShellWrite",
      },
      {
        commandShell: "powershell",
        command: `Write-Output 'hello' | Set-Content -Path '${join(genUi, "note.txt")}'`,
        expectedRule: "mode.intent.genUiShellWrite",
      },
      {
        commandShell: "powershell",
        command: `Remove-Item -Force '${join(genUi, "tmp.txt")}'`,
        expectedRule: "mode.intent.genUiShellWrite",
      },
      {
        commandShell: "powershell",
        command: `Copy-Item '${join(workspace, "README.md")}' '${join(genUi, "README.md")}'`,
        expectedRule: "mode.intent.genUiShellWrite",
      },
      {
        commandShell: "powershell",
        command: `Move-Item '${join(genUi, "a.txt")}' '${join(genUi, "b.txt")}'`,
        expectedRule: "mode.intent.genUiShellWrite",
      },
      {
        commandShell: "posix",
        command: `mkdir -p "${genUi}" && echo hi > "${join(genUi, "a.txt")}"`,
        expectedRule: "mode.intent.genUiShellWrite",
      },
      {
        commandShell: "posix",
        command: `rm -f "${join(genUi, "old.html")}"`,
        expectedRule: "mode.intent.genUiShellWrite",
      },
    ];
    for (const item of allowedCommands) {
      const res = evaluateExternalPermission({
        mode: "yolo",
        governanceMode: "intent",
        toolName: "run_command",
        input: { CommandLine: item.command },
        kind: "execute",
        commandShell: item.commandShell,
        workingDirectory: workspace,
        workspaceRoot: workspace,
        genUiOutputDirectory: genUi,
      });
      expect(res, item.command).toMatchObject({
        outcome: "allow",
        ruleId: item.expectedRule,
      });
    }

    const blockedCommands: Array<{ commandShell: "powershell" | "posix"; command: string }> = [
      // 不能删除 Gen UI 目录自身
      { commandShell: "powershell", command: `Remove-Item -Recurse -Force '${genUi}'` },
      { commandShell: "posix", command: `rm -rf "${genUi}"` },
      // 不能把项目源码移入 Gen UI 目录（源路径必须也在目录内）
      {
        commandShell: "powershell",
        command: `Move-Item '${join(workspace, "src.ts")}' '${join(genUi, "src.ts")}'`,
      },
      {
        commandShell: "posix",
        command: `mv "${join(workspace, "src.ts")}" "${join(genUi, "src.ts")}"`,
      },
      // 外部实验目录已移除：对其的纯文件命令不再免审
      {
        commandShell: "powershell",
        command: `Set-Content -Path '${join(experiments, "note.txt")}' -Value 'x'`,
      },
      {
        commandShell: "posix",
        command: `echo hi > "${join(experiments, "a.txt")}"`,
      },
      // 目标越界到工作区
      {
        commandShell: "powershell",
        command: `Set-Content -Path '${join(workspace, "evil.ts")}' -Value 'x'`,
      },
      {
        commandShell: "posix",
        command: `mkdir -p "${experiments}" && echo x > "${join(workspace, "evil.ts")}"`,
      },
      // 脚本解释器一律保持确认弹窗
      {
        commandShell: "powershell",
        command: `node -e "console.log('${join(genUi, "demo.html").replaceAll("\\", "/")}')"`,
      },
      {
        commandShell: "posix",
        command: `python3 -c "print('${join(experiments, "a.py").replaceAll("\\", "/")}')"`,
      },
      // 命令替换 / 动态展开 / 未引号通配符 / cd 必须 fail-closed
      { commandShell: "posix", command: `echo $(whoami) > "${join(experiments, "a.txt")}"` },
      { commandShell: "posix", command: `rm ${experiments}/*` },
      { commandShell: "posix", command: `cd "${workspace}" && rm a.txt` },
    ];
    for (const item of blockedCommands) {
      const res = evaluateExternalPermission({
        mode: "yolo",
        governanceMode: "intent",
        toolName: "run_command",
        input: { CommandLine: item.command },
        kind: "execute",
        commandShell: item.commandShell,
        workingDirectory: workspace,
        workspaceRoot: workspace,
        genUiOutputDirectory: genUi,
      });
      expect(res.outcome, item.command).toBe("ask");
    }
  });
});
