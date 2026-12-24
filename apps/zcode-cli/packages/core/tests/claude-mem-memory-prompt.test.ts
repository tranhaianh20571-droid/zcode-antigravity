import { describe, expect, it } from "vitest";
import { CLAUDE_MEM_MEMORY_PROMPT, buildMemoryPromptContent } from "@zcode/contracts/claude-mem";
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

describe("claude-mem only # Memory prompt builder", () => {
  it("returns null without the claude-mem mode and rejects legacy native-files input", () => {
    expect(buildMemoryPromptContent({})).toBeNull();
    expect(buildMemoryPromptContent({ mode: null })).toBeNull();
    expect(
      buildMemoryPromptContent({ mode: "native-files" as unknown as MemoryPromptMode }),
    ).toBeNull();
    expect(buildMemorySection(undefined)).toBeNull();
    expect(buildMemorySection({})).toBeNull();
  });

  it("renders concise claude-mem progressive-disclosure guidance with ~200 words", () => {
    const section = buildMemorySection({ mode: "claude-mem" });
    expect(section).not.toBeNull();
    expect(section?.content).toBe(CLAUDE_MEM_MEMORY_PROMPT);
    expect(buildMemoryPromptContent({ mode: "claude-mem" })).toBe(CLAUDE_MEM_MEMORY_PROMPT);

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

  it("emits zero # Memory prompts when claude-mem is disabled and only the unified prompt when enabled", () => {
    const disabledResult = createContextBuilder({
      workingDirectory: "/workspace",
      envInfo,
    }).build();
    const disabledDynamic = String(disabledResult.systemMessages[2]?.content ?? "");
    expect(disabledDynamic).not.toContain("# Memory\n");
    expect(disabledDynamic).not.toContain("# Memory, notes and feedback");
    expect(disabledDynamic).not.toContain("Save only what is applicable and durable:");
    expect(disabledResult.sections.some((section) => section.source === "memory")).toBe(false);
    expect(disabledResult.sections.some((section) => section.source === "memory_notes")).toBe(
      false,
    );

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
    expect(claudeMemResult.sections.some((section) => section.source === "memory_notes")).toBe(
      false,
    );
    expect(claudeMemResult.sections.find((section) => section.source === "memory")?.content).toBe(
      CLAUDE_MEM_MEMORY_PROMPT,
    );
  });
});
