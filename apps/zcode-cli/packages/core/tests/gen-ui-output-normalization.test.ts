import { tmpdir } from "node:os";
import { join } from "node:path";
import { getGenUiOutputDirectory } from "@zcode/shared/node";
import { describe, expect, it } from "vitest";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import {
  normalizeGenUiReferencesForRuntime,
  normalizeGenUiReferencesInText,
  resolveGenUiOutputDirectory,
} from "../src/runtime/helpers/gen-ui-output.js";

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
