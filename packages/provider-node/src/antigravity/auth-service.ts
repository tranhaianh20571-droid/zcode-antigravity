import { spawn, type ChildProcess } from "node:child_process";
import http from "node:http";
import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { AntigravityProfileAuthMethod } from "@zcode/provider";
import {
  buildAntigravityAcpArgs,
  buildScrubbedAntigravityEnv,
  resolveAntigravityProfileAcpDir,
  resolveAntigravityProfileDir,
  resolveAntigravityProfileLogFile,
} from "./profile-paths.js";
import {
  ANTIGRAVITY_AUTH_BROWSER_MARKER,
  ANTIGRAVITY_AUTH_STDOUT_PREFIX,
  ANTIGRAVITY_TOKEN_LEGACY_FILE,
  ANTIGRAVITY_TOKEN_UNIFIED_FILE,
  ANTIGRAVITY_TOKEN_UNIFIED_SESSION_MARKER,
  antigravityCredentialKey,
  parseAntigravityAuthorizationUrl,
  parseAntigravityLoginResponse,
  readAntigravityTokenIdentity,
  requestLoopbackCallback,
  validateAntigravityCallbackQuery,
  validateAntigravityCallbackUrl,
  writeAntigravityProfileSettings,
  type AntigravityAuthorizationUrl,
  type AntigravityCredentialStore,
  type AntigravityStoredCredential,
  type AntigravityLoginCompletion,
  type AntigravityPersonalLoginHandle,
  type AntigravityBusinessLoginHandle,
  type AntigravityAuthServiceOptions,
  type SaveAntigravityApiKeyInput,
  type AntigravityLogoutResult,
} from "./auth-protocol.js";
import {
  ANTIGRAVITY_ZCODE_CLIENT_VERSION,
  createAntigravityAcpClient,
  initializeAntigravityAcpClient,
  spawnAntigravityProcess,
} from "./runtime-discovery.js";


interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason: unknown) => void;
  settled: () => boolean;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason: unknown) => void;
  let isSettled = false;
  const promise = new Promise<T>((res, rej) => {
    resolve = (value) => {
      if (isSettled) return;
      isSettled = true;
      res(value);
    };
    reject = (reason) => {
      if (isSettled) return;
      isSettled = true;
      rej(reason);
    };
  });
  // Callers may ignore the completion promise while driving handles incrementally.
  promise.catch(() => undefined);
  return { promise, resolve, reject, settled: () => isSettled };
}

function isFileNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

export class AntigravityAuthService {
  readonly #zcodeHome: string;
  readonly #executablePath: string | (() => Promise<string> | string);
  readonly #credentialStore: AntigravityCredentialStore;
  readonly #baseEnv: Readonly<Record<string, string | undefined>>;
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
    this.#platform = options.platform ?? process.platform;
    this.#clientVersion = options.clientVersion ?? ANTIGRAVITY_ZCODE_CLIENT_VERSION;
    this.#loginTimeoutMs = options.loginTimeoutMs ?? 120_000;
    this.#logoutGraceMs = options.logoutGraceMs ?? 3_000;
  }

  resolveProfileDir(profileId: string): string {
    return resolveAntigravityProfileDir(this.#zcodeHome, profileId);
  }

  async #resolveExecutablePath(): Promise<string> {
    return typeof this.#executablePath === "function"
      ? await this.#executablePath()
      : this.#executablePath;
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
      ...(optionalString("gcpProject") === undefined ? {} : { gcpProject: optionalString("gcpProject")! }),
      ...(optionalString("gcpLocation") === undefined ? {} : { gcpLocation: optionalString("gcpLocation")! }),
      ...(optionalString("accountEmail") === undefined
        ? {}
        : { accountEmail: optionalString("accountEmail")! }),
      ...(optionalString("tokenSha256") === undefined
        ? {}
        : { tokenSha256: optionalString("tokenSha256")! }),
      ...(optionalString("displayName") === undefined
        ? {}
        : { displayName: optionalString("displayName")! }),
    });
  }

  async #saveCredential(profileId: string, credential: AntigravityStoredCredential): Promise<void> {
    await this.#credentialStore.save(antigravityCredentialKey(profileId), JSON.stringify(credential));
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

  async startPersonalLogin(profileId: string): Promise<AntigravityPersonalLoginHandle> {
    const id = profileId.trim();
    if (!id) throw new Error("Antigravity profileId 不能为空");
    const profileDir = this.resolveProfileDir(id);
    await mkdir(resolveAntigravityProfileAcpDir(profileDir), { recursive: true, mode: 0o700 });
    const executablePath = await this.#resolveExecutablePath();
    const logFile = resolveAntigravityProfileLogFile(profileDir);
    const args = buildAntigravityAcpArgs(profileDir, logFile, ["--login"]);
    const env = buildScrubbedAntigravityEnv(this.#baseEnv, { authMethod: "oauth-personal" });
    const child = spawnAntigravityProcess({
      executablePath,
      args,
      env,
      platform: this.#platform,
    });
    this.trackProcess(id, child);

    let stdoutBuffer = "";
    let stderrBuffer = "";
    let outputTail = "";
    const appendOutput = (chunk: string) => {
      outputTail = `${outputTail}${chunk}`.slice(-4_096);
    };
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      appendOutput(chunk);
      stdoutBuffer += chunk;
      let index = stdoutBuffer.indexOf("\n");
      while (index !== -1) {
        handleLine(stdoutBuffer.slice(0, index).replace(/\r$/u, ""));
        stdoutBuffer = stdoutBuffer.slice(index + 1);
        index = stdoutBuffer.indexOf("\n");
      }
    });
    child.stderr?.on("data", (chunk: string) => {
      appendOutput(chunk);
      stderrBuffer += chunk;
      let index = stderrBuffer.indexOf("\n");
      while (index !== -1) {
        handleLine(stderrBuffer.slice(0, index).replace(/\r$/u, ""));
        stderrBuffer = stderrBuffer.slice(index + 1);
        index = stderrBuffer.indexOf("\n");
      }
    });
    const cleanedLines = () => outputTail.replace(/\s+/gu, " ").trim().slice(0, 500);

    const pendingReady = deferred<AntigravityAuthorizationUrl>();
    const completion = deferred<AntigravityLoginCompletion>();
    let authorization: AntigravityAuthorizationUrl | undefined;
    let submitted = false;
    let closed = false;

    const fail = (error: Error) => {
      pendingReady.reject(error);
      completion.reject(error);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    };
    const handleLine = (line: string) => {
      if (closed) return;
      let candidate: string | undefined;
      if (line.startsWith(ANTIGRAVITY_AUTH_STDOUT_PREFIX)) {
        candidate = line.slice(ANTIGRAVITY_AUTH_STDOUT_PREFIX.length);
      } else if (line.startsWith(ANTIGRAVITY_AUTH_BROWSER_MARKER)) {
        try {
          const decoded = JSON.parse(line.slice(ANTIGRAVITY_AUTH_BROWSER_MARKER.length));
          if (typeof decoded === "string") candidate = decoded;
        } catch {
          candidate = undefined;
        }
      }
      if (candidate === undefined) return;
      let parsed: AntigravityAuthorizationUrl;
      try {
        parsed = parseAntigravityAuthorizationUrl(candidate, "code");
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      if (authorization) {
        if (authorization.authorizationUrl !== parsed.authorizationUrl) {
          fail(new Error("Antigravity 同时返回了多个 Google 登录请求"));
        }
        return;
      }
      authorization = parsed;
      pendingReady.resolve(parsed);
    };

    child.once("error", (error) => {
      if (closed) return;
      fail(new Error(`无法启动 Antigravity 登录进程: ${error.message}`));
    });
    child.once("exit", (code, signal) => {
      if (closed) return;
      if (!authorization) {
        fail(
          new Error(
            `Antigravity 登录进程在返回授权链接前退出 (code=${code ?? "null"}, signal=${signal ?? "null"}): ${cleanedLines()}`,
          ),
        );
      } else if (!submitted) {
        completion.reject(
          new Error(
            `Antigravity 登录进程意外退出 (code=${code ?? "null"}, signal=${signal ?? "null"}): ${cleanedLines()}`,
          ),
        );
      }
    });

    let auth: AntigravityAuthorizationUrl;
    try {
      auth = await Promise.race([
        pendingReady.promise,
        new Promise<never>((_, reject) => {
          const timer = setTimeout(
            () => reject(new Error("等待 Antigravity 返回 Google 授权链接超时")),
            this.#loginTimeoutMs,
          );
          timer.unref?.();
        }),
      ]);
    } catch (error) {
      closed = true;
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      throw error;
    }

    const waitForExit = (timeoutMs: number) =>
      new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve({ code: child.exitCode, signal: child.signalCode });
          return;
        }
        const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
          clearTimeout(timer);
          resolve({ code, signal });
        };
        const timer = setTimeout(() => {
          child.off("exit", onExit);
          reject(new Error("等待 Antigravity 登录进程退出超时"));
        }, timeoutMs);
        timer.unref?.();
        child.once("exit", onExit);
      });

    const state = {
      profileId: id,
      authMethod: "oauth-personal" as const,
      authorizationUrl: auth.authorizationUrl,
      redirectUri: auth.redirectUri,
      state: auth.state,
      callbackUrl: `${auth.redirectUri}?state=${encodeURIComponent(auth.state)}&code=`,
      submitResponse: async (response: string): Promise<AntigravityLoginCompletion> => {
        if (closed) throw new Error("Antigravity 登录会话已结束");
        if (submitted) throw new Error("Antigravity 登录响应已提交");
        const normalized = parseAntigravityLoginResponse(auth, response);
        if (normalized === undefined) {
          throw new Error("无效的 Antigravity 登录响应：请粘贴 code 或携带匹配 state 的完整回调 URL");
        }
        submitted = true;
        if (child.exitCode !== null || child.signalCode !== null) {
          const error = new Error("Antigravity 登录进程已退出");
          completion.reject(error);
          throw error;
        }
        if (!child.stdin?.writable) {
          const error = new Error("Antigravity 登录进程 stdin 不可用");
          completion.reject(error);
          throw error;
        }
        child.stdin.once("error", () => {
          if (!completion.settled()) completion.reject(new Error("Antigravity 登录进程 stdin 写入失败"));
        });
        child.stdin.write(`${normalized}\n`);
        let exit: { code: number | null; signal: NodeJS.Signals | null };
        try {
          exit = await waitForExit(this.#loginTimeoutMs);
        } catch (error) {
          closed = true;
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
          completion.reject(error);
          throw error;
        }
        if (exit.code !== 0) {
          const error = new Error(
            `Antigravity 登录失败 (code=${exit.code ?? "null"}, signal=${exit.signal ?? "null"}): ${cleanedLines()}`,
          );
          completion.reject(error);
          throw error;
        }
        try {
          const result = await this.#finalizeOAuthCompletion(id, "oauth-personal");
          completion.resolve(result);
          return result;
        } catch (error) {
          completion.reject(error);
          throw error;
        } finally {
          closed = true;
        }
      },
      waitForCompletion: () => completion.promise,
      cancel: async () => {
        if (!closed) {
          closed = true;
          const error = new Error("Antigravity 登录已取消");
          completion.reject(error);
          const exited = new Promise<void>((resolve) => {
            if (child.exitCode !== null || child.signalCode !== null) resolve();
            else child.once("exit", () => resolve());
          });
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
          await Promise.race([
            exited,
            new Promise<void>((resolve) => {
              const timer = setTimeout(() => {
                if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
                resolve();
              }, 1_500);
              timer.unref?.();
            }),
          ]);
        }
      },
    };
    return Object.freeze(state);
  }

  async startBusinessLogin(
    profileId: string,
    gcp?: { readonly gcpProject?: string | null; readonly gcpLocation?: string | null },
  ): Promise<AntigravityBusinessLoginHandle> {
    const id = profileId.trim();
    if (!id) throw new Error("Antigravity profileId 不能为空");
    const profileDir = this.resolveProfileDir(id);
    await mkdir(resolveAntigravityProfileAcpDir(profileDir), { recursive: true, mode: 0o700 });
    const executablePath = await this.#resolveExecutablePath();

    const completion = deferred<AntigravityLoginCompletion>();
    const ready = deferred<{ auth: AntigravityAuthorizationUrl; callbackUrl: string }>();
    const pendingCallback = deferred<void>();

    const server = http.createServer((request, response) => {
      void (async () => {
        try {
          if (request.method !== "GET") {
            response.writeHead(405, { "content-type": "text/plain; charset=utf-8" });
            response.end("Method Not Allowed");
            return;
          }
          const requestUrl = new URL(request.url ?? "/", "http://127.0.0.1");
          if (requestUrl.pathname !== "/callback") {
            response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
            response.end("Not Found");
            return;
          }
          if (!authorization) throw new Error("Antigravity 授权链接尚未返回");
          const query = new URLSearchParams(requestUrl.searchParams);
          const probe = new URL(authorization.redirectUri);
          probe.search = query.toString();
          validateAntigravityCallbackQuery(authorization, probe);
          const forwardUrl = new URL(authorization.redirectUri);
          forwardUrl.search = query.toString();
          validateAntigravityCallbackUrl(authorization, forwardUrl.toString());
          await requestLoopbackCallback(forwardUrl);
          response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          response.end("<!doctype html><meta charset=\"utf-8\"><title>Antigravity</title>Sign-in complete.");
          if (!pendingCallback.settled()) pendingCallback.resolve();
        } catch (error) {
          response.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
          response.end("Antigravity callback rejected");
          if (!pendingCallback.settled()) pendingCallback.reject(error);
        }
      })().catch((error) => {
        if (!pendingCallback.settled()) pendingCallback.reject(error);
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const address = server.address();
    if (typeof address !== "object" || address === null) {
      server.close();
      throw new Error("无法启动 Antigravity 本地 OAuth 回调服务");
    }
    const callbackUrl = `http://127.0.0.1:${address.port}/callback`;

    let authorization: AntigravityAuthorizationUrl | undefined;
    let closed = false;
    const onLine = (line: string) => {
      if (authorization || closed) return;
      let candidate: string | undefined;
      if (line.startsWith(ANTIGRAVITY_AUTH_STDOUT_PREFIX)) {
        candidate = line.slice(ANTIGRAVITY_AUTH_STDOUT_PREFIX.length);
      } else if (line.startsWith(ANTIGRAVITY_AUTH_BROWSER_MARKER)) {
        try {
          const decoded = JSON.parse(line.slice(ANTIGRAVITY_AUTH_BROWSER_MARKER.length));
          if (typeof decoded === "string") candidate = decoded;
        } catch {
          candidate = undefined;
        }
      }
      if (candidate === undefined) return;
      try {
        authorization = parseAntigravityAuthorizationUrl(candidate, "loopback");
        ready.resolve({ auth: authorization, callbackUrl });
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        ready.reject(failure);
        completion.reject(failure);
        void stopAll(failure);
      }
    };

    const client = createAntigravityAcpClient(
      {
        executablePath,
        zcodeHome: this.#zcodeHome,
        profileDir,
        profileId: id,
        authMethod: "oauth-business",
        baseEnv: this.#baseEnv,
        platform: this.#platform,
      },
      { onStdoutLine: onLine, onStderrLine: onLine },
    );
    this.trackProcess(id, client.child);

    const stopAll = async (error?: Error) => {
      if (closed) return;
      closed = true;
      if (!ready.settled() && error) ready.reject(error);
      if (!completion.settled() && error) completion.reject(error);
      await client.stop().catch(() => undefined);
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }).catch(() => undefined);
    };

    let authenticatePromise: Promise<unknown>;
    try {
      await initializeAntigravityAcpClient(client, {
        executablePath,
        clientVersion: this.#clientVersion,
        timeoutMs: this.#loginTimeoutMs,
      });
      authenticatePromise = client.request("authenticate", { methodId: "oauth-business" }, this.#loginTimeoutMs);
      authenticatePromise.catch((error) => {
        if (!completion.settled()) completion.reject(error);
        void stopAll(error instanceof Error ? error : new Error(String(error)));
      });
    } catch (error) {
      await stopAll(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }

    let resolved: { auth: AntigravityAuthorizationUrl; callbackUrl: string };
    try {
      resolved = await Promise.race([
        ready.promise,
        new Promise<never>((_, reject) => {
          const timer = setTimeout(
            () => reject(new Error("等待 Antigravity 返回企业 SSO 授权链接超时")),
            this.#loginTimeoutMs,
          );
          timer.unref?.();
        }),
      ]);
    } catch (error) {
      await stopAll(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
    const auth = resolved.auth;

    const handleCompletion = (async () => {
      try {
        await pendingCallback.promise;
        await authenticatePromise;
        await client.stop();
        const result = await this.#finalizeOAuthCompletion(id, "oauth-business", gcp);
        completion.resolve(result);
        return result;
      } catch (error) {
        await client.stop().catch(() => undefined);
        throw error;
      } finally {
        closed = true;
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections?.();
        }).catch(() => undefined);
      }
    })();
    handleCompletion.catch((error) => {
      if (!completion.settled()) completion.reject(error);
      void closed;
    });

    return Object.freeze({
      profileId: id,
      authMethod: "oauth-business" as const,
      authorizationUrl: auth.authorizationUrl,
      redirectUri: auth.redirectUri,
      state: auth.state,
      callbackUrl: resolved.callbackUrl,
      waitForCompletion: () => handleCompletion,
      cancel: async () => {
        const error = new Error("Antigravity 企业登录已取消");
        if (!completion.settled()) completion.reject(error);
        await stopAll();
      },
    });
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
        await stopChildGracefully(child, this.#logoutGraceMs, this.#platform);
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
      return Object.freeze({ profileId: id, stoppedProcesses, removedTokenFiles, credentialDeleted });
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

async function stopChildGracefully(
  child: ChildProcess,
  graceMs: number,
  platform: NodeJS.Platform,
): Promise<void> {
  const exited = new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else child.once("exit", () => resolve());
  });
  if (platform === "win32" && child.pid) {
    try {
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.once("error", () => undefined);
      await new Promise<void>((resolve) => {
        killer.once("exit", () => resolve());
        killer.once("error", () => resolve());
      });
    } catch {
      child.kill();
    }
  } else {
    child.kill("SIGTERM");
  }
  const exitedInTime = await Promise.race([
    exited.then(() => true),
    new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), graceMs);
      timer.unref?.();
    }),
  ]);
  if (exitedInTime) return;
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  await Promise.race([
    exited,
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 1_000);
      timer.unref?.();
    }),
  ]);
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

