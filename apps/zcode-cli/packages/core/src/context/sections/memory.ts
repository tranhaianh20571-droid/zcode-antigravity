// ============================================================
// Memory Section Builder (claude-mem only)
// ============================================================

import {
  CLAUDE_MEM_MEMORY_PROMPT,
  buildMemoryPromptContent,
  type MemoryPromptMode,
} from "@zcode/contracts/claude-mem";
import type { ContextSection } from "../types.js";
import { estimateTokens } from "../utils.js";

export { CLAUDE_MEM_MEMORY_PROMPT, buildMemoryPromptContent };
export type { MemoryPromptMode };

export interface BuildMemorySectionOptions {
  readonly mode?: MemoryPromptMode | null;
}

export function buildMemorySection(
  modeOrOptions?: MemoryPromptMode | BuildMemorySectionOptions | null,
): ContextSection | null {
  const mode =
    typeof modeOrOptions === "string"
      ? modeOrOptions
      : (modeOrOptions?.mode ?? undefined);
  const content = buildMemoryPromptContent({ mode });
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
