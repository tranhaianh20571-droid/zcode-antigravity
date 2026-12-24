import http from "node:http";
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AntigravityProfileAuthMethod } from "@zcode/provider";
import {
  resolveAntigravityProfileAcpDir,
  resolveAntigravityProfileSettingsPath,
} from "./profile-paths.js";

export const ANTIGRAVITY_AUTH_STDOUT_PREFIX =
  "Open the following link to authenticate the ACP server: ";
export const ANTIGRAVITY_AUTH_BROWSER_MARKER = "__T3_ANTIGRAVITY_AUTH_URL__";
export const ANTIGRAVITY_CODE_REDIRECT_URI = "https://antigravity.google/oauth-callback";
export const ANTIGRAVITY_TOKEN_LEGACY_FILE = "antigravity-oauth-token";
export const ANTIGRAVITY_TOKEN_UNIFIED_FILE = "antigravity-oauth-token-unified";
export const ANTIGRAVITY_TOKEN_UNIFIED_SESSION_MARKER = "antigravity-oauth-token-unified-session";

const MAX_AUTHORIZATION_URL_LENGTH = 16_384;

export interface AntigravityCredentialStore {
  load(key: string): Promise<string | null>;
  save(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface AntigravityStoredCredential {
  readonly authMethod: AntigravityProfileAuthMethod;
  readonly apiKey?: string;
  readonly gcpProject?: string;
  readonly gcpLocation?: string;
  readonly accountEmail?: string;
  readonly tokenSha256?: string;
  readonly displayName?: string;
  readonly planTierId?: string;
  readonly planTierName?: string;
}

export function antigravityCredentialKey(profileId: string): string {
  const id = profileId.trim();
  if (!id) throw new Error("Antigravity profileId 不能为空");
  return `antigravity:profile:${id}`;
}

export interface AntigravityAuthorizationUrl {
  readonly authorizationUrl: string;
  readonly redirectUri: string;
  readonly state: string;
  readonly kind: "code" | "loopback";
}

export function parseAntigravityAuthorizationUrl(
  authorizationUrl: string,
  kind: "code" | "loopback" = "code",
): AntigravityAuthorizationUrl {
  const invalid = () => new Error("Antigravity 返回了无效的 Google 登录 URL");
  if (authorizationUrl.length > MAX_AUTHORIZATION_URL_LENGTH || /\s/u.test(authorizationUrl)) {
    throw invalid();
  }
  let url: URL;
  try {
    url = new URL(authorizationUrl);
  } catch {
    throw invalid();
  }
  const state = url.searchParams.get("state");
  const redirectUri = url.searchParams.get("redirect_uri");
  if (
    url.protocol !== "https:" ||
    url.hostname !== "accounts.google.com" ||
    url.port !== "" ||
    url.pathname !== (kind === "loopback" ? "/o/oauth2/v2/auth" : "/o/oauth2/auth") ||
    url.username !== "" ||
    url.password !== "" ||
    url.hash !== "" ||
    url.searchParams.getAll("state").length !== 1 ||
    url.searchParams.getAll("redirect_uri").length !== 1 ||
    url.searchParams.getAll("response_type").length !== 1 ||
    url.searchParams.get("response_type") !== "code" ||
    state === null ||
    state.length === 0 ||
    state.length > 512 ||
    /\s/u.test(state) ||
    redirectUri === null
  ) {
    throw invalid();
  }
  if (kind === "code") {
    if (redirectUri !== ANTIGRAVITY_CODE_REDIRECT_URI) throw invalid();
    return Object.freeze({ authorizationUrl, redirectUri, state, kind });
  }
  if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/$/u.test(redirectUri)) throw invalid();
  let redirect: URL;
  try {
    redirect = new URL(redirectUri);
  } catch {
    throw invalid();
  }
  if (Number(redirect.port) < 1024) throw invalid();
  return Object.freeze({ authorizationUrl, redirectUri, state, kind });
}

export function parseAntigravityLoginResponse(
  pending: AntigravityAuthorizationUrl,
  response: string,
): string | undefined {
  const value = response.trim();
  if (/^[\w./~-]{1,2048}$/u.test(value)) return value;
  if (value.length > MAX_AUTHORIZATION_URL_LENGTH || /\s/u.test(value)) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (
    `${url.origin}${url.pathname}` !== pending.redirectUri ||
    url.username !== "" ||
    url.password !== "" ||
    url.searchParams.getAll("state").length !== 1 ||
    url.searchParams.get("state") !== pending.state ||
    url.searchParams.getAll("code").length !== 1 ||
    !url.searchParams.get("code")
  ) {
    return undefined;
  }
  return value;
}

export function validateAntigravityCallbackUrl(
  pending: AntigravityAuthorizationUrl,
  callbackUrl: string,
): URL {
  if (callbackUrl.length > MAX_AUTHORIZATION_URL_LENGTH) {
    throw new Error("Antigravity 回调 URL 过长");
  }
  let callback: URL;
  try {
    callback = new URL(callbackUrl);
  } catch {
    throw new Error("Antigravity 回调 URL 无效");
  }
  const expected = new URL(pending.redirectUri);
  if (
    callback.protocol !== "http:" ||
    callback.hostname !== "127.0.0.1" ||
    callback.origin !== expected.origin ||
    callback.pathname !== expected.pathname ||
    callback.username !== "" ||
    callback.password !== "" ||
    callback.hash !== ""
  ) {
    throw new Error("Antigravity 回调 URL 不属于当前登录");
  }
  validateAntigravityCallbackQuery(pending, callback);
  return callback;
}

export function validateAntigravityCallbackQuery(
  pending: AntigravityAuthorizationUrl,
  callback: URL,
): { readonly code?: string; readonly error?: string } {
  const states = callback.searchParams.getAll("state");
  if (states.length !== 1 || states[0] !== pending.state) {
    throw new Error("Antigravity 回调 state 不匹配，拒绝跨账号或伪造响应");
  }
  const codes = callback.searchParams.getAll("code");
  const errors = callback.searchParams.getAll("error");
  if (
    !(
      (codes.length === 1 && Boolean(codes[0]) && errors.length === 0) ||
      (errors.length === 1 && Boolean(errors[0]) && codes.length === 0)
    )
  ) {
    throw new Error("Antigravity 回调必须携带唯一的 Google 登录 code 或 error");
  }
  const issuers = callback.searchParams.getAll("iss");
  if (
    issuers.length > 1 ||
    (issuers.length === 1 && issuers[0] !== "https://accounts.google.com")
  ) {
    throw new Error("Antigravity 回调不是 Google 登录响应");
  }
  if (codes.length === 1) return { code: codes[0] };
  return { error: errors[0] };
}

export function requestLoopbackCallback(forwardUrl: URL, timeoutMs = 10_000): Promise<number> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error: Error | null, status?: number) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve(status ?? 0);
    };
    const request = http.request(
      {
        protocol: "http:",
        hostname: forwardUrl.hostname,
        port: forwardUrl.port,
        path: `${forwardUrl.pathname}${forwardUrl.search}`,
        method: "GET",
        agent: false,
      },
      (response) => {
        response.once("error", () => finish(new Error("Antigravity 回传回调响应失败")));
        response.once("end", () => {
          const status = response.statusCode ?? 0;
          if (status >= 200 && status < 300) finish(null, status);
          else finish(new Error(`Antigravity 回调转发失败 (${status})`));
        });
        response.resume();
      },
    );
    request.setTimeout(timeoutMs, () => {
      request.destroy();
      finish(new Error("Antigravity 回调转发超时"));
    });
    request.once("error", () => finish(new Error("Antigravity 回调转发失败")));
    request.end();
  });
}

export async function forwardAntigravityCallback(
  pending: AntigravityAuthorizationUrl,
  callback: URL,
): Promise<void> {
  const forwarded = validateAntigravityCallbackUrl(pending, callback.toString());
  await requestLoopbackCallback(forwarded);
}

export interface AntigravityTokenIdentity {
  readonly tokenName: string;
  readonly tokenPath: string;
  readonly tokenSha256: string;
  /** 原始文件整包 SHA-256，仅用于向后兼容校验旧版静态存盘指纹。 */
  readonly rawTokenSha256?: string;
  readonly email?: string;
}

function decodeJwtEmail(value: string): string | undefined {
  const parts = value.split(".");
  if (parts.length < 2) return undefined;
  try {
    const payload = Buffer.from(
      parts[1]!.replaceAll("-", "+").replaceAll("_", "/"),
      "base64",
    ).toString("utf8");
    const parsed = JSON.parse(payload) as { email?: unknown };
    return typeof parsed.email === "string" && parsed.email.trim()
      ? parsed.email.trim()
      : undefined;
  } catch {
    return undefined;
  }
}

export function extractAntigravityTokenEmail(text: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const record = parsed as Record<string, unknown>;
  for (const key of ["id_token_email", "email", "account_email", "accountEmail"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  if (typeof record.id_token === "string") return decodeJwtEmail(record.id_token);
  if (typeof record.token === "object" && record.token !== null) {
    return extractAntigravityTokenEmail(JSON.stringify(record.token));
  }
  return undefined;
}

/**
 * 提取 OAuth token 文件中跨 access_token 轮换保持不变的 refresh_token。
 * 修复原因：Google OAuth access_token 每小时自动刷新并覆写 antigravity-oauth-token，
 * 对整文件字节算哈希会在 1 小时后必然漂移并误触发跨账号拦截；改用稳定 refresh_token + 邮箱作指纹。
 */
export function extractAntigravityRefreshToken(text: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const record = parsed as Record<string, unknown>;
  for (const key of ["refresh_token", "refreshToken"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  if (typeof record.token === "object" && record.token !== null) {
    return extractAntigravityRefreshToken(JSON.stringify(record.token));
  }
  return undefined;
}

export function computeStableAntigravityTokenSha256(
  bytes: Buffer,
  text: string,
  email?: string,
): { readonly tokenSha256: string; readonly rawTokenSha256: string } {
  const rawTokenSha256 = createHash("sha256").update(bytes).digest("hex");
  const refreshToken = extractAntigravityRefreshToken(text);
  if (!refreshToken) {
    return { tokenSha256: rawTokenSha256, rawTokenSha256 };
  }
  const normalizedEmail = email?.trim().toLowerCase() ?? "";
  const stablePayload = JSON.stringify({
    email: normalizedEmail,
    refresh_token: refreshToken,
  });
  return {
    tokenSha256: createHash("sha256").update(stablePayload, "utf8").digest("hex"),
    rawTokenSha256,
  };
}

export async function readAntigravityTokenIdentity(
  profileDir: string,
): Promise<AntigravityTokenIdentity | null> {
  const acpDir = resolveAntigravityProfileAcpDir(profileDir);
  const unifiedPath = join(acpDir, ANTIGRAVITY_TOKEN_UNIFIED_FILE);
  const markerPath = join(acpDir, ANTIGRAVITY_TOKEN_UNIFIED_SESSION_MARKER);
  const legacyPath = join(acpDir, ANTIGRAVITY_TOKEN_LEGACY_FILE);
  const tryRead = async (name: string, filePath: string) => {
    try {
      const bytes = await readFile(filePath);
      const text = bytes.toString("utf8");
      const email = extractAntigravityTokenEmail(text);
      const { tokenSha256, rawTokenSha256 } = computeStableAntigravityTokenSha256(
        bytes,
        text,
        email,
      );
      return {
        tokenName: name,
        tokenPath: filePath,
        tokenSha256,
        rawTokenSha256,
        ...(email ? { email } : {}),
      } satisfies AntigravityTokenIdentity;
    } catch (error) {
      if (isFileNotFound(error)) return null;
      throw error;
    }
  };
  try {
    await readFile(markerPath);
    const unified = await tryRead(ANTIGRAVITY_TOKEN_UNIFIED_FILE, unifiedPath);
    if (unified) return unified;
  } catch (error) {
    if (!isFileNotFound(error)) throw error;
  }
  return tryRead(ANTIGRAVITY_TOKEN_LEGACY_FILE, legacyPath);
}

export async function writeAntigravityProfileSettings(
  profileDir: string,
  settings: {
    readonly authMethod: AntigravityProfileAuthMethod;
    readonly gcpProject?: string | null;
    readonly gcpLocation?: string | null;
  },
): Promise<void> {
  const acpDir = resolveAntigravityProfileAcpDir(profileDir);
  await mkdir(acpDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    await chmod(profileDir, 0o700).catch(() => undefined);
    await chmod(acpDir, 0o700).catch(() => undefined);
  }
  const gcp = {
    ...(settings.gcpProject ? { project: settings.gcpProject } : {}),
    ...(settings.gcpLocation ? { location: settings.gcpLocation } : {}),
  };
  const payload = {
    auth: { type: settings.authMethod },
    ...(Object.keys(gcp).length > 0 ? { gcp } : {}),
  };
  const settingsPath = resolveAntigravityProfileSettingsPath(profileDir);
  await writeFile(settingsPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  if (process.platform !== "win32") await chmod(settingsPath, 0o600).catch(() => undefined);
}

export function isFileNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

export interface AntigravityLoginCompletion {
  readonly profileId: string;
  readonly authMethod: AntigravityProfileAuthMethod;
  readonly accountEmail?: string;
  readonly tokenSha256?: string;
  readonly credentialSaved: boolean;
}

export interface AntigravityPersonalLoginHandle {
  readonly profileId: string;
  readonly authMethod: "oauth-personal";
  readonly authorizationUrl: string;
  readonly redirectUri: string;
  readonly state: string;
  readonly callbackUrl: string;
  submitResponse(response: string): Promise<AntigravityLoginCompletion>;
  waitForCompletion(): Promise<AntigravityLoginCompletion>;
  cancel(): Promise<void>;
}

export interface AntigravityBusinessLoginHandle {
  readonly profileId: string;
  readonly authMethod: "oauth-business";
  readonly authorizationUrl: string;
  readonly redirectUri: string;
  readonly state: string;
  readonly callbackUrl: string;
  waitForCompletion(): Promise<AntigravityLoginCompletion>;
  cancel(): Promise<void>;
}

export interface AntigravityAuthServiceOptions {
  readonly zcodeHome: string;
  readonly executablePath: string | (() => Promise<string> | string);
  readonly credentialStore: AntigravityCredentialStore;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly proxyEnvProvider?: () =>
    | Readonly<Record<string, string | undefined>>
    | Promise<Readonly<Record<string, string | undefined>>>;
  readonly platform?: NodeJS.Platform;
  readonly clientVersion?: string;
  readonly loginTimeoutMs?: number;
  readonly logoutGraceMs?: number;
}

export interface AntigravityLoginStartOptions {
  readonly signal?: AbortSignal;
  readonly proxyEnv?: Readonly<Record<string, string | undefined>>;
  readonly executablePath?: string;
}

/**
 * 用户主动取消属于正常控制流而非故障。name 固定为 AbortError，确保跨 RPC 序列化后
 * Renderer 仍能稳定识别并静默收尾（RPC channel 会保留 error.name）。
 */
export class AntigravityLoginAbortedError extends Error {
  constructor(message = "Antigravity 登录已取消") {
    super(message);
    this.name = "AbortError";
  }
}

export function createAntigravityAbortError(reason?: unknown): Error {
  if (reason instanceof Error && reason.name === "AbortError") return reason;
  if (typeof reason === "string" && reason.trim())
    return new AntigravityLoginAbortedError(reason.trim());
  return new AntigravityLoginAbortedError();
}

export function isAntigravityAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { readonly name?: unknown }).name === "AbortError"
  );
}

export function throwIfAntigravityAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw createAntigravityAbortError(signal.reason);
}

/** 等待不支持 signal 的第三方/内部 Promise 时也能立即响应取消，且不遗留未处理拒绝。 */
export function raceWithAntigravityAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(createAntigravityAbortError(signal.reason));
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const onAbort = () => {
      cleanup();
      reject(createAntigravityAbortError(signal.reason));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      },
    );
  });
}

export interface SaveAntigravityApiKeyInput {
  readonly authMethod: "gemini-api-key" | "agent-platform";
  readonly apiKey: string;
  readonly gcpProject?: string | null;
  readonly gcpLocation?: string | null;
  readonly accountEmail?: string | null;
  readonly displayName?: string | null;
}

export interface AntigravityLogoutResult {
  readonly profileId: string;
  readonly stoppedProcesses: number;
  readonly removedTokenFiles: string[];
  readonly credentialDeleted: boolean;
}
