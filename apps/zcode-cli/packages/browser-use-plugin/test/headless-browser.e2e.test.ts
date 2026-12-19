import { accessSync, constants } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import { fileURLToPath } from "node:url";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import {
  createManagedCdpBrowserRuntime,
  resolveInstalledBrowserExecutable,
} from "@zcode/adapters/browser";
import {
  NODE_REPL_BROWSER_BROKER_SOCKET_ENV,
  NODE_REPL_BROWSER_BROKER_TOKEN_ENV,
} from "@zcode/shared";
import { chromium } from "playwright-core";
import { afterEach, expect, it } from "vitest";
import {
  createNodeReplBrowserBroker,
  type NodeReplBrowserBroker,
} from "../../bootstrap/src/app/node-repl-browser-broker.js";
import type { NodeReplMcpRuntime } from "@zcode/node-repl-host";

const required = process.env.ZCODE_HEADLESS_BROWSER_E2E_REQUIRED === "1";
const executablePath = discoverBrowserExecutable();
const realBrowserTest = executablePath || required ? it : it.skip;

const logger = {
  child: () => logger,
  debug: () => undefined,
  error: () => undefined,
  info: () => undefined,
  warn: () => undefined,
};

let browserRuntime: ReturnType<typeof createManagedCdpBrowserRuntime> | undefined;
let broker: NodeReplBrowserBroker | undefined;
let client: Client | undefined;
let mcpRuntime: NodeReplMcpRuntime | undefined;
let fixtureServer: Server | undefined;
const originalEnv = new Map<string, string | undefined>();

afterEach(async () => {
  await client?.close().catch(() => undefined);
  mcpRuntime?.dispose();
  await broker?.close();
  await browserRuntime?.close();
  if (fixtureServer) await new Promise<void>((resolve) => fixtureServer?.close(() => resolve()));
  for (const [key, value] of originalEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  originalEnv.clear();
  browserRuntime = undefined;
  broker = undefined;
  client = undefined;
  mcpRuntime = undefined;
  fixtureServer = undefined;
});

realBrowserTest(
  "drives real headless Chromium through MCP js, browser-client, broker, and BrowserControlPort",
  async () => {
    fixtureServer = createFixtureServer();
    const fixtureUrl = await listen(fixtureServer);
    const tools = await connectBrowserTools(createManagedCdpBrowserRuntime({ executablePath }));

    const bootstrap = await tools.callTool({
      name: "js",
      arguments: {
        code: [
          "if (globalThis.agent?.browsers == null) {",
          "  const { join } = await import('node:path');",
          "  const { pathToFileURL } = await import('node:url');",
          "  const root = process.env.ZCODE_PLUGIN_ROOT;",
          "  if (!root) throw new Error('missing browser plugin root');",
          "  const clientUrl = pathToFileURL(join(root, 'scripts', 'browser-client.mjs')).href;",
          "  const { setupBrowserRuntime } = await import(clientUrl);",
          "  await setupBrowserRuntime({ globals: globalThis });",
          "}",
          "globalThis.browser = await agent.browsers.get('cdp');",
          "await agent.browsers.list();",
        ].join("\n"),
      },
      _meta: requestMeta("bootstrap"),
    });
    expect(bootstrap.isError, textContent(bootstrap)).not.toBe(true);
    expect(textContent(bootstrap)).toContain('"type": "cdp"');

    const interaction = await tools.callTool({
      name: "js",
      arguments: {
        code: [
          "const { join } = await import('node:path');",
          "const { pathToFileURL } = await import('node:url');",
          "const root = process.env.ZCODE_PLUGIN_ROOT;",
          "if (!root) throw new Error('missing browser plugin root');",
          "const clientUrl = pathToFileURL(join(root, 'scripts', 'browser-client.mjs')).href;",
          "const { setupBrowserRuntime } = await import(clientUrl);",
          "await setupBrowserRuntime({ globals: globalThis });",
          "const browser = await agent.browsers.get('cdp');",
          "globalThis.tab = await browser.tabs.new();",
          `await tab.goto(${JSON.stringify(fixtureUrl)});`,
          "await tab.setViewportSize({ width: 375, height: 667 });",
          "const before = await tab.playwright.domSnapshot();",
          "const nameInput = tab.playwright.getByLabel('Name');",
          "await nameInput.fill('ZCode');",
          "await tab.playwright.getByRole('button', { name: 'Submit' }).click();",
          "({",
          "  beforeHasForm: before.includes('Name') && before.includes('Submit'),",
          "  inputValue: await nameInput.getAttribute('value'),",
          "  status: await tab.playwright.getByRole('status').innerText(),",
          "  viewport: tab.viewportSize(),",
          "  actualViewport: await tab.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight })),",
          "  screenshotBytes: (await tab.screenshot()).length,",
          "  tabs: await browser.tabs.list(),",
          "});",
        ].join("\n"),
      },
      _meta: requestMeta("interaction"),
    });
    const output = textContent(interaction);
    expect(interaction.isError).not.toBe(true);
    expect(output).toContain('"beforeHasForm": true');
    expect(output).toContain('"inputValue": "ZCode"');
    expect(output).toContain('"status": "Submitted ZCode"');
    expect(output).toMatch(/"viewport":\s*\{\s*"width": 375,\s*"height": 667/u);
    expect(output).toMatch(/"actualViewport":\s*\{\s*"width": 375,\s*"height": 667/u);
    expect(output).toMatch(/"tabs":\s*\[[\s\S]*"viewport":\s*\{\s*"width": 375,\s*"height": 667/u);
    expect(output).toMatch(/"screenshotBytes": [1-9][0-9]*/u);
    expect(output).toContain(fixtureUrl);
  },
  30_000,
);

realBrowserTest(
  "preloads agent.browsers for calls with a browser broker without a bootstrap snippet",
  async () => {
    fixtureServer = createFixtureServer();
    const fixtureUrl = await listen(fixtureServer);
    const tools = await connectBrowserTools(createManagedCdpBrowserRuntime({ executablePath }));

    const result = await tools.callTool({
      name: "js",
      arguments: {
        code: [
          "const browser = await agent.browsers.get('cdp');",
          "const tab = await browser.tabs.new();",
          `await tab.goto(${JSON.stringify(fixtureUrl)});`,
          "({",
          "  types: (await agent.browsers.list()).map((info) => info.type),",
          "  hasDocumentation: typeof agent.documentation?.get,",
          "});",
        ].join("\n"),
      },
      _meta: requestMeta("preload"),
    });

    const output = textContent(result);
    expect(result.isError, output).not.toBe(true);
    expect(output).toContain('"types": [');
    expect(output).toContain('"cdp"');
    expect(output).toContain('"hasDocumentation": "function"');
    expect(result._meta?.["zcode/nodeReplBrowserPreload"]).toMatchObject({
      status: "ready",
      applications: 1,
    });
  },
  30_000,
);

realBrowserTest(
  "injects storage state through MCP js and the managed CDP backend",
  async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "zcode-browser-state-e2e-"));
    try {
      fixtureServer = createServer((_request, response) => {
        response.setHeader("content-type", "text/html; charset=utf-8");
        response.end("<!doctype html><html><body>state fixture</body></html>");
      });
      const fixtureUrl = await listen(fixtureServer);
      const storageStatePath = join(stateDirectory, "state.json");
      await writeFile(
        storageStatePath,
        JSON.stringify({
          cookies: [
            {
              name: "sid",
              value: "e2e-cookie",
              domain: "127.0.0.1",
              path: "/",
              expires: -1,
              httpOnly: false,
              secure: false,
              sameSite: "Lax",
            },
          ],
          origins: [
            {
              origin: new URL(fixtureUrl).origin,
              localStorage: [{ name: "token", value: "e2e-token" }],
            },
          ],
        }),
      );
      const tools = await connectBrowserTools(
        createManagedCdpBrowserRuntime({ executablePath, storageStatePath }),
      );

      const result = await tools.callTool({
        name: "js",
        arguments: {
          code: [
            ...browserRuntimeSetupLines(),
            "const browser = await agent.browsers.get('cdp');",
            "const tab = await browser.tabs.new();",
            `await tab.goto(${JSON.stringify(fixtureUrl)});`,
            "await tab.evaluate(() => ({ cookie: document.cookie, token: localStorage.getItem('token') }));",
          ].join("\n"),
        },
        _meta: requestMeta("state"),
      });

      const output = textContent(result);
      expect(result.isError, output).not.toBe(true);
      expect(output).toContain("sid=e2e-cookie");
      expect(output).toContain('"token": "e2e-token"');
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  },
  30_000,
);

realBrowserTest(
  "drives AX click/type actions with settle, occlusion detection, and state echo through MCP js",
  async () => {
    const AX_ACTIONS_HTML = `<!doctype html><html><head><title>AX Actions Fixture</title>
      <style>
        html, body { margin: 0; font-family: sans-serif; }
        body { min-height: 3000px; }
        #footer { position: fixed; left: 0; right: 0; bottom: 0; height: 90px; background: #ddd; z-index: 5; }
        #cookie-wall { position: fixed; inset: 0; z-index: 40; background: rgba(255,255,255,.85); display: none; }
      </style></head><body>
      <h1>AX Actions Fixture</h1>
      <label>Name <input id="name" aria-label="Name" /></label>
      <ul id="suggestions" role="listbox" aria-label="Name suggestions" style="display:none">
        <li id="suggestion-1" role="option" tabindex="-1">ZCode</li>
      </ul>
      <label>Secret <input id="secret" type="password" aria-label="Secret" /></label>
      <label>Color <select id="color" aria-label="Color">
        <option value="r">Red</option><option value="g">Green</option><option value="b">Blue</option>
      </select></label>
      <label>Birthday <input id="birthday" type="date" aria-label="Birthday" /></label>
      <button id="go" type="button" onclick="location.href='/next'">Go Next</button>
      <button id="submit" type="button" onclick="document.getElementById('status').textContent = 'Submitted ' + document.getElementById('name').value">Submit</button>
      <button id="load" type="button" onclick="fetch('/slow').then((r) => r.text()).then((t) => { document.getElementById('status').textContent = t; })">Load Status</button>
      <p id="status" role="status">Waiting</p>
      <button id="covered" type="button" onclick="window.__covered = (window.__covered || 0) + 1">Covered Action</button>
      <button id="low" type="button" style="position:absolute;top:1800px;left:30px;width:160px;height:40px" onclick="window.__low = (window.__low || 0) + 1">Low Action</button>
      <div id="cookie-wall" role="dialog" aria-label="Cookie consent">Accept cookies</div>
      <div id="footer">footer</div>
      <script>
        window.__keys = [];
        window.__drift = false;
        const nameInput = document.getElementById('name');
        nameInput.addEventListener('input', () => {
          document.getElementById('suggestions').style.display = 'block';
          if (!window.__drift) {
            window.__drift = true;
            document.getElementById('suggestion-1').focus();
          }
        });
        nameInput.addEventListener('keydown', (event) => window.__keys.push('down:' + event.key));
        nameInput.addEventListener('keyup', (event) => window.__keys.push('up:' + event.key));
      </script>
    </body></html>`;
    fixtureServer = createServer((request, response) => {
      if (request.url === "/slow") {
        setTimeout(() => {
          response.setHeader("content-type", "text/plain; charset=utf-8");
          response.end("Loaded async");
        }, 150);
        return;
      }
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end(
        request.url === "/next"
          ? "<!doctype html><html><head><title>Next Page</title></head><body><h1>Next</h1></body></html>"
          : AX_ACTIONS_HTML,
      );
    });
    const fixtureUrl = await listen(fixtureServer);
    const tools = await connectBrowserTools(createManagedCdpBrowserRuntime({ executablePath }));

    const result = await tools.callTool({
      name: "js",
      arguments: {
        code: [
          ...browserRuntimeSetupLines(),
          "const browser = await agent.browsers.get('cdp');",
          "const tab = await browser.tabs.new();",
          `await tab.goto(${JSON.stringify(fixtureUrl)});`,
          "const find = (state, role, name) => {",
          "  const line = state.text.split('\\n').find((l) => l.startsWith('[') && l.includes(' ' + role + ' ') && l.includes('\"' + name + '\"'));",
          "  if (!line) throw new Error('missing ' + role + ' ' + name);",
          "  return Number(/^\\[(\\d+)\\]/.exec(line)[1]);",
          "};",
          "const initial = await tab.ax.state();",
          // type：自动补全 + Combobox 焦点漂移（prefix 输入后焦点被移到 option，末字符走真实按键找回焦点）
          "const typed = await tab.ax.type(find(initial, 'textbox', 'Name'), 'ZCode');",
          "const afterType = {",
          "  action: typed.action,",
          "  value: await tab.evaluate(() => document.getElementById('name').value),",
          "  echoHasValue: typed.text.includes('textbox \"Name\" = \"ZCode\"'),",
          "  drift: await tab.evaluate(() => window.__drift),",
          "  keys: await tab.evaluate(() => window.__keys),",
          "};",
          // 密码：值不进入结果
          "const secret = await tab.ax.type(find(typed, 'textbox', 'Secret'), 'p4ssw0rd-secret');",
          "const password = {",
          "  value: await tab.evaluate(() => document.getElementById('secret').value),",
          "  leaked: JSON.stringify(secret).includes('p4ssw0rd-secret'),",
          "  redacted: secret.text.includes('[redacted]'),",
          "};",
          // 原生 select（按 label）
          "const selected = await tab.ax.type(find(secret, 'combobox', 'Color'), 'Green');",
          "const selectValue = await tab.evaluate(() => document.getElementById('color').value);",
          // 原生 date
          "const dated = await tab.ax.type(find(secret, 'Date', 'Birthday'), '2026-12-19');",
          "const dateValue = await tab.evaluate(() => document.getElementById('birthday').value);",
          "let badDate;",
          "try { await tab.ax.type(find(dated, 'Date', 'Birthday'), 'not-a-date'); }",
          "catch (error) { badDate = { code: error.code, message: error.message }; }",
          // click + 状态回显（DOM 变更）
          "const clicked = await tab.ax.click(find(dated, 'button', 'Submit'));",
          "const restated = await tab.ax.state();",
          "const click = {",
          "  action: clicked.action,",
          "  statusInEcho: clicked.text.includes('Submitted ZCode'),",
          "  newMarksInEcho: clicked.text.split('\\n').filter((l) => l.startsWith('[') && l.endsWith(' *')).length,",
          "  newMarksAfterEcho: restated.text.split('\\n').filter((l) => l.startsWith('[') && l.endsWith(' *')).length,",
          "};",
          // settle：等待在途 fetch 完成后再回显状态
          "const loaded = await tab.ax.click(find(clicked, 'button', 'Load Status'));",
          "const asyncSettle = { action: loaded.action, statusInEcho: loaded.text.includes('Loaded async') };",
          // 遮挡：固定遮罩覆盖目标，精确报出遮挡元素与指引，且不派发点击
          "await tab.evaluate(() => { document.getElementById('cookie-wall').style.display = 'block'; });",
          "let occluded;",
          "try { await tab.ax.click(find(loaded, 'button', 'Covered Action')); }",
          "catch (error) { occluded = { code: error.code, message: error.message }; }",
          "const coveredCount = await tab.evaluate(() => window.__covered || 0);",
          "await tab.evaluate(() => { document.getElementById('cookie-wall').style.display = 'none'; });",
          // 固定底栏：先滚到最小可见位会被 footer 挡住，居中重滚后点击成功
          "const beforeLow = await tab.ax.state();",
          "const low = await tab.ax.click(find(beforeLow, 'button', 'Low Action'));",
          "const lowCount = await tab.evaluate(() => window.__low || 0);",
          // 失效节点：ref_not_found + 不要重试同一节点 / 重新取状态
          "let stale;",
          "try { await tab.ax.click(999999); }",
          "catch (error) { stale = { code: error.code, message: error.message }; }",
          // 导航动作：settle 识别跨文档导航并回显新页面
          "const beforeNav = await tab.ax.state();",
          "const navigated = await tab.ax.click(find(beforeNav, 'button', 'Go Next'));",
          "({",
          "  afterType, password, selectValue,",
          "  dateValue, badDate, click, asyncSettle, occluded, coveredCount,",
          "  lowAction: low.action, lowCount, stale,",
          "  navAction: navigated.action, navUrl: navigated.url, navTitle: navigated.title,",
          "  navEchoHasNext: navigated.text.includes('Next'),",
          "});",
        ].join("\n"),
      },
      _meta: requestMeta("ax-actions"),
    });

    const output = textContent(result);
    expect(result.isError, output).not.toBe(true);
    const jsonStart = output.indexOf("{");
    const jsonEnd = output.lastIndexOf("}");
    expect(jsonStart, output).toBeGreaterThanOrEqual(0);
    const parsed = JSON.parse(output.slice(jsonStart, jsonEnd + 1)) as {
      afterType: {
        action: { kind: string; settled: boolean; navigated: boolean };
        value: string;
        echoHasValue: boolean;
        drift: boolean;
        keys: string[];
      };
      password: { value: string; leaked: boolean; redacted: boolean };
      selectValue: string;
      dateValue: string;
      badDate: { code: string; message: string };
      click: {
        action: { kind: string; settled: boolean; navigated: boolean };
        statusInEcho: boolean;
        newMarksInEcho: number;
        newMarksAfterEcho: number;
      };
      asyncSettle: { action: { settled: boolean; elapsedMs: number }; statusInEcho: boolean };
      occluded: { code: string; message: string };
      coveredCount: number;
      lowAction: { kind: string; settled: boolean };
      lowCount: number;
      stale: { code: string; message: string };
      navAction: { kind: string; navigated: boolean; settled: boolean };
      navUrl: string;
      navTitle: string;
      navEchoHasNext: boolean;
    };
    expect(result.isError, output).not.toBe(true);
    expect(parsed.afterType.action).toMatchObject({
      kind: "type",
      settled: true,
      navigated: false,
    });
    expect(parsed.afterType.value).toBe("ZCode");
    expect(parsed.afterType.echoHasValue).toBe(true);
    expect(parsed.afterType.drift).toBe(true);
    expect(parsed.afterType.keys).toContain("down:e");
    expect(parsed.afterType.keys).toContain("up:e");
    expect(parsed.password).toEqual({ value: "p4ssw0rd-secret", leaked: false, redacted: true });
    expect(parsed.selectValue).toBe("g");
    expect(parsed.dateValue).toBe("2026-12-19");
    expect(parsed.badDate.code).toBe("execution_error");
    expect(parsed.badDate.message).toMatch(/YYYY-MM-DD/u);
    expect(parsed.badDate.message).toMatch(/re-read state/u);
    expect(parsed.click.action).toMatchObject({ kind: "click", settled: true, navigated: false });
    expect(parsed.click.statusInEcho).toBe(true);
    expect(parsed.click.newMarksInEcho).toBeGreaterThan(0);
    expect(parsed.click.newMarksAfterEcho).toBe(0);
    expect(parsed.asyncSettle.action.settled).toBe(true);
    expect(parsed.asyncSettle.statusInEcho).toBe(true);
    expect(parsed.occluded.code).toBe("execution_error");
    expect(parsed.occluded.message).toMatch(/occluded by <div#cookie-wall>/u);
    expect(parsed.occluded.message).toMatch(/Cookie consent/u);
    expect(parsed.occluded.message).toMatch(/Do not retry node/u);
    expect(parsed.occluded.message).toMatch(/re-read state with tab\.ax\.state\(\)/u);
    expect(parsed.coveredCount).toBe(0);
    expect(parsed.lowAction).toMatchObject({ kind: "click", settled: true });
    expect(parsed.lowCount).toBe(1);
    expect(parsed.stale.code).toBe("ref_not_found");
    expect(parsed.stale.message).toMatch(/Do not retry the same node id/u);
    expect(parsed.stale.message).toMatch(/re-read state/u);
    expect(parsed.navAction).toMatchObject({ kind: "click", navigated: true, settled: true });
    expect(parsed.navUrl).toMatch(/\/next$/u);
    expect(parsed.navTitle).toBe("Next Page");
    expect(parsed.navEchoHasNext).toBe(true);
  },
  45_000,
);

realBrowserTest(
  "reads AX Fast Path state through MCP js, browser-client, broker, and BrowserControlPort",
  async () => {
    fixtureServer = createServer((_request, response) => {
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end(`<!doctype html><html><head><title>AX Fixture</title></head><body>
        <label>Name <input aria-label="Name" value="ZCode" /></label>
        <input type="password" aria-label="Secret" value="hunter2" />
        <input type="file" aria-label="HiddenUpload" style="display:none" />
        <button type="button">Submit</button>
        <p style="opacity:0">FAKE SUCCESS hidden by opacity</p>
      </body></html>`);
    });
    const fixtureUrl = await listen(fixtureServer);
    const tools = await connectBrowserTools(createManagedCdpBrowserRuntime({ executablePath }));

    const result = await tools.callTool({
      name: "js",
      arguments: {
        code: [
          ...browserRuntimeSetupLines(),
          "const browser = await agent.browsers.get('cdp');",
          "const tab = await browser.tabs.new();",
          `await tab.goto(${JSON.stringify(fixtureUrl)});`,
          "const first = await tab.ax.state();",
          "const second = await tab.ax.state();",
          "({",
          "  firstText: first.text,",
          "  firstNodeCount: first.nodeIds.length,",
          "  firstMarkedNew: first.text.split('\\n').filter((line) => /^\\[\\d+\\]/.test(line)).every((line) => line.endsWith(' *')),",
          "  secondMarkedNew: second.text.split('\\n').filter((line) => /^\\[\\d+\\]/.test(line)).some((line) => line.endsWith(' *')),",
          "  omitted: first.omitted,",
          "  unverified: first.unverified,",
          "  loading: first.loading,",
          "});",
        ].join("\n"),
      },
      _meta: requestMeta("ax-state"),
    });

    const output = textContent(result);
    expect(result.isError, output).not.toBe(true);
    // 节点标识与角色进入状态；标题/URL/加载态在头部。
    expect(output).toContain("AX Fixture");
    expect(output).toContain("textbox");
    expect(output).toContain("button");
    expect(output).toContain('"firstNodeCount": ');
    expect(output).toMatch(/"firstNodeCount": [1-9][0-9]*/u);
    expect(output).toContain('"loading": false');
    expect(output).toContain('"omitted": 0');
    expect(output).toContain('"unverified": 0');
    // 首次读取全部是新增；同一页面第二次读取没有新增标记（tab 所有者记住了上次输出）。
    expect(output).toContain('"firstMarkedNew": true');
    expect(output).toContain('"secondMarkedNew": false');
    // 过滤与脱敏：opacity:0 的假成功文本、隐藏文件输入框、密码值都不得出现。
    expect(output).not.toContain("FAKE SUCCESS");
    expect(output).not.toContain("HiddenUpload");
    expect(output).not.toContain("hunter2");
    expect(output).toContain("[redacted]");
  },
  30_000,
);

async function connectBrowserTools(
  runtime: ReturnType<typeof createManagedCdpBrowserRuntime>,
): Promise<Client> {
  browserRuntime = runtime;
  broker = createNodeReplBrowserBroker({
    browserControlPort: runtime.browserControlPort,
    logger,
  });
  await broker.ready;

  setEnv("ZCODE_PLUGIN_ROOT", fileURLToPath(new URL("..", import.meta.url)));
  setEnv(NODE_REPL_BROWSER_BROKER_SOCKET_ENV, broker.socketPath);
  setEnv(NODE_REPL_BROWSER_BROKER_TOKEN_ENV, broker.token);
  setEnv("DISPLAY", undefined);

  const mcpModule = await import("@zcode/node-repl-host");
  mcpRuntime = mcpModule.createNodeReplMcpRuntime({
    executeJs: mcpModule.createInProcessNodeReplExecutor(),
  });
  client = new Client({ name: "headless-browser-e2e", version: "0.1.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcpRuntime.server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

function browserRuntimeSetupLines(): string[] {
  return [
    "const { join } = await import('node:path');",
    "const { pathToFileURL } = await import('node:url');",
    "const root = process.env.ZCODE_PLUGIN_ROOT;",
    "if (!root) throw new Error('missing browser plugin root');",
    "const clientUrl = pathToFileURL(join(root, 'scripts', 'browser-client.mjs')).href;",
    "const { setupBrowserRuntime } = await import(clientUrl);",
    "await setupBrowserRuntime({ globals: globalThis });",
  ];
}

function requestMeta(turnId: string) {
  return {
    "com.zcode/request-context": {
      runtime_scope: "main" as const,
      session_id: "headless-e2e-session",
      turn_id: turnId,
    },
  };
}

function discoverBrowserExecutable(): string | undefined {
  try {
    const resolved = resolveInstalledBrowserExecutable(
      { chromium },
      { executablePath: process.env.ZCODE_HEADLESS_BROWSER_E2E_EXECUTABLE },
    );
    if (process.platform !== "win32") accessSync(resolved, constants.X_OK);
    return resolved;
  } catch {
    return undefined;
  }
}

function createFixtureServer(): Server {
  return createServer((_request, response) => {
    response.setHeader("content-type", "text/html; charset=utf-8");
    response.end(`<!doctype html><html><body>
      <label>Name <input aria-label="Name" /></label>
      <button type="button">Submit</button>
      <p role="status">Waiting</p>
      <script>
        document.querySelector('input').addEventListener('input', (event) => {
          event.target.setAttribute('value', event.target.value);
        });
        document.querySelector('button').addEventListener('click', () => {
          document.querySelector('[role=status]').textContent =
            'Submitted ' + document.querySelector('input').value;
        });
      </script>
    </body></html>`);
  });
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("HTTP fixture did not bind TCP");
  return `http://127.0.0.1:${address.port}/`;
}

function textContent(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content
    .filter((item) => item.type === "text")
    .map((item) => item.text ?? "")
    .join("\n");
}

function setEnv(key: string, value: string | undefined): void {
  if (!originalEnv.has(key)) originalEnv.set(key, process.env[key]);
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}
