import { spawn, type ChildProcess } from "node:child_process";
import { mkdir } from "node:fs/promises";
import http from "node:http";
import type {
  AntigravityBusinessLoginHandle,
  AntigravityLoginCompletion,
  AntigravityLoginStartOptions,
  AntigravityPersonalLoginHandle,
} from "./auth-protocol.js";
import {
  ANTIGRAVITY_AUTH_BROWSER_MARKER,
  ANTIGRAVITY_AUTH_STDOUT_PREFIX,
  createAntigravityAbortError,
  parseAntigravityAuthorizationUrl,
  parseAntigravityLoginResponse,
  requestLoopbackCallback,
  throwIfAntigravityAborted,
  validateAntigravityCallbackQuery,
  validateAntigravityCallbackUrl,
  raceWithAntigravityAbort,
  type AntigravityAuthorizationUrl,
} from "./auth-protocol.js";
import {
  buildAntigravityAcpArgs,
  buildScrubbedAntigravityEnv,
  resolveAntigravityProfileAcpDir,
  resolveAntigravityProfileDir,
  resolveAntigravityProfileLogFile,
} from "./profile-paths.js";
import {
  createAntigravityAcpClient,
  initializeAntigravityAcpClient,
  spawnAntigravityProcess,
  type AntigravityAcpClient,
} from "./runtime-discovery.js";
import { mergeAntigravityProxyEnvPatch } from "./proxy-config.js";

export interface AntigravityOAuthLoginDeps {
  readonly zcodeHome: string;
  readonly platform: NodeJS.Platform;
  readonly clientVersion: string;
  readonly loginTimeoutMs: number;
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  readonly proxyEnvProvider?: () =>
    | Readonly<Record<string, string | undefined>>
    | Promise<Readonly<Record<string, string | undefined>>>;
  readonly resolveExecutablePath: (signal?: AbortSignal) => Promise<string>;
  readonly trackProcess: (profileId: string, child: ChildProcess) => void;
  readonly finalizeOAuthCompletion: (
    profileId: string,
    authMethod: "oauth-personal" | "oauth-business",
    gcp?: { readonly gcpProject?: string | null; readonly gcpLocation?: string | null },
  ) => Promise<AntigravityLoginCompletion>;
}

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

function timeoutAfter(
  ms: number,
  message: string,
): {
  promise: Promise<never>;
  clear: () => void;
} {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref?.();
  });
  return { promise, clear: () => timer && clearTimeout(timer) };
}

async function closeHttpServer(server: http.Server): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  }).catch(() => undefined);
}

/** 前置授权阶段取消必须立即终止子进程树（Windows .cmd 包装下只 kill 父壳会漏掉真正的 agy）。 */
function terminateChildNow(child: ChildProcess, platform: NodeJS.Platform): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (platform === "win32" && child.pid) {
    try {
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.once("error", () => undefined);
      killer.unref?.();
    } catch {
      // fallback below
    }
  }
  try {
    child.kill(platform === "win32" ? "SIGTERM" : "SIGKILL");
  } catch {
    // ignore already-exited child
  }
}

export async function stopAntigravityChildGracefully(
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

// 修复原因：agy v1.6.3 的 `agy acp ... --login`（带 SSH_CONNECTION）实测不再打印
// "Open the following link to authenticate the ACP server: " 前缀，而是输出多行交互提示：
//   Open this link in a browser to log in with Google:
//
//     https://accounts.google.com/o/oauth2/auth?access_type=offline&...&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&...&state=...
//
//   Then paste the authorization code, or the full URL of the page you land on, and press Enter:
// 授权链接是带两个空格缩进的独立一行。这里额外识别 line.trim() 后以 Google OAuth 前缀开头的独立行，
// 普通提示/日志行返回 undefined 绝不误触发 fail；提取出的候选仍必须经 parseAntigravityAuthorizationUrl 严格白名单校验。
const ANTIGRAVITY_STANDALONE_OAUTH_URL_PREFIX = "https://accounts.google.com/o/oauth2/";

function extractAuthorizationCandidate(line: string): string | undefined {
  if (line.startsWith(ANTIGRAVITY_AUTH_STDOUT_PREFIX)) {
    return line.slice(ANTIGRAVITY_AUTH_STDOUT_PREFIX.length);
  }
  if (line.startsWith(ANTIGRAVITY_AUTH_BROWSER_MARKER)) {
    try {
      const decoded: unknown = JSON.parse(line.slice(ANTIGRAVITY_AUTH_BROWSER_MARKER.length));
      return typeof decoded === "string" ? decoded : undefined;
    } catch {
      return undefined;
    }
  }
  const trimmedLine = line.trim();
  if (trimmedLine.startsWith(ANTIGRAVITY_STANDALONE_OAUTH_URL_PREFIX)) {
    return trimmedLine;
  }
  return undefined;
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

async function resolveProxyEnvPatch(
  deps: AntigravityOAuthLoginDeps,
  options?: AntigravityLoginStartOptions,
): Promise<Readonly<Record<string, string | undefined>> | undefined> {
  if (options?.proxyEnv) return options.proxyEnv;
  if (!deps.proxyEnvProvider) return undefined;
  const signal = options?.signal;
  return raceWithAntigravityAbort(Promise.resolve(deps.proxyEnvProvider()), signal);
}

export async function startPersonalAntigravityLogin(
  deps: AntigravityOAuthLoginDeps,
  profileId: string,
  options?: AntigravityLoginStartOptions,
): Promise<AntigravityPersonalLoginHandle> {
  const id = profileId.trim();
  if (!id) throw new Error("Antigravity profileId 不能为空");
  const signal = options?.signal;
  throwIfAntigravityAborted(signal);
  const profileDir = resolveAntigravityProfileDir(deps.zcodeHome, id);
  await mkdirAntigravityProfileDir(profileDir);
  throwIfAntigravityAborted(signal);
  const proxyEnv = await resolveProxyEnvPatch(deps, options);
  const baseEnv = mergeAntigravityProxyEnvPatch(deps.baseEnv, proxyEnv);
  const executablePath =
    options?.executablePath ??
    (await raceWithAntigravityAbort(deps.resolveExecutablePath(signal), signal));
  throwIfAntigravityAborted(signal);
  const logFile = resolveAntigravityProfileLogFile(profileDir);
  const args = buildAntigravityAcpArgs(profileDir, logFile, ["--login"]);
  const env = buildScrubbedAntigravityEnv(baseEnv, { authMethod: "oauth-personal" });
  const child = spawnAntigravityProcess({
    executablePath,
    args,
    env,
    platform: deps.platform,
  });
  deps.trackProcess(id, child);

  const pendingReady = deferred<AntigravityAuthorizationUrl>();
  const completion = deferred<AntigravityLoginCompletion>();
  let stdoutBuffer = "";
  let stderrBuffer = "";
  let outputTail = "";
  let authorization: AntigravityAuthorizationUrl | undefined;
  let submitted = false;
  let closed = false;

  const fail = (error: Error) => {
    if (closed) return;
    closed = true;
    pendingReady.reject(error);
    completion.reject(error);
    terminateChildNow(child, deps.platform);
  };
  const handleLine = (line: string) => {
    if (closed) return;
    const candidate = extractAuthorizationCandidate(line);
    if (candidate === undefined) return;
    let parsed: AntigravityAuthorizationUrl;
    try {
      parsed = parseAntigravityAuthorizationUrl(candidate, "code");
    } catch (error) {
      fail(toError(error));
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
  child.once("error", (error) => {
    if (closed) return;
    fail(new Error(`无法启动 Antigravity 登录进程: ${error.message}`));
  });
  child.once("exit", (code, signalCode) => {
    if (closed) return;
    const cleanedLines = outputTail.replace(/\s+/gu, " ").trim().slice(0, 500);
    if (!authorization) {
      fail(
        new Error(
          `Antigravity 登录进程在返回授权链接前退出 (code=${code ?? "null"}, signal=${signalCode ?? "null"}): ${cleanedLines}`,
        ),
      );
    } else if (!submitted) {
      completion.reject(
        new Error(
          `Antigravity 登录进程意外退出 (code=${code ?? "null"}, signal=${signalCode ?? "null"}): ${cleanedLines}`,
        ),
      );
    }
  });

  const timeout = timeoutAfter(deps.loginTimeoutMs, "等待 Antigravity 返回 Google 授权链接超时");
  const onAbort = () => fail(createAntigravityAbortError(signal?.reason));
  let auth: AntigravityAuthorizationUrl;
  try {
    throwIfAntigravityAborted(signal);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    auth = await Promise.race([pendingReady.promise, timeout.promise]);
    throwIfAntigravityAborted(signal);
  } catch (error) {
    closed = true;
    const failure = signal?.aborted ? createAntigravityAbortError(signal.reason) : toError(error);
    completion.reject(failure);
    terminateChildNow(child, deps.platform);
    throw failure;
  } finally {
    timeout.clear();
    signal?.removeEventListener("abort", onAbort);
  }

  const waitForExit = (timeoutMs: number) =>
    new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve({ code: child.exitCode, signal: child.signalCode });
        return;
      }
      const onExit = (code: number | null, signalCode: NodeJS.Signals | null) => {
        clearTimeout(timer);
        resolve({ code, signal: signalCode });
      };
      const timer = setTimeout(() => {
        child.off("exit", onExit);
        reject(new Error("等待 Antigravity 登录进程退出超时"));
      }, timeoutMs);
      timer.unref?.();
      child.once("exit", onExit);
    });

  return Object.freeze({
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
        if (!completion.settled())
          completion.reject(new Error("Antigravity 登录进程 stdin 写入失败"));
      });
      child.stdin.write(`${normalized}\n`);
      let exit: { code: number | null; signal: NodeJS.Signals | null };
      try {
        exit = await waitForExit(deps.loginTimeoutMs);
      } catch (error) {
        closed = true;
        terminateChildNow(child, deps.platform);
        completion.reject(error);
        throw error;
      }
      if (exit.code !== 0) {
        const cleanedLines = outputTail.replace(/\s+/gu, " ").trim().slice(0, 500);
        const error = new Error(
          `Antigravity 登录失败 (code=${exit.code ?? "null"}, signal=${exit.signal ?? "null"}): ${cleanedLines}`,
        );
        completion.reject(error);
        throw error;
      }
      try {
        const result = await deps.finalizeOAuthCompletion(id, "oauth-personal");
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
        completion.reject(createAntigravityAbortError("Antigravity 登录已取消"));
        await stopAntigravityChildGracefully(child, 1_500, deps.platform);
      }
    },
  });
}

async function mkdirAntigravityProfileDir(profileDir: string): Promise<void> {
  await mkdir(resolveAntigravityProfileAcpDir(profileDir), { recursive: true, mode: 0o700 });
}

export async function startBusinessAntigravityLogin(
  deps: AntigravityOAuthLoginDeps,
  profileId: string,
  gcp?: { readonly gcpProject?: string | null; readonly gcpLocation?: string | null },
  options?: AntigravityLoginStartOptions,
): Promise<AntigravityBusinessLoginHandle> {
  const id = profileId.trim();
  if (!id) throw new Error("Antigravity profileId 不能为空");
  const signal = options?.signal;
  throwIfAntigravityAborted(signal);
  const profileDir = resolveAntigravityProfileDir(deps.zcodeHome, id);
  await mkdirAntigravityProfileDir(profileDir);
  throwIfAntigravityAborted(signal);
  const proxyEnv = await resolveProxyEnvPatch(deps, options);
  const baseEnv = mergeAntigravityProxyEnvPatch(deps.baseEnv, proxyEnv);
  const executablePath =
    options?.executablePath ??
    (await raceWithAntigravityAbort(deps.resolveExecutablePath(signal), signal));
  throwIfAntigravityAborted(signal);

  const completion = deferred<AntigravityLoginCompletion>();
  const ready = deferred<{ auth: AntigravityAuthorizationUrl; callbackUrl: string }>();
  const pendingCallback = deferred<void>();

  let authorization: AntigravityAuthorizationUrl | undefined;
  let closed = false;
  let client: AntigravityAcpClient | undefined;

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
        response.end(
          '<!doctype html><meta charset="utf-8"><title>Antigravity</title>Sign-in complete.',
        );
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

  try {
    await raceWithAntigravityAbort(
      new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
      }),
      signal,
    );
  } catch (error) {
    await closeHttpServer(server);
    throw signal?.aborted ? createAntigravityAbortError(signal.reason) : toError(error);
  }
  const address = server.address();
  if (typeof address !== "object" || address === null) {
    await closeHttpServer(server);
    throw new Error("无法启动 Antigravity 本地 OAuth 回调服务");
  }
  const callbackUrl = `http://127.0.0.1:${address.port}/callback`;

  const onLine = (line: string) => {
    if (authorization || closed) return;
    const candidate = extractAuthorizationCandidate(line);
    if (candidate === undefined) return;
    try {
      authorization = parseAntigravityAuthorizationUrl(candidate, "loopback");
      ready.resolve({ auth: authorization, callbackUrl });
    } catch (error) {
      const failure = toError(error);
      ready.reject(failure);
      completion.reject(failure);
      void stopAll(failure);
    }
  };

  client = createAntigravityAcpClient(
    {
      executablePath,
      zcodeHome: deps.zcodeHome,
      profileDir,
      profileId: id,
      authMethod: "oauth-business",
      baseEnv,
      platform: deps.platform,
    },
    { onStdoutLine: onLine, onStderrLine: onLine },
  );
  const acpClient = client;
  deps.trackProcess(id, acpClient.child);

  async function stopAll(error?: Error): Promise<void> {
    if (closed) return;
    closed = true;
    if (error) {
      if (!ready.settled()) ready.reject(error);
      if (!completion.settled()) completion.reject(error);
      if (!pendingCallback.settled()) pendingCallback.reject(error);
    }
    await acpClient.stop().catch(() => undefined);
    await closeHttpServer(server);
  }

  const onAbort = () => {
    void stopAll(createAntigravityAbortError(signal?.reason));
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  let authenticatePromise: Promise<unknown>;
  try {
    throwIfAntigravityAborted(signal);
    if (signal?.aborted) throw createAntigravityAbortError(signal.reason);
    await initializeAntigravityAcpClient(acpClient, {
      executablePath,
      clientVersion: deps.clientVersion,
      timeoutMs: deps.loginTimeoutMs,
      ...(signal ? { signal } : {}),
    });
    throwIfAntigravityAborted(signal);
    authenticatePromise = acpClient.request(
      "authenticate",
      { methodId: "oauth-business" },
      deps.loginTimeoutMs,
      signal,
    );
    authenticatePromise.catch((error: unknown) => {
      if (closed) return;
      const failure = toError(error);
      if (!completion.settled()) completion.reject(failure);
      void stopAll(failure);
    });
    const timeout = timeoutAfter(deps.loginTimeoutMs, "等待 Antigravity 返回企业 SSO 授权链接超时");
    try {
      await Promise.race([ready.promise, timeout.promise]);
      throwIfAntigravityAborted(signal);
    } finally {
      timeout.clear();
    }
  } catch (error) {
    signal?.removeEventListener("abort", onAbort);
    const failure = signal?.aborted ? createAntigravityAbortError(signal.reason) : toError(error);
    await stopAll(failure);
    throw failure;
  }
  signal?.removeEventListener("abort", onAbort);

  if (!authorization) {
    await stopAll(new Error("Antigravity 企业登录缺少授权链接"));
    throw new Error("Antigravity 企业登录缺少授权链接");
  }
  const auth = authorization;
  const handleCompletion = (async () => {
    try {
      await pendingCallback.promise;
      await authenticatePromise;
      await acpClient.stop();
      const result = await deps.finalizeOAuthCompletion(id, "oauth-business", gcp);
      completion.resolve(result);
      return result;
    } catch (error) {
      await acpClient.stop().catch(() => undefined);
      throw error;
    } finally {
      closed = true;
      await closeHttpServer(server);
    }
  })();
  handleCompletion.catch((error: unknown) => {
    if (!completion.settled()) completion.reject(error);
  });

  return Object.freeze({
    profileId: id,
    authMethod: "oauth-business" as const,
    authorizationUrl: auth.authorizationUrl,
    redirectUri: auth.redirectUri,
    state: auth.state,
    callbackUrl,
    waitForCompletion: () => handleCompletion,
    cancel: async () => {
      const error = createAntigravityAbortError("Antigravity 企业登录已取消");
      if (!completion.settled()) completion.reject(error);
      await stopAll(error);
    },
  });
}
