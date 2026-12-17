import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const scriptDir = dirname(fileURLToPath(import.meta.url));
const desktopDir = resolve(scriptDir, "..");
const workspaceDir = resolve(desktopDir, "../..");
const fixturePath = resolve(
  desktopDir,
  "test/fixtures/installer-nsh-smoke.nsi",
);
const installerNshPath = resolve(desktopDir, "build/installer.nsh");
const appBuilderLibDir = dirname(
  require.resolve("app-builder-lib/package.json"),
);
const { getBinFromUrl } = require(
  resolve(appBuilderLibDir, "out/binDownload.js"),
);

const NSIS_CHECKSUM =
  "VKMiizYdmNdJOWpRGz4trl4lD++BvYP2irAXpMilheUP0pc93iKlWAoP843Vlraj8YG19CVn0j+dCo/hURz9+Q==";
const NSIS_RESOURCES_CHECKSUM =
  "Dqd6g+2buwwvoG1Vyf6BHR1b+25QMmPcwZx40atOT57gH27rkjOei1L0JTldxZu4NFoEmW4kJgZ3DlSWVON3+Q==";

function normalizeWindowsPath(value) {
  return resolve(value).replaceAll("/", "\\").toLowerCase();
}

function readInstallerLog(logPath) {
  const content = readFileSync(logPath);
  if (content.length >= 2 && content[0] === 0xff && content[1] === 0xfe) {
    return content.subarray(2).toString("utf16le");
  }
  return content.toString("utf8");
}

function assertInstallerLog(logPath, mode, role = "outer") {
  if (!existsSync(logPath)) {
    throw new Error(`installer log was not created: ${logPath}`);
  }
  const log = readInstallerLog(logPath);
  for (const marker of [
    `installer-process-started role=${role}`,
    `installer-initialized mode=${mode}`,
    "install-started",
    "cleanup-started",
    "cleanup-completed",
    "extract-started",
    "extract-completed",
    "shortcuts-started",
    "shortcuts-completed",
    "install-finalization-started",
    "install-completed",
  ]) {
    if (!log.includes(marker)) {
      throw new Error(`installer log is missing ${marker}: ${log}`);
    }
  }
  if (!/\[pid=[1-9]\d*\]/.test(log)) {
    throw new Error(`installer log is missing a positive PID: ${log}`);
  }
}

function readShortcutProperty(shortcutPath, propertyName) {
  const propertyExpression = {
    arguments: "$shortcut.Arguments",
    targetPath: "$shortcut.TargetPath",
  }[propertyName];
  if (!propertyExpression) {
    throw new Error(`Unsupported shortcut property: ${propertyName}`);
  }

  const command = [
    "$shell = New-Object -ComObject WScript.Shell",
    "$shortcut = $shell.CreateShortcut($env:ZCODE_SHORTCUT_PATH)",
    `[Console]::Out.Write(${propertyExpression})`,
  ].join("; ");
  return execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", command],
    {
      encoding: "utf-8",
      env: { ...process.env, ZCODE_SHORTCUT_PATH: shortcutPath },
    },
  ).trim();
}

function compileFixture({
  makensisPath,
  nsisDir,
  nsisResourcesDir,
  outputPath,
  shortcutState,
  defaultLogPath,
  elevatedLogPath,
  forceElevatedInner = false,
  buildUninstaller = false,
  extraDefines = [],
}) {
  const args = [
    "/V2",
    "/INPUTCHARSET",
    "UTF8",
    ...(buildUninstaller ? ["/WX", "/DBUILD_UNINSTALLER"] : []),
    `/DNSIS_INCLUDE_DIR=${resolve(nsisDir, "Include")}`,
    `/DELECTRON_BUILDER_NSIS_INCLUDE_DIR=${resolve(appBuilderLibDir, "templates/nsis/include")}`,
    `/DNSIS_PLUGIN_DIR=${resolve(nsisResourcesDir, "plugins/x86-unicode")}`,
    `/DZCODE_INSTALLER_NSH=${installerNshPath}`,
    `/DZCODE_INSTALLER_PROCESS_HELPER=${resolve(desktopDir, `bundled-tools/win32-${process.arch}/runtime-host/zcode-installer-process-helper.exe`)}`,
    `/DFIXTURE_EXE=${process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe"}`,
    `/DOUTPUT_FILE=${outputPath}`,
    `/DDEFAULT_LOG_PATH=${defaultLogPath}`,
    `/DELEVATED_LOG_PATH=${elevatedLogPath}`,
    ...(forceElevatedInner ? ["/DFORCE_ELEVATED_INNER"] : []),
    ...(shortcutState !== "deleted" ? ["/DPRECREATE_SHORTCUTS"] : []),
    ...(shortcutState === "stale" ? ["/DSTALE_SHORTCUTS"] : []),
    ...extraDefines,
    fixturePath,
  ];
  execFileSync(makensisPath, args, {
    cwd: workspaceDir,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function runPowerShellJson(script, env = {}) {
  const stdout = execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `$ErrorActionPreference = 'Stop'\n${script}`,
    ],
    {
      encoding: "utf-8",
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    },
  ).trim();
  return stdout ? JSON.parse(stdout) : null;
}

function assertEqual(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(
      `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

function readSandboxFileAssocState(classesRoot) {
  const script = `
    $root = "Registry::HKEY_CURRENT_USER\\" + $env:ZFA_ROOT
    function Read-Ext($ext) {
      $p = "$root\\.$ext"
      $defaultVal = $null
      if (Test-Path $p) {
        $k = Get-Item $p
        $v = $k.GetValue("", $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
        if ($null -ne $v) { $defaultVal = [string]$v }
      }
      $owp = @()
      if (Test-Path "$p\\OpenWithProgids") {
        $owp = @((Get-Item "$p\\OpenWithProgids").GetValueNames())
      }
      return @{ default = $defaultVal; openWithProgids = $owp }
    }
    $progIdPath = "$root\\dev.zeno.installer-nsh-smoke.Office"
    $progIdExists = Test-Path $progIdPath
    $cmd = $null
    $friendly = $null
    if ($progIdExists) {
      if (Test-Path "$progIdPath\\shell\\open\\command") {
        $cmd = [string](Get-Item "$progIdPath\\shell\\open\\command").GetValue("", $null)
      }
      if (Test-Path "$progIdPath\\shell\\open") {
        $friendly = [string](Get-Item "$progIdPath\\shell\\open").GetValue("FriendlyAppName", $null)
      }
    }
    @{
      docx = Read-Ext "docx"
      xlsx = Read-Ext "xlsx"
      pptx = Read-Ext "pptx"
      pdf = Read-Ext "pdf"
      md = Read-Ext "md"
      html = Read-Ext "html"
      officeProgIdExists = $progIdExists
      officeCommand = $cmd
      officeFriendlyAppName = $friendly
    } | ConvertTo-Json -Depth 4 -Compress
  `;
  return runPowerShellJson(script, { ZFA_ROOT: classesRoot });
}

function runFileAssociationSmokeScenarios({
  makensisPath,
  nsisDir,
  nsisResourcesDir,
  tempRoot,
}) {
  const sandboxBase = "Software\\ZCodeInstallerSmoke";
  const userClasses = `${sandboxBase}\\FileAssocUserClasses`;
  const machineClasses = `${sandboxBase}\\FileAssocMachineClasses`;

  try {
    // 场景 1：每用户安装——修复 HKCU 脏 ZCode/Zeno 默认值、保留第三方默认与兄弟 OpenWithProgids、只写 OpenWithProgids。
    runPowerShellJson(
      `
      $root = "Registry::HKEY_CURRENT_USER\\${userClasses}"
      Remove-Item "Registry::HKEY_CURRENT_USER\\${sandboxBase}" -Recurse -Force -ErrorAction SilentlyContinue
      New-Item -Path "$root\\.docx\\OpenWithProgids" -Force | Out-Null
      Set-ItemProperty -Path "$root\\.docx" -Name "(default)" -Value "ZCode Office"
      $owpKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("${userClasses}\\.docx\\OpenWithProgids", $true)
      try {
        $owpKey.SetValue("WorkBuddy.doc", [byte[]]@(), [Microsoft.Win32.RegistryValueKind]::None)
      } finally {
        $owpKey.Close()
      }
      New-Item -Path "$root\\.xlsx" -Force | Out-Null
      Set-ItemProperty -Path "$root\\.xlsx" -Name "(default)" -Value "Zeno Office"
      New-Item -Path "$root\\.pdf" -Force | Out-Null
      Set-ItemProperty -Path "$root\\.pdf" -Name "(default)" -Value "KWPS.PDF.9"
      `,
    );

    const perUserInstaller = join(tempRoot, "file-assoc-user-installer.exe");
    const perUserInstallDir = join(tempRoot, "file-assoc-user-install");
    compileFixture({
      makensisPath,
      nsisDir,
      nsisResourcesDir,
      outputPath: perUserInstaller,
      shortcutState: "deleted",
      defaultLogPath: join(tempRoot, "file-assoc-user.log"),
      elevatedLogPath: join(tempRoot, "file-assoc-user-elevated.log"),
      extraDefines: [
        `/DZCODE_FILE_ASSOC_CLASSES_ROOT=${userClasses}`,
        `/DZCODE_FILE_ASSOC_HKCU_CLASSES_ROOT=${userClasses}`,
        "/DSKIP_SMOKE_REG_CLEANUP",
      ],
    });
    runFixture(perUserInstaller, perUserInstallDir);

    const userState = readSandboxFileAssocState(userClasses);
    assertEqual(
      userState.docx.default,
      null,
      "per-user .docx dirty ZCode Office should be cleared",
    );
    assertEqual(
      userState.xlsx.default,
      null,
      "per-user .xlsx dirty Zeno Office should be cleared",
    );
    assertEqual(
      userState.pdf.default,
      "KWPS.PDF.9",
      "per-user .pdf third-party default preserved",
    );
    assertEqual(
      userState.md.default,
      null,
      "per-user .md must not write default ProgID",
    );
    if (!userState.docx.openWithProgids.includes("WorkBuddy.doc")) {
      throw new Error(
        "per-user install removed sibling OpenWithProgids entry WorkBuddy.doc",
      );
    }
    if (
      !userState.docx.openWithProgids.includes(
        "dev.zeno.installer-nsh-smoke.Office",
      )
    ) {
      throw new Error("per-user install missing .docx OpenWithProgids entry");
    }
    if (
      !userState.pdf.openWithProgids.includes(
        "dev.zeno.installer-nsh-smoke.PDF",
      )
    ) {
      throw new Error("per-user install missing .pdf OpenWithProgids entry");
    }
    if (
      !userState.md.openWithProgids.includes(
        "dev.zeno.installer-nsh-smoke.Text",
      )
    ) {
      throw new Error("per-user install missing .md OpenWithProgids entry");
    }
    assertEqual(
      userState.officeProgIdExists,
      true,
      "per-user Office ProgID created",
    );
    assertEqual(
      userState.officeFriendlyAppName,
      "Zeno",
      "per-user Office FriendlyAppName",
    );
    assertEqual(
      normalizeWindowsPath(userState.officeCommand),
      normalizeWindowsPath(`"${join(perUserInstallDir, "Zeno.exe")}" "%1"`),
      "per-user Office shell open command",
    );

    // 场景 2：卸载清理——只删自家 OpenWithProgids 与 ProgID，并清理指向自家的悬空默认值，不碰兄弟和第三方。
    runPowerShellJson(
      `
      $root = "Registry::HKEY_CURRENT_USER\\${userClasses}"
      Set-ItemProperty -Path "$root\\.docx" -Name "(default)" -Value "dev.zeno.installer-nsh-smoke.Office"
      `,
    );
    const perUserUninstaller = join(
      tempRoot,
      "file-assoc-user-uninstaller.exe",
    );
    compileFixture({
      makensisPath,
      nsisDir,
      nsisResourcesDir,
      outputPath: perUserUninstaller,
      shortcutState: "deleted",
      defaultLogPath: join(tempRoot, "file-assoc-uninst.log"),
      elevatedLogPath: join(tempRoot, "file-assoc-uninst-elevated.log"),
      buildUninstaller: true,
      extraDefines: [
        `/DZCODE_FILE_ASSOC_CLASSES_ROOT=${userClasses}`,
        `/DZCODE_FILE_ASSOC_HKCU_CLASSES_ROOT=${userClasses}`,
        "/DSKIP_SMOKE_REG_CLEANUP",
      ],
    });
    runFixture(perUserUninstaller, join(tempRoot, "file-assoc-uninst-dir"));

    const afterUninstall = readSandboxFileAssocState(userClasses);
    assertEqual(
      afterUninstall.officeProgIdExists,
      false,
      "uninstall removed Office ProgID key",
    );
    assertEqual(
      afterUninstall.docx.default,
      null,
      "uninstall cleared dangling own .docx default",
    );
    assertEqual(
      afterUninstall.pdf.default,
      "KWPS.PDF.9",
      "uninstall preserved third-party .pdf default",
    );
    if (
      afterUninstall.docx.openWithProgids.includes(
        "dev.zeno.installer-nsh-smoke.Office",
      )
    ) {
      throw new Error("uninstall left own .docx OpenWithProgids entry behind");
    }
    if (!afterUninstall.docx.openWithProgids.includes("WorkBuddy.doc")) {
      throw new Error(
        "uninstall removed sibling OpenWithProgids entry WorkBuddy.doc",
      );
    }

    // 场景 3：模拟全用户（HKLM）安装——命中脏 ZCode/Zeno 默认值时优先恢复本机已存在的微软 Office ProgID，无候选则删除，同时清理 HKCU 脏值。
    runPowerShellJson(
      `
      $machine = "Registry::HKEY_CURRENT_USER\\${machineClasses}"
      $user = "Registry::HKEY_CURRENT_USER\\${userClasses}"
      Remove-Item $machine -Recurse -Force -ErrorAction SilentlyContinue
      Remove-Item $user -Recurse -Force -ErrorAction SilentlyContinue
      New-Item -Path "$machine\\Word.Document.12\\CLSID" -Force | Out-Null
      New-Item -Path "$machine\\Excel.Sheet.12\\CLSID" -Force | Out-Null
      New-Item -Path "$machine\\PowerPoint.Show.12\\CLSID" -Force | Out-Null
      New-Item -Path "$machine\\.docx" -Force | Out-Null
      Set-ItemProperty -Path "$machine\\.docx" -Name "(default)" -Value "ZCode Office"
      New-Item -Path "$machine\\.xlsx" -Force | Out-Null
      Set-ItemProperty -Path "$machine\\.xlsx" -Name "(default)" -Value "ZCode Office"
      New-Item -Path "$machine\\.pptx" -Force | Out-Null
      Set-ItemProperty -Path "$machine\\.pptx" -Name "(default)" -Value "Zeno Office"
      New-Item -Path "$machine\\.md" -Force | Out-Null
      Set-ItemProperty -Path "$machine\\.md" -Name "(default)" -Value "ZCode Text"
      New-Item -Path "$machine\\.html" -Force | Out-Null
      Set-ItemProperty -Path "$machine\\.html" -Name "(default)" -Value "360seURL"
      New-Item -Path "$user\\.docx" -Force | Out-Null
      Set-ItemProperty -Path "$user\\.docx" -Name "(default)" -Value "ZCode Office"
      `,
    );

    const allUsersInstaller = join(
      tempRoot,
      "file-assoc-allusers-installer.exe",
    );
    compileFixture({
      makensisPath,
      nsisDir,
      nsisResourcesDir,
      outputPath: allUsersInstaller,
      shortcutState: "deleted",
      defaultLogPath: join(tempRoot, "file-assoc-allusers.log"),
      elevatedLogPath: join(tempRoot, "file-assoc-allusers-elevated.log"),
      extraDefines: [
        `/DZCODE_FILE_ASSOC_CLASSES_ROOT=${machineClasses}`,
        `/DZCODE_FILE_ASSOC_HKCU_CLASSES_ROOT=${userClasses}`,
        "/DZCODE_FILE_ASSOC_SIMULATE_ALL_USERS",
        "/DSKIP_SMOKE_REG_CLEANUP",
      ],
    });
    runFixture(
      allUsersInstaller,
      join(tempRoot, "file-assoc-allusers-install"),
    );

    const machineState = readSandboxFileAssocState(machineClasses);
    const cleanedUserState = readSandboxFileAssocState(userClasses);
    assertEqual(
      machineState.docx.default,
      "Word.Document.12",
      "all-users restored .docx to Word.Document.12",
    );
    assertEqual(
      machineState.xlsx.default,
      "Excel.Sheet.12",
      "all-users restored .xlsx to Excel.Sheet.12",
    );
    assertEqual(
      machineState.pptx.default,
      "PowerPoint.Show.12",
      "all-users restored .pptx to PowerPoint.Show.12",
    );
    assertEqual(
      machineState.md.default,
      null,
      "all-users cleared dirty .md default with no fallback",
    );
    assertEqual(
      machineState.html.default,
      "360seURL",
      "all-users preserved third-party .html default",
    );
    assertEqual(
      cleanedUserState.docx.default,
      null,
      "all-users also cleared stale HKCU .docx default",
    );
    if (
      !machineState.docx.openWithProgids.includes(
        "dev.zeno.installer-nsh-smoke.Office",
      )
    ) {
      throw new Error("all-users install missing .docx OpenWithProgids entry");
    }
  } finally {
    runPowerShellJson(
      `Remove-Item "Registry::HKEY_CURRENT_USER\\${sandboxBase}" -Recurse -Force -ErrorAction SilentlyContinue`,
    );
  }
}

function runFixture(installerPath, installDir, customLogPath) {
  const args = ["/S"];
  if (customLogPath) args.push(`/LOG=${customLogPath}`);
  args.push(`/D=${installDir}`);
  execFileSync(installerPath, args, {
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function main() {
  if (process.platform !== "win32") {
    process.stdout.write("[installer-nsh-smoke] skipped: Windows only\n");
    return;
  }

  const [nsisDir, nsisResourcesDir] = await Promise.all([
    getBinFromUrl("nsis-3.0.4.1", "nsis-3.0.4.1.7z", NSIS_CHECKSUM),
    getBinFromUrl(
      "nsis-resources-3.4.1",
      "nsis-resources-3.4.1.7z",
      NSIS_RESOURCES_CHECKSUM,
    ),
  ]);
  const makensisPath = resolve(nsisDir, "makensis.exe");
  const tempRoot = mkdtempSync(join(tmpdir(), "zcode-installer-nsh-smoke-"));

  try {
    const uninstallerFixturePath = join(tempRoot, "uninstaller-fixture.exe");
    compileFixture({
      makensisPath,
      nsisDir,
      nsisResourcesDir,
      outputPath: uninstallerFixturePath,
      shortcutState: "deleted",
      defaultLogPath: join(tempRoot, "uninstaller-default.log"),
      elevatedLogPath: join(tempRoot, "uninstaller-elevated.log"),
      buildUninstaller: true,
    });
    const normalUninstallDir = join(tempRoot, "normal-uninstall");
    runFixture(uninstallerFixturePath, normalUninstallDir);
    if (existsSync(normalUninstallDir)) {
      throw new Error(
        "normal uninstall left the installation directory behind",
      );
    }

    for (const scenario of ["preserved", "stale", "deleted"]) {
      const installerPath = join(tempRoot, `${scenario}-fixture.exe`);
      const installDir = join(tempRoot, `${scenario}-install`);
      compileFixture({
        makensisPath,
        nsisDir,
        nsisResourcesDir,
        outputPath: installerPath,
        shortcutState: scenario,
        defaultLogPath: join(tempRoot, `${scenario}-default.log`),
        elevatedLogPath: join(tempRoot, `${scenario}-elevated.log`),
      });
      const customLogPath =
        scenario === "stale" ? join(tempRoot, "custom.log") : undefined;
      runFixture(installerPath, installDir, customLogPath);
      assertInstallerLog(
        customLogPath ?? join(tempRoot, `${scenario}-default.log`),
        "silent",
      );

      const appExe = join(installDir, "Zeno.exe");
      const startMenuLink = join(installDir, "start-menu.lnk");
      const desktopLink = join(installDir, "desktop.lnk");
      const launchLink = readFileSync(
        join(installDir, "launch-link.txt"),
        "utf-8",
      );
      if (normalizeWindowsPath(launchLink) !== normalizeWindowsPath(appExe)) {
        throw new Error(`${scenario}: launchLink did not resolve to appExe`);
      }

      if (scenario !== "deleted") {
        const readShortcutTargetResult = readFileSync(
          join(installDir, "read-shortcut-target.txt"),
          "utf-8",
        );
        const expectedInitialTarget =
          scenario === "preserved"
            ? appExe
            : join(installDir, "stale-target.exe");
        if (
          normalizeWindowsPath(readShortcutTargetResult) !==
          normalizeWindowsPath(expectedInitialTarget)
        ) {
          throw new Error(
            `${scenario}: installer could not read shortcut target: ${readShortcutTargetResult}`,
          );
        }

        for (const shortcutPath of [startMenuLink, desktopLink]) {
          if (!existsSync(shortcutPath)) {
            throw new Error(
              `${scenario}: expected shortcut was not recreated: ${shortcutPath}`,
            );
          }
          const target = readShortcutProperty(shortcutPath, "targetPath");
          if (normalizeWindowsPath(target) !== normalizeWindowsPath(appExe)) {
            throw new Error(`${scenario}: shortcut target mismatch: ${target}`);
          }
          const shortcutArguments = readShortcutProperty(
            shortcutPath,
            "arguments",
          );
          const expectedArguments =
            scenario === "preserved" ? "--preserved" : "";
          if (shortcutArguments !== expectedArguments) {
            throw new Error(
              `${scenario}: shortcut arguments mismatch: ${shortcutArguments}`,
            );
          }
        }
      } else if (existsSync(startMenuLink) || existsSync(desktopLink)) {
        throw new Error(`${scenario}: a user-deleted shortcut was recreated`);
      }
    }

    const normalizeFixturePath = resolve(
      desktopDir,
      "test/fixtures/installer-install-dir-normalize.nsi",
    );
    const normalizeInstallerPath = join(tempRoot, "normalize-fixture.exe");
    execFileSync(
      makensisPath,
      [
        "/V2",
        "/INPUTCHARSET",
        "UTF8",
        `/DNSIS_INCLUDE_DIR=${resolve(nsisDir, "Include")}`,
        `/DELECTRON_BUILDER_NSIS_INCLUDE_DIR=${resolve(appBuilderLibDir, "templates/nsis/include")}`,
        `/DNSIS_PLUGIN_DIR=${resolve(nsisResourcesDir, "plugins/x86-unicode")}`,
        `/DZCODE_INSTALLER_NSH=${installerNshPath}`,
        `/DFIXTURE_EXE=${process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe"}`,
        `/DOUTPUT_FILE=${normalizeInstallerPath}`,
        normalizeFixturePath,
      ],
      {
        cwd: workspaceDir,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    for (const [index, [input, expected]] of [
      ["D:\\", "D:\\Zeno"],
      ["D:\\Apps", "D:\\Apps\\Zeno"],
      ["D:\\Apps\\", "D:\\Apps\\Zeno"],
      ["D:\\Zeno", "D:\\Zeno"],
      ["D:\\zeno", "D:\\zeno"],
      ["D:\\Apps\\ZENO", "D:\\Apps\\ZENO"],
      ["D:\\Apps\\ZenoExtra", "D:\\Apps\\ZenoExtra\\Zeno"],
    ].entries()) {
      const outputPath = join(tempRoot, `normalize-${index}.txt`);
      execFileSync(normalizeInstallerPath, ["/S"], {
        cwd: workspaceDir,
        encoding: "utf-8",
        env: {
          ...process.env,
          ZENO_NORMALIZE_INPUT: input,
          ZENO_NORMALIZE_OUTPUT: outputPath,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const actual = readFileSync(outputPath, "utf-8");
      if (actual !== expected) {
        throw new Error(
          `install dir normalize mismatch for ${input}: ${actual} !== ${expected}`,
        );
      }
    }

    const elevatedInstallerPath = join(tempRoot, "elevated-fixture.exe");
    const elevatedInstallDir = join(tempRoot, "elevated-install");
    const elevatedLogPath = join(tempRoot, "elevated.log");
    const attackerLogPath = join(tempRoot, "attacker.log");
    writeFileSync(attackerLogPath, "canary", "utf8");
    compileFixture({
      makensisPath,
      nsisDir,
      nsisResourcesDir,
      outputPath: elevatedInstallerPath,
      shortcutState: "deleted",
      defaultLogPath: join(tempRoot, "elevated-default.log"),
      elevatedLogPath,
      forceElevatedInner: true,
    });
    runFixture(elevatedInstallerPath, elevatedInstallDir, attackerLogPath);
    if (readFileSync(attackerLogPath, "utf8") !== "canary") {
      throw new Error(
        "elevated installer modified caller-controlled /LOG path",
      );
    }
    assertInstallerLog(elevatedLogPath, "silent", "elevated-inner");

    runFileAssociationSmokeScenarios({
      makensisPath,
      nsisDir,
      nsisResourcesDir,
      tempRoot,
    });
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }

  process.stdout.write("[installer-nsh-smoke] passed\n");
}

await main();
