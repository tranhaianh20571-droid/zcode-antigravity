// 外部计划文件目录布局（docs/specs/intent-doc-edit-gate-and-remove-experiments.md §2.5、§4.1）。
// 纯路径计算：<dataBaseDir>/.zcode/plans/<workspace-slug>-<hash12>/。
// 与受管 worktree（<dataBaseDir>/.zcode/worktrees/）分属不同根路径与生命周期，互不覆盖；
// 绝不写入 <workspaceRoot>/.zcode/plans/，避免污染项目 Git 工作区。
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

/** 计划目录相对数据根目录的路径段：<dataBaseDir>/.zcode/plans。 */
export const PLANS_HOME_SEGMENTS = [".zcode", "plans"] as const;

/** workspace 身份哈希取 sha256 前 12 位 hex。 */
export const PLANS_WORKSPACE_HASH_LENGTH = 12;
/** workspace slug 最大长度，控制 Windows 路径长度。 */
const WORKSPACE_SLUG_MAX_LENGTH = 40;

/** 计划目录身份键：严格遵循 workspaceIdentity?.trim() || workspacePath。 */
export function resolvePlanWorkspaceIdentityKey(input: {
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
export function planWorkspaceSlug(workspacePath: string): string {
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
export function planWorkspaceHash(identityKey: string): string {
  return createHash("sha256").update(identityKey, "utf8").digest("hex").slice(0, 12);
}

/** 计划目录根：<dataBaseDir>/.zcode/plans；缺省 dataBaseDir 回退 homedir()（与 ZCODE_DATA_BASE_DIR 缺省一致）。 */
export function resolvePlansRoot(dataBaseDir?: string): string {
  const base = dataBaseDir?.trim() || homedir();
  return join(resolve(base), ...PLANS_HOME_SEGMENTS);
}

/**
 * 确定性 workspace 计划目录：<dataBaseDir>/.zcode/plans/<workspace-slug>-<hash12>/。
 * workspaceKey 为会话身份键（workspaceIdentity?.trim() || workspacePath）；缺省回退 workspacePath。
 */
export function resolveWorkspacePlansDir(input: {
  dataBaseDir?: string;
  workspaceKey?: string | null;
  workspacePath?: string;
}): string {
  const key = input.workspaceKey?.trim() || input.workspacePath?.trim();
  if (!key) {
    throw new Error("workspaceKey or workspacePath is required to resolve the plans directory");
  }
  const slug = planWorkspaceSlug(key);
  const hash = planWorkspaceHash(key);
  return join(resolvePlansRoot(input.dataBaseDir), `${slug}-${hash}`);
}
