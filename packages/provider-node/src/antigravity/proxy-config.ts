import { execFile } from "node:child_process";
import { createAntigravityAbortError, throwIfAntigravityAborted } from "./auth-protocol.js";

export type AntigravityProxySource = "settings" | "env" | "system" | "direct";

export interface AntigravityProxySettings {
  readonly httpProxy?: string;
  readonly httpProxyNoProxy?: string;
  readonly httpProxyCaCertPath?: string;
  readonly noProxy?: string;
  readonly caCertPath?: string;
}

export interface EffectiveProxyConfig {
  readonly httpProxy?: string;
  readonly noProxy?: string;
  readonly caCertPath?: string;
  readonly source: AntigravityProxySource;
}

export type RunAntigravitySystemCommand = (
  file: string,
  args: readonly string[],
  options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
) => Promise<string>;

export interface ResolveEffectiveProxyOptions {
  readonly configured?: AntigravityProxySettings;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly signal?: AbortSignal;
  readonly runCommand?: RunAntigravitySystemCommand;
  readonly timeoutMs?: number;
}

export const WINDOWS_INTERNET_SETTINGS_KEY =
  "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
export const DEFAULT_PROXY_COMMAND_TIMEOUT_MS = 1_500;

const PROXY_ENV_URL_NAMES = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
] as const;
const NO_PROXY_ENV_NAMES = ["NO_PROXY", "no_proxy"] as const;

export function findAntigravityEnvValue(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined {
  const direct = env[name];
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper && typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

export const defaultRunAntigravitySystemCommand: RunAntigravitySystemCommand = (
  file,
  args,
  options,
) =>
  new Promise<string>((resolve, reject) => {
    // 纯 Node 异步子进程 IO（禁止 execFileSync），超时自动杀子进程，windowsHide 避免弹黑窗。
    execFile(
      file,
      [...args],
      {
        encoding: "utf8",
        timeout: options?.timeoutMs ?? DEFAULT_PROXY_COMMAND_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
        ...(options?.signal ? { signal: options.signal } : {}),
      },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(typeof stdout === "string" ? stdout : String(stdout ?? ""));
      },
    );
  });

async function runSystemCommandQuietly(
  runner: RunAntigravitySystemCommand,
  file: string,
  args: readonly string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    return await runner(file, args, {
      timeoutMs,
      ...(signal ? { signal } : {}),
    });
  } catch {
    // 外部主动取消必须立即向上传播；系统代理探测自身的失败/超时才静默降级，不阻塞登录。
    if (signal?.aborted) throw createAntigravityAbortError(signal.reason);
    return undefined;
  }
}

/** 解析 `reg query` 输出中的 REG_* 值项（兼容 REG_SZ / REG_EXPAND_SZ / REG_DWORD）。 */
export function parseWindowsRegistryValues(output: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of output.split(/\r?\n/u)) {
    const match = /^\s*(\S+)\s+(REG_[A-Z0-9_]+)\s*(.*)$/iu.exec(line);
    if (!match) continue;
    const name = match[1]?.trim();
    if (!name) continue;
    values[name] = (match[3] ?? "").trim();
  }
  return values;
}

function readRegistryValue(values: Record<string, string>, name: string): string | undefined {
  const direct = values[name];
  if (direct !== undefined) return direct;
  const key = Object.keys(values).find((candidate) => candidate.toUpperCase() === name.toUpperCase());
  return key ? values[key] : undefined;
}

function isRegistryFlagEnabled(value: string | undefined): boolean {
  const trimmed = value?.trim();
  if (!trimmed) return false;
  const numeric = Number(trimmed);
  return Number.isFinite(numeric) && numeric === 1;
}

/** 已带 scheme 原样保留，裸 host:port 补 http://（与 Zeno agentProxyEnv 规则一致）。 */
export function normalizeAntigravityProxyUrl(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return /^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed) ? trimmed : `http://${trimmed}`;
}

export function normalizeAntigravityNoProxy(value: string | undefined): string | undefined {
  const tokens = (value ?? "")
    .split(/[\s,;]+/u)
    .map((token) => token.trim())
    .filter(Boolean);
  return tokens.length > 0 ? tokens.join(",") : undefined;
}

function normalizeWindowsBypassToken(token: string): string {
  return token.startsWith("*.") ? token.slice(1) : token;
}

/**
 * Windows ProxyOverride 用分号分隔且 <local> 表示绕过本地内网；
 * 转成标准逗号分隔 NO_PROXY，供 undici 选路与 agy 子进程共用。
 */
export function convertWindowsProxyOverride(override: string | undefined): string | undefined {
  const tokens: string[] = [];
  for (const raw of (override ?? "").split(/[;,]/u)) {
    const token = raw.trim();
    if (!token) continue;
    if (token.toLowerCase() === "<local>") {
      tokens.push("localhost", "127.0.0.1", "::1", ".local");
      continue;
    }
    tokens.push(normalizeWindowsBypassToken(token));
  }
  return tokens.length > 0 ? Array.from(new Set(tokens)).join(",") : undefined;
}

/**
 * Windows ProxyServer 兼容三种格式：
 * - 裸 host:port 或带 scheme URL
 * - http=host:port;https=host:port（优先取 https 条目，裸地址仍是 HTTP 代理协议）
 * - socks=host:port（补 socks5:// 供支持 SOCKS 的子进程使用）
 */
export function parseWindowsProxyServer(server: string | undefined): string | undefined {
  const trimmed = server?.trim();
  if (!trimmed) return undefined;
  const byProtocol = new Map<string, string>();
  for (const segment of trimmed.split(";")) {
    const match = /^\s*([a-z0-9]+)\s*=\s*(.+?)\s*$/iu.exec(segment);
    if (!match) continue;
    const key = match[1]?.toLowerCase();
    const value = match[2]?.trim();
    if (key && value && !byProtocol.has(key)) byProtocol.set(key, value);
  }
  if (byProtocol.size > 0) {
    const selected =
      byProtocol.get("https") ??
      byProtocol.get("http") ??
      byProtocol.get("socks5") ??
      byProtocol.get("socks");
    if (!selected) return undefined;
    const socksProtocol = !byProtocol.get("https") && !byProtocol.get("http");
    if (socksProtocol && !/^[a-z][a-z0-9+.-]*:\/\//iu.test(selected)) {
      return `socks5://${selected}`;
    }
    return normalizeAntigravityProxyUrl(selected);
  }
  return normalizeAntigravityProxyUrl(trimmed);
}

export function parseWindowsInternetSettingsProxy(
  registryOutput: string,
): { readonly httpProxy: string; readonly noProxy?: string } | undefined {
  const values = parseWindowsRegistryValues(registryOutput);
  if (!isRegistryFlagEnabled(readRegistryValue(values, "ProxyEnable"))) return undefined;
  const httpProxy = parseWindowsProxyServer(readRegistryValue(values, "ProxyServer"));
  if (!httpProxy) return undefined;
  const noProxy = convertWindowsProxyOverride(readRegistryValue(values, "ProxyOverride"));
  return { httpProxy, ...(noProxy ? { noProxy } : {}) };
}

export function parseMacScutilProxy(
  scutilOutput: string,
): { readonly httpProxy: string; readonly noProxy?: string } | undefined {
  const values: Record<string, string> = {};
  const exceptions: string[] = [];
  let inExceptions = false;
  for (const line of scutilOutput.split(/\r?\n/u)) {
    if (inExceptions) {
      if (line.includes("}")) inExceptions = false;
      const item = /^\s*\d+\s*:\s*(.+?)\s*$/u.exec(line);
      if (item?.[1]) {
        const value = item[1].trim();
        exceptions.push(value.startsWith("*.") ? value.slice(1) : value);
      }
      continue;
    }
    if (/^\s*ExceptionsList\s*:\s*<array>\s*\{/iu.test(line)) {
      inExceptions = true;
      continue;
    }
    const pair = /^\s*([A-Za-z0-9]+)\s*:\s*(.*?)\s*$/u.exec(line);
    if (pair?.[1]) values[pair[1]] = pair[2] ?? "";
  }
  const httpsProxy = values.HTTPSProxy?.trim();
  const httpsPort = values.HTTPSPort?.trim();
  const httpProxyHost = values.HTTPProxy?.trim();
  const httpPort = values.HTTPPort?.trim();
  const noProxy = exceptions.length > 0 ? Array.from(new Set(exceptions)).join(",") : undefined;

  let selected: string | undefined;
  if (values.HTTPSEnable === "1" && httpsProxy && httpsPort) {
    selected = normalizeAntigravityProxyUrl(`${httpsProxy}:${httpsPort}`);
  } else if (values.HTTPEnable === "1" && httpProxyHost && httpPort) {
    selected = normalizeAntigravityProxyUrl(`${httpProxyHost}:${httpPort}`);
  }
  if (!selected) return undefined;
  return { httpProxy: selected, ...(noProxy ? { noProxy } : {}) };
}

/**
 * 每次调用实时解析有效代理，不缓存旧配置：
 * Zeno AppSettings > 进程环境变量 > OS 系统代理（Windows 注册表 / macOS scutil） > 直连。
 * 只有当前高优先级未配置代理 URL 时才查询下一层，避免多余注册表/子进程开销。
 */
export async function resolveEffectiveProxyConfig(
  options: ResolveEffectiveProxyOptions = {},
): Promise<EffectiveProxyConfig> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const signal = options.signal;
  throwIfAntigravityAborted(signal);

  const settingsProxy = normalizeAntigravityProxyUrl(options.configured?.httpProxy);
  if (settingsProxy) {
    const noProxy = normalizeAntigravityNoProxy(
      options.configured?.httpProxyNoProxy ?? options.configured?.noProxy,
    );
    const caCertPath =
      (options.configured?.httpProxyCaCertPath ?? options.configured?.caCertPath)?.trim() || undefined;
    return {
      httpProxy: settingsProxy,
      ...(noProxy ? { noProxy } : {}),
      ...(caCertPath ? { caCertPath } : {}),
      source: "settings",
    };
  }

  const envProxyRaw =
    findAntigravityEnvValue(env, "HTTPS_PROXY") ??
    findAntigravityEnvValue(env, "HTTP_PROXY") ??
    findAntigravityEnvValue(env, "ALL_PROXY");
  if (envProxyRaw) {
    const httpProxy = normalizeAntigravityProxyUrl(envProxyRaw)!;
    const noProxy = normalizeAntigravityNoProxy(findAntigravityEnvValue(env, "NO_PROXY"));
    const caCertPath = findAntigravityEnvValue(env, "NODE_EXTRA_CA_CERTS");
    return {
      httpProxy,
      ...(noProxy ? { noProxy } : {}),
      ...(caCertPath ? { caCertPath } : {}),
      source: "env",
    };
  }

  const runner = options.runCommand ?? defaultRunAntigravitySystemCommand;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROXY_COMMAND_TIMEOUT_MS;
  if (platform === "win32") {
    const output = await runSystemCommandQuietly(
      runner,
      "reg",
      ["query", WINDOWS_INTERNET_SETTINGS_KEY],
      timeoutMs,
      signal,
    );
    throwIfAntigravityAborted(signal);
    const systemProxy = output !== undefined ? parseWindowsInternetSettingsProxy(output) : undefined;
    if (systemProxy) return { ...systemProxy, source: "system" };
  } else if (platform === "darwin") {
    const output = await runSystemCommandQuietly(
      runner,
      "scutil",
      ["--proxy"],
      timeoutMs,
      signal,
    );
    throwIfAntigravityAborted(signal);
    const systemProxy = output !== undefined ? parseMacScutilProxy(output) : undefined;
    if (systemProxy) return { ...systemProxy, source: "system" };
  }

  return { source: "direct" };
}

type AntigravityProxyEnvInput = Pick<
  EffectiveProxyConfig,
  "httpProxy" | "noProxy" | "caCertPath"
> & {
  readonly source?: AntigravityProxySource;
};

/** 生成传给 agy 子进程的代理环境补丁（大小写同值，避免 Windows 大小写键冲突）。 */
export function buildAntigravityProxyEnv(
  config: AntigravityProxyEnvInput,
): Record<string, string> {
  const env: Record<string, string> = {};
  const httpProxy = config.httpProxy?.trim();
  if (httpProxy) {
    for (const key of PROXY_ENV_URL_NAMES) env[key] = httpProxy;
  }
  const noProxy = config.noProxy?.trim();
  if (noProxy) {
    for (const key of NO_PROXY_ENV_NAMES) env[key] = noProxy;
  }
  const caCertPath = config.caCertPath?.trim();
  if (caCertPath) env.NODE_EXTRA_CA_CERTS = caCertPath;
  return env;
}

/** 合并补丁时按大小写不敏感覆盖 baseEnv，避免同时残留 http_proxy 与 HTTP_PROXY 不同值。 */
export function mergeAntigravityProxyEnvPatch(
  baseEnv: Readonly<Record<string, string | undefined>>,
  patch?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  if (!patch) {
    const copy: Record<string, string> = {};
    for (const [key, value] of Object.entries(baseEnv)) {
      if (value !== undefined) copy[key] = value;
    }
    return copy;
  }
  const overriddenKeys = new Set(Object.keys(patch).map((key) => key.toUpperCase()));
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined && !overriddenKeys.has(key.toUpperCase())) env[key] = value;
  }
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/**
 * 将一次代理决议应用到 agy 子进程 baseEnv：先清掉旧代理 URL/NO_PROXY 键再写入决议结果，
 * 确保直连兜底时不会残留旧环境变量代理，且未配置 caCertPath 时保留用户原有 NODE_EXTRA_CA_CERTS。
 */
export function applyAntigravityProxyEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  config: AntigravityProxyEnvInput,
): Record<string, string> {
  const clearedKeys = new Set<string>([
    ...PROXY_ENV_URL_NAMES,
    ...NO_PROXY_ENV_NAMES,
    ...(config.caCertPath?.trim() ? ["NODE_EXTRA_CA_CERTS"] : []),
  ]);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined || clearedKeys.has(key.toUpperCase())) continue;
    env[key] = value;
  }
  return Object.assign(env, buildAntigravityProxyEnv(config));
}
