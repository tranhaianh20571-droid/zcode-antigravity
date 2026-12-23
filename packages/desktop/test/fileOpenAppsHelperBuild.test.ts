import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = resolve(import.meta.dirname, "../../..");
const scriptRelative = "packages/desktop/scripts/build-windows-file-open-apps-helper.mjs";

function writeFixtureFile(path: string, content: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf8");
}

describe.skipIf(process.platform !== "win32")("Windows file open apps helper build", () => {
  it("预编译 .NET 4 helper、引用 System.Drawing 并清理临时 AssemblyInfo", () => {
    const root = mkdtempSync(join(tmpdir(), "zcode-file-open-apps-helper-build-"));
    try {
      for (const relative of [scriptRelative, "scripts/spawn-command.mjs"]) {
        const target = join(root, relative);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, readFileSync(join(repoRoot, relative)));
      }
      writeFixtureFile(
        join(root, "packages/desktop/native/windows-file-open-apps-helper/Program.cs"),
        "class Program { static int Main() { return 0; } }",
      );
      writeFixtureFile(
        join(root, "packages/desktop/native/windows-file-open-apps-helper/app.manifest"),
        "<assembly />",
      );
      writeFixtureFile(join(root, "package.json"), JSON.stringify({ version: "4.2.0" }));
      const argsFile = join(root, "csc-args.json");
      const cscShim = join(root, "fake-csc.cmd");
      const cscScript = join(root, "fake-csc.mjs");
      writeFileSync(
        cscScript,
        [
          'import { readFileSync, writeFileSync, mkdirSync } from "node:fs";',
          'import { dirname } from "node:path";',
          "const args = process.argv.slice(2);",
          "writeFileSync(process.env.FAKE_CSC_ARGS, JSON.stringify(args), 'utf8');",
          "const out = args.find((arg) => arg.startsWith('/out:')).slice(5);",
          "mkdirSync(dirname(out), { recursive: true });",
          "const bytes = Buffer.alloc(128); bytes.write('MZ');",
          "writeFileSync(out, bytes);",
        ].join("\n"),
        "utf8",
      );
      writeFileSync(cscShim, `@echo off\r\n"${process.execPath}" "${cscScript}" %*\r\n`, "ascii");

      const result = spawnSync(process.execPath, [join(root, scriptRelative)], {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          ZCODE_CSC_PATH: cscShim,
          ZCODE_COMMIT: "abcdef12",
          ZCODE_TARGET_ARCH: "x64",
          FAKE_CSC_ARGS: argsFile,
        },
      });
      expect(result.status, result.stderr || result.stdout).toBe(0);

      const outputDir = join(root, "packages/desktop/bundled-tools/win32-x64/file-open-apps");
      const outputPath = join(outputDir, "zcode-file-open-apps-helper.exe");
      expect(existsSync(outputPath)).toBe(true);
      expect(existsSync(join(outputDir, "FileOpenAppsAssemblyInfo.g.cs"))).toBe(false);

      const args = JSON.parse(readFileSync(argsFile, "utf8")) as string[];
      expect(args).toContain("/target:exe");
      expect(args).toContain("/platform:x64");
      expect(args).toContain("/reference:System.Drawing.dll");
      expect(args.some((arg) => arg.startsWith("/win32manifest:"))).toBe(true);
      expect(args.some((arg) => arg.endsWith("Program.cs"))).toBe(true);
      expect(args.some((arg) => arg.endsWith("FileOpenAppsAssemblyInfo.g.cs"))).toBe(true);
      expect(args.some((arg) => arg === `/out:${outputPath}`)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
