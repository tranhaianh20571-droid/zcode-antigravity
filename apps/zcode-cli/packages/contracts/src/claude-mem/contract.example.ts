import type { ClaudeMemRuntimePort } from "./port.js";
import { CLAUDE_MEM_MEMORY_PROMPT, buildMemoryPromptContent } from "./memoryPrompt.js";

export function createClaudeMemRuntimeExample(port: ClaudeMemRuntimePort) {
  const prompt = buildMemoryPromptContent({ mode: "claude-mem" });
  return { port, prompt, sharedPrompt: CLAUDE_MEM_MEMORY_PROMPT };
}
