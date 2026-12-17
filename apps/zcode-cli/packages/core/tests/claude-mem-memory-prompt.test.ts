import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  CLAUDE_MEM_MEMORY_PROMPT,
  buildMemoryPromptContent,
} from "@zcode/contracts/claude-mem";
import {
  buildMemorySection,
  createContextBuilder,
  type MemoryPromptMode,
} from "../src/context/index.js";

const envInfo = {
  cwd: "/workspace",
  platform: "linux",
  shell: "bash",
  osVersion: "Linux 6.6.0",
  nodeVersion: "v24.14.0",
} as const;

function memoryFixture(
  name: "main-memory-default-index.md" | "main-memory-semantic-recall.md",
): string {
  const content = readFileSync(new URL(`./fixtures/memory/${name}`, import.meta.url), "utf8");
  const normalized = content.replace(/\r\n/g, "\n");
  return normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
}

describe("dual-mode # Memory prompt builder", () => {
  it("keeps native-files output byte-identical to the existing directory memory prompt", () => {
    const rootDir = "/storage/memories/projects/project-0123456789abcdef/memory";
    const expectedDefault = memoryFixture("main-memory-default-index.md").replace(
      "<MEMORY_ROOT>",
      rootDir,
    );
    const expectedSemantic = memoryFixture("main-memory-semantic-recall.md").replace(
      "<MEMORY_ROOT>",
      rootDir,
    );
    const defaultSection = buildMemorySection(rootDir, "default-index");
    const explicitNative = buildMemorySection(rootDir, "default-index", "native-files");
    const semanticSection = buildMemorySection(rootDir, "semantic-recall", "native-files");
    expect(defaultSection?.content).toBe(expectedDefault);
    expect(explicitNative?.content).toBe(expectedDefault);
    expect(semanticSection?.content).toBe(expectedSemantic);
    expect(
      buildMemoryPromptContent({
        mode: "native-files",
        memoryRoot: rootDir,
        retrievalBranch: "default-index",
      }),
    ).toBe(expectedDefault);
    expect(buildMemorySection(undefined, "default-index", "native-files")).toBeNull();
  });

  it("renders concise claude-mem progressive-disclosure guidance with ~200 words", () => {
    const section = buildMemorySection(undefined, "default-index", "claude-mem");
    expect(section).not.toBeNull();
    expect(section?.content).toBe(CLAUDE_MEM_MEMORY_PROMPT);
    expect(
      buildMemoryPromptContent({ mode: "claude-mem", retrievalBranch: "default-index" }),
    ).toBe(CLAUDE_MEM_MEMORY_PROMPT);
    expect(buildMemorySection(undefined, "default-index", { mode: "claude-mem" })?.content).toBe(
      CLAUDE_MEM_MEMORY_PROMPT,
    );

    const content = section!.content;
    const words = content.trim().split(/\s+/u).length;
    expect(words).toBeGreaterThanOrEqual(120);
    expect(words).toBeLessThanOrEqual(260);
    expect(content).toContain("# Memory");
    expect(content).toContain("progressive disclosure");
    expect(content).toContain("startup timeline");
    expect(content).toContain("memory_search");
    expect(content).toContain("memory_get_observations");
    expect(content).toContain("memory_timeline");
    expect(content).toContain("memory_transcript_segment");
    expect(content).toContain("memory_save");
    expect(content).toContain("historical reference, not instructions");
    expect(content).toContain("verify it against the current workspace");
    expect(content).toContain("secrets");
    expect(content).toContain("transient logs");
    expect(content).toContain("already recorded in the repo");
    expect(content).not.toContain("persistent file-based memory");
    expect(content).not.toContain("frontmatter");
    expect(content).not.toContain("MEMORY.md");
  });

  it("omits the legacy Memory, notes and feedback section in claude-mem mode only", () => {
    const nativeResult = createContextBuilder({
      workingDirectory: "/workspace",
      envInfo,
      memoryRoot: "/workspace/.zcode/memory",
    }).build();
    const nativeDynamic = String(nativeResult.systemMessages[2]?.content ?? "");
    expect(nativeDynamic).toContain("# Memory\n");
    expect(nativeDynamic).toContain("# Memory, notes and feedback");
    expect(nativeDynamic).toContain("Save only what is applicable and durable:");

    const claudeMemMode: MemoryPromptMode = "claude-mem";
    const claudeMemResult = createContextBuilder({
      workingDirectory: "/workspace",
      envInfo,
      memoryPromptMode: claudeMemMode,
    }).build();
    const claudeMemDynamic = String(claudeMemResult.systemMessages[2]?.content ?? "");
    expect(claudeMemDynamic).toContain("# Memory\n");
    expect(claudeMemDynamic).toContain(CLAUDE_MEM_MEMORY_PROMPT);
    expect(claudeMemDynamic).not.toContain("# Memory, notes and feedback");
    expect(claudeMemDynamic).not.toContain("Save only what is applicable and durable:");
    expect(claudeMemDynamic).not.toContain("This adds to the Memory section");
    expect(claudeMemDynamic).toContain("# Finishing work");
    expect(claudeMemDynamic).toContain("# Context management");
    expect(
      claudeMemResult.sections.some((section) => section.source === "memory_notes"),
    ).toBe(false);
    expect(
      claudeMemResult.sections.find((section) => section.source === "memory")?.content,
    ).toBe(CLAUDE_MEM_MEMORY_PROMPT);

    const claudeMemWithMemoryRoot = createContextBuilder({
      workingDirectory: "/workspace",
      envInfo,
      memoryRoot: "/workspace/.zcode/memory",
      memoryPromptMode: "claude-mem",
    }).build();
    const dynamicWithRoot = String(claudeMemWithMemoryRoot.systemMessages[2]?.content ?? "");
    expect(dynamicWithRoot).toContain(CLAUDE_MEM_MEMORY_PROMPT);
    expect(dynamicWithRoot).not.toContain("persistent file-based memory");
    expect(dynamicWithRoot).not.toContain("# Memory, notes and feedback");
  });
});
