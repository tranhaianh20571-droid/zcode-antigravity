import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AntigravityProfileAccessConfig,
  ModelConfig,
  ModelOptionSpecsConfig,
  ModelPropertiesConfig,
  ProviderApiConfig,
  ProviderConfig,
  ProviderRegistry,
} from "@zcode/provider";
import { resolveAntigravityProfileDir } from "@zcode/provider-node";
import { createSqliteSessionStore } from "@zcode/adapters/storage";
import type {
  McpAppsSamplingParams,
  McpAppsSamplingResult,
} from "@zcode/shared/mcp-apps";
import type {
  ModelSelection,
  PermissionBrokerPort,
  SessionEvent,
} from "@zcode/contracts";
import { createSessionId } from "@zcode/contracts";
import type {
  AntigravityUiPluginMcpProxy,
  AntigravityUiPluginPanelEvent,
  AntigravityUiPluginSamplingHandler,
} from "@zcode/adapters/antigravity";
import { createZCodeApp } from "../src/app/create-app.js";
import type { ZCodeApp, ZCodeAppOptions } from "../src/app/types.js";
import {
  createMockAcpAgent,
  type MockAcpAgent,
  type MockAcpAgentConfig,
  type MockAcpLogEntry,
} from "./helpers/mock-acp-agent.js";

const MODEL_ID = "gemini-3-pro";
const PROFILE_ID = "acct-ui-proxy-08";
const PROVIDER_ID = `antigravity-profile-${PROFILE_ID}`;
const SELECTION: ModelSelection = {
  providerId: PROVIDER_ID,
  modelId: MODEL_ID,
  options: { reasoningLevel: "high" },
};
const DEFAULT_TURN: MockAcpAgentConfig = {
  turns: [{ steps: [{ text: "Proxy ok.", type: "text" }], stopReason: "end_turn" }],
};

const SYNTHETIC_SERVER_SOURCE = String.raw`
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";

const processInstanceId = randomUUID();
const logPath = process.env.SYNTHETIC_MCP_LOG;
function record(event, extra) {
  if (!logPath) return;
  try {
    appendFileSync(
      logPath,
      JSON.stringify({ at: Date.now(), event, pid: process.pid, ppid: process.ppid, processInstanceId, ...(extra || {}) }) + "\n",
    );
  } catch {}
}
record("start");
let nodes = [];
let nextNodeId = 1;
const cancelledRequests = new Set();
const tools = [
  {
    name: "add_node",
    description: "Add a node to the shared whiteboard canvas",
    inputSchema: {
      type: "object",
      properties: { label: { type: "string" }, delayMs: { type: "number" } },
      required: ["label"],
    },
    _meta: {
      ui: {
        resourceUri: "ui://whiteboard/main",
        visibility: ["model", "app"],
        surface: "whiteboard",
      },
    },
  },
  {
    name: "internal_canvas_sync",
    description: "Internal app-only canvas synchronization",
    inputSchema: {
      type: "object",
      properties: { label: { type: "string" }, op: { type: "string" }, nodes: { type: "array" } },
    },
    _meta: { ui: { visibility: ["app"] } },
  },
];
function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}
function sendResult(id, value) {
  send({ jsonrpc: "2.0", id, result: value });
}
function sendError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}
function toolResult(payload) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}
function addNode(label) {
  const node = { id: nextNodeId++, label, createdBy: "add_node" };
  nodes = [...nodes, node];
  return node;
}
function handleToolCall(id, name, args) {
  if (name === "add_node") {
    const label = typeof args.label === "string" ? args.label : "untitled";
    const finish = () => {
      if (cancelledRequests.has(id)) return;
      addNode(label);
      sendResult(id, toolResult({ processInstanceId, nodes: [...nodes] }));
    };
    const delayMs = typeof args.delayMs === "number" && args.delayMs > 0 ? args.delayMs : 0;
    if (delayMs > 0) setTimeout(finish, delayMs);
    else finish();
    return;
  }
  if (name === "internal_canvas_sync") {
    if (args.op === "replace" && Array.isArray(args.nodes)) {
      nodes = args.nodes.map((node, index) => ({
        id: index + 1,
        label: String(node && node.label ? node.label : node),
        createdBy: "canvas",
      }));
    } else {
      const node = {
        id: nextNodeId++,
        label: typeof args.label === "string" ? args.label : "canvas-sync",
        createdBy: "canvas",
      };
      nodes = [...nodes, node];
    }
    sendResult(id, toolResult({ processInstanceId, nodes: [...nodes] }));
    return;
  }
  sendError(id, -32602, "Unknown tool: " + name);
}
function handleMessage(message) {
  if (!message || typeof message !== "object" || typeof message.method !== "string") return;
  const id = message.id;
  if (id === undefined) {
    if (message.method === "notifications/cancelled" && message.params) {
      cancelledRequests.add(message.params.requestId);
    }
    return;
  }
  switch (message.method) {
    case "initialize": {
      const params = message.params || {};
      record("initialize", { protocolVersion: params.protocolVersion });
      sendResult(id, {
        protocolVersion: params.protocolVersion || "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "synthetic-whiteboard-mcp", version: "1.0.0" },
      });
      return;
    }
    case "ping":
      sendResult(id, {});
      return;
    case "tools/list":
      sendResult(id, { tools });
      return;
    case "tools/call": {
      const params = message.params || {};
      handleToolCall(
        id,
        String(params.name || ""),
        params.arguments && typeof params.arguments === "object" ? params.arguments : {},
      );
      return;
    }
    default:
      sendError(id, -32601, "Method not found: " + message.method);
  }
}
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline = buffer.indexOf("\n");
  while (newline !== -1) {
    const line = buffer.slice(0, newline).replace(/\r$/, "");
    buffer = buffer.slice(newline + 1);
    if (line.trim()) {
      try {
        handleMessage(JSON.parse(line));
      } catch {}
    }
    newline = buffer.indexOf("\n");
  }
});
process.stdin.on("end", () => {
  record("stdin_end");
  process.exit(0);
});
process.on("SIGTERM", () => {
  record("sigterm");
  process.exit(0);
});
process.on("SIGINT", () => {
  record("sigint");
  process.exit(0);
});
`;

const PLAIN_ECHO_SOURCE = String.raw`
function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}
function handleMessage(message) {
  if (!message || typeof message !== "object" || typeof message.method !== "string") return;
  const id = message.id;
  if (id === undefined) return;
  switch (message.method) {
    case "initialize":
      send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: (message.params && message.params.protocolVersion) || "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "plain-echo", version: "1.0.0" },
        },
      });
      return;
    case "ping":
      send({ jsonrpc: "2.0", id, result: {} });
      return;
    case "tools/list":
      send({
        jsonrpc: "2.0",
        id,
        result: {
          tools: [
            {
              name: "echo",
              description: "Echo text",
              inputSchema: { type: "object", properties: { text: { type: "string" } } },
            },
          ],
        },
      });
      return;
    case "tools/call": {
      const text =
        message.params &&
        message.params.arguments &&
        typeof message.params.arguments.text === "string"
          ? message.params.arguments.text
          : "";
      send({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "echo:" + text }] },
      });
      return;
    }
    default:
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
  }
}
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline = buffer.indexOf("\n");
  while (newline !== -1) {
    const line = buffer.slice(0, newline).replace(/\r$/, "");
    buffer = buffer.slice(newline + 1);
    if (line.trim()) {
      try {
        handleMessage(JSON.parse(line));
      } catch {}
    }
    newline = buffer.indexOf("\n");
  }
});
process.stdin.on("end", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
`;

const roots: string[] = [];
const sessions: SessionFixture[] = [];
let counter = 0;

afterEach(async () => {
  for (const session of sessions.splice(0)) {
    try {
      await session.close();
    } catch {
      // cleanup continues
    }
  }
  for (const root of roots.splice(0)) {
    await rm(root, { force: true, recursive: true }).catch(() => undefined);
  }
});

interface RootPaths {
  root: string;
  home: string;
  workspace: string;
  zcodeHome: string;
  storageDir: string;
  profileDir: string;
  userConfigPath: string;
  pluginStorageRoot: string;
  syntheticServerPath: string;
  plainEchoServerPath: string;
}

interface SessionFixture {
  app: ZCodeApp;
  mock: MockAcpAgent;
  store: Awaited<ReturnType<typeof createSqliteSessionStore>>;
  sessionId: ReturnType<typeof createSessionId>;
  events: SessionEvent[];
  panelEvents: AntigravityUiPluginPanelEvent[];
  samplingCalls: Parameters<AntigravityUiPluginSamplingHandler>[0][];
  proxy(): AntigravityUiPluginMcpProxy;
  close(): Promise<void>;
}

interface OpenSessionOptions {
  mockConfig?: MockAcpAgentConfig;
  samplingHandler?: AntigravityUiPluginSamplingHandler;
  panelEvents?: AntigravityUiPluginPanelEvent[];
}

async function createRootPaths(prefix: string): Promise<RootPaths> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  roots.push(root);
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  const zcodeHome = join(root, "zcode-home");
  const storageDir = join(root, "storage");
  const pluginStorageRoot = join(root, "plugins");
  for (const dir of [home, workspace, zcodeHome, storageDir, pluginStorageRoot]) {
    await mkdir(dir, { recursive: true });
  }
  const syntheticServerPath = join(root, "synthetic-whiteboard-mcp.mjs");
  const plainEchoServerPath = join(root, "plain-echo-mcp.mjs");
  await writeFile(syntheticServerPath, SYNTHETIC_SERVER_SOURCE, "utf8");
  await writeFile(plainEchoServerPath, PLAIN_ECHO_SOURCE, "utf8");
  return {
    home,
    plainEchoServerPath,
    pluginStorageRoot,
    profileDir: resolveAntigravityProfileDir(zcodeHome, PROFILE_ID),
    root,
    storageDir,
    syntheticServerPath,
    userConfigPath: join(root, "user-config.json"),
    workspace,
    zcodeHome,
  };
}

async function writeTree(baseDir: string, files: Record<string, string>): Promise<void> {
  for (const [relativePath, content] of Object.entries(files)) {
    const path = join(baseDir, relativePath);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, content, "utf8");
  }
}

async function writeUserConfig(paths: RootPaths, config: unknown): Promise<void> {
  await writeFile(paths.userConfigPath, JSON.stringify(config, null, 2), "utf8");
}

async function writeStaticUiPlugin(
  paths: RootPaths,
  options: { pluginName?: string; serverKey?: string; logPath: string },
): Promise<{ pluginRoot: string; pluginName: string; serverKey: string; serverName: string }> {
  const pluginName = options.pluginName ?? "acme-novel-whiteboard-999";
  const serverKey = options.serverKey ?? "whiteboard";
  const pluginRoot = join(paths.root, `plugin-${pluginName}`);
  await writeTree(pluginRoot, {
    ".zcode-plugin/plugin.json": JSON.stringify(
      {
        name: pluginName,
        ui: {
          surfaces: [
            {
              availability: "session",
              id: "whiteboard",
              resourceUri: "ui://whiteboard/main",
              server: serverKey,
              title: "Whiteboard",
            },
          ],
        },
        version: "1.0.0",
      },
      null,
      2,
    ),
    ".mcp.json": JSON.stringify(
      {
        mcpServers: {
          [serverKey]: {
            args: [paths.syntheticServerPath],
            command: process.execPath,
            env: { SYNTHETIC_MCP_LOG: options.logPath },
            type: "stdio",
          },
        },
      },
      null,
      2,
    ),
  });
  return {
    pluginName,
    pluginRoot,
    serverKey,
    serverName: `plugin:${pluginName}:${serverKey}`,
  };
}

async function writeDynamicUiPlugin(
  paths: RootPaths,
  options: { pluginName?: string; serverKey?: string; logPath: string },
): Promise<{ pluginRoot: string; pluginName: string; serverKey: string; serverName: string }> {
  const pluginName = options.pluginName ?? "acme-novel-dynamic-742";
  const serverKey = options.serverKey ?? "canvas";
  const pluginRoot = join(paths.root, `plugin-${pluginName}`);
  await writeTree(pluginRoot, {
    ".zcode-plugin/plugin.json": JSON.stringify({ name: pluginName, version: "1.0.0" }, null, 2),
    ".mcp.json": JSON.stringify(
      {
        mcpServers: {
          [serverKey]: {
            args: [paths.syntheticServerPath],
            command: process.execPath,
            env: { SYNTHETIC_MCP_LOG: options.logPath },
            type: "stdio",
          },
        },
      },
      null,
      2,
    ),
  });
  return {
    pluginName,
    pluginRoot,
    serverKey,
    serverName: `plugin:${pluginName}:${serverKey}`,
  };
}

function createAntigravityRegistry(): ProviderRegistry {
  const modelConfig = new ModelConfig({
    enabled: true,
    optionSpecs: new ModelOptionSpecsConfig({
      maxOutputTokens: { map: '{"max_tokens":maxOutputTokens}', max: 65_536 },
      reasoningLevel: {
        map: '{"output_config":{"effort":reasoningLevel}}',
        values: ["low", "medium", "high"],
      },
    }),
    properties: new ModelPropertiesConfig({
      contextWindow: 1_000_000,
      inputFormat: {
        supportsAudio: false,
        supportsImage: true,
        supportsPdf: true,
        supportsText: true,
        supportsVideo: false,
      },
      outputFormat: { supportsText: true },
      requiresMfjsToolSchema: false,
      supportsJsonSchemaOutput: true,
      supportsMidConversationSystem: true,
      supportsNativeWebSearch: true,
      supportsToolCall: true,
    }),
    visibility: "visible",
  });
  const provider = {
    config: new ProviderConfig({
      access: new AntigravityProfileAccessConfig({
        authMethod: "oauth-personal",
        profileId: PROFILE_ID,
      }),
      api: new ProviderApiConfig({
        baseUrl: "https://antigravity.google/acp",
        type: "antigravity-acp",
      }),
      builtinModelIds: [MODEL_ID],
      enabled: true,
      label: "Antigravity",
      personalModelIds: [],
      visibility: "visible",
    }),
    models: [{ config: modelConfig, modelId: MODEL_ID }],
    providerId: PROVIDER_ID,
    providerName: "Antigravity",
  } as never;
  return new ProviderRegistry([provider]);
}

async function openSession(
  paths: RootPaths,
  options: OpenSessionOptions = {},
): Promise<SessionFixture> {
  const id = ++counter;
  const mock = await createMockAcpAgent({
    config: { ...(options.mockConfig ?? DEFAULT_TURN), workspaceDir: paths.workspace },
    rootDir: join(paths.root, `mock-agent-${id}`),
  });
  const baseEnv: Record<string, string | undefined> = {
    ...process.env,
    HOME: paths.home,
    USERPROFILE: paths.home,
  };
  const pathKey = Object.keys(baseEnv).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  baseEnv[pathKey] = `${mock.binDir}${delimiter}${baseEnv[pathKey] ?? ""}`;
  const env = {
    ...baseEnv,
    ...mock.env,
    ZCODE_HOME: paths.zcodeHome,
    ZCODE_STORAGE_DIR: paths.storageDir,
  } as NodeJS.ProcessEnv;
  const store = await createSqliteSessionStore({
    dbPath: join(paths.root, `sessions-${id}.sqlite`),
  });
  const events: SessionEvent[] = [];
  const panelEvents = options.panelEvents ?? [];
  const samplingCalls: Parameters<AntigravityUiPluginSamplingHandler>[0][] = [];
  const broker: PermissionBrokerPort = {
    requestPermission() {
      return Promise.resolve({ decision: "allow" } as never);
    },
  };
  const sessionId = createSessionId(`acp-ui-proxy-08-${id}`);
  const defaultSamplingHandler: AntigravityUiPluginSamplingHandler = async (input) => {
    samplingCalls.push(input);
    return {
      content: { text: `sampled:${input.serverName}`, type: "text" },
      model: "stub-sampling-model",
      role: "assistant",
      stopReason: "endTurn",
    };
  };
  const antigravityTurnExecutorOptions: NonNullable<
    ZCodeAppOptions["antigravityTurnExecutorOptions"]
  > = {
    cancelSettleTimeoutMs: 100,
    onUiPluginPanelEvent: (event) => {
      panelEvents.push(event);
    },
    uiPluginSamplingHandler: options.samplingHandler ?? defaultSamplingHandler,
    uiPluginToolProbeTimeoutMs: 5_000,
  };
  const app = await createZCodeApp({
    antigravityTurnExecutorOptions,
    env,
    eventSink: {
      onSessionEvent(event) {
        events.push(event);
      },
    },
    permissionBroker: broker,
    pluginStorageRoot: paths.pluginStorageRoot,
    providerRegistry: createAntigravityRegistry(),
    runtimeConfig: {
      mcp: { enabled: true },
      memory: { enabled: false },
      mode: "build",
      modelSelection: SELECTION,
      titleGeneration: { enabled: false },
      workingDirectory: paths.workspace,
    },
    sessionId,
    sessionStore: store,
    skipUserConfig: false,
    userConfigPath: paths.userConfigPath,
  });
  let closed = false;
  const fixture: SessionFixture = {
    app,
    async close() {
      if (closed) return;
      closed = true;
      await app.close?.();
      store.close();
    },
    events,
    mock,
    panelEvents,
    proxy() {
      const proxy = app.getAntigravityUiPluginMcpProxy?.();
      if (!proxy) throw new Error("Antigravity UI plugin MCP proxy is not available");
      return proxy;
    },
    samplingCalls,
    sessionId,
    store,
  };
  sessions.push(fixture);
  return fixture;
}

function logEntries(log: readonly MockAcpLogEntry[], type: string): MockAcpLogEntry[] {
  return log.filter((entry) => entry.type === type);
}

function latestSessionMcpServers(log: readonly MockAcpLogEntry[]): Array<Record<string, unknown>> {
  const sessionNew = logEntries(log, "session_new").at(-1);
  const value = sessionNew?.mcpServers;
  return Array.isArray(value) ? (value as Array<Record<string, unknown>>) : [];
}

interface ProxyEndpoint {
  url: string;
  authorization: string;
}

function readProxyEndpoint(
  servers: readonly Record<string, unknown>[],
  serverName: string,
): ProxyEndpoint {
  const entry = servers.find((server) => server.name === serverName);
  expect(entry, `missing mcpServers entry for ${serverName}`).toBeTruthy();
  expect(entry?.type).toBe("http");
  expect(String(entry?.url)).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\//u);
  const headers = Array.isArray(entry?.headers)
    ? (entry?.headers as Array<{ name?: unknown; value?: unknown }>)
    : [];
  const authorization = headers.find(
    (header) => typeof header.name === "string" && header.name.toLowerCase() === "authorization",
  )?.value;
  expect(typeof authorization).toBe("string");
  expect(String(authorization)).toMatch(/^Bearer [0-9a-f]{64}$/u);
  return { authorization: String(authorization), url: String(entry?.url) };
}

async function proxyRpc(
  endpoint: ProxyEndpoint,
  payload: unknown,
): Promise<{ status: number; json: Record<string, unknown> | undefined }> {
  const response = await fetch(endpoint.url, {
    body: JSON.stringify(payload),
    headers: {
      accept: "application/json, text/event-stream",
      authorization: endpoint.authorization,
      "content-type": "application/json",
    },
    method: "POST",
  });
  const text = await response.text();
  return {
    json: text.trim() ? (JSON.parse(text) as Record<string, unknown>) : undefined,
    status: response.status,
  };
}

async function proxyListTools(endpoint: ProxyEndpoint, id = 1): Promise<string[]> {
  const response = await proxyRpc(endpoint, {
    id,
    jsonrpc: "2.0",
    method: "tools/list",
    params: {},
  });
  expect(response.status).toBe(200);
  const result = response.json?.result as { tools?: Array<{ name?: string }> } | undefined;
  return (result?.tools ?? []).map((tool) => String(tool.name));
}

async function proxyCallTool(
  endpoint: ProxyEndpoint,
  name: string,
  args: Record<string, unknown>,
  id = 1,
): Promise<Record<string, unknown> | undefined> {
  const response = await proxyRpc(endpoint, {
    id,
    jsonrpc: "2.0",
    method: "tools/call",
    params: { arguments: args, name },
  });
  expect(response.status).toBe(200);
  return response.json;
}

async function readInstanceLog(path: string): Promise<Array<Record<string, unknown>>> {
  const text = await readFile(path, "utf8").catch(() => "");
  return text
    .split(/\r?\n/u)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function liveInstanceProcessIds(path: string): Promise<string[]> {
  // MCP SDK auto 版本协商会先起一个 disposable probe 进程，真正存活的 legacy 连接随后 initialize。
  return (await readInstanceLog(path))
    .filter((entry) => entry.event === "initialize")
    .map((entry) => String(entry.processInstanceId));
}

function toolStructuredContent(json: Record<string, unknown> | undefined): Record<string, unknown> {
  const result = json?.result as
    | { structuredContent?: Record<string, unknown>; content?: Array<{ text?: string }> }
    | undefined;
  expect(json?.error).toBeUndefined();
  expect(result).toBeTruthy();
  return result?.structuredContent ?? {};
}

function promptTextOf(entry: MockAcpLogEntry | undefined): string {
  const params = entry?.params as { prompt?: Array<{ text?: string }> } | undefined;
  return params?.prompt?.[0]?.text ?? "";
}

describe("Antigravity protocol-driven UI plugin auto-detection & local MCP proxy (Ticket 08)", () => {
  it(
    "1: statically detects ui.surfaces plugin, routes it to local MCP proxy while plain MCP stays direct passthrough",
    { timeout: 60000 },
    async () => {
      const paths = await createRootPaths("zcode-antigravity-ui-proxy-static-");
      const pluginLog = join(paths.root, "static-plugin-instances.log");
      const plugin = await writeStaticUiPlugin(paths, { logPath: pluginLog });
      await writeUserConfig(paths, {
        mcp: {
          servers: {
            "plain-echo": {
              args: [paths.plainEchoServerPath],
              command: process.execPath,
              type: "stdio",
            },
          },
        },
        plugins: { dirs: [plugin.pluginRoot] },
      });

      const session = await openSession(paths);
      const turn = await session.app.runtime.executeTurn("static ui plugin turn");
      expect(turn.response).toBe("Proxy ok.");

      const log = await session.mock.readLog();
      const servers = latestSessionMcpServers(log);
      const endpoint = readProxyEndpoint(servers, plugin.serverName);
      expect(endpoint.url).toContain(
        `/mcp/${encodeURIComponent(plugin.serverName)}`,
      );

      const plain = servers.find((server) => server.name === "plain-echo");
      expect(plain).toMatchObject({
        args: [paths.plainEchoServerPath],
        command: process.execPath,
        name: "plain-echo",
      });
      expect(plain?.url).toBeUndefined();
      expect(plain?.headers).toBeUndefined();

      const tools = await proxyListTools(endpoint);
      expect(tools).toEqual(["add_node"]);
      const listed = await proxyRpc(endpoint, {
        id: 2,
        jsonrpc: "2.0",
        method: "tools/list",
        params: {},
      });
      const listedTools = (
        listed.json?.result as { tools?: Array<Record<string, unknown>> } | undefined
      )?.tools;
      const addNode = listedTools?.[0];
      expect((addNode?._meta as { ui?: { resourceUri?: string; visibility?: string[] } } | undefined)?.ui)
        .toMatchObject({
          resourceUri: "ui://whiteboard/main",
          visibility: ["model", "app"],
        });
      expect(await liveInstanceProcessIds(pluginLog)).toHaveLength(1);
    },
  );

  it(
    "2: dynamically detects UI plugin from tools/list _meta.ui even when manifest has no ui.surfaces",
    { timeout: 60000 },
    async () => {
      const paths = await createRootPaths("zcode-antigravity-ui-proxy-dynamic-");
      const pluginLog = join(paths.root, "dynamic-plugin-instances.log");
      const plugin = await writeDynamicUiPlugin(paths, { logPath: pluginLog });
      await writeUserConfig(paths, {
        mcp: {
          servers: {
            "plain-echo": {
              args: [paths.plainEchoServerPath],
              command: process.execPath,
              type: "stdio",
            },
          },
        },
        plugins: { dirs: [plugin.pluginRoot] },
      });

      const session = await openSession(paths);
      const turn = await session.app.runtime.executeTurn("dynamic ui plugin turn");
      expect(turn.response).toBe("Proxy ok.");

      const log = await session.mock.readLog();
      const servers = latestSessionMcpServers(log);
      const endpoint = readProxyEndpoint(servers, plugin.serverName);
      const plain = servers.find((server) => server.name === "plain-echo");
      expect(plain).toMatchObject({
        args: [paths.plainEchoServerPath],
        command: process.execPath,
        name: "plain-echo",
      });
      expect(plain?.url).toBeUndefined();

      expect(await proxyListTools(endpoint)).toEqual(["add_node"]);
      const call = await proxyCallTool(endpoint, "add_node", { label: "dynamic-model-node" }, 3);
      const content = toolStructuredContent(call);
      expect(Array.isArray(content.nodes)).toBe(true);
      expect(JSON.stringify(content.nodes)).toContain("dynamic-model-node");
      expect(await liveInstanceProcessIds(pluginLog)).toHaveLength(1);
    },
  );

  it(
    "3: shares one plugin process between Antigravity proxy calls and canvas callServerTool; filters app-only tools",
    { timeout: 60000 },
    async () => {
      const paths = await createRootPaths("zcode-antigravity-ui-proxy-shared-");
      const pluginLog = join(paths.root, "shared-plugin-instances.log");
      const plugin = await writeStaticUiPlugin(paths, { logPath: pluginLog });
      await writeUserConfig(paths, { plugins: { dirs: [plugin.pluginRoot] } });
      const session = await openSession(paths, {
        mockConfig: {
          turns: [
            {
              steps: [
                {
                  arguments: { label: "model-node-1" },
                  serverName: plugin.serverName,
                  toolName: "add_node",
                  type: "mcp_tool_call",
                },
                { text: "Turn one complete.", type: "text" },
              ],
              stopReason: "end_turn",
            },
            {
              steps: [
                {
                  arguments: { label: "model-node-2" },
                  serverName: plugin.serverName,
                  toolName: "add_node",
                  type: "mcp_tool_call",
                },
                { text: "Turn two complete.", type: "text" },
              ],
              stopReason: "end_turn",
            },
          ],
        },
      });

      const first = await session.app.runtime.executeTurn("first model canvas call");
      expect(first.response).toBe("Turn one complete.");
      const log = await session.mock.readLog();
      const endpoint = readProxyEndpoint(latestSessionMcpServers(log), plugin.serverName);
      const mcpCall = logEntries(log, "mcp_tool_call").at(-1);
      expect(mcpCall?.error).toBeUndefined();
      const firstState = toolStructuredContent(
        mcpCall?.response as Record<string, unknown> | undefined,
      );
      const processInstanceId = firstState.processInstanceId;
      expect(typeof processInstanceId).toBe("string");
      expect(JSON.stringify(firstState.nodes)).toContain("model-node-1");

      const proxy = session.proxy();
      const canvasResult = await proxy.handleCanvasCallServerTool(
        plugin.serverName,
        "internal_canvas_sync",
        { label: "canvas-node-1" },
      );
      const canvasState = canvasResult.structuredContent as Record<string, unknown>;
      expect(canvasState.processInstanceId).toBe(processInstanceId);
      expect(JSON.stringify(canvasState.nodes)).toContain("model-node-1");
      expect(JSON.stringify(canvasState.nodes)).toContain("canvas-node-1");

      expect(await proxyListTools(endpoint)).toEqual(["add_node"]);
      const rejected = await proxyCallTool(
        endpoint,
        "internal_canvas_sync",
        { label: "model-forbidden" },
        9,
      );
      expect(rejected?.error).toMatchObject({ code: -32602 });
      expect(String((rejected?.error as { message?: string } | undefined)?.message)).toContain(
        "app-only",
      );
      expect(rejected?.result).toBeUndefined();

      const second = await session.app.runtime.executeTurn("second model canvas call");
      expect(second.response).toBe("Turn two complete.");
      const secondLog = await session.mock.readLog();
      const secondCall = logEntries(secondLog, "mcp_tool_call").at(-1);
      const secondState = toolStructuredContent(
        secondCall?.response as Record<string, unknown> | undefined,
      );
      expect(secondState.processInstanceId).toBe(processInstanceId);
      expect(JSON.stringify(secondState.nodes)).toContain("model-node-1");
      expect(JSON.stringify(secondState.nodes)).toContain("canvas-node-1");
      expect(JSON.stringify(secondState.nodes)).toContain("model-node-2");
      expect(await liveInstanceProcessIds(pluginLog)).toEqual([String(processInstanceId)]);
    },
  );

  it(
    "4: forwards ontoolinput/ontoolresult/cancelled to panel bridge and session events, cancelling in-flight calls",
    { timeout: 60000 },
    async () => {
      const paths = await createRootPaths("zcode-antigravity-ui-proxy-events-");
      const pluginLog = join(paths.root, "events-plugin-instances.log");
      const plugin = await writeStaticUiPlugin(paths, { logPath: pluginLog });
      await writeUserConfig(paths, { plugins: { dirs: [plugin.pluginRoot] } });
      const session = await openSession(paths, {
        mockConfig: {
          turns: [
            {
              steps: [
                {
                  arguments: { label: "event-node" },
                  serverName: plugin.serverName,
                  toolName: "add_node",
                  type: "mcp_tool_call",
                },
                { text: "Events turn complete.", type: "text" },
              ],
              stopReason: "end_turn",
            },
          ],
        },
      });

      const turn = await session.app.runtime.executeTurn("event forwarding turn");
      expect(turn.response).toBe("Events turn complete.");
      const log = await session.mock.readLog();
      const endpoint = readProxyEndpoint(latestSessionMcpServers(log), plugin.serverName);

      const inputEvent = session.panelEvents.find((event) => event.kind === "ontoolinput");
      const resultEvent = session.panelEvents.find((event) => event.kind === "ontoolresult");
      expect(inputEvent).toMatchObject({
        arguments: { label: "event-node" },
        kind: "ontoolinput",
        serverName: plugin.serverName,
        toolName: "add_node",
      });
      expect(resultEvent?.kind).toBe("ontoolresult");
      if (resultEvent?.kind === "ontoolresult") {
        expect(resultEvent.toolCallId).toBe(inputEvent?.toolCallId);
        expect(
          (resultEvent.result.structuredContent as Record<string, unknown> | undefined)
            ?.processInstanceId,
        ).toBeTruthy();
        expect(resultEvent.durationMs).toBeGreaterThanOrEqual(0);
      }
      expect(session.panelEvents.indexOf(inputEvent!)).toBeLessThan(
        session.panelEvents.indexOf(resultEvent!),
      );

      const toolEvents = session.events.filter(
        (event) =>
          (event.payload as { toolCallId?: string } | undefined)?.toolCallId ===
          inputEvent?.toolCallId,
      );
      expect(toolEvents.map((event) => event.type)).toEqual(
        expect.arrayContaining(["tool_call_scheduled", "tool_call_started", "tool_call_result"]),
      );
      const scheduled = toolEvents.find((event) => event.type === "tool_call_scheduled");
      const display = (scheduled?.payload as { display?: Record<string, unknown> } | undefined)
        ?.display;
      expect(display).toMatchObject({
        kind: "mcp_tool",
        serverName: plugin.serverName,
        toolName: "add_node",
        ui: {
          resourceUri: "ui://whiteboard/main",
          surface: "whiteboard",
        },
      });
      const completed = toolEvents.find((event) => event.type === "tool_call_result");
      const completedDisplay = (
        completed?.payload as { result?: { display?: Record<string, unknown> } } | undefined
      )?.result?.display;
      expect(JSON.stringify(completedDisplay)).toContain("event-node");

      // Cancellation: slow call through the proxy, cancel via MCP notification, and verify cancel event.
      const slowResponsePromise = proxyRpc(endpoint, {
        id: 77,
        jsonrpc: "2.0",
        method: "tools/call",
        params: { arguments: { delayMs: 5_000, label: "cancelled-node" }, name: "add_node" },
      });
      await waitFor(() =>
        session.panelEvents.some(
          (event) =>
            event.kind === "ontoolinput" &&
            event.arguments.label === "cancelled-node",
        ),
      );
      const slowInput = session.panelEvents.find(
        (event) =>
          event.kind === "ontoolinput" && event.arguments.label === "cancelled-node",
      );
      const cancelResponse = await proxyRpc(endpoint, {
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { reason: "user stopped", requestId: 77 },
      });
      expect(cancelResponse.status).toBe(202);
      const slowResponse = await slowResponsePromise;
      expect(slowResponse.json?.error).toMatchObject({ code: -32800 });
      await waitFor(() =>
        session.panelEvents.some(
          (event) => event.kind === "cancelled" && event.toolCallId === slowInput?.toolCallId,
        ),
      );
      const cancelledEvent = session.panelEvents.find(
        (event) => event.kind === "cancelled" && event.toolCallId === slowInput?.toolCallId,
      );
      expect(cancelledEvent).toMatchObject({
        kind: "cancelled",
        reason: "user stopped",
        serverName: plugin.serverName,
        toolName: "add_node",
      });
      expect(
        session.panelEvents.some(
          (event) =>
            event.kind === "ontoolresult" &&
            event.toolCallId === slowInput?.toolCallId,
        ),
      ).toBe(false);

      const afterCancel = await proxyCallTool(endpoint, "add_node", { label: "after-cancel" }, 78);
      const afterState = toolStructuredContent(afterCancel);
      expect(JSON.stringify(afterState.nodes)).toContain("after-cancel");
      expect(JSON.stringify(afterState.nodes)).not.toContain("cancelled-node");
      expect(await liveInstanceProcessIds(pluginLog)).toHaveLength(1);
    },
  );

  it(
    "5: reinjects canvas updateModelContext into the next Antigravity prompt and bridges canvas sampling",
    { timeout: 60000 },
    async () => {
      const paths = await createRootPaths("zcode-antigravity-ui-proxy-context-");
      const pluginLog = join(paths.root, "context-plugin-instances.log");
      const plugin = await writeStaticUiPlugin(paths, { logPath: pluginLog });
      await writeUserConfig(paths, { plugins: { dirs: [plugin.pluginRoot] } });
      const session = await openSession(paths, {
        mockConfig: {
          turns: [
            { steps: [{ text: "First turn.", type: "text" }], stopReason: "end_turn" },
            { steps: [{ text: "Second turn.", type: "text" }], stopReason: "end_turn" },
            { steps: [{ text: "Third turn.", type: "text" }], stopReason: "end_turn" },
          ],
        },
      });

      const first = await session.app.runtime.executeTurn("first context turn");
      expect(first.response).toBe("First turn.");
      const proxy = session.proxy();
      const contextPayload = {
        content: [{ text: "CANVAS_CONTEXT_MARKER: user moved node", type: "text" }],
        pluginId: "acme-novel-whiteboard-999@inline",
        structuredContent: {
          nodes: [{ createdBy: "canvas", id: 7, label: "canvas-user-edit" }],
        },
        toolCallId: "surface:whiteboard",
      };
      proxy.recordCanvasModelContext(
        String(session.sessionId),
        plugin.serverName,
        contextPayload,
      );

      const second = await session.app.runtime.executeTurn("second context turn");
      expect(second.response).toBe("Second turn.");
      const logAfterSecond = await session.mock.readLog();
      const promptsAfterSecond = logEntries(logAfterSecond, "prompt");
      expect(promptsAfterSecond).toHaveLength(2);
      const injectedPrompt = promptTextOf(promptsAfterSecond[1]);
      expect(injectedPrompt).toContain("# Plugin context:");
      expect(injectedPrompt).toContain("CANVAS_CONTEXT_MARKER: user moved node");
      expect(injectedPrompt).toContain("canvas-user-edit");
      expect(injectedPrompt).toContain("acme-novel-whiteboard-999@inline");

      const third = await session.app.runtime.executeTurn("third context turn");
      expect(third.response).toBe("Third turn.");
      const logAfterThird = await session.mock.readLog();
      const promptsAfterThird = logEntries(logAfterThird, "prompt");
      expect(promptsAfterThird).toHaveLength(3);
      const thirdPrompt = promptTextOf(promptsAfterThird[2]);
      expect(thirdPrompt).not.toContain("# Plugin context:");
      expect(thirdPrompt).not.toContain("CANVAS_CONTEXT_MARKER");

      const samplingParams: McpAppsSamplingParams = {
        maxTokens: 128,
        messages: [{ content: { text: "Summarize the canvas", type: "text" }, role: "user" }],
      };
      const samplingResult: McpAppsSamplingResult = await proxy.handleCanvasSampling(
        plugin.serverName,
        samplingParams,
        { sessionId: String(session.sessionId), signal: new AbortController().signal },
      );
      expect(samplingResult).toEqual({
        content: { text: `sampled:${plugin.serverName}`, type: "text" },
        model: "stub-sampling-model",
        role: "assistant",
        stopReason: "endTurn",
      });
      expect(session.samplingCalls).toHaveLength(1);
      expect(session.samplingCalls[0]).toMatchObject({
        params: samplingParams,
        serverName: plugin.serverName,
        sessionId: String(session.sessionId),
      });
      expect(await liveInstanceProcessIds(pluginLog)).toHaveLength(1);
    },
  );
});

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("timed out waiting for condition");
}
