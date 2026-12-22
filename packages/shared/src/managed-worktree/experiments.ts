// 独立固定实验目录布局（docs/plan-mode-approval-boundary.md「独立固定实验目录」）。
// 纯路径计算：<dataBaseDir>/.zcode/experiments/<workspace-slug>-<hash12>/。
// 与受管 worktree（<dataBaseDir>/.zcode/worktrees/）分属不同根路径与生命周期，互不覆盖。
import { createHash } from "node:crypto";
import { basename, join, resolve } from "node:path";

/** 实验目录相对数据根目录的路径段：<dataBaseDir>/.zcode/experiments。 */
export const EXPERIMENTS_HOME_SEGMENTS = [".zcode", "experiments"] as const;

/** workspace 身份哈希取 sha256 前 12 位 hex。 */
export const EXPERIMENTS_WORKSPACE_HASH_LENGTH = 12;
/** workspace slug 最大长度，控制 Windows 路径长度。 */
const WORKSPACE_SLUG_MAX_LENGTH = 40;

/** 实验目录身份键：严格遵循 workspaceIdentity?.trim() || workspacePath。 */
export function resolveExperimentWorkspaceIdentityKey(input: {
  workspaceIdentity?: string | null;
  workspacePath: string;
}): string {
  const identity = input.workspaceIdentity?.trim();
  return identity && identity.length > 0 ? identity : input.workspacePath;
}

/**
 * workspace slug：取路径末段，保留字母数字与 ._-，其余替换为 -，小写化并截断。
 * 全部被过滤时回退 "workspace"；slug 只用于可读性，唯一性由 hash12 保证。
 */
export function experimentWorkspaceSlug(workspacePath: string): string {
  const leaf = basename(workspacePath.replace(/[\\/]+$/u, "")) || workspacePath;
  const slug = leaf
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, WORKSPACE_SLUG_MAX_LENGTH)
    .replace(/^-+|-+$/gu, "");
  return slug.length > 0 ? slug : "workspace";
}

/** workspace 身份键的 sha256 前 12 位 hex。 */
export function experimentWorkspaceHash(identityKey: string): string {
  return createHash("sha256").update(identityKey, "utf8").digest("hex").slice(0, 12);
}

/** 实验目录根：<dataBaseDir>/.zcode/experiments。 */
export function resolveExperimentsRoot(dataBaseDir: string): string {
  return join(resolve(dataBaseDir), ...EXPERIMENTS_HOME_SEGMENTS);
}

/** 固定实验目录：<dataBaseDir>/.zcode/experiments/<workspace-slug>-<hash12>/。 */
export function resolveWorkspaceExperimentsDir(input: {
  dataBaseDir: string;
  workspacePath: string;
  workspaceIdentity?: string | null;
}): string {
  const identityKey = resolveExperimentWorkspaceIdentityKey({
    workspaceIdentity: input.workspaceIdentity,
    workspacePath: input.workspacePath,
  });
  const slug = experimentWorkspaceSlug(input.workspacePath);
  const hash = experimentWorkspaceHash(identityKey);
  return join(resolveExperimentsRoot(input.dataBaseDir), `${slug}-${hash}`);
}
