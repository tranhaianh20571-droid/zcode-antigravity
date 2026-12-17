// ============================================================
// Memory Section Builder (dual-mode)
// ============================================================

import {
  CLAUDE_MEM_MEMORY_PROMPT,
  buildMemoryPromptContent,
  type MemoryPromptMode,
  type MemoryPromptRetrievalBranch,
} from "@zcode/contracts/claude-mem";
import type { ContextSection } from "../types.js";
import { estimateTokens } from "../utils.js";
import type { ProjectMemoryRetrievalBranch } from "../../memory/project-memory-retrieval-branch.js";

export { CLAUDE_MEM_MEMORY_PROMPT, buildMemoryPromptContent };
export type { MemoryPromptMode, MemoryPromptRetrievalBranch };

export interface BuildMemorySectionOptions {
  readonly mode?: MemoryPromptMode;
}

function resolveMode(
  modeOrOptions: MemoryPromptMode | BuildMemorySectionOptions | undefined,
): MemoryPromptMode {
  if (typeof modeOrOptions === "string") return modeOrOptions;
  return modeOrOptions?.mode ?? "native-files";
}

export function buildMemorySection(
  memoryRoot: string | undefined,
  retrievalBranch: ProjectMemoryRetrievalBranch,
  modeOrOptions: MemoryPromptMode | BuildMemorySectionOptions = "native-files",
): ContextSection | null {
  const mode = resolveMode(modeOrOptions);
  const content = buildMemoryPromptContent({
    mode,
    ...(memoryRoot === undefined ? {} : { memoryRoot }),
    retrievalBranch,
  });
  if (content === null) return null;

  return {
    name: "Memory",
    source: "memory",
    injectionTarget: "system",
    cacheHint: "dynamic",
    chars: content.length,
    tokens: estimateTokens(content),
    content,
    preview: content.slice(0, 100),
  };
}
