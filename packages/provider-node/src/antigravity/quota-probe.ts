import { createHash } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AntigravityProfileAuthMethod } from "@zcode/provider";
import {
  ANTIGRAVITY_DEFAULT_SSH_CONNECTION,
  buildScrubbedAntigravityEnv,
  resolveAntigravityProfileDir,
} from "./profile-paths.js";
import {
  readAntigravityTokenIdentity,
  ANTIGRAVITY_TOKEN_UNIFIED_FILE,
  ANTIGRAVITY_TOKEN_UNIFIED_SESSION_MARKER,
} from "./auth-protocol.js";
import { spawnAntigravityProcess } from "./runtime-discovery.js";

export const ANTIGRAVITY_QUOTA_DEFAULT_MIN_INTERVAL_MS = 5 * 60 * 1000;

export interface AntigravityQuotaWindow {
  readonly id: string;
  readonly name?: string;
  readonly window?: string;
  readonly remainingFraction?: number;
  readonly usedPercent: number;
  readonly resetsAt?: string;
}

export interface AntigravityQuotaGroup {
  readonly name: string;
  readonly description?: string;
  readonly fiveHour?: AntigravityQuotaWindow;
  readonly weekly?: AntigravityQuotaWindow;
}

export interface AntigravityQuotaResult {
  readonly profileId: string;
  readonly checkedAt: string;
  readonly windows: readonly AntigravityQuotaWindow[];
  readonly groups: readonly AntigravityQuotaGroup[];
  readonly email?: string;
  readonly tokenSha256: string;
  readonly throttled: boolean;
}

export interface AntigravityQuotaProbeOptions {
  readonly executablePath: string;
  readonly zcodeHome: string;
  readonly authMethod?: AntigravityProfileAuthMethod;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly now?: () => number;
  readonly minIntervalMs?: number;
  readonly timeoutMs?: number;
}

export interface ReadAntigravityQuotaInput {
  readonly profileId: string;
  readonly profileDir?: string;
  readonly authMethod?: AntigravityProfileAuthMethod;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly expectedEmail?: string | null;
  readonly expectedTokenSha256?: string | null;
}

interface CachedQuota {
  readonly lastRunAt: number;
  readonly result: AntigravityQuotaResult;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

function normalizeEmail(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim().toLowerCase();
  return trimmed || undefined;
}

function parseUsageWindows(output: unknown): AntigravityQuotaWindow[] {
  if (!isRecord(output)) return [];
  const command = output.command;
  const data = isRecord(command) ? command.data : undefined;
  if (!isRecord(data) || !Array.isArray(data.groups)) return [];
  const windows: AntigravityQuotaWindow[] = [];
  for (const group of data.groups) {
    if (!isRecord(group)) continue;
    const buckets = Array.isArray(group.buckets) ? group.buckets : [];
    const groupName =
      typeof group.name === "string" && group.name.trim() ? group.name.trim() : undefined;
    for (const bucket of buckets) {
      if (!isRecord(bucket) || typeof bucket.id !== "string") continue;
      const fraction =
        typeof bucket.remaining_fraction === "number" && Number.isFinite(bucket.remaining_fraction)
          ? bucket.remaining_fraction
          : undefined;
      const bucketName =
        typeof bucket.name === "string" && bucket.name.trim() ? bucket.name.trim() : groupName;
      windows.push(
        Object.freeze({
          id: bucket.id,
          ...(bucketName ? { name: bucketName } : {}),
          ...(typeof bucket.window === "string" && bucket.window.trim()
            ? { window: bucket.window.trim() }
            : {}),
          ...(fraction === undefined ? {} : { remainingFraction: fraction }),
          usedPercent: fraction === undefined ? 0 : clampPercent((1 - fraction) * 100),
          ...(typeof bucket.reset_time === "string" && bucket.reset_time.trim()
            ? { resetsAt: bucket.reset_time.trim() }
            : {}),
        }),
      );
    }
  }
  return windows;
}

function parseBucketQuotaWindow(
  bucket: Record<string, unknown>,
  groupName: string,
  fallbackId: string,
): { windowKey: "5h" | "weekly" | null; window: AntigravityQuotaWindow } | null {
  const windowValue =
    typeof bucket.window === "string" && bucket.window.trim() ? bucket.window.trim() : undefined;
  const windowKey =
    windowValue === "5h"
      ? "5h"
      : windowValue === "weekly" || windowValue === "7d"
        ? "weekly"
        : null;
  if (!windowKey) return null;
  const fraction =
    typeof bucket.remaining_fraction === "number" && Number.isFinite(bucket.remaining_fraction)
      ? bucket.remaining_fraction
      : undefined;
  const id = typeof bucket.id === "string" && bucket.id.trim() ? bucket.id.trim() : fallbackId;
  const bucketName =
    typeof bucket.name === "string" && bucket.name.trim() ? bucket.name.trim() : groupName;
  return {
    windowKey,
    window: Object.freeze({
      id,
      ...(bucketName ? { name: bucketName } : {}),
      ...(windowValue ? { window: windowValue } : {}),
      ...(fraction === undefined ? {} : { remainingFraction: fraction }),
      usedPercent: fraction === undefined ? 0 : clampPercent((1 - fraction) * 100),
      ...(typeof bucket.reset_time === "string" && bucket.reset_time.trim()
        ? { resetsAt: bucket.reset_time.trim() }
        : {}),
    }),
  };
}

/** 直接映射 `agy usage --json` 的 `command.data.groups[]` 为按组二维 5h / weekly 配额结构。 */
export function parseAntigravityUsageGroups(output: unknown): AntigravityQuotaGroup[] {
  if (!isRecord(output)) return [];
  const command = output.command;
  const data = isRecord(command) ? command.data : undefined;
  if (!isRecord(data) || !Array.isArray(data.groups)) return [];
  const groups: AntigravityQuotaGroup[] = [];
  for (const group of data.groups) {
    if (!isRecord(group) || typeof group.name !== "string" || !group.name.trim()) continue;
    const name = group.name.trim();
    const description =
      typeof group.description === "string" && group.description.trim()
        ? group.description.trim()
        : undefined;
    const buckets = Array.isArray(group.buckets) ? group.buckets : [];
    let fiveHour: AntigravityQuotaWindow | undefined;
    let weekly: AntigravityQuotaWindow | undefined;
    for (const bucket of buckets) {
      if (!isRecord(bucket)) continue;
      const windowValue = typeof bucket.window === "string" ? bucket.window.trim() : "";
      const parsed = parseBucketQuotaWindow(bucket, name, `${name}:${windowValue || "window"}`);
      if (!parsed) continue;
      if (parsed.windowKey === "5h" && !fiveHour) {
        fiveHour = parsed.window;
      } else if (parsed.windowKey === "weekly" && !weekly) {
        weekly = parsed.window;
      }
    }
    groups.push(
      Object.freeze({
        name,
        ...(description ? { description } : {}),
        ...(fiveHour ? { fiveHour } : {}),
        ...(weekly ? { weekly } : {}),
      }),
    );
  }
  return groups;
}

function extractIdentityFromRecord(record: Record<string, unknown>): {
  email?: string;
  tokenSha256?: string;
} {
  let email: string | undefined;
  let tokenSha256: string | undefined;
  const emailKeys = ["email", "account_email", "accountEmail", "cliEmail", "user_email"];
  const hashKeys = [
    "token_sha256",
    "tokenSha256",
    "token_hash",
    "tokenHash",
    "tokenFingerprint",
    "token_fingerprint",
  ];
  for (const key of emailKeys) {
    if (typeof record[key] === "string" && record[key].trim()) {
      email = record[key].trim();
      break;
    }
  }
  for (const key of hashKeys) {
    if (typeof record[key] === "string" && record[key].trim()) {
      tokenSha256 = record[key].trim().toLowerCase();
      break;
    }
  }
  return { ...(email ? { email } : {}), ...(tokenSha256 ? { tokenSha256 } : {}) };
}

function extractUsageIdentity(output: unknown): { email?: string; tokenSha256?: string } {
  if (!isRecord(output)) return {};
  let result = extractIdentityFromRecord(output);
  const candidates: Array<unknown> = [
    output.data,
    isRecord(output.command) ? output.command.data : undefined,
    isRecord(output.command) && isRecord(output.command.data)
      ? output.command.data.account
      : undefined,
  ];
  for (const candidate of candidates) {
    if (!isRecord(candidate)) continue;
    const next = extractIdentityFromRecord(candidate);
    result = {
      ...(result.email ? {} : next.email ? { email: next.email } : {}),
      ...(result.tokenSha256 ? {} : next.tokenSha256 ? { tokenSha256: next.tokenSha256 } : {}),
      ...(result.email ? { email: result.email } : {}),
      ...(result.tokenSha256 ? { tokenSha256: result.tokenSha256 } : {}),
    };
  }
  return result;
}

export class AntigravityQuotaProbe {
  readonly #options: AntigravityQuotaProbeOptions;
  readonly #cache = new Map<string, CachedQuota>();
  readonly #now: () => number;
  readonly #minIntervalMs: number;

  constructor(options: AntigravityQuotaProbeOptions) {
    this.#options = options;
    this.#now = options.now ?? (() => Date.now());
    this.#minIntervalMs = options.minIntervalMs ?? ANTIGRAVITY_QUOTA_DEFAULT_MIN_INTERVAL_MS;
    if (this.#minIntervalMs < ANTIGRAVITY_QUOTA_DEFAULT_MIN_INTERVAL_MS) {
      throw new Error("Antigravity 配额探测最小节流间隔不能低于 5 分钟");
    }
  }

  clearThrottle(profileId?: string): void {
    if (profileId === undefined) this.#cache.clear();
    else this.#cache.delete(profileId.trim());
  }

  async readQuota(input: ReadAntigravityQuotaInput): Promise<AntigravityQuotaResult> {
    const profileId = input.profileId.trim();
    if (!profileId) throw new Error("Antigravity profileId 不能为空");
    const authMethod = input.authMethod ?? this.#options.authMethod ?? "oauth-personal";
    if (authMethod !== "oauth-personal" && authMethod !== "oauth-business") {
      throw new Error(`Antigravity 配额查询不支持该认证方式: ${authMethod}`);
    }
    const now = this.#now();
    const cached = this.#cache.get(profileId);
    if (cached && now - cached.lastRunAt < this.#minIntervalMs) {
      return Object.freeze({ ...cached.result, throttled: true });
    }
    const profileDir =
      input.profileDir ?? resolveAntigravityProfileDir(this.#options.zcodeHome, profileId);
    const token = await readAntigravityTokenIdentity(profileDir);
    if (!token) {
      throw new Error("Antigravity 账号尚未登录或缺少隔离文件凭据，无法查询配额");
    }
    if (input.expectedTokenSha256) {
      const expected = input.expectedTokenSha256.trim().toLowerCase();
      const matchesStableOrRaw =
        expected === token.tokenSha256 ||
        (token.rawTokenSha256 !== undefined && expected === token.rawTokenSha256);
      if (!matchesStableOrRaw) {
        // 修复原因：老版本登录时存的是整文件 SHA-256，OAuth access_token 每小时刷新覆写文件后哈希必然变化。
        // 在隔离 profileDir 下，若账号已登记 expectedEmail 且与当前 token 邮箱严格一致，视为同账号正常刷新放行；
        // 缺少邮箱锚点或邮箱不匹配时继续 fail-closed 拒绝，防止跨账号错标。
        const expectedEmail = normalizeEmail(input.expectedEmail);
        const tokenEmail = normalizeEmail(token.email);
        const sameAccountRefresh =
          expectedEmail !== undefined && tokenEmail !== undefined && expectedEmail === tokenEmail;
        if (!sameAccountRefresh) {
          throw new Error("Antigravity 配额 token 哈希与账号元数据不匹配，拒绝跨账号错标配额结果");
        }
      }
    }
    const tempHome = await mkdtemp(join(tmpdir(), "zcode-antigravity-quota-"));
    try {
      const tokenDir = join(tempHome, ".gemini", "antigravity-cli");
      await mkdir(tokenDir, { recursive: true, mode: 0o700 });
      const copiedTokenPath = join(tokenDir, token.tokenName);
      await copyFile(token.tokenPath, copiedTokenPath);
      if (this.#options.platform !== "win32" && process.platform !== "win32") {
        await chmod(copiedTokenPath, 0o600).catch(() => undefined);
      }
      if (token.tokenName === ANTIGRAVITY_TOKEN_UNIFIED_FILE) {
        await writeFile(join(tokenDir, ANTIGRAVITY_TOKEN_UNIFIED_SESSION_MARKER), "");
      }
      // 配额查询支持按次传入实时解析的代理 baseEnv，避免缓存的 Probe 锁死旧代理配置。
      const baseEnv = input.baseEnv ?? this.#options.baseEnv ?? process.env;
      const scrubbed = buildScrubbedAntigravityEnv(baseEnv, {
        authMethod: "oauth-personal",
      });
      const env: Record<string, string> = {
        ...scrubbed,
        HOME: tempHome,
        USERPROFILE: tempHome,
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
        SSH_CONNECTION: baseEnv.SSH_CONNECTION?.trim() || ANTIGRAVITY_DEFAULT_SSH_CONNECTION,
      };
      const output = await this.#runUsage(env, tempHome);
      const parsed = JSON.parse(output.stdout) as unknown;
      if (!isRecord(parsed) || parsed.status !== "SUCCESS") {
        throw new Error("Antigravity 配额查询未返回成功结果");
      }
      const windows = parseUsageWindows(parsed);
      const groups = parseAntigravityUsageGroups(parsed);
      const identity = extractUsageIdentity(parsed);
      const returnedEmail = identity.email ?? token.email;
      let expectedEmail: string | undefined;
      if (input.expectedEmail !== undefined && input.expectedEmail !== null) {
        expectedEmail = normalizeEmail(input.expectedEmail);
        if (expectedEmail) {
          const actualEmail = normalizeEmail(returnedEmail);
          if (!actualEmail || actualEmail !== expectedEmail) {
            throw new Error(
              `Antigravity 配额返回账号邮箱与预期不一致 (expected=${expectedEmail}, actual=${actualEmail ?? "unknown"})，拒绝跨账号错标`,
            );
          }
        }
      }
      if (identity.tokenSha256 && identity.tokenSha256 !== token.tokenSha256) {
        throw new Error("Antigravity 配额返回 token 哈希与隔离副本不匹配，拒绝跨账号错标");
      }
      const result: AntigravityQuotaResult = Object.freeze({
        profileId,
        checkedAt: new Date(this.#now()).toISOString(),
        windows: Object.freeze(windows),
        groups: Object.freeze(groups),
        ...(returnedEmail ? { email: returnedEmail } : {}),
        tokenSha256: token.tokenSha256,
        throttled: false,
      });
      this.#cache.set(profileId, { lastRunAt: this.#now(), result });
      return result;
    } finally {
      await rm(tempHome, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
    }
  }

  async #runUsage(
    env: Record<string, string>,
    cwd: string,
  ): Promise<{ stdout: string; stderr: string }> {
    const child = spawnAntigravityProcess({
      executablePath: this.#options.executablePath,
      args: ["usage", "--json"],
      env,
      cwd,
      platform: this.#options.platform,
    });
    const timeoutMs = this.#options.timeoutMs ?? 30_000;
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stdout.length < 512 * 1024) stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      if (stderr.length < 64 * 1024) stderr += chunk;
    });
    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve, reject) => {
        const timer = setTimeout(() => {
          child.kill("SIGTERM");
          reject(new Error("Antigravity 配额查询超时"));
        }, timeoutMs);
        timer.unref?.();
        child.once("error", (error) => {
          clearTimeout(timer);
          reject(error);
        });
        child.once("exit", (code, signal) => {
          clearTimeout(timer);
          resolve({ code, signal });
        });
      },
    );
    if (exit.code !== 0) {
      throw new Error(
        `Antigravity 配额查询失败 (code=${exit.code ?? "null"}): ${stderr.trim().slice(0, 300)}`,
      );
    }
    return { stdout, stderr };
  }
}

export function computeAntigravityTokenSha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}
