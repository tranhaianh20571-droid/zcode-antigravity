import type { AgentRuntimeConfig } from "../types.js";
import {
  isClaudeMemMainMemoryTaskType,
  resolveClaudeMemProjectNameFromPaths,
} from "@zcode/contracts/claude-mem";

export function isMainMemoryTaskType(taskType: AgentRuntimeConfig["taskType"]): boolean {
  return isClaudeMemMainMemoryTaskType(taskType);
}

/** claude-mem 统一记忆是否允许接入本 runtime：主机开关 + 主记忆任务类型。 */
export function isClaudeMemPromptRequested(config: AgentRuntimeConfig): boolean {
  return config.memory?.memoryPromptMode === "claude-mem" && isMainMemoryTaskType(config.taskType);
}

/** 受管 worktree 会话映射回源仓库路径；与项目记忆/权限使用同一身份。 */
export function resolveClaudeMemProjectDirectory(
  config: AgentRuntimeConfig,
  workspacePath: string,
): string {
  return config.projectDirectory ?? workspacePath;
}

/** claude-mem 使用的仓库项目名（源仓库 basename，worktree 与源仓库保持一致）。 */
export function resolveClaudeMemProjectName(
  config: AgentRuntimeConfig,
  workspacePath: string,
): string {
  return resolveClaudeMemProjectNameFromPaths({
    repositoryPath: resolveClaudeMemProjectDirectory(config, workspacePath),
    workingDirectory: workspacePath,
  });
}
