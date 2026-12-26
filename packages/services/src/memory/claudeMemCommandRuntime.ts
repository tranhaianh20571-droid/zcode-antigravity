import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
  CLAUDE_MEM_MIN_SAFE_BUN_VERSION_WINDOWS,
  CLAUDE_MEM_MIN_VERSION,
  CLAUDE_MEM_NPM_PACKAGE_NAME,
  compareClaudeMemSemver,
  isWindowsBunLeakVersion,
  parseClaudeMemSemver,
} from "@zcode/shared";

import {
  ClaudeMemServiceError,
  activateStagedManagedBun,
  asNonEmptyString,
  asNonNegativeInteger,
  asPositiveInteger,
  asRecord,
  extractErrorMessage,
  normalizePort,
  resolveManagedBunBinaryPath,
  stageManagedBunFromRelease,
  type ClaudeMemCommandResult,
  type ClaudeMemCommandRunner,
} from "./claudeMemWorkerData.js";

export {
  ClaudeMemServiceError,
  asNonEmptyString,
  asNonNegativeInteger,
  asPositiveInteger,
  asRecord,
  extractErrorMessage,
  normalizePort,
  resolveManagedBunBinaryPath,
  type ClaudeMemCommandResult,
  type ClaudeMemCommandRunner,
} from "./claudeMemWorkerData.js";

export interface ClaudeMemWorkerProcess {
  readonly pid?: number;
  kill(signal?: NodeJS.Signals | number): void;
  unref?(): void;
}

export interface ClaudeMemWorkerSpawnInput {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
}

export type ClaudeMemWorkerSpawner = (
  input: ClaudeMemWorkerSpawnInput,
) => Promise<ClaudeMemWorkerProcess> | ClaudeMemWorkerProcess;

export function resolveExplicitPath(value: string, baseDir: string): string {
  return isAbsolute(value) ? value : resolve(baseDir, value);
}

function quoteWindowsArgument(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

export function buildCommandInvocation(
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): { readonly file: string; readonly args: string[]; readonly windowsVerbatimArguments?: boolean } {
  if (platform === "win32" && /\.(?:cmd|bat)$/iu.test(command)) {
    const shell = env.ComSpec?.trim() || "cmd.exe";
    const line = [command, ...args].map(quoteWindowsArgument).join(" ");
    return { file: shell, args: ["/d", "/s", "/c", `"${line}"`], windowsVerbatimArguments: true };
  }
  return { file: command, args: [...args] };
}

export function createDefaultClaudeMemCommandRunner(): ClaudeMemCommandRunner {
  return {
    run(command, args, options = {}) {
      const platform = process.platform;
      const env: NodeJS.ProcessEnv = { ...process.env, ...options.env };
      const invocation = buildCommandInvocation(command, args, platform, env);
      return new Promise((resolveResult, rejectResult) => {
        let stdout = "";
        let stderr = "";
        let settled = false;
        const child = spawn(invocation.file, invocation.args, {
          cwd: options.cwd,
          env,
          windowsHide: true,
          windowsVerbatimArguments: invocation.windowsVerbatimArguments,
          stdio: ["ignore", "pipe", "pipe"],
        });
        const timeout = options.timeoutMs
          ? setTimeout(() => {
              if (settled) return;
              settled = true;
              try {
                child.kill();
              } catch {
                // ignore kill errors
              }
              resolveResult({ exitCode: -1, stdout, stderr: `${stderr}\ntimeout` });
            }, options.timeoutMs)
          : undefined;
        timeout?.unref?.();
        child.stdout?.on("data", (chunk: Buffer | string) => {
          stdout += chunk.toString();
        });
        child.stderr?.on("data", (chunk: Buffer | string) => {
          stderr += chunk.toString();
        });
        child.on("error", (error) => {
          if (settled) return;
          settled = true;
          if (timeout) clearTimeout(timeout);
          rejectResult(error);
        });
        child.on("close", (code) => {
          if (settled) return;
          settled = true;
          if (timeout) clearTimeout(timeout);
          resolveResult({ exitCode: code ?? -1, stdout, stderr });
        });
      });
    },
  };
}

export function createDefaultClaudeMemWorkerSpawner(): ClaudeMemWorkerSpawner {
  return (input) => {
    const platform = process.platform;
    const env: NodeJS.ProcessEnv = { ...process.env, ...input.env };
    const invocation = buildCommandInvocation(input.command, input.args, platform, env);
    const child = spawn(invocation.file, invocation.args, {
      cwd: input.cwd,
      env,
      detached: platform !== "win32",
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      stdio: "ignore",
    });
    // 防止缺失二进制时异步 spawn error 无监听导致未捕获异常崩溃。
    child.on("error", () => undefined);
    child.unref();
    return {
      pid: child.pid,
      kill: (signal) => {
        try {
          child.kill(signal as NodeJS.Signals | number | undefined);
        } catch {
          // ignore
        }
      },
      unref: () => child.unref(),
    };
  };
}

export async function fileExists(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    return info.isFile() || info.isSymbolicLink();
  } catch {
    return false;
  }
}

export async function directoryExists(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    return info.isDirectory();
  } catch {
    return false;
  }
}

export function candidateExecutableNames(name: string, platform: NodeJS.Platform): string[] {
  if (platform !== "win32" || /\.[a-z0-9]+$/iu.test(name)) return [name];
  const pathExt = (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
    .split(";")
    .map((ext) => ext.trim().toLowerCase())
    .filter(Boolean);
  return [name, ...pathExt.map((ext) => `${name}${ext}`)];
}

export async function findOnPath(
  name: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Promise<string | undefined> {
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  const pathValue = env[pathKey] ?? process.env[pathKey] ?? "";
  const names = candidateExecutableNames(name, platform);
  for (const entry of pathValue.split(delimiter)) {
    const trimmed = entry.trim().replace(/^"|"$/gu, "");
    if (!trimmed) continue;
    for (const candidateName of names) {
      const candidate = join(trimmed, candidateName);
      if (await fileExists(candidate)) return candidate;
    }
  }
  return undefined;
}

export function parsePidFile(text: string): {
  readonly pid: number | null;
  readonly port: number | undefined;
} {
  const trimmed = text.trim();
  if (!trimmed) return { pid: null, port: undefined };
  if (trimmed.startsWith("{")) {
    try {
      const parsed = asRecord(JSON.parse(trimmed));
      return {
        pid: asPositiveInteger(parsed?.pid) ?? null,
        port: normalizePort(parsed?.port ?? parsed?.workerPort),
      };
    } catch {
      // fall through to plain text parsing
    }
  }
  const numbers = trimmed.match(/\d+/gu)?.map((item) => Number(item)) ?? [];
  const first = numbers[0];
  if (first === undefined) return { pid: null, port: undefined };
  if (numbers.length >= 2) {
    return { pid: asPositiveInteger(first) ?? null, port: normalizePort(numbers[1]) };
  }
  // `worker.pid` has historically stored either the pid or the worker port
  // depending on how the worker was launched. Keep both interpretations and
  // probe candidates until one responds.
  return { pid: asPositiveInteger(first) ?? null, port: normalizePort(first) };
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

export function sleepMs(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    const timer = setTimeout(resolvePromise, ms);
    timer.unref?.();
  });
}

const MAX_COMMAND_FAILURE_DETAIL_LENGTH = 240;

export function formatClaudeMemCommandFailure(
  result: ClaudeMemCommandResult,
  fallback: string,
): string {
  const raw = stripVTControlCharacters(`${result.stderr}\n${result.stdout}`).trim();
  if (!raw) return fallback;
  const lines = raw
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  const summary = lines.slice(-3).join(" | ");
  if (!summary) return fallback;
  return summary.length > MAX_COMMAND_FAILURE_DETAIL_LENGTH
    ? `${summary.slice(0, MAX_COMMAND_FAILURE_DETAIL_LENGTH - 1)}…`
    : summary;
}

export async function waitForProcessExit(
  pid: number,
  options: {
    readonly isProcessAlive: (pid: number) => boolean;
    readonly sleep: (ms: number) => Promise<void>;
    readonly now: () => number;
    readonly timeoutMs?: number;
    readonly pollIntervalMs?: number;
  },
): Promise<boolean> {
  if (!options.isProcessAlive(pid)) return true;
  const deadline = options.now() + (options.timeoutMs ?? 2_000);
  const pollIntervalMs = options.pollIntervalMs ?? 100;
  while (options.now() < deadline) {
    await options.sleep(pollIntervalMs);
    if (!options.isProcessAlive(pid)) return true;
  }
  return !options.isProcessAlive(pid);
}

export async function runBunInstallCommand(
  runner: ClaudeMemCommandRunner,
  options: {
    readonly platform: NodeJS.Platform;
    readonly env: NodeJS.ProcessEnv;
    readonly timeoutMs: number;
  },
): Promise<void> {
  const bunCommand =
    options.platform === "win32"
      ? {
          command: "powershell.exe",
          args: [
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            "irm https://bun.sh/install.ps1 | iex",
          ],
        }
      : {
          command: "bash",
          args: ["-lc", "curl -fsSL https://bun.sh/install | bash"],
        };
  const result = await runner.run(bunCommand.command, bunCommand.args, {
    env: options.env,
    timeoutMs: options.timeoutMs,
  });
  if (result.exitCode !== 0) {
    throw new ClaudeMemServiceError(
      "CLAUDE_MEM_BUN_INSTALL_FAILED",
      `bun installation failed with exit code ${result.exitCode}.`,
    );
  }
}

export async function runBunUpgradeCommand(
  runner: ClaudeMemCommandRunner,
  bunPath: string,
  options: {
    readonly env: NodeJS.ProcessEnv;
    readonly timeoutMs: number;
  },
): Promise<void> {
  const result = await runner.run(bunPath, ["upgrade"], {
    env: options.env,
    timeoutMs: options.timeoutMs,
  });
  if (result.exitCode !== 0) {
    const detail = formatClaudeMemCommandFailure(result, `exit code ${result.exitCode}`);
    throw new ClaudeMemServiceError(
      "CLAUDE_MEM_BUN_UPGRADE_FAILED",
      `bun upgrade failed (${detail}).`,
    );
  }
}

export async function detectBunVersionWithRunner(
  runner: ClaudeMemCommandRunner,
  bunPath: string,
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  try {
    const result = await runner.run(bunPath, ["--version"], {
      env,
      timeoutMs: 3_000,
    });
    const output = `${result.stdout}\n${result.stderr}`;
    const match = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/u.exec(output);
    return match?.[1];
  } catch {
    return undefined;
  }
}

export async function resolveWorkerScriptPath(pluginPath: string): Promise<string> {
  const candidates = [
    join(pluginPath, "scripts", "worker-service.cjs"),
    join(pluginPath, "plugin", "scripts", "worker-service.cjs"),
    join(pluginPath, "node_modules", "claude-mem", "plugin", "scripts", "worker-service.cjs"),
    join(pluginPath, "node_modules", "claude-mem", "scripts", "worker-service.cjs"),
    join(pluginPath, "scripts", "worker.js"),
  ];
  for (const candidate of candidates) {
    if (await fileExists(candidate)) return candidate;
  }
  return candidates[0]!;
}

export async function detectBunBinary(input: {
  readonly explicitPath?: string;
  readonly managedBunDir?: string;
  readonly homeDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
}): Promise<{ readonly installed: boolean; readonly path?: string; readonly managed?: boolean }> {
  const explicit = input.explicitPath?.trim();
  if (explicit) {
    return { installed: true, path: resolveExplicitPath(explicit, input.homeDir) };
  }
  const platform = input.platform ?? process.platform;
  // 优先使用 Zeno 独立托管的 Bun（<zcodeHome>/v2/bun/bin/bun(.exe)），隔离 WinGet/系统旧版与外部进程文件锁。
  if (input.managedBunDir) {
    const managedBinary = resolveManagedBunBinaryPath(input.managedBunDir, platform);
    if (await fileExists(managedBinary)) {
      return { installed: true, path: managedBinary, managed: true };
    }
  }
  const onPath = await findOnPath("bun", input.env, platform);
  if (onPath) return { installed: true, path: onPath };
  const installDir = input.env.BUN_INSTALL?.trim();
  const candidates = [
    ...(installDir ? [join(installDir, "bin", "bun")] : []),
    join(input.homeDir, ".bun", "bin", "bun"),
  ];
  for (const base of candidates) {
    for (const candidate of candidateExecutableNames(base, platform)) {
      if (await fileExists(candidate)) return { installed: true, path: candidate };
    }
  }
  return { installed: false };
}

export async function detectClaudeMemPlugin(input: {
  readonly explicitRoot?: string;
  readonly managedPluginDir: string;
  readonly homeDir: string;
}): Promise<{ readonly installed: boolean; readonly path?: string }> {
  const explicit = input.explicitRoot?.trim();
  if (explicit) {
    return { installed: true, path: resolveExplicitPath(explicit, input.homeDir) };
  }
  // 仅使用 Zeno 独立托管的新版插件目录（<zcodeHome>/v2/claude-mem），不再回退扫描 ~/.claude/plugins 下的旧版缓存。
  if (await directoryExists(input.managedPluginDir)) {
    return { installed: true, path: input.managedPluginDir };
  }
  return { installed: false };
}

export async function readInstalledClaudeMemVersion(
  pluginDir: string | undefined,
): Promise<string | undefined> {
  if (!pluginDir) return undefined;
  const candidates = [
    join(pluginDir, "node_modules", CLAUDE_MEM_NPM_PACKAGE_NAME, "package.json"),
    join(pluginDir, "package.json"),
  ];
  for (const candidate of candidates) {
    try {
      const parsed = asRecord(JSON.parse(await readFile(candidate, "utf8")));
      const version = asNonEmptyString(parsed?.version);
      if (version && parseClaudeMemSemver(version)) return version;
    } catch {
      // try next candidate
    }
  }
  return undefined;
}

export const DEFAULT_CLAUDE_MEM_NPM_REGISTRY_URL = `https://registry.npmjs.org/${CLAUDE_MEM_NPM_PACKAGE_NAME}/latest`;

export async function fetchLatestClaudeMemVersion(options: {
  readonly fetchImpl: typeof fetch | undefined;
  readonly registryUrl?: string;
  readonly timeoutMs?: number;
}): Promise<string> {
  if (!options.fetchImpl) {
    throw new ClaudeMemServiceError(
      "CLAUDE_MEM_UPDATE_CHECK_FAILED",
      "Fetch implementation is unavailable for checking claude-mem updates.",
    );
  }
  const url = options.registryUrl?.trim() || DEFAULT_CLAUDE_MEM_NPM_REGISTRY_URL;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 8_000);
  timeout.unref?.();
  try {
    const response = await options.fetchImpl(url, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new ClaudeMemServiceError(
        "CLAUDE_MEM_UPDATE_CHECK_FAILED",
        `Registry returned HTTP ${response.status} while checking claude-mem updates.`,
      );
    }
    const payload = asRecord(await response.json());
    const version = asNonEmptyString(payload?.version);
    if (!version || !parseClaudeMemSemver(version)) {
      throw new ClaudeMemServiceError(
        "CLAUDE_MEM_UPDATE_CHECK_FAILED",
        "Registry response did not contain a valid claude-mem semver version.",
      );
    }
    return version;
  } catch (error) {
    if (error instanceof ClaudeMemServiceError) throw error;
    throw new ClaudeMemServiceError(
      "CLAUDE_MEM_UPDATE_CHECK_FAILED",
      `Failed to check claude-mem updates: ${extractErrorMessage(error)}`,
      { cause: error },
    );
  } finally {
    clearTimeout(timeout);
  }
}

export async function backupClaudeMemDatabase(options: {
  readonly dbPath: string;
  readonly dataDir: string;
  readonly tag?: string;
  readonly now: () => number;
  readonly keepCount?: number;
}): Promise<string | undefined> {
  if (!(await fileExists(options.dbPath))) return undefined;
  const backupsDir = join(options.dataDir, "backups");
  await mkdir(backupsDir, { recursive: true });
  const safeTag = (options.tag ?? "upgrade").replaceAll(/[^0-9A-Za-z._-]/gu, "_");
  const backupFile = join(backupsDir, `claude-mem-before-${safeTag}-${options.now()}.db`);
  await copyFile(options.dbPath, backupFile);
  const keepCount = Math.max(1, options.keepCount ?? 3);
  const entries = (await readdir(backupsDir).catch(() => []))
    .filter((name) => name.startsWith("claude-mem-before-") && name.endsWith(".db"))
    .sort();
  if (entries.length > keepCount) {
    for (const stale of entries.slice(0, entries.length - keepCount)) {
      await rm(join(backupsDir, stale), { force: true }).catch(() => undefined);
    }
  }
  return backupFile;
}

export async function cleanupStaleClaudeMemPluginDirs(managedPluginDir: string): Promise<void> {
  const parentDir = dirname(managedPluginDir);
  const base = basename(managedPluginDir);
  const entries = await readdir(parentDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (
      entry.name.startsWith(`.${base}-staging-`) ||
      entry.name.startsWith(`${base}.prev-`) ||
      entry.name.startsWith(".bun-staging-")
    ) {
      await rm(join(parentDir, entry.name), {
        recursive: true,
        force: true,
        maxRetries: 2,
        retryDelay: 50,
      }).catch(() => undefined);
    }
  }
}

export async function executePluginUpgradeFlow(input: {
  readonly bunPath: string;
  readonly managedPluginDir: string;
  readonly dbPath: string;
  readonly dataDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly workerWasRunning: boolean;
  readonly workerPid: number | null;
  readonly shouldRestoreWorker: boolean;
  readonly runner: ClaudeMemCommandRunner;
  readonly pluginInstaller?: (params: {
    readonly bunPath: string;
    readonly managedPluginDir: string;
    readonly runner: ClaudeMemCommandRunner;
  }) => Promise<void> | void;
  readonly isProcessAlive: (pid: number) => boolean;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
  readonly stopWorker: () => Promise<void>;
  readonly startWorker: () => Promise<void>;
  readonly onBackupFailed?: (error: unknown) => void;
  readonly onRestoreFailed?: (error: unknown) => void;
}): Promise<{ readonly pluginPath: string; readonly pluginVersion?: string }> {
  const parentDir = dirname(input.managedPluginDir);
  const base = basename(input.managedPluginDir);
  const stamp = `${input.now()}-${randomUUID().slice(0, 8)}`;
  const stagingDir = join(parentDir, `.${base}-staging-${stamp}`);
  const prevDir = join(parentDir, `${base}.prev-${stamp}`);
  await mkdir(stagingDir, { recursive: true });

  // 1) 先在隔离 staging 目录安装并校验新版；失败直接清场，绝不中断当前运行中的旧 Worker。
  let nextVersion: string | undefined;
  try {
    if (input.pluginInstaller) {
      await input.pluginInstaller({
        bunPath: input.bunPath,
        managedPluginDir: stagingDir,
        runner: input.runner,
      });
    } else {
      const result = await input.runner.run(
        input.bunPath,
        ["add", `${CLAUDE_MEM_NPM_PACKAGE_NAME}@latest`, "--production"],
        { cwd: stagingDir, env: input.env, timeoutMs: input.timeoutMs },
      );
      if (result.exitCode !== 0) {
        const detail = formatClaudeMemCommandFailure(result, `exit code ${result.exitCode}`);
        throw new ClaudeMemServiceError(
          "CLAUDE_MEM_PLUGIN_UPGRADE_FAILED",
          `claude-mem plugin upgrade failed (${detail}).`,
        );
      }
    }
    const workerScript = await resolveWorkerScriptPath(stagingDir);
    if (!(await fileExists(workerScript))) {
      throw new ClaudeMemServiceError(
        "CLAUDE_MEM_PLUGIN_UPGRADE_FAILED",
        "Upgraded claude-mem package is missing worker-service.cjs.",
      );
    }
    nextVersion = await readInstalledClaudeMemVersion(stagingDir);
    if (nextVersion) {
      const minCmp = compareClaudeMemSemver(nextVersion, CLAUDE_MEM_MIN_VERSION);
      if (minCmp !== null && minCmp < 0) {
        throw new ClaudeMemServiceError(
          "CLAUDE_MEM_PLUGIN_UPGRADE_FAILED",
          `Installed claude-mem ${nextVersion} is older than the Chroma-free minimum ${CLAUDE_MEM_MIN_VERSION}.`,
        );
      }
    }
  } catch (error) {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    if (error instanceof ClaudeMemServiceError) throw error;
    throw new ClaudeMemServiceError(
      "CLAUDE_MEM_PLUGIN_UPGRADE_FAILED",
      `claude-mem plugin upgrade failed: ${extractErrorMessage(error)}`,
      { cause: error },
    );
  }

  const restoreWorkerBestEffort = async () => {
    if (!input.shouldRestoreWorker) return;
    try {
      await input.startWorker();
    } catch (error) {
      input.onRestoreFailed?.(error);
    }
  };

  // 2) 停旧 Worker、备份数据库并原子切换托管目录（失败时回滚原目录并恢复旧 Worker）。
  if (input.workerWasRunning) {
    await input.stopWorker();
    if (input.workerPid !== null) {
      await waitForProcessExit(input.workerPid, {
        isProcessAlive: input.isProcessAlive,
        sleep: input.sleep,
        now: input.now,
      });
    }
  }
  await backupClaudeMemDatabase({
    dbPath: input.dbPath,
    dataDir: input.dataDir,
    tag: nextVersion ?? "latest",
    now: input.now,
  }).catch((error) => {
    input.onBackupFailed?.(error);
  });

  const hadPrevious = await directoryExists(input.managedPluginDir);
  let movedPrevious = false;
  try {
    if (hadPrevious) {
      await rename(input.managedPluginDir, prevDir);
      movedPrevious = true;
    }
    await rename(stagingDir, input.managedPluginDir);
  } catch (error) {
    if (movedPrevious && !(await directoryExists(input.managedPluginDir))) {
      await rename(prevDir, input.managedPluginDir).catch(() => undefined);
    }
    await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    await restoreWorkerBestEffort();
    throw new ClaudeMemServiceError(
      "CLAUDE_MEM_PLUGIN_UPGRADE_FAILED",
      `Failed to activate upgraded claude-mem plugin: ${extractErrorMessage(error)}`,
      { cause: error },
    );
  }

  if (movedPrevious) {
    await rm(prevDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(
      () => undefined,
    );
  }
  return {
    pluginPath: input.managedPluginDir,
    ...(nextVersion ? { pluginVersion: nextVersion } : {}),
  };
}

export async function executeBunUpgradeFlow(input: {
  readonly bunPath?: string;
  readonly managedBunDir?: string;
  readonly useManagedDownload?: boolean;
  readonly bunReleaseBaseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly workerWasRunning: boolean;
  readonly workerPid: number | null;
  readonly shouldRestoreWorker: boolean;
  readonly runner: ClaudeMemCommandRunner;
  readonly bunUpgrader?: (params: {
    readonly bunPath: string;
    readonly runner: ClaudeMemCommandRunner;
  }) => Promise<void> | void;
  readonly isProcessAlive: (pid: number) => boolean;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
  readonly stopWorker: () => Promise<void>;
  readonly startWorker: () => Promise<void>;
  readonly detectBun: () => Promise<{ readonly installed: boolean; readonly path?: string }>;
  readonly detectBunVersion: (bunPath: string) => Promise<string | undefined>;
  readonly onRestoreFailed?: (error: unknown) => void;
}): Promise<{ readonly bunPath: string; readonly bunVersion: string }> {
  const restoreWorkerBestEffort = async () => {
    if (!input.shouldRestoreWorker) return;
    try {
      await input.startWorker();
    } catch (error) {
      input.onRestoreFailed?.(error);
    }
  };
  const stopRunningWorkerIfNeeded = async () => {
    if (!input.workerWasRunning) return;
    await input.stopWorker();
    if (input.workerPid !== null) {
      await waitForProcessExit(input.workerPid, {
        isProcessAlive: input.isProcessAlive,
        sleep: input.sleep,
        now: input.now,
      });
    }
  };

  // 优先走 Zeno 独立托管 Bun 发布包直下：先在隔离 staging 下载解压并校验版本（失败零中断旧 worker），
  // 再停自身 worker 原子激活到 <zcodeHome>/v2/bun/bin/bun(.exe)，彻底避开 WinGet 软链与外部进程锁。
  if (input.useManagedDownload && input.managedBunDir && !input.bunUpgrader) {
    const staged = await stageManagedBunFromRelease({
      managedBunDir: input.managedBunDir,
      platform: input.platform,
      releaseBaseUrl: input.bunReleaseBaseUrl,
      fetchImpl: input.fetchImpl,
      runner: input.runner,
      env: input.env,
      timeoutMs: Math.max(input.timeoutMs, 300_000),
      now: input.now,
      detectBunVersion: input.detectBunVersion,
    });
    await stopRunningWorkerIfNeeded();
    let activatedPath: string;
    try {
      activatedPath = await activateStagedManagedBun({
        managedBunDir: input.managedBunDir,
        stagedBinaryPath: staged.stagedBinaryPath,
        stagingDir: staged.stagingDir,
        platform: input.platform,
        now: input.now,
      });
    } catch (error) {
      await restoreWorkerBestEffort();
      throw new ClaudeMemServiceError(
        "CLAUDE_MEM_BUN_UPGRADE_FAILED",
        `Failed to activate managed Bun binary: ${extractErrorMessage(error)}`,
        { cause: error },
      );
    }
    if (input.shouldRestoreWorker) {
      await input.startWorker();
    }
    return { bunPath: activatedPath, bunVersion: staged.bunVersion };
  }

  // 兼容显式 bunBinary/测试注入 runner 或 bunUpgrader 的原地升级路径。
  const targetBunPath = input.bunPath ?? (await input.detectBun()).path;
  if (!targetBunPath) {
    throw new ClaudeMemServiceError("CLAUDE_MEM_BUN_MISSING", "bun is not installed.");
  }
  await stopRunningWorkerIfNeeded();

  try {
    if (input.bunUpgrader) {
      await input.bunUpgrader({ bunPath: targetBunPath, runner: input.runner });
    } else {
      await runBunUpgradeCommand(input.runner, targetBunPath, {
        env: input.env,
        timeoutMs: input.timeoutMs,
      });
    }
  } catch (error) {
    await restoreWorkerBestEffort();
    if (error instanceof ClaudeMemServiceError) throw error;
    throw new ClaudeMemServiceError(
      "CLAUDE_MEM_BUN_UPGRADE_FAILED",
      `bun upgrade failed: ${extractErrorMessage(error)}`,
      { cause: error },
    );
  }

  const after = await input.detectBun();
  if (!after.installed || !after.path) {
    await restoreWorkerBestEffort();
    throw new ClaudeMemServiceError(
      "CLAUDE_MEM_BUN_UPGRADE_FAILED",
      "bun upgrade completed but the bun binary could not be located.",
    );
  }
  const afterVersion = await input.detectBunVersion(after.path);
  if (!afterVersion) {
    await restoreWorkerBestEffort();
    throw new ClaudeMemServiceError(
      "CLAUDE_MEM_BUN_UPGRADE_FAILED",
      "bun upgrade completed but the upgraded bun version could not be detected.",
    );
  }
  if (isWindowsBunLeakVersion(afterVersion, input.platform)) {
    await restoreWorkerBestEffort();
    throw new ClaudeMemServiceError(
      "CLAUDE_MEM_BUN_UPGRADE_FAILED",
      `Bun is still at ${afterVersion} after upgrade (requires >= ${CLAUDE_MEM_MIN_SAFE_BUN_VERSION_WINDOWS} on Windows). Check for duplicate bun binaries on PATH or network settings and retry \`bun upgrade\`.`,
    );
  }

  if (input.shouldRestoreWorker) {
    await input.startWorker();
  }
  return { bunPath: after.path, bunVersion: afterVersion };
}
