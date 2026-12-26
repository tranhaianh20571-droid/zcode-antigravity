// Worker 受管 worktree 的依赖指纹、跨盘判定与离线安装（不访问网络；失败降级为 dependencyNote）。
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, parse, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
// 大型 Monorepo 离线硬链接安装可达数分钟；失败不阻塞 Worker 执行。
export const DEPENDENCY_INSTALL_TIMEOUT_MS = 300_000;
const INSTALL_DETAIL_MAX_CHARS = 400;
const DEPENDENCY_MANIFEST_FILES = [
  "package.json",
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "bun.lockb",
  "bun.lock",
  "pyproject.toml",
  "uv.lock",
  "poetry.lock",
] as const;

export type DependencyManagerKind = "pnpm" | "npm" | "uv";

export interface DependencyState {
  fingerprint: string | null;
  manager: DependencyManagerKind | null;
}

export async function computeDependencyStateAt(worktreeRoot: string): Promise<DependencyState> {
  const hash = createHash("sha256");
  let found = 0;
  let manager: DependencyManagerKind | null = null;
  for (const file of DEPENDENCY_MANIFEST_FILES) {
    const content = await readFile(join(worktreeRoot, file)).catch(() => null);
    if (!content) continue;
    found += 1;
    hash.update(file);
    hash.update("\0");
    hash.update(content);
    hash.update("\0");
    if (!manager) {
      if (file === "pnpm-lock.yaml") manager = "pnpm";
      else if (file === "package-lock.json") manager = "npm";
      else if (file === "uv.lock") manager = "uv";
    }
  }
  return {
    fingerprint: found > 0 ? hash.digest("hex") : null,
    manager,
  };
}

/** 判定 Windows 下 worktree 与常见包管理器全局存储是否跨盘（跨盘硬链接退回复制）。 */
export function isCrossDriveDependencyStore(
  worktreeRoot: string,
  manager: DependencyManagerKind,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== "win32") return false;
  const worktreeDrive = parse(resolve(worktreeRoot)).root.toLowerCase();
  if (!worktreeDrive) return false;
  const storeHint =
    manager === "pnpm"
      ? process.env.pnpm_config_store_dir ||
        (process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "pnpm", "store") : homedir())
      : manager === "npm"
        ? process.env.npm_config_cache ||
          (process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "npm-cache") : homedir())
        : process.env.UV_CACHE_DIR ||
          (process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "uv", "cache") : homedir());
  const storeDrive = parse(resolve(storeHint)).root.toLowerCase();
  return Boolean(storeDrive && storeDrive !== worktreeDrive);
}

/** 执行离线依赖安装（不访问网络）；缺失离线缓存或命令时返回结构化失败交上层降级提示。 */
export async function runOfflineDependencyInstall(input: {
  worktreeRoot: string;
  manager: DependencyManagerKind;
  crossDrive: boolean;
}): Promise<{ ok: boolean; detail?: string }> {
  // Windows 下 pnpm / npm 是 .cmd 脚本，无 shell 的 execFile 会报 ENOENT；
  // 这里的可执行名与参数全部是固定常量（不含任何用户/路径字符串），shell: true 无注入面。
  const useShell = process.platform === "win32";
  const command =
    input.manager === "pnpm"
      ? { bin: useShell ? "pnpm.cmd" : "pnpm", args: ["install", "--offline", "--frozen-lockfile"] }
      : input.manager === "npm"
        ? { bin: useShell ? "npm.cmd" : "npm", args: ["ci", "--offline"] }
        : { bin: "uv", args: ["sync", "--offline"] };
  try {
    await execFileAsync(command.bin, command.args, {
      cwd: input.worktreeRoot,
      timeout: DEPENDENCY_INSTALL_TIMEOUT_MS,
      windowsHide: true,
      shell: useShell,
      maxBuffer: 4 * 1024 * 1024,
    });
    return { ok: true };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, detail: detail.slice(0, INSTALL_DETAIL_MAX_CHARS) };
  }
}
