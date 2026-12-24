import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join, normalize, relative, resolve } from "node:path";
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
  ANTIGRAVITY_INCOMPATIBLE_BUILTIN_SKILL_EXCLUDES,
  ANTIGRAVITY_WRAPPED_SKILLS_DIRNAME,
} from "@zcode/adapters/antigravity";
import type {
  McpPort,
  McpServerStatus,
  ModelSelection,
  PermissionBrokerPort,
  SessionEvent,
} from "@zcode/contracts";
import { CoreErrorType, createSessionId, isCoreError } from "@zcode/contracts";
import { createZCodeApp } from "../src/app/create-app.js";
import type { ZCodeApp, ZCodeAppOptions } from "../src/app/types.js";
import { createWorkspaceMcpTrust } from "../src/workspace-mcp-trust/index.js";
import {
  createMockAcpAgent,
  type MockAcpAgent,
  type MockAcpAgentConfig,
  type MockAcpLogEntry,
} from "./helpers/mock-acp-agent.js";

const MODEL_ID = "gemini-3-pro";
const PROFILE_ID = "acct-sync-07";
const PROVIDER_ID = `antigravity-profile-${PROFILE_ID}`;
const SELECTION: ModelSelection = {
  providerId: PROVIDER_ID,
  modelId: MODEL_ID,
  options: { reasoningLevel: "high" },
};
const DEFAULT_TURN: MockAcpAgentConfig = {
  turns: [{ steps: [{ text: "Sync ok.", type: "text" }], stopReason: "end_turn" }],
};

const roots: string[] = [];
const sessions: SessionFixture[] = [];
const legacyServers: LegacySseMock[] = [];
let counter = 0;

afterEach(async () => {
  for (const session of sessions.splice(0)) {
    try {
      await session.close();
    } catch {
      // cleanup continues
    }
  }
  for (const server of legacyServers.splice(0)) {
    await server.close().catch(() => undefined);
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
}

interface SessionFixture {
  app: ZCodeApp;
  mock: MockAcpAgent;
  store: Awaited<ReturnType<typeof createSqliteSessionStore>>;
  sessionId: ReturnType<typeof createSessionId>;
  events: SessionEvent[];
  close(): Promise<void>;
}

interface OpenSessionOptions {
  mockConfig?: MockAcpAgentConfig;
  env?: Record<string, string>;
  runtimeConfig?: ZCodeAppOptions["runtimeConfig"];
  antigravityTurnExecutorOptions?: ZCodeAppOptions["antigravityTurnExecutorOptions"];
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
  return {
    home,
    pluginStorageRoot,
    profileDir: resolveAntigravityProfileDir(zcodeHome, PROFILE_ID),
    root,
    storageDir,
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

function createFakeMcpPort(): McpPort {
  const status: McpServerStatus = {
    status: "connected",
    toolCount: 0,
    transport: "stdio",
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
    ...options.env,
    ...mock.env,
    ZCODE_HOME: paths.zcodeHome,
    ZCODE_STORAGE_DIR: paths.storageDir,
  } as NodeJS.ProcessEnv;
  const store = await createSqliteSessionStore({
    dbPath: join(paths.root, `sessions-${id}.sqlite`),
  });
  const events: SessionEvent[] = [];
  const broker: PermissionBrokerPort = {
    requestPermission() {
      return Promise.resolve({ decision: "allow" } as never);
    },
  };
  const sessionId = createSessionId(`acp-sync-07-${id}`);
  const app = await createZCodeApp({
    antigravityTurnExecutorOptions: {
      cancelSettleTimeoutMs: 100,
      ...options.antigravityTurnExecutorOptions,
    },
    env,
    eventSink: {
      onSessionEvent(event) {
        events.push(event);
      },
    },
    mcpPort: createFakeMcpPort(),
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
      ...options.runtimeConfig,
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

async function waitForLogEntry(
  mock: MockAcpAgent,
  predicate: (entry: MockAcpLogEntry) => boolean,
  timeoutMs = 8_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await mock.readLog()).some(predicate)) return;
    await sleep(25);
  }
  throw new Error("timed out waiting for mock ACP log entry");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function readJsonFile<T = Record<string, unknown>>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}

async function walkProfile(
  rootDir: string,
): Promise<
  Array<{ path: string; relativePath: string; isSymlink: boolean; isDirectory: boolean }>
> {
  const entries: Array<{
    path: string;
    relativePath: string;
    isSymlink: boolean;
    isDirectory: boolean;
  }> = [];
  const queue = [rootDir];
  while (queue.length > 0) {
    const dir = queue.shift()!;
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const info = await lstat(path);
      entries.push({
        isDirectory: info.isDirectory(),
        isSymlink: info.isSymbolicLink(),
        path,
        relativePath: relative(rootDir, path),
      });
      if (info.isDirectory()) queue.push(path);
    }
  }
  return entries;
}

async function readAllProfileText(profileDir: string): Promise<string> {
  const entries = await walkProfile(profileDir);
  const chunks: string[] = [];
  for (const entry of entries) {
    if (entry.isSymlink || entry.isDirectory) continue;
    try {
      chunks.push(await readFile(entry.path, "utf8"));
    } catch {
      // SQLite/binary runtime files are not relevant.
    }
  }
  return chunks.join("\n");
}

function standardSkill(name: string, marker: string): string {
  return `---\nname: ${name}\ndescription: ${marker} skill\n---\n\n# ${name}\n${marker}\n`;
}

async function writePluginManifest(
  pluginRoot: string,
  manifest: Record<string, unknown>,
): Promise<void> {
  await writeTree(pluginRoot, {
    ".zcode-plugin/plugin.json": JSON.stringify(manifest, null, 2),
  });
}

interface LegacySseMock {
  url: string;
  seenHeaders: IncomingMessage["headers"][];
  toolCalls: Array<Record<string, unknown>>;
  getCount(): number;
  readonly endpointSentAt: number | undefined;
  close(): Promise<void>;
}

async function startLegacySseMock(options: { delayMs?: number } = {}): Promise<LegacySseMock> {
  const delayMs = options.delayMs ?? 0;
  const clients = new Set<ServerResponse>();
  const seenHeaders: IncomingMessage["headers"][] = [];
  const toolCalls: Array<Record<string, unknown>> = [];
  let getCount = 0;
  let endpointSentAt: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const server: Server = createServer((request, response) => {
    void (async () => {
      seenHeaders.push(request.headers);
      if (request.method === "GET" && request.url?.startsWith("/sse")) {
        getCount += 1;
        response.writeHead(200, {
          "cache-control": "no-cache",
          connection: "keep-alive",
          "content-type": "text/event-stream",
        });
        response.flushHeaders();
        clients.add(response);
        request.on("close", () => clients.delete(response));
        timer = setTimeout(() => {
          endpointSentAt = Date.now();
          if (!response.destroyed) {
            response.write("event: endpoint\ndata: /messages?sessionId=legacy-session\n\n");
          }
        }, delayMs);
        return;
      }
      if (request.method === "POST" && request.url?.startsWith("/messages")) {
        const chunks: Buffer[] = [];
        for await (const chunk of request) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const message = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          id?: string | number;
          method?: string;
          params?: Record<string, unknown>;
        };
        if (message.id === undefined) {
          response.writeHead(202).end();
          return;
        }
        let result: unknown;
        if (message.method === "initialize") {
          result = {
            capabilities: { tools: {} },
            protocolVersion: "2025-06-18",
            serverInfo: { name: "legacy-mock", version: "1.0.0" },
          };
        } else if (message.method === "tools/list") {
          result = {
            tools: [
              {
                description: "Echo text",
                inputSchema: {
                  properties: { text: { type: "string" } },
                  type: "object",
                },
                name: "echo",
              },
            ],
          };
        } else if (message.method === "tools/call") {
          const args = (message.params?.arguments ?? {}) as { text?: string };
          toolCalls.push(args);
          result = { content: [{ text: `echo:${args.text ?? ""}`, type: "text" }] };
        } else {
          result = {};
        }
        response.writeHead(202).end();
        const event = `event: message\ndata: ${JSON.stringify({
          id: message.id,
          jsonrpc: "2.0",
          result,
        })}\n\n`;
        for (const client of clients) {
          if (!client.destroyed) client.write(event);
        }
        return;
      }
      response.writeHead(404).end();
    })().catch(() => {
      if (!response.writableEnded) response.writeHead(500).end();
    });
  });
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolvePromise());
  });
  const address = server.address() as AddressInfo;
  let closed = false;
  const mock: LegacySseMock = {
    get endpointSentAt() {
      return endpointSentAt;
    },
    getCount: () => getCount,
    seenHeaders,
    toolCalls,
    url: `http://127.0.0.1:${address.port}/sse`,
    async close() {
      if (closed) return;
      closed = true;
      if (timer) clearTimeout(timer);
      for (const client of clients) client.destroy();
      clients.clear();
      await new Promise<void>((resolvePromise) => {
        server.close(() => resolvePromise());
        server.closeAllConnections?.();
      }).catch(() => undefined);
    },
  };
  legacyServers.push(mock);
  return mock;
}

describe("Antigravity ZCode skills, commands, plugin agents and plain MCP sync (Ticket 07)", () => {
  it(
    "1: writes declarative skills.json without copies/symlinks, hides built-ins and wraps frontmatter-less skills/commands",
    { timeout: 60000 },
    async () => {
      const paths = await createRootPaths("zcode-antigravity-sync-skills-");
      const userSkillsRoot = join(paths.root, "user-skills");
      const pluginRoot = join(paths.root, "plugin-skills");
      await writeTree(userSkillsRoot, {
        "user-skill/SKILL.md": standardSkill("user-skill", "USER_SKILL_MARKER_07"),
      });
      await writeTree(paths.workspace, {
        ".zcode/skills/plain-skill/SKILL.md": "# Plain Skill\nPLAIN_SKILL_BODY_07\n",
        ".zcode/skills/workspace-skill/SKILL.md": standardSkill(
          "workspace-skill",
          "WORKSPACE_SKILL_MARKER_07",
        ),
      });
      await writePluginManifest(pluginRoot, { name: "sync-skills", version: "1.0.0" });
      await writeTree(pluginRoot, {
        "commands/hello.md": "Say hello to $ARGUMENTS.\n",
        "skills/plugin-skill/SKILL.md": standardSkill("plugin-skill", "PLUGIN_SKILL_MARKER_07"),
      });
      await writeUserConfig(paths, {
        plugins: { dirs: [pluginRoot] },
        skills: { roots: [userSkillsRoot] },
      });

      const session = await openSession(paths);
      const result = await session.app.runtime.executeTurn("sync skills");
      expect(result.response).toBe("Sync ok.");

      const manifestPath = join(paths.profileDir, "config", "skills.json");
      const manifest = await readJsonFile<{
        exclude: string[];
        entries: Array<{ path: string }>;
      }>(manifestPath);
      for (const excluded of ANTIGRAVITY_INCOMPATIBLE_BUILTIN_SKILL_EXCLUDES) {
        expect(manifest.exclude).toContain(excluded);
      }
      expect(manifest.exclude).toEqual(
        expect.arrayContaining(["antigravity-guide", "learn", "browser", "computer-use"]),
      );
      const entryPaths = manifest.entries.map((entry) => resolve(entry.path));
      const wrappedRoot = join(
        paths.profileDir,
        "zcode-managed",
        ANTIGRAVITY_WRAPPED_SKILLS_DIRNAME,
      );
      expect(entryPaths).toEqual(
        expect.arrayContaining([
          resolve(userSkillsRoot),
          resolve(join(paths.workspace, ".zcode", "skills")),
          resolve(join(pluginRoot, "skills")),
          resolve(wrappedRoot),
        ]),
      );

      const wrappedDirs = await readdir(wrappedRoot, { withFileTypes: true });
      const wrappedNames = wrappedDirs.filter((entry) => entry.isDirectory()).map((e) => e.name);
      expect(wrappedNames).toContain("plain-skill");
      expect(wrappedNames).toContain("hello");
      expect(wrappedNames).not.toContain("user-skill");
      expect(wrappedNames).not.toContain("workspace-skill");
      expect(wrappedNames).not.toContain("plugin-skill");
      const plainWrapper = await readFile(join(wrappedRoot, "plain-skill", "SKILL.md"), "utf8");
      expect(plainWrapper).toContain('name: "plain-skill"');
      expect(plainWrapper).toContain("PLAIN_SKILL_BODY_07");
      const commandWrapper = await readFile(join(wrappedRoot, "hello", "SKILL.md"), "utf8");
      expect(commandWrapper).toContain('name: "hello"');
      expect(commandWrapper).toContain("Say hello to $ARGUMENTS.");

      const profileEntries = await walkProfile(paths.profileDir);
      expect(profileEntries.some((entry) => entry.isSymlink)).toBe(false);
      const profileText = await readAllProfileText(paths.profileDir);
      expect(profileText).not.toContain("USER_SKILL_MARKER_07");
      expect(profileText).not.toContain("WORKSPACE_SKILL_MARKER_07");
      expect(profileText).not.toContain("PLUGIN_SKILL_MARKER_07");

      const log = await session.mock.readLog();
      const profileLoaded = logEntries(log, "profile_loaded").at(-1);
      expect(profileLoaded?.skillsExists).toBe(true);
      expect(profileLoaded?.skills).toMatchObject({
        exclude: expect.arrayContaining(["antigravity-guide", "learn"]),
      });
    },
  );

  it(
    "2: expands ZCode /command on the CLI side before forwarding the prompt to Antigravity",
    { timeout: 60000 },
    async () => {
      const paths = await createRootPaths("zcode-antigravity-sync-commands-");
      await writeTree(paths.workspace, {
        ".zcode/commands/greet.md":
          "---\ndescription: Greet someone\nargument-hint: <name>\n---\nSay hello to $ARGUMENTS from the ZCode command.\n",
      });
      await writeUserConfig(paths, {});
      const session = await openSession(paths);
      const result = await session.app.submitPrompt("/greet Alice");
      expect(result.response).toBe("Sync ok.");

      const log = await session.mock.readLog();
      const promptEntry = logEntries(log, "prompt").at(-1);
      const params = promptEntry?.params as { prompt?: Array<{ text?: string }> };
      const forwarded = params.prompt?.[0]?.text ?? "";
      expect(forwarded).toContain("Say hello to Alice from the ZCode command.");
      expect(forwarded.trimStart().startsWith("/greet")).toBe(false);
    },
  );

  it(
    "3: translates plugin agent tool lists and registers them in profile config/agents.json",
    { timeout: 60000 },
    async () => {
      const paths = await createRootPaths("zcode-antigravity-sync-agents-");
      const pluginRoot = join(paths.root, "plugin-agents");
      await writePluginManifest(pluginRoot, { name: "sync-agents", version: "1.0.0" });
      await writeTree(pluginRoot, {
        "agents/analyzer.md":
          "---\nname: analyzer\ndescription: Analyzes code\ntools:\n  - Read\n  - Bash\n  - CreateWorkflow\ntoolsExtra: ignored\n---\n\n# Analyzer\nAnalyze carefully.\n",
        "agents/reviewer.md":
          "---\nname: reviewer\ndescription: Reviews code changes\ntools: Read, Glob, Grep, Edit, Write, Bash, WebSearch, CreateWorkflow\nmodel: pro\n---\n\n# Reviewer\nReview carefully.\n",
      });
      await writeUserConfig(paths, { plugins: { dirs: [pluginRoot] } });
      const session = await openSession(paths);
      await session.app.runtime.executeTurn("sync agents");

      const agentsDir = join(paths.profileDir, "zcode-managed", "agents");
      const manifest = await readJsonFile<{ entries: Array<{ path: string }> }>(
        join(paths.profileDir, "config", "agents.json"),
      );
      expect(manifest.entries).toHaveLength(2);
      for (const entry of manifest.entries) {
        expect(resolve(entry.path).startsWith(resolve(agentsDir))).toBe(true);
        expect((await stat(entry.path)).isFile()).toBe(true);
      }
      const files = await readdir(agentsDir);
      const reviewerFile = files.find((name) => name.includes("reviewer"));
      const analyzerFile = files.find((name) => name.includes("analyzer"));
      expect(reviewerFile).toBeTruthy();
      expect(analyzerFile).toBeTruthy();
      const reviewer = await readFile(join(agentsDir, reviewerFile!), "utf8");
      expect(reviewer).toContain('name: "reviewer"');
      expect(reviewer).toContain('description: "Reviews code changes"');
      for (const tool of [
        "read_file",
        "find_by_name",
        "grep_search",
        "edit_file",
        "write_file",
        "run_command",
        "manage_task",
        "search_web",
      ]) {
        expect(reviewer).toMatch(new RegExp(`^  - ${tool}$`, "m"));
      }
      expect(reviewer).not.toContain("CreateWorkflow");
      expect(reviewer).not.toMatch(/^\s+- (?:Read|Glob|Grep|Edit|Write|Bash|WebSearch)$/m);
      expect(reviewer).toContain("model: pro");

      const analyzer = await readFile(join(agentsDir, analyzerFile!), "utf8");
      expect(analyzer).toContain("read_file");
      expect(analyzer).toContain("run_command");
      expect(analyzer).toContain("manage_task");
      expect(analyzer).not.toContain("CreateWorkflow");
      expect(analyzer).not.toMatch(/^\s+- Read$/m);
    },
  );

  it(
    "4: passes trusted plain MCPs directly, resolves variables, and withholds untrusted/duplicate/forbidden servers",
    { timeout: 60000 },
    async () => {
      const paths = await createRootPaths("zcode-antigravity-sync-mcp-");
      const pluginRoot = join(paths.root, "plugin-mcp");
      await writePluginManifest(pluginRoot, { name: "mcp-demo", version: "1.0.0" });
      await writeTree(pluginRoot, {
        ".mcp.json": JSON.stringify({
          mcpServers: {
            "plugin-tools": {
              args: ["${CLAUDE_PLUGIN_ROOT}/srv.mjs"],
              command: process.execPath,
              env: {
                PLUGIN_DATA_COPY: "${ZCODE_PLUGIN_DATA}",
                PLUGIN_ROOT_COPY: "${CLAUDE_PLUGIN_ROOT}",
                PLUGIN_SECRET: "${PLUGIN_ENV_SECRET}",
              },
            },
          },
        }),
      });
      await writeTree(paths.workspace, {
        ".zcode/config.json": JSON.stringify({
          mcp: {
            servers: {
              "workspace-trusted": {
                args: ["trusted.mjs"],
                command: process.execPath,
                type: "stdio",
              },
              "workspace-untrusted": {
                args: ["untrusted.mjs"],
                command: process.execPath,
                type: "stdio",
              },
            },
          },
        }),
      });
      await writeUserConfig(paths, {
        plugins: { dirs: [pluginRoot] },
        mcp: {
          servers: {
            "disabled-server": {
              args: ["disabled.mjs"],
              command: process.execPath,
              enabled: false,
              type: "stdio",
            },
            "duplicate-server": {
              args: ["dup.mjs"],
              command: process.execPath,
              type: "stdio",
            },
            "user-http": {
              headers: {
                Authorization: "Bearer ${HTTP_TOKEN}",
                "X-Custom": "plain",
              },
              type: "http",
              url: "https://mcp.example.test/mcp",
            },
            "user-stdio": {
              args: ["user.mjs"],
              command: process.execPath,
              env: { PLAIN: "ok", USER_SECRET: "${USER_ENV_SECRET}" },
              type: "stdio",
            },
            "zcode-subagents": {
              args: ["forbidden.mjs"],
              command: process.execPath,
              type: "stdio",
            },
          },
        },
      });
      await mkdir(join(paths.profileDir, "config"), { recursive: true });
      await writeFile(
        join(paths.profileDir, "config", "mcp_config.json"),
        JSON.stringify({ mcpServers: { "duplicate-server": { command: "profile-dup" } } }),
      );

      const trustEnv = {
        ...process.env,
        HOME: paths.home,
        USERPROFILE: paths.home,
      };
      const authority = createWorkspaceMcpTrust({
        env: trustEnv,
        skipUserConfig: false,
        userConfigPath: paths.userConfigPath,
        workingDirectory: paths.workspace,
      });
      const review = await authority.inspect();
      expect(review["workspace-trusted"]).toBeTruthy();
      await authority.decide(
        "workspace-trusted",
        review["workspace-trusted"]!.declarationDigest,
        true,
      );

      const session = await openSession(paths, {
        env: {
          HTTP_TOKEN: "http-secret-456",
          PLUGIN_ENV_SECRET: "plugin-secret-789",
          USER_ENV_SECRET: "user-secret-123",
        },
      });
      await session.app.runtime.executeTurn("sync mcp");

      const log = await session.mock.readLog();
      const servers = latestSessionMcpServers(log);
      const byName = new Map(servers.map((server) => [String(server.name), server]));
      expect([...byName.keys()]).not.toContain("workspace-untrusted");
      expect([...byName.keys()]).not.toContain("duplicate-server");
      expect([...byName.keys()]).not.toContain("disabled-server");
      expect([...byName.keys()]).not.toContain("zcode-subagents");
      expect(byName.has("workspace-trusted")).toBe(true);

      const userStdio = byName.get("user-stdio");
      expect(userStdio).toMatchObject({
        args: ["user.mjs"],
        command: process.execPath,
        name: "user-stdio",
      });
      expect(userStdio?.env).toEqual(
        expect.arrayContaining([
          { name: "USER_SECRET", value: "user-secret-123" },
          { name: "PLAIN", value: "ok" },
        ]),
      );

      const userHttp = byName.get("user-http");
      expect(userHttp).toMatchObject({
        name: "user-http",
        type: "http",
        url: "https://mcp.example.test/mcp",
      });
      expect(userHttp?.headers).toEqual(
        expect.arrayContaining([
          { name: "Authorization", value: "Bearer http-secret-456" },
          { name: "X-Custom", value: "plain" },
        ]),
      );

      const pluginServer = byName.get("plugin:mcp-demo:plugin-tools");
      expect(pluginServer).toBeTruthy();
      const pluginArgs = pluginServer?.args as string[];
      expect(normalize(pluginArgs[0]!)).toBe(join(pluginRoot, "srv.mjs"));
      const pluginEnv = pluginServer?.env as Array<{ name: string; value: string }>;
      const envValue = (name: string) => pluginEnv.find((entry) => entry.name === name)?.value;
      expect(envValue("PLUGIN_ROOT_COPY")).toBe(pluginRoot);
      expect(envValue("PLUGIN_DATA_COPY")).toContain(join(paths.pluginStorageRoot, "data"));
      expect(envValue("PLUGIN_DATA_COPY")).not.toContain("${");
      expect(envValue("PLUGIN_SECRET")).toBe("plugin-secret-789");
    },
  );

  it(
    "5: wraps legacy HTTP+SSE MCP behind a local Streamable HTTP bridge and proxies JSON-RPC",
    { timeout: 60000 },
    async () => {
      const paths = await createRootPaths("zcode-antigravity-sync-sse-");
      const legacy = await startLegacySseMock();
      await writeUserConfig(paths, {
        mcp: {
          servers: {
            "legacy-sse": {
              headers: { "X-Legacy-Key": "legacy-header-value" },
              type: "sse",
              url: legacy.url,
            },
          },
        },
      });
      const session = await openSession(paths);
      await session.app.runtime.executeTurn("sync legacy sse");

      const log = await session.mock.readLog();
      const servers = latestSessionMcpServers(log);
      const entry = servers.find((server) => server.name === "legacy-sse");
      expect(entry).toMatchObject({
        name: "legacy-sse",
        type: "http",
      });
      const entryHeaders = Array.isArray(entry?.headers)
        ? (entry.headers as Array<{ name?: string; value?: string }>)
        : [];
      const authHeader = entryHeaders.find((header) => header.name === "Authorization");
      expect(authHeader?.value).toMatch(/^Bearer [0-9a-f]{48}$/);
      expect(String(entry?.url)).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
      expect(entry?.url).not.toBe(legacy.url);
      expect(legacy.getCount()).toBeGreaterThan(0);
      expect(legacy.seenHeaders[0]?.["x-legacy-key"]).toBe("legacy-header-value");

      const unauthorizedResponse = await fetch(String(entry?.url), {
        body: JSON.stringify({ id: 0, jsonrpc: "2.0", method: "tools/list", params: {} }),
        headers: { "content-type": "application/json" },
        method: "POST",
      });
      expect(unauthorizedResponse.status).toBe(401);

      const callBridge = async (payload: unknown) => {
        const response = await fetch(String(entry?.url), {
          body: JSON.stringify(payload),
          headers: {
            accept: "application/json, text/event-stream",
            authorization: authHeader!.value!,
            "content-type": "application/json",
          },
          method: "POST",
        });
        return response;
      };
      const initResponse = await callBridge({
        id: 1,
        jsonrpc: "2.0",
        method: "initialize",
        params: { clientInfo: { name: "test", version: "1" }, protocolVersion: "2025-06-18" },
      });
      expect(initResponse.status).toBe(200);
      expect(await initResponse.json()).toMatchObject({
        id: 1,
        result: { serverInfo: { name: "legacy-mock" } },
      });
      const listResponse = await callBridge({
        id: 2,
        jsonrpc: "2.0",
        method: "tools/list",
        params: {},
      });
      expect(await listResponse.json()).toMatchObject({
        id: 2,
        result: { tools: [{ name: "echo" }] },
      });
      const callResponse = await callBridge({
        id: 3,
        jsonrpc: "2.0",
        method: "tools/call",
        params: { arguments: { text: "hello bridge" }, name: "echo" },
      });
      expect(await callResponse.json()).toMatchObject({
        id: 3,
        result: { content: [{ text: "echo:hello bridge", type: "text" }] },
      });
      expect(legacy.toolCalls).toEqual([{ text: "hello bridge" }]);
      const notifyResponse = await callBridge({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      });
      expect(notifyResponse.status).toBe(202);

      const bridgeUrl = String(entry?.url);
      await session.close();
      await expect(
        fetch(bridgeUrl, {
          body: JSON.stringify({ id: 4, jsonrpc: "2.0", method: "tools/list" }),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
      ).rejects.toThrow();
    },
  );

  it(
    "6: waits for asynchronously initializing MCPs before the first prompt and honors AbortSignal cancellation",
    { timeout: 60000 },
    async () => {
      const readyPaths = await createRootPaths("zcode-antigravity-sync-ready-");
      const delayed = await startLegacySseMock({ delayMs: 900 });
      await writeUserConfig(readyPaths, {
        mcp: {
          servers: {
            "slow-sse": { type: "sse", url: delayed.url },
          },
        },
      });
      const readySession = await openSession(readyPaths);
      const startedAt = Date.now();
      const pendingTurn = readySession.app.runtime.executeTurn("wait for slow sse");
      await sleep(250);
      const earlyLog = await readySession.mock.readLog();
      expect(logEntries(earlyLog, "prompt")).toHaveLength(0);
      const result = await pendingTurn;
      expect(result.response).toBe("Sync ok.");
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(700);
      expect(delayed.endpointSentAt).toBeDefined();
      const readyLog = await readySession.mock.readLog();
      expect(logEntries(readyLog, "prompt")).toHaveLength(1);

      const cancelPaths = await createRootPaths("zcode-antigravity-sync-cancel-");
      const verySlow = await startLegacySseMock({ delayMs: 5_000 });
      await writeUserConfig(cancelPaths, {
        mcp: {
          servers: {
            "stuck-sse": { type: "sse", url: verySlow.url },
          },
        },
      });
      const cancelSession = await openSession(cancelPaths);
      const controller = new AbortController();
      const cancelledTurn = cancelSession.app.runtime.executeTurn(
        "cancel while waiting for mcp",
        undefined,
        { abortSignal: controller.signal },
      );
      await waitForLogEntry(cancelSession.mock, (entry) => entry.type === "session_new");
      await sleep(100);
      const abortStartedAt = Date.now();
      controller.abort();
      await expect(cancelledTurn).rejects.toSatisfy(
        (error) => isCoreError(error) && error.type === CoreErrorType.TurnCancelled,
      );
      expect(Date.now() - abortStartedAt).toBeLessThan(2_000);
      const cancelLog = await cancelSession.mock.readLog();
      expect(logEntries(cancelLog, "prompt")).toHaveLength(0);
    },
  );

  it(
    "7: disabling/uninstalling a plugin removes its skills, wrapped commands, agents and MCP on the next session",
    { timeout: 60000 },
    async () => {
      const paths = await createRootPaths("zcode-antigravity-sync-remove-");
      const pluginRoot = join(paths.root, "plugin-ephemeral");
      await writePluginManifest(pluginRoot, { name: "ephemeral", version: "1.0.0" });
      await writeTree(pluginRoot, {
        ".mcp.json": JSON.stringify({
          mcpServers: {
            tools: {
              args: ["server.mjs"],
              command: process.execPath,
            },
          },
        }),
        "agents/helper.md":
          "---\nname: helper\ndescription: Helps with tasks\ntools: Read, Bash\n---\n\nHelp.\n",
        "commands/run.md": "Run the ephemeral command with $ARGUMENTS.\n",
        "skills/ephemeral-skill/SKILL.md": standardSkill(
          "ephemeral-skill",
          "EPHEMERAL_SKILL_MARKER_07",
        ),
      });
      await writeUserConfig(paths, { plugins: { dirs: [pluginRoot] } });
      const first = await openSession(paths);
      await first.app.runtime.executeTurn("plugin enabled");
      const firstLog = await first.mock.readLog();
      expect(latestSessionMcpServers(firstLog).map((server) => server.name)).toContain(
        "plugin:ephemeral:tools",
      );
      const firstSkills = await readJsonFile<{ entries: Array<{ path: string }> }>(
        join(paths.profileDir, "config", "skills.json"),
      );
      expect(firstSkills.entries.map((entry) => resolve(entry.path))).toContain(
        resolve(join(pluginRoot, "skills")),
      );
      const wrappedRoot = join(
        paths.profileDir,
        "zcode-managed",
        ANTIGRAVITY_WRAPPED_SKILLS_DIRNAME,
      );
      const firstWrappedEntries = await readdir(wrappedRoot);
      expect(firstWrappedEntries).toContain("run");
      const firstAgents = await readJsonFile<{ entries: Array<{ path: string }> }>(
        join(paths.profileDir, "config", "agents.json"),
      );
      expect(firstAgents.entries).toHaveLength(1);
      await first.close();

      await writeUserConfig(paths, {
        plugins: { dirs: [pluginRoot], enabledPlugins: { "ephemeral@inline": false } },
      });
      const second = await openSession(paths);
      await second.app.runtime.executeTurn("plugin disabled");
      const secondLog = await second.mock.readLog();
      expect(latestSessionMcpServers(secondLog).map((server) => server.name)).not.toContain(
        "plugin:ephemeral:tools",
      );
      const secondSkills = await readJsonFile<{ entries: Array<{ path: string }> }>(
        join(paths.profileDir, "config", "skills.json"),
      );
      expect(JSON.stringify(secondSkills)).not.toContain(pluginRoot);
      const secondWrappedEntries = await readdir(wrappedRoot).catch(() => [] as string[]);
      expect(secondWrappedEntries).not.toContain("run");
      if (secondWrappedEntries.length === 0) {
        expect(secondSkills.entries.map((entry) => resolve(entry.path))).not.toContain(
          resolve(wrappedRoot),
        );
        await expect(stat(wrappedRoot)).rejects.toMatchObject({ code: "ENOENT" });
      }
      const secondAgents = await readJsonFile<{ entries: Array<{ path: string }> }>(
        join(paths.profileDir, "config", "agents.json"),
      );
      expect(secondAgents.entries).toHaveLength(0);
      await expect(stat(join(paths.profileDir, "zcode-managed", "agents"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      await second.close();

      await writeUserConfig(paths, {});
      await rm(pluginRoot, { force: true, recursive: true });
      const third = await openSession(paths);
      await third.app.runtime.executeTurn("plugin uninstalled");
      const thirdLog = await third.mock.readLog();
      expect(latestSessionMcpServers(thirdLog).map((server) => server.name)).not.toContain(
        "plugin:ephemeral:tools",
      );
      const thirdAgents = await readJsonFile<{ entries: Array<{ path: string }> }>(
        join(paths.profileDir, "config", "agents.json"),
      );
      expect(thirdAgents.entries).toHaveLength(0);
    },
  );
});
