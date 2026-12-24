import type { ChildProcess } from "node:child_process";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { AntigravityProfileAuthMethod } from "@zcode/provider";
import {
  buildScrubbedAntigravityEnv,
  resolveAntigravityProfileAcpDir,
  resolveAntigravityProfileDir,
} from "./profile-paths.js";
import {
  ANTIGRAVITY_TOKEN_LEGACY_FILE,
  ANTIGRAVITY_TOKEN_UNIFIED_FILE,
  ANTIGRAVITY_TOKEN_UNIFIED_SESSION_MARKER,
  antigravityCredentialKey,
  isFileNotFound,
  raceWithAntigravityAbort,
  readAntigravityTokenIdentity,
  throwIfAntigravityAborted,
  writeAntigravityProfileSettings,
  type AntigravityAuthServiceOptions,
  type AntigravityBusinessLoginHandle,
  type AntigravityCredentialStore,
  type AntigravityLoginCompletion,
  type AntigravityLoginStartOptions,
  type AntigravityLogoutResult,
  type AntigravityPersonalLoginHandle,
  type AntigravityStoredCredential,
  type SaveAntigravityApiKeyInput,
} from "./auth-protocol.js";
import { ANTIGRAVITY_ZCODE_CLIENT_VERSION } from "./runtime-discovery.js";
import {
  startBusinessAntigravityLogin,
  startPersonalAntigravityLogin,
  stopAntigravityChildGracefully,
  type AntigravityOAuthLoginDeps,
} from "./oauth-login.js";

export class AntigravityAuthService {
  readonly #zcodeHome: string;
  readonly #executablePath: string | (() => Promise<string> | string);
  readonly #credentialStore: AntigravityCredentialStore;
  readonly #baseEnv: Readonly<Record<string, string | undefined>>;
  readonly #proxyEnvProvider?: AntigravityAuthServiceOptions["proxyEnvProvider"];
  readonly #platform: NodeJS.Platform;
  readonly #clientVersion: string;
  readonly #loginTimeoutMs: number;
  readonly #logoutGraceMs: number;
  readonly #processes = new Map<string, Set<ChildProcess>>();
  readonly #locks = new Map<string, Promise<void>>();

  constructor(options: AntigravityAuthServiceOptions) {
    this.#zcodeHome = options.zcodeHome;
    this.#executablePath = options.executablePath;
    this.#credentialStore = options.credentialStore;
    this.#baseEnv = options.baseEnv ?? process.env;
    this.#proxyEnvProvider = options.proxyEnvProvider;
    this.#platform = options.platform ?? process.platform;
    this.#clientVersion = options.clientVersion ?? ANTIGRAVITY_ZCODE_CLIENT_VERSION;
    this.#loginTimeoutMs = options.loginTimeoutMs ?? 120_000;
    this.#logoutGraceMs = options.logoutGraceMs ?? 3_000;
  }

  resolveProfileDir(profileId: string): string {
    return resolveAntigravityProfileDir(this.#zcodeHome, profileId);
  }

  async #resolveExecutablePath(signal?: AbortSignal): Promise<string> {
    throwIfAntigravityAborted(signal);
    return raceWithAntigravityAbort(
      Promise.resolve(
        typeof this.#executablePath === "function" ? this.#executablePath() : this.#executablePath,
      ),
      signal,
    );
  }

  trackProcess(profileId: string, child: ChildProcess): void {
    const id = profileId.trim();
    let set = this.#processes.get(id);
    if (!set) {
      set = new Set();
      this.#processes.set(id, set);
    }
    set.add(child);
    const remove = () => {
      const current = this.#processes.get(id);
      if (!current) return;
      current.delete(child);
      if (current.size === 0) this.#processes.delete(id);
    };
    child.once("exit", remove);
    child.once("error", remove);
    if (child.exitCode !== null || child.signalCode !== null) remove();
  }

  getActiveProcessCount(profileId: string): number {
    return this.#processes.get(profileId.trim())?.size ?? 0;
  }

  async #withAccountLock<T>(profileId: string, task: () => Promise<T>): Promise<T> {
    const id = profileId.trim();
    const previous = this.#locks.get(id) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chain = previous.then(() => current);
    this.#locks.set(id, chain);
    await previous;
    try {
      return await task();
    } finally {
      release();
      if (this.#locks.get(id) === chain) this.#locks.delete(id);
    }
  }

  async getCredential(profileId: string): Promise<AntigravityStoredCredential | null> {
    const raw = await this.#credentialStore.load(antigravityCredentialKey(profileId));
    if (raw === null) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error("Antigravity 凭据记录损坏");
    }
    if (typeof parsed !== "object" || parsed === null) {
      throw new Error("Antigravity 凭据记录格式无效");
    }
    const record = parsed as Record<string, unknown>;
    const authMethod = record.authMethod;
    if (
      authMethod !== "oauth-personal" &&
      authMethod !== "oauth-business" &&
      authMethod !== "gemini-api-key" &&
      authMethod !== "agent-platform"
    ) {
      throw new Error("Antigravity 凭据记录缺少合法 authMethod");
    }
    const optionalString = (key: string): string | undefined =>
      typeof record[key] === "string" ? (record[key] as string) : undefined;
    return Object.freeze({
      authMethod,
      ...(optionalString("apiKey") === undefined ? {} : { apiKey: optionalString("apiKey")! }),
      ...(optionalString("gcpProject") === undefined
        ? {}
        : { gcpProject: optionalString("gcpProject")! }),
      ...(optionalString("gcpLocation") === undefined
        ? {}
        : { gcpLocation: optionalString("gcpLocation")! }),
      ...(optionalString("accountEmail") === undefined
        ? {}
        : { accountEmail: optionalString("accountEmail")! }),
      ...(optionalString("tokenSha256") === undefined
        ? {}
        : { tokenSha256: optionalString("tokenSha256")! }),
      ...(optionalString("displayName") === undefined
        ? {}
        : { displayName: optionalString("displayName")! }),
      ...(optionalString("planTierId") === undefined
        ? {}
        : { planTierId: optionalString("planTierId")! }),
      ...(optionalString("planTierName") === undefined
        ? {}
        : { planTierName: optionalString("planTierName")! }),
    });
  }

  /** 在账号锁内合并写入套餐或稳定 token 指纹等非敏感元数据，避免并发刷新覆盖其它凭据字段。 */
  async updateCredentialMetadata(
    profileId: string,
    patch: {
      readonly planTierId?: string;
      readonly planTierName?: string;
      readonly tokenSha256?: string;
    },
  ): Promise<AntigravityStoredCredential | null> {
    const id = profileId.trim();
    if (!id) throw new Error("Antigravity profileId 不能为空");
    return this.#withAccountLock(id, async () => {
      const current = await this.getCredential(id);
      if (!current) return null;
      const next: AntigravityStoredCredential = {
        ...current,
        ...(patch.planTierId !== undefined ? { planTierId: patch.planTierId } : {}),
        ...(patch.planTierName !== undefined ? { planTierName: patch.planTierName } : {}),
        ...(patch.tokenSha256 !== undefined ? { tokenSha256: patch.tokenSha256 } : {}),
      };
      await this.#saveCredential(id, next);
      return next;
    });
  }

  hasTrackedProcesses(): boolean {
    for (const set of this.#processes.values()) {
      for (const child of set) {
        if (child.exitCode === null && child.signalCode === null) return true;
      }
    }
    return false;
  }

  /** 停止本服务追踪的全部登录/探测子进程（不删除凭据或 profile 目录），供升级前释放文件锁。 */
  async stopTrackedProcesses(): Promise<number> {
    const children = [...this.#processes.values()].flatMap((set) => [...set]);
    this.#processes.clear();
    let stopped = 0;
    for (const child of children) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      stopped += 1;
      await stopAntigravityChildGracefully(child, this.#logoutGraceMs, this.#platform);
    }
    return stopped;
  }

  async #saveCredential(profileId: string, credential: AntigravityStoredCredential): Promise<void> {
    await this.#credentialStore.save(
      antigravityCredentialKey(profileId),
      JSON.stringify(credential),
    );
  }

  async saveApiKeyCredential(
    profileId: string,
    input: SaveAntigravityApiKeyInput,
  ): Promise<AntigravityStoredCredential> {
    const id = profileId.trim();
    if (!id) throw new Error("Antigravity profileId 不能为空");
    const apiKey = input.apiKey.trim();
    if (!apiKey) throw new Error("Antigravity API Key 不能为空");
    return this.#withAccountLock(id, async () => {
      const profileDir = this.resolveProfileDir(id);
      const record: AntigravityStoredCredential = {
        authMethod: input.authMethod,
        apiKey,
        ...(input.gcpProject ? { gcpProject: input.gcpProject } : {}),
        ...(input.gcpLocation ? { gcpLocation: input.gcpLocation } : {}),
        ...(input.accountEmail ? { accountEmail: input.accountEmail } : {}),
        ...(input.displayName ? { displayName: input.displayName } : {}),
      };
      await writeAntigravityProfileSettings(profileDir, {
        authMethod: input.authMethod,
        gcpProject: input.gcpProject,
        gcpLocation: input.gcpLocation,
      });
      await this.#saveCredential(id, record);
      return record;
    });
  }

  /** Builds the spawn-time environment for an account, injecting API keys ephemerally. */
  async buildAccountEnvironment(
    profileId: string,
    baseEnv: Readonly<Record<string, string | undefined>> = this.#baseEnv,
    authMethodOverride?: AntigravityProfileAuthMethod,
  ): Promise<Record<string, string>> {
    const credential = await this.getCredential(profileId);
    const authMethod = authMethodOverride ?? credential?.authMethod;
    const managedEnv: Record<string, string> = {};
    if (credential?.apiKey) {
      if (authMethod === "gemini-api-key") managedEnv.GEMINI_API_KEY = credential.apiKey;
      else if (authMethod === "agent-platform") managedEnv.GOOGLE_API_KEY = credential.apiKey;
    }
    return buildScrubbedAntigravityEnv(baseEnv, { authMethod, managedEnv });
  }

  async #finalizeOAuthCompletion(
    profileId: string,
    authMethod: "oauth-personal" | "oauth-business",
    gcp?: { readonly gcpProject?: string | null; readonly gcpLocation?: string | null },
  ): Promise<AntigravityLoginCompletion> {
    const profileDir = this.resolveProfileDir(profileId);
    return this.#withAccountLock(profileId, async () => {
      const token = await readAntigravityTokenIdentity(profileDir);
      if (!token) {
        throw new Error("Antigravity 登录完成但未找到隔离文件凭据，请重试登录");
      }
      await writeAntigravityProfileSettings(profileDir, {
        authMethod,
        ...(gcp?.gcpProject ? { gcpProject: gcp.gcpProject } : {}),
        ...(gcp?.gcpLocation ? { gcpLocation: gcp.gcpLocation } : {}),
      });
      const existing = await this.getCredential(profileId).catch(() => null);
      await this.#saveCredential(profileId, {
        authMethod,
        ...(token.email ? { accountEmail: token.email } : {}),
        tokenSha256: token.tokenSha256,
        ...(gcp?.gcpProject ? { gcpProject: gcp.gcpProject } : {}),
        ...(gcp?.gcpLocation ? { gcpLocation: gcp.gcpLocation } : {}),
        ...(existing?.displayName ? { displayName: existing.displayName } : {}),
      });
      return Object.freeze({
        profileId,
        authMethod,
        ...(token.email ? { accountEmail: token.email } : {}),
        tokenSha256: token.tokenSha256,
        credentialSaved: true,
      });
    });
  }

  #oauthDeps(): AntigravityOAuthLoginDeps {
    return {
      zcodeHome: this.#zcodeHome,
      platform: this.#platform,
      clientVersion: this.#clientVersion,
      loginTimeoutMs: this.#loginTimeoutMs,
      baseEnv: this.#baseEnv,
      ...(this.#proxyEnvProvider ? { proxyEnvProvider: this.#proxyEnvProvider } : {}),
      resolveExecutablePath: (signal) => this.#resolveExecutablePath(signal),
      trackProcess: (profileId, child) => this.trackProcess(profileId, child),
      finalizeOAuthCompletion: (profileId, authMethod, gcp) =>
        this.#finalizeOAuthCompletion(profileId, authMethod, gcp),
    };
  }

  async startPersonalLogin(
    profileId: string,
    options?: AntigravityLoginStartOptions,
  ): Promise<AntigravityPersonalLoginHandle> {
    return startPersonalAntigravityLogin(this.#oauthDeps(), profileId, options);
  }

  async startBusinessLogin(
    profileId: string,
    gcp?: { readonly gcpProject?: string | null; readonly gcpLocation?: string | null },
    options?: AntigravityLoginStartOptions,
  ): Promise<AntigravityBusinessLoginHandle> {
    return startBusinessAntigravityLogin(this.#oauthDeps(), profileId, gcp, options);
  }

  async logoutAccount(profileId: string): Promise<AntigravityLogoutResult> {
    const id = profileId.trim();
    if (!id) throw new Error("Antigravity profileId 不能为空");
    const profileDir = this.resolveProfileDir(id);
    return this.#withAccountLock(id, async () => {
      const children = [...(this.#processes.get(id) ?? [])];
      let stoppedProcesses = 0;
      for (const child of children) {
        if (child.exitCode !== null || child.signalCode !== null) continue;
        stoppedProcesses += 1;
        await stopAntigravityChildGracefully(child, this.#logoutGraceMs, this.#platform);
      }
      this.#processes.delete(id);
      let credentialDeleted = false;
      try {
        await this.#credentialStore.delete(antigravityCredentialKey(id));
        credentialDeleted = true;
      } catch (error) {
        if (!isFileNotFound(error)) throw error;
      }
      const removedTokenFiles = await deleteAntigravityTokenFiles(profileDir);
      // 登出单账号时彻底清理该账号的隔离 profile 目录（日志、配置与缓存），不留僵尸残留文件；
      // 共享运行时位于 v2/antigravity/bin/，位于 profiles/ 之外不受影响。
      await removeProfileDirBestEffort(profileDir);
      return Object.freeze({
        profileId: id,
        stoppedProcesses,
        removedTokenFiles,
        credentialDeleted,
      });
    });
  }
}

async function removeProfileDirBestEffort(profileDir: string): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await rm(profileDir, { recursive: true, force: true });
      return;
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? String((error as { code?: unknown }).code)
          : "";
      if (attempt < 2 && (code === "EBUSY" || code === "EPERM" || code === "ENOTEMPTY")) {
        await new Promise((resolve) => setTimeout(resolve, 150 * (attempt + 1)));
        continue;
      }
      return;
    }
  }
}

async function deleteAntigravityTokenFiles(profileDir: string): Promise<string[]> {
  const acpDir = resolveAntigravityProfileAcpDir(profileDir);
  let entries: string[];
  try {
    entries = await readdir(acpDir);
  } catch (error) {
    if (isFileNotFound(error)) return [];
    throw error;
  }
  const removed: string[] = [];
  for (const name of entries) {
    if (
      name === ANTIGRAVITY_TOKEN_LEGACY_FILE ||
      name === ANTIGRAVITY_TOKEN_UNIFIED_FILE ||
      name === ANTIGRAVITY_TOKEN_UNIFIED_SESSION_MARKER ||
      name.startsWith("antigravity-oauth-token") ||
      name === "oauth_creds.json" ||
      name === "credentials.json"
    ) {
      await rm(join(acpDir, name), { force: true });
      removed.push(name);
    }
  }
  return removed.sort();
}
