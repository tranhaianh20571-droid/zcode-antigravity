import type { AgentRuntimeConfig } from "../types.js";
import { resolveProjectMemoryRoot } from "../../memory/project-root.js";
import { basename, resolve } from "node:path";

export function resolveEnabledProjectMemoryRoot(
  config: AgentRuntimeConfig,
  workspacePath: string,
): string | undefined {
  const memory = config.memory;
  if (!memory?.enabled || memory.use === false || !memory.cliStorageRoot) return undefined;
  if (!isMainMemoryTaskType(config.taskType)) return undefined;
  // 统一 claude-mem 记忆接管后不再创建/读取原生目录记忆，避免两套记忆同时注入。
  if (memory.memoryPromptMode === "claude-mem") return undefined;

  return resolveProjectMemoryRoot({
    cliStorageRoot: memory.cliStorageRoot,
    workspaceIdentity: memory.workspaceIdentity,
    // 受管 worktree 会话与源仓库共用项目记忆（docs/git/worktree.md §6.6.3）。
    workspacePath: config.projectDirectory ?? workspacePath,
  });
}

export function isMainMemoryTaskType(taskType: AgentRuntimeConfig["taskType"]): boolean {
  return (
    taskType === undefined ||
    taskType === "interactive" ||
    taskType === "fork" ||
    taskType === "selection_side_chat" ||
    taskType === "workflow_parent"
  );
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
  const projectDirectory = resolveClaudeMemProjectDirectory(config, workspacePath);
  const normalized = resolve(projectDirectory);
  return basename(normalized) || "project";
}
