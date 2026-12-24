import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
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
import {
  ANTIGRAVITY_BUILTIN_GUARDRAIL_GROUP_NAME,
  CLAUDE_MEM_HOOK_GROUP_NAME,
  CLAUDE_MEM_MCP_SERVER_NAME,
  classifyAntigravityZcodeHostPermission,
  defaultHandoffHistoryStore,
  isVerifiedSafeZcodeHostPermission,
  normalizeAntigravityCapturedTool,
  resolveAntigravityProfileHooksPath,
  shouldAutoAllowZcodeHostPermission,
  ZCODE_HOST_MCP_MAX_RESPONSE_BYTES,
  ZCODE_HOST_MCP_SERVER_NAME,
  ZCODE_HOST_MEMORY_MAX_RESPONSE_BYTES,
  ZCODE_HOST_MEMORY_TOOL_NAMES,
  ZCODE_HOST_SAFE_TOOL_NAMES,
} from "@zcode/adapters/antigravity";
import {
  SESSION_ENTRY_ANTIGRAVITY_SESSION_BINDINGS,
  createProjectId,
  createSessionId,
  type ExternalTurnPermissionDecision,
  type ExternalTurnPermissionRequest,
  type ModelSelection,
  type PermissionBrokerPort,
  type SessionEvent,
} from "@zcode/contracts";
import { CLAUDE_MEM_MEMORY_PROMPT, isClaudeMemSkippedToolName } from "@zcode/contracts/claude-mem";
import { createClaudeMemService } from "../../../../../packages/services/src/memory/claudeMemService.ts";
import { createZCodeApp } from "../src/app/create-app.js";
import type { ZCodeApp, ZCodeAppOptions } from "../src/app/types.js";
import {
  createMockAcpAgent,
  type MockAcpAgent,
  type MockAcpAgentConfig,
  type MockAcpLogEntry,
  type MockAcpStep,
} from "./helpers/mock-acp-agent.js";

const MODEL_ID = "gemini-3-pro";
const PROFILE_A = "acct-cm04-a";
const PROFILE_B = "acct-cm04-b";
const PROVIDER_A = `antigravity-profile-${PROFILE_A}`;
const PROVIDER_B = `antigravity-profile-${PROFILE_B}`;
const SELECTION_A: ModelSelection = {
  providerId: PROVIDER_A,
  modelId: MODEL_ID,
  options: { reasoningLevel: "high" },
};
const SELECTION_B: ModelSelection = {
  providerId: PROVIDER_B,
  modelId: "gemini-flash",
  options: { reasoningLevel: "medium" },
};
const PLATFORM_SOURCE = "zcode";

interface RecordedRequest {
  readonly method: string;
  readonly pathname: string;
  readonly searchParams: URLSearchParams;
  readonly bodyText: string;
  readonly body: unknown;
}

type WorkerHandler = (request: RecordedRequest, response: ServerResponse) => void | Promise<void>;

interface MockWorker {
  readonly port: number;
  readonly requests: RecordedRequest[];
  setHandler(handler: WorkerHandler): void;
  close(): Promise<void>;
}

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) {
    try {
      await run();
    } catch {
      // cleanup continues
    }
  }
});

async function createRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  cleanup.push(() => rm(root, { force: true, recursive: true }).catch(() => undefined));
  return root;
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
  });
  response.end(text);
}

function sendText(response: ServerResponse, status: number, text: string): void {
  response.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "content-length": Buffer.byteLength(text),
  });
  response.end(text);
}

async function startMockWorker(handler?: WorkerHandler): Promise<MockWorker> {
  const requests: RecordedRequest[] = [];
  let currentHandler = handler;
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });
    req.on("end", () => {
      const method = req.method ?? "GET";
      const url = req.url ?? "/";
      const parsed = new URL(url, "http://127.0.0.1");
      const bodyText = Buffer.concat(chunks).toString("utf8");
      let body: unknown;
      try {
        body = bodyText ? (JSON.parse(bodyText) as unknown) : undefined;
      } catch {
        body = undefined;
      }
      const record: RecordedRequest = {
        body,
        bodyText,
        method,
        pathname: parsed.pathname,
        searchParams: parsed.searchParams,
      };
      requests.push(record);
      if (currentHandler) {
        void Promise.resolve(currentHandler(record, res)).catch(() => {
          if (!res.writableEnded) sendJson(res, 500, { error: "handler_failed" });
        });
        return;
      }
      handleDefaultWorkerRequest(record, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const worker: MockWorker = {
    port,
    requests,
    setHandler(next) {
      currentHandler = next;
    },
    async close() {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
  cleanup.push(() => worker.close());
  return worker;
}

function handleDefaultWorkerRequest(request: RecordedRequest, response: ServerResponse): void {
  switch (request.pathname) {
    case "/api/context/inject":
      sendText(response, 200, "STARTUP_TIMELINE_MARKER recent project memory");
      return;
    case "/api/context/rules":
      sendJson(response, 200, []);
      return;
    case "/api/search":
      sendJson(response, 200, [{ id: 1, title: "Small search hit", text: "small" }]);
      return;
    case "/api/timeline":
      sendJson(response, 200, { observations: [{ id: 1, title: "Timeline hit" }] });
      return;
    case "/api/observations/batch":
      sendJson(response, 200, [{ id: 1, title: "Observation one" }]);
      return;
    case "/api/transcript/segment":
      sendJson(response, 200, [{ id: "seg-1", text: "Transcript segment" }]);
      return;
    case "/api/memory/save":
      sendJson(response, 200, { id: 7, saved: true });
      return;
    case "/api/sessions/init":
      sendJson(response, 200, { ok: true, sessionId: "worker-session" });
      return;
    case "/api/sessions/observations":
      sendJson(response, 200, { ok: true });
      return;
    case "/api/sessions/summarize":
      sendJson(response, 200, { ok: true });
      return;
    default:
      sendJson(response, 404, { error: "not_found" });
  }
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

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

function createProvider(profileId: string, modelIds: readonly string[]) {
  const providerId = `antigravity-profile-${profileId}`;
  return {
    config: new ProviderConfig({
      access: new AntigravityProfileAccessConfig({
        authMethod: "oauth-personal",
        profileId,
      }),
      api: new ProviderApiConfig({
        baseUrl: "https://antigravity.google/acp",
        type: "antigravity-acp",
      }),
      builtinModelIds: [...modelIds],
      enabled: true,
      label: `Antigravity ${profileId}`,
      personalModelIds: [],
      visibility: "visible",
    }),
    models: modelIds.map((modelId) => ({
      config: createAntigravityModelConfig(),
      modelId,
    })),
    providerId,
    providerName: `Antigravity ${profileId}`,
  };
}

function createRegistry(): ProviderRegistry {
  return new ProviderRegistry([
    createProvider(PROFILE_A, [MODEL_ID, "gemini-flash"]),
    createProvider(PROFILE_B, [MODEL_ID, "gemini-flash"]),
  ] as never[]);
}

function createRecordingBroker(
  handler?: (request: ExternalTurnPermissionRequest) => ExternalTurnPermissionDecision,
): {
  port: PermissionBrokerPort;
  requests: ExternalTurnPermissionRequest[];
} {
  const requests: ExternalTurnPermissionRequest[] = [];
  const port: PermissionBrokerPort = {
    requestPermission(request) {
      requests.push(request as ExternalTurnPermissionRequest);
      return Promise.resolve(
        handler ? handler(request as ExternalTurnPermissionRequest) : { decision: "allow" },
      ) as ReturnType<PermissionBrokerPort["requestPermission"]>;
    },
  };
  return { port, requests };
}

interface TestFixture {
  readonly root: string;
  readonly home: string;
  readonly workspace: string;
  readonly zcodeHome: string;
  readonly mock: MockAcpAgent;
  readonly store: Awaited<ReturnType<typeof createSqliteSessionStore>>;
  readonly app: ZCodeApp;
  readonly sessionId: ReturnType<typeof createSessionId>;
  readonly events: SessionEvent[];
  readonly permissionRequests: ExternalTurnPermissionRequest[];
  readonly env: NodeJS.ProcessEnv;
  close(): Promise<void>;
}

async function setupFixture(options: {
  worker?: MockWorker;
  claudeMem?: false | { enabled?: boolean; rulesInjectMode?: "file" | "smart" };
  mockConfig: MockAcpAgentConfig;
  mode?: "plan" | "build" | "edit" | "yolo" | "guarded" | "auto";
  seedBindingsForProfile?: string;
  seedBrokenBindingsForProfile?: string;
  seedSystemPromptAppend?: string;
  seedProfileFiles?: Record<string, Record<string, unknown>>;
  taskType?: "subagent_child" | "workflow_child" | "nested_workflow_child" | "interactive";
  claudeMemEnabledOverride?: boolean;
  buildSystemPromptAppend?: string;
  idleTimeoutMs?: number;
  env?: Record<string, string>;
}): Promise<TestFixture> {
  const root = await createRoot("zcode-antigravity-cm04-");
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  const storageDir = join(root, "storage");
  const zcodeHome = join(root, "zcode-home");
  for (const dir of [home, workspace, storageDir, zcodeHome]) {
    await mkdir(dir, { recursive: true });
  }
  if (options.worker && options.claudeMem !== false) {
    const enabled = options.claudeMem?.enabled !== false;
    await writeJson(join(zcodeHome, "claude-mem", "settings.json"), {
      enabled,
      rulesInjectMode: options.claudeMem?.rulesInjectMode ?? "file",
      workerPort: options.worker.port,
    });
  }
  for (const [profileId, files] of Object.entries(options.seedProfileFiles ?? {})) {
    const profileDir = resolveAntigravityProfileDir(zcodeHome, profileId);
    for (const [relativePath, content] of Object.entries(files)) {
      await writeJson(join(profileDir, relativePath), content);
    }
    await mkdir(profileDir, { recursive: true });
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
  const sessionId = createSessionId("acp-cm04");
  const seedProfile = options.seedBindingsForProfile ?? options.seedBrokenBindingsForProfile;
  if (seedProfile) {
    await store.createSession({
      directory: workspace,
      id: sessionId,
      projectID: createProjectId("ticket-04"),
      slug: "ticket-04",
      title: "Ticket 04",
      version: "test",
    });
    await store.saveSessionEntry({
      data: {
        bindings: {
          [seedProfile]: {
            acpSessionId: "mock-resumed-session",
            ...(options.seedBrokenBindingsForProfile ? { broken: true } : {}),
            ...(options.seedSystemPromptAppend
              ? { systemPromptAppend: options.seedSystemPromptAppend }
              : {}),
            lastUpdatedAt: Date.now(),
          },
        },
        version: 1,
      },
      id: `${sessionId}:antigravity:session_bindings`,
      sessionID: sessionId,
      time: { created: Date.now(), updated: Date.now() },
      touchSession: false,
      type: SESSION_ENTRY_ANTIGRAVITY_SESSION_BINDINGS,
    });
  }
  const broker = createRecordingBroker();
  const events: SessionEvent[] = [];
  const claudeMemEnabled =
    options.claudeMemEnabledOverride ?? Boolean(options.worker && options.claudeMem !== false);
  const app = await createZCodeApp({
    claudeMemEnabled,
    antigravityTurnExecutorOptions: {
      cancelSettleTimeoutMs: 150,
      childWorkDiscoveryGraceMs: 50,
      childWorkPollIntervalMs: 20,
      ...(options.idleTimeoutMs !== undefined ? { idleTimeoutMs: options.idleTimeoutMs } : {}),
      ...(options.buildSystemPromptAppend !== undefined
        ? {
            hooks: {
              buildSystemPromptAppend: () => options.buildSystemPromptAppend,
            },
          }
        : {}),
    } satisfies NonNullable<ZCodeAppOptions["antigravityTurnExecutorOptions"]>,
    env,
    eventSink: {
      onSessionEvent(event) {
        events.push(event);
      },
    },
    permissionBroker: broker.port,
    pluginStorageRoot: join(root, "plugins"),
    providerRegistry: createRegistry(),
    runtimeConfig: {
      compact: { enabled: true },
      mcp: { enabled: false },
      memory: { enabled: false },
      mode: options.mode ?? "build",
      ...(options.taskType ? { taskType: options.taskType } : {}),
      modelSelection: SELECTION_A,
      modelStreaming: "off",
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
    env,
    events,
    home,
    mock,
    permissionRequests: broker.requests,
    root,
    sessionId,
    store,
    workspace,
    zcodeHome,
  };
  cleanup.push(async () => {
    defaultHandoffHistoryStore.clear(fixture.sessionId);
    await fixture.close();
  });
  return fixture;
}

function logEntries(log: readonly MockAcpLogEntry[], type: string): MockAcpLogEntry[] {
  return log.filter((entry) => entry.type === type);
}

function latestMcpServers(log: readonly MockAcpLogEntry[]): Array<Record<string, unknown>> {
  const entry = logEntries(log, "session_new").at(-1) ?? logEntries(log, "session_resume").at(-1);
  const value = entry?.mcpServers;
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

async function rpc(
  entry: Record<string, unknown>,
  method: string,
  params: Record<string, unknown> = {},
): Promise<{ status: number; bodyText: string; json?: JsonRpcResponse }> {
  const response = await fetch(String(entry.url), {
    body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }),
    headers: {
      accept: "application/json, text/event-stream",
      authorization: bearerHeader(entry),
      "content-type": "application/json",
    },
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
}> {
  const response = await rpc(entry, "tools/call", { arguments: args, name });
  return {
    response,
    resultText: response.json?.result?.content?.[0]?.text,
  };
}

async function readPromptTexts(mock: MockAcpAgent): Promise<string[]> {
  const log = await mock.readLog();
  return logEntries(log, "prompt").map((entry) => {
    const params = entry.params as { prompt?: Array<{ text?: string }> } | undefined;
    return params?.prompt?.[0]?.text ?? "";
  });
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 4_000,
  label = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function waitForRequests(
  worker: MockWorker,
  predicate: (request: RecordedRequest) => boolean,
  label = "worker request",
): Promise<void> {
  await waitFor(() => worker.requests.some(predicate), 4_000, label);
}

async function waitForLogEntry(
  mock: MockAcpAgent,
  predicate: (entry: MockAcpLogEntry) => boolean,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await mock.readLog()).some(predicate)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("timed out waiting for mock ACP log entry");
}

function permissionStep(input: {
  toolCallId: string;
  title: string;
  kind?: string;
  rawInput?: Record<string, unknown>;
}): MockAcpStep {
  return {
    kind: input.kind ?? "execute",
    options: [{ kind: "allow_once", name: "Allow once", optionId: "allow_once" }],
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

function captureRequests(worker: MockWorker): RecordedRequest[] {
  return worker.requests.filter((request) => request.pathname.startsWith("/api/sessions/"));
}

async function readProfileBinding(
  fixture: TestFixture,
  profileId: string,
): Promise<Record<string, unknown> | undefined> {
  const entries = await fixture.store.sessionEntries({
    sessionID: fixture.sessionId,
    type: SESSION_ENTRY_ANTIGRAVITY_SESSION_BINDINGS,
  });
  const data = entries.at(-1)?.data as
    | { readonly bindings?: Record<string, Record<string, unknown>> }
    | undefined;
  return data?.bindings?.[profileId];
}

describe("Antigravity ACP direct claude-mem memory integration (Ticket 04)", () => {
  it("normalizes ACP tool names once in the adapter, skips think events and uses the bridge allowlist", () => {
    const observation = (toolName: string, kind = "other") =>
      normalizeAntigravityCapturedTool({
        files: [],
        input: {},
        kind,
        nativeToolName: toolName,
        output: "",
        status: "completed",
        toolCallId: `call-${toolName}`,
      });
    for (const [raw, normalized] of [
      ["read_file", "Read"],
      ["grep_search", "Grep"],
      ["find_by_name", "Glob"],
      ["list_dir", "List"],
      ["replace_file_content", "Edit"],
      ["write_to_file", "Write"],
      ["run_command", "Bash"],
    ] as const) {
      const captured = observation(raw);
      expect(captured?.toolName, raw).toBe(normalized);
      const shouldSkip = ["Read", "Grep", "Glob", "List"].includes(normalized);
      expect(isClaudeMemSkippedToolName(captured!.toolName), raw).toBe(shouldSkip);
    }
    for (const capturedName of ["search_replace", "find_and_replace"]) {
      const captured = observation(capturedName, "edit");
      expect(captured?.toolName, capturedName).toBe(capturedName);
      expect(isClaudeMemSkippedToolName(captured!.toolName), capturedName).toBe(false);
    }
    const memoryTool = observation("memory_search", "other");
    expect(isClaudeMemSkippedToolName(memoryTool!.toolName)).toBe(true);
    expect(observation("think", "think")).toBeUndefined();
  });

  it(
    "1+2: exposes the five memory tools only when enabled with 32 KB record-aware caps while handoff stays at 8 KB",
    { timeout: 90000 },
    async () => {
      let bigSearch = false;
      const worker = await startMockWorker((request, response) => {
        if (request.pathname === "/api/search" && bigSearch) {
          const records = Array.from({ length: 12 }, (_, index) => ({
            id: index + 1,
            narrative: `完整中文记忆记录${index + 1}：${"记忆内容".repeat(260)}`,
            title: `Observation ${index + 1}`,
          }));
          sendJson(response, 200, records);
          return;
        }
        handleDefaultWorkerRequest(request, response);
      });
      const fixture = await setupFixture({
        mockConfig: {
          turns: [
            { steps: [{ text: "Memory tools are ready.", type: "text" }], stopReason: "end_turn" },
          ],
        },
        worker,
      });
      await fixture.app.runtime.executeTurn("Check the exposed memory tools");
      const log = await fixture.mock.readLog();
      const hostEntry = findMcpServer(latestMcpServers(log), ZCODE_HOST_MCP_SERVER_NAME)!;
      const toolNames = await listTools(hostEntry);
      expect(toolNames).toEqual(
        expect.arrayContaining(["zcode_handoff_read_history", ...ZCODE_HOST_MEMORY_TOOL_NAMES]),
      );
      expect(toolNames.filter((name) => name.startsWith("memory_")).sort()).toEqual(
        [...ZCODE_HOST_MEMORY_TOOL_NAMES].sort(),
      );

      // All five memory tools route to their dedicated client endpoints.
      const smallSearch = await callTool(hostEntry, "memory_search", { query: "small" });
      expect(smallSearch.response.json?.error).toBeUndefined();
      expect(smallSearch.resultText).toContain("Small search hit");
      await callTool(hostEntry, "memory_timeline", { anchor: 1 });
      await callTool(hostEntry, "memory_get_observations", { ids: [1, 2] });
      await callTool(hostEntry, "memory_transcript_segment", { observation_id: 1 });
      const saved = await callTool(hostEntry, "memory_save", {
        text: "Durable preference: always run focused tests.",
        title: "Testing preference",
      });
      expect(saved.resultText).toContain("saved");
      const paths = worker.requests.map((request) => request.pathname);
      expect(paths).toEqual(
        expect.arrayContaining([
          "/api/search",
          "/api/timeline",
          "/api/observations/batch",
          "/api/transcript/segment",
          "/api/memory/save",
        ]),
      );
      const saveRequest = worker.requests.find(
        (request) => request.pathname === "/api/memory/save",
      );
      expect(saveRequest?.body).toMatchObject({
        project: "workspace",
        text: "Durable preference: always run focused tests.",
        title: "Testing preference",
      });
      const searchRequest = worker.requests.find(
        (request) =>
          request.pathname === "/api/search" && request.searchParams.get("query") === "small",
      );
      expect(searchRequest?.searchParams.get("project")).toBe("workspace");
      expect(searchRequest?.searchParams.get("platformSource")).toBeNull();
      for (const request of worker.requests.filter((item) =>
        [
          "/api/search",
          "/api/timeline",
          "/api/observations/batch",
          "/api/transcript/segment",
          "/api/memory/save",
        ].includes(item.pathname),
      )) {
        expect(request.searchParams.get("platformSource")).toBeNull();
        if (request.body && typeof request.body === "object") {
          expect((request.body as Record<string, unknown>).platformSource).toBeUndefined();
        }
      }

      // The 32 KB record-aware cap replaces the old 8 KB host cap for memory tools.
      bigSearch = true;
      const big = await callTool(hostEntry, "memory_search", { query: "big" });
      expect(big.response.json?.error).toBeUndefined();
      expect(big.resultText).toBeTruthy();
      const bigBytes = Buffer.byteLength(big.resultText!, "utf8");
      expect(bigBytes).toBeGreaterThan(ZCODE_HOST_MCP_MAX_RESPONSE_BYTES);
      expect(bigBytes).toBeLessThanOrEqual(ZCODE_HOST_MEMORY_MAX_RESPONSE_BYTES);
      expect(big.resultText).toMatch(/\d+ more omitted, narrow query \/ paginate/u);
      const jsonPart = big.resultText!.replace(/\n\n\d+ more omitted[\s\S]*$/u, "");
      const parsed = JSON.parse(jsonPart) as Array<Record<string, unknown>>;
      expect(parsed.length).toBeGreaterThan(0);
      expect(parsed.every((record) => typeof record.narrative === "string")).toBe(true);

      // Handoff readback on the same server keeps its strict 8 KB ceiling.
      const hugeText = "H".repeat(40_000);
      const entryId = "handoff-big";
      defaultHandoffHistoryStore.register(String(fixture.sessionId), [
        {
          id: entryId,
          kind: "dialogue",
          role: "user",
          sequence: 1,
          text: hugeText,
          timestamp: 1,
        },
      ]);
      const handoff = await callTool(hostEntry, "zcode_handoff_read_history", { entryId });
      expect(Buffer.byteLength(handoff.resultText!, "utf8")).toBeLessThanOrEqual(
        ZCODE_HOST_MCP_MAX_RESPONSE_BYTES,
      );
      expect(Buffer.byteLength(handoff.response.bodyText, "utf8")).toBeLessThanOrEqual(
        ZCODE_HOST_MCP_MAX_RESPONSE_BYTES,
      );

      // Disabled/unconfigured claude-mem exposes zero memory_* tools and no # Memory prompt.
      const disabledFixture = await setupFixture({
        claudeMem: false,
        mockConfig: {
          turns: [{ steps: [{ text: "No memory tools.", type: "text" }], stopReason: "end_turn" }],
        },
      });
      await disabledFixture.app.runtime.executeTurn("Run without memory tools");
      const disabledLog = await disabledFixture.mock.readLog();
      const disabledHost = findMcpServer(
        latestMcpServers(disabledLog),
        ZCODE_HOST_MCP_SERVER_NAME,
      )!;
      const disabledTools = await listTools(disabledHost);
      expect(disabledTools.filter((name) => name.startsWith("memory_"))).toEqual([]);
      const disabledAppend = String(
        logEntries(disabledLog, "session_new").at(-1)?.systemPromptAppend ?? "",
      );
      expect(disabledAppend).toContain("# Zeno Host Environment");
      expect(disabledAppend).not.toContain("# Memory");
      expect(disabledAppend).not.toContain("memory_search");
    },
  );

  it(
    "3: verifies memory tool provenance auto-approval and rejects spoofed servers",
    { timeout: 90000 },
    async () => {
      const fixture = await setupFixture({
        claudeMem: { enabled: true },
        mockConfig: {
          turns: [
            {
              steps: [
                permissionStep({
                  rawInput: { query: "history" },
                  title: "Run mcp_zcode-host_memory_search?",
                  toolCallId: "mem-safe-direct",
                }),
                permissionStep({
                  rawInput: {
                    Arguments: { ids: [1] },
                    ServerName: "zcode-host",
                    ToolName: "memory_get_observations",
                  },
                  title: "MCP Tool memory_get_observations",
                  toolCallId: "mem-safe-proxied",
                }),
                permissionStep({
                  rawInput: {},
                  title: "Run mcp_not-zcode-host_memory_save?",
                  toolCallId: "mem-spoof-direct",
                }),
                permissionStep({
                  rawInput: {
                    Arguments: { text: "x" },
                    ServerName: "other",
                    ToolName: "memory_save",
                  },
                  title: "MCP Tool memory_save",
                  toolCallId: "mem-spoof-proxied",
                }),
                { text: "Permission classification complete.", type: "text" },
              ],
            },
          ],
        },
        mode: "auto",
        worker: await startMockWorker(),
      });
      await fixture.app.runtime.executeTurn("Check memory tool permissions");
      const log = await fixture.mock.readLog();
      expect(permissionResponseOption(log, "mem-safe-direct")).toBe("allow_once");
      expect(permissionResponseOption(log, "mem-safe-proxied")).toBe("allow_once");
      const prompted = fixture.permissionRequests.map((request) => String(request.toolCallId));
      expect(prompted).toEqual(expect.arrayContaining(["mem-spoof-direct", "mem-spoof-proxied"]));
      expect(prompted).not.toContain("mem-safe-direct");
      expect(prompted).not.toContain("mem-safe-proxied");

      expect(ZCODE_HOST_SAFE_TOOL_NAMES).toEqual(
        expect.arrayContaining([...ZCODE_HOST_MEMORY_TOOL_NAMES]),
      );
      for (const toolName of ZCODE_HOST_MEMORY_TOOL_NAMES) {
        const direct = {
          toolCall: {
            rawInput: {},
            title: `Run mcp_zcode-host_${toolName}?`,
          },
        };
        expect(classifyAntigravityZcodeHostPermission(direct)).toMatchObject({
          safe: true,
          source: "direct",
          toolName,
          verified: true,
        });
        expect(isVerifiedSafeZcodeHostPermission(direct, [...ZCODE_HOST_MEMORY_TOOL_NAMES])).toBe(
          true,
        );
        expect(isVerifiedSafeZcodeHostPermission(direct, ["zcode_handoff_read_history"])).toBe(
          false,
        );
        expect(shouldAutoAllowZcodeHostPermission(direct, "edit")).toBe(true);
        expect(shouldAutoAllowZcodeHostPermission(direct, "build")).toBe(false);
        for (const spoofed of [
          {
            toolCall: {
              rawInput: {},
              title: `Run mcp_not-zcode-host_${toolName}?`,
            },
          },
          {
            toolCall: {
              rawInput: { ServerName: "other", ToolName: toolName },
              title: `MCP Tool ${toolName}`,
            },
          },
          {
            toolCall: {
              rawInput: { CommandLine: "echo hi" },
              title: `Run mcp_zcode-host_${toolName}?`,
            },
          },
        ]) {
          expect(isVerifiedSafeZcodeHostPermission(spoofed)).toBe(false);
        }
      }
    },
  );

  it(
    "4: injects # Memory and startup timeline on session/new only; session/resume keeps cache-safe and never re-injects",
    { timeout: 120000 },
    async () => {
      const worker = await startMockWorker();
      const newFixture = await setupFixture({
        mockConfig: {
          turns: [
            {
              steps: [{ text: "Timeline received on new session.", type: "text" }],
              stopReason: "end_turn",
            },
          ],
        },
        worker,
      });
      await newFixture.app.runtime.executeTurn("Start a brand new session");
      const newLog = await newFixture.mock.readLog();
      const sessionNew = logEntries(newLog, "session_new").at(-1)!;
      const append = String(sessionNew.systemPromptAppend ?? "");
      expect(append).toContain("# Zeno Host Environment");
      expect(append).toContain("# Memory");
      expect(append).toContain("memory_search");
      expect(append).toContain("memory_get_observations");
      expect(append).toContain("STARTUP_TIMELINE_MARKER");
      const injectRequests = worker.requests.filter(
        (request) => request.pathname === "/api/context/inject",
      );
      expect(injectRequests).toHaveLength(1);
      expect(injectRequests[0]?.searchParams.get("project")).toBe("workspace");
      expect(injectRequests[0]?.searchParams.get("platformSource")).toBe(PLATFORM_SOURCE);
      expect(injectRequests[0]?.searchParams.get("sessionId")).toBe(String(newFixture.sessionId));
      const newBinding = await readProfileBinding(newFixture, PROFILE_A);
      expect(newBinding?.systemPromptAppend).toBe(append);

      // Rebuilding a ZCode session after compaction (broken binding -> session/new) fetches a fresh timeline.
      const rebuildFixture = await setupFixture({
        mockConfig: {
          turns: [
            {
              steps: [{ text: "Rebuilt timeline received.", type: "text" }],
              stopReason: "end_turn",
            },
          ],
        },
        seedBrokenBindingsForProfile: PROFILE_A,
        worker,
      });
      const injectsBeforeRebuild = worker.requests.filter(
        (request) => request.pathname === "/api/context/inject",
      ).length;
      await rebuildFixture.app.runtime.executeTurn("Rebuild after compaction marker");
      const rebuildLog = await rebuildFixture.mock.readLog();
      expect(logEntries(rebuildLog, "session_new")).toHaveLength(1);
      expect(logEntries(rebuildLog, "session_resume")).toHaveLength(0);
      expect(
        String(logEntries(rebuildLog, "session_new").at(-1)?.systemPromptAppend ?? ""),
      ).toContain("STARTUP_TIMELINE_MARKER");
      const rebuildAppend = String(
        logEntries(rebuildLog, "session_new").at(-1)?.systemPromptAppend ?? "",
      );
      const rebuildBinding = await readProfileBinding(rebuildFixture, PROFILE_A);
      expect(rebuildBinding?.systemPromptAppend).toBe(rebuildAppend);
      expect(
        worker.requests.filter((request) => request.pathname === "/api/context/inject").length,
      ).toBe(injectsBeforeRebuild + 1);

      // session/resume: seeded binding resumes existing ACP session; no inject request, no timeline.
      const resumeWorker = await startMockWorker((request, response) => {
        if (request.pathname === "/api/context/inject") {
          sendText(response, 200, "RESUME_MUST_NOT_SEE_TIMELINE");
          return;
        }
        handleDefaultWorkerRequest(request, response);
      });
      const resumeFixture = await setupFixture({
        mockConfig: {
          turns: [
            {
              steps: [{ text: "Resume keeps the cached prefix.", type: "text" }],
              stopReason: "end_turn",
            },
          ],
        },
        seedBindingsForProfile: PROFILE_A,
        worker: resumeWorker,
      });
      await resumeFixture.app.runtime.executeTurn("Resume existing session");
      const resumeLog = await resumeFixture.mock.readLog();
      expect(logEntries(resumeLog, "session_resume")).toHaveLength(1);
      const resumeEntry = logEntries(resumeLog, "session_resume")[0]!;
      const resumeAppend = String(resumeEntry.systemPromptAppend ?? "");
      expect(resumeAppend).toContain("# Zeno Host Environment");
      expect(resumeAppend).toContain("# Memory");
      expect(resumeAppend).not.toContain("RESUME_MUST_NOT_SEE_TIMELINE");
      expect(resumeAppend).not.toContain("STARTUP_TIMELINE_MARKER");
      expect(
        resumeWorker.requests.filter((request) => request.pathname === "/api/context/inject"),
      ).toHaveLength(0);
    },
  );

  it(
    "5: captures normalized edit/command observations and final reply without thinking, read-only, subagent, private, short or cancelled turns",
    { timeout: 120000 },
    async () => {
      const worker = await startMockWorker();
      const fixture = await setupFixture({
        mockConfig: {
          turns: [
            {
              steps: [
                { text: "SECRET_RAW_THINKING_SHOULD_NEVER_BE_CAPTURED", type: "thought" },
                {
                  kind: "read",
                  rawInput: { path: "src/read-only.ts" },
                  status: "completed",
                  title: "read_file",
                  toolCallId: "read-1",
                  type: "tool_call",
                },
                {
                  kind: "edit",
                  rawInput: { path: "src/a.ts", content: "updated content" },
                  status: "in_progress",
                  title: "edit_file",
                  toolCallId: "edit-1",
                  type: "tool_call",
                },
                {
                  rawOutput: "E".repeat(30_000),
                  status: "completed",
                  toolCallId: "edit-1",
                  type: "tool_update",
                },
                {
                  kind: "execute",
                  rawInput: { CommandLine: "npm test -- --run" },
                  status: "in_progress",
                  title: "run_command",
                  toolCallId: "cmd-1",
                  type: "tool_call",
                },
                {
                  rawOutput: { exitCode: 0, output: "all tests passed" },
                  status: "completed",
                  toolCallId: "cmd-1",
                  type: "tool_update",
                },
                {
                  kind: "search",
                  rawInput: { query: "needle" },
                  status: "completed",
                  title: "grep_search",
                  toolCallId: "grep-1",
                  type: "tool_call",
                },
                {
                  kind: "other",
                  rawInput: { Pattern: "*.ts" },
                  status: "completed",
                  title: "find_by_name",
                  toolCallId: "find-1",
                  type: "tool_call",
                },
                {
                  kind: "other",
                  rawInput: { DirectoryPath: "src" },
                  status: "completed",
                  title: "list_dir",
                  toolCallId: "list-1",
                  type: "tool_call",
                },
                {
                  kind: "other",
                  rawInput: { Prompt: "Inspect child work", TypeName: "research" },
                  status: "completed",
                  title: "invoke_subagent",
                  toolCallId: "sub-1",
                  type: "tool_call",
                },
                { text: "Updated src/a.ts and verified the unit tests pass.", type: "text" },
              ],
              stopReason: "end_turn",
            },
            {
              promptIncludes: "PRIVATE_TURN_MARKER",
              steps: [{ text: "Private reply that must not be captured.", type: "text" }],
              stopReason: "end_turn",
            },
            {
              promptIncludes: "hi there",
              steps: [{ text: "Short reply also not summarized.", type: "text" }],
              stopReason: "end_turn",
            },
            {
              promptIncludes: "CANCELLED_TURN_MARKER",
              steps: [
                {
                  kind: "edit",
                  rawInput: { path: "src/cancelled.ts" },
                  status: "completed",
                  title: "edit_file",
                  toolCallId: "cancel-edit-1",
                  type: "tool_call",
                },
                { type: "delay", ms: 5000 },
                { text: "Cancelled reply should never appear.", type: "text" },
              ],
              stopReason: "end_turn",
            },
          ],
        },
        worker,
      });
      await fixture.app.runtime.executeTurn("Update the source file and run the test suite");
      await waitForRequests(
        worker,
        (request) => request.pathname === "/api/sessions/summarize",
        "summarize capture",
      );
      await waitFor(
        () =>
          captureRequests(worker).filter(
            (request) => request.pathname === "/api/sessions/observations",
          ).length === 2 &&
          captureRequests(worker).some((request) => request.pathname === "/api/sessions/init"),
        4_000,
        "all capture requests",
      );
      const sessionRequests = captureRequests(worker);
      const init = sessionRequests.find((request) => request.pathname === "/api/sessions/init");
      expect(init?.body).toMatchObject({
        contentSessionId: String(fixture.sessionId),
        platformSource: PLATFORM_SOURCE,
        project: "workspace",
        prompt: "Update the source file and run the test suite",
      });
      const observations = sessionRequests.filter(
        (request) => request.pathname === "/api/sessions/observations",
      );
      expect(observations).toHaveLength(2);
      const editObservation = observations.find((request) => {
        const body = request.body as Record<string, unknown>;
        return body.tool_name === "Edit";
      });
      expect(editObservation?.body).toMatchObject({
        contentSessionId: String(fixture.sessionId),
        native_tool_name: "edit_file",
        platformSource: PLATFORM_SOURCE,
        tool_name: "Edit",
      });
      expect(
        (editObservation?.body as { tool_input?: Record<string, unknown> })?.tool_input,
      ).toMatchObject({
        path: "src/a.ts",
      });
      const editResponse = String(
        (editObservation?.body as { tool_response?: unknown })?.tool_response ?? "",
      );
      expect(editResponse.length).toBeLessThanOrEqual(16_000);
      const commandObservation = observations.find((request) => {
        const body = request.body as Record<string, unknown>;
        return body.tool_name === "Bash";
      });
      expect(commandObservation?.body).toMatchObject({
        native_tool_name: "run_command",
        platformSource: PLATFORM_SOURCE,
        tool_name: "Bash",
      });
      expect(
        (commandObservation?.body as { tool_input?: Record<string, unknown> })?.tool_input,
      ).toMatchObject({
        CommandLine: "npm test -- --run",
      });
      expect(JSON.stringify(observations.map((request) => request.body))).not.toContain(
        "read-only.ts",
      );
      expect(JSON.stringify(observations.map((request) => request.body))).not.toContain(
        "invoke_subagent",
      );
      const summarize = sessionRequests.find(
        (request) => request.pathname === "/api/sessions/summarize",
      );
      expect(summarize?.body).toMatchObject({
        contentSessionId: String(fixture.sessionId),
        last_assistant_message: "Updated src/a.ts and verified the unit tests pass.",
        observedModel: MODEL_ID,
        platformSource: PLATFORM_SOURCE,
      });
      expect(JSON.stringify(summarize?.body)).not.toContain("SECRET_RAW_THINKING");

      // Private turn: zero capture requests for that turn.
      const beforePrivate = captureRequests(worker).length;
      await fixture.app.runtime.executeTurn(
        "<private>PRIVATE_TURN_MARKER do not store this conversation</private>",
      );
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(captureRequests(worker).length).toBe(beforePrivate);

      // Short prompt turn: no summarize request.
      const beforeShort = captureRequests(worker).filter(
        (request) => request.pathname === "/api/sessions/summarize",
      ).length;
      await fixture.app.runtime.executeTurn("hi there");
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(
        captureRequests(worker).filter((request) => request.pathname === "/api/sessions/summarize")
          .length,
      ).toBe(beforeShort);

      // Cancelled turn: abort before completion; buffered observation is dropped and no summary is sent.
      const beforeCancel = captureRequests(worker).length;
      const controller = new AbortController();
      const pending = fixture.app.runtime.executeTurn(
        "CANCELLED_TURN_MARKER cancel this turn",
        undefined,
        {
          abortSignal: controller.signal,
        },
      );
      await waitForLogEntry(
        fixture.mock,
        (entry) =>
          entry.type === "prompt" && JSON.stringify(entry.params).includes("CANCELLED_TURN_MARKER"),
      );
      controller.abort();
      await expect(pending).rejects.toThrow();
      await new Promise((resolve) => setTimeout(resolve, 150));
      const afterCancel = captureRequests(worker).slice(beforeCancel);
      expect(
        afterCancel.filter((request) => request.pathname === "/api/sessions/summarize"),
      ).toEqual([]);
      expect(
        afterCancel.filter((request) => request.pathname === "/api/sessions/observations"),
      ).toEqual([]);
    },
  );

  it(
    "6: smart rules inject once per session with previous-turn files while file mode sends zero requests and leaves the prompt byte-identical",
    { timeout: 120000 },
    async () => {
      const smartWorker = await startMockWorker((request, response) => {
        if (request.pathname === "/api/context/rules") {
          sendJson(response, 200, [
            { id: "rule-tabs", markdown: "Always use tabs for indentation in this project." },
          ]);
          return;
        }
        handleDefaultWorkerRequest(request, response);
      });
      const smartFixture = await setupFixture({
        claudeMem: { enabled: true, rulesInjectMode: "smart" },
        mockConfig: {
          turns: [
            {
              promptIncludes: "SMART_FIRST_TURN",
              steps: [
                {
                  kind: "edit",
                  rawInput: { path: "src/smart.ts" },
                  status: "completed",
                  title: "edit_file",
                  toolCallId: "smart-edit-1",
                  type: "tool_call",
                },
                { text: "First smart turn updated the file.", type: "text" },
              ],
              stopReason: "end_turn",
            },
            {
              promptIncludes: "SMART_SECOND_TURN",
              steps: [{ text: "Second smart turn finished normally.", type: "text" }],
              stopReason: "end_turn",
            },
          ],
        },
        worker: smartWorker,
      });
      await smartFixture.app.runtime.executeTurn("SMART_FIRST_TURN update the file please");
      await smartFixture.app.runtime.executeTurn("SMART_SECOND_TURN check the rules again");
      const smartPrompts = await readPromptTexts(smartFixture.mock);
      expect(smartPrompts).toHaveLength(2);
      expect(smartPrompts[0]).toContain("<system-reminder>");
      expect(smartPrompts[0]).toContain("Always use tabs for indentation");
      expect(smartPrompts[0]).toContain("SMART_FIRST_TURN update the file please");
      expect(smartPrompts[1]).not.toContain("<system-reminder>");
      expect(smartPrompts[1]).not.toContain("Always use tabs for indentation");
      expect(smartPrompts[1]).toContain("SMART_SECOND_TURN check the rules again");
      const ruleRequests = smartWorker.requests.filter(
        (request) => request.pathname === "/api/context/rules",
      );
      expect(ruleRequests).toHaveLength(2);
      expect(ruleRequests[0]?.body).toMatchObject({
        platformSource: PLATFORM_SOURCE,
        project: "workspace",
        q: "SMART_FIRST_TURN update the file please",
        sessionId: String(smartFixture.sessionId),
      });
      expect(ruleRequests[0]?.body).not.toHaveProperty("files");
      expect(ruleRequests[1]?.body).toMatchObject({
        files: ["src/smart.ts"],
        q: "SMART_SECOND_TURN check the rules again",
        sessionId: String(smartFixture.sessionId),
      });

      const fileWorker = await startMockWorker();
      const fileFixture = await setupFixture({
        claudeMem: { enabled: true, rulesInjectMode: "file" },
        mockConfig: {
          turns: [
            {
              steps: [{ text: "File mode turn finished normally.", type: "text" }],
              stopReason: "end_turn",
            },
          ],
        },
        worker: fileWorker,
      });
      await fileFixture.app.runtime.executeTurn("File mode prompt stays byte identical");
      const filePrompts = await readPromptTexts(fileFixture.mock);
      expect(filePrompts).toHaveLength(1);
      expect(filePrompts[0]).toBe("File mode prompt stays byte identical");
      expect(
        fileWorker.requests.filter((request) => request.pathname === "/api/context/rules"),
      ).toHaveLength(0);
    },
  );

  it(
    "7: Account A -> Account B turns share one ZCode sessionId/project timeline with per-turn observedModel",
    { timeout: 120000 },
    async () => {
      const worker = await startMockWorker();
      const fixture = await setupFixture({
        mockConfig: {
          turns: [
            {
              promptIncludes: "ACCOUNT_A_TURN",
              steps: [
                {
                  kind: "edit",
                  rawInput: { path: "src/account-a.ts" },
                  status: "completed",
                  title: "edit_file",
                  toolCallId: "a-edit",
                  type: "tool_call",
                },
                { text: "Account A updated its file and finished.", type: "text" },
              ],
              stopReason: "end_turn",
            },
            {
              promptIncludes: "ACCOUNT_B_TURN",
              steps: [
                {
                  kind: "edit",
                  rawInput: { path: "src/account-b.ts" },
                  status: "completed",
                  title: "write_file",
                  toolCallId: "b-write",
                  type: "tool_call",
                },
                { text: "Account B wrote its file and finished.", type: "text" },
              ],
              stopReason: "end_turn",
            },
          ],
        },
        worker,
      });
      await fixture.app.runtime.executeTurn("ACCOUNT_A_TURN update the first file");
      await waitForRequests(
        worker,
        (request) => request.pathname === "/api/sessions/summarize",
        "first summarize",
      );
      fixture.app.runtime.setSessionModelSelection(SELECTION_B);
      await fixture.app.runtime.executeTurn("ACCOUNT_B_TURN update the second file");
      await waitFor(
        () =>
          worker.requests.filter((request) => request.pathname === "/api/sessions/summarize")
            .length >= 2 &&
          worker.requests.filter((request) => request.pathname === "/api/sessions/observations")
            .length >= 2 &&
          worker.requests.filter((request) => request.pathname === "/api/sessions/init").length >=
            2,
        4_000,
        "both accounts capture",
      );
      const sessions = captureRequests(worker);
      expect(
        sessions.every(
          (request) =>
            (request.body as Record<string, unknown>).contentSessionId ===
            String(fixture.sessionId),
        ),
      ).toBe(true);
      expect(
        sessions.every(
          (request) => (request.body as Record<string, unknown>).platformSource === PLATFORM_SOURCE,
        ),
      ).toBe(true);
      const inits = sessions.filter((request) => request.pathname === "/api/sessions/init");
      expect(inits.map((request) => (request.body as Record<string, unknown>).project)).toEqual([
        "workspace",
        "workspace",
      ]);
      const observations = sessions.filter(
        (request) => request.pathname === "/api/sessions/observations",
      );
      expect(
        observations.map((request) => (request.body as Record<string, unknown>).tool_name),
      ).toEqual(["Edit", "Write"]);
      const summaries = sessions.filter(
        (request) => request.pathname === "/api/sessions/summarize",
      );
      expect(
        summaries.map((request) => (request.body as Record<string, unknown>).observedModel),
      ).toEqual([MODEL_ID, "gemini-flash"]);
      // Account switches create independent ACP sessions but keep the same ZCode memory timeline.
      const log = await fixture.mock.readLog();
      expect(logEntries(log, "session_new")).toHaveLength(2);
    },
  );

  it(
    "4b: session/resume sends the exact stored session/new append bytes even after the worker timeline changes",
    { timeout: 90000 },
    async () => {
      const originalAppend = [
        "# Zeno Host Environment",
        "",
        "## Dynamic environment context",
        "- Workspace root: /original/workspace",
        "",
        "# Memory",
        "",
        "ORIGINAL_TIMELINE_V1_BYTES",
        "",
        "CUSTOM_RESUME_APPEND_SENTINEL",
      ].join("\n");
      const resumeWorker = await startMockWorker((request, response) => {
        if (request.pathname === "/api/context/inject") {
          sendText(response, 200, "CHANGED_TIMELINE_V2_MUST_NOT_BE_FETCHED");
          return;
        }
        handleDefaultWorkerRequest(request, response);
      });
      const resumeFixture = await setupFixture({
        buildSystemPromptAppend: "CUSTOM_RESUME_APPEND_SENTINEL",
        mockConfig: {
          turns: [
            {
              steps: [{ text: "Resume with stored append.", type: "text" }],
              stopReason: "end_turn",
            },
          ],
        },
        seedBindingsForProfile: PROFILE_A,
        seedSystemPromptAppend: originalAppend,
        worker: resumeWorker,
      });
      await resumeFixture.app.runtime.executeTurn("Resume the existing ACP session");
      const resumeLog = await resumeFixture.mock.readLog();
      expect(logEntries(resumeLog, "session_new")).toHaveLength(0);
      expect(logEntries(resumeLog, "session_resume")).toHaveLength(1);
      const resumeAppend = String(
        logEntries(resumeLog, "session_resume")[0]?.systemPromptAppend ?? "",
      );
      expect(resumeAppend).toBe(originalAppend);
      expect(resumeAppend).toContain("ORIGINAL_TIMELINE_V1_BYTES");
      expect(resumeAppend).not.toContain("CHANGED_TIMELINE_V2");
      expect(resumeAppend.split("CUSTOM_RESUME_APPEND_SENTINEL")).toHaveLength(2);
      expect(
        resumeWorker.requests.filter((request) => request.pathname === "/api/context/inject"),
      ).toHaveLength(0);
      const binding = await readProfileBinding(resumeFixture, PROFILE_A);
      expect(binding?.systemPromptAppend).toBe(originalAppend);
    },
  );

  it(
    "9: subagent task types get zero memory surface, and disabling claude-mem mid-session short-circuits mounted tools",
    { timeout: 90000 },
    async () => {
      const subagentWorker = await startMockWorker();
      const subagentFixture = await setupFixture({
        claudeMemEnabledOverride: true,
        idleTimeoutMs: 40,
        mockConfig: {
          turns: [
            { steps: [{ text: "Subagent turn done.", type: "text" }], stopReason: "end_turn" },
          ],
        },
        taskType: "subagent_child",
        worker: subagentWorker,
      });
      await subagentFixture.app.runtime.executeTurn("Run as a subagent without memory surfaces");
      const subagentLog = await subagentFixture.mock.readLog();
      const hostEntry = findMcpServer(latestMcpServers(subagentLog), ZCODE_HOST_MCP_SERVER_NAME)!;
      const tools = await listTools(hostEntry);
      expect(tools.filter((name) => name.startsWith("memory_"))).toEqual([]);
      const append = String(
        logEntries(subagentLog, "session_new").at(-1)?.systemPromptAppend ?? "",
      );
      expect(append).not.toContain("# Memory");
      expect(append).not.toContain("memory_search");
      expect(
        subagentWorker.requests.filter((request) => request.pathname === "/api/context/inject"),
      ).toHaveLength(0);
      // 门控关闭的子代理会话：idle closeSession 与 runtime dispose 都不得发送任何记忆请求（含 session-end）。
      await new Promise((resolve) => setTimeout(resolve, 180));
      await subagentFixture.close();
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(captureRequests(subagentWorker)).toEqual([]);
      expect(
        subagentWorker.requests.filter(
          (request) => request.pathname === "/api/sessions/session-end",
        ),
      ).toEqual([]);

      const worker = await startMockWorker();
      const fixture = await setupFixture({
        mockConfig: {
          turns: [
            { steps: [{ text: "Memory enabled turn.", type: "text" }], stopReason: "end_turn" },
            { steps: [{ text: "Memory disabled turn.", type: "text" }], stopReason: "end_turn" },
          ],
        },
        worker,
      });
      await fixture.app.runtime.executeTurn("First turn mounts memory tools");
      const log = await fixture.mock.readLog();
      const entry = findMcpServer(latestMcpServers(log), ZCODE_HOST_MCP_SERVER_NAME)!;
      const first = await callTool(entry, "memory_search", { query: "small" });
      expect(first.resultText).toContain("Small search hit");

      await writeJson(join(fixture.zcodeHome, "claude-mem", "settings.json"), {
        enabled: false,
        rulesInjectMode: "file",
        workerPort: worker.port,
      });
      const searchCountBefore = worker.requests.filter(
        (request) => request.pathname === "/api/search",
      ).length;
      const disabled = await callTool(entry, "memory_search", { query: "after-disable" });
      expect(disabled.response.json?.error).toBeUndefined();
      expect(disabled.resultText).toContain("claude-mem is disabled");
      expect(worker.requests.filter((request) => request.pathname === "/api/search").length).toBe(
        searchCountBefore,
      );
    },
  );

  it(
    "10: closing the ZCode session sends fire-and-forget session-end once with zcode platform source",
    { timeout: 90000 },
    async () => {
      const worker = await startMockWorker();
      const fixture = await setupFixture({
        mockConfig: {
          turns: [
            { steps: [{ text: "Session end turn done.", type: "text" }], stopReason: "end_turn" },
          ],
        },
        worker,
      });
      await fixture.app.runtime.executeTurn("Prepare a session that will be closed");
      await waitForRequests(
        worker,
        (request) => request.pathname === "/api/sessions/summarize",
        "summarize before close",
      );
      await fixture.close();
      await waitForRequests(
        worker,
        (request) => request.pathname === "/api/sessions/session-end",
        "session-end on close",
      );
      const ends = worker.requests.filter(
        (request) => request.pathname === "/api/sessions/session-end",
      );
      expect(ends).toHaveLength(1);
      expect(ends[0]?.body).toMatchObject({
        contentSessionId: String(fixture.sessionId),
        platformSource: PLATFORM_SOURCE,
      });
    },
  );

  it(
    "11: idle closeSession sends session-end once for a gated ZCode session",
    { timeout: 90000 },
    async () => {
      const worker = await startMockWorker();
      const fixture = await setupFixture({
        idleTimeoutMs: 60,
        mockConfig: {
          turns: [
            {
              steps: [{ text: "Session will be closed after idle.", type: "text" }],
              stopReason: "end_turn",
            },
          ],
        },
        worker,
      });
      await fixture.app.runtime.executeTurn("Prepare a session closed by idle eviction");
      await waitForRequests(
        worker,
        (request) => request.pathname === "/api/sessions/session-end",
        "session-end on closeSession",
      );
      await new Promise((resolve) => setTimeout(resolve, 120));
      const ends = worker.requests.filter(
        (request) => request.pathname === "/api/sessions/session-end",
      );
      expect(ends).toHaveLength(1);
      expect(ends[0]?.body).toMatchObject({
        contentSessionId: String(fixture.sessionId),
        platformSource: PLATFORM_SOURCE,
      });
      await fixture.close();
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(
        worker.requests.filter((request) => request.pathname === "/api/sessions/session-end"),
      ).toHaveLength(1);
    },
  );

  it(
    "8: profile startup removes legacy claude-mem hooks and mcp_config entries without writing new ones or touching unrelated groups",
    { timeout: 90000 },
    async () => {
      const profileDir = (zcodeHome: string) => resolveAntigravityProfileDir(zcodeHome, PROFILE_A);
      const worker = await startMockWorker();
      // Seed legacy entries in the isolated profile before Antigravity starts.
      const fixture = await setupFixture({
        claudeMem: { enabled: true },
        mockConfig: {
          turns: [
            {
              steps: [{ text: "Profile cleanup complete.", type: "text" }],
              stopReason: "end_turn",
            },
          ],
        },
        seedProfileFiles: {
          [PROFILE_A]: {},
        },
        worker,
      });
      const profile = profileDir(fixture.zcodeHome);
      const legacyHooks = {
        [CLAUDE_MEM_HOOK_GROUP_NAME]: {
          enabled: true,
          PreToolUse: [{ hooks: [{ command: "claude-mem hook" }], matcher: "*" }],
        },
        "user-plugin-group": { enabled: true, PreToolUse: [] },
      };
      const hooksPath = resolveAntigravityProfileHooksPath(profile);
      await writeJson(hooksPath, legacyHooks);
      await writeJson(join(profile, "config", "mcp_config.json"), {
        mcpServers: {
          [CLAUDE_MEM_MCP_SERVER_NAME]: {
            args: ["/opt/claude-mem/plugin/scripts/mcp-server.js", "--mode", "antigravity-cli"],
            command: "bun",
          },
          "keep-mcp": { command: "node", args: ["keep.js"] },
        },
      });
      await fixture.app.runtime.executeTurn("Start profile and clean legacy claude-mem entries");
      const groups = JSON.parse(await readFile(hooksPath, "utf8")) as Record<string, unknown>;
      expect(groups).not.toHaveProperty(CLAUDE_MEM_HOOK_GROUP_NAME);
      expect(groups[ANTIGRAVITY_BUILTIN_GUARDRAIL_GROUP_NAME]).toBeTruthy();
      expect(groups["user-plugin-group"]).toEqual({ enabled: true, PreToolUse: [] });
      const mcpConfig = JSON.parse(
        await readFile(join(profile, "config", "mcp_config.json"), "utf8"),
      ) as { mcpServers: Record<string, unknown> };
      expect(mcpConfig.mcpServers[CLAUDE_MEM_MCP_SERVER_NAME]).toBeUndefined();
      expect(mcpConfig.mcpServers["keep-mcp"]).toEqual({ args: ["keep.js"], command: "node" });
      const serialized = `${JSON.stringify(groups)}\n${JSON.stringify(mcpConfig)}`;
      expect(serialized).not.toContain(CLAUDE_MEM_MCP_SERVER_NAME);
      expect(serialized).not.toContain('"claude-mem"');
    },
  );
});

describe("Antigravity claude-mem shared prompt and uninstall contract (Ticket 01)", () => {
  it("aligns the five zcode-host memory tool names with the shared native prompt", () => {
    expect([...ZCODE_HOST_MEMORY_TOOL_NAMES]).toEqual([
      "memory_search",
      "memory_timeline",
      "memory_get_observations",
      "memory_transcript_segment",
      "memory_save",
    ]);
    for (const toolName of ZCODE_HOST_MEMORY_TOOL_NAMES) {
      expect(CLAUDE_MEM_MEMORY_PROMPT).toContain(`\`${toolName}\``);
    }
  });

  it("supports both retaining and fully deleting claude-mem database files on uninstall", async () => {
    const root = await mkdtemp(join(tmpdir(), "antigravity-claude-mem-uninstall-"));
    try {
      const home = join(root, "home");
      const dataDir = join(root, "data");
      const settingsPath = join(dataDir, "settings.json");
      const dbPath = join(dataDir, "claude-mem.db");
      const pluginDir = join(home, ".zcode", "v2", "claude-mem");
      await mkdir(pluginDir, { recursive: true });
      const seed = async () => {
        await mkdir(dataDir, { recursive: true });
        await writeFile(
          settingsPath,
          JSON.stringify({
            enabled: true,
            providerId: "p",
            modelId: "m",
            apiBaseUrl: "https://example.test/v1",
            apiKey: "k",
            workerPort: 37877,
          }),
          "utf8",
        );
        await writeFile(dbPath, "db", "utf8");
        await writeFile(`${dbPath}-wal`, "wal", "utf8");
        await writeFile(`${dbPath}-shm`, "shm", "utf8");
      };
      const service = createClaudeMemService({
        env: { HOME: home, USERPROFILE: home },
        homeDir: home,
        dataDir,
        settingsPath,
        managedPluginRoot: pluginDir,
        bunBinary: join(home, ".bun", "bin", "bun"),
        bunVersion: "1.4.5",
        fetch: (async () =>
          ({ ok: false, status: 503, text: async () => "" }) as Response) as typeof fetch,
        killProcess: () => undefined,
        isProcessAlive: () => false,
        requestTimeoutMs: 200,
      });

      await seed();
      await service.uninstall({ deleteData: false });
      expect(await readFile(dbPath, "utf8")).toBe("db");
      await expect(readFile(settingsPath, "utf8")).rejects.toThrow();

      await seed();
      await service.uninstall({ deleteData: true });
      await expect(readFile(dbPath, "utf8")).rejects.toThrow();
      await expect(readFile(`${dbPath}-wal`, "utf8")).rejects.toThrow();
      await expect(readFile(`${dbPath}-shm`, "utf8")).rejects.toThrow();
    } finally {
      await rm(root, { force: true, recursive: true }).catch(() => undefined);
    }
  });
});
