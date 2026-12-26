import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { chmod, copyFile, mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  CLAUDE_MEM_MIN_SAFE_BUN_VERSION_WINDOWS,
  isWindowsBunLeakVersion,
  type ClaudeMemHealth,
  type ClaudeMemObservation,
  type ClaudeMemProjectSummary,
} from "@zcode/shared";

export class ClaudeMemServiceError extends Error {
  readonly code: string;

  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ClaudeMemServiceError";
    this.code = code;
  }
}

export interface ClaudeMemCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface ClaudeMemCommandRunner {
  run(
    command: string,
    args: readonly string[],
    options?: {
      readonly cwd?: string;
      readonly env?: NodeJS.ProcessEnv;
      readonly timeoutMs?: number;
    },
  ): Promise<ClaudeMemCommandResult>;
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function asPositiveInteger(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
  if (typeof value === "string" && /^\d+$/u.test(value.trim())) {
    const parsed = Number(value.trim());
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

export function asNonNegativeInteger(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return Math.floor(value);
  if (typeof value === "string" && /^\d+$/u.test(value.trim())) {
    const parsed = Number(value.trim());
    if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed;
  }
  return undefined;
}

export function normalizePort(value: unknown): number | undefined {
  const parsed = asPositiveInteger(value);
  return parsed !== undefined && parsed <= 65_535 ? parsed : undefined;
}

export function extractErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const DEFAULT_BUN_RELEASE_BASE_URL =
  "https://github.com/oven-sh/bun/releases/latest/download";
const DEFAULT_BUN_DOWNLOAD_TIMEOUT_MS = 300_000;

export function resolveManagedBunBinaryPath(
  managedBunDir: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return join(managedBunDir, "bin", platform === "win32" ? "bun.exe" : "bun");
}

export function resolveBunReleaseAssetName(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  if (platform === "win32") return "bun-windows-x64.zip";
  if (platform === "darwin") {
    return arch === "arm64" ? "bun-darwin-aarch64.zip" : "bun-darwin-x64.zip";
  }
  return arch === "arm64" ? "bun-linux-aarch64.zip" : "bun-linux-x64.zip";
}

async function findExtractedBunBinary(
  dir: string,
  targetName: string,
  depth = 0,
): Promise<string | undefined> {
  if (depth > 3) return undefined;
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isFile() && entry.name.toLowerCase() === targetName.toLowerCase()) {
      return full;
    }
    if (entry.isDirectory()) {
      const nested = await findExtractedBunBinary(full, targetName, depth + 1);
      if (nested) return nested;
    }
  }
  return undefined;
}

async function extractZipArchive(input: {
  readonly zipPath: string;
  readonly destDir: string;
  readonly platform: NodeJS.Platform;
  readonly runner: ClaudeMemCommandRunner;
  readonly env: NodeJS.ProcessEnv;
}): Promise<void> {
  await mkdir(input.destDir, { recursive: true });
  if (input.platform === "win32") {
    // Windows 10/11 内置 bsdtar 原生支持 .zip，速度远快于 PowerShell Expand-Archive；失败再回退 PowerShell。
    const tarResult = await input.runner
      .run("tar.exe", ["-xf", input.zipPath, "-C", input.destDir], {
        env: input.env,
        timeoutMs: 60_000,
      })
      .catch(() => ({ exitCode: -1, stdout: "", stderr: "tar.exe unavailable" }));
    if (tarResult.exitCode === 0) return;
    const escapedZip = input.zipPath.replaceAll("'", "''");
    const escapedDest = input.destDir.replaceAll("'", "''");
    const psResult = await input.runner.run(
      "powershell.exe",
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        `Expand-Archive -Force -LiteralPath '${escapedZip}' -DestinationPath '${escapedDest}'`,
      ],
      { env: input.env, timeoutMs: 120_000 },
    );
    if (psResult.exitCode !== 0) {
      throw new ClaudeMemServiceError(
        "CLAUDE_MEM_BUN_UPGRADE_FAILED",
        `Failed to extract Bun archive (exit code ${psResult.exitCode}).`,
      );
    }
    return;
  }
  const unzipResult = await input.runner
    .run("unzip", ["-o", "-q", input.zipPath, "-d", input.destDir], {
      env: input.env,
      timeoutMs: 60_000,
    })
    .catch(() => ({ exitCode: -1, stdout: "", stderr: "unzip unavailable" }));
  if (unzipResult.exitCode === 0) return;
  const tarResult = await input.runner.run("tar", ["-xf", input.zipPath, "-C", input.destDir], {
    env: input.env,
    timeoutMs: 60_000,
  });
  if (tarResult.exitCode !== 0) {
    throw new ClaudeMemServiceError(
      "CLAUDE_MEM_BUN_UPGRADE_FAILED",
      `Failed to extract Bun archive (exit code ${tarResult.exitCode}).`,
    );
  }
}

async function moveFileAcrossDevices(src: string, dest: string): Promise<void> {
  try {
    await rename(src, dest);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "EXDEV") throw error;
    await copyFile(src, dest);
    await rm(src, { force: true }).catch(() => undefined);
  }
}

/**
 * 经 Zeno 动态代理下载官方 Bun release zip 并校验版本，解压到隔离 staging；
 * 返回已校验的 staging 可执行文件路径和版本号，调用方在停稳自身 worker 后原子激活到托管目录。
 * 绝不覆写 WinGet / Scoop / 系统 PATH 上的外部 bun.exe，彻底规避外部进程文件锁与软链权限冲突。
 */
export async function stageManagedBunFromRelease(input: {
  readonly managedBunDir: string;
  readonly platform: NodeJS.Platform;
  readonly arch?: string;
  readonly releaseBaseUrl?: string;
  readonly fetchImpl: typeof fetch | undefined;
  readonly runner: ClaudeMemCommandRunner;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly now: () => number;
  readonly detectBunVersion: (bunPath: string) => Promise<string | undefined>;
}): Promise<{
  readonly stagingDir: string;
  readonly stagedBinaryPath: string;
  readonly bunVersion: string;
}> {
  if (!input.fetchImpl) {
    throw new ClaudeMemServiceError(
      "CLAUDE_MEM_BUN_UPGRADE_FAILED",
      "Fetch implementation is unavailable for downloading Bun.",
    );
  }
  const assetName = resolveBunReleaseAssetName(input.platform, input.arch ?? process.arch);
  const baseUrl = (input.releaseBaseUrl?.trim() || DEFAULT_BUN_RELEASE_BASE_URL).replace(
    /\/+$/u,
    "",
  );
  const downloadUrl = `${baseUrl}/${assetName}`;
  const parentDir = dirname(input.managedBunDir);
  const stagingDir = join(parentDir, `.bun-staging-${input.now()}-${randomUUID().slice(0, 8)}`);
  const zipPath = join(stagingDir, assetName);
  const extractDir = join(stagingDir, "extracted");
  await mkdir(stagingDir, { recursive: true });

  const controller = new AbortController();
  const timeoutMs = input.timeoutMs ?? DEFAULT_BUN_DOWNLOAD_TIMEOUT_MS;
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  timeout.unref?.();

  try {
    const response = await input.fetchImpl(downloadUrl, {
      method: "GET",
      headers: { "user-agent": "zcode-claude-mem" },
      redirect: "follow",
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new ClaudeMemServiceError(
        "CLAUDE_MEM_BUN_UPGRADE_FAILED",
        `Failed to download ${assetName} (HTTP ${response.status}).`,
      );
    }
    if (response.body) {
      const nodeStream = Readable.fromWeb(response.body as never);
      await pipeline(nodeStream, createWriteStream(zipPath));
    } else {
      await writeFile(zipPath, Buffer.from(await response.arrayBuffer()));
    }
    await extractZipArchive({
      zipPath,
      destDir: extractDir,
      platform: input.platform,
      runner: input.runner,
      env: input.env,
    });
    const targetName = input.platform === "win32" ? "bun.exe" : "bun";
    const stagedBinaryPath = await findExtractedBunBinary(extractDir, targetName);
    if (!stagedBinaryPath) {
      throw new ClaudeMemServiceError(
        "CLAUDE_MEM_BUN_UPGRADE_FAILED",
        `Downloaded archive ${assetName} did not contain ${targetName}.`,
      );
    }
    if (input.platform !== "win32") {
      await chmod(stagedBinaryPath, 0o755).catch(() => undefined);
    }
    const bunVersion = await input.detectBunVersion(stagedBinaryPath);
    if (!bunVersion) {
      throw new ClaudeMemServiceError(
        "CLAUDE_MEM_BUN_UPGRADE_FAILED",
        "Downloaded Bun binary failed version verification.",
      );
    }
    if (isWindowsBunLeakVersion(bunVersion, input.platform)) {
      throw new ClaudeMemServiceError(
        "CLAUDE_MEM_BUN_UPGRADE_FAILED",
        `Downloaded Bun ${bunVersion} is still below safe Windows version ${CLAUDE_MEM_MIN_SAFE_BUN_VERSION_WINDOWS}.`,
      );
    }
    return { stagingDir, stagedBinaryPath, bunVersion };
  } catch (error) {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    if (error instanceof ClaudeMemServiceError) throw error;
    const isAbort =
      controller.signal.aborted || (error instanceof Error && error.name === "AbortError");
    throw new ClaudeMemServiceError(
      "CLAUDE_MEM_BUN_UPGRADE_FAILED",
      isAbort
        ? `Downloading ${assetName} timed out after ${Math.round(timeoutMs / 1000)}s. Check proxy/network connectivity and retry.`
        : `Failed to download/extract Bun: ${extractErrorMessage(error)}`,
      { cause: error },
    );
  } finally {
    clearTimeout(timeout);
  }
}

export async function activateStagedManagedBun(input: {
  readonly managedBunDir: string;
  readonly stagedBinaryPath: string;
  readonly stagingDir: string;
  readonly platform: NodeJS.Platform;
  readonly now: () => number;
}): Promise<string> {
  const destPath = resolveManagedBunBinaryPath(input.managedBunDir, input.platform);
  const prevPath = `${destPath}.prev-${input.now()}`;
  await mkdir(dirname(destPath), { recursive: true });
  let hadPrev = false;
  try {
    await stat(destPath);
    hadPrev = true;
  } catch {
    hadPrev = false;
  }
  let movedPrev = false;
  try {
    if (hadPrev) {
      await rename(destPath, prevPath);
      movedPrev = true;
    }
    await moveFileAcrossDevices(input.stagedBinaryPath, destPath);
  } catch (error) {
    if (movedPrev) {
      await rename(prevPath, destPath).catch(() => undefined);
    }
    throw error;
  } finally {
    await rm(input.stagingDir, { recursive: true, force: true }).catch(() => undefined);
    if (movedPrev) {
      await rm(prevPath, { force: true, maxRetries: 3, retryDelay: 100 }).catch(() => undefined);
    }
  }
  return destPath;
}

export async function resolveClaudeMemCommandEnv(
  baseEnv: NodeJS.ProcessEnv,
  resolveProxyEnv?: () => Promise<Record<string, string>>,
): Promise<NodeJS.ProcessEnv> {
  if (!resolveProxyEnv) return baseEnv;
  try {
    return { ...baseEnv, ...(await resolveProxyEnv()) };
  } catch {
    return baseEnv;
  }
}

interface ManagedClaudeMemWorkerHandle {
  readonly pid?: number;
  kill(signal?: NodeJS.Signals | number): void;
}

interface ManagedClaudeMemWorkerSpawnInput {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
}

/** 启动托管 worker-service.cjs --daemon：先清陈旧 pid 防自锁，不抢写 pid，健康就绪后仍缺失才兜底补写。 */
export async function startManagedClaudeMemWorkerRun(input: {
  readonly workerPidPath: string;
  readonly spawner: (
    spawnInput: ManagedClaudeMemWorkerSpawnInput,
  ) => Promise<ManagedClaudeMemWorkerHandle> | ManagedClaudeMemWorkerHandle;
  readonly command: string;
  readonly workerScript: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly probeHealth: (pid: number | null) => Promise<ClaudeMemHealth>;
  readonly timeoutMs: number;
  readonly pollIntervalMs: number;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly writeFallbackPid: (pid: number | null) => Promise<void>;
}): Promise<{ readonly handle: ManagedClaudeMemWorkerHandle; readonly ready: boolean }> {
  await rm(input.workerPidPath, { force: true }).catch(() => undefined);
  // 禁止用会读 ~/.claude/plugins 并误拉旧版 17.2.4 的 start 子命令。
  const handle = await input.spawner({
    command: input.command,
    args: ["--no-install", input.workerScript, "--daemon"],
    cwd: input.cwd,
    env: input.env,
  });
  const ready = await waitForManagedClaudeMemWorkerReady({
    probeHealth: () => input.probeHealth(handle.pid ?? null),
    timeoutMs: input.timeoutMs,
    pollIntervalMs: input.pollIntervalMs,
    now: input.now,
    sleep: input.sleep,
    pidPath: input.workerPidPath,
    writeFallbackPid: () => input.writeFallbackPid(handle.pid ?? null),
  });
  return { handle, ready };
}

/** 轮询托管 Worker 健康；真 --daemon 会自行写 worker.pid，仅在健康就绪后文件仍缺失时兜底补写。 */
export async function waitForManagedClaudeMemWorkerReady(input: {
  readonly probeHealth: () => Promise<ClaudeMemHealth>;
  readonly timeoutMs: number;
  readonly pollIntervalMs: number;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly pidPath: string;
  readonly writeFallbackPid: () => Promise<void>;
}): Promise<boolean> {
  const deadline = input.now() + input.timeoutMs;
  while (input.now() < deadline) {
    const health = await input.probeHealth();
    if (health.healthy) {
      const hasPidFile = await stat(input.pidPath).then(
        () => true,
        () => false,
      );
      if (!hasPidFile) await input.writeFallbackPid();
      return true;
    }
    await input.sleep(input.pollIntervalMs);
  }
  return false;
}

export function normalizeWorkerObservation(value: unknown): ClaudeMemObservation | null {
  const record = asRecord(value);
  if (!record) return null;
  const id = asNonEmptyString(record.id ?? record.observationId ?? record.memory_id) ?? "";
  if (!id) return null;
  const text =
    asNonEmptyString(record.text) ??
    asNonEmptyString(record.content) ??
    asNonEmptyString(record.narrative) ??
    asNonEmptyString(record.summary) ??
    "";
  return {
    ...record,
    id,
    text,
    content: text,
    ...(asNonEmptyString(record.project) ? { project: asNonEmptyString(record.project) } : {}),
    ...(asNonEmptyString(record.type) ? { type: asNonEmptyString(record.type) } : {}),
    ...(asNonEmptyString(record.title) ? { title: asNonEmptyString(record.title) } : {}),
    ...(asNonEmptyString(record.subtitle) ? { subtitle: asNonEmptyString(record.subtitle) } : {}),
    ...(asPositiveInteger(record.createdAt ?? record.created_at) !== undefined
      ? { createdAt: asPositiveInteger(record.createdAt ?? record.created_at) }
      : {}),
  };
}

export function normalizeProjectSummary(value: unknown): ClaudeMemProjectSummary | null {
  if (typeof value === "string") {
    const project = value.trim();
    return project ? { project, name: project, observationCount: 0 } : null;
  }
  const record = asRecord(value);
  if (!record) return null;
  const project = asNonEmptyString(
    record.project ?? record.name ?? record.id ?? record.projectName,
  );
  if (!project) return null;
  return {
    project,
    name: project,
    observationCount:
      asPositiveInteger(
        record.observationCount ?? record.count ?? record.observations ?? record.total,
      ) ?? 0,
    ...(asPositiveInteger(record.updatedAt ?? record.updated_at) !== undefined
      ? { updatedAt: asPositiveInteger(record.updatedAt ?? record.updated_at) }
      : {}),
  };
}

export function extractObservationList(data: unknown): readonly unknown[] {
  if (Array.isArray(data)) return data;
  const record = asRecord(data);
  if (!record) return [];
  for (const key of ["observations", "memories", "results", "items", "data"]) {
    const value = record[key];
    if (Array.isArray(value)) return value;
  }
  return [];
}

export function extractTotal(data: unknown, fallbackLength: number): number {
  const record = asRecord(data);
  if (!record) return fallbackLength;
  for (const key of ["total", "count", "totalCount", "total_count"]) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, value);
  }
  return fallbackLength;
}
