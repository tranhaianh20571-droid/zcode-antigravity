// ============================================================
// Context Builder exports
// ============================================================

export * from "./types.js";
export * from "./builder.js";
export * from "./utils.js";

// Section builders (for testing)
export { buildCliPrefixSection } from "./sections/cli-prefix.js";
export { buildIdentitySection } from "./sections/identity.js";
export { buildWorkflowActorIdentitySection } from "./sections/workflow-actor.js";
export { buildEnvInfoSection, buildGitSystemContextSection } from "./sections/env-info.js";
export { buildCurrentDateSection } from "./sections/current-date.js";
export {
  buildMemorySection,
  buildMemoryPromptContent,
  CLAUDE_MEM_MEMORY_PROMPT,
} from "./sections/memory.js";
export {
  CLAUDE_MEM_TIMELINE_INSTRUCTION_PATH,
  CLAUDE_MEM_TIMELINE_INSTRUCTION_TYPE,
} from "./sections/request-user-context.js";
export type { MemoryPromptRetrievalBranch } from "./sections/memory.js";
export { buildDesktopContextSection } from "./sections/desktop.js";
