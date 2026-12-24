import { randomUUID } from "node:crypto";
import { lstat, readdir, readlink, rename, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  createAntigravityAbortError,
  isAntigravityAbortError,
  raceWithAntigravityAbort,
  throwIfAntigravityAborted,
} from "./auth-protocol.js";
import { resolveAntigravityManagedBinDir } from "./profile-paths.js";
import {
  ANTIGRAVITY_CLI_MANIFEST_BASE,
  compareAntigravitySemver,
  downloadAntigravityReleaseToTemp,
  fetchAntigravityReleaseManifest,
  parseAntigravitySemver,
  resolveManagedAntigravityExecutablePath,
  type AntigravityCliReleaseManifest,
  type AntigravityExecutable,
  type DownloadAntigravityOptions,
} from "./runtime-discovery.js";
import { discoverAntigravityExecutable, readAntigravityExecutableVersion } from "./runtime-locator.js";
import {
  defaultRunAntigravitySystemCommand,
  type RunAntigravitySystemCommand,
} from "./proxy-config.js";

export const ANTIGRAVITY_MANIFEST_CACHE_TTL_MS = 30 * 60 * 1000;
export const ANTIGRAVITY_UPGRADE_ACTIVE_TURN_MESSAGE =
  "请先等待当前 Antigravity 对话完成或停止后再升级";
export const ANTIGRAVITY_UPGRADE_EXTERNAL_RUNTIME_MESSAGE =
  "当前使用的是外部 PATH 或自定义路径安装的 Antigravity 运行时，请通过原安装方式升级（不会覆写外部文件）";

export interface AntigravityRuntimeStatus {
  readonly source: "managed" | "path" | "custom" | "none";
  readonly executablePath?: string;
  readonly currentVersion?: string;
  readonly latestVersion?: string;
  readonly updateAvailable: boolean;
  readonly canSelfUpgrade: boolean;
  readonly checkedAt: string;
  readonly checkError?: string;
}

export interface CheckAntigravityRuntimeStatusOptions extends DownloadAntigravityOptions {
  readonly customPathOverride?: string;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly forceCheck?: boolean;
  readonly now?: () => number;
  readonly runCommand?: RunAntigravitySystemCommand;
  readonly readLocalVersion?: (executablePath: string) => Promise<string | null>;
}

interface CachedManifest {
  readonly checkedAt: number;
  readonly manifest: AntigravityCliReleaseManifest;
}

const manifestCache = new Map<string, CachedManifest>();

export function clearAntigravityRuntimeStatusCache(): void {
  manifestCache.clear();
}

function normalizeComparablePath(value: string, platform: NodeJS.Platform): string {
  const resolved = resolve(value);
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isSameExecutablePath(
  left: string,
  right: string,
  platform: NodeJS.Platform,
): boolean {
  return (
    normalizeComparablePath(left, platform) === normalizeComparablePath(right, platform)
  );
}

function computeUpdateAvailable(
  currentVersion: string | undefined,
  latestVersion: string | undefined,
): boolean {
  if (!currentVersion || !latestVersion) return false;
  const current = parseAntigravitySemver(currentVersion);
  const latest = parseAntigravitySemver(latestVersion);
  if (!current || !latest) return false;
  return compareAntigravitySemver(latest, current) > 0;
}

/**
 * 只读检测本地 `agy --version` 与官方最新 manifest（全链路代理 fetchImpl 由调用方注入）。
 * manifest 结果按平台/架构/源缓存 30 分钟，`forceCheck` 立即刷新；绝不触发运行时下载。
 */
export async function checkAntigravityRuntimeStatus(
  options: CheckAntigravityRuntimeStatusOptions,
): Promise<AntigravityRuntimeStatus> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const now = options.now ?? (() => Date.now());
  throwIfAntigravityAborted(options.signal);

  let local: { path: string; source: "managed" | "path" | "custom" } | undefined;
  try {
    local = await discoverAntigravityExecutable({
      zcodeHome: options.zcodeHome,
      platform,
      arch,
      autoDownload: false,
      ...(options.customPathOverride ? { customPathOverride: options.customPathOverride } : {}),
      ...(options.baseEnv ? { baseEnv: options.baseEnv } : {}),
      ...(options.runCommand ? { runCommand: options.runCommand } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (error) {
    if (options.signal?.aborted || isAntigravityAbortError(error)) {
      throw createAntigravityAbortError(options.signal?.reason);
    }
    local = undefined;
  }

  const managedPath = resolveManagedAntigravityExecutablePath(options.zcodeHome, platform);
  const canSelfUpgrade = Boolean(
    local && isSameExecutablePath(local.path, managedPath, platform),
  );
  const readLocalVersion =
    options.readLocalVersion ??
    ((executablePath: string) =>
      readAntigravityExecutableVersion(executablePath, {
        platform,
        ...(options.signal ? { signal: options.signal } : {}),
      }));
  const currentVersion = local
    ? (await readLocalVersion(local.path)) ?? undefined
    : undefined;

  const base = (options.manifestBaseUrl ?? ANTIGRAVITY_CLI_MANIFEST_BASE).replace(/\/+$/u, "");
  const cacheKey = `${platform}:${arch}:${base}`;
  const cached = manifestCache.get(cacheKey);
  let manifest: AntigravityCliReleaseManifest | undefined =
    cached && now() - cached.checkedAt < ANTIGRAVITY_MANIFEST_CACHE_TTL_MS
      ? cached.manifest
      : undefined;
  let checkError: string | undefined;

  if (!manifest || options.forceCheck) {
    try {
      const fresh = await fetchAntigravityReleaseManifest({
        zcodeHome: options.zcodeHome,
        platform,
        arch,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.manifestBaseUrl ? { manifestBaseUrl: options.manifestBaseUrl } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
      manifest = fresh;
      manifestCache.set(cacheKey, { checkedAt: now(), manifest: fresh });
    } catch (error) {
      if (options.signal?.aborted || isAntigravityAbortError(error)) {
        throw createAntigravityAbortError(options.signal?.reason);
      }
      // 网络临时失败时优先沿用已缓存的 manifest；无缓存时才把查询错误透出供展示。
      if (cached) {
        manifest = cached.manifest;
      } else {
        checkError = error instanceof Error ? error.message : String(error);
      }
    }
  }

  const latestVersion = manifest?.version;
  return Object.freeze({
    source: local?.source ?? "none",
    ...(local ? { executablePath: local.path } : {}),
    ...(currentVersion ? { currentVersion } : {}),
    ...(latestVersion ? { latestVersion } : {}),
    updateAvailable: computeUpdateAvailable(currentVersion, latestVersion),
    canSelfUpgrade: local ? canSelfUpgrade : false,
    checkedAt: new Date(now()).toISOString(),
    ...(checkError ? { checkError } : {}),
  });
}

export interface UpgradeManagedAntigravityOptions extends DownloadAntigravityOptions {
  readonly hasActiveAntigravityTurn?: () => boolean | Promise<boolean>;
  readonly stopRunningProcesses?: () => Promise<void> | void;
  readonly onReplaceStart?: () => void;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * 流式下载 + 增量 SHA-512 + AbortSignal 实时进度与取消，随后原子替换托管二进制：
 * 1. 下载前与替换前均校验 `hasActiveAntigravityTurn`（有活跃对话不强杀，直接拒绝并清理临时文件）；
 * 2. 确认无活跃 turn 后调用 `stopRunningProcesses` 停掉空闲旧 `agy` 进程以释放内存和 Windows 文件锁；
 * 3. `agy -> .agy-old-<uuid>`、`.agy-download-<uuid> -> agy`，成功后立即 `rm` 删除 `.agy-old-<uuid>`。
 */
export async function upgradeManagedAntigravity(
  options: UpgradeManagedAntigravityOptions,
): Promise<AntigravityExecutable> {
  throwIfAntigravityAborted(options.signal);
  if (await options.hasActiveAntigravityTurn?.()) {
    throw new Error(ANTIGRAVITY_UPGRADE_ACTIVE_TURN_MESSAGE);
  }
  throwIfAntigravityAborted(options.signal);

  const downloaded = await downloadAntigravityReleaseToTemp(options);
  const { tempPath, finalPath, manifest } = downloaded;
  const oldPath = join(
    resolveAntigravityManagedBinDir(options.zcodeHome),
    `.agy-old-${randomUUID()}`,
  );
  let movedOldToBackup = false;
  let promotedNewBinary = false;

  try {
    throwIfAntigravityAborted(options.signal);
    if (await options.hasActiveAntigravityTurn?.()) {
      throw new Error(ANTIGRAVITY_UPGRADE_ACTIVE_TURN_MESSAGE);
    }
    throwIfAntigravityAborted(options.signal);
    options.onReplaceStart?.();
    await raceWithAntigravityAbort(
      Promise.resolve(options.stopRunningProcesses?.()),
      options.signal,
    );
    // 停进程后再次确认没有并发进入的新对话轮次，避免替换瞬间与刚启动的 turn 竞争。
    if (await options.hasActiveAntigravityTurn?.()) {
      throw new Error(ANTIGRAVITY_UPGRADE_ACTIVE_TURN_MESSAGE);
    }
    throwIfAntigravityAborted(options.signal);

    if (await fileExists(finalPath)) {
      await rename(finalPath, oldPath);
      movedOldToBackup = true;
    }
    try {
      await rename(tempPath, finalPath);
      promotedNewBinary = true;
    } catch (renameError) {
      if (movedOldToBackup) {
        await rename(oldPath, finalPath).catch(() => undefined);
        movedOldToBackup = false;
      }
      throw renameError;
    }

    // 新二进制已就位：立即删除 ~318 MB 的旧版本备份释放磁盘；若仍被极个别外部句柄占用，
    // 留给 Host 启动清扫兜底，不让已完成的升级误报失败。
    if (movedOldToBackup) {
      await rm(oldPath, { force: true, maxRetries: 10, retryDelay: 100 }).catch(() => undefined);
      movedOldToBackup = false;
    }
    return Object.freeze({
      path: finalPath,
      source: "managed",
      version: manifest.version,
    });
  } catch (error) {
    await rm(tempPath, { force: true, maxRetries: 10, retryDelay: 50 }).catch(() => undefined);
    if (movedOldToBackup && !promotedNewBinary) {
      if (!(await fileExists(finalPath))) {
        await rename(oldPath, finalPath).catch(() => undefined);
      }
    }
    if (options.signal?.aborted) throw createAntigravityAbortError(options.signal.reason);
    throw error;
  }
}

export interface CleanupStaleAntigravityBinariesOptions {
  readonly now?: () => number;
  readonly maxAgeMs?: number;
}

/**
 * 清理 `<zcodeHome>/v2/antigravity/bin/` 下遗留的 `.agy-old-*` / `.agy-download-*`。
 * 仅删除普通文件或符号链接（绝不递归删目录）；默认立即清理（供 Host 启动异步调用）。
 */
export async function cleanupStaleAntigravityBinaries(
  zcodeHome: string,
  options: CleanupStaleAntigravityBinariesOptions = {},
): Promise<readonly string[]> {
  const binDir = resolveAntigravityManagedBinDir(zcodeHome);
  let names: string[];
  try {
    names = await readdir(binDir);
  } catch {
    return Object.freeze([]);
  }
  const now = options.now ?? (() => Date.now());
  const removed: string[] = [];
  for (const name of names) {
    if (!name.startsWith(".agy-old-") && !name.startsWith(".agy-download-")) continue;
    const filePath = join(binDir, name);
    try {
      const info = await lstat(filePath);
      if (info.isDirectory()) continue;
      if (
        options.maxAgeMs !== undefined &&
        now() - info.mtimeMs < options.maxAgeMs
      ) {
        continue;
      }
      await rm(filePath, { force: true, maxRetries: 5, retryDelay: 100 });
      removed.push(filePath);
    } catch {
      // 残留句柄短暂未释放时跳过，下次启动继续清扫。
    }
  }
  return Object.freeze(removed.sort());
}

export interface StopManagedAntigravityProcessesOptions {
  readonly platform?: NodeJS.Platform;
  readonly runCommand?: RunAntigravitySystemCommand;
  readonly graceMs?: number;
  readonly excludePids?: readonly number[];
  readonly signal?: AbortSignal;
}

/**
 * 停止仍在运行指定托管 `agy(.exe)` 二进制的其它空闲进程（如 CLI agent 进程池持有的长驻 ACP 子进程）。
 * 只匹配可执行文件路径与目标完全一致的进程，绝不触碰外部 PATH / 其它安装目录下的 `agy`。
 */
export async function stopProcessesForExecutablePath(
  executablePath: string,
  options: StopManagedAntigravityProcessesOptions = {},
): Promise<number> {
  const platform = options.platform ?? process.platform;
  const runCommand = options.runCommand ?? defaultRunAntigravitySystemCommand;
  const exclude = new Set([process.pid, ...(options.excludePids ?? [])]);
  const pids = await findProcessIdsForExecutable(executablePath, platform, runCommand, options.signal);
  const targets = pids.filter((pid) => pid > 0 && !exclude.has(pid));
  if (targets.length === 0) return 0;

  throwIfAntigravityAborted(options.signal);
  if (platform === "win32") {
    await Promise.all(
      targets.map((pid) =>
        runCommand("taskkill", ["/pid", String(pid), "/t", "/f"], {
          timeoutMs: 8_000,
          ...(options.signal ? { signal: options.signal } : {}),
        }).catch(() => undefined),
      ),
    );
    return targets.length;
  }

  for (const pid of targets) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // 进程已退出。
    }
  }
  const graceMs = options.graceMs ?? 3_000;
  const deadline = Date.now() + graceMs;
  const alive = new Set(targets);
  while (alive.size > 0 && Date.now() < deadline) {
    for (const pid of alive) {
      try {
        process.kill(pid, 0);
      } catch {
        alive.delete(pid);
      }
    }
    if (alive.size > 0) await delay(100, undefined, { ref: false });
  }
  for (const pid of alive) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // 进程已退出。
    }
  }
  return targets.length;
}

async function findProcessIdsForExecutable(
  executablePath: string,
  platform: NodeJS.Platform,
  runCommand: RunAntigravitySystemCommand,
  signal?: AbortSignal,
): Promise<number[]> {
  try {
    if (platform === "win32") {
      const script =
        'Get-CimInstance Win32_Process -Filter "Name = \'agy.exe\'" | Select-Object ProcessId,ExecutablePath | ConvertTo-Json -Compress';
      const raw = await runCommand(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", script],
        { timeoutMs: 15_000, ...(signal ? { signal } : {}) },
      );
      const trimmed = raw.trim();
      if (!trimmed) return [];
      const parsed: unknown = JSON.parse(trimmed);
      const items = Array.isArray(parsed) ? parsed : [parsed];
      const pids: number[] = [];
      for (const item of items) {
        if (typeof item !== "object" || item === null) continue;
        const record = item as { ProcessId?: unknown; ExecutablePath?: unknown };
        if (typeof record.ExecutablePath !== "string" || !record.ExecutablePath) continue;
        const pid = Number(record.ProcessId);
        if (
          Number.isInteger(pid) &&
          isSameExecutablePath(record.ExecutablePath, executablePath, platform)
        ) {
          pids.push(pid);
        }
      }
      return pids;
    }
    if (platform === "linux") {
      const entries = await readdir("/proc");
      const pids: number[] = [];
      for (const entry of entries) {
        if (!/^\d+$/u.test(entry)) continue;
        try {
          const target = await readlink(join("/proc", entry, "exe"));
          if (isSameExecutablePath(target, executablePath, platform)) pids.push(Number(entry));
        } catch {
          // 进程退出或无权限读取。
        }
      }
      return pids;
    }
    const raw = await runCommand("ps", ["-axo", "pid=,comm="], {
      timeoutMs: 10_000,
      ...(signal ? { signal } : {}),
    });
    const pids: number[] = [];
    for (const line of raw.split(/\r?\n/u)) {
      const match = /^\s*(\d+)\s+(.+?)\s*$/u.exec(line);
      if (!match) continue;
      if (isSameExecutablePath(match[2]!, executablePath, platform)) pids.push(Number(match[1]));
    }
    return pids;
  } catch (error) {
    if (signal?.aborted || isAntigravityAbortError(error)) {
      throw createAntigravityAbortError(signal?.reason);
    }
    // 进程枚举失败不阻断已就位的原子替换（后续 rm / 启动清扫会兜底）。
    return [];
  }
}
