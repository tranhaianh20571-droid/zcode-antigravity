import { ClaudeMemRuntimeClient } from "./client.js";
import { CLAUDE_MEM_MEMORY_PROMPT, buildMemoryPromptContent } from "./memoryPrompt.js";

export function createClaudeMemRuntimeExample(zcodeHome: string) {
  const client = new ClaudeMemRuntimeClient({ zcodeHome });
  const prompt = buildMemoryPromptContent({ mode: "claude-mem" });
  return { client, prompt, sharedPrompt: CLAUDE_MEM_MEMORY_PROMPT };
}
