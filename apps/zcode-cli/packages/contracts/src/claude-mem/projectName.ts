import { basename, resolve } from "node:path";

export interface ClaudeMemProjectNamePaths {
  /** Source repository path (managed worktree already mapped back to its source repo). */
  readonly repositoryPath?: string;
  /** Working directory used only as fallback when repositoryPath is absent. */
  readonly workingDirectory?: string;
}

/**
 * Single pure project-name resolver shared by Core native memory and the
 * Antigravity adapter so the same workspace never maps to two project names.
 */
export function resolveClaudeMemProjectNameFromPaths(
  input: ClaudeMemProjectNamePaths,
): string {
  const primary = input.repositoryPath?.trim();
  if (primary) {
    const name = basename(resolve(primary));
    if (name) return name;
  }
  const fallback = input.workingDirectory?.trim();
  if (fallback) {
    const name = basename(resolve(fallback));
    if (name) return name;
  }
  return "project";
}

/** Shared main-memory task gate for both native and Antigravity memory surfaces. */
export function isClaudeMemMainMemoryTaskType(taskType: string | undefined): boolean {
  return (
    taskType === undefined ||
    taskType === "interactive" ||
    taskType === "fork" ||
    taskType === "selection_side_chat" ||
    taskType === "workflow_parent"
  );
}
