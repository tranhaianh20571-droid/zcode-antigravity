import { spawn, type ChildProcess } from "node:child_process";
import type { Logger } from "@zcode/contracts";
import type { AntigravityProfileAuthMethod } from "@zcode/provider";
import {
  ANTIGRAVITY_ZCODE_CLIENT_VERSION,
  applyAntigravityProxyEnv,
  buildAntigravityAcpArgs,
  buildScrubbedAntigravityEnv,
  discoverAntigravityExecutable,
  isOfficialAntigravityServerName,
  mergeAntigravityProxyEnvPatch,
  resolveAntigravityProfileDir,
  resolveAntigravityProfileLogFile,
  resolveAntigravityVersionCapabilities,
  resolveEffectiveProxyConfig,
  type AntigravityVersionCapabilities,
  type EffectiveProxyConfig,
} from "@zcode/provider-node";
import { terminateMcpStdioProcessTree } from "../mcp/process-tree.js";
import {
  attachProcessToWindowsJobObject,
  type WindowsJobObjectController,
} from "../mcp/windows-job-object.js";

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const STDERR_LIMIT = 64 * 1024;
const EXIT_SETTLE_MS = 2_000;

export interface AntigravityAcpJsonRpcErrorShape {
  readonly code?: number;
  readonly message?: string;
  readonly data?: unknown;
}

export class AntigravityAcpRpcError extends Error {
  readonly code: number | undefined;
  readonly data: unknown;

  constructor(method: string, error: AntigravityAcpJsonRpcErrorShape) {
    super(
      `Antigravity ACP ${method} request failed${error.code === undefined ? "" : ` (${error.code})`}: ${error.message ?? "unknown error"}`,
    );
    this.name = "AntigravityAcpRpcError";
    this.code = error.code;
    this.data = error.data;
  }
}

export interface AntigravityAcpInitializeInfo {
  readonly raw: unknown;
  readonly agentInfo: { name: string; title?: string; version: string };
  readonly capabilities: AntigravityVersionCapabilities & { supportsLogout: boolean };
  readonly authMethods: Array<{ id: string; name?: string; description?: string }>;
  readonly clientInfo: { name: "zeno"; version: string };
  readonly clientCapabilities: {
    fs: { readTextFile: true; writeTextFile: false };
    terminal: false;
  };
}

export type AntigravityAcpServerRequestHandler = (
  method: string,
  params: unknown,
  signal?: AbortSignal,
) => Promise<unknown> | unknown;

export interface AntigravityAcpProcessManagerOptions {
  readonly profileDir?: string;
  readonly profileId?: string;
  readonly zcodeHome?: string;
  readonly authMethod?: AntigravityProfileAuthMethod;
  readonly executablePath?: string | (() => Promise<string> | string);
  readonly discoverExecutable?: () => Promise<string> | string;
  readonly managedEnv?: Readonly<Record<string, string | undefined>>;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly proxyEnv?: Readonly<Record<string, string | undefined>>;
  readonly resolveProxyConfig?: (input: {
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly platform: NodeJS.Platform;
  }) => Promise<EffectiveProxyConfig>;
  readonly logFile?: string;
  readonly cwd?: string;
  readonly platform?: NodeJS.Platform;
  readonly clientVersion?: string;
  readonly requestTimeoutMs?: number;
  readonly onNotification?: (method: string, params: unknown) => void;
  readonly onServerRequest?: AntigravityAcpServerRequestHandler;
  readonly onExit?: (info: { code: number | null; signal: NodeJS.Signals | null }) => void;
  readonly onStderr?: (chunk: string) => void;
  readonly logger?: Logger;
}

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  timer?: ReturnType<typeof setTimeout>;
}

export class AntigravityAcpProcessManager {
  readonly options: AntigravityAcpProcessManagerOptions;
  #child: ChildProcess | undefined;
  #windowsJob: WindowsJobObjectController | undefined;
  #nextId = 1;
  #buffer = "";
  #stderr = "";
  #pending = new Map<number, PendingRequest>();
  #exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }> | undefined;
  #exited = false;
  #closing = false;
  #lastActivityAt = Date.now();
  #initialized: AntigravityAcpInitializeInfo | undefined;
  #serverRequestController = new AbortController();
  #notificationHandler: ((method: string, params: unknown) => void) | undefined;
  #serverRequestHandler: AntigravityAcpServerRequestHandler | undefined;

  constructor(options: AntigravityAcpProcessManagerOptions) {
    this.options = options;
    this.#notificationHandler = options.onNotification;
    this.#serverRequestHandler = options.onServerRequest;
  }

  setHandlersForTurn(handlers: {
    onNotification?: (method: string, params: unknown) => void;
    onServerRequest?: AntigravityAcpServerRequestHandler;
  }): void {
    this.#notificationHandler = handlers.onNotification;
    this.#serverRequestHandler = handlers.onServerRequest;
  }

  clearHandlersForTurn(): void {
    this.#notificationHandler = undefined;
    this.#serverRequestHandler = undefined;
  }

  get initialized(): AntigravityAcpInitializeInfo | undefined {
    return this.#initialized;
  }

  get pid(): number | undefined {
    return this.#child?.pid;
  }

  get alive(): boolean {
    const child = this.#child;
    return Boolean(child && child.exitCode === null && child.signalCode === null && !this.#exited);
  }

  get lastActivityAt(): number {
    return this.#lastActivityAt;
  }

  resolveProfileDir(): string {
    if (this.options.profileDir) return this.options.profileDir;
    if (this.options.profileId && this.options.zcodeHome) {
      return resolveAntigravityProfileDir(this.options.zcodeHome, this.options.profileId);
    }
    throw new Error("Antigravity ACP process manager requires profileDir or profileId + zcodeHome");
  }

  async start(): Promise<void> {
    if (this.#child) return;
    const platform = this.options.platform ?? process.platform;
    const profileDir = this.resolveProfileDir();
    const baseEnv = await this.#resolveBaseEnvWithProxy(platform);
    const executablePath = await this.#resolveExecutablePath(baseEnv);
    const logFile = this.options.logFile ?? resolveAntigravityProfileLogFile(profileDir);
    const args = buildAntigravityAcpArgs(profileDir, logFile);
    const env = buildScrubbedAntigravityEnv(baseEnv, {
      authMethod: this.options.authMethod,
      managedEnv: this.options.managedEnv,
    });
    const spawnTarget = buildSpawnTarget(executablePath, args, platform);
    const child = spawn(spawnTarget.file, spawnTarget.args, {
      cwd: this.options.cwd,
      detached: platform !== "win32",
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      ...(spawnTarget.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    this.#child = child;
    this.#exited = false;
    this.#closing = false;
    this.#buffer = "";
    this.#stderr = "";
    this.#lastActivityAt = Date.now();
    this.#serverRequestController = new AbortController();

    this.#exitPromise = new Promise((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
      child.once("error", () => resolve({ code: null, signal: null }));
    });
    child.once("exit", (code, signal) => {
      this.#exited = true;
      this.#rejectAll(
        new Error(
          `Antigravity ACP process exited (code=${code ?? "null"}, signal=${signal ?? "null"})${this.#stderr.trim() ? `: ${this.#stderr.trim().slice(0, 500)}` : ""}`,
        ),
      );
      this.options.onExit?.({ code, signal });
    });
    child.once("error", (error) => {
      this.#exited = true;
      this.#rejectAll(error);
    });
    if (platform === "win32" && child.pid) {
      try {
        this.#windowsJob = await attachProcessToWindowsJobObject(child.pid, { platform });
      } catch {
        this.#windowsJob = undefined;
      }
    }

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      if (this.#stderr.length < STDERR_LIMIT) {
        this.#stderr = (this.#stderr + chunk).slice(-STDERR_LIMIT);
      }
      this.#lastActivityAt = Date.now();
      this.options.onStderr?.(chunk);
    });
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      this.#lastActivityAt = Date.now();
      this.#buffer += chunk;
      let newline = this.#buffer.indexOf("\n");
      while (newline !== -1) {
        const line = this.#buffer.slice(0, newline).replace(/\r$/u, "");
        this.#buffer = this.#buffer.slice(newline + 1);
        if (line.trim()) this.#handleLine(line);
        newline = this.#buffer.indexOf("\n");
      }
    });
  }

  stderrText(): string {
    return this.#stderr;
  }

  async initialize(): Promise<AntigravityAcpInitializeInfo> {
    if (this.#initialized) return this.#initialized;
    await this.start();
    const clientVersion = this.options.clientVersion ?? ANTIGRAVITY_ZCODE_CLIENT_VERSION;
    const clientInfo = { name: "zeno" as const, version: clientVersion };
    // Antigravity 的 diff 编辑依赖 fs.writeTextFile=false；终端也保持原生。
    const clientCapabilities = {
      fs: { readTextFile: true as const, writeTextFile: false as const },
      terminal: false as const,
    };
    const raw = await this.request("initialize", {
      protocolVersion: 1,
      clientCapabilities,
      clientInfo,
    });
    const record = asRecord(raw);
    const agentInfoRecord = asRecord(record?.agentInfo);
    const name = typeof agentInfoRecord?.name === "string" ? agentInfoRecord.name : "";
    const version = typeof agentInfoRecord?.version === "string" ? agentInfoRecord.version : "";
    if (!name || !version) {
      throw new Error("Antigravity ACP initialize response is missing agentInfo");
    }
    if (!isOfficialAntigravityServerName(name)) {
      throw new Error(`Rejected non-official Antigravity ACP server identity: ${name}`);
    }
    const capabilitiesBase = resolveAntigravityVersionCapabilities(version);
    const agentCapabilities = asRecord(record?.agentCapabilities);
    const auth = asRecord(agentCapabilities?.auth);
    const authMethods = Array.isArray(record?.authMethods)
      ? record.authMethods.flatMap((entry) => {
          const method = asRecord(entry);
          if (!method) return [];
          const id = typeof method.id === "string" ? method.id : "";
          if (!id) return [];
          return [
            {
              id,
              ...(typeof method.name === "string" ? { name: method.name } : {}),
              ...(typeof method.description === "string"
                ? { description: method.description }
                : {}),
            },
          ];
        })
      : [];
    this.#initialized = {
      agentInfo: {
        name,
        version,
        ...(typeof agentInfoRecord?.title === "string" ? { title: agentInfoRecord.title } : {}),
      },
      authMethods,
      capabilities: { ...capabilitiesBase, supportsLogout: auth?.logout === true },
      clientCapabilities,
      clientInfo,
      raw,
    };
    return this.#initialized;
  }

  async authenticate(methodId?: string): Promise<void> {
    const method =
      methodId ?? this.#initialized?.authMethods.find((entry) => entry.id)?.id ?? "oauth-personal";
    await this.request("authenticate", { methodId: method });
  }

  async newSession(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const result = asRecord(await this.request("session/new", params));
    if (!result) throw new Error("Antigravity ACP session/new returned an invalid result");
    return result;
  }

  /**
   * 返回原 Antigravity 账号时复用已保存会话：session/resume 不会重放旧工具调用；
   * 绝不调用会重放历史的 session/load。
   */
  async resumeSession(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const result = asRecord(await this.request("session/resume", params));
    if (!result) throw new Error("Antigravity ACP session/resume returned an invalid result");
    return result;
  }

  async setConfigOption(params: {
    sessionId: string;
    configId: string;
    value: string;
    [key: string]: unknown;
  }): Promise<unknown> {
    return await this.request("session/set_config_option", params);
  }

  async prompt(
    params: { sessionId: string; prompt: Array<Record<string, unknown>>; [key: string]: unknown },
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<unknown> {
    return await this.request("session/prompt", params, options?.timeoutMs ?? 0, options?.signal);
  }

  cancel(sessionId: string): void {
    if (!this.#child || this.#exited) return;
    this.notify("session/cancel", { sessionId });
  }

  request(
    method: string,
    params?: unknown,
    timeoutMs = this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (!this.#child || this.#exited) {
      return Promise.reject(new Error("Antigravity ACP process is not running"));
    }
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason instanceof Error
          ? signal.reason
          : new Error("Antigravity ACP request aborted"),
      );
    }
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanupAbort = () => signal?.removeEventListener("abort", onAbort);
      const onAbort = () => {
        const pending = this.#pending.get(id);
        if (!pending) return;
        this.#pending.delete(id);
        if (pending.timer) clearTimeout(pending.timer);
        cleanupAbort();
        reject(
          signal?.reason instanceof Error
            ? signal.reason
            : new Error("Antigravity ACP request aborted"),
        );
      };
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          const pending = this.#pending.get(id);
          if (!pending) return;
          this.#pending.delete(id);
          cleanupAbort();
          reject(new Error(`Antigravity ACP ${method} request timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#pending.set(id, { method, resolve, reject, ...(timer ? { timer } : {}) });
      const payload = {
        jsonrpc: "2.0",
        id,
        method,
        ...(params === undefined ? {} : { params }),
      };
      const stdin = this.#child?.stdin;
      if (!stdin) {
        this.#pending.delete(id);
        if (timer) clearTimeout(timer);
        cleanupAbort();
        reject(new Error("Antigravity ACP stdin is unavailable"));
        return;
      }
      stdin.write(`${JSON.stringify(payload)}\n`, (error) => {
        if (!error) return;
        const pending = this.#pending.get(id);
        if (!pending) return;
        this.#pending.delete(id);
        if (pending.timer) clearTimeout(pending.timer);
        cleanupAbort();
        reject(error);
      });
    });
  }

  notify(method: string, params?: unknown): void {
    const stdin = this.#child?.stdin;
    if (!stdin || this.#exited) return;
    stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) })}\n`,
    );
  }

  async waitForExit(
    timeoutMs = 5_000,
  ): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    if (!this.#exitPromise) return { code: null, signal: null };
    return await Promise.race([
      this.#exitPromise,
      new Promise<never>((_, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Timed out waiting for Antigravity ACP process exit")),
          timeoutMs,
        );
        timer.unref?.();
      }),
    ]);
  }

  async terminate(timeoutMs = EXIT_SETTLE_MS): Promise<void> {
    const child = this.#child;
    if (!child) return;
    if (this.#closing && this.#exited) return;
    this.#closing = true;
    this.#serverRequestController.abort(new Error("Antigravity ACP process terminated"));
    try {
      child.stdin?.end();
    } catch {
      // ignore
    }
    const job = this.#windowsJob;
    this.#windowsJob = undefined;
    if (job) {
      try {
        job.terminate();
      } catch {
        // ignore
      }
      try {
        job.close();
      } catch {
        // ignore
      }
    }
    const pid = child.pid;
    if (pid && !this.#exited) {
      try {
        await terminateMcpStdioProcessTree(pid);
      } catch {
        // Fallback below also sends a direct signal.
      }
    }
    if (!this.#exited) {
      try {
        if ((this.options.platform ?? process.platform) !== "win32") {
          try {
            process.kill(-(pid ?? 0), "SIGKILL");
          } catch {
            // ignore
          }
        }
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
    if (this.#exitPromise) {
      await Promise.race([
        this.#exitPromise,
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, timeoutMs);
          timer.unref?.();
        }),
      ]);
    }
    this.#exited = true;
    this.#child = undefined;
    this.#initialized = undefined;
    this.#rejectAll(new Error("Antigravity ACP process terminated"));
  }

  async #resolveBaseEnvWithProxy(platform: NodeJS.Platform): Promise<Record<string, string>> {
    const rawBaseEnv = this.options.baseEnv ?? process.env;
    if (this.options.proxyEnv) {
      return mergeAntigravityProxyEnvPatch(rawBaseEnv, this.options.proxyEnv);
    }
    // 桌面 Host 已把 Zeno httpProxy 注入 Agent 进程 env（走 env 分支直接命中）；
    // 独立 CLI / 无显式代理 env 时实时回落 OS 系统代理（如 FlClash），保证对话期 agy 也走同源代理。
    const proxy = this.options.resolveProxyConfig
      ? await this.options.resolveProxyConfig({ env: rawBaseEnv, platform })
      : await resolveEffectiveProxyConfig({ env: rawBaseEnv, platform });
    return applyAntigravityProxyEnv(rawBaseEnv, proxy);
  }

  async #resolveExecutablePath(
    baseEnv?: Readonly<Record<string, string | undefined>>,
  ): Promise<string> {
    const configured = this.options.executablePath;
    if (typeof configured === "function") return await configured();
    if (configured) return configured;
    if (this.options.discoverExecutable) return await this.options.discoverExecutable();
    const zcodeHome = this.options.zcodeHome;
    if (!zcodeHome) throw new Error("Antigravity ACP discovery requires zcodeHome");
    const executable = await discoverAntigravityExecutable({
      autoDownload: false,
      baseEnv: baseEnv ?? this.options.baseEnv ?? process.env,
      ...(this.options.platform ? { platform: this.options.platform } : {}),
      zcodeHome,
    });
    return executable.path;
  }

  #handleLine(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    const record = asRecord(message);
    if (!record) return;
    const id = record.id;
    if (typeof record.method === "string") {
      if (typeof id === "number" || typeof id === "string") {
        void this.#handleServerRequest(id, record.method, record.params);
      } else {
        this.#notificationHandler?.(record.method, record.params);
      }
      return;
    }
    if (typeof id !== "number") return;
    const pending = this.#pending.get(id);
    if (!pending) return;
    this.#pending.delete(id);
    if (pending.timer) clearTimeout(pending.timer);
    if (record.error !== undefined && typeof record.error === "object") {
      pending.reject(
        new AntigravityAcpRpcError(pending.method, record.error as AntigravityAcpJsonRpcErrorShape),
      );
    } else {
      pending.resolve(record.result);
    }
  }

  async #handleServerRequest(id: number | string, method: string, params: unknown): Promise<void> {
    const handler = this.#serverRequestHandler;
    const writeResponse = (payload: Record<string, unknown>) => {
      const stdin = this.#child?.stdin;
      if (!stdin || this.#exited) return;
      stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...payload })}\n`);
    };
    if (!handler) {
      writeResponse({
        error: { code: -32601, message: `Unhandled ACP client method: ${method}` },
      });
      return;
    }
    try {
      const result = await handler(method, params, this.#serverRequestController.signal);
      writeResponse({ result: result ?? {} });
    } catch (error) {
      writeResponse({
        error: {
          code: -32603,
          message: error instanceof Error ? error.message : String(error),
          ...(error && typeof error === "object" && "data" in error
            ? { data: (error as { data?: unknown }).data }
            : {}),
        },
      });
    }
  }

  #rejectAll(error: unknown): void {
    for (const [id, pending] of this.#pending) {
      this.#pending.delete(id);
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(error);
    }
  }
}

export function isAntigravityAuthRequiredError(error: unknown): boolean {
  if (!(error instanceof AntigravityAcpRpcError)) return false;
  if (error.code === -32000 || error.code === 401) return true;
  const data = asRecord(error.data);
  if (data?.authRequired === true || data?.type === "auth_required") return true;
  return /auth(?:entication)?\s*required|not authenticated|login required/i.test(error.message);
}

function buildSpawnTarget(
  executablePath: string,
  args: string[],
  platform: NodeJS.Platform,
): { file: string; args: string[]; windowsVerbatimArguments?: boolean } {
  if (platform === "win32" && /\.(?:cmd|bat)$/iu.test(executablePath)) {
    const quote = (value: string) => `"${value.replaceAll('"', '\\"')}"`;
    const commandLine = [executablePath, ...args].map(quote).join(" ");
    return {
      file: process.env.ComSpec || "cmd.exe",
      args: ["/d", "/s", "/c", `"${commandLine}"`],
      windowsVerbatimArguments: true,
    };
  }
  return { file: executablePath, args };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
