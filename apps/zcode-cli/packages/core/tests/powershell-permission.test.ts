import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ExecutionShellSelection } from "@zcode/contracts";
import {
  analyzePowerShellCommand,
  isPowerShellReadOnlyCommand,
} from "../src/tool/handlers/powershell/readonly.js";
import { matchPowerShellDangerousCommand } from "../src/tool/handlers/powershell/dangerous.js";
import { matchDangerousCommand } from "../src/tool/handlers/guarded/command.js";
import {
  assessBashCommandReadOnly,
  isBashReadOnlyCommand,
} from "../src/tool/handlers/bash-semantics.js";
import { isBashInputReadOnly, resolveBashPermissionCapability } from "../src/tool/handlers/bash.js";
import { setCmdReadonlyHostForTest } from "../src/tool/handlers/bash-cmd-readonly-policy.js";
import { evaluateExternalPermission } from "../src/runtime/helpers/external-permission.js";

const roots: string[] = [];
afterEach(() => {
  setCmdReadonlyHostForTest(undefined);
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

function tempWorkspace(): string {
  const root = mkdtempSync(join(tmpdir(), "zcode-ps-perm-"));
  roots.push(root);
  return root;
}

const CMD_SELECTION: ExecutionShellSelection = {
  dialect: "cmd",
  display: { name: "CMD" },
  path: String.raw`C:\Windows\System32\cmd.exe`,
  source: "user-config",
};

function mockWindowsCmdHost(workingDirectory: string): void {
  setCmdReadonlyHostForTest({
    platform: "win32",
    env: {
      PATH: String.raw`C:\Windows\System32;C:\Windows`,
      SystemRoot: String.raw`C:\Windows`,
    },
    realpath: (p) => {
      const known = [
        String.raw`C:\Windows`,
        String.raw`C:\Windows\System32`,
        String.raw`C:\Windows\System32\cmd.exe`,
        workingDirectory,
      ];
      return known.find((item) => item.toLowerCase() === p.toLowerCase());
    },
  });
}

describe("PowerShell read-only pure classifier (fail-closed, no process spawned)", () => {
  const nonReadOnlyCases: Array<{ command: string; kind?: string; label: string }> = [
    // 两条真实绕过：bash 把 \; 当转义分号导致整条只按 ls 判只读；PowerShell 下 \ 是普通字符、; 分隔语句。
    {
      label: "backslash-semicolon bypass with Remove-Item",
      command: String.raw`ls .\; Remove-Item -Recurse src`,
      kind: "delete",
    },
    {
      label: "backslash-pipe bypass with Remove-Item",
      command: String.raw`echo a\| Remove-Item -Recurse src`,
      kind: "delete",
    },
    {
      label: "method invocation after subexpression",
      command: "(Get-Item src).Delete()",
      kind: "script",
    },
    {
      label: "spaced method invocation after subexpression",
      command: "(Get-Item src) . Delete()",
      kind: "script",
    },
    { label: "alias % script block shorthand", command: "gci | % Delete", kind: "script" },
    {
      label: "ForEach-Object explicitly excluded from whitelist",
      command: "gci | ForEach-Object Name",
      kind: "script",
    },
    {
      label: "subexpression inside double quotes",
      command: 'echo "a$(Remove-Item x)"',
      kind: "script",
    },
    { label: "variable inside double quotes", command: 'echo "$HOME"', kind: "script" },
    { label: "output redirection", command: "gci > out.txt", kind: "write" },
    { label: "append redirection", command: "Get-Content a.txt >> b.txt", kind: "write" },
    { label: "input redirection", command: "Get-Content < in.txt", kind: "unsupported_syntax" },
    {
      label: "backtick escape outside quotes",
      command: "Get-ChildItem `n C:\\",
      kind: "unsupported_syntax",
    },
    {
      label: "backtick inside command name",
      command: "Remove-`Item single.txt",
      kind: "unsupported_syntax",
    },
    {
      label: "backtick inside double quotes",
      command: 'Write-Output "a`nb"',
      kind: "unsupported_syntax",
    },
    { label: "stop-parsing token --%", command: "echo --% hello", kind: "unsupported_syntax" },
    { label: "curly double quotes", command: "Get-ChildItem “src”", kind: "unsupported_syntax" },
    {
      label: "curly single quotes inside string literal",
      command: "Get-ChildItem ‘src’",
      kind: "unsupported_syntax",
    },
    {
      label: "em-dash even inside single quotes",
      command: "Get-ChildItem 'src—test'",
      kind: "unsupported_syntax",
    },
    {
      label: "en-dash parameter dash",
      command: "Get-ChildItem –Path src",
      kind: "unsupported_syntax",
    },
    {
      label: "horizontal bar dash",
      command: "Get-ChildItem ―Path src",
      kind: "unsupported_syntax",
    },
    { label: "ampersand call operator", command: "& .\\tool.ps1", kind: "script" },
    { label: "and-and operator", command: "Get-Date && Get-Location", kind: "script" },
    { label: "or-or operator", command: "Get-Date || Get-Location", kind: "unsupported_syntax" },
    { label: "hashtable literal", command: "Write-Output @{a=1}", kind: "unsupported_syntax" },
    { label: "array subexpression", command: "Write-Output @(1, 2)", kind: "unsupported_syntax" },
    {
      label: ".NET static type syntax",
      command: "[System.IO.File]::ReadAllText('a.txt')",
      kind: "script",
    },
    { label: "comment syntax", command: "Get-Date # comment", kind: "unsupported_syntax" },
    { label: "unclosed single quote", command: "Get-Content 'abc" },
    { label: "unclosed double quote", command: 'Get-Content "abc' },
    { label: "unbalanced open paren", command: "Get-ChildItem (Get-Location" },
    {
      label: "multi-statement inside subexpression",
      command: "Get-ChildItem -Path (Get-Date; Get-Location)",
    },
    { label: "Set-Content write cmdlet", command: "Set-Content out.txt hi", kind: "write" },
    { label: "Out-File write cmdlet", command: "Out-File out.txt", kind: "write" },
    { label: "New-Item write cmdlet", command: "New-Item foo.txt", kind: "write" },
    {
      label: "Set-Location / cd is not read-only whitelist",
      command: "cd src",
      kind: "unknown_command",
    },
    {
      label: "Remove-Item alone is non-read-only",
      command: "Remove-Item single.txt",
      kind: "delete",
    },
    {
      label: "local workspace executable",
      command: ".\\node_modules\\.bin\\tsc --version",
      kind: "unknown_command",
    },
    { label: "ps1 script invocation by name", command: "build.ps1", kind: "script" },
    { label: "npm install", command: "npm install zod", kind: "install" },
    { label: "git commit", command: "git commit -m x", kind: "write" },
    { label: "git clean", command: "git clean -fd", kind: "delete" },
    {
      label: "script with non-read-only second statement",
      command: "Get-Date; npm install",
      kind: "install",
    },
    {
      label: "Where-Object scriptblock syntax is not property comparison",
      command: "gci | Where-Object Foo",
      kind: "unsupported_syntax",
    },
    {
      label: "unlisted Verb-Noun cmdlet Get-Process is not in whitelist",
      command: "Get-Process | ft",
      kind: "unknown_command",
    },
  ];

  it.each(nonReadOnlyCases)("$label → non-read-only with confirmReason", ({ command, kind }) => {
    const assessment = analyzePowerShellCommand(command, {
      workingDirectory: tempWorkspace(),
    });
    expect(assessment.readOnly, command).toBe(false);
    expect(assessment.confirmReason, command).toBeDefined();
    if (kind) expect(assessment.confirmReason?.kind, command).toBe(kind);
    expect(isPowerShellReadOnlyCommand(command)).toBe(false);
  });

  const readOnlyCases: Array<{ command: string; label: string }> = [
    {
      label: "real agy workspace inspection pipeline from production DB",
      command:
        "Get-ChildItem -Path (Get-Location) -Force -Recurse -Depth 2 | Select-Object Mode, Length, LastWriteTime, FullName | Format-Table -AutoSize",
    },
    { label: "Get-ChildItem -Force", command: "Get-ChildItem -Force" },
    { label: "alias gci", command: "gci" },
    { label: "alias ls", command: "ls" },
    { label: "alias dir", command: "dir" },
    { label: "Get-Content relative file", command: "Get-Content .\\package.json" },
    { label: "alias gc", command: "gc package.json" },
    { label: "alias cat", command: "cat package.json" },
    { label: "alias type", command: "type package.json" },
    { label: "Get-Item", command: "Get-Item .\\package.json" },
    { label: "alias gi", command: "gi package.json" },
    { label: "Get-Location", command: "Get-Location" },
    { label: "alias gl", command: "gl" },
    { label: "alias pwd", command: "pwd" },
    { label: "Get-Date", command: "Get-Date" },
    { label: "Test-Path", command: "Test-Path .\\package.json" },
    { label: "Resolve-Path", command: "Resolve-Path ." },
    {
      label: "Select-String with double-quoted pattern",
      command: 'Select-String -Pattern "foo" -Path .\\README.md',
    },
    { label: "alias sls", command: "sls foo README.md" },
    { label: "Select-Object", command: "Get-ChildItem | Select-Object Name, Length" },
    { label: "alias select", command: "Get-ChildItem | select Name" },
    {
      label: "Where-Object property comparison",
      command: "Get-ChildItem | Where-Object Length -gt 10",
    },
    { label: "alias where property comparison", command: "Get-ChildItem | where Name -eq a.txt" },
    { label: "alias ? property comparison", command: "gci | ? Length -gt 10" },
    { label: "Sort-Object", command: "Get-ChildItem | Sort-Object Name" },
    { label: "Measure-Object", command: "Get-ChildItem | Measure-Object" },
    { label: "Format-Table", command: "Get-ChildItem | ft" },
    {
      label: "Format-Table alias with -AutoSize",
      command: "Get-ChildItem | Format-Table -AutoSize",
    },
    { label: "Format-List", command: "Get-Item .\\package.json | Format-List" },
    { label: "Out-String", command: "Get-ChildItem | Out-String" },
    { label: "Write-Output with plain text", command: 'Write-Output "hello world"' },
    {
      label: "single-quoted string keeps $ ; | ( ) literally",
      command: "Write-Output 'a; $x | b (c) > d'",
    },
    { label: "echo alias", command: "echo hello" },
    { label: "write alias", command: "write hello" },
    {
      label: "pure read-only multi-statement separated by semicolon",
      command: "Get-Location; Get-Date",
    },
    {
      label: "pure read-only multi-statement separated by newline",
      command: "Get-Location\nGet-Date",
    },
    { label: "standalone parenthesized read-only pipeline", command: "(Get-Location)" },
    {
      label: "Chinese path characters are allowed",
      command: "Get-ChildItem -Path .\\中文目录\\子目录 -Filter *.ts",
    },
    { label: "external git status", command: "git status" },
    { label: "external git log", command: "git log --oneline -n 5" },
    { label: "external rg search", command: "rg -n foo src" },
    { label: "external node -v", command: "node -v" },
    { label: "external node --version", command: "node --version" },
  ];

  it.each(readOnlyCases)("$label → read-only", ({ command }) => {
    const workspace = tempWorkspace();
    const assessment = analyzePowerShellCommand(command, {
      workingDirectory: workspace,
      workspaceRoot: workspace,
    });
    expect(assessment, command).toEqual({ readOnly: true });
    expect(isPowerShellReadOnlyCommand(command, { workingDirectory: workspace }), command).toBe(
      true,
    );
  });
});

describe("PowerShell dangerous command matcher (aligned with Guarded rm semantics)", () => {
  const matchedCases: Array<{ command: string; ruleId?: string }> = [
    {
      command: "Remove-Item -Recurse -Force C:\\work\\build",
      ruleId: "safety.bash.remove-critical-path",
    },
    { command: "Remove-Item -r src", ruleId: "safety.bash.remove-critical-path" },
    { command: "Remove-Item -re src", ruleId: "safety.bash.remove-critical-path" },
    { command: "Remove-Item -rec src", ruleId: "safety.bash.remove-critical-path" },
    { command: "Remove-Item --recurse src", ruleId: "safety.bash.remove-critical-path" },
    { command: "rm -rf node_modules", ruleId: "safety.bash.remove-critical-path" },
    { command: "rm -fr node_modules", ruleId: "safety.bash.remove-critical-path" },
    { command: "ri -Recurse .\\dist", ruleId: "safety.bash.remove-critical-path" },
    { command: "rd -r dist", ruleId: "safety.bash.remove-critical-path" },
    { command: "rmdir -r dist", ruleId: "safety.bash.remove-critical-path" },
    { command: "erase *.tmp", ruleId: "safety.bash.remove-critical-path" },
    { command: "del *.log", ruleId: "safety.bash.remove-critical-path" },
    { command: "Remove-Item a.txt b.txt", ruleId: "safety.bash.remove-critical-path" },
    { command: "Remove-Item a.txt,b.txt", ruleId: "safety.bash.remove-critical-path" },
    { command: "Get-ChildItem *.log | Remove-Item", ruleId: "safety.bash.remove-critical-path" },
    { command: "Get-ChildItem | Remove-Item -Force", ruleId: "safety.bash.remove-critical-path" },
    {
      command: String.raw`ls .\; Remove-Item -Recurse src`,
      ruleId: "safety.bash.remove-critical-path",
    },
    { command: String.raw`robocopy C:\src C:\dst /MIR`, ruleId: "safety.bash.robocopy-delete" },
    { command: String.raw`robocopy C:\src C:\dst /PURGE`, ruleId: "safety.bash.robocopy-delete" },
    { command: "git reset --hard HEAD~1" },
    { command: "git clean -fd" },
    // 词法器曾把下面这些写法之后的语句整段丢掉或吞进字符串，递归删除因此漏判。
    { command: "Get-ChildItem C#\\demo; Remove-Item -Recurse -Force .\\build" },
    { command: "echo a#; Remove-Item -Recurse -Force src" },
    { command: "ls <# note #>; Remove-Item -Recurse -Force src" },
    { command: "<#\nit's a note\n#>\nRemove-Item -Recurse -Force src" },
    { command: "Set-Content a.txt -Value @'\nIt's done\n'@\nRemove-Item -Recurse -Force src" },
    { command: 'Set-Content a.txt -Value @"\nsay "hi\n"@\nRemove-Item -Recurse -Force src' },
    { command: "cmd --% /c dir | Remove-Item -Recurse -Force" },
    { command: "echo a--%; Remove-Item -Recurse -Force src" },
  ];

  it.each(matchedCases)("$command → matched dangerous", ({ command, ruleId }) => {
    const viaFacade = matchDangerousCommand(command, "powershell");
    const direct = matchPowerShellDangerousCommand(command);
    expect(viaFacade).toEqual(direct);
    expect(direct.status, command).toBe("matched");
    if (direct.status === "matched") {
      if (ruleId) expect(direct.ruleId).toBe(ruleId);
      expect(command.slice(direct.start, direct.end).length).toBeGreaterThan(0);
    }
  });

  const notMatchedCases: Array<{ command: string }> = [
    { command: "Remove-Item single.txt" },
    { command: "Remove-Item -Force single.txt" },
    { command: "rm single.txt" },
    { command: "del single.txt" },
    { command: "Remove-Item -Recurse:$false single.txt" },
    { command: "Remove-Item -Recurse:$false C:\\a" },
    { command: String.raw`robocopy C:\src C:\dst /E` },
    { command: String.raw`robocopy C:\src C:\dst /MIR /L` },
    { command: "git status" },
    { command: "Get-ChildItem -Force" },
    { command: "ls # Remove-Item -Recurse src" },
    { command: "echo @'\nRemove-Item -Recurse src\n'@" },
  ];

  it.each(notMatchedCases)("$command → NOT matched as dangerous", ({ command }) => {
    expect(matchPowerShellDangerousCommand(command).status, command).not.toBe("matched");
    expect(matchDangerousCommand(command, "powershell").status, command).not.toBe("matched");
  });
});

describe("External permission arbitration honors commandShell over bashDialect", () => {
  it("POSIX bash misclassifies backslash-pipe as read-only, while commandShell=powershell asks in Intent", () => {
    const workspace = tempWorkspace();
    const command = String.raw`echo a\| Remove-Item -Recurse src`;
    // 根因复现证据：POSIX bash 解析器确实把整条误判为只读（\| 被当成字面管道字符）。
    expect(isBashReadOnlyCommand(command)).toBe(true);

    const baseInput = {
      mode: "yolo" as const,
      governanceMode: "intent" as const,
      toolName: "run_command",
      kind: "execute",
      workingDirectory: workspace,
      workspaceRoot: workspace,
      // 即使 Zeno 会话 shellDialect 是 posix，执行器声明 commandShell=powershell 也必须优先。
      bashDialect: "posix" as const,
    };
    const posixEval = evaluateExternalPermission({
      ...baseInput,
      commandShell: "posix",
      input: { CommandLine: command },
    });
    expect(posixEval.outcome).toBe("allow");
    expect(posixEval.ruleId).toBe("mode.intent.readOnly");

    const psEval = evaluateExternalPermission({
      ...baseInput,
      commandShell: "powershell",
      input: { CommandLine: command, toolSummary: "清理临时目录并验证" },
    });
    expect(psEval).toMatchObject({
      outcome: "ask",
      ruleId: "mode.intent.commandRun",
      optionsPolicy: "command-run-turn-allow",
      approvalMode: "user-once",
      intentCommandRun: {
        command,
        dangerous: true,
        executionMode: "yolo",
        description: "清理临时目录并验证",
        descriptionSource: "tool_summary",
      },
    });
    expect(psEval.intentCommandRun?.confirmReason?.kind).toBeTruthy();
  });

  it("Intent allows real read-only PowerShell commands without asking and blocks bypass in all execution modes", () => {
    const workspace = tempWorkspace();
    for (const mode of ["build", "guarded", "yolo"] as const) {
      const readOnly = evaluateExternalPermission({
        mode,
        governanceMode: "intent",
        commandShell: "powershell",
        toolName: "run_command",
        kind: "execute",
        input: { CommandLine: "Get-ChildItem -Force" },
        workingDirectory: workspace,
        workspaceRoot: workspace,
      });
      expect(readOnly, mode).toMatchObject({ outcome: "allow", ruleId: "mode.intent.readOnly" });

      const bypass = evaluateExternalPermission({
        mode,
        governanceMode: "intent",
        commandShell: "powershell",
        toolName: "run_command",
        kind: "execute",
        input: { CommandLine: String.raw`ls .\; Remove-Item -Recurse src` },
        workingDirectory: workspace,
        workspaceRoot: workspace,
      });
      expect(bypass, mode).toMatchObject({
        outcome: "ask",
        ruleId: "mode.intent.commandRun",
        optionsPolicy: "command-run-turn-allow",
      });
      expect(bypass.intentCommandRun?.confirmReason).toBeDefined();
    }
  });

  it("prefers input description over toolSummary and omits descriptionSource when description exists", () => {
    const workspace = tempWorkspace();
    const result = evaluateExternalPermission({
      mode: "build",
      governanceMode: "intent",
      commandShell: "powershell",
      toolName: "run_command",
      kind: "execute",
      input: {
        CommandLine: "npm test",
        description: "运行单元测试（模型显式描述）",
        toolSummary: "Model summary text",
      },
      workingDirectory: workspace,
      workspaceRoot: workspace,
    });
    expect(result.intentCommandRun?.description).toBe("运行单元测试（模型显式描述）");
    expect(result.intentCommandRun).not.toHaveProperty("descriptionSource");
  });

  it("Guarded confirms only dangerous PowerShell commands after turn grant and in Native Guarded", () => {
    const workspace = tempWorkspace();
    // Intent 已获本轮授权（intentCommandRunAuthorized: true）：Guarded 只确认危险项。
    const intentSingleFile = evaluateExternalPermission({
      mode: "guarded",
      governanceMode: "intent",
      commandShell: "powershell",
      intentCommandRunAuthorized: true,
      toolName: "run_command",
      kind: "execute",
      input: { CommandLine: "Remove-Item single.txt" },
      workingDirectory: workspace,
      workspaceRoot: workspace,
    });
    expect(intentSingleFile).toMatchObject({
      outcome: "allow",
      ruleId: "mode.guarded",
      reasonCode: "intentCommandRunAuthorized",
    });

    const intentRecursive = evaluateExternalPermission({
      mode: "guarded",
      governanceMode: "intent",
      commandShell: "powershell",
      intentCommandRunAuthorized: true,
      toolName: "run_command",
      kind: "execute",
      input: { CommandLine: "Remove-Item -Recurse src" },
      workingDirectory: workspace,
      workspaceRoot: workspace,
    });
    expect(intentRecursive).toMatchObject({
      outcome: "ask",
      ruleId: "safety.bash.remove-critical-path",
      reasonCode: "dangerousCommand",
      approvalMode: "user-once",
      optionsPolicy: "no-always-allow",
    });

    // Guarded 模式本身（Native）：递归删除 ask、单文件删除直接放行（不命中危险规则）。
    for (const governanceMode of ["native", "intent"] as const) {
      const granted = governanceMode === "native" ? {} : { intentCommandRunAuthorized: true };
      const nativeRecursive = evaluateExternalPermission({
        mode: "guarded",
        governanceMode,
        commandShell: "powershell",
        ...granted,
        toolName: "run_command",
        kind: "execute",
        input: { CommandLine: "Remove-Item -Recurse src" },
        workingDirectory: workspace,
        workspaceRoot: workspace,
      });
      expect(nativeRecursive.outcome, governanceMode).toBe("ask");
      expect(nativeRecursive.ruleId).toBe("safety.bash.remove-critical-path");

      const nativeSingle = evaluateExternalPermission({
        mode: "guarded",
        governanceMode,
        commandShell: "powershell",
        ...granted,
        toolName: "run_command",
        kind: "execute",
        input: { CommandLine: "Remove-Item single.txt" },
        workingDirectory: workspace,
        workspaceRoot: workspace,
      });
      expect(nativeSingle).toMatchObject({ outcome: "allow", ruleId: "mode.guarded" });
    }

    // Intent 未获本轮授权时，单文件删除虽非危险但仍非只读，必须弹 commandRun 确认。
    const intentFirstSingle = evaluateExternalPermission({
      mode: "guarded",
      governanceMode: "intent",
      commandShell: "powershell",
      toolName: "run_command",
      kind: "execute",
      input: { CommandLine: "Remove-Item single.txt" },
      workingDirectory: workspace,
      workspaceRoot: workspace,
    });
    expect(intentFirstSingle).toMatchObject({
      outcome: "ask",
      ruleId: "mode.intent.commandRun",
      intentCommandRun: { dangerous: false },
    });
  });

  it("keeps confirmReason kinds from the exact same parse as the readOnly boolean", () => {
    const samples = [
      "Remove-Item foo.txt",
      "Set-Content a.txt b",
      "npm install foo",
      "powershell -File a.ps1",
      "some-unknown-cmd --flag",
      "Get-Date > x.txt",
    ];
    for (const command of samples) {
      const assessment = analyzePowerShellCommand(command);
      expect(assessment.readOnly).toBe(false);
      expect(assessment.confirmReason).toBeDefined();
    }
    // POSIX 同源单次解析
    expect(assessBashCommandReadOnly("npm install zod")).toEqual({
      readOnly: false,
      confirmReason: { kind: "install", segment: "npm install" },
    });
    expect(assessBashCommandReadOnly("echo hi > out.txt")).toEqual({
      readOnly: false,
      confirmReason: { kind: "write", segment: ">" },
    });
  });
});

describe("Native CMD shell same-source fail-closed (item 4)", () => {
  it("does not apply bash backslash escaping when shell selection is cmd", () => {
    const workspace = tempWorkspace();
    mockWindowsCmdHost(workspace);
    const bypass = String.raw`dir .\& del /q important.txt`;
    // bash 把 \& 当字面 &，dir 无危险参数 → bash 误判只读；CMD 下 & 是命令连接符，会执行后面的 del！
    expect(isBashReadOnlyCommand(bypass)).toBe(true);
    const context = { bashShellSelection: CMD_SELECTION, workingDirectory: workspace };
    expect(isBashInputReadOnly({ command: bypass }, context)).toBe(false);
    expect(isBashInputReadOnly({ command: "dir /b" }, context)).toBe(true);
    expect(resolveBashPermissionCapability({ command: bypass }, context)?.readOnly).not.toBe(true);
    expect(resolveBashPermissionCapability({ command: "dir /b" }, context)).toMatchObject({
      readOnly: true,
    });
  });

  it("fails closed on Windows when bashShellSelection is missing (execution may fall back to ComSpec cmd.exe)", () => {
    const bypass = String.raw`dir .\& del /q important.txt`;
    expect(isBashReadOnlyCommand(bypass)).toBe(true);
    // 无论当前测试宿主机平台，Windows 分支逻辑直接通过显式缺省 selection + 权限入口校验：
    // 在 win32 上必须返回非只读 capability（undefined）；非 win32 平台保持原 POSIX 语义。
    const capability = resolveBashPermissionCapability({ command: "ls -la" });
    if (process.platform === "win32") {
      expect(capability).toBeUndefined();
      expect(resolveBashPermissionCapability({ command: bypass })).toBeUndefined();
    } else {
      expect(capability).toMatchObject({ readOnly: true });
    }
  });
});
