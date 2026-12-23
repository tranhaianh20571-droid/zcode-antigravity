/**
 * Chrome 扩展 Browser Use 的可重复浏览器验收（docs/browser-use/2026-11-18-chrome-extension-backend-spec.md §9）。
 *
 * 真实链路：Playwright 启动的 Chromium 加载 resources/chrome-extension → 扩展 service worker 探测并连上
 * ChromeExtensionBridgeServer → ChromeExtensionBrowserBackend 执行与模型同一套 BrowserCommand。
 * 不使用 mock：页面、扩展、chrome.debugger、WebSocket 都是真实的。
 *
 * 用法：pnpm --filter @zcode/desktop test:chrome-extension-bridge-smoke [-- --headed] [--channel=msedge]
 * `--channel` 取 Playwright 浏览器渠道，默认 Playwright 自带的 chromium；`msedge` 验收本机 Microsoft Edge。
 * Google Chrome 品牌版自 137 起不接受 `--load-extension`，不能用这个脚本加载（见 spec §9）。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type BrowserContext, type CDPSession } from "playwright-core";
import sharp from "sharp";
import { WebSocket } from "ws";
import type { BrowserCommand, BrowserCommandResult } from "@zcode/shared";
import type { ControlledView } from "../src/main/browserView/browserCommandExecutor.js";
import { ChromeExtensionBridgeServer } from "../src/main/browserView/chromeExtension/chromeExtensionBridgeServer.js";
import type { ChromeExtensionExecutionContext } from "../src/main/browserView/chromeExtension/contract.js";
import type { ChromeExtensionConnection } from "../src/main/browserView/chromeExtension/chromeExtensionConnection.js";
import {
  CHROME_EXTENSION_BRIDGE_FALLBACK_PORTS,
  CHROME_EXTENSION_BRIDGE_PATH,
  CHROME_EXTENSION_BRIDGE_PRIMARY_PORTS,
  ZCODE_CHROME_EXTENSION_DEV_ID,
} from "../src/main/browserView/chromeExtension/chromeExtensionProtocol.js";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const extensionDir = resolve(scriptDir, "../resources/chrome-extension");
const headed = process.argv.includes("--headed");
const channel =
  process.argv.find((arg) => arg.startsWith("--channel="))?.slice("--channel=".length) ??
  "chromium";
const CONNECT_TIMEOUT_MS = 20_000;

const PAGE_HTML = `<!doctype html>
<html>
  <head><title>Bridge Smoke</title></head>
  <body>
    <h1>ZCode Bridge Smoke</h1>
    <label>Name <input id="name" aria-label="Name" /></label>
    <button id="greet" onclick="document.getElementById('out').textContent = 'Hello, ' + document.getElementById('name').value">Greet</button>
    <p id="out"></p>
    <button id="ask" onclick="setTimeout(() => { document.getElementById('answer').textContent = confirm('Proceed?') ? 'yes' : 'no'; }, 0)">Ask</button>
    <p id="answer"></p>
    <input id="keys" aria-label="Keys" />
    <a href="/second">Second page</a>
  </body>
</html>`;

const SECOND_HTML = `<!doctype html><html><head><title>Second</title></head><body><p id="second">second page</p></body></html>`;

const SAME_FRAME_HTML = `<!doctype html><html><head><title>Same Frame</title></head><body><button>Same Frame Button</button></body></html>`;
const CROSS_FRAME_HTML = `<!doctype html><html><head><title>Cross Frame</title></head><body><button>Cross Frame Button</button></body></html>`;

/** AX 验收页：假隐藏文本、密码、隐藏文件输入框、同源/跨源 iframe、shadow DOM 与动作/遮挡控件。 */
const AX_HTML = (crossOrigin: string) => `<!doctype html>
<html>
  <head><title>AX Smoke</title></head>
  <body>
    <h1>AX Smoke</h1>
    <label>Name <input id="ax-name" aria-label="AX Name" /></label>
    <button id="ax-button" onclick="document.getElementById('ax-status').textContent = 'Submitted ' + document.getElementById('ax-name').value">AX Submit</button>
    <p id="ax-status" role="status">Idle</p>
    <button id="ax-covered" type="button">Covered Target</button>
    <button id="ax-next" type="button" onclick="location.href='/second'">AX Next</button>
    <button id="ax-popup" type="button" onclick="window.open('/second?popup=1', '_blank')">AX Popup</button>
    <button id="ax-dialog" type="button" onclick="window.axDialogResult = confirm('AX Confirm?'); document.getElementById('ax-dialog-status').textContent = window.axDialogResult ? 'Dialog accepted' : 'Dialog dismissed'">AX Dialog</button>
    <p id="ax-dialog-status" role="status">No dialog yet</p>
    <div id="ax-overlay" role="dialog" aria-label="AX Overlay" style="position:fixed;inset:0;z-index:50;background:rgba(255,255,255,.8);display:none">Blocking overlay</div>
    <p style="opacity:0">Fake hidden success</p>
    <input type="password" aria-label="AX Password" value="hunter2" />
    <input type="file" aria-label="AX Hidden File" style="display:none" />
    <iframe title="Same Frame" src="/ax-frame-same"></iframe>
    <iframe title="Cross Frame" src="${crossOrigin}/cross-frame"></iframe>
    <div id="ax-shadow"></div>
    <script>
      const root = document.getElementById('ax-shadow').attachShadow({ mode: 'open' });
      root.innerHTML = '<button>Shadow Action</button>';
    </script>
  </body>
</html>`;

function log(step: string, detail?: unknown): void {
  console.log(`[smoke] ${step}${detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`);
}

async function startCrossFrameServer(): Promise<{ server: Server; origin: string }> {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(CROSS_FRAME_HTML);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  assert(address && typeof address === "object");
  // 与 127.0.0.1 不同源且不同 site，触发 OOPIF；页面内 iframe 由浏览器解析 localhost 连到同一个 listener。
  return { server, origin: `http://localhost:${address.port}` };
}

async function startPageServer(crossOrigin: string): Promise<{ server: Server; origin: string }> {
  const server = createServer((request, response) => {
    const path = request.url ?? "";
    const body = path.startsWith("/second")
      ? SECOND_HTML
      : path.startsWith("/ax-frame-same")
        ? SAME_FRAME_HTML
        : path.startsWith("/ax")
          ? AX_HTML(crossOrigin)
          : PAGE_HTML;
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(body);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  assert(address && typeof address === "object");
  return { server, origin: `http://127.0.0.1:${address.port}` };
}

/** 用真实 Playwright CDP 会话适配 ControlledView，代表内置侧（IAB 共用同一 executor 接缝与 AX 核心）。 */
function createCdpControlledView(session: CDPSession): ControlledView {
  return {
    webContents: {
      loadURL: async () => undefined,
      getURL: () => "",
      getTitle: () => "",
      canGoBack: () => false,
      canGoForward: () => false,
      goBack: () => undefined,
      goForward: () => undefined,
      reload: () => undefined,
      executeJavaScript: async () => undefined,
      sendInputEvent: () => undefined,
    },
    cdp: {
      send: (method, params) =>
        (session.send as (method: string, params?: unknown) => Promise<unknown>)(method, params),
    },
  };
}

/** 去掉节点 id 与新增标记，只比较状态文本内容（两个独立文档的 backendNodeId 不同）。 */
function normalizeAxText(text: string): string {
  return text.replace(/\[\d+\]/gu, "[id]").replace(/ \*$/gmu, "");
}

function axNodeLines(text: string): string[] {
  return text.split("\n").filter((line) => line.startsWith("["));
}

/** 从 AX 状态文本中按 role + name 查节点标识（`[<id>] <role> "<name>"`）。 */
function axNodeId(text: string, role: string, name: string): number {
  const line = text
    .split("\n")
    .find(
      (candidate) =>
        candidate.startsWith("[") &&
        candidate.includes(` ${role} `) &&
        candidate.includes(`"${name}"`),
    );
  assert(line, `ax node ${role} "${name}" is missing from state:\n${text}`);
  const id = Number(/^\[(\d+)\]/u.exec(line)?.[1]);
  assert(Number.isInteger(id) && id > 0, `invalid ax node id in line: ${line}`);
  return id;
}

async function waitFor<T>(
  label: string,
  probe: () => T | undefined | Promise<T | undefined>,
  timeoutMs = CONNECT_TIMEOUT_MS,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value !== undefined) return value;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function expectOk(result: BrowserCommandResult, label: string): BrowserCommandResult {
  assert.equal(result.ok, true, `${label} failed: ${JSON.stringify(result.error)}`);
  return result;
}

/** 给可能被弹窗阻塞挂起的调用加验收超时，失败时报告具体步骤而不是拖到脚本超时。 */
async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return await Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      timer.unref?.();
    }),
  ]);
}

async function rejectsUpgrade(port: number, headers: Record<string, string>): Promise<boolean> {
  return await new Promise<boolean>((done) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}${CHROME_EXTENSION_BRIDGE_PATH}`, {
      headers,
    });
    socket.once("open", () => {
      socket.close();
      done(false);
    });
    socket.once("error", () => done(true));
    socket.once("unexpected-response", () => done(true));
  });
}

/**
 * 占住原始端口段，让后续启动的桥实例只能落到备用端口段。已被别的进程占用的端口本身就是不可用的，
 * 绑定失败不算错误；返回真正由本脚本占住的 server，结束时关闭。
 */
async function occupyPrimaryPorts(): Promise<Server[]> {
  const occupied: Server[] = [];
  for (const port of CHROME_EXTENSION_BRIDGE_PRIMARY_PORTS) {
    const server = createServer((_request, response) => {
      response.writeHead(404).end();
    });
    const bound = await new Promise<boolean>((done) => {
      server.once("error", () => done(false));
      server.listen(port, "127.0.0.1", () => done(true));
    });
    if (bound) occupied.push(server);
    else server.close();
  }
  return occupied;
}

async function main(): Promise<void> {
  const { server: crossFrameServer, origin: crossOrigin } = await startCrossFrameServer();
  const { server: pageServer, origin } = await startPageServer(crossOrigin);
  const userDataDir = await mkdtemp(join(tmpdir(), "zcode-chrome-ext-smoke-"));
  // executor 链路会加载 main logger，它在导入时就确定日志目录；验收日志写进临时目录，不污染用户日志。
  process.env.ZCODE_ENV ??= "test";
  process.env.ZCODE_E2E_RUNTIME_LOG_DIR ??= join(userDataDir, "logs");
  const { ChromeExtensionBrowserBackend } =
    await import("../src/main/browserView/chromeExtension/chromeExtensionBrowserBackend.js");
  const { executeBrowserCommandOnView } =
    await import("../src/main/browserView/browserCommandExecutor.js");
  const backend = new ChromeExtensionBrowserBackend({
    logger: { info: (m) => log(m), warn: (m) => log(m), debug: () => undefined },
    // 生产装配用 Electron nativeImage；验收在纯 Node 里运行，用等价的 sharp 实现验证 CSS 像素归一化。
    resizeScreenshotToCssPixels: async (base64Png, target) =>
      (
        await sharp(Buffer.from(base64Png, "base64"))
          .resize(target.width, target.height)
          .png()
          .toBuffer()
      ).toString("base64"),
  });
  const connections: ChromeExtensionConnection[] = [];
  const bridge = new ChromeExtensionBridgeServer({
    appName: "ZCode Smoke",
    logger: { info: (m) => log(m), warn: (m) => log(m), debug: () => undefined },
    onConnection: (connection) => {
      connections.push(connection);
      backend.attachConnection(connection);
    },
  });
  let context: BrowserContext | undefined;
  try {
    const port = await bridge.start();
    assert(port !== undefined, "bridge must bind one of the extension ports");
    log("bridge listening", { port });

    // 安全边界：网页 Origin、其他扩展 Origin、错误 Host 都必须被拒绝。
    assert(
      await rejectsUpgrade(port, { origin: "https://evil.example" }),
      "web origin must be rejected",
    );
    assert(
      await rejectsUpgrade(port, { origin: "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }),
      "foreign extension origin must be rejected",
    );
    assert(
      await rejectsUpgrade(port, {
        origin: `chrome-extension://${ZCODE_CHROME_EXTENSION_DEV_ID}`,
        host: "evil.example",
      }),
      "non-loopback host must be rejected",
    );
    log("security checks passed");

    context = await chromium.launchPersistentContext(userDataDir, {
      channel,
      headless: !headed,
      viewport: null,
      args: [`--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`],
    });
    // Playwright 在没有 dialog 监听时会自动关闭弹窗；挂一个空监听，让弹窗留给扩展链路处理。
    context.on("page", (page) => page.on("dialog", () => undefined));
    const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
    assert(
      worker.url().startsWith(`chrome-extension://${ZCODE_CHROME_EXTENSION_DEV_ID}/`),
      worker.url(),
    );
    log("extension loaded", { id: ZCODE_CHROME_EXTENSION_DEV_ID });

    // 开发机自己的 Chrome 若装了扩展，也会连上本脚本的 bridge；只认本脚本启动的浏览器实例。
    const instanceId = await waitFor("extension instance id", async () => {
      const stored = await worker.evaluate(async (key) => {
        const extensionApi = globalThis as unknown as {
          chrome: { storage: { local: { get(key: string): Promise<Record<string, unknown>> } } };
        };
        return (await extensionApi.chrome.storage.local.get(key))[key];
      }, "zcodeBridgeInstanceId");
      return typeof stored === "string" ? stored : undefined;
    });
    const ownBrowserId = `extension:${instanceId}`;
    const ownDescriptor = () => backend.descriptors().find((item) => item.id === ownBrowserId);
    const descriptor = await waitFor("extension descriptor", ownDescriptor);
    assert.equal(descriptor.type, "extension");
    if (channel === "msedge") assert.equal(descriptor.metadata?.browserName, "Microsoft Edge");
    log("descriptor", descriptor);

    const ctx: ChromeExtensionExecutionContext = {
      requestId: "",
      browserId: descriptor.id,
      browserGeneration: descriptor.generation,
      sessionId: "smoke-session",
      turnId: "turn-1",
      workspaceKey: "/Users/dev/smoke",
    };
    let requestCounter = 0;
    const run = async (
      command: BrowserCommand,
      override: Partial<ChromeExtensionExecutionContext> = {},
    ) =>
      await backend.execute({ ...ctx, ...override, requestId: `req-${++requestCounter}` }, command);

    // 1. 新建受控 tab 并导航。
    const created = expectOk(await run({ method: "newTab" }), "newTab");
    const tabId = created.tab?.tabId;
    assert(tabId, "newTab must return a tab id");
    assert.equal(created.meta?.backendType, "extension");
    const navigated = expectOk(
      await run({ method: "navigate", url: `${origin}/`, tabId }),
      "navigate",
    );
    assert.equal(navigated.state?.title, "Bridge Smoke");
    log("navigate", navigated.state);

    // 2. Playwright DOM 快照 + locator 输入与点击（模型默认路径）。
    const dom = expectOk(
      await run({ method: "playwright", action: { name: "domSnapshot" }, tabId }),
      "domSnapshot",
    );
    assert.match(JSON.stringify(dom.value), /Greet/u);
    expectOk(
      await run({
        method: "playwright",
        action: { name: "locator", selector: "#name", operation: "fill", value: "ZCode" },
        tabId,
      }),
      "locator fill",
    );
    expectOk(
      await run({
        method: "playwright",
        action: { name: "locator", selector: "#greet", operation: "click" },
        tabId,
      }),
      "locator click",
    );
    const greeting = expectOk(
      await run({
        method: "evaluate",
        expression: "document.getElementById('out').textContent",
        tabId,
      }),
      "evaluate",
    );
    assert.equal(greeting.value, "Hello, ZCode");
    log("locator fill/click", greeting.value);

    // 3. ref 快照与可信输入（CDP Input）。
    const snapshot = expectOk(await run({ method: "snapshot", tabId }), "snapshot");
    const keysRef = snapshot.snapshot?.elements.find((element) => element.name === "Keys")?.ref;
    assert(keysRef, "snapshot must expose the Keys input");
    expectOk(await run({ method: "click", ref: keysRef, tabId }), "click ref");
    expectOk(await run({ method: "type", text: "abc", tabId }), "type");
    expectOk(await run({ method: "press", key: "Backspace", tabId }), "press");
    const typed = expectOk(
      await run({ method: "evaluate", expression: "document.getElementById('keys').value", tabId }),
      "evaluate typed",
    );
    assert.equal(typed.value, "ab");
    log("ref click/type/press", typed.value);

    // 4. 截图按 CSS 像素返回，与坐标系一致。
    const shot = expectOk(await run({ method: "screenshot", tabId }), "screenshot");
    assert(shot.image?.base64 && shot.image.base64.length > 100, "screenshot must contain data");
    const listed = expectOk(await run({ method: "list" }), "list");
    assert.equal(listed.tabs?.length, 1);
    const viewport = listed.tabs?.[0]?.viewport;
    const png = Buffer.from(shot.image.base64.slice(0, 64), "base64");
    const raster = { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
    // 截图必须与模型使用的 CSS 坐标同系；Retina 下高分辨率首帧要被降采样到 viewport 尺寸。
    assert.deepEqual(raster, viewport, "screenshot raster must match the CSS viewport");
    log("screenshot", { raster, viewport });

    // 5. JS 弹窗：观察并处理。
    expectOk(
      await run({
        method: "playwright",
        action: { name: "locator", selector: "#ask", operation: "click" },
        tabId,
      }),
      "click ask",
    );
    let pending: BrowserCommandResult | undefined;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      pending = expectOk(await run({ method: "getDialog", tabId }), "getDialog");
      if (pending.dialog) break;
      await new Promise((done) => setTimeout(done, 100));
    }
    assert.equal(pending?.dialog?.type, "confirm");
    expectOk(await run({ method: "handleDialog", accept: true, tabId }), "handleDialog");
    const answer = expectOk(
      await run({
        method: "evaluate",
        expression: "document.getElementById('answer').textContent",
        tabId,
      }),
      "evaluate answer",
    );
    assert.equal(answer.value, "yes");
    log("dialog", answer.value);

    // 6. AX 状态读取（AX Fast Path）：与内置侧同一 executor 接缝/同一核心的结果一致。
    expectOk(await run({ method: "navigate", url: `${origin}/ax`, tabId }), "navigate ax page");
    const axFirst = expectOk(await run({ method: "ax", action: "state", tabId }), "ax first");
    const axState = axFirst.ax;
    assert(axState, "ax result must contain ax state");
    assert.equal(axState.title, "AX Smoke");
    assert.equal(axState.loading, false);
    assert.match(axState.url, /\/ax$/u);
    assert(axState.nodeIds.length > 0, "ax state must expose node ids");
    assert.match(axState.text, /AX Name/u);
    assert.match(axState.text, /AX Submit/u);
    assert.match(axState.text, /Shadow Action/u);
    assert.match(axState.text, /Same Frame Button/u);
    // 跨源 OOPIF 子 frame 不在主会话 Page.getFrameTree 中（扩展侧还丢弃子会话事件）：
    // 状态必须如实标注盲区；未来浏览器直接返回子 frame 时则要求内容出现，绝不静默省略。
    if (!axState.text.includes("Cross Frame Button")) {
      assert.match(axState.text, /child frame\(s\) not observed/u);
      // 弹窗盲区必须如实标注：跨站 OOPIF 子 frame 的弹窗/事件不可见，不伪造确定性。
      assert.match(axState.text, /content, dialogs and child-session events are invisible/u);
    }
    assert.match(axState.text, /"AX Password" = "\[redacted\]"/u);
    assert.doesNotMatch(axState.text, /Fake hidden success/u);
    assert.doesNotMatch(axState.text, /hunter2/u);
    assert.doesNotMatch(axState.text, /AX Hidden File/u);
    assert.equal(axState.dialog, null);
    const firstLines = axNodeLines(axState.text);
    assert(firstLines.length > 0, "ax text must contain node lines");
    assert(
      firstLines.every((line) => line.endsWith(" *")),
      "first ax call must mark every node as new",
    );
    // 第二次读取同一页面：未变化节点不带新增标记，节点标识稳定。
    const axSecond = expectOk(await run({ method: "ax", action: "state", tabId }), "ax second");
    assert(axSecond.ax, "second ax result must contain ax state");
    assert.deepEqual(axSecond.ax.nodeIds, axState.nodeIds);
    assert.equal(
      normalizeAxText(axSecond.ax.text),
      normalizeAxText(axState.text),
      "second ax call must render the same nodes",
    );
    assert(
      axNodeLines(axSecond.ax.text).every((line) => !line.endsWith(" *")),
      "second ax call must not mark unchanged nodes",
    );
    // 与内置侧一致：用真实 Playwright CDP 会话走同一个 executeBrowserCommandOnView("ax")。
    const comparePage = await context.newPage();
    await comparePage.goto(`${origin}/ax`);
    await comparePage.waitForLoadState("load");
    const compareSession = await comparePage.context().newCDPSession(comparePage);
    const compareView = createCdpControlledView(compareSession);
    const direct = await executeBrowserCommandOnView(compareView, {
      method: "ax",
      action: "state",
    });
    assert.equal(direct.ok, true, `direct ax failed: ${JSON.stringify(direct.error)}`);
    assert(direct.ax, "direct ax must contain ax state");
    assert.equal(
      normalizeAxText(direct.ax.text),
      normalizeAxText(axState.text),
      "extension ax state must match built-in CDP path",
    );
    assert.deepEqual(direct.ax.nodeIds.length, axState.nodeIds.length);
    const directSecond = await executeBrowserCommandOnView(
      compareView,
      { method: "ax", action: "state" },
      { ax: { previousNodeIds: direct.ax.nodeIds, dialog: null } },
    );
    assert.equal(
      directSecond.ok,
      true,
      `direct ax second failed: ${JSON.stringify(directSecond.error)}`,
    );
    assert(directSecond.ax, "direct ax second must contain ax state");
    assert(
      axNodeLines(directSecond.ax.text).every((line) => !line.endsWith(" *")),
      "built-in path must honor previousNodeIds from tab owner",
    );
    // backend 已知的弹窗由 tab 所有者经同一 opts.ax 注入（IAB/扩展共用该 handler）。
    const injectedDialog = { type: "confirm" as const, message: "Injected Dialog" };
    const directWithDialog = await executeBrowserCommandOnView(
      compareView,
      { method: "ax", action: "state" },
      { ax: { previousNodeIds: direct.ax.nodeIds, dialog: injectedDialog } },
    );
    assert.equal(
      directWithDialog.ok,
      true,
      `direct ax with dialog failed: ${JSON.stringify(directWithDialog.error)}`,
    );
    assert.deepEqual(directWithDialog.ax?.dialog, injectedDialog);
    assert.match(directWithDialog.ax?.text ?? "", /\[dialog confirm: "Injected Dialog"\]/u);

    // 6b. AX 动作（type/click + 事件驱动 settle + 状态回显 + 遮挡错误）经扩展链路成立。
    const axNameNode = axNodeId(axState.text, "textbox", "AX Name");
    const typedName = expectOk(
      await run({ method: "ax", action: "type", nodeId: axNameNode, text: "ZCode", tabId }),
      "ax type name",
    );
    assert(typedName.ax?.action, "ax type result must carry action outcome");
    assert.equal(typedName.ax.action.kind, "type");
    assert.equal(typedName.ax.action.settled, true);
    assert.equal(typedName.ax.action.navigated, false);
    assert.deepEqual(typedName.axAction, typedName.ax.action);
    assert.match(
      typedName.ax.text,
      /textbox "AX Name" = "ZCode"/u,
      "type must echo updated input value in the same result",
    );
    const axSubmitNode = axNodeId(typedName.ax.text, "button", "AX Submit");
    const clickedSubmit = expectOk(
      await run({ method: "ax", action: "click", nodeId: axSubmitNode, tabId }),
      "ax click submit",
    );
    assert(clickedSubmit.ax?.action, "ax click result must carry action outcome");
    assert.equal(clickedSubmit.ax.action.kind, "click");
    assert.equal(clickedSubmit.ax.action.settled, true);
    assert.match(
      clickedSubmit.ax.text,
      /Submitted ZCode/u,
      "click must echo the DOM mutation triggered by the handler",
    );
    assert(
      axNodeLines(clickedSubmit.ax.text).some((line) => line.endsWith(" *")),
      "state echo after click must mark newly appeared nodes",
    );
    // 回显的 nodeIds 写回 tab 所有者：紧随其后的 state 读取不再把同一批节点标记为新增。
    const afterActionState = expectOk(
      await run({ method: "ax", action: "state", tabId }),
      "ax state after action",
    );
    assert(afterActionState.ax, "state after action must contain ax state");
    assert(
      axNodeLines(afterActionState.ax.text).every((line) => !line.endsWith(" *")),
      "tab owner must adopt nodeIds from the action state echo",
    );
    // 遮挡：固定遮罩覆盖目标中心，返回精确遮挡元素 + 可操作指引，且不派发点击。
    expectOk(
      await run({
        method: "evaluate",
        expression: "document.getElementById('ax-overlay').style.display = 'block'",
        tabId,
      }),
      "show overlay",
    );
    const coveredNode = axNodeId(afterActionState.ax.text, "button", "Covered Target");
    const occluded = await run({ method: "ax", action: "click", nodeId: coveredNode, tabId });
    assert.equal(occluded.ok, false, "occluded click must fail");
    assert.equal(occluded.error?.code, "execution_error");
    assert.match(occluded.error?.message ?? "", /occluded/u);
    assert.match(occluded.error?.message ?? "", /ax-overlay/u);
    assert.match(occluded.error?.message ?? "", /AX Overlay/u);
    assert.match(occluded.error?.message ?? "", /Do not retry node/u);
    assert.match(occluded.error?.message ?? "", /re-read state/u);
    expectOk(
      await run({
        method: "evaluate",
        expression: "document.getElementById('ax-overlay').style.display = 'none'",
        tabId,
      }),
      "hide overlay",
    );
    // 与内置侧一致：同一个 executeBrowserCommandOnView("ax") 在真实 Playwright CDP 会话执行相同动作，
    // 归一化节点 id/新增标记后的状态文本一致。直连会话在第二个 window 里：CDP 键盘事件按窗口焦点路由
    // （见 browserCommandInput.dispatchKeyEvent 注释），因此这里先用 evaluate 预置 input 值，再对比
    // click/遮挡/状态回显；type 的按键路径由扩展链路（上方）与无头 E2E 覆盖。
    const prepareDirectPage = async (overlayVisible: boolean) => {
      await comparePage.evaluate((visible) => {
        (document.getElementById("ax-name") as HTMLInputElement).value = "ZCode";
        (document.getElementById("ax-overlay") as HTMLElement).style.display = visible
          ? "block"
          : "none";
      }, overlayVisible);
    };
    await prepareDirectPage(true);
    const directOccludedState = await executeBrowserCommandOnView(compareView, {
      method: "ax",
      action: "state",
    });
    assert.equal(directOccludedState.ok, true, JSON.stringify(directOccludedState.error));
    assert(directOccludedState.ax, "direct state before occluded click missing");
    const directOccluded = await executeBrowserCommandOnView(
      compareView,
      {
        method: "ax",
        action: "click",
        nodeId: axNodeId(directOccludedState.ax.text, "button", "Covered Target"),
      },
      { ax: { previousNodeIds: directOccludedState.ax.nodeIds, dialog: null } },
    );
    assert.equal(directOccluded.ok, false, "direct occluded click must fail");
    assert.equal(directOccluded.error?.code, "execution_error");
    assert.match(directOccluded.error?.message ?? "", /occluded by <div#ax-overlay>/u);
    assert.match(directOccluded.error?.message ?? "", /re-read state/u);
    await prepareDirectPage(false);
    const directStateBefore = await executeBrowserCommandOnView(compareView, {
      method: "ax",
      action: "state",
    });
    assert.equal(directStateBefore.ok, true, JSON.stringify(directStateBefore.error));
    assert(directStateBefore.ax, "direct state before action missing");
    const directClicked = await executeBrowserCommandOnView(
      compareView,
      {
        method: "ax",
        action: "click",
        nodeId: axNodeId(directStateBefore.ax.text, "button", "AX Submit"),
      },
      { ax: { previousNodeIds: directStateBefore.ax.nodeIds, dialog: null } },
    );
    assert.equal(directClicked.ok, true, JSON.stringify(directClicked.error));
    assert(directClicked.ax, "direct clicked echo missing");
    assert.equal(directClicked.ax.action?.kind, "click");
    assert.equal(directClicked.ax.action?.settled, true);
    assert.equal(
      normalizeAxText(directClicked.ax.text),
      normalizeAxText(clickedSubmit.ax.text),
      "extension ax action state echo must match built-in CDP path",
    );
    assert.match(directClicked.ax.text, /Submitted ZCode/u);
    await compareSession.detach().catch(() => undefined);
    await comparePage.close();

    // 6c. AX batch：单次调用多步 + 变化即安全中断（成功 / 步骤错误 / 新 tab / 导航）。
    const batchState = expectOk(await run({ method: "ax", action: "state", tabId }), "batch state");
    const batchName = axNodeId(batchState.ax?.text ?? "", "textbox", "AX Name");
    const batchSubmit = axNodeId(batchState.ax?.text ?? "", "button", "AX Submit");
    const batchRun = async (
      steps: Array<
        { kind: "click"; nodeId: number } | { kind: "type"; nodeId: number; text: string }
      >,
      label: string,
    ): Promise<BrowserCommandResult> => {
      const result = expectOk(await run({ method: "ax", action: "batch", tabId, steps }), label);
      assert(result.ax?.action, `${label} must carry action outcome`);
      return result;
    };
    const setAxOverlay = async (visible: boolean) =>
      expectOk(
        await run({
          method: "evaluate",
          expression: `document.getElementById('ax-overlay').style.display = '${visible ? "block" : "none"}'`,
          tabId,
        }),
        `${visible ? "show" : "hide"} overlay batch`,
      );
    const batchOk = await batchRun(
      [
        { kind: "type", nodeId: batchName, text: "Batch" },
        { kind: "click", nodeId: batchSubmit },
      ],
      "ax batch success",
    );
    const okAction = batchOk.ax?.action;
    assert(okAction && okAction.kind === "batch", "batch success action missing");
    assert.equal(okAction.completed, 2);
    assert.equal(okAction.aborted, false);
    assert.equal(okAction.abortReason, undefined);
    assert.deepEqual(batchOk.axAction, okAction);
    assert.match(batchOk.ax?.text ?? "", /Submitted Batch/u);
    // 步骤错误：遮挡目标作为第一步 → 中止并返回最新状态，后续 AX Submit 不执行。
    await setAxOverlay(true);
    const batchError = await batchRun(
      [
        { kind: "click", nodeId: axNodeId(batchOk.ax?.text ?? "", "button", "Covered Target") },
        { kind: "click", nodeId: batchSubmit },
      ],
      "ax batch step error",
    );
    const errorAction = batchError.ax?.action;
    assert(errorAction && errorAction.kind === "batch", "batch step error action missing");
    assert.equal(errorAction.abortReason, "step_error");
    assert.equal(errorAction.completed, 0);
    assert.equal(errorAction.error?.code, "execution_error");
    assert.match(errorAction.error?.message ?? "", /occluded by <div#ax-overlay>/u);
    assert.match(errorAction.error?.message ?? "", /re-read state/u);
    assert.match(batchError.ax?.text ?? "", /Submitted Batch/u, "aborted batch ran a later step");
    await setAxOverlay(false);
    // 新 tab：chrome.debugger 拒绝 Target.getTargets；扩展 tabs.list 探针检测新 tab → new_tab 中止并提示 newTab。
    const batchNewTab = await batchRun(
      [
        { kind: "click", nodeId: axNodeId(batchError.ax?.text ?? "", "button", "AX Popup") },
        { kind: "click", nodeId: batchSubmit },
      ],
      "ax batch new tab",
    );
    const newTabAction = batchNewTab.ax?.action;
    assert(newTabAction && newTabAction.kind === "batch", "batch new tab action missing");
    assert.equal(newTabAction.abortReason, "new_tab");
    assert.equal(newTabAction.completed, 1);
    assert.match(newTabAction.newTab?.url ?? "", /\/second\?popup=1$/u);
    assert.equal(newTabAction.newTab?.title, "Second");
    assert.match(batchNewTab.ax?.text ?? "", /Submitted Batch/u, "new-tab abort ran a later step");
    // 导航：点击 AX Next 跳转 /second → navigated 中止并回显新页面；随后回到 /ax 继续后续步骤。
    const batchNavState = expectOk(
      await run({ method: "ax", action: "state", tabId }),
      "batch nav",
    );
    assert(batchNavState.ax, "batch nav state missing");
    const batchNavigated = await batchRun(
      [
        { kind: "click", nodeId: axNodeId(batchNavState.ax.text, "button", "AX Next") },
        { kind: "click", nodeId: batchSubmit },
      ],
      "ax batch navigation",
    );
    const navAction = batchNavigated.ax?.action;
    assert(navAction && navAction.kind === "batch", "batch navigation action missing");
    assert.equal(navAction.abortReason, "navigated");
    assert.equal(navAction.navigated, true);
    assert.match(batchNavigated.ax?.url ?? "", /\/second$/u);
    expectOk(await run({ method: "navigate", url: `${origin}/ax`, tabId }), "navigate back to ax");
    // 6d. AX 弹窗安全中止（Ticket 07）：单步 click 触发 confirm 立即中止并返回部分状态，绝不自动处理；
    // 弹窗保持打开期间 ax state 不阻塞；显式 handleDialog(false) 后脚本继续走 false 分支且状态恢复完整。
    const dialogBefore = expectOk(
      await run({ method: "ax", action: "state", tabId }),
      "dialog state before",
    );
    const dialogButton = axNodeId(dialogBefore.ax?.text ?? "", "button", "AX Dialog");
    const dialogStartedAt = Date.now();
    const dialogAbort = expectOk(
      await withTimeout(
        run({ method: "ax", action: "click", nodeId: dialogButton, tabId }),
        10_000,
        "ax dialog abort",
      ),
      "ax dialog abort",
    );
    const dialogElapsedMs = Date.now() - dialogStartedAt;
    const dialogAction = dialogAbort.ax?.action;
    assert(dialogAction && dialogAction.kind === "click", "dialog abort action missing");
    assert.equal(dialogAction.aborted, true);
    assert.equal(dialogAction.abortReason, "dialog");
    assert.deepEqual(dialogAction.dialog, { type: "confirm", message: "AX Confirm?" });
    assert.deepEqual(dialogAbort.ax?.dialog, { type: "confirm", message: "AX Confirm?" });
    assert.deepEqual(dialogAbort.ax?.nodeIds, []);
    assert.equal(dialogAbort.ax?.text.split("\n")[3], '[dialog confirm: "AX Confirm?"]');
    assert.match(
      dialogAbort.ax?.text ?? "",
      /AX state is unavailable while a JavaScript dialog is open/u,
    );
    assert(dialogElapsedMs < 5_000, `dialog abort took ${dialogElapsedMs}ms`);
    assert.deepEqual(dialogAbort.axAction, dialogAction);
    const pendingDialog = expectOk(
      await run({ method: "getDialog", tabId }),
      "getDialog after abort",
    );
    assert.deepEqual(pendingDialog.dialog, { type: "confirm", message: "AX Confirm?" });
    const stateWhileDialog = expectOk(
      await withTimeout(
        run({ method: "ax", action: "state", tabId }),
        10_000,
        "ax state while dialog",
      ),
      "ax state while dialog",
    );
    assert.deepEqual(stateWhileDialog.ax?.dialog, { type: "confirm", message: "AX Confirm?" });
    assert.deepEqual(stateWhileDialog.ax?.nodeIds, []);
    assert.equal(stateWhileDialog.ax?.text.split("\n")[3], '[dialog confirm: "AX Confirm?"]');
    assert.match(
      stateWhileDialog.ax?.text ?? "",
      /AX state is unavailable while a JavaScript dialog is open/u,
    );
    expectOk(await run({ method: "handleDialog", accept: false, tabId }), "handleDialog dismiss");
    const afterDialog = expectOk(
      await withTimeout(
        run({ method: "ax", action: "state", tabId }),
        10_000,
        "ax state after dialog",
      ),
      "ax state after dialog",
    );
    assert.equal(afterDialog.ax?.dialog, null);
    assert.match(afterDialog.ax?.text ?? "", /Dialog dismissed/u);
    assert((afterDialog.ax?.nodeIds.length ?? 0) > 0, "state after dialog must expose nodes");
    log("ax dialog abort", { dialogElapsedMs });
    log("ax state", {
      nodes: axState.nodeIds.length,
      omitted: axState.omitted,
      unverified: axState.unverified,
      hasBlindSpotNote: axState.text.includes("child frame(s) not observed"),
    });

    // 7. 回合结束解除调试；下一条命令自动重新 attach，ax 仍可读取状态。
    expectOk(await run({ method: "turnEnded", turnId: "turn-1" }), "turnEnded");
    const axAfterTurn = expectOk(
      await run({ method: "ax", action: "state", tabId }, { turnId: "turn-2" }),
      "ax after turn",
    );
    assert.equal(axAfterTurn.ax?.title, "AX Smoke");
    assert.match(axAfterTurn.ax?.text ?? "", /AX Submit/u);
    const afterTurn = expectOk(
      await run({ method: "navigate", url: `${origin}/second`, tabId }, { turnId: "turn-2" }),
      "navigate after turn",
    );
    assert.equal(afterTurn.state?.title, "Second");
    const axSecondPage = expectOk(
      await run({ method: "ax", action: "state", tabId }, { turnId: "turn-2" }),
      "ax second page",
    );
    assert.equal(axSecondPage.ax?.title, "Second");
    assert.match(axSecondPage.ax?.text ?? "", /second page/u);
    const back = expectOk(await run({ method: "back", tabId }), "back");
    log("reattach + back", back.state);

    // 8. 用户自己的 tab：列出、认领、交还。
    const userPage = await context.newPage();
    await userPage.goto(`${origin}/second?user=1`);
    const userTabs = expectOk(await run({ method: "listUserTabs" }), "listUserTabs");
    const userTab = userTabs.userTabs?.find((tab) => tab.url?.includes("user=1"));
    assert(userTab, "user tab must be listed");
    assert(
      !userTabs.userTabs?.some((tab) => tab.id === tabId),
      "agent tab must not be listed as user tab",
    );
    const claimed = expectOk(await run({ method: "claimTab", tabId: userTab.id }), "claimTab");
    const claimedText = expectOk(
      await run({
        method: "evaluate",
        expression: "document.getElementById('second').textContent",
        tabId: claimed.tab?.tabId,
      }),
      "evaluate claimed",
    );
    assert.equal(claimedText.value, "second page");
    log("claimTab", claimed.tab);

    // 9. 断线重连：代次递增，旧代次被拒绝，会话 tab 归属保留。
    connections.findLast((connection) => connection.hello.instanceId === instanceId)?.close();
    await waitFor("descriptor removal", () => (ownDescriptor() ? undefined : true));
    const reconnected = await waitFor("reconnect", ownDescriptor);
    assert.equal(reconnected.generation, descriptor.generation + 1);
    const stale = await run({ method: "list" });
    assert.equal(stale.ok, false);
    assert.equal(stale.error?.code, "backend_unavailable");
    const relisted = expectOk(
      await run({ method: "list" }, { browserGeneration: reconnected.generation }),
      "list after reconnect",
    );
    assert.equal(relisted.tabs?.length, 2);
    ctx.browserGeneration = reconnected.generation;
    log("reconnect", {
      generation: reconnected.generation,
      tabs: relisted.tabs?.map((tab) => tab.tabId),
    });

    // 10. finalize 只标记状态（与内置浏览器同语义）；close 关闭 agent tab，认领的用户 tab 只交还不关闭。
    expectOk(
      await run({ method: "finalizeTabs", keep: [{ tabId, status: "deliverable" }] }),
      "finalizeTabs",
    );
    const finalized = expectOk(await run({ method: "list" }), "list after finalize");
    assert.equal(finalized.tabs?.find((tab) => tab.tabId === tabId)?.lifecycle, "deliverable");
    assert.equal(finalized.tabs?.length, 2, "finalize must not close tabs omitted from keep");
    const unknownKeep = await run({
      method: "finalizeTabs",
      keep: [{ tabId: "chrome-tab:999999999", status: "handoff" }],
    });
    assert.equal(unknownKeep.ok, false, "finalize must reject unknown tab ids");
    const pagesBefore = context.pages().length;
    expectOk(await run({ method: "close", tabId }), "close agent tab");
    await waitFor(
      "agent tab closed",
      () => (context?.pages().length === pagesBefore - 1 ? true : undefined),
      5_000,
    );
    expectOk(await run({ method: "close", tabId: claimed.tab?.tabId }), "release claimed tab");
    assert(!userPage.isClosed(), "claimed user tab must stay open");
    const finalList = expectOk(await run({ method: "list" }), "list after close");
    assert.equal(finalList.tabs?.length, 0);
    log("finalize + close");

    // 11. 跨端口段回退（spec §9）：原始端口段全部不可用时，新桥实例必须落到备用端口段，扩展仍能连上并执行命令。
    const occupiedPrimary = await occupyPrimaryPorts();
    const fallbackBackend = new ChromeExtensionBrowserBackend({
      logger: { info: (m) => log(m), warn: (m) => log(m), debug: () => undefined },
    });
    const fallbackBridge = new ChromeExtensionBridgeServer({
      appName: "ZCode Smoke Fallback",
      logger: { info: (m) => log(m), warn: (m) => log(m), debug: () => undefined },
      onConnection: (connection) => {
        fallbackBackend.attachConnection(connection);
      },
    });
    try {
      const fallbackPort = await fallbackBridge.start();
      assert(fallbackPort !== undefined, "fallback bridge must bind a port");
      assert(
        (CHROME_EXTENSION_BRIDGE_FALLBACK_PORTS as readonly number[]).includes(fallbackPort),
        `fallback bridge must bind a fallback port, got ${fallbackPort}`,
      );
      // 扩展对每个端口独立重连（退避上限约 15s），所以这里给足等待时间。
      const fallbackDescriptor = await waitFor(
        "fallback extension descriptor",
        () => fallbackBackend.descriptors().find((item) => item.id === ownBrowserId),
        60_000,
      );
      const fallbackList = expectOk(
        await fallbackBackend.execute(
          {
            ...ctx,
            browserGeneration: fallbackDescriptor.generation,
            requestId: "req-fallback-list",
          },
          { method: "list" },
        ),
        "fallback list",
      );
      assert.equal(fallbackList.tabs?.length, 0);
      log("cross-band fallback", { port: fallbackPort });
    } finally {
      fallbackBackend.close();
      await fallbackBridge.close();
      await Promise.all(
        occupiedPrimary.map(
          async (server) => await new Promise<void>((done) => server.close(() => done())),
        ),
      );
    }

    console.log(JSON.stringify({ ok: true, browser: reconnected.name }));
  } finally {
    await context?.close().catch(() => undefined);
    backend.close();
    await bridge.close();
    await new Promise<void>((done) => pageServer.close(() => done()));
    await new Promise<void>((done) => crossFrameServer.close(() => done()));
    await rm(userDataDir, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
