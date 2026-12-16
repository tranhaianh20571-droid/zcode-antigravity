import { spawn, type ChildProcess } from "node:child_process";
import { chmod, mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { delimiter, join } from "node:path";
import { z } from "zod";
import type { AntigravityProfileAuthMethod } from "@zcode/provider";
import {
  buildAntigravityAcpArgs,
  buildScrubbedAntigravityEnv,
  resolveAntigravityManagedBinDir,
  resolveAntigravityProfileDir,
  resolveAntigravityProfileLogFile,
} from "./profile-paths.js";

export const ANTIGRAVITY_CLI_MANIFEST_BASE =
  "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";
export const ANTIGRAVITY_OFFICIAL_MANIFEST_HOST =
  "antigravity-cli-auto-updater-974169037036.us-central1.run.app";
export const ANTIGRAVITY_MIN_VERSION = "1.5.1";
export const ANTIGRAVITY_PROMPT_STEERING_MIN_VERSION = "1.5.0";
export const ANTIGRAVITY_EAGER_MCP_MIN_VERSION = "1.5.26";
export const ANTIGRAVITY_ZCODE_CLIENT_VERSION = "4.2.0";

const ALLOWED_DOWNLOAD_HOSTS = new Set([
  "storage.googleapis.com",
  "storage.cloud.google.com",
  "antigravity-cli-auto-updater-974169037036.us-central1.run.app",
]);
const DOWNLOAD_PATH_PREFIX = "/antigravity-public/antigravity-cli/";

const manifestSchema = z
  .object({
    version: z.string().regex(/^\d+\.\d+\.\d+$/u),
    url: z.string().min(1),
    sha512: z.string().regex(/^[a-fA-F0-9]{128}$/u),
  })
  .strict();

export interface AntigravityCliReleaseManifest {
  readonly version: string;
  readonly url: string;
  readonly sha512: string;
}

export function antigravityCliTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | null {
  if (!["darwin", "linux", "win32"].includes(platform) || !["x64", "arm64"].includes(arch)) {
    return null;
  }
  const os = platform === "win32" ? "windows" : platform;
  return `${os}_${arch === "x64" ? "amd64" : "arm64"}`;
}

export function resolveManagedAntigravityExecutablePath(
  zcodeHome: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return join(resolveAntigravityManagedBinDir(zcodeHome), platform === "win32" ? "agy.exe" : "agy");
}

/** Validates a manifest URL against the official Google / Antigravity HTTPS origin. */
export function assertOfficialAntigravityManifestUrl(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("Antigravity 发行清单 URL 无效");
  }
  if (
    url.protocol !== "https:" ||
    url.hostname !== ANTIGRAVITY_OFFICIAL_MANIFEST_HOST ||
    url.username !== "" ||
    url.password !== "" ||
    url.hash !== ""
  ) {
    throw new Error(`拒绝非官方 Antigravity 发行清单地址: ${rawUrl}`);
  }
  if (!url.pathname.startsWith("/manifests/") || !url.pathname.endsWith(".json")) {
    throw new Error(`Antigravity 发行清单路径不在官方范围: ${rawUrl}`);
  }
  return url;
}

/** Validates a release download URL against the official Google / Antigravity HTTPS allowlist. */
export function assertOfficialAntigravityDownloadUrl(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("Antigravity 下载 URL 无效");
  }
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.hash !== "" ||
    !ALLOWED_DOWNLOAD_HOSTS.has(url.hostname) ||
    !url.pathname.startsWith(DOWNLOAD_PATH_PREFIX)
  ) {
    throw new Error(`拒绝非官方 Antigravity 下载地址: ${rawUrl}`);
  }
  return url;
}

export interface DownloadAntigravityOptions {
  readonly zcodeHome: string;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly fetchImpl?: typeof fetch;
  readonly manifestBaseUrl?: string;
  readonly signal?: AbortSignal;
}

export interface AntigravityExecutable {
  readonly path: string;
  readonly source: "custom" | "path" | "managed";
  readonly version?: string;
}

export async function fetchAntigravityReleaseManifest(
  options: DownloadAntigravityOptions,
): Promise<AntigravityCliReleaseManifest> {
  const platform = options.platform ?? process.platform;
  const target = antigravityCliTarget(platform, options.arch ?? process.arch);
  if (!target) throw new Error(`Antigravity CLI 不支持当前平台: ${platform}/${options.arch ?? process.arch}`);
  const base = (options.manifestBaseUrl ?? ANTIGRAVITY_CLI_MANIFEST_BASE).replace(/\/+$/u, "");
  const manifestUrl = assertOfficialAntigravityManifestUrl(`${base}/${target}.json`);
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(manifestUrl.toString(), {
    method: "GET",
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (!response.ok) {
    throw new Error(`Antigravity 发行清单请求失败 (${response.status})`);
  }
  const parsed = manifestSchema.parse(await response.json());
  assertOfficialAntigravityDownloadUrl(parsed.url);
  return Object.freeze({
    version: parsed.version,
    url: parsed.url,
    sha512: parsed.sha512.toLowerCase(),
  });
}

/**
 * Downloads the official Antigravity CLI release, verifies its SHA-512 digest
 * and atomically promotes it into `<zcodeHome>/v2/antigravity/bin/`.
 */
export async function downloadManagedAntigravity(
  options: DownloadAntigravityOptions,
): Promise<AntigravityExecutable> {
  const platform = options.platform ?? process.platform;
  const fetchImpl = options.fetchImpl ?? fetch;
  const manifest = await fetchAntigravityReleaseManifest(options);
  const response = await fetchImpl(manifest.url, {
    method: "GET",
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (!response.ok) {
    throw new Error(`Antigravity 运行时下载失败 (${response.status})`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  const digest = createHash("sha512").update(bytes).digest("hex").toLowerCase();
  if (digest !== manifest.sha512) {
    throw new Error(
      `Antigravity 运行时 SHA-512 校验失败: 期望 ${manifest.sha512}，实际 ${digest}`,
    );
  }
  const binDir = resolveAntigravityManagedBinDir(options.zcodeHome);
  await mkdir(binDir, { recursive: true, mode: 0o755 });
  const finalPath = resolveManagedAntigravityExecutablePath(options.zcodeHome, platform);
  const tempPath = join(binDir, `.agy-download-${randomUUID()}`);
  try {
    await writeFile(tempPath, bytes, { mode: 0o700 });
    if (platform !== "win32") await chmod(tempPath, 0o555);
    try {
      await rename(tempPath, finalPath);
    } catch {
      // Windows rename over an existing executable can fail while a stale read-only copy exists.
      await rm(finalPath, { force: true });
      await rename(tempPath, finalPath);
    }
    if (platform !== "win32") {
      await chmod(finalPath, 0o555);
      await chmod(binDir, 0o755);
    }
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
  return Object.freeze({ path: finalPath, source: "managed", version: manifest.version });
}

export interface DiscoverAntigravityOptions {
  readonly zcodeHome: string;
  readonly customPathOverride?: string;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly fetchImpl?: typeof fetch;
  readonly manifestBaseUrl?: string;
  readonly autoDownload?: boolean;
  readonly signal?: AbortSignal;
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

export async function findAntigravityOnPath(
  pathEnv: string,
  platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
  const names = platform === "win32" ? ["agy.exe", "agy.cmd", "agy"] : ["agy"];
  const entries = pathEnv.split(platform === "win32" ? ";" : delimiter).filter((entry) => entry.trim());
  for (const entry of entries) {
    for (const name of names) {
      const candidate = join(entry.trim(), name);
      if (await isRegularFile(candidate)) return candidate;
    }
  }
  return undefined;
}

/**
 * Locates `agy` in strict priority order:
 * custom path override -> local PATH -> managed official download.
 */
export async function discoverAntigravityExecutable(
  options: DiscoverAntigravityOptions,
): Promise<AntigravityExecutable> {
  const platform = options.platform ?? process.platform;
  const override = options.customPathOverride?.trim();
  if (override && (await isRegularFile(override))) {
    return Object.freeze({ path: override, source: "custom" });
  }
  const pathEnv = readPathEnv(options.baseEnv ?? process.env, platform);
  const fromPath = await findAntigravityOnPath(pathEnv, platform);
  if (fromPath) return Object.freeze({ path: fromPath, source: "path" });
  const managedPath = resolveManagedAntigravityExecutablePath(options.zcodeHome, platform);
  if (await isRegularFile(managedPath)) {
    return Object.freeze({ path: managedPath, source: "managed" });
  }
  if (options.autoDownload === false) {
    throw new Error("未找到 Antigravity 运行时 (agy)，且托管下载已禁用");
  }
  return downloadManagedAntigravity(options);
}

export interface AntigravitySemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

export function parseAntigravitySemver(version: string | null | undefined): AntigravitySemver | null {
  const match = /^(?:v|agy_acp_server_)?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/u.exec(version?.trim() ?? "");
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

export function compareAntigravitySemver(left: AntigravitySemver, right: AntigravitySemver): number {
  if (left.major !== right.major) return left.major - right.major;
  if (left.minor !== right.minor) return left.minor - right.minor;
  return left.patch - right.patch;
}

export function compareAntigravityVersionStrings(left: string, right: string): number {
  const a = parseAntigravitySemver(left);
  const b = parseAntigravitySemver(right);
  if (!a || !b) throw new Error(`无法比较 Antigravity 版本: ${left} / ${right}`);
  return compareAntigravitySemver(a, b);
}

export interface AntigravityVersionCapabilities {
  readonly supportsPromptSteering: boolean;
  readonly supportsEagerMcpServers: boolean;
}

export function resolveAntigravityVersionCapabilities(
  version: string,
  minimumVersion = ANTIGRAVITY_MIN_VERSION,
): AntigravityVersionCapabilities {
  const parsed = parseAntigravitySemver(version);
  if (!parsed) throw new Error(`无法识别 Antigravity 服务端版本: ${version}`);
  const min = parseAntigravitySemver(minimumVersion)!;
  if (compareAntigravitySemver(parsed, min) < 0) {
    throw new Error(
      `Antigravity CLI 版本过低 (${version})，最低要求 >= ${minimumVersion}，请升级 Antigravity 运行时后重试`,
    );
  }
  return Object.freeze({
    supportsPromptSteering:
      compareAntigravitySemver(parsed, parseAntigravitySemver(ANTIGRAVITY_PROMPT_STEERING_MIN_VERSION)!) >= 0,
    supportsEagerMcpServers:
      compareAntigravitySemver(parsed, parseAntigravitySemver(ANTIGRAVITY_EAGER_MCP_MIN_VERSION)!) >= 0,
  });
}

export function isOfficialAntigravityServerName(name: string): boolean {
  return /^(?:agy|antigravity(?:[-_ ]?(?:cli|acp|acp[-_ ]?server))?)$/iu.test(name.trim());
}

function quoteWindowsCmdArgument(value: string): string {
  return `"${value.replaceAll('"', '\\"')}"`;
}

export interface SpawnAntigravityProcessOptions {
  readonly executablePath: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd?: string;
  readonly platform?: NodeJS.Platform;
}

export function spawnAntigravityProcess(options: SpawnAntigravityProcessOptions): ChildProcess {
  const platform = options.platform ?? process.platform;
  if (platform === "win32" && /\.(?:cmd|bat)$/iu.test(options.executablePath)) {
    const commandLine = [options.executablePath, ...options.args]
      .map(quoteWindowsCmdArgument)
      .join(" ");
    return spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${commandLine}"`], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsVerbatimArguments: true,
      windowsHide: true,
    });
  }
  return spawn(options.executablePath, [...options.args], {
    cwd: options.cwd,
    env: options.env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
}

export interface AntigravityAcpSessionOptions {
  readonly executablePath: string;
  readonly zcodeHome: string;
  readonly profileDir?: string;
  readonly profileId?: string;
  readonly authMethod?: AntigravityProfileAuthMethod;
  readonly logFile?: string;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly managedEnv?: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
  readonly platform?: NodeJS.Platform;
  readonly extraArgs?: readonly string[];
}

export interface JsonRpcErrorShape {
  readonly code?: number;
  readonly message?: string;
  readonly data?: unknown;
}

export class AntigravityAcpRequestError extends Error {
  readonly code: number | undefined;
  readonly data: unknown;

  constructor(method: string, error: JsonRpcErrorShape) {
    super(
      `Antigravity ACP ${method} 请求失败${error.code === undefined ? "" : ` (${error.code})`}: ${error.message ?? "未知错误"}`,
    );
    this.name = "AntigravityAcpRequestError";
    this.code = error.code;
    this.data = error.data;
  }
}

export interface AntigravityAcpClient {
  readonly child: ChildProcess;
  request(method: string, params?: unknown, timeoutMs?: number): Promise<unknown>;
  notify(method: string, params?: unknown): void;
  readonly stderrText: () => string;
  waitForExit(timeoutMs?: number): Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>;
  stop(timeoutMs?: number): Promise<void>;
}

export function createAntigravityAcpClient(
  options: AntigravityAcpSessionOptions,
  spawnOptions: {
    readonly onStdoutLine?: (line: string) => void;
    readonly onStderrLine?: (line: string) => void;
  } = {},
): AntigravityAcpClient {
  const profileDir =
    options.profileDir ??
    (options.profileId !== undefined
      ? resolveAntigravityProfileDir(options.zcodeHome, options.profileId)
      : undefined);
  if (!profileDir) throw new Error("Antigravity ACP 会话需要 profileDir 或 profileId");
  const logFile = options.logFile ?? resolveAntigravityProfileLogFile(profileDir);
  const args = buildAntigravityAcpArgs(profileDir, logFile, options.extraArgs ?? []);
  const env = buildScrubbedAntigravityEnv(options.baseEnv ?? process.env, {
    authMethod: options.authMethod,
    managedEnv: options.managedEnv,
  });
  const child = spawnAntigravityProcess({
    executablePath: options.executablePath,
    args,
    env,
    cwd: options.cwd,
    platform: options.platform,
  });
  let nextId = 1;
  let buffer = "";
  let stderr = "";
  let stderrLineBuffer = "";
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: unknown) => void; timer?: ReturnType<typeof setTimeout> }
  >();
  let exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  exitPromise = new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
    child.once("error", () => resolve({ code: null, signal: null }));
  });

  const rejectAll = (error: unknown) => {
    for (const [id, entry] of pending) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(error);
      pending.delete(id);
    }
  };
  child.once("exit", (code, signal) => {
    rejectAll(
      new Error(
        `Antigravity ACP 进程提前退出 (code=${code ?? "null"}, signal=${signal ?? "null"})${stderr.trim() ? `: ${stderr.trim().slice(0, 500)}` : ""}`,
      ),
    );
  });
  child.once("error", (error) => rejectAll(error));
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    if (stderr.length < 64 * 1024) stderr += chunk;
    if (!spawnOptions.onStderrLine) return;
    stderrLineBuffer += chunk;
    let newline = stderrLineBuffer.indexOf("\n");
    while (newline !== -1) {
      const line = stderrLineBuffer.slice(0, newline).replace(/\r$/u, "");
      stderrLineBuffer = stderrLineBuffer.slice(newline + 1);
      if (line.length > 0) spawnOptions.onStderrLine(line);
      newline = stderrLineBuffer.indexOf("\n");
    }
  });
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline).replace(/\r$/u, "");
      buffer = buffer.slice(newline + 1);
      if (line.trim()) {
        spawnOptions.onStdoutLine?.(line);
        handleStdoutLine(line);
      }
      newline = buffer.indexOf("\n");
    }
  });
  const handleStdoutLine = (line: string) => {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof message !== "object" || message === null) return;
    const record = message as { id?: unknown; result?: unknown; error?: unknown };
    if (typeof record.id !== "number" || !pending.has(record.id)) return;
    const entry = pending.get(record.id)!;
    pending.delete(record.id);
    if (entry.timer) clearTimeout(entry.timer);
    if (record.error && typeof record.error === "object") {
      entry.reject(new AntigravityAcpRequestError("response", record.error as JsonRpcErrorShape));
    } else {
      entry.resolve(record.result);
    }
  };

  return {
    child,
    stderrText: () => stderr,
    request(method, params, timeoutMs = 15_000) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Antigravity ACP ${method} 请求超时`));
        }, timeoutMs);
        timer.unref?.();
        pending.set(id, { resolve, reject, timer });
        const payload = `${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) })}\n`;
        child.stdin?.write(payload, (error) => {
          if (!error) return;
          const entry = pending.get(id);
          if (!entry) return;
          pending.delete(id);
          clearTimeout(timer);
          reject(error);
        });
      });
    },
    notify(method, params) {
      child.stdin?.write(
        `${JSON.stringify({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) })}\n`,
      );
    },
    waitForExit(timeoutMs = 5_000) {
      return Promise.race([
        exitPromise,
        new Promise<never>((_, reject) => {
          const timer = setTimeout(
            () => reject(new Error("等待 Antigravity ACP 进程退出超时")),
            timeoutMs,
          );
          timer.unref?.();
        }),
      ]);
    },
    async stop(timeoutMs = 3_000) {
      if (child.exitCode !== null || child.killed) return;
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
      child.kill("SIGTERM");
      const exited = await Promise.race([
        exitPromise.then(() => true),
        new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(false), timeoutMs);
          timer.unref?.();
        }),
      ]);
      if (!exited) {
        child.kill("SIGKILL");
        await Promise.race([
          exitPromise,
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 1_000);
            timer.unref?.();
          }),
        ]);
      }
    },
  };
}

export interface VerifyAntigravityAcpOptions {
  readonly executablePath: string;
  readonly zcodeHome: string;
  readonly profileId?: string;
  readonly profileDir?: string;
  readonly authMethod?: AntigravityProfileAuthMethod;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly managedEnv?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly clientVersion?: string;
  readonly timeoutMs?: number;
}

export interface AntigravityAcpInitializeResult {
  readonly executablePath: string;
  readonly serverName: string;
  readonly version: string;
  readonly capabilities: AntigravityVersionCapabilities & { readonly supportsLogout: boolean };
  readonly clientInfo: { readonly name: "zcode"; readonly version: string };
  readonly initializeResult: unknown;
}

const initializeResultSchema = z
  .object({
    agentInfo: z
      .object({
        name: z.string().min(1),
        title: z.string().optional(),
        version: z.string().min(1),
      })
      .passthrough(),
    agentCapabilities: z.unknown().optional(),
  })
  .passthrough();

export async function initializeAntigravityAcpClient(
  client: AntigravityAcpClient,
  options: {
    readonly executablePath: string;
    readonly clientVersion?: string;
    readonly timeoutMs?: number;
  },
): Promise<AntigravityAcpInitializeResult> {
  const clientVersion = options.clientVersion ?? ANTIGRAVITY_ZCODE_CLIENT_VERSION;
  const clientInfo = { name: "zcode" as const, version: clientVersion };
  const raw = await client.request(
    "initialize",
    {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo,
    },
    options.timeoutMs ?? 15_000,
  );
  const parsed = initializeResultSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error("Antigravity ACP initialize 响应缺少可验证的 agentInfo");
  }
  const agentInfo = parsed.data.agentInfo;
  if (!isOfficialAntigravityServerName(agentInfo.name)) {
    throw new Error(`拒绝非官方 Antigravity ACP 服务端身份: ${agentInfo.name}`);
  }
  const capabilities = resolveAntigravityVersionCapabilities(agentInfo.version);
  const agentCapabilities = parsed.data.agentCapabilities as
    | { auth?: { logout?: unknown } }
    | undefined;
  return Object.freeze({
    executablePath: options.executablePath,
    serverName: agentInfo.name,
    version: agentInfo.version,
    capabilities: Object.freeze({
      ...capabilities,
      supportsLogout: agentCapabilities?.auth?.logout === true,
    }),
    clientInfo,
    initializeResult: raw,
  });
}

export async function verifyAntigravityAcpRuntime(
  options: VerifyAntigravityAcpOptions,
): Promise<AntigravityAcpInitializeResult> {
  const client = createAntigravityAcpClient({
    executablePath: options.executablePath,
    zcodeHome: options.zcodeHome,
    ...(options.profileDir ? { profileDir: options.profileDir } : {}),
    ...(options.profileId ? { profileId: options.profileId } : {}),
    authMethod: options.authMethod,
    baseEnv: options.baseEnv,
    managedEnv: options.managedEnv,
    platform: options.platform,
  });
  try {
    return await initializeAntigravityAcpClient(client, {
      executablePath: options.executablePath,
      clientVersion: options.clientVersion,
      timeoutMs: options.timeoutMs,
    });
  } finally {
    await client.stop();
  }
}
