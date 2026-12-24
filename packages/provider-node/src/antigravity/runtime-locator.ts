import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  createAntigravityAbortError,
  throwIfAntigravityAborted,
} from "./auth-protocol.js";
import { buildScrubbedAntigravityEnv } from "./profile-paths.js";
import {
  defaultRunAntigravitySystemCommand,
  findAntigravityEnvValue,
  parseWindowsRegistryValues,
  type RunAntigravitySystemCommand,
} from "./proxy-config.js";
import {
  downloadManagedAntigravity,
  resolveManagedAntigravityExecutablePath,
  spawnAntigravityProcess,
  type AntigravityExecutable,
  type DownloadAntigravityOptions,
} from "./runtime-discovery.js";

const VERSION_CACHE_MAX_ENTRIES = 64;
const versionByFileFingerprint = new Map<string, string | null>();

export function clearAntigravityExecutableVersionCache(): void {
  versionByFileFingerprint.clear();
}

export interface ReadAntigravityExecutableVersionOptions {
  readonly platform?: NodeJS.Platform;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
}

function parseVersionOutput(stdout: string): string | null {
  const match = /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/u.exec(stdout.trim());
  return match ? match[1]! : null;
}

/**
 * 异步执行 `agy --version` 读取版本号（不阻塞事件循环），按文件 `mtimeMs + size` 轻量缓存。
 * 超时、非零退出或无法解析输出时返回 `null`；外部取消仍抛 `AbortError`。
 */
export async function readAntigravityExecutableVersion(
  executablePath: string,
  options: ReadAntigravityExecutableVersionOptions = {},
): Promise<string | null> {
  throwIfAntigravityAborted(options.signal);
  let fingerprint: string | null = null;
  try {
    const info = await stat(executablePath);
    if (info.isFile()) fingerprint = `${executablePath}::${info.mtimeMs}::${info.size}`;
  } catch {
    return null;
  }
  if (fingerprint && versionByFileFingerprint.has(fingerprint)) {
    return versionByFileFingerprint.get(fingerprint) ?? null;
  }

  const platform = options.platform ?? process.platform;
  const timeoutMs = options.timeoutMs ?? 5_000;
  // Windows 上对非 PE 文件/损坏文件调用 spawn 会同步抛 UNKNOWN，必须收敛为 null 而不是让版本检查抛错。
  const version = await new Promise<string | null>((resolve, reject) => {
    let child: ReturnType<typeof spawnAntigravityProcess>;
    try {
      child = spawnAntigravityProcess({
        executablePath,
        args: ["--version"],
        env: buildScrubbedAntigravityEnv(options.baseEnv ?? process.env, {
          authMethod: "oauth-personal",
        }),
        platform,
      });
    } catch {
      if (options.signal?.aborted) reject(createAntigravityAbortError(options.signal.reason));
      else resolve(null);
      return;
    }
    let stdout = "";
    let settled = false;
    const finish = (value: string | null, error?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      if (error !== undefined) reject(error);
      else resolve(value);
    };
    const killChild = () => {
      try {
        child.kill("SIGKILL");
      } catch {
        // 子进程可能已退出。
      }
    };
    const onAbort = () => {
      killChild();
      finish(null, createAntigravityAbortError(options.signal?.reason));
    };
    const timer = setTimeout(() => {
      killChild();
      finish(null);
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stdout.length < 64 * 1024) stdout += chunk;
    });
    child.stderr?.resume();
    child.once("error", () => finish(null));
    child.once("exit", (code) => {
      finish(code === 0 ? parseVersionOutput(stdout) : null);
    });
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) onAbort();
  });

  if (version && fingerprint) {
    for (const key of versionByFileFingerprint.keys()) {
      if (key.startsWith(`${executablePath}::`) && key !== fingerprint) {
        versionByFileFingerprint.delete(key);
      }
    }
    if (versionByFileFingerprint.size >= VERSION_CACHE_MAX_ENTRIES) {
      const oldest = versionByFileFingerprint.keys().next().value;
      if (oldest !== undefined) versionByFileFingerprint.delete(oldest);
    }
    versionByFileFingerprint.set(fingerprint, version);
  }
  return version;
}

export interface DiscoverAntigravityOptions extends DownloadAntigravityOptions {
  readonly customPathOverride?: string;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly autoDownload?: boolean;
  readonly runCommand?: RunAntigravitySystemCommand;
}

async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

function readPathEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
): string {
  const direct = baseEnv.PATH ?? baseEnv.Path ?? baseEnv.path;
  if (typeof direct === "string") return direct;
  const key = Object.keys(baseEnv).find((candidate) =>
    platform === "win32" ? candidate.toUpperCase() === "PATH" : candidate === "PATH",
  );
  return (key ? baseEnv[key] : "") ?? "";
}

function splitPathEntries(value: string, platform: NodeJS.Platform): string[] {
  return value
    .split(platform === "win32" ? ";" : ":")
    .map((entry) => entry.trim().replace(/^"|"$/gu, ""))
    .filter(Boolean);
}

function expandWindowsPathVariables(
  value: string,
  env: Readonly<Record<string, string | undefined>>,
): string {
  return value.replace(/%([^%]+)%/gu, (raw, name: string) =>
    findAntigravityEnvValue(env, name) ?? raw,
  );
}

async function queryWindowsPathValue(
  keyPath: string,
  env: Readonly<Record<string, string | undefined>>,
  runner: RunAntigravitySystemCommand,
  signal?: AbortSignal,
): Promise<string[]> {
  try {
    const output = await runner("reg", ["query", keyPath, "/v", "Path"], {
      timeoutMs: 1_500,
      ...(signal ? { signal } : {}),
    });
    const values = parseWindowsRegistryValues(output);
    const pathKey = Object.keys(values).find((key) => key.toUpperCase() === "PATH");
    const raw = pathKey ? values[pathKey] : undefined;
    return raw ? splitPathEntries(expandWindowsPathVariables(raw, env), "win32") : [];
  } catch {
    // 注册表不可读或超时不阻断本地 PATH / 官方默认目录查找；外部取消仍立即上抛。
    if (signal?.aborted) throwIfAntigravityAborted(signal);
    return [];
  }
}

async function resolveCombinedPathEntries(options: {
  readonly platform: NodeJS.Platform;
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  readonly signal?: AbortSignal;
  readonly runCommand?: RunAntigravitySystemCommand;
}): Promise<string> {
  const { platform, baseEnv, signal } = options;
  const processEntries = splitPathEntries(readPathEnv(baseEnv, platform), platform);
  const extraEntries: string[] = [];
  if (platform === "win32") {
    const runner = options.runCommand ?? defaultRunAntigravitySystemCommand;
    // 并行异步补齐用户/系统注册表 PATH（桌面快捷方式启动时进程 PATH 常常未包含用户后装的 CLI）。
    const [userEntries, machineEntries] = await Promise.all([
      queryWindowsPathValue("HKCU\\Environment", baseEnv, runner, signal),
      queryWindowsPathValue(
        "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment",
        baseEnv,
        runner,
        signal,
      ),
    ]);
    extraEntries.push(...userEntries, ...machineEntries);
  } else {
    const home = findAntigravityEnvValue(baseEnv, "HOME") ?? homedir();
    extraEntries.push(
      join(home, ".local", "bin"),
      "/opt/homebrew/bin",
      "/usr/local/bin",
      join(home, "bin"),
    );
  }
  const seen = new Set<string>();
  const combined: string[] = [];
  for (const entry of [...processEntries, ...extraEntries]) {
    const key = platform === "win32" ? entry.toLowerCase() : entry;
    if (seen.has(key)) continue;
    seen.add(key);
    combined.push(entry);
  }
  return combined.join(platform === "win32" ? ";" : ":");
}

function resolveOfficialDefaultAntigravityPath(
  platform: NodeJS.Platform,
  baseEnv: Readonly<Record<string, string | undefined>>,
): string {
  if (platform === "win32") {
    const userProfile = findAntigravityEnvValue(baseEnv, "USERPROFILE");
    const localAppData =
      findAntigravityEnvValue(baseEnv, "LOCALAPPDATA") ??
      (userProfile ? join(userProfile, "AppData", "Local") : undefined);
    return localAppData ? join(localAppData, "agy", "bin", "agy.exe") : "";
  }
  const home = findAntigravityEnvValue(baseEnv, "HOME") ?? homedir();
  return home ? join(home, ".local", "bin", "agy") : "";
}

export async function findAntigravityOnPath(
  pathEnv: string,
  platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
  const names = platform === "win32" ? ["agy.exe", "agy.cmd", "agy"] : ["agy"];
  const entries = pathEnv.split(platform === "win32" ? ";" : ":").filter((entry) => entry.trim());
  for (const entry of entries) {
    for (const name of names) {
      const candidate = join(entry.trim(), name);
      if (await isRegularFile(candidate)) return candidate;
    }
  }
  return undefined;
}

/**
 * 严格按稳定来源查找 agy（绝不扫描任何第三方应用私有目录）：
 * customPathOverride -> ANTIGRAVITY_CLI_PATH -> 进程/系统 PATH -> 官方默认安装目录 -> Zeno 托管目录 -> 托管下载。
 */
export async function discoverAntigravityExecutable(
  options: DiscoverAntigravityOptions,
): Promise<AntigravityExecutable> {
  const platform = options.platform ?? process.platform;
  const baseEnv = options.baseEnv ?? process.env;
  throwIfAntigravityAborted(options.signal);
  const override = options.customPathOverride?.trim();
  if (override && (await isRegularFile(override))) {
    return Object.freeze({ path: override, source: "custom" });
  }
  const envOverride = findAntigravityEnvValue(baseEnv, "ANTIGRAVITY_CLI_PATH");
  if (envOverride && (await isRegularFile(envOverride))) {
    return Object.freeze({ path: envOverride, source: "custom" });
  }
  const pathEnv = await resolveCombinedPathEntries({
    platform,
    baseEnv,
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.runCommand ? { runCommand: options.runCommand } : {}),
  });
  throwIfAntigravityAborted(options.signal);
  const fromPath = await findAntigravityOnPath(pathEnv, platform);
  if (fromPath) return Object.freeze({ path: fromPath, source: "path" });
  const officialPath = resolveOfficialDefaultAntigravityPath(platform, baseEnv);
  if (officialPath && (await isRegularFile(officialPath))) {
    return Object.freeze({ path: officialPath, source: "path" });
  }
  const managedPath = resolveManagedAntigravityExecutablePath(options.zcodeHome, platform);
  if (await isRegularFile(managedPath)) {
    return Object.freeze({ path: managedPath, source: "managed" });
  }
  throwIfAntigravityAborted(options.signal);
  if (options.autoDownload === false) {
    throw new Error("未找到 Antigravity 运行时 (agy)，且托管下载已禁用");
  }
  return downloadManagedAntigravity(options);
}
