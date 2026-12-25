import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFileSystemError } from "@zcode/contracts";
import { GEN_UI_INSPECT_DEFAULT_WIDTH } from "@zcode/shared/gen-ui";
import { getGenUiOutputDirectory } from "@zcode/shared/node";
import { describe, expect, it } from "vitest";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import {
  formatGenUiWriteValidationFeedback,
  isGenUiHtmlFilePath,
  isPathWithinGenUiOutputDirectory,
  normalizeGenUiReferencesForRuntime,
  normalizeGenUiReferencesInText,
  normalizeLeadingWindowsDriveSlash,
  resolveGenUiOutputDirectory,
  validateGenUiHtmlFragment,
} from "../src/runtime/helpers/gen-ui-output.js";
import {
  registerToolFileChanges,
  registerToolFileMutation,
} from "../src/runtime/methods/tool-result-settlement.js";
import { emitFileMutationCheckpoint } from "../src/runtime/methods/tools.js";
import { inspectGenUiToolEntry, writeToolEntry } from "../src/tool/handlers/write.js";
import { editToolEntry } from "../src/tool/handlers/edit.js";
import type { FileMutationRecord, ToolExecutionContext, ToolExecutionResult } from "../src/tool/types.js";

const OUTPUT = join(tmpdir(), "gen-ui-normalization", "a".repeat(64));
const CANONICAL = join(OUTPUT, "demo.html");

function options(existing = new Set([CANONICAL])) {
  return {
    outputDirectory: OUTPUT,
    async isRegularFile(path: string) {
      return existing.has(path);
    },
  };
}

describe("CLI Gen UI reference normalization", () => {
  it("expands legal relative filenames to the canonical session path", async () => {
    const text = 'Before\n\n::visualize{"path":"demo.html"}\n\nAfter';
    expect(await normalizeGenUiReferencesInText(text, options())).toBe(
      `Before\n\n::visualize${JSON.stringify({ path: CANONICAL })}\n\nAfter`,
    );
  });

  it("repairs wrong absolute paths and Windows single-backslash JSON escapes", async () => {
    const wrong = join(tmpdir(), "wrong-root", "a".repeat(64), "demo.html");
    const text = `::visualize{"path":${JSON.stringify(wrong)}}`;
    expect(await normalizeGenUiReferencesInText(text, options())).toBe(
      `::visualize${JSON.stringify({ path: CANONICAL })}`,
    );
    if (process.platform === "win32") {
      const rawBackslash = `::visualize{"path":"${CANONICAL}"}`;
      expect(await normalizeGenUiReferencesInText(rawBackslash, options())).toBe(
        `::visualize${JSON.stringify({ path: CANONICAL })}`,
      );
    }
  });

  it("ignores code fences, inline code, missing files and already canonical paths", async () => {
    const fenced = '```json\n::visualize{"path":"demo.html"}\n```';
    expect(await normalizeGenUiReferencesInText(fenced, options())).toBe(fenced);
    const inline = '`::visualize{"path":"demo.html"}`';
    expect(await normalizeGenUiReferencesInText(inline, options())).toBe(inline);
    const missing = '::visualize{"path":"other.html"}';
    expect(await normalizeGenUiReferencesInText(missing, options())).toBe(missing);
    const canonical = `::visualize${JSON.stringify({ path: CANONICAL })}`;
    expect(await normalizeGenUiReferencesInText(canonical, options())).toBe(canonical);
  });

  it("uses the runtime output directory and fileSystemPort", async () => {
    const outputRoot = join(tmpdir(), "gen-ui-normalization");
    const workspacePath = join(tmpdir(), "workspace");
    const runtimeCanonical = join(
      getGenUiOutputDirectory(outputRoot, {
        workspacePath,
        sessionId: "s1",
      }),
      "demo.html",
    );
    const runtime = {
      config: {
        presentationSurface: "zcode_desktop",
        genUiOutputRoot: outputRoot,
        workspacePath,
      },
      workspaceRoot: workspacePath,
      sessionId: "s1",
      rootTraceContext: { traceId: "t" },
      fileSystemPort: {
        async stat({ path }: { path: string }) {
          if (path !== runtimeCanonical)
            throw Object.assign(new Error("missing"), { code: "ENOENT" });
          return { path, kind: "file" as const, sizeBytes: 10 };
        },
      },
    } as unknown as AgentRuntimeInternal;
    const text = '::visualize{"path":"demo.html"}';
    expect(await normalizeGenUiReferencesForRuntime(runtime, text)).toBe(
      `::visualize${JSON.stringify({ path: runtimeCanonical })}`,
    );
  });

  it.each([
    { name: "readOnlyVerify", patch: { readOnlyVerify: true } },
    { name: "subagent_child", patch: { taskType: "subagent_child" as const } },
    { name: "workflow_child", patch: { taskType: "workflow_child" as const } },
    { name: "nested_workflow_child", patch: { taskType: "nested_workflow_child" as const } },
  ])(
    "blocks Gen UI output directory for runtime-spawned $name even when desktop config is inherited",
    ({ patch }) => {
      const runtime = {
        config: {
          presentationSurface: "zcode_desktop",
          genUiOutputRoot: join(tmpdir(), "gen-ui-normalization"),
          workspacePath: join(tmpdir(), "workspace"),
          ...patch,
        },
        workspaceRoot: join(tmpdir(), "workspace"),
        sessionId: "child-session",
      } as unknown as AgentRuntimeInternal;
      expect(resolveGenUiOutputDirectory(runtime)).toBeUndefined();
    },
  );
});

describe("Gen UI static HTML fragment validation and Write/Edit feedback", () => {
  it("validates classic inline JS syntax without executing code, DOM IDs, fragment contract, and CSP", () => {
    const canaryKey = "__zcode_gen_ui_static_check_canary__";
    const valid = `<div id="app-root"><button id="run-btn">Run</button></div><script src="https://cdn.jsdelivr.net/npm/d3@7.9.0/dist/d3.min.js"></script><script>
      globalThis.${canaryKey} = true;
      const root = document.getElementById('app-root');
      const btn = document.getElementById("run-btn");
      root.innerHTML = '<span id="row-' + 0 + '">ok</span>';
      document.getElementById('row-0');
    </script><template><!doctype html><html></html></template>`;
    const validResult = validateGenUiHtmlFragment(valid);
    expect(validResult).toEqual({ ok: true, issues: [] });
    // 严格只编译解析语法，绝不执行脚本正文。
    expect((globalThis as Record<string, unknown>)[canaryKey]).toBeUndefined();

    // 跳过 type="module" 避免把 import 误报成经典脚本语法错。
    const moduleHtml = `<div id="mod-root"></div><script type="module">import { x } from "https://esm.sh/d3"; console.log(x);</script>`;
    expect(validateGenUiHtmlFragment(moduleHtml).ok).toBe(true);

    // 拦截语法错、缺失 DOM ID、完整文档外层标签、未闭合 script、非白名单外链和超大体积。
    const broken = [
      "<!doctype html><html><body>",
      '<div id="only-one"></div>',
      '<script src="https://evil.example/a.js"></script>',
      '<link rel="stylesheet" href="http://cdn.jsdelivr.net/a.css">',
      "<script>",
      "const el = document.getElementById('missing-btn');",
      "function broken( { return 1; }",
      "</script>",
    ].join("\n");
    const brokenResult = validateGenUiHtmlFragment(broken);
    expect(brokenResult.ok).toBe(false);
    expect(brokenResult.issues.some((m) => m.includes("<!doctype>"))).toBe(true);
    expect(brokenResult.issues.some((m) => m.includes("evil.example"))).toBe(true);
    expect(brokenResult.issues.some((m) => m.includes("http://"))).toBe(true);
    expect(brokenResult.issues.some((m) => m.includes("syntax error"))).toBe(true);
    expect(brokenResult.issues.some((m) => m.includes("missing-btn"))).toBe(true);

    const unclosed = `<div id="x"></div><script>const a = 1;`;
    expect(validateGenUiHtmlFragment(unclosed).issues.some((m) => m.includes("Unclosed <script>"))).toBe(
      true,
    );

    const huge = `<div id="huge">${"a".repeat(1_000_050)}</div>`;
    expect(validateGenUiHtmlFragment(huge).issues.some((m) => m.includes("1 MB"))).toBe(true);

    // 未定义且无回退值的 CSS 自定义属性（如 var(--qs-qs-idle)）应被静态体检直接拦截；带回退值或宿主 token 放行。
    const badCssVar = `<style>#a { --qs-idle: red; } .b { background: var(--qs-qs-idle); color: var(--missing, #fff); border-color: var(--viz-series-1); }</style><div id="a" class="b"></div>`;
    const cssVarResult = validateGenUiHtmlFragment(badCssVar);
    expect(cssVarResult.ok).toBe(false);
    expect(cssVarResult.issues.some((m) => m.includes("--qs-qs-idle"))).toBe(true);
    expect(cssVarResult.issues.some((m) => m.includes("--missing"))).toBe(false);
    expect(cssVarResult.issues.some((m) => m.includes("--viz-series-1"))).toBe(false);
  });

  it("InspectGenUi returns DOM audit + image block for vision models, text-only for text models, and rejects outside paths", async () => {
    const root = mkdtempSync(join(tmpdir(), "zcode-gen-ui-inspect-tool-"));
    const genUiDir = join(root, "visualizations", "b".repeat(64));
    const files = new Map<string, string>();
    const targetHtml = join(genUiDir, "demo.html");
    files.set(targetHtml, '<div id="root"><div class="bar" style="background:var(--qs-qs-idle)"></div></div>');
    const inspectCalls: Array<{ includeScreenshot?: boolean; fileName: string; width?: number }> = [];
    const baseContext = {
      toolCallId: "tc-inspect",
      sessionId: "s-inspect",
      workingDirectory: root,
      workspaceRoot: root,
      genUiOutputDirectory: genUiDir,
      traceContext: { traceId: "tr-inspect" },
      fileSystemPort: {
        async readTextFile({ path }: { path: string }) {
          const content = files.get(path);
          if (content === undefined)
            throw createFileSystemError({ code: "not_found", message: "missing", path });
          return {
            path,
            content,
            encoding: "utf-8" as const,
            lineEndings: "LF" as const,
            sizeBytes: Buffer.byteLength(content, "utf8"),
          };
        },
      },
      genUiInspectPort: {
        async inspect(input: { fileName: string; width?: number; includeScreenshot?: boolean }) {
          inspectCalls.push({
            fileName: input.fileName,
            width: input.width,
            includeScreenshot: input.includeScreenshot,
          });
          return {
            ok: true,
            viewportWidth: input.width ?? GEN_UI_INSPECT_DEFAULT_WIDTH,
            contentWidth: input.width ?? GEN_UI_INSPECT_DEFAULT_WIDTH,
            contentHeight: 320,
            horizontalOverflowPx: 0,
            theme: "dark" as const,
            runtimeErrors: [],
            layoutIssues: ["1 visual block element(s) rendered completely transparent"],
            undefinedCssVars: ["--qs-qs-idle"],
            invisibleVisualElements: 1,
            zeroSizeMediaCount: 0,
            ...(input.includeScreenshot
              ? { screenshotBase64: Buffer.from("fake-jpeg").toString("base64"), screenshotMimeType: "image/jpeg" as const }
              : {}),
          };
        },
      },
    };

    try {
      // 1) 多模态模型：请求截图并返回 [text, image] 双块。
      const visionOut = await inspectGenUiToolEntry.handler(
        { path: "demo.html", width: 800 },
        {
          ...baseContext,
          model: { properties: { inputFormat: { supportsImage: true } } },
        } as unknown as ToolExecutionContext,
      );
      expect(inspectCalls[0]).toEqual({ fileName: "demo.html", width: 800, includeScreenshot: true });
      const visionContent = inspectGenUiToolEntry.formatModelContent!(visionOut);
      expect(Array.isArray(visionContent)).toBe(true);
      const blocks = visionContent as Array<{ type: string; text?: string; mediaType?: string }>;
      expect(blocks[0]?.type).toBe("text");
      expect(blocks[0]?.text).toContain("--qs-qs-idle");
      expect(blocks[1]?.type).toBe("image");
      expect(blocks[1]?.mediaType).toBe("image/jpeg");

      // 2) 纯文本模型：跳过截图，只返回结构化体检文本。
      const textOut = await inspectGenUiToolEntry.handler(
        { path: "demo.html" },
        {
          ...baseContext,
          model: { properties: { inputFormat: { supportsImage: false } } },
        } as unknown as ToolExecutionContext,
      );
      expect(inspectCalls[1]?.includeScreenshot).toBe(false);
      const textContent = inspectGenUiToolEntry.formatModelContent!(textOut);
      expect(typeof textContent).toBe("string");
      expect(String(textContent)).toContain("--qs-qs-idle");
      expect(String(textContent)).toContain(`viewport ${GEN_UI_INSPECT_DEFAULT_WIDTH}px`);

      // 2b) 无 sandbox port 时的错误回退也必须使用默认宽度 960。
      const noPortOut = (await inspectGenUiToolEntry.handler(
        { path: "demo.html" },
        {
          ...baseContext,
          genUiInspectPort: undefined,
          model: { properties: { inputFormat: { supportsImage: false } } },
        } as unknown as ToolExecutionContext,
      )) as { inspect: { viewportWidth: number } };
      expect(noPortOut.inspect.viewportWidth).toBe(GEN_UI_INSPECT_DEFAULT_WIDTH);

      // 3) 越界路径必须被拒绝。
      const denied = await inspectGenUiToolEntry.handler(
        { path: join(root, "outside.html") },
        baseContext as unknown as ToolExecutionContext,
      );
      expect(denied).toMatchObject({ isError: true });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("attaches static validation feedback to Write/Edit outputs only inside genUiOutputDirectory", async () => {
    const root = mkdtempSync(join(tmpdir(), "zcode-gen-ui-write-check-"));
    const genUiDir = join(root, "visualizations", "a".repeat(64));
    const files = new Map<string, string>();
    const context = {
      toolCallId: "tc-1",
      sessionId: "s-1",
      workingDirectory: root,
      workspaceRoot: root,
      genUiOutputDirectory: genUiDir,
      traceContext: { traceId: "tr-1" },
      readFileState: new Map(),
      fileSystemPort: {
        async stat({ path }: { path: string }) {
          const content = files.get(path);
          if (content === undefined)
            throw createFileSystemError({ code: "not_found", message: "missing", path });
          return {
            path,
            kind: "file" as const,
            sizeBytes: Buffer.byteLength(content, "utf8"),
            revision: { id: `rev:${content.length}`, mtimeMs: Date.now(), sizeBytes: content.length },
          };
        },
        async readTextFile({ path }: { path: string }) {
          const content = files.get(path);
          if (content === undefined)
            throw createFileSystemError({ code: "not_found", message: "missing", path });
          return {
            path,
            content,
            encoding: "utf-8" as const,
            lineEndings: "LF" as const,
            sizeBytes: Buffer.byteLength(content, "utf8"),
            revision: { id: `rev:${content.length}`, mtimeMs: Date.now(), sizeBytes: content.length },
          };
        },
        async writeTextFile({ path, content }: { path: string; content: string }) {
          files.set(path, content);
          return {
            path,
            sizeBytes: Buffer.byteLength(content, "utf8"),
            revision: { id: `rev:${content.length}`, mtimeMs: Date.now(), sizeBytes: content.length },
          };
        },
      },
    } as unknown as ToolExecutionContext;

    try {
      const targetHtml = join(genUiDir, "quicksort.html");
      expect(isGenUiHtmlFilePath(targetHtml, genUiDir)).toBe(true);
      expect(isGenUiHtmlFilePath(join(root, "index.html"), genUiDir)).toBe(false);

      // 1) 写入有语法错和缺 ID 的 Gen UI HTML：工具返回明确列出问题，不宣称“本机无 Playwright”。
      const badWrite = await writeToolEntry.handler(
        {
          file_path: targetHtml,
          content: '<div id="ok"></div><script>const x = document.getElementById("nope"); const y = (;</script>',
        },
        context,
      );
      const badModelText = String(writeToolEntry.formatModelContent!(badWrite));
      expect(badModelText).toContain("Gen UI static check found");
      expect(badModelText).toContain("syntax error");
      expect(badModelText).toContain("nope");
      expect(badModelText.toLowerCase()).not.toContain("not installed");

      // 2) 用 Edit 修复后，返回简短静态通过确认（静默，不再反复催促重检或跑脚本）。
      const goodEdit = await editToolEntry.handler(
        {
          file_path: targetHtml,
          old_string: 'const x = document.getElementById("nope"); const y = (;',
          new_string: 'const x = document.getElementById("ok"); const y = 1;',
        },
        context,
      );
      const goodModelText = String(editToolEntry.formatModelContent!(goodEdit));
      expect(goodModelText).toContain("Gen UI static check passed for quicksort.html.");
      expect(goodModelText).not.toContain("InspectGenUi");
      expect(goodModelText).not.toContain("::visualize");
      expect(goodModelText.toLowerCase()).not.toContain("not installed");

      // 3) 写入普通工作区文件不附带 Gen UI 静态体检。
      const regularWrite = await writeToolEntry.handler(
        { file_path: join(root, "plain.html"), content: "<html><body>hi</body></html>" },
        context,
      );
      const regularModelText = String(writeToolEntry.formatModelContent!(regularWrite));
      expect(regularModelText).not.toContain("Gen UI static check");

      const okText = formatGenUiWriteValidationFeedback({ ok: true, issues: [] }, targetHtml);
      expect(okText).toContain("quicksort.html");
      expect(okText).toContain("ONE consolidated Edit");
      expect(okText).toContain("all green");
      expect(okText).not.toMatch(/1[–-]2 pass|budget/i);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Gen UI output path normalization and workspace change exclusion", () => {
  it("normalizes leading Windows drive slashes and detects strict containment including symlink escape", () => {
    expect(normalizeLeadingWindowsDriveSlash("/C:/Users/demo/a.html")).toBe("C:/Users/demo/a.html");
    expect(normalizeLeadingWindowsDriveSlash("///D:\\work\\a.html")).toBe("D:\\work\\a.html");
    expect(normalizeLeadingWindowsDriveSlash("/tmp/a.html")).toBe("/tmp/a.html");

    const root = mkdtempSync(join(tmpdir(), "zcode-gen-ui-path-"));
    const genUiDir = join(root, ".zcode", "v2", "visualizations", "a".repeat(64));
    const workspaceVisualizations = join(root, "visualizations");
    const outside = join(root, "outside");
    mkdirSync(genUiDir, { recursive: true });
    mkdirSync(workspaceVisualizations, { recursive: true });
    mkdirSync(outside, { recursive: true });
    try {
      expect(isPathWithinGenUiOutputDirectory(join(genUiDir, "demo.html"), genUiDir)).toBe(true);
      expect(isPathWithinGenUiOutputDirectory(genUiDir, genUiDir)).toBe(false);
      // 普通工作区内的同名 visualizations/ 目录与源码文件不得被误排除。
      expect(
        isPathWithinGenUiOutputDirectory(join(workspaceVisualizations, "demo.html"), genUiDir),
      ).toBe(false);
      expect(isPathWithinGenUiOutputDirectory(join(root, "src", "index.ts"), genUiDir)).toBe(false);

      // 符号链接逃逸必须被 realpath 校验拦截。
      const link = join(genUiDir, "escape-link");
      symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
      expect(isPathWithinGenUiOutputDirectory(join(link, "escape.html"), genUiDir)).toBe(false);

      if (process.platform === "win32") {
        const forward = join(genUiDir, "Demo.HTML").replaceAll("\\", "/");
        const leadingSlash = `/${forward}`;
        expect(normalizeLeadingWindowsDriveSlash(leadingSlash)).toBe(forward);
        expect(isPathWithinGenUiOutputDirectory(leadingSlash, genUiDir.toUpperCase())).toBe(true);
        expect(isPathWithinGenUiOutputDirectory(leadingSlash, genUiDir)).toBe(true);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("excludes genUiOutputDirectory writes from turn file changes and checkpoints while keeping workspace files", async () => {
    const root = mkdtempSync(join(tmpdir(), "zcode-gen-ui-exclude-"));
    const genUiRoot = join(root, ".zcode", "v2", "visualizations");
    const workspacePath = join(root, "workspace");
    const sessionId = "sess-exclude";
    const genUiDir = getGenUiOutputDirectory(genUiRoot, { workspacePath, sessionId });
    mkdirSync(genUiDir, { recursive: true });
    mkdirSync(workspacePath, { recursive: true });
    const genUiFile = join(genUiDir, "chart.html");
    const workspaceFile = join(workspacePath, "src", "app.ts");
    const mutation = (path: string, afterContent: string): FileMutationRecord => ({
      path,
      beforeContent: null,
      afterContent,
      existedBefore: false,
      structuredPatch: [],
    });
    const genUiMutation = mutation(genUiFile, "<div>chart</div>");
    const workspaceMutation = mutation(workspaceFile, "export const x = 1;");
    const resultWith = (toolCallId: string, fileMutations: FileMutationRecord[]): ToolExecutionResult =>
      ({
        toolCallId,
        toolName: "Write",
        success: false,
        output: null,
        fileMutations,
        durationMs: 0,
        startedAt: new Date(),
        completedAt: new Date(),
      }) as ToolExecutionResult;

    try {
      // 纯画图轮：registerToolFileMutation 不登记文件变更，也不进入 pending checkpoint。
      const pureRuntime = {
        sessionId,
        workspaceRoot: workspacePath,
        config: {
          presentationSurface: "zcode_desktop",
          genUiOutputRoot: genUiRoot,
          workspacePath,
        },
        currentTurnFileChanges: new Map(),
      } as unknown as AgentRuntimeInternal;
      const purePending = new Map();
      registerToolFileMutation(pureRuntime, "msg-pure", "tc-genui", "Write", genUiMutation, purePending);
      expect(purePending.size).toBe(0);
      expect(pureRuntime.currentTurnFileChanges.size).toBe(0);

      // 混合轮：registerToolFileMutation / registerToolFileChanges 只保留工作区普通文件。
      registerToolFileMutation(
        pureRuntime,
        "msg-mixed",
        "tc-ws",
        "Write",
        workspaceMutation,
        purePending,
      );
      expect(purePending.get("tc-ws")).toEqual([workspaceMutation]);
      const mixedPending = registerToolFileChanges(
        pureRuntime,
        "msg-mixed-2",
        [resultWith("tc-mixed", [genUiMutation, workspaceMutation])],
      );
      expect(mixedPending.get("tc-mixed")?.map((file) => file.path)).toEqual([workspaceFile]);
      expect([...pureRuntime.currentTurnFileChanges.values()].map((entry) => entry.path)).toEqual([
        workspaceFile,
        workspaceFile,
      ]);

      // 纯画图轮的 checkpoint 不写 artifact、不产生 CheckpointCreated 事件。
      const writtenArtifacts: string[] = [];
      const runtime = {
        sessionId,
        workspaceRoot: workspacePath,
        config: {
          presentationSurface: "zcode_desktop",
          genUiOutputRoot: genUiRoot,
          workspacePath,
        },
        currentTurnFileChanges: new Map(),
        artifactStore: {
          async writeToolResultArtifact(input: { content: string }) {
            writtenArtifacts.push(input.content);
            return { uri: "artifact://workspace-checkpoint" };
          },
        },
        createEvent(type: string, payload: unknown) {
          return { type, payload };
        },
        async appendEvent() {},
      } as unknown as AgentRuntimeInternal;
      const traceContext = { turnId: "turn-1" } as never;
      await emitFileMutationCheckpoint.call(runtime, {
        events: [],
        messageId: "msg-pure-checkpoint",
        result: resultWith("tc-pure-checkpoint", [genUiMutation]),
        traceContext,
      });
      expect(writtenArtifacts).toHaveLength(0);

      // 混合轮 checkpoint 只包含工作区文件，撤销不会误删可视化 HTML。
      const mixedResult = resultWith("tc-mixed-checkpoint", [genUiMutation, workspaceMutation]);
      registerToolFileChanges(runtime, "msg-mixed-checkpoint", [mixedResult]);
      const events: Array<{ type: string; payload: { fileCount?: number } }> = [];
      await emitFileMutationCheckpoint.call(runtime, {
        events: events as never[],
        messageId: "msg-mixed-checkpoint",
        result: mixedResult,
        traceContext,
      });
      expect(writtenArtifacts).toHaveLength(1);
      const checkpointPayload = JSON.parse(writtenArtifacts[0]!) as {
        files: Array<{ path: string }>;
      };
      expect(checkpointPayload.files.map((file) => file.path)).toEqual([workspaceFile]);
      expect(events).toHaveLength(1);
      expect(events[0]?.payload.fileCount).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("InspectGenUi reports interaction smoke probe errors and uses conditional convergence", async () => {
    const root = mkdtempSync(join(tmpdir(), "zcode-gen-ui-probe-"));
    const genUiDir = join(root, "visualizations", "d".repeat(64));
    mkdirSync(genUiDir, { recursive: true });
    const targetHtml = join(genUiDir, "interactive.html");
    const html =
      '<div id="root"><button id="go">Go</button></div>' +
      "<script>document.getElementById('go').addEventListener('click', function () {});</script>";
    let probeState: { testedControls: number; errors: string[] } = {
      testedControls: 2,
      errors: ["ReferenceError: clickBoom"],
    };
    const context = {
      toolCallId: "tc-probe",
      sessionId: "s-probe",
      turnId: "turn-probe",
      workingDirectory: root,
      workspaceRoot: root,
      genUiOutputDirectory: genUiDir,
      traceContext: { traceId: "tr-probe" },
      model: { properties: { inputFormat: { supportsImage: false } } },
      fileSystemPort: {
        async readTextFile({ path }: { path: string }) {
          if (path !== targetHtml)
            throw createFileSystemError({ code: "not_found", message: "missing", path });
          return {
            path,
            content: html,
            encoding: "utf-8" as const,
            lineEndings: "LF" as const,
            sizeBytes: Buffer.byteLength(html, "utf8"),
          };
        },
      },
      genUiInspectPort: {
        async inspect(input: { fileName: string }) {
          return {
            ok: true,
            viewportWidth: GEN_UI_INSPECT_DEFAULT_WIDTH,
            contentWidth: GEN_UI_INSPECT_DEFAULT_WIDTH,
            contentHeight: 320,
            horizontalOverflowPx: 0,
            theme: "dark" as const,
            runtimeErrors: [],
            layoutIssues: [],
            undefinedCssVars: [],
            invisibleVisualElements: 0,
            zeroSizeMediaCount: 0,
            interactionProbe: {
              testedControls: probeState.testedControls,
              errors: probeState.errors,
              postOverflowPx: 0,
            },
          };
        },
      },
    } as unknown as ToolExecutionContext;

    try {
      // 1) 探针报错纳入硬缺陷：允许继续修复复检，要求合并为 1 次 Edit 或整文件 Write。
      const first = await inspectGenUiToolEntry.handler({ path: "interactive.html" }, context);
      const firstText = String(inspectGenUiToolEntry.formatModelContent!(first));
      expect(firstText).toContain("Interaction smoke probe errors (1):");
      expect(firstText).toContain("ReferenceError: clickBoom");
      expect(firstText).toContain("ONE consolidated Edit or ONE full-file Write");
      expect(firstText).not.toMatch(/1[–-]2 pass/);

      // 2) 同轮同路径全绿（第 2 次预检）：强提示立即交付，不再修改或复检。
      probeState = { testedControls: 2, errors: [] };
      const second = await inspectGenUiToolEntry.handler({ path: "interactive.html" }, context);
      const secondText = String(inspectGenUiToolEntry.formatModelContent!(second));
      expect(secondText).toContain("Interaction smoke probe: tested 2 control(s) — OK");
      expect(secondText).toContain("Re-check is all green");
      expect(secondText).toContain('emit ::visualize{"path":"interactive.html"}');
      expect(secondText).toContain("do not keep editing or re-inspecting");

      // 3) 新会话首次全绿：除非截图有明显视觉硬伤，否则立即交付。
      const firstGreen = await inspectGenUiToolEntry.handler(
        { path: "interactive.html" },
        { ...context, sessionId: "s-probe-green" },
      );
      const firstGreenText = String(inspectGenUiToolEntry.formatModelContent!(firstGreen));
      expect(firstGreenText).toContain("All automated checks passed.");
      expect(firstGreenText).toContain("large empty void, unbalanced columns");
      expect(firstGreenText).toContain("without micro-polishing");
      expect(firstGreenText).not.toContain("do not polish pixels");
      expect(firstGreenText).not.toContain("Re-check is all green");

      // 4) 没有交互控件时明确标注，仍算通过。
      probeState = { testedControls: 0, errors: [] };
      const noControls = await inspectGenUiToolEntry.handler(
        { path: "interactive.html" },
        { ...context, sessionId: "s-probe-no-controls" },
      );
      expect(String(inspectGenUiToolEntry.formatModelContent!(noControls))).toContain(
        "Interaction smoke probe: tested 0 control(s) — OK (no interactive controls found)",
      );

      // 5) 安全熔断顶：第 5 次仍有缺陷时提示只做一次合并修复后直接交付。
      probeState = { testedControls: 1, errors: ["TypeError: stillBroken"] };
      let capText = "";
      for (let pass = 1; pass <= 5; pass += 1) {
        const out = await inspectGenUiToolEntry.handler(
          { path: "interactive.html" },
          { ...context, sessionId: "s-probe-cap" },
        );
        capText = String(inspectGenUiToolEntry.formatModelContent!(out));
        if (pass < 5) expect(capText).toContain("Real defects were found");
      }
      expect(capText).toContain("Safety pass cap reached (5 inspections in this turn)");
      expect(capText).toContain("Apply one consolidated fix");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
