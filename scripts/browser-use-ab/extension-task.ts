// T10 外部浏览器扩展只读任务（规格 §3.3）：真实 Chromium/Edge + MV3 扩展 + 桥 + 后端。
// 核验：① 持久化 profile 的真实登录态（HttpOnly Cookie + localStorage）可被只读读取；
// ② turnEnded 后扩展 chrome.debugger 自动解除（无 attached 目标）；③ 下一条命令仍可重新 attach。
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "playwright-core";
import { startTaskFixtureServer } from "./tasks.ts";
import type { ExtensionTaskResult, TaskCheck } from "./types.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const EXTENSION_DIR = join(REPO_ROOT, "packages/desktop/resources/chrome-extension");
const DESKTOP_DIR = join(REPO_ROOT, "packages/desktop");
const CONNECT_TIMEOUT_MS = 20_000;
const LOGIN_COOKIE_NAME = "zcode_ab_session";

interface LoggerLike {
  info(message: string, extra?: unknown): void;
  warn(message: string, extra?: unknown): void;
  debug(message: string, extra?: unknown): void;
}

const silentLogger: LoggerLike = {
  info: () => undefined,
  warn: () => undefined,
  debug: () => undefined,
};

function waitFor<T>(
  label: string,
  probe: () => T | undefined | Promise<T | undefined>,
  timeoutMs = CONNECT_TIMEOUT_MS,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  return new Promise<T>((resolvePromise, reject) => {
    const tick = async () => {
      try {
        const value = await probe();
        if (value !== undefined) {
          resolvePromise(value);
          return;
        }
      } catch (error) {
        reject(error);
        return;
      }
      if (Date.now() >= deadline) {
        reject(new Error(`timed out waiting for ${label}`));
        return;
      }
      setTimeout(() => void tick(), 100);
    };
    void tick();
  });
}

function defaultChannel(): string {
  if (process.platform === "win32") {
    const edge = join(
      process.env["PROGRAMFILES(X86)"] ?? "C:/Program Files (x86)",
      "Microsoft/Edge/Application/msedge.exe",
    );
    const edge64 = join(
      process.env.PROGRAMFILES ?? "C:/Program Files",
      "Microsoft/Edge/Application/msedge.exe",
    );
    if (existsSync(edge) || existsSync(edge64)) return "msedge";
  }
  return "chromium";
}

function isEnvironmentLaunchError(message: string): boolean {
  return /Executable doesn't exist|Failed to launch|Cannot find|ENOENT|browserType\.launchPersistentContext/i.test(
    message,
  );
}

/**
 * 直接向扩展 service worker 查询 chrome.debugger 是否仍附着在指定 tab。
 * 不能用 chrome.debugger.getTargets().attached 判断：Playwright 持久化上下文自身也会给页面/worker
 * 保持 CDP 附着，解除扩展调试后该标志仍可能为 true；sendCommand 未附着时返回
 * "Debugger is not attached to the tab with id" 才是扩展侧解除的直接证据。
 */
async function probeExtensionDebugger(
  worker: { evaluate<T>(fn: (...args: any[]) => Promise<T>, arg?: unknown): Promise<T> },
  chromeTabId: number,
): Promise<{ attached: boolean; error?: string }> {
  return await worker.evaluate(async (tabId) => {
    const chromeApi = (
      globalThis as unknown as {
        chrome: {
          debugger: {
            sendCommand(
              target: { tabId: number },
              method: string,
              params?: Record<string, unknown>,
            ): Promise<unknown>;
          };
        };
      }
    ).chrome;
    try {
      await chromeApi.debugger.sendCommand({ tabId }, "Runtime.evaluate", { expression: "1" });
      return { attached: true };
    } catch (error) {
      return {
        attached: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }, chromeTabId);
}

async function readAttachedTargets(worker: {
  evaluate<T>(fn: () => Promise<T>): Promise<T>;
}): Promise<Array<{ id: string; attached: boolean; url: string }>> {
  return await worker.evaluate(async () => {
    const chromeApi = (
      globalThis as unknown as {
        chrome: {
          debugger: {
            getTargets(
              callback: (targets: Array<{ id: string; attached: boolean; url: string }>) => void,
            ): void;
          };
        };
      }
    ).chrome;
    return await new Promise<Array<{ id: string; attached: boolean; url: string }>>(
      (resolveTargets) => {
        chromeApi.debugger.getTargets((targets) =>
          resolveTargets(
            targets.map((target) => ({
              id: String(target.id),
              attached: target.attached === true,
              url: String(target.url ?? ""),
            })),
          ),
        );
      },
    );
  });
}

async function runExtensionTask(input: {
  channel: string;
  timeoutMs: number;
}): Promise<ExtensionTaskResult> {
  if (!existsSync(EXTENSION_DIR)) {
    return {
      status: "skipped",
      channel: input.channel,
      reason: `extension resources not found at ${EXTENSION_DIR}`,
    };
  }
  const fixture = await startTaskFixtureServer();
  const userDataDir = await mkdtemp(join(tmpdir(), "zcode-browser-ab-ext-"));
  const previousEnv = {
    ZCODE_ENV: process.env.ZCODE_ENV,
    ZCODE_E2E_RUNTIME_LOG_DIR: process.env.ZCODE_E2E_RUNTIME_LOG_DIR,
  };
  process.env.ZCODE_ENV = "test";
  process.env.ZCODE_E2E_RUNTIME_LOG_DIR = join(userDataDir, "logs");
  let context: Awaited<ReturnType<typeof chromium.launchPersistentContext>> | undefined;
  let bridge: { close(): Promise<void>; start(): Promise<number | undefined> } | undefined;
  let backend: { close(): void; attachConnection(connection: unknown): void } | undefined;
  const checks: TaskCheck[] = [];
  try {
    const startedAt = Date.now();
    const { ChromeExtensionBridgeServer } = (await import(
      pathToFileURL(
        join(DESKTOP_DIR, "src/main/browserView/chromeExtension/chromeExtensionBridgeServer.ts"),
      ).href
    )) as {
      ChromeExtensionBridgeServer: new (options: Record<string, unknown>) => typeof bridge & object;
    };
    const { ChromeExtensionBrowserBackend } = (await import(
      pathToFileURL(
        join(DESKTOP_DIR, "src/main/browserView/chromeExtension/chromeExtensionBrowserBackend.ts"),
      ).href
    )) as {
      ChromeExtensionBrowserBackend: new (
        options: Record<string, unknown>,
      ) => typeof backend & object;
    };

    const backendInstance = new ChromeExtensionBrowserBackend({ logger: silentLogger });
    backend = backendInstance;
    const connectionEvents: Array<{ event: string; params: Record<string, unknown> }> = [];
    const bridgeInstance = new ChromeExtensionBridgeServer({
      appName: "ZCode A/B Extension Task",
      logger: silentLogger,
      onConnection: (connection: {
        attachConnection?: never;
        onEvent(listener: (event: string, params: unknown) => void): () => void;
      }) => {
        connection.onEvent((event, params) => {
          if (params && typeof params === "object" && !Array.isArray(params)) {
            connectionEvents.push({ event, params: params as Record<string, unknown> });
          }
        });
        backendInstance.attachConnection(connection);
      },
    });
    bridge = bridgeInstance;
    const port = await bridgeInstance.start();
    if (port === undefined) {
      return {
        status: "skipped",
        channel: input.channel,
        reason: "extension bridge could not bind any candidate port",
      };
    }

    try {
      context = await chromium.launchPersistentContext(userDataDir, {
        channel: input.channel,
        headless: true,
        viewport: null,
        args: [`--disable-extensions-except=${EXTENSION_DIR}`, `--load-extension=${EXTENSION_DIR}`],
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        status: isEnvironmentLaunchError(message) ? "skipped" : "failed",
        channel: input.channel,
        reason: `browser launch failed: ${message.slice(0, 300)}`,
        checks,
      };
    }
    context.on("page", (page) => page.on("dialog", () => undefined));

    const worker =
      context.serviceWorkers()[0] ??
      (await context.waitForEvent("serviceworker", { timeout: CONNECT_TIMEOUT_MS }));
    const instanceId = await waitFor("extension instance id", async () => {
      const stored = await worker.evaluate(async (key) => {
        const extensionApi = globalThis as unknown as {
          chrome: { storage: { local: { get(key: string): Promise<Record<string, unknown>> } } };
        };
        return (await extensionApi.chrome.storage.local.get(key))[key];
      }, "zcodeBridgeInstanceId");
      return typeof stored === "string" ? stored : undefined;
    });
    const browserId = `extension:${instanceId}`;
    const descriptor = await waitFor("extension descriptor", () =>
      (
        backendInstance as unknown as {
          descriptors(): Array<{ id: string; type: string; generation: number }>;
        }
      )
        .descriptors()
        .find((entry) => entry.id === browserId),
    );
    checks.push({ name: "extension-connected", passed: descriptor.type === "extension" });

    // ① 真实登录态：在持久化 profile 中先访问本地登录页写入 HttpOnly Cookie 与 localStorage。
    const loginPage = await context.newPage();
    await loginPage.goto(`${fixture.origin}/t10/login`);
    await loginPage.waitForLoadState("load");
    await loginPage.close();
    const cookies = await context.cookies(`${fixture.origin}/t10/account`);
    checks.push({
      name: "login-state-seeded",
      passed: cookies.some(
        (cookie) => cookie.name === LOGIN_COOKIE_NAME && cookie.httpOnly === true,
      ),
      detail: `cookies=${cookies.map((cookie) => `${cookie.name}${cookie.httpOnly ? "(httpOnly)" : ""}`).join(",") || "none"}`,
    });

    let requestCounter = 0;
    const execute = async (
      command: Record<string, unknown>,
      override: { turnId?: string } = {},
    ) => {
      const result = await (
        backendInstance as unknown as {
          execute(
            context: Record<string, unknown>,
            command: Record<string, unknown>,
          ): Promise<{
            ok: boolean;
            tab?: { tabId?: string };
            ax?: { text?: string; title?: string };
            value?: unknown;
            error?: { code?: string; message?: string };
          }>;
        }
      ).execute(
        {
          requestId: `ab-t10-${++requestCounter}`,
          browserId: descriptor.id,
          browserGeneration: descriptor.generation,
          sessionId: "ab-t10-session",
          turnId: override.turnId ?? "turn-1",
          workspaceKey: REPO_ROOT,
        },
        command,
      );
      return result;
    };

    const created = await execute({ method: "newTab" });
    const tabId = created.tab?.tabId;
    checks.push({
      name: "new-tab",
      passed: created.ok === true && Boolean(tabId),
      detail: created.error?.message,
    });
    if (!tabId) {
      return {
        status: "failed",
        channel: input.channel,
        durationMs: Date.now() - startedAt,
        checks,
        reason: "newTab did not return a tab id",
      };
    }
    const navigated = await execute({
      method: "navigate",
      url: `${fixture.origin}/t10/account`,
      tabId,
    });
    checks.push({
      name: "navigate-account",
      passed: navigated.ok === true,
      detail: navigated.error?.message,
    });

    // ② 只读任务：AX 状态与 evaluate 都读取到登录后内容；HttpOnly Cookie 不应出现在 document.cookie。
    const axState = await execute({ method: "ax", action: "state", tabId });
    const axText = axState.ax?.text ?? "";
    const axLoggedIn = axText.includes("Welcome back, Alice") && axText.includes("AC-90210");
    checks.push({ name: "ax-read-logged-in-page", passed: axState.ok === true && axLoggedIn });

    const evaluated = await execute({
      method: "evaluate",
      expression:
        "JSON.stringify({ text: document.body.innerText, localStorageToken: localStorage.getItem('zcode_ab_token'), cookieVisible: document.cookie })",
      tabId,
    });
    let evaluatedPayload: {
      text?: string;
      localStorageToken?: string | null;
      cookieVisible?: string;
    } = {};
    try {
      evaluatedPayload =
        typeof evaluated.value === "string"
          ? (JSON.parse(evaluated.value) as typeof evaluatedPayload)
          : ((evaluated.value as typeof evaluatedPayload) ?? {});
    } catch {
      evaluatedPayload = {};
    }
    const evaluateLoggedIn =
      evaluated.ok === true &&
      (evaluatedPayload.text ?? "").includes("Welcome back, Alice") &&
      (evaluatedPayload.text ?? "").includes("AC-90210");
    checks.push({
      name: "evaluate-read-logged-in-page",
      passed: evaluateLoggedIn,
      detail: evaluated.error?.message,
    });
    checks.push({
      name: "login-cookie-httpOnly",
      passed:
        evaluatedPayload.localStorageToken === "alice-token" &&
        !(evaluatedPayload.cookieVisible ?? "").includes(LOGIN_COOKIE_NAME),
    });

    // ③ 回合中调试器确实 attach 到受控 tab；turnEnded 后自动解除；下一条命令可重新 attach。
    // 用扩展 chrome.debugger.sendCommand 探测真实附着状态（详见 probeExtensionDebugger 注释）。
    const chromeTabId = Number(tabId.slice("chrome-tab:".length));
    const attachedBefore = (await readAttachedTargets(worker)).filter((target) => target.attached);
    const extensionAttachedBefore = await probeExtensionDebugger(worker, chromeTabId);
    checks.push({
      name: "debugger-attached-during-turn",
      passed:
        extensionAttachedBefore.attached &&
        attachedBefore.some((target) => target.url.includes("/t10/account")),
      detail: `extensionAttached=${extensionAttachedBefore.attached}; getTargets attached=${attachedBefore.length} [${attachedBefore.map((target) => `${target.id}:${target.url}`).join(", ")}]`,
    });
    const turnEnded = await execute({ method: "turnEnded", turnId: "turn-1" });
    checks.push({
      name: "turn-ended-ok",
      passed: turnEnded.ok === true,
      detail: turnEnded.error?.message,
    });
    try {
      const detachedProbe = await waitFor(
        "extension debugger auto detach",
        async () => {
          const probe = await probeExtensionDebugger(worker, chromeTabId);
          return probe.attached ? undefined : probe;
        },
        5_000,
      );
      const attachedAfter = (await readAttachedTargets(worker)).filter((target) => target.attached);
      checks.push({
        name: "turn-end-auto-detach",
        passed: true,
        detail: `extension debugger detached (${detachedProbe.error ?? "not attached"}); getTargets attached=${attachedAfter.length} (includes Playwright CDP attachments)`,
      });
    } catch (error) {
      const attachedAfter = (await readAttachedTargets(worker)).filter((target) => target.attached);
      const recentEvents = connectionEvents
        .slice(-6)
        .map((entry) => `${entry.event}:${JSON.stringify(entry.params).slice(0, 100)}`)
        .join(" | ");
      checks.push({
        name: "turn-end-auto-detach",
        passed: false,
        detail: `extension debugger still attached to tab ${chromeTabId}; getTargets attached=${attachedAfter.length}; events=[${recentEvents}]: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
    const afterTurn = await execute({ method: "ax", action: "state", tabId }, { turnId: "turn-2" });
    checks.push({
      name: "reattach-after-turn-end",
      passed: afterTurn.ok === true && (afterTurn.ax?.text ?? "").includes("Welcome back, Alice"),
      detail: afterTurn.error?.message,
    });

    const passed = checks.every((check) => check.passed);
    return {
      status: passed ? "passed" : "failed",
      channel: input.channel,
      durationMs: Date.now() - startedAt,
      checks,
      ...(passed
        ? {}
        : {
            reason: checks
              .filter((check) => !check.passed)
              .map((check) => check.name)
              .join("; "),
          }),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      status: isEnvironmentLaunchError(message) ? "skipped" : "failed",
      channel: input.channel,
      reason: message.slice(0, 500),
      checks,
    };
  } finally {
    await context?.close().catch(() => undefined);
    backend?.close();
    await bridge?.close().catch(() => undefined);
    await fixture.close();
    await rm(userDataDir, { recursive: true, force: true }).catch(() => undefined);
    if (previousEnv.ZCODE_ENV === undefined) delete process.env.ZCODE_ENV;
    else process.env.ZCODE_ENV = previousEnv.ZCODE_ENV;
    if (previousEnv.ZCODE_E2E_RUNTIME_LOG_DIR === undefined) {
      delete process.env.ZCODE_E2E_RUNTIME_LOG_DIR;
    } else {
      process.env.ZCODE_E2E_RUNTIME_LOG_DIR = previousEnv.ZCODE_E2E_RUNTIME_LOG_DIR;
    }
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      channel: { type: "string" },
      out: { type: "string" },
      "timeout-ms": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
  });
  if (values.help) {
    process.stdout.write(
      "Usage: pnpm exec tsx scripts/browser-use-ab/extension-task.ts [--channel=msedge] [--out <json>]\n",
    );
    return;
  }
  const channel = values.channel ?? defaultChannel();
  const timeoutMs = Number(values["timeout-ms"] ?? 20_000);
  const result = await runExtensionTask({
    channel,
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 20_000,
  });
  const json = `${JSON.stringify(result, null, 2)}\n`;
  if (values.out) await writeFile(resolve(values.out), json, "utf8");
  process.stdout.write(json);
  if (result.status === "failed") process.exitCode = 1;
}

main().catch((error: unknown) => {
  process.stderr.write(
    `[ab-extension] ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
