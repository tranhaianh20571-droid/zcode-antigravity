import { mkdir, mkdtemp, rm } from "node:fs/promises";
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
import { createSqliteSessionStore } from "@zcode/adapters/storage";
import {
  classifyAntigravityZcodeHostPermission,
  defaultHandoffHistoryStore,
  isVerifiedSafeZcodeHostPermission,
  startZcodeHostMcpServer,
  shouldAutoAllowZcodeHostPermission,
  ZCODE_HOST_MCP_MAX_RESPONSE_BYTES,
  ZCODE_HOST_MCP_SERVER_NAME,
  ZCODE_HOST_SAFE_TOOL_NAMES,
} from "@zcode/adapters/antigravity";
import {
  SESSION_ENTRY_ANTIGRAVITY_SESSION_BINDINGS,
  createMessageId,
  createPartId,
  createProjectId,
  createSessionId,
  type BrowserControlPort,
  type ExternalTurnPermissionDecision,
  type ExternalTurnPermissionRequest,
  type McpPort,
  type ModelSelection,
  type PermissionBrokerPort,
  type SessionEvent,
  type SessionId,
} from "@zcode/contracts";
import {
  resetCapturedZCodeCuaBrokerCredentialsForTest,
  sanitizeZCodeRuntimeEnvInPlace,
  ZCODE_CUA_BROKER_SOCKET_ENV_KEY,
  ZCODE_CUA_PLUGIN_AUTHORITY_ENV_KEY,
} from "@zcode/shared";
import { createZCodeApp } from "../src/app/create-app.js";
import type { ZCodeApp, ZCodeAppOptions } from "../src/app/types.js";
import {
  createMockAcpAgent,
  type MockAcpAgent,
  type MockAcpAgentConfig,
  type MockAcpLogEntry,
  type MockAcpStep,
  type MockPermissionOption,
} from "./helpers/mock-acp-agent.js";

const MODEL_ID = "gemini-3-pro";
const PROFILE_ID = "acct-host-mcp-05";
const PROVIDER_ID = `antigravity-profile-${PROFILE_ID}`;
const SELECTION: ModelSelection = {
  providerId: PROVIDER_ID,
  modelId: MODEL_ID,
  options: { reasoningLevel: "high" },
};
const BROWSER_USE_PLUGIN_ID = "browser-use@zcode-plugins-official";
const CUA_PLUGIN_ID = "computer-use@zcode-plugins-official";
const NODE_REPL_HOST_PLUGIN_ID = "node-repl-host@zcode-plugins-official";

interface TestFixture {
  root: string;
  workspace: string;
  mock: MockAcpAgent;
  store: Awaited<ReturnType<typeof createSqliteSessionStore>>;
  app: ZCodeApp;
  sessionId: ReturnType<typeof createSessionId>;
  events: SessionEvent[];
  permissionRequests: ExternalTurnPermissionRequest[];
  close(): Promise<void>;
}

const fixtures: TestFixture[] = [];

afterEach(async () => {
  resetCapturedZCodeCuaBrokerCredentialsForTest();
  for (const fixture of fixtures.splice(0)) {
    try {
      defaultHandoffHistoryStore.clear(fixture.sessionId);
      await fixture.close();
    } catch {
      // cleanup continues
    }
    await rm(fixture.root, { force: true, recursive: true }).catch(() => undefined);
  }
});

function createAntigravityModelConfig() {
  return new ModelConfig({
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
}

function createAntigravityRegistry(): ProviderRegistry {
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
    models: [{ config: createAntigravityModelConfig(), modelId: MODEL_ID }],
    providerId: PROVIDER_ID,
    providerName: "Antigravity",
  } as never;
  return new ProviderRegistry([provider]);
}

function createFakeMcpPort(): McpPort {
  const status = {
    status: "connected" as const,
    toolCount: 0,
    transport: "stdio" as const,
    updatedAt: new Date().toISOString(),
  };
  return {
    async callTool() {
      throw new Error("fake MCP port callTool is not used");
    },
    async close() {},
    async connectConfiguredServers() {
      return { statuses: {}, tools: [] };
    },
    async connectServer(_name, config) {
      return { ...status, transport: config.type };
    },
    async disconnectServer() {
      return undefined;
    },
    getToolSnapshot() {
      return {};
    },
    async listTools() {
      return [];
    },
    async status() {
      return {};
    },
  };
}

type BrokerHandler = (
  request: ExternalTurnPermissionRequest,
  requests: ExternalTurnPermissionRequest[],
) => Promise<ExternalTurnPermissionDecision> | ExternalTurnPermissionDecision;

function createRecordingBroker(handler?: BrokerHandler): {
  port: PermissionBrokerPort;
  requests: ExternalTurnPermissionRequest[];
} {
  const requests: ExternalTurnPermissionRequest[] = [];
  const port: PermissionBrokerPort = {
    requestPermission(request) {
      requests.push(request as ExternalTurnPermissionRequest);
      const result = handler
        ? handler(request as ExternalTurnPermissionRequest, requests)
        : ({ decision: "allow" } as ExternalTurnPermissionDecision);
      return Promise.resolve(result) as ReturnType<PermissionBrokerPort["requestPermission"]>;
    },
  };
  return { port, requests };
}

function fakePlugin(input: { id: string; name: string; enabled: boolean; rootPath: string }) {
  return {
    commandRootCount: 0,
    components: [],
    dataPath: join(input.rootPath, "data"),
    declaredMcpServerNames: [],
    enabled: input.enabled,
    hookDetails: [],
    id: input.id,
    manifestPath: join(input.rootPath, ".zcode-plugin", "plugin.json"),
    marketplace: "zcode-plugins-official",
    mcpServerNames: [],
    name: input.name,
    rootPath: input.rootPath,
    skillCount: 0,
    skillRootCount: 0,
    source: "official" as const,
    version: "1.0.0",
  } as never;
}

function createFakePluginDiscovery(
  plugins: Array<ReturnType<typeof fakePlugin>>,
): NonNullable<ZCodeAppOptions["pluginDiscovery"]> {
  return {
    async discoverPlugins() {
      return {
        commandRoots: [],
        diagnostics: [],
        hooks: {},
        mcpServers: {},
        plugins,
        skillRoots: [],
      };
    },
  };
}

function createFakeBrowserPort(): {
  port: BrowserControlPort;
  listCalls: Array<Record<string, unknown>>;
  executeCalls: Array<Record<string, unknown>>;
} {
  const listCalls: Array<Record<string, unknown>> = [];
  const executeCalls: Array<Record<string, unknown>> = [];
  const port: BrowserControlPort = {
    async execute(input) {
      executeCalls.push(input as unknown as Record<string, unknown>);
      const command = input.command;
      if (command.method === "snapshot") {
        return {
          elapsedMs: 4,
          ok: true,
          snapshot: {
            elements: [
              {
                inViewport: true,
                name: "Search",
                rect: { height: 32, width: 120, x: 10, y: 10 },
                ref: "e1",
                role: "textbox",
                selector: "input",
                tag: "input",
                xpath: "//input",
              },
            ],
            title: "Example Domain",
            truncated: false,
            url: "https://example.com/",
          },
        };
      }
      if (command.method === "getState") {
        return {
          elapsedMs: 2,
          ok: true,
          state: {
            canGoBack: false,
            canGoForward: false,
            title: "Example Domain",
            url: "https://example.com/",
          },
        };
      }
      return { elapsedMs: 1, ok: true };
    },
    async list(input) {
      listCalls.push(input as unknown as Record<string, unknown>);
      return [
        {
          capabilities: {
            browser: [{ description: "Navigate", id: "navigate" }],
            tab: [{ description: "Snapshot", id: "snapshot" }],
          },
          generation: 7,
          id: "iab-backend-1",
          name: "ZCode Embedded Browser",
          type: "iab",
        },
      ];
    },
  };
  return { executeCalls, listCalls, port };
}

async function setupFixture(options: {
  mockConfig: MockAcpAgentConfig;
  brokerHandler?: BrokerHandler;
  mode?: "plan" | "build" | "edit" | "yolo" | "guarded" | "auto";
  env?: Record<string, string>;
  pluginDiscovery?: ZCodeAppOptions["pluginDiscovery"];
  browserControlPort?: BrowserControlPort;
  antigravityTurnExecutorOptions?: ZCodeAppOptions["antigravityTurnExecutorOptions"];
  mcpEnabled?: boolean;
  seedMessages?: ReadonlyArray<{
    id: string;
    role: "user" | "assistant";
    text: string;
    created: number;
  }>;
  seedBindings?: Record<string, unknown>;
}): Promise<TestFixture> {
  const root = await mkdtemp(join(tmpdir(), "zcode-antigravity-host-mcp-"));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  const storageDir = join(root, "storage");
  const zcodeHome = join(root, "zcode-home");
  for (const dir of [home, workspace, storageDir, zcodeHome]) {
    await mkdir(dir, { recursive: true });
  }
  const mock = await createMockAcpAgent({
    config: { ...options.mockConfig, workspaceDir: workspace },
    rootDir: join(root, "mock-agent"),
  });
  const baseEnv: Record<string, string | undefined> = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
  };
  const pathKey = Object.keys(baseEnv).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  baseEnv[pathKey] = `${mock.binDir}${delimiter}${baseEnv[pathKey] ?? ""}`;
  const env = {
    ...baseEnv,
    ...options.env,
    ...mock.env,
    ZCODE_HOME: zcodeHome,
    ZCODE_STORAGE_DIR: storageDir,
  } as NodeJS.ProcessEnv;
  const store = await createSqliteSessionStore({ dbPath: join(root, "sessions.sqlite") });
  const sessionId = createSessionId("acp-host-mcp-05");
  if (options.seedMessages?.length || options.seedBindings) {
    await store.createSession({
      directory: workspace,
      id: sessionId,
      projectID: createProjectId("ticket-05"),
      slug: "ticket-05",
      title: "Ticket 05",
      version: "test",
    });
  }
  for (const message of options.seedMessages ?? []) {
    const id = createMessageId(message.id);
    await store.saveMessage({
      agent: "zcode-agent",
      id,
      role: message.role,
      sessionID: sessionId,
      time: { created: message.created },
    });
    await store.savePart({
      id: createPartId(`${message.id}-text`),
      messageID: id,
      sessionID: sessionId,
      text: message.text,
      type: "text",
    });
  }
  if (options.seedBindings) {
    await store.saveSessionEntry({
      data: { bindings: options.seedBindings, version: 1 },
      id: `${sessionId}:antigravity:session_bindings`,
      sessionID: sessionId,
      time: { created: Date.now(), updated: Date.now() },
      touchSession: false,
      type: SESSION_ENTRY_ANTIGRAVITY_SESSION_BINDINGS,
    });
  }
  const broker = createRecordingBroker(options.brokerHandler);
  const events: SessionEvent[] = [];
  const app = await createZCodeApp({
    antigravityTurnExecutorOptions: {
      cancelSettleTimeoutMs: 100,
      ...options.antigravityTurnExecutorOptions,
    },
    ...(options.browserControlPort ? { browserControlPort: options.browserControlPort } : {}),
    env,
    eventSink: {
      onSessionEvent(event) {
        events.push(event);
      },
    },
    ...(options.pluginDiscovery ? { pluginDiscovery: options.pluginDiscovery } : {}),
    ...(options.mcpEnabled ? { mcpPort: createFakeMcpPort() } : {}),
    permissionBroker: broker.port,
    pluginStorageRoot: join(root, "plugins"),
    providerRegistry: createAntigravityRegistry(),
    runtimeConfig: {
      mcp: { enabled: options.mcpEnabled === true },
      memory: { enabled: false },
      mode: options.mode ?? "build",
      modelSelection: SELECTION,
      titleGeneration: { enabled: false },
      workingDirectory: workspace,
    },
    sessionId,
    sessionStore: store,
    skipUserConfig: true,
  });
  let closed = false;
  const fixture: TestFixture = {
    app,
    async close() {
      if (closed) return;
      closed = true;
      await app.close?.();
      store.close();
    },
    events,
    mock,
    permissionRequests: broker.requests,
    root,
    sessionId,
    store,
    workspace,
  };
  fixtures.push(fixture);
  return fixture;
}

function logEntries(log: readonly MockAcpLogEntry[], type: string): MockAcpLogEntry[] {
  return log.filter((entry) => entry.type === type);
}

function latestMcpServers(log: readonly MockAcpLogEntry[]): Array<Record<string, unknown>> {
  const sessionNew =
    logEntries(log, "session_new").at(-1) ?? logEntries(log, "session_resume").at(-1);
  const value = sessionNew?.mcpServers;
  return Array.isArray(value) ? (value as Array<Record<string, unknown>>) : [];
}

function findMcpServer(
  servers: ReadonlyArray<Record<string, unknown>>,
  name: string,
): Record<string, unknown> | undefined {
  return servers.find((server) => server.name === name);
}

function bearerHeader(entry: Record<string, unknown>): string {
  const headers = entry.headers;
  if (Array.isArray(headers)) {
    const header = headers.find(
      (item) =>
        typeof item === "object" &&
        item !== null &&
        (item as { name?: unknown }).name === "Authorization",
    ) as { value?: unknown } | undefined;
    if (typeof header?.value === "string") return header.value;
  }
  if (typeof headers === "object" && headers !== null) {
    const value = (headers as Record<string, unknown>).Authorization;
    if (typeof value === "string") return value;
  }
  throw new Error("zcode-host server entry has no Authorization header");
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: unknown;
  result?: {
    tools?: Array<Record<string, unknown>>;
    content?: Array<{ type?: string; text?: string }>;
    isError?: boolean;
  };
  error?: { code?: number; message?: string };
}

async function postMcp(
  entry: Record<string, unknown>,
  body: unknown,
  options: { authorization?: string | null } = {},
): Promise<{ status: number; bodyText: string; json?: JsonRpcResponse }> {
  const url = String(entry.url);
  const authorization =
    options.authorization === undefined ? bearerHeader(entry) : options.authorization;
  const headers: Record<string, string> = {
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
  };
  if (authorization) headers.authorization = authorization;
  const response = await fetch(url, {
    body: JSON.stringify(body),
    headers,
    method: "POST",
  });
  const bodyText = await response.text();
  let json: JsonRpcResponse | undefined;
  try {
    json = JSON.parse(bodyText) as JsonRpcResponse;
  } catch {
    json = undefined;
  }
  return { bodyText, json, status: response.status };
}

async function rpc(
  entry: Record<string, unknown>,
  method: string,
  params: Record<string, unknown> = {},
  options: { authorization?: string | null } = {},
): Promise<{ status: number; bodyText: string; json?: JsonRpcResponse }> {
  return await postMcp(entry, { id: 1, jsonrpc: "2.0", method, params }, options);
}

async function listTools(entry: Record<string, unknown>): Promise<string[]> {
  const response = await rpc(entry, "tools/list");
  expect(response.status).toBe(200);
  expect(response.json?.error).toBeUndefined();
  return (response.json?.result?.tools ?? []).map((tool) => String(tool.name));
}

async function callTool(
  entry: Record<string, unknown>,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{
  response: { status: number; bodyText: string; json?: JsonRpcResponse };
  resultText?: string;
  parsed?: Record<string, unknown>;
}> {
  const response = await rpc(entry, "tools/call", { arguments: args, name });
  const resultText = response.json?.result?.content?.[0]?.text;
  let parsed: Record<string, unknown> | undefined;
  if (typeof resultText === "string") {
    try {
      parsed = JSON.parse(resultText) as Record<string, unknown>;
    } catch {
      parsed = undefined;
    }
  }
  return {
    ...(parsed ? { parsed } : {}),
    response,
    ...(typeof resultText === "string" ? { resultText } : {}),
  };
}

function permissionOptions(): MockPermissionOption[] {
  return [
    { kind: "allow_once", name: "Allow once", optionId: "allow_once" },
    { kind: "allow_always", name: "Allow always", optionId: "allow_always" },
    { kind: "reject_once", name: "Deny", optionId: "reject_once" },
  ];
}

function permissionStep(input: {
  toolCallId: string;
  title: string;
  kind?: string;
  rawInput?: Record<string, unknown>;
}): MockAcpStep {
  return {
    kind: input.kind ?? "execute",
    options: permissionOptions(),
    rawInput: input.rawInput ?? {},
    title: input.title,
    toolCallId: input.toolCallId,
    type: "request_permission",
  };
}

function permissionResponseOption(
  log: readonly MockAcpLogEntry[],
  toolCallId: string,
): string | undefined {
  const entry = logEntries(log, "permission_response").find(
    (candidate) => candidate.toolCallId === toolCallId,
  );
  const response = entry?.response as
    | { outcome?: { optionId?: string; outcome?: string } }
    | undefined;
  return response?.outcome?.optionId;
}

describe("Antigravity slim zcode-host eager MCP (Ticket 05)", () => {
  it(
    "1: eagerMcpServers is sent for agy >= 1.5.26 on session/new and session/resume, omitted for 1.5.10, and server disposes cleanly",
    { timeout: 90000 },
    async () => {
      const fixture = await setupFixture({
        mockConfig: {
          serverVersion: "1.5.30",
          turns: [{ steps: [{ text: "Eager ok.", type: "text" }], stopReason: "end_turn" }],
        },
      });
      await fixture.app.runtime.executeTurn("Hello eager MCP");
      let log = await fixture.mock.readLog();
      const sessionNew = logEntries(log, "session_new").at(-1)!;
      const params = sessionNew.params as Record<string, unknown>;
      const meta = (params._meta as Record<string, unknown> | undefined)?.antigravity as
        | Record<string, unknown>
        | undefined;
      expect(meta?.eagerMcpServers).toEqual([ZCODE_HOST_MCP_SERVER_NAME]);
      expect(meta?.systemPrompt).toMatchObject({
        append: expect.stringContaining("# Zeno Host Environment"),
      });
      expect(sessionNew.systemPromptAppend).toBe(
        (meta?.systemPrompt as { append?: string } | undefined)?.append,
      );
      const hostEntry = findMcpServer(latestMcpServers(log), ZCODE_HOST_MCP_SERVER_NAME);
      expect(hostEntry).toMatchObject({
        name: ZCODE_HOST_MCP_SERVER_NAME,
        type: "http",
        url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/u),
      });
      expect(bearerHeader(hostEntry!)).toMatch(/^Bearer [0-9a-f]{64}$/u);
      const hostUrl = String(hostEntry!.url);
      const hostAuth = bearerHeader(hostEntry!);

      // Bearer auth is enforced and the injected server actually speaks MCP.
      const unauthorized = await rpc(hostEntry!, "tools/list", {}, { authorization: null });
      expect(unauthorized.status).toBe(401);
      const wrongToken = await rpc(
        hostEntry!,
        "tools/list",
        {},
        {
          authorization: "Bearer wrong-token",
        },
      );
      expect(wrongToken.status).toBe(401);
      const tools = await listTools(hostEntry!);
      expect(tools).toContain("zcode_handoff_read_history");
      expect(tools.some((name) => name.startsWith("zcode_browser_"))).toBe(false);

      // session/resume carries the same zcode-host server + eager meta.
      const resumeFixture = await setupFixture({
        mockConfig: {
          serverVersion: "1.5.30",
          turns: [{ steps: [{ text: "Resume ok.", type: "text" }], stopReason: "end_turn" }],
        },
        seedBindings: {
          [PROFILE_ID]: { acpSessionId: "mock-resumed-session", lastUpdatedAt: Date.now() },
        },
      });
      await resumeFixture.app.runtime.executeTurn("Hello resume");
      log = await resumeFixture.mock.readLog();
      const sessionResume = logEntries(log, "session_resume").at(-1);
      expect(sessionResume).toBeTruthy();
      const resumeParams = sessionResume!.params as Record<string, unknown>;
      const resumeMeta = (resumeParams._meta as Record<string, unknown> | undefined)
        ?.antigravity as Record<string, unknown> | undefined;
      expect(resumeMeta?.eagerMcpServers).toEqual([ZCODE_HOST_MCP_SERVER_NAME]);
      expect(resumeMeta?.systemPrompt).toMatchObject({
        append: expect.stringContaining("# Zeno Host Environment"),
      });
      expect(findMcpServer(latestMcpServers(log), ZCODE_HOST_MCP_SERVER_NAME)).toMatchObject({
        name: ZCODE_HOST_MCP_SERVER_NAME,
        type: "http",
      });

      // agy < 1.5.26 receives zcode-host in mcpServers but no eagerMcpServers.
      const oldFixture = await setupFixture({
        mockConfig: {
          serverVersion: "1.5.10",
          turns: [{ steps: [{ text: "Old runtime ok.", type: "text" }], stopReason: "end_turn" }],
        },
      });
      await oldFixture.app.runtime.executeTurn("Hello old runtime");
      const oldLog = await oldFixture.mock.readLog();
      const oldSessionNew = logEntries(oldLog, "session_new").at(-1)!;
      const oldParams = oldSessionNew.params as Record<string, unknown>;
      const oldMeta = (oldParams._meta as Record<string, unknown> | undefined)?.antigravity as
        | Record<string, unknown>
        | undefined;
      expect(oldMeta?.eagerMcpServers).toBeUndefined();
      expect(oldMeta?.systemPrompt).toMatchObject({
        append: expect.stringContaining("# Zeno Host Environment"),
      });
      expect(findMcpServer(latestMcpServers(oldLog), ZCODE_HOST_MCP_SERVER_NAME)).toMatchObject({
        name: ZCODE_HOST_MCP_SERVER_NAME,
        type: "http",
      });

      // Closing the app disposes the loopback server.
      await fixture.close();
      await expect(
        fetch(hostUrl, {
          body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "tools/list" }),
          headers: { authorization: hostAuth, "content-type": "application/json" },
          method: "POST",
        }),
      ).rejects.toThrow();
    },
  );

  it(
    "2: zcode_browser_* tools are dynamically gated by browser plugin enablement and delegate to BrowserControlPort",
    { timeout: 90000 },
    async () => {
      const browser = createFakeBrowserPort();
      const enabledFixture = await setupFixture({
        browserControlPort: browser.port,
        mockConfig: {
          serverVersion: "1.5.30",
          turns: [{ steps: [{ text: "Browser ok.", type: "text" }], stopReason: "end_turn" }],
        },
        pluginDiscovery: createFakePluginDiscovery([
          fakePlugin({
            enabled: true,
            id: BROWSER_USE_PLUGIN_ID,
            name: "browser-use",
            rootPath: join(tmpdir(), "zcode-fake-browser-use"),
          }),
        ]),
      });
      await enabledFixture.app.runtime.executeTurn("Use browser");
      const enabledLog = await enabledFixture.mock.readLog();
      const enabledHost = findMcpServer(latestMcpServers(enabledLog), ZCODE_HOST_MCP_SERVER_NAME)!;
      const enabledTools = await listTools(enabledHost);
      expect(enabledTools).toEqual(
        expect.arrayContaining([
          "zcode_handoff_read_history",
          "zcode_browser_list",
          "zcode_browser_snapshot",
          "zcode_browser_click",
        ]),
      );
      const listed = await callTool(enabledHost, "zcode_browser_list");
      expect(listed.response.json?.error).toBeUndefined();
      expect(listed.parsed).toMatchObject({
        browsers: [expect.objectContaining({ id: "iab-backend-1", type: "iab" })],
      });
      expect(browser.listCalls).toHaveLength(1);
      expect(browser.listCalls[0]).toMatchObject({ sessionId: String(enabledFixture.sessionId) });

      const snapshot = await callTool(enabledHost, "zcode_browser_snapshot", { maxElements: 5 });
      expect(snapshot.parsed).toMatchObject({
        ok: true,
        snapshot: expect.objectContaining({ title: "Example Domain", url: "https://example.com/" }),
      });
      expect(browser.executeCalls.at(-1)).toMatchObject({
        browserGeneration: 7,
        browserId: "iab-backend-1",
        command: { maxElements: 5, method: "snapshot" },
        sessionId: String(enabledFixture.sessionId),
      });
      await callTool(enabledHost, "zcode_browser_click", { ref: "e1" });
      expect(browser.executeCalls.at(-1)).toMatchObject({
        command: { method: "click", ref: "e1" },
      });

      // Browser plugin disabled (even with a wired port): zero zcode_browser_* tools.
      const disabledBrowser = createFakeBrowserPort();
      const disabledFixture = await setupFixture({
        browserControlPort: disabledBrowser.port,
        mockConfig: {
          serverVersion: "1.5.30",
          turns: [{ steps: [{ text: "Browser disabled.", type: "text" }], stopReason: "end_turn" }],
        },
        pluginDiscovery: createFakePluginDiscovery([
          fakePlugin({
            enabled: false,
            id: BROWSER_USE_PLUGIN_ID,
            name: "browser-use",
            rootPath: join(tmpdir(), "zcode-fake-browser-use"),
          }),
        ]),
      });
      await disabledFixture.app.runtime.executeTurn("No browser");
      const disabledLog = await disabledFixture.mock.readLog();
      const disabledHost = findMcpServer(
        latestMcpServers(disabledLog),
        ZCODE_HOST_MCP_SERVER_NAME,
      )!;
      const disabledTools = await listTools(disabledHost);
      expect(disabledTools).toContain("zcode_handoff_read_history");
      expect(disabledTools.filter((name) => name.startsWith("zcode_browser_"))).toEqual([]);
      const disabledCall = await callTool(disabledHost, "zcode_browser_snapshot", {});
      expect(disabledCall.response.json?.error).toMatchObject({ code: -32602 });
      expect(disabledBrowser.listCalls).toHaveLength(0);
      expect(disabledBrowser.executeCalls).toHaveLength(0);

      // Plugin enabled but no BrowserControlPort wired: still no browser tools.
      const noPortServer = await startZcodeHostMcpServer({
        browserPluginEnabled: true,
        sessionId: "no-port-session",
      });
      try {
        const response = await rpc(noPortServer.mcpServerEntry, "tools/list");
        const names = (response.json?.result?.tools ?? []).map((tool) => String(tool.name));
        // 票 02 + 06：Intent Worker 桥接工具固定静态注册（不依赖 Browser/Model 状态）；
        // 工单 02：纯文档修改总卡 zcode_request_doc_edit 同样无条件静态注册、schema 冻结。
        expect(names).toEqual([
          "zcode_handoff_read_history",
          "zcode_worker_dispatch",
          "zcode_worker_message",
          "zcode_worker_status",
          "zcode_list_worker_models",
          "zcode_worker_worktree",
          "zcode_request_doc_edit",
        ]);
      } finally {
        await noPortServer.close();
      }
    },
  );

  it(
    "3: CUA MCP passthrough preserves broker credentials only when CUA is enabled and strips forbidden ZCode tools",
    { timeout: 90000 },
    async () => {
      // Real create-app path: CUA plugin enabled -> node_repl with Host broker env is passed through.
      resetCapturedZCodeCuaBrokerCredentialsForTest();
      const captureEnv: Record<string, string | undefined> = {
        [ZCODE_CUA_BROKER_SOCKET_ENV_KEY]: "/tmp/zcode-ticket-05-cua.sock",
        [ZCODE_CUA_PLUGIN_AUTHORITY_ENV_KEY]: "dev.zcode.cua-helper/ticket05",
      };
      sanitizeZCodeRuntimeEnvInPlace(captureEnv);
      const cuaFixture = await setupFixture({
        mcpEnabled: true,
        mockConfig: {
          serverVersion: "1.5.30",
          turns: [{ steps: [{ text: "CUA enabled.", type: "text" }], stopReason: "end_turn" }],
        },
        pluginDiscovery: createFakePluginDiscovery([
          fakePlugin({
            enabled: true,
            id: NODE_REPL_HOST_PLUGIN_ID,
            name: "node-repl-host",
            rootPath: join(tmpdir(), "zcode-fake-node-repl-host"),
          }),
          fakePlugin({
            enabled: true,
            id: CUA_PLUGIN_ID,
            name: "computer-use",
            rootPath: join(tmpdir(), "zcode-fake-cua"),
          }),
        ]),
      });
      await cuaFixture.app.runtime.executeTurn("Use CUA");
      const cuaLog = await cuaFixture.mock.readLog();
      const cuaServers = latestMcpServers(cuaLog);
      expect(findMcpServer(cuaServers, ZCODE_HOST_MCP_SERVER_NAME)).toBeTruthy();
      const cuaEntry = findMcpServer(cuaServers, "node_repl");
      expect(cuaEntry).toMatchObject({
        command: process.execPath,
        name: "node_repl",
      });
      const cuaEnv = (cuaEntry?.env ?? []) as Array<{ name: string; value: string }>;
      expect(cuaEnv).toEqual(
        expect.arrayContaining([
          { name: ZCODE_CUA_BROKER_SOCKET_ENV_KEY, value: "/tmp/zcode-ticket-05-cua.sock" },
          {
            name: ZCODE_CUA_PLUGIN_AUTHORITY_ENV_KEY,
            value: "dev.zcode.cua-helper/ticket05",
          },
        ]),
      );
      expect(cuaServers.map((server) => server.name)).not.toEqual(
        expect.arrayContaining(["zcode-subagents", "zcode-workflows", "zcode-dynamic-workflow"]),
      );

      // CUA plugin disabled: node_repl is not exposed to Antigravity.
      const cuaDisabledFixture = await setupFixture({
        mcpEnabled: true,
        mockConfig: {
          serverVersion: "1.5.30",
          turns: [{ steps: [{ text: "CUA disabled.", type: "text" }], stopReason: "end_turn" }],
        },
        pluginDiscovery: createFakePluginDiscovery([
          fakePlugin({
            enabled: true,
            id: NODE_REPL_HOST_PLUGIN_ID,
            name: "node-repl-host",
            rootPath: join(tmpdir(), "zcode-fake-node-repl-host"),
          }),
          fakePlugin({
            enabled: false,
            id: CUA_PLUGIN_ID,
            name: "computer-use",
            rootPath: join(tmpdir(), "zcode-fake-cua"),
          }),
        ]),
      });
      await cuaDisabledFixture.app.runtime.executeTurn("No CUA");
      const disabledLog = await cuaDisabledFixture.mock.readLog();
      const disabledServers = latestMcpServers(disabledLog);
      expect(findMcpServer(disabledServers, "node_repl")).toBeUndefined();
      expect(findMcpServer(disabledServers, "computer-use")).toBeUndefined();
      expect(findMcpServer(disabledServers, ZCODE_HOST_MCP_SERVER_NAME)).toBeTruthy();

      // Explicit CUA server with forbidden tools: filter strips Agent/CreateWorkflow/Read.
      const filteredFixture = await setupFixture({
        antigravityTurnExecutorOptions: {
          hostCapabilities: {
            cuaPluginEnabled: true,
            cuaMcpServer: {
              args: ["cua-server.js"],
              command: "node",
              env: {
                [ZCODE_CUA_BROKER_SOCKET_ENV_KEY]: "/tmp/cua-filter.sock",
                [ZCODE_CUA_PLUGIN_AUTHORITY_ENV_KEY]: "auth-filter",
              },
              name: "computer-use",
              tools: ["Agent", "CreateWorkflow", "Read", "safe_cua_tool"],
            },
          },
        },
        mockConfig: {
          serverVersion: "1.5.30",
          turns: [{ steps: [{ text: "Filtered CUA.", type: "text" }], stopReason: "end_turn" }],
        },
      });
      await filteredFixture.app.runtime.executeTurn("Filtered CUA");
      const filteredLog = await filteredFixture.mock.readLog();
      const filteredServers = latestMcpServers(filteredLog);
      const filteredCua = findMcpServer(filteredServers, "computer-use");
      expect(filteredCua).toMatchObject({
        args: ["cua-server.js"],
        command: "node",
        name: "computer-use",
        tools: ["safe_cua_tool"],
      });
      expect(filteredCua?.env).toEqual(
        expect.arrayContaining([
          { name: ZCODE_CUA_BROKER_SOCKET_ENV_KEY, value: "/tmp/cua-filter.sock" },
          { name: ZCODE_CUA_PLUGIN_AUTHORITY_ENV_KEY, value: "auth-filter" },
        ]),
      );
      expect(JSON.stringify(filteredServers)).not.toContain('"Agent"');
      expect(JSON.stringify(filteredServers)).not.toContain('"CreateWorkflow"');
    },
  );

  it(
    "4: zcode_handoff_read_history paginates omitted entries by entryId and enforces the 8 KB response cap on 50 KB entries",
    { timeout: 120000 },
    async () => {
      const hugeText = "Z".repeat(50_000);
      const seedMessages = [
        { created: 1, id: "goal", role: "user" as const, text: "Initial native goal" },
        { created: 2, id: "huge", role: "user" as const, text: hugeText },
        ...Array.from({ length: 20 }, (_, index) => ({
          created: 10 + index,
          id: `detail-${index}`,
          role: "user" as const,
          text: `Native detail ${index}: ${"x".repeat(4_900)}`,
        })),
      ];
      const fixture = await setupFixture({
        mockConfig: {
          serverVersion: "1.5.30",
          turns: [{ steps: [{ text: "Handoff ok.", type: "text" }], stopReason: "end_turn" }],
        },
        seedMessages,
      });
      await fixture.app.runtime.executeTurn("Continue in Antigravity");
      const log = await fixture.mock.readLog();
      const promptEntry = logEntries(log, "prompt").at(-1);
      const promptText = String(
        (promptEntry?.params as { prompt?: Array<{ text?: string }> } | undefined)?.prompt?.[0]
          ?.text ?? "",
      );
      expect(promptText).toContain("[Historical handoff context]");
      expect(promptText).toContain("Omitted entry IDs (");
      const omittedMatch = /Omitted entry IDs \(\d+(?:, showing \d+)?\): ([^\n]+)/u.exec(
        promptText,
      );
      expect(omittedMatch?.[1]).toBeTruthy();
      const omittedIds = omittedMatch![1]!.split(",").map((id) => id.trim());
      const hugeId = String(createMessageId("huge"));
      expect(omittedIds).toContain(hugeId);
      const storedEntry = defaultHandoffHistoryStore.get(fixture.sessionId, hugeId);
      expect(storedEntry?.text).toBe(hugeText);

      const hostEntry = findMcpServer(latestMcpServers(log), ZCODE_HOST_MCP_SERVER_NAME)!;
      const firstPage = await callTool(hostEntry, "zcode_handoff_read_history", {
        entryId: hugeId,
      });
      expect(firstPage.response.json?.error).toBeUndefined();
      expect(firstPage.resultText).toBeTruthy();
      expect(Buffer.byteLength(firstPage.resultText!, "utf8")).toBeLessThanOrEqual(
        ZCODE_HOST_MCP_MAX_RESPONSE_BYTES,
      );
      expect(Buffer.byteLength(firstPage.response.bodyText, "utf8")).toBeLessThanOrEqual(
        ZCODE_HOST_MCP_MAX_RESPONSE_BYTES,
      );
      expect(firstPage.parsed).toMatchObject({
        entryId: hugeId,
        hasMore: true,
        offset: 0,
        totalBytes: 50_000,
        truncated: true,
      });
      expect(Number(firstPage.parsed?.nextOffset)).toBeGreaterThan(0);
      expect(String(firstPage.parsed?.text).length).toBeLessThan(50_000);

      // A requested limit is honored without exceeding the hard cap.
      const limited = await callTool(hostEntry, "zcode_handoff_read_history", {
        entryId: hugeId,
        limit: 1000,
      });
      expect(Buffer.byteLength(limited.resultText!, "utf8")).toBeLessThanOrEqual(
        ZCODE_HOST_MCP_MAX_RESPONSE_BYTES,
      );
      expect(limited.parsed).toMatchObject({ hasMore: true, offset: 0, truncated: true });
      expect(Buffer.byteLength(String(limited.parsed?.text), "utf8")).toBeLessThanOrEqual(1000);
      expect(Number(limited.parsed?.nextOffset)).toBeLessThanOrEqual(1000);

      // Paginate the full 50 KB entry with nextOffset until hasMore=false.
      let offset = 0;
      let combined = "";
      let pages = 0;
      while (true) {
        const page = await callTool(hostEntry, "zcode_handoff_read_history", {
          entryId: hugeId,
          offset,
        });
        expect(page.response.json?.error).toBeUndefined();
        expect(Buffer.byteLength(page.resultText!, "utf8")).toBeLessThanOrEqual(
          ZCODE_HOST_MCP_MAX_RESPONSE_BYTES,
        );
        expect(Buffer.byteLength(page.response.bodyText, "utf8")).toBeLessThanOrEqual(
          ZCODE_HOST_MCP_MAX_RESPONSE_BYTES,
        );
        combined += String(page.parsed?.text ?? "");
        pages += 1;
        if (page.parsed?.hasMore !== true) {
          expect(page.parsed?.nextOffset).toBeNull();
          break;
        }
        offset = Number(page.parsed?.nextOffset);
        expect(offset).toBeGreaterThan(0);
        expect(pages).toBeLessThan(20);
      }
      expect(pages).toBeGreaterThan(1);
      expect(combined).toBe(hugeText);
      expect(Buffer.byteLength(combined, "utf8")).toBe(50_000);

      // Listing mode stays bounded too and returns entry summaries.
      const listed = await callTool(hostEntry, "zcode_handoff_read_history", { limit: 5 });
      expect(listed.parsed).toMatchObject({ hasMore: true, truncated: false });
      expect(Array.isArray(listed.parsed?.entries)).toBe(true);
      expect((listed.parsed?.entries as Array<Record<string, unknown>>).length).toBeGreaterThan(0);
      expect(Buffer.byteLength(listed.resultText!, "utf8")).toBeLessThanOrEqual(
        ZCODE_HOST_MCP_MAX_RESPONSE_BYTES,
      );
    },
  );

  it(
    "5: permission auto-allow trusts only exact verified safe zcode-host calls in auto/accept-edits; spoofed, sensitive, shell and default/plan still prompt",
    { timeout: 120000 },
    async () => {
      const browser = createFakeBrowserPort();
      const fixture = await setupFixture({
        antigravityTurnExecutorOptions: {
          hostCapabilities: { browserPluginEnabled: true },
        },
        browserControlPort: browser.port,
        brokerHandler: () => ({ decision: "allow" }),
        mockConfig: {
          serverVersion: "1.5.30",
          turns: [
            {
              steps: [
                permissionStep({
                  rawInput: { entryId: "x" },
                  title: "Run mcp_zcode-host_zcode_handoff_read_history?",
                  toolCallId: "perm-safe-direct",
                }),
                permissionStep({
                  rawInput: {
                    Arguments: { entryId: "x" },
                    ServerName: "zcode-host",
                    ToolName: "zcode_handoff_read_history",
                  },
                  title: "MCP Tool zcode_handoff_read_history",
                  toolCallId: "perm-safe-proxied",
                }),
                permissionStep({
                  rawInput: { ref: "e1" },
                  title: "Run mcp_zcode-host_zcode_browser_click?",
                  toolCallId: "perm-sensitive-click",
                }),
                permissionStep({
                  rawInput: {},
                  title: "Run mcp_not-zcode-host_zcode_handoff_read_history?",
                  toolCallId: "perm-spoof-server",
                }),
                permissionStep({
                  rawInput: {
                    Arguments: { entryId: "x" },
                    ServerName: "other",
                    ToolName: "zcode_handoff_read_history",
                  },
                  title: "MCP Tool zcode_handoff_read_history",
                  toolCallId: "perm-spoof-proxied",
                }),
                permissionStep({
                  rawInput: { CommandLine: "echo spoofed" },
                  title: "Run mcp_zcode-host_zcode_browser_snapshot?",
                  toolCallId: "perm-commandline-spoof",
                }),
                permissionStep({
                  rawInput: { CommandLine: "echo hi" },
                  title: "Run command",
                  toolCallId: "perm-shell",
                }),
                permissionStep({
                  rawInput: {},
                  title: "Run mcp_zcode-host_zcode_browser_snapshot?",
                  toolCallId: "perm-safe-snapshot",
                }),
                { text: "Permission checks done.", type: "text" },
              ],
            },
          ],
        },
        mode: "auto",
      });
      await fixture.app.runtime.executeTurn("Exercise permission auto-allow");
      const log = await fixture.mock.readLog();
      for (const toolCallId of ["perm-safe-direct", "perm-safe-proxied", "perm-safe-snapshot"]) {
        expect(permissionResponseOption(log, toolCallId)).toBe("allow_once");
      }
      const promptedIds = fixture.permissionRequests.map((request) => String(request.toolCallId));
      expect(promptedIds).toEqual(
        expect.arrayContaining([
          "perm-sensitive-click",
          "perm-spoof-server",
          "perm-spoof-proxied",
          "perm-commandline-spoof",
          "perm-shell",
        ]),
      );
      expect(promptedIds).not.toContain("perm-safe-direct");
      expect(promptedIds).not.toContain("perm-safe-proxied");
      expect(promptedIds).not.toContain("perm-safe-snapshot");
      expect(fixture.permissionRequests).toHaveLength(5);

      // accept-edits (ZCode edit mode): safe host reads still auto-allow, sensitive click prompts.
      const editFixture = await setupFixture({
        antigravityTurnExecutorOptions: {
          hostCapabilities: { browserPluginEnabled: true },
        },
        browserControlPort: createFakeBrowserPort().port,
        brokerHandler: () => ({ decision: "allow" }),
        mockConfig: {
          serverVersion: "1.5.30",
          turns: [
            {
              steps: [
                permissionStep({
                  rawInput: { entryId: "x" },
                  title: "Run mcp_zcode-host_zcode_handoff_read_history?",
                  toolCallId: "edit-safe",
                }),
                permissionStep({
                  rawInput: { ref: "e1" },
                  title: "Run mcp_zcode-host_zcode_browser_click?",
                  toolCallId: "edit-sensitive",
                }),
                { text: "Edit permission checks done.", type: "text" },
              ],
            },
          ],
        },
        mode: "edit",
      });
      await editFixture.app.runtime.executeTurn("Exercise edit mode auto-allow");
      const editLog = await editFixture.mock.readLog();
      expect(permissionResponseOption(editLog, "edit-safe")).toBe("allow_once");
      expect(editFixture.permissionRequests.map((request) => String(request.toolCallId))).toEqual([
        "edit-sensitive",
      ]);

      // Intent（旧 mode=plan 兼容映射）下只读安全 zcode-host 调用免审批直接回传 allow_once；
      // 仍不得回传 allow_always。
      const planFixture = await setupFixture({
        brokerHandler: () => ({ decision: "allow" }),
        mockConfig: {
          serverVersion: "1.5.30",
          turns: [
            {
              steps: [
                permissionStep({
                  rawInput: { entryId: "x" },
                  title: "Run mcp_zcode-host_zcode_handoff_read_history?",
                  toolCallId: "plan-safe",
                }),
                { text: "Intent permission checks done.", type: "text" },
              ],
            },
          ],
        },
        mode: "plan",
      });
      await planFixture.app.runtime.executeTurn("Exercise Intent mode auto-allow");
      expect(planFixture.permissionRequests).toEqual([]);
      const planLog = await planFixture.mock.readLog();
      expect(permissionResponseOption(planLog, "plan-safe")).toBe("allow_once");
      const buildFixture = await setupFixture({
        brokerHandler: () => ({ decision: "allow" }),
        mockConfig: {
          serverVersion: "1.5.30",
          turns: [
            {
              steps: [
                permissionStep({
                  rawInput: { entryId: "x" },
                  title: "Run mcp_zcode-host_zcode_handoff_read_history?",
                  toolCallId: "build-safe",
                }),
                { text: "Build permission checks done.", type: "text" },
              ],
            },
          ],
        },
        mode: "build",
      });
      await buildFixture.app.runtime.executeTurn("Exercise build mode prompt");
      expect(buildFixture.permissionRequests.map((request) => String(request.toolCallId))).toEqual([
        "build-safe",
      ]);

      // Policy unit checks: exact provenance only, allowlist gated by enabled tools.
      expect(ZCODE_HOST_SAFE_TOOL_NAMES).toContain("zcode_handoff_read_history");
      const directSafe = {
        toolCall: {
          rawInput: { entryId: "x" },
          title: "Run mcp_zcode-host_zcode_handoff_read_history?",
        },
      };
      expect(classifyAntigravityZcodeHostPermission(directSafe)).toMatchObject({
        safe: true,
        source: "direct",
        toolName: "zcode_handoff_read_history",
        verified: true,
      });
      expect(isVerifiedSafeZcodeHostPermission(directSafe)).toBe(true);
      expect(isVerifiedSafeZcodeHostPermission(directSafe, ["zcode_handoff_read_history"])).toBe(
        true,
      );
      expect(
        isVerifiedSafeZcodeHostPermission(directSafe, ["zcode_handoff_read_history_extra"]),
      ).toBe(false);
      expect(shouldAutoAllowZcodeHostPermission(directSafe, "auto")).toBe(true);
      expect(shouldAutoAllowZcodeHostPermission(directSafe, "edit")).toBe(true);
      expect(shouldAutoAllowZcodeHostPermission(directSafe, "plan")).toBe(false);
      expect(shouldAutoAllowZcodeHostPermission(directSafe, "build")).toBe(false);
      for (const spoofed of [
        { toolCall: { rawInput: {}, title: "Run mcp_not-zcode-host_zcode_handoff_read_history?" } },
        { toolCall: { rawInput: {}, title: "Run mcp_zcode-host_unknown_tool?" } },
        { toolCall: { rawInput: {}, title: "Running zcode_handoff_read_history" } },
        {
          toolCall: {
            rawInput: { ServerName: "other", ToolName: "zcode_handoff_read_history" },
            title: "MCP Tool zcode_handoff_read_history",
          },
        },
        {
          toolCall: {
            rawInput: { CommandLine: "echo hi" },
            title: "Run mcp_zcode-host_zcode_handoff_read_history?",
          },
        },
        { toolCall: { rawInput: { ref: "e1" }, title: "Run mcp_zcode-host_zcode_browser_click?" } },
      ]) {
        expect(isVerifiedSafeZcodeHostPermission(spoofed)).toBe(false);
      }
    },
  );
});
