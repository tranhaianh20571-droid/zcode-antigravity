import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type Server, type ServerResponse } from "node:http";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  ANTIGRAVITY_BUILTIN_GUARDRAIL_GROUP_NAME,
  CLAUDE_MEM_HOOK_GROUP_NAME,
  CLAUDE_MEM_MCP_SERVER_NAME,
  buildAntigravityBuiltinGuardrailGroup,
  resolveClaudeMemDataDir,
  resolveClaudeMemSettingsPath,
  syncClaudeMemIntegration,
  syncClaudeMemIntegrationIfConfigured,
} from "@zcode/adapters/antigravity";
import { createConfig } from "@zcode/adapters/config";
import {
  CLAUDE_MEM_DEFAULT_WORKER_PORT,
  CLAUDE_MEM_MIN_SAFE_BUN_VERSION_WINDOWS,
  CLAUDE_MEM_ZCODE_DATA_SUBDIR,
  evaluateClaudeMemPluginUpdate,
  isWindowsBunLeakVersion,
  resolveEffectiveNativeMemoryEnabled,
  type ClaudeMemObservation,
  type ClaudeMemStatus,
} from "@zcode/shared";
import {
  ClaudeMemServiceError,
  createClaudeMemService,
  resolveWorkerScriptPath,
} from "../../../../../packages/services/src/memory/claudeMemService.ts";
import { createMemoryService } from "../../../../../packages/services/src/memory/memoryService.ts";
import type {
  ClaudeMemCommandResult,
  ClaudeMemCommandRunner,
  ClaudeMemWorkerSpawnInput,
} from "../../../../../packages/services/src/memory/claudeMemService.ts";
import {
  buildClaudeMemSettings,
  cleanupClaudeMemManagedConfig,
  resolveClaudeMemObserverModel,
} from "../../../../../packages/services/src/memory/claudeMemConfig.ts";
import { resolveClaudeMemUiState } from "../../../../../packages/ui/src/settings/claudeMemViewState.ts";
import { ClaudeMemSettingsView } from "../../../../../packages/ui/src/settings/ClaudeMemSettingsView.tsx";
import {
  buildClaudeMemDrawerTogglePatch,
  filterClaudeMemModelOptions,
  persistClaudeMemDrawerToggle,
  resolveClaudeMemDashboardUrl,
  resolveClaudeMemDrawerToggles,
} from "../../../../../packages/ui/src/settings/claudeMemSettingsTypes.ts";
import { resolveAppRuntimeConfig } from "../src/app/runtime-config.js";

const cleanupRoots: string[] = [];
const openServers: Server[] = [];
const openDatabases: DatabaseSync[] = [];

afterEach(async () => {
  for (const db of openDatabases.splice(0)) {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
  for (const server of openServers.splice(0)) {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
  for (const root of cleanupRoots.splice(0)) {
    await rm(root, { force: true, recursive: true }).catch(() => undefined);
  }
});

async function createTempRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  cleanupRoots.push(root);
  return root;
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function readJson<T = Record<string, unknown>>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}

interface WorkerRequestRecord {
  readonly method: string;
  readonly url: string;
}

interface MockClaudeMemWorker {
  readonly port: number;
  readonly requests: WorkerRequestRecord[];
  readonly server: Server;
  setHealthy(healthy: boolean): void;
  failDelete(fail: boolean): void;
  close(): Promise<void>;
}

function createObservationsDatabase(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  openDatabases.push(db);
  db.exec(`
    CREATE TABLE observations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      memory_session_id TEXT,
      project TEXT NOT NULL,
      type TEXT,
      title TEXT,
      subtitle TEXT,
      text TEXT,
      narrative TEXT,
      facts TEXT,
      concepts TEXT,
      files_read TEXT,
      files_modified TEXT,
      created_at TEXT,
      created_at_epoch INTEGER,
      metadata TEXT
    );
  `);
  return db;
}

function seedObservation(
  db: DatabaseSync,
  input: {
    readonly project: string;
    readonly title: string;
    readonly text: string;
    readonly createdAt: number;
    readonly type?: string;
  },
): number {
  const result = db
    .prepare(
      `INSERT INTO observations (project, type, title, subtitle, text, created_at, created_at_epoch)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.project,
      input.type ?? "discovery",
      input.title,
      input.title,
      input.text,
      new Date(input.createdAt).toISOString(),
      input.createdAt,
    );
  return Number(result.lastInsertRowid);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
  });
  res.end(text);
}

function rowsToObservations(rows: Array<Record<string, unknown>>): ClaudeMemObservation[] {
  return rows.map((row) => ({
    id: String(row.id),
    project: typeof row.project === "string" ? row.project : undefined,
    type: typeof row.type === "string" ? row.type : undefined,
    title: typeof row.title === "string" ? row.title : undefined,
    subtitle: typeof row.subtitle === "string" ? row.subtitle : undefined,
    text: typeof row.text === "string" ? row.text : "",
    createdAt: typeof row.created_at_epoch === "number" ? row.created_at_epoch : undefined,
  }));
}

async function startMockClaudeMemWorker(db: DatabaseSync): Promise<MockClaudeMemWorker> {
  const requests: WorkerRequestRecord[] = [];
  let healthy = true;
  let deleteFails = false;
  const server = createServer((req, res) => {
    const method = req.method ?? "GET";
    const url = req.url ?? "/";
    requests.push({ method, url });
    const parsed = new URL(url, "http://127.0.0.1");
    if (method === "GET" && (parsed.pathname === "/health" || parsed.pathname === "/api/health")) {
      if (!healthy) {
        sendJson(res, 503, { status: "unhealthy" });
        return;
      }
      sendJson(res, 200, { status: "ok", version: "1.0.0-test" });
      return;
    }
    if (method === "GET" && parsed.pathname === "/api/projects") {
      const rows = db
        .prepare(
          `SELECT project, COUNT(*) AS count, MAX(created_at_epoch) AS updatedAt
           FROM observations GROUP BY project ORDER BY updatedAt DESC`,
        )
        .all() as Array<Record<string, unknown>>;
      sendJson(
        res,
        200,
        rows.map((row) => ({
          project: row.project,
          count: row.count,
          updatedAt: row.updatedAt,
        })),
      );
      return;
    }
    if (method === "GET" && parsed.pathname === "/api/search") {
      const project = parsed.searchParams.get("project")?.trim() ?? "";
      const query = parsed.searchParams.get("query")?.trim().toLocaleLowerCase() ?? "";
      const limit = Math.max(1, Number(parsed.searchParams.get("limit") ?? 50));
      const offset = Math.max(0, Number(parsed.searchParams.get("offset") ?? 0));
      const rows = db.prepare("SELECT * FROM observations").all() as Array<Record<string, unknown>>;
      const filtered = rowsToObservations(rows)
        .filter((observation) => {
          if (project && observation.project !== project) return false;
          if (!query) return true;
          return [observation.title, observation.subtitle, observation.text, observation.project]
            .filter((value): value is string => typeof value === "string")
            .join("\n")
            .toLocaleLowerCase()
            .includes(query);
        })
        .sort((left, right) => (right.createdAt ?? 0) - (left.createdAt ?? 0));
      sendJson(res, 200, {
        observations: filtered.slice(offset, offset + limit),
        total: filtered.length,
      });
      return;
    }
    const observationMatch = /^\/api\/observations\/([^/]+)$/u.exec(parsed.pathname);
    if (observationMatch && method === "GET") {
      const id = decodeURIComponent(observationMatch[1]!);
      const row = db.prepare("SELECT * FROM observations WHERE id = ?").get(id) as
        | Record<string, unknown>
        | undefined;
      if (!row) {
        sendJson(res, 404, { error: "not_found" });
        return;
      }
      sendJson(res, 200, rowsToObservations([row])[0]);
      return;
    }
    if (observationMatch && method === "DELETE") {
      if (deleteFails) {
        sendJson(res, 500, { error: "delete_failed" });
        return;
      }
      const id = decodeURIComponent(observationMatch[1]!);
      const result = db.prepare("DELETE FROM observations WHERE id = ?").run(id);
      if (Number(result.changes) === 0) {
        sendJson(res, 404, { error: "not_found" });
        return;
      }
      sendJson(res, 200, { ok: true });
      return;
    }
    sendJson(res, 404, { error: "not_found" });
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  openServers.push(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("mock worker failed to bind");
  let closed = false;
  return {
    port: address.port,
    requests,
    server,
    setHealthy(next) {
      healthy = next;
    },
    failDelete(next) {
      deleteFails = next;
    },
    async close() {
      if (closed) return;
      closed = true;
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}

function requestUrl(input: unknown): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  const record = input as { url?: unknown } | null | undefined;
  return typeof record?.url === "string" ? record.url : "";
}

function createHealthFetch(
  port: number,
  initiallyHealthy = true,
): {
  readonly fetch: typeof fetch;
  readonly requests: string[];
  setHealthy(healthy: boolean): void;
} {
  let healthy = initiallyHealthy;
  const requests: string[] = [];
  const fetchImpl = (async (input: unknown) => {
    const url = requestUrl(input);
    requests.push(url);
    if (
      healthy &&
      url.startsWith(`http://127.0.0.1:${port}/`) &&
      (url.endsWith("/health") || url.endsWith("/api/health"))
    ) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ status: "ok", version: "test" }),
      } as Response;
    }
    return { ok: false, status: 503, text: async () => "unhealthy" } as Response;
  }) as typeof fetch;
  return {
    fetch: fetchImpl,
    requests,
    setHealthy(next: boolean) {
      healthy = next;
    },
  };
}

const notFoundFetch = (async () =>
  ({ ok: false, status: 404, text: async () => "" }) as Response) as typeof fetch;

function createFakeInstallRunner(options: {
  readonly homeDir: string;
  readonly pluginDir: string;
  readonly calls: string[];
  readonly bunVersion?: string;
}): ClaudeMemCommandRunner {
  return {
    async run(command, args): Promise<ClaudeMemCommandResult> {
      const line = [command, ...args].join(" ");
      options.calls.push(line);
      if (args.includes("--version")) {
        return { exitCode: 0, stdout: `${options.bunVersion ?? "1.4.5"}\n`, stderr: "" };
      }
      if (/bun\.sh\/install/u.test(line) || command.includes("powershell") || command === "bash") {
        const bunDir = join(options.homeDir, ".bun", "bin");
        await mkdir(bunDir, { recursive: true });
        await writeFile(
          join(bunDir, process.platform === "win32" ? "bun.exe" : "bun"),
          "fake-bun",
          "utf8",
        );
        await writeFile(join(bunDir, "bun"), "fake-bun", "utf8");
        return { exitCode: 0, stdout: "bun installed", stderr: "" };
      }
      if (args.includes("add") && args.some((arg) => arg.startsWith("claude-mem"))) {
        const workerScript = join(
          options.pluginDir,
          "node_modules",
          "claude-mem",
          "plugin",
          "scripts",
          "worker-service.cjs",
        );
        await mkdir(join(workerScript, ".."), { recursive: true });
        await writeFile(
          join(options.pluginDir, "plugin.json"),
          JSON.stringify({ name: "claude-mem", version: "17.13.0-test" }),
          "utf8",
        );
        await writeFile(workerScript, "// fake worker service\n", "utf8");
        return { exitCode: 0, stdout: "claude-mem installed", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };
}

function createProviderServices() {
  const credentialLoads: string[] = [];
  const hostSettingsUpdates: Array<{
    readonly claudeMemEnabled?: boolean;
    readonly memoryEnabled?: boolean;
  }> = [];
  const providerSettingsService = {
    async getView() {
      return {
        revision: 1,
        providers: [
          {
            providerId: "zai-provider",
            providerName: "Z.ai",
            enabled: true,
            executable: true,
            effectiveConfig: {
              api: { type: "anthropic-messages", baseUrl: "https://api.z.example/v1" },
              access: { type: "api-key" },
            },
            models: [
              {
                modelId: "glm-5",
                enabled: true,
                executable: true,
                effectiveConfig: { modelId: "glm-5" },
              },
            ],
          },
        ],
      };
    },
  };
  const credentialService = {
    async load(key: string) {
      credentialLoads.push(key);
      return key === "provider:zai-provider:apiKey" ? "secret-from-credential-store" : null;
    },
  };
  const settingService = {
    async get() {
      return { claudeMemEnabled: false, memoryEnabled: true };
    },
    async update(patch: { claudeMemEnabled?: boolean; memoryEnabled?: boolean }) {
      hostSettingsUpdates.push(patch);
    },
  };
  return {
    credentialLoads,
    credentialService,
    hostSettingsUpdates,
    providerSettingsService,
    settingService,
  };
}

const EXPECTED_DEFAULT_SETTINGS: Record<string, string> = {
  CLAUDE_MEM_MODE: "code--zh",
  CLAUDE_MEM_SESSION_START_INCLUDE_ALL_SOURCES: "true",
  CLAUDE_MEM_IDLE_EXIT_SEC: "0",
  CLAUDE_MEM_DEDUP_ENABLED: "true",
  CLAUDE_MEM_REINFORCE_ALPHA: "0.5",
  CLAUDE_MEM_TOOL_USES_RETENTION_DAYS: "7",
  CLAUDE_MEM_SKIP_SUBAGENT_OBSERVATIONS: "true",
  CLAUDE_MEM_SKIP_READ_ONLY_TOOLS: "true",
  CLAUDE_MEM_SKIP_TOOLS:
    "Read,Glob,Grep,LS,ListDir,FindByName,read_file,grep_search,find_by_name,list_dir",
  CLAUDE_MEM_CONTEXT_OBSERVATIONS: "50",
  CLAUDE_MEM_SEARCH_BY_MEANING: "true",
  CLAUDE_MEM_REDACT_ENABLED: "false",
  CLAUDE_MEM_REDACT_GENERIC_ENABLED: "false",
  CLAUDE_MEM_RULES_INJECT_MODE: "file",
  CLAUDE_MEM_WORK_STATE_ENABLED: "false",
  CLAUDE_MEM_DISABLE_TODO_HIJACK: "true",
  CLAUDE_MEM_DISABLE_TODO_TOOLS: "true",
  CLAUDE_MEM_WELCOME_HINT_ENABLED: "false",
  CLAUDE_MEM_SEMANTIC_INJECT: "false",
  CLAUDE_MEM_TOOL_USES_SEARCH_ENABLED: "false",
  CLAUDE_MEM_COMPACTION_NOTE_ENABLED: "false",
  CLAUDE_MEM_FOLDER_CLAUDEMD_ENABLED: "false",
  CLAUDE_MEM_AUTO_UPDATE: "false",
};

describe("Isolated claude-mem storage, anti-leak defaults, compliance guard & legacy cleanup (Ticket 01)", () => {
  it("isolates storage in ~/.zcode/claude-mem, installs claude-mem@latest and spawns real worker-service.cjs on port 37877", async () => {
    const root = await createTempRoot("zcode-claude-mem-install-");
    const home = join(root, "home");
    const workspace = join(root, "workspace");
    await mkdir(home, { recursive: true });
    await mkdir(workspace, { recursive: true });
    const zcodeHome = join(home, ".zcode");
    const dataDir = join(zcodeHome, CLAUDE_MEM_ZCODE_DATA_SUBDIR);
    const externalDir = join(home, ".claude-mem");
    await mkdir(externalDir, { recursive: true });
    const externalSettingsText = JSON.stringify({ enabled: true, marker: "external-claude-mem" });
    await writeFile(join(externalDir, "settings.json"), externalSettingsText, "utf8");

    // Seed legacy external hook/MCP entries to verify install cleans them up automatically.
    const nativeConfigPath = join(zcodeHome, "cli", "config.json");
    await writeJson(nativeConfigPath, {
      hooks: {
        enabled: true,
        events: {
          Stop: [
            {
              hooks: [
                {
                  type: "command",
                  command: `bun ${join(home, ".claude-mem", "scripts", "hook-runner.js")} --mode zcode-native`,
                  statusMessage: "claude-mem",
                  zcodeClaudeMem: true,
                },
              ],
            },
          ],
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [{ type: "command", command: "echo keep-user-hook", enabled: true }],
            },
          ],
        },
      },
      mcp: {
        servers: {
          "claude-mem": {
            type: "stdio",
            command: "bun",
            args: ["/opt/claude-mem/scripts/mcp-server.js"],
          },
          "keep-server": { type: "stdio", command: "node", args: ["keep.js"] },
        },
      },
    });
    const legacyProfileDir = join(zcodeHome, "v2", "antigravity", "profiles", "legacy-profile");
    await writeJson(join(legacyProfileDir, "config", "hooks.json"), {
      "claude-mem": { enabled: true, Stop: [] },
      "zcode-builtin-guardrail": { enabled: true, PreToolUse: [] },
    });
    await writeJson(join(legacyProfileDir, "hooks.json"), {
      "claude-mem": { enabled: true },
      "keep-root-group": { enabled: true },
    });
    await writeJson(join(legacyProfileDir, "config", "mcp_config.json"), {
      mcpServers: {
        "claude-mem": {
          command: "bun",
          args: ["/opt/claude-mem/scripts/mcp-server.js"],
        },
        "keep-mcp": { command: "node", args: ["keep-mcp.js"] },
      },
    });
    await writeJson(join(legacyProfileDir, "config", "mcp.json"), {
      mcpServers: {
        "claude-mem": {
          command: "bun",
          args: ["/opt/claude-mem/scripts/mcp-server.js", "--mode", "antigravity-cli"],
        },
        "keep-legacy-mcp": { command: "node", args: ["keep-legacy-mcp.js"] },
      },
    });

    const pluginDir = join(zcodeHome, "v2", "claude-mem");
    const runnerCalls: string[] = [];
    const runner = createFakeInstallRunner({
      homeDir: home,
      pluginDir,
      calls: runnerCalls,
      bunVersion: "1.4.5",
    });
    const services = createProviderServices();
    const health = createHealthFetch(CLAUDE_MEM_DEFAULT_WORKER_PORT, false);
    const spawnCalls: ClaudeMemWorkerSpawnInput[] = [];
    const service = createClaudeMemService({
      env: { PATH: "", HOME: home, USERPROFILE: home },
      homeDir: home,
      runner,
      fetch: health.fetch,
      credentialService: services.credentialService,
      providerSettingsService: services.providerSettingsService,
      settingService: services.settingService,
      spawnWorker: (input) => {
        spawnCalls.push(input);
        health.setHealthy(true);
        return { pid: 4242, kill: () => undefined };
      },
      killProcess: () => undefined,
      isProcessAlive: () => false,
      sleep: async () => undefined,
      startTimeoutMs: 300,
      requestTimeoutMs: 500,
    });

    expect(service.dataDir).toBe(dataDir);
    expect(service.settingsPath).toBe(join(dataDir, "settings.json"));
    expect(service.dbPath).toBe(join(dataDir, "claude-mem.db"));

    const before = await service.getStatus();
    expect(before).toMatchObject({
      bunInstalled: false,
      pluginInstalled: false,
      configured: false,
      viewState: "unconfigured",
      bunLeakWarning: false,
    });

    const status = await service.installAndConfigure({
      providerId: "zai-provider",
      modelId: "glm-5",
    });
    expect(runnerCalls.some((call) => call.includes("--version"))).toBe(true);
    expect(runnerCalls.some((call) => call.includes("add claude-mem@latest --production"))).toBe(
      true,
    );
    expect(spawnCalls).toHaveLength(1);
    const spawnCall = spawnCalls[0]!;
    expect(spawnCall.args).toEqual([
      "--no-install",
      join(pluginDir, "node_modules", "claude-mem", "plugin", "scripts", "worker-service.cjs"),
      "--daemon",
    ]);
    expect(spawnCall.env?.CLAUDE_MEM_DATA_DIR).toBe(dataDir);
    expect(spawnCall.env?.CLAUDE_MEM_WORKER_PORT).toBe("37877");
    expect(status).toMatchObject({
      bunInstalled: true,
      pluginInstalled: true,
      configured: true,
      workerRunning: true,
      workerHealthy: true,
      workerPort: 37877,
      viewState: "ready",
      observerProviderId: "zai-provider",
      observerModelId: "glm-5",
      enabled: true,
      bunVersion: "1.4.5",
      bunLeakWarning: false,
      searchByMeaning: true,
      autoUpdateEnabled: true,
      redactEnabled: false,
      rulesInjectMode: "file",
    });
    expect(status.settingsPath).toBe(join(dataDir, "settings.json"));
    expect(status.databasePath).toBe(join(dataDir, "claude-mem.db"));
    expect(services.credentialLoads).toContain("provider:zai-provider:apiKey");
    expect(services.hostSettingsUpdates.at(-1)).toEqual({
      claudeMemEnabled: true,
      memoryEnabled: false,
    });

    const settingsPath = join(dataDir, "settings.json");
    const settings = await readJson<Record<string, unknown>>(settingsPath);
    expect(settings).toMatchObject({
      enabled: true,
      providerId: "zai-provider",
      modelId: "glm-5",
      apiBaseUrl: "https://api.z.example/v1",
      apiKey: "secret-from-credential-store",
      searchByMeaning: true,
      autoUpdateEnabled: true,
      redactEnabled: false,
      rulesInjectMode: "file",
      skipReadOnlyTools: true,
      idleSleepEnabled: false,
      idleExitSec: 0,
      disableTodoHijack: true,
      runtime: "bun",
      storage: "sqlite-fts5",
      workerPort: 37877,
      CLAUDE_MEM_DATA_DIR: dataDir,
      CLAUDE_MEM_WORKER_PORT: "37877",
    });
    const settingsEnv = settings.env as Record<string, string>;
    for (const [key, value] of Object.entries(EXPECTED_DEFAULT_SETTINGS)) {
      expect(settings[key]).toBe(value);
      expect(settingsEnv[key]).toBe(value);
    }
    expect(settingsEnv.CLAUDE_MEM_DATA_DIR).toBe(dataDir);
    expect(settingsEnv.CLAUDE_MEM_WORKER_PORT).toBe("37877");
    expect(settingsEnv.ANTHROPIC_BASE_URL).toBe("https://api.z.example/v1");
    expect(settingsEnv.ANTHROPIC_API_KEY).toBe("secret-from-credential-store");
    expect(settingsEnv.CLAUDE_MEM_MODEL).toBe("glm-5");
    expect(settingsEnv.CLAUDE_MEM_PROVIDER_ID).toBe("zai-provider");
    expect(settingsEnv.CLAUDE_MEM_PROVIDER).toBe("claude");
    expect(settings.CLAUDE_MEM_PROVIDER).toBe("claude");

    // External ~/.claude-mem is never read or written by ZCode-managed storage.
    expect(await readFile(join(externalDir, "settings.json"), "utf8")).toBe(externalSettingsText);
    await expect(readFile(join(externalDir, "worker.pid"), "utf8")).rejects.toThrow();
    await expect(readFile(join(externalDir, "claude-mem.db"), "utf8")).rejects.toThrow();

    // Auto cleanup ran on installAndConfigure without a custom onIntegrationChanged callback.
    const cleanedNative = await readJson<{
      hooks?: { events?: Record<string, Array<{ hooks: Array<{ command: string }> }>> };
      mcp?: { servers?: Record<string, unknown> };
    }>(nativeConfigPath);
    expect(JSON.stringify(cleanedNative)).not.toContain("claude-mem");
    expect(cleanedNative.mcp?.servers?.["keep-server"]).toBeTruthy();
    expect(JSON.stringify(cleanedNative)).not.toContain("hook-runner.js");
    expect(
      cleanedNative.hooks?.events?.PreToolUse?.some((matcher) =>
        matcher.hooks.some((hook) => hook.command === "echo keep-user-hook"),
      ),
    ).toBe(true);
    const cleanedProfileHooks = await readJson<Record<string, unknown>>(
      join(legacyProfileDir, "config", "hooks.json"),
    );
    expect(cleanedProfileHooks["claude-mem"]).toBeUndefined();
    expect(cleanedProfileHooks["zcode-builtin-guardrail"]).toBeTruthy();
    const cleanedRootHooks = await readJson<Record<string, unknown>>(
      join(legacyProfileDir, "hooks.json"),
    );
    expect(cleanedRootHooks["claude-mem"]).toBeUndefined();
    expect(cleanedRootHooks["keep-root-group"]).toBeTruthy();
    const cleanedMcp = await readJson<{ mcpServers: Record<string, unknown> }>(
      join(legacyProfileDir, "config", "mcp_config.json"),
    );
    expect(cleanedMcp.mcpServers["claude-mem"]).toBeUndefined();
    expect(cleanedMcp.mcpServers["keep-mcp"]).toBeTruthy();
    const cleanedLegacyMcp = await readJson<{ mcpServers: Record<string, unknown> }>(
      join(legacyProfileDir, "config", "mcp.json"),
    );
    expect(cleanedLegacyMcp.mcpServers["claude-mem"]).toBeUndefined();
    expect(cleanedLegacyMcp.mcpServers["keep-legacy-mcp"]).toBeTruthy();

    const healthCheck = await service.checkHealth();
    expect(healthCheck).toMatchObject({ healthy: true, port: 37877 });

    const stopped = await service.stopWorker();
    expect(stopped.workerPort).toBe(37877);
    await expect(readFile(join(dataDir, "worker.pid"), "utf8")).rejects.toThrow();

    // 统一后端开启时，原生 memoryEnabled 在 runtime config 中被强制关闭。
    expect(
      resolveEffectiveNativeMemoryEnabled({ memoryEnabled: true, claudeMemEnabled: true }),
    ).toBe(false);
    expect(resolveEffectiveNativeMemoryEnabled({ memoryEnabled: true })).toBe(true);
    const configResult = createConfig({
      env: {},
      skipUserConfig: true,
      workingDirectory: workspace,
    });
    const resolved = resolveAppRuntimeConfig({
      cliStorageRoot: join(root, "storage"),
      configResult,
      mcpConfiguration: { enabled: false, servers: {} },
      options: {
        env: { HOME: home, USERPROFILE: home },
        runtimeConfig: { memory: { enabled: true } },
      },
      claudeMemEnabled: true,
      subagentOutputRootDir: join(root, "agents"),
      subagentProfiles: [],
      workingDirectory: workspace,
    });
    expect(resolved.runtimeConfig.memory?.enabled).toBe(false);
    expect(resolved.runtimeConfig.memory?.memoryPromptMode).toBe("claude-mem");
  });

  it("updates searchByMeaning, autoUpdateEnabled, redactEnabled, rulesInjectMode and strips legacy chroma keys", async () => {
    const root = await createTempRoot("zcode-claude-mem-update-");
    const home = join(root, "home");
    await mkdir(home, { recursive: true });
    const settingsPath = join(home, ".zcode", "claude-mem", "settings.json");
    await writeJson(settingsPath, {
      enabled: true,
      providerId: "zai-provider",
      modelId: "glm-5",
      apiBaseUrl: "https://api.z.example/v1",
      apiKey: "test-key",
      workerPort: CLAUDE_MEM_DEFAULT_WORKER_PORT,
      chromaEnabled: false,
      CLAUDE_MEM_CHROMA_ENABLED: "false",
      env: { CLAUDE_MEM_CHROMA_ENABLED: "false" },
    });
    const health = createHealthFetch(CLAUDE_MEM_DEFAULT_WORKER_PORT, true);
    let killCount = 0;
    const service = createClaudeMemService({
      env: { HOME: home, USERPROFILE: home },
      homeDir: home,
      pluginRoot: join(home, ".zcode", "v2", "claude-mem"),
      bunBinary: join(home, ".bun", "bin", "bun"),
      bunVersion: "1.4.5",
      fetch: health.fetch,
      killProcess: () => {
        killCount += 1;
      },
      isProcessAlive: () => false,
      requestTimeoutMs: 200,
    });

    // 仅切换托管层 autoUpdateEnabled 不重启 Worker，且保持插件内 CLAUDE_MEM_AUTO_UPDATE="false"。
    await service.updateSettings({ autoUpdateEnabled: false });
    expect(killCount).toBe(0);
    let settings = await readJson<Record<string, unknown>>(settingsPath);
    expect(settings).toMatchObject({ searchByMeaning: true, autoUpdateEnabled: false });
    expect("chromaEnabled" in settings).toBe(false);
    expect("CLAUDE_MEM_CHROMA_ENABLED" in settings).toBe(false);
    let env = settings.env as Record<string, string>;
    expect("CLAUDE_MEM_CHROMA_ENABLED" in env).toBe(false);
    expect(env.CLAUDE_MEM_SEARCH_BY_MEANING).toBe("true");
    expect(env.CLAUDE_MEM_AUTO_UPDATE).toBe("false");
    expect(await service.getStatus()).toMatchObject({
      searchByMeaning: true,
      autoUpdateEnabled: false,
    });

    await service.updateSettings({ searchByMeaning: false });
    settings = await readJson<Record<string, unknown>>(settingsPath);
    expect(settings).toMatchObject({ searchByMeaning: false });
    expect(settings.CLAUDE_MEM_SEARCH_BY_MEANING).toBe("false");
    env = settings.env as Record<string, string>;
    expect(env.CLAUDE_MEM_SEARCH_BY_MEANING).toBe("false");
    expect("CLAUDE_MEM_CHROMA_ENABLED" in env).toBe(false);
    expect(await service.getStatus()).toMatchObject({
      searchByMeaning: false,
    });

    await service.updateSettings({ redactEnabled: true, rulesInjectMode: "smart" });
    settings = await readJson<Record<string, unknown>>(settingsPath);
    expect(settings).toMatchObject({ redactEnabled: true, rulesInjectMode: "smart" });
    expect(settings.CLAUDE_MEM_REDACT_ENABLED).toBe("true");
    expect(settings.CLAUDE_MEM_REDACT_GENERIC_ENABLED).toBe("true");
    expect(settings.CLAUDE_MEM_RULES_INJECT_MODE).toBe("smart");
    env = settings.env as Record<string, string>;
    expect(env.CLAUDE_MEM_REDACT_ENABLED).toBe("true");
    expect(env.CLAUDE_MEM_REDACT_GENERIC_ENABLED).toBe("true");
    expect(env.CLAUDE_MEM_RULES_INJECT_MODE).toBe("smart");
    expect(await service.getStatus()).toMatchObject({
      redactEnabled: true,
      rulesInjectMode: "smart",
    });

    await service.updateSettings({ idleSleepEnabled: false });
    settings = await readJson<Record<string, unknown>>(settingsPath);
    expect(settings.idleExitSec).toBe(0);
    expect(settings.CLAUDE_MEM_IDLE_EXIT_SEC).toBe("0");
    expect((settings.env as Record<string, string>).CLAUDE_MEM_IDLE_EXIT_SEC).toBe("0");

    await service.updateSettings({ idleSleepEnabled: true });
    settings = await readJson<Record<string, unknown>>(settingsPath);
    expect(settings.idleExitSec).toBe(900);
    expect(settings.CLAUDE_MEM_IDLE_EXIT_SEC).toBe("900");
    expect((settings.env as Record<string, string>).CLAUDE_MEM_IDLE_EXIT_SEC).toBe("900");
  });

  it("discovers top-level CLAUDE_MEM_WORKER_PORT and defaults to 37877", async () => {
    const root = await createTempRoot("zcode-claude-mem-port-");
    const home = join(root, "home");
    await mkdir(home, { recursive: true });
    const settingsPath = join(home, ".zcode", "claude-mem", "settings.json");
    await writeJson(settingsPath, {
      enabled: true,
      providerId: "zai-provider",
      modelId: "glm-5",
      apiBaseUrl: "https://api.z.example/v1",
      apiKey: "test-key",
      CLAUDE_MEM_WORKER_PORT: 41234,
      env: { CLAUDE_MEM_WORKER_PORT: "41235" },
    });
    const requests: string[] = [];
    const fetchImpl = (async (input: unknown) => {
      const url = requestUrl(input);
      requests.push(url);
      if (url.startsWith("http://127.0.0.1:41234/")) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ status: "ok" }),
        } as Response;
      }
      return { ok: false, status: 503, text: async () => "" } as Response;
    }) as typeof fetch;
    const service = createClaudeMemService({
      env: { HOME: home, USERPROFILE: home },
      homeDir: home,
      fetch: fetchImpl,
      requestTimeoutMs: 200,
      killProcess: () => undefined,
      isProcessAlive: () => false,
    });
    const health = await service.checkHealth();
    expect(health).toMatchObject({ healthy: true, port: 41234 });
    expect(requests[0]).toContain("127.0.0.1:41234");

    expect(CLAUDE_MEM_DEFAULT_WORKER_PORT).toBe(37877);
    const freshService = createClaudeMemService({
      env: { HOME: home, USERPROFILE: home },
      homeDir: home,
      dataDir: join(root, "fresh-data"),
      fetch: notFoundFetch,
      requestTimeoutMs: 50,
      killProcess: () => undefined,
      isProcessAlive: () => false,
    });
    expect((await freshService.getStatus()).workerPort).toBe(37877);
  });

  it("detects Windows Bun < 1.4.5 leak risk and stays false for >= 1.4.5 or non-Windows", async () => {
    expect(CLAUDE_MEM_MIN_SAFE_BUN_VERSION_WINDOWS).toBe("1.4.5");
    expect(isWindowsBunLeakVersion("1.3.12", "win32")).toBe(true);
    expect(isWindowsBunLeakVersion("1.3.8", "win32")).toBe(true);
    expect(isWindowsBunLeakVersion("1.4.4", "win32")).toBe(true);
    expect(isWindowsBunLeakVersion("v1.3.12", "win32")).toBe(true);
    expect(isWindowsBunLeakVersion("1.4.5", "win32")).toBe(false);
    expect(isWindowsBunLeakVersion("1.5.0", "win32")).toBe(false);
    expect(isWindowsBunLeakVersion("1.3.12", "linux")).toBe(false);
    expect(isWindowsBunLeakVersion("1.3.12", "darwin")).toBe(false);
    expect(isWindowsBunLeakVersion(undefined, "win32")).toBe(false);
    expect(isWindowsBunLeakVersion("not-a-version", "win32")).toBe(false);

    const root = await createTempRoot("zcode-claude-mem-bun-leak-");
    const home = join(root, "home");
    await mkdir(home, { recursive: true });
    const makeService = (options: {
      readonly platform?: NodeJS.Platform;
      readonly bunVersion?: string;
      readonly runner?: ClaudeMemCommandRunner;
    }) =>
      createClaudeMemService({
        env: { HOME: home, USERPROFILE: home },
        homeDir: home,
        bunBinary: join(home, ".bun", "bin", "bun"),
        fetch: notFoundFetch,
        requestTimeoutMs: 50,
        killProcess: () => undefined,
        isProcessAlive: () => false,
        ...(options.platform ? { platform: options.platform } : {}),
        ...(options.bunVersion !== undefined ? { bunVersion: options.bunVersion } : {}),
        ...(options.runner ? { runner: options.runner } : {}),
      });

    expect(
      await makeService({ platform: "win32", bunVersion: "1.3.12" }).getStatus(),
    ).toMatchObject({
      bunVersion: "1.3.12",
      bunLeakWarning: true,
    });
    expect(await makeService({ platform: "win32", bunVersion: "1.4.5" }).getStatus()).toMatchObject(
      {
        bunVersion: "1.4.5",
        bunLeakWarning: false,
      },
    );
    expect(
      await makeService({ platform: "linux", bunVersion: "1.3.12" }).getStatus(),
    ).toMatchObject({
      bunVersion: "1.3.12",
      bunLeakWarning: false,
    });
    const versionRunner: ClaudeMemCommandRunner = {
      async run(_command, args) {
        if (args.includes("--version")) {
          return { exitCode: 0, stdout: "v1.3.12\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };
    expect(
      await makeService({ platform: "win32", runner: versionRunner }).getStatus(),
    ).toMatchObject({
      bunVersion: "1.3.12",
      bunLeakWarning: true,
    });
  });

  it("upgrades Windows Bun via single-flight stop -> bun upgrade -> verify -> restart and restores worker on failure", async () => {
    const root = await createTempRoot("zcode-claude-mem-bun-upgrade-");
    const home = join(root, "home");
    const dataDir = join(root, "claude-mem-data");
    const settingsPath = join(dataDir, "settings.json");
    const pluginDir = join(home, ".zcode", "v2", "claude-mem");
    const bunPath = join(home, ".bun", "bin", "bun.exe");
    await mkdir(join(pluginDir, "scripts"), { recursive: true });
    await writeFile(join(pluginDir, "scripts", "worker-service.cjs"), "// worker\n", "utf8");
    await mkdir(dataDir, { recursive: true });
    await writeJson(settingsPath, {
      enabled: true,
      providerId: "zai-provider",
      modelId: "glm-5",
      apiBaseUrl: "https://api.z.example/v1",
      apiKey: "test-key",
      workerPort: CLAUDE_MEM_DEFAULT_WORKER_PORT,
    });

    // 1) 成功路径：先停旧 worker（等 PID 退出），并发点击只执行一次 bun upgrade，再重启新 worker。
    let currentVersion = "1.3.12";
    let workerHealthy = true;
    let workerPidAlive = true;
    let upgradeCalls = 0;
    const events: string[] = [];
    await writeFile(join(dataDir, "worker.pid"), JSON.stringify({ pid: 4321, port: CLAUDE_MEM_DEFAULT_WORKER_PORT }), "utf8");
    const upgradeGate = Promise.withResolvers<void>();
    const runner: ClaudeMemCommandRunner = {
      async run(command, args) {
        if (args.includes("--version")) {
          return { exitCode: 0, stdout: `${currentVersion}\n`, stderr: "" };
        }
        if (args[0] === "upgrade") {
          upgradeCalls += 1;
          events.push(`upgrade:${command}:${workerPidAlive ? "alive" : "exited"}`);
          await upgradeGate.promise;
          currentVersion = "1.5.0";
          return { exitCode: 0, stdout: "Congrats! You're already on the latest version of Bun (v1.5.0)\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };
    const fetchMock: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/health") && workerHealthy) {
        return new Response(JSON.stringify({ status: "ok", version: "1.0.0" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error("ECONNREFUSED");
    };
    const service = createClaudeMemService({
      env: { HOME: home, USERPROFILE: home },
      homeDir: home,
      dataDir,
      settingsPath,
      managedPluginRoot: pluginDir,
      bunBinary: bunPath,
      platform: "win32",
      runner,
      fetch: fetchMock,
      requestTimeoutMs: 50,
      startTimeoutMs: 500,
      sleep: async () => undefined,
      isProcessAlive: (pid) => pid === 4321 && workerPidAlive,
      killProcess: (pid) => {
        events.push(`kill:${pid}`);
        workerPidAlive = false;
        workerHealthy = false;
      },
      spawnWorker: (input) => {
        events.push(`spawn:${input.command}`);
        workerHealthy = true;
        return { pid: 9876, kill: () => undefined };
      },
    });
    const memoryService = createMemoryService({ claudeMem: service });

    const firstFlight = service.upgradeBun();
    const secondFlight = memoryService.upgradeClaudeMemBun!();
    await new Promise((resolve) => setTimeout(resolve, 20));
    upgradeGate.resolve();
    const [firstStatus, secondStatus] = await Promise.all([firstFlight, secondFlight]);
    expect(upgradeCalls).toBe(1);
    expect(events).toEqual([
      "kill:4321",
      `upgrade:${bunPath}:exited`,
      `spawn:${bunPath}`,
    ]);
    expect(firstStatus).toMatchObject({
      bunVersion: "1.5.0",
      bunLeakWarning: false,
      workerHealthy: true,
    });
    expect(secondStatus.bunVersion).toBe("1.5.0");

    // 2) 命令失败：尽力恢复旧 worker，并透出 stderr 摘要。
    currentVersion = "1.3.12";
    workerHealthy = true;
    let restoredSpawns = 0;
    const failingService = createClaudeMemService({
      env: { HOME: home, USERPROFILE: home },
      homeDir: home,
      dataDir,
      settingsPath,
      managedPluginRoot: pluginDir,
      bunBinary: bunPath,
      platform: "win32",
      runner: {
        async run(_command, args) {
          if (args.includes("--version")) {
            return { exitCode: 0, stdout: `${currentVersion}\n`, stderr: "" };
          }
          return { exitCode: 1, stdout: "", stderr: "error: Failed to connect to github.com\n" };
        },
      },
      fetch: fetchMock,
      requestTimeoutMs: 50,
      startTimeoutMs: 500,
      sleep: async () => undefined,
      isProcessAlive: () => false,
      killProcess: () => {
        workerHealthy = false;
      },
      spawnWorker: () => {
        restoredSpawns += 1;
        workerHealthy = true;
        return { pid: 5555, kill: () => undefined };
      },
    });
    await expect(failingService.upgradeBun()).rejects.toMatchObject({
      name: "ClaudeMemServiceError",
      code: "CLAUDE_MEM_BUN_UPGRADE_FAILED",
      message: expect.stringContaining("Failed to connect to github.com"),
    });
    expect(restoredSpawns).toBe(1);
    expect(workerHealthy).toBe(true);

    // 3) 升级后版本仍 < 1.4.5：拒绝静默吞掉，恢复 worker 并返回明确诊断错误。
    restoredSpawns = 0;
    const staleVersionService = createClaudeMemService({
      env: { HOME: home, USERPROFILE: home },
      homeDir: home,
      dataDir,
      settingsPath,
      managedPluginRoot: pluginDir,
      bunBinary: bunPath,
      platform: "win32",
      runner: {
        async run(_command, args) {
          if (args.includes("--version")) {
            return { exitCode: 0, stdout: "1.3.12\n", stderr: "" };
          }
          return { exitCode: 0, stdout: "ok\n", stderr: "" };
        },
      },
      fetch: fetchMock,
      requestTimeoutMs: 50,
      startTimeoutMs: 500,
      sleep: async () => undefined,
      isProcessAlive: () => false,
      killProcess: () => {
        workerHealthy = false;
      },
      spawnWorker: () => {
        restoredSpawns += 1;
        workerHealthy = true;
        return { pid: 6666, kill: () => undefined };
      },
    });
    await expect(staleVersionService.upgradeBun()).rejects.toMatchObject({
      name: "ClaudeMemServiceError",
      code: "CLAUDE_MEM_BUN_UPGRADE_FAILED",
      message: expect.stringContaining("1.4.5"),
    });
    expect(restoredSpawns).toBe(1);
  });

  it("ignores external ~/.claude/plugins caches, checks updates, atomically upgrades with DB backups and auto-updates same-major only", async () => {
    expect(evaluateClaudeMemPluginUpdate("17.20.1", "17.20.5")).toEqual({
      updateAvailable: true,
      isMajorUpgrade: false,
      canAutoUpdate: true,
    });
    expect(evaluateClaudeMemPluginUpdate("17.20.5", "18.0.0")).toEqual({
      updateAvailable: true,
      isMajorUpgrade: true,
      canAutoUpdate: false,
    });
    expect(evaluateClaudeMemPluginUpdate("17.20.5", "17.20.5")).toEqual({
      updateAvailable: false,
      isMajorUpgrade: false,
      canAutoUpdate: false,
    });

    const root = await createTempRoot("zcode-claude-mem-plugin-upgrade-");
    const home = join(root, "home");
    const dataDir = join(home, ".zcode", "claude-mem");
    const settingsPath = join(dataDir, "settings.json");
    const dbPath = join(dataDir, "claude-mem.db");
    const managedDir = join(home, ".zcode", "v2", "claude-mem");
    const bunPath = join(home, ".bun", "bin", "bun.exe");

    // 1) 即使 ~/.claude/plugins 下有旧版 17.2.4，Zeno 托管目录不存在时绝不回退复用。
    const legacyExternalDir = join(
      home,
      ".claude",
      "plugins",
      "cache",
      "thedotmack",
      "claude-mem",
      "17.2.4",
    );
    await mkdir(join(legacyExternalDir, "scripts"), { recursive: true });
    await writeFile(join(legacyExternalDir, "scripts", "worker-service.cjs"), "// old\n", "utf8");
    const isolatedProbe = createClaudeMemService({
      env: { HOME: home, USERPROFILE: home },
      homeDir: home,
      dataDir,
      settingsPath,
      dbPath,
      managedPluginRoot: managedDir,
      bunBinary: bunPath,
      bunVersion: "1.5.0",
      fetch: notFoundFetch,
      requestTimeoutMs: 50,
      killProcess: () => undefined,
      isProcessAlive: () => false,
    });
    expect(await isolatedProbe.getStatus()).toMatchObject({ pluginInstalled: false });

    // 准备已安装托管目录 v17.20.1、数据库与带旧 Chroma 字段的 settings.json。
    const seedManagedPlugin = async (dir: string, version: string) => {
      const pkgDir = join(dir, "node_modules", "claude-mem");
      await mkdir(join(pkgDir, "plugin", "scripts"), { recursive: true });
      await writeJson(join(pkgDir, "package.json"), { name: "claude-mem", version });
      await writeFile(
        join(pkgDir, "plugin", "scripts", "worker-service.cjs"),
        `// worker ${version}\n`,
        "utf8",
      );
    };
    await seedManagedPlugin(managedDir, "17.20.1");
    await mkdir(dataDir, { recursive: true });
    await writeFile(dbPath, "sqlite-content", "utf8");
    await writeFile(
      join(dataDir, "worker.pid"),
      JSON.stringify({ pid: 4321, port: CLAUDE_MEM_DEFAULT_WORKER_PORT }),
      "utf8",
    );
    await writeJson(settingsPath, {
      enabled: true,
      providerId: "zai-provider",
      modelId: "glm-5",
      apiBaseUrl: "https://api.z.example/v1",
      apiKey: "test-key",
      workerPort: CLAUDE_MEM_DEFAULT_WORKER_PORT,
      chromaEnabled: false,
      CLAUDE_MEM_CHROMA_ENABLED: "false",
      env: { CLAUDE_MEM_CHROMA_ENABLED: "false" },
    });

    let nowMs = 1_700_000_000_000;
    let latestVersion = "17.20.5";
    let workerHealthy = true;
    let installMode: "ok" | "fail" | "legacy" = "fail";
    let installCount = 0;
    let killCount = 0;
    let spawnCount = 0;
    const healthFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/health") && workerHealthy) {
        return new Response(JSON.stringify({ status: "ok", version: "17.20.1" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error("ECONNREFUSED");
    };
    const service = createClaudeMemService({
      env: { HOME: home, USERPROFILE: home },
      homeDir: home,
      dataDir,
      settingsPath,
      dbPath,
      managedPluginRoot: managedDir,
      bunBinary: bunPath,
      bunVersion: "1.5.0",
      now: () => nowMs,
      fetch: healthFetch,
      resolveLatestPluginVersion: async () => latestVersion,
      requestTimeoutMs: 50,
      startTimeoutMs: 500,
      sleep: async () => undefined,
      isProcessAlive: () => false,
      killProcess: () => {
        killCount += 1;
        workerHealthy = false;
      },
      spawnWorker: () => {
        spawnCount += 1;
        workerHealthy = true;
        return { pid: 7777, kill: () => undefined };
      },
      pluginInstaller: async ({ managedPluginDir: staging }) => {
        installCount += 1;
        if (installMode === "fail") {
          throw new Error("network unreachable");
        }
        await seedManagedPlugin(staging, installMode === "legacy" ? "17.2.4" : latestVersion);
      },
    });
    const memoryService = createMemoryService({ claudeMem: service });

    // 2) 检查更新（发现同主版本 17.20.5）
    const check1 = await memoryService.checkClaudeMemPluginUpdate!({ force: true });
    expect(check1).toMatchObject({
      currentVersion: "17.20.1",
      latestVersion: "17.20.5",
      updateAvailable: true,
      isMajorUpgrade: false,
      canAutoUpdate: true,
    });
    expect(await service.getStatus()).toMatchObject({
      pluginVersion: "17.20.1",
      latestPluginVersion: "17.20.5",
      pluginUpdateAvailable: true,
      pluginUpdateMajor: false,
    });

    // 3) staging 失败或试图装回 < 17.5.0 旧版：不中断运行中 Worker、不破坏原目录。
    await expect(service.upgradePlugin()).rejects.toMatchObject({
      code: "CLAUDE_MEM_PLUGIN_UPGRADE_FAILED",
      message: expect.stringContaining("network unreachable"),
    });
    expect(killCount).toBe(0);
    expect(workerHealthy).toBe(true);
    installMode = "legacy";
    await expect(service.upgradePlugin()).rejects.toMatchObject({
      code: "CLAUDE_MEM_PLUGIN_UPGRADE_FAILED",
      message: expect.stringContaining("17.5.0"),
    });
    expect(killCount).toBe(0);

    // 4) 成功原子升级（并发单飞只跑一次安装）：备份 DB、清除旧 Chroma 键、重启 Worker、状态更新。
    installMode = "ok";
    installCount = 0;
    const [upA, upB] = await Promise.all([
      service.upgradePlugin(),
      memoryService.upgradeClaudeMemPlugin!(),
    ]);
    expect(installCount).toBe(1);
    expect(spawnCount).toBe(1);
    expect(upA).toMatchObject({
      pluginVersion: "17.20.5",
      pluginUpdateAvailable: false,
      workerHealthy: true,
    });
    expect(upB.pluginVersion).toBe("17.20.5");
    const cleanedSettings = await readJson<Record<string, unknown>>(settingsPath);
    expect("chromaEnabled" in cleanedSettings).toBe(false);
    expect("CLAUDE_MEM_CHROMA_ENABLED" in cleanedSettings).toBe(false);
    const backupsAfterFirst = (await readdir(join(dataDir, "backups"))).filter((f) =>
      f.endsWith(".db"),
    );
    expect(backupsAfterFirst.length).toBe(1);

    // 连续 4 次升级验证 DB 备份最多只保留最近 3 份，避免磁盘堆积。
    for (const nextVer of ["17.20.6", "17.20.7", "17.20.8"]) {
      nowMs += 10_000;
      latestVersion = nextVer;
      await service.upgradePlugin();
    }
    const backupsAfterMany = (await readdir(join(dataDir, "backups"))).filter((f) =>
      f.endsWith(".db"),
    );
    expect(backupsAfterMany.length).toBe(3);

    // 5) 后台受控自动更新：跨主版本 18.0.0 不自动升级，仅缓存提示；同主版本 17.20.9 静默自动升级。
    nowMs += 48 * 60 * 60 * 1000;
    latestVersion = "18.0.0";
    expect(await service.runAutoUpdateCheckIfDue()).toBe(false);
    expect(await service.getStatus()).toMatchObject({
      pluginVersion: "17.20.8",
      latestPluginVersion: "18.0.0",
      pluginUpdateAvailable: true,
      pluginUpdateMajor: true,
    });

    // 节流期内（< 24h）再次触发应跳过。
    latestVersion = "17.20.9";
    expect(await service.runAutoUpdateCheckIfDue()).toBe(false);

    // 超过 24h 后检测到同主版本 17.20.9 → 自动静默升级成功。
    nowMs += 25 * 60 * 60 * 1000;
    expect(await service.runAutoUpdateCheckIfDue()).toBe(true);
    expect(await service.getStatus()).toMatchObject({
      pluginVersion: "17.20.9",
      pluginUpdateAvailable: false,
    });
    service.dispose();
  });

  it("downloads managed Bun to <zcodeHome>/v2/bun with proxy env without touching external WinGet bun", async () => {
    const root = await createTempRoot("zcode-claude-mem-managed-bun-");
    const home = join(root, "home");
    const externalBinDir = join(root, "winget-bin");
    const externalBunPath = join(externalBinDir, "bun.exe");
    const managedBunDir = join(home, ".zcode", "v2", "bun");
    await mkdir(externalBinDir, { recursive: true });
    await writeFile(externalBunPath, "external-winget-1.3.12", "utf8");

    const seenProxyEnvs: Array<string | undefined> = [];
    const seenDownloadUrls: string[] = [];
    const service = createClaudeMemService({
      env: { HOME: home, USERPROFILE: home, PATH: externalBinDir },
      homeDir: home,
      managedBunRoot: managedBunDir,
      platform: "win32",
      bunReleaseBaseUrl: "https://mirror.example/bun-releases",
      resolveProxyEnv: async () => ({
        HTTP_PROXY: "http://127.0.0.1:7892",
        HTTPS_PROXY: "http://127.0.0.1:7892",
      }),
      fetch: async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.startsWith("https://mirror.example/bun-releases/")) {
          seenDownloadUrls.push(url);
          return new Response(new Uint8Array([0x50, 0x4b, 0x05, 0x06]), { status: 200 });
        }
        throw new Error("ECONNREFUSED");
      },
      runner: {
        async run(command, args, options) {
          seenProxyEnvs.push(options?.env?.HTTPS_PROXY);
          if (command === "tar.exe" && args[0] === "-xf") {
            const destDir = args[3]!;
            await mkdir(join(destDir, "bun-windows-x64"), { recursive: true });
            await writeFile(join(destDir, "bun-windows-x64", "bun.exe"), "managed-1.5.0", "utf8");
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          if (args.includes("--version")) {
            if (command === externalBunPath) {
              return { exitCode: 0, stdout: "1.3.12\n", stderr: "" };
            }
            return { exitCode: 0, stdout: "1.5.0\n", stderr: "" };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
      requestTimeoutMs: 50,
      killProcess: () => undefined,
      isProcessAlive: () => false,
    });

    // 升级前命中外部 WinGet 旧版 1.3.12，存在泄漏警告。
    expect(await service.getStatus()).toMatchObject({
      bunInstalled: true,
      bunPath: externalBunPath,
      bunVersion: "1.3.12",
      bunLeakWarning: true,
    });

    // 一键升级：下载并激活到托管目录，不触碰外部 WinGet 文件，且之后优先命中托管 Bun 1.5.0。
    const after = await service.upgradeBun();
    expect(seenDownloadUrls).toEqual(["https://mirror.example/bun-releases/bun-windows-x64.zip"]);
    expect(seenProxyEnvs).toContain("http://127.0.0.1:7892");
    expect(await readFile(externalBunPath, "utf8")).toBe("external-winget-1.3.12");
    expect(after).toMatchObject({
      bunInstalled: true,
      bunPath: join(managedBunDir, "bin", "bun.exe"),
      bunVersion: "1.5.0",
      bunLeakWarning: false,
    });
  });

  it("isolates loopback fetch from networkFetch for health, update checks and managed Bun downloads", async () => {
    const root = await createTempRoot("zcode-claude-mem-fetch-isolation-");
    const home = join(root, "home");
    const dataDir = join(home, ".zcode", "claude-mem");
    const settingsPath = join(dataDir, "settings.json");
    const pluginDir = join(home, ".zcode", "v2", "claude-mem");
    const managedBunDir = join(home, ".zcode", "v2", "bun");
    await mkdir(join(pluginDir, "node_modules", "claude-mem", "plugin", "scripts"), {
      recursive: true,
    });
    await writeJson(join(pluginDir, "node_modules", "claude-mem", "package.json"), {
      name: "claude-mem",
      version: "17.20.1",
    });
    await writeFile(
      join(pluginDir, "node_modules", "claude-mem", "plugin", "scripts", "worker-service.cjs"),
      "// worker\n",
      "utf8",
    );
    await mkdir(dataDir, { recursive: true });
    await writeJson(settingsPath, {
      enabled: true,
      providerId: "zai-provider",
      modelId: "glm-5",
      apiBaseUrl: "https://api.z.example/v1",
      apiKey: "test-key",
      workerPort: CLAUDE_MEM_DEFAULT_WORKER_PORT,
    });

    const registryUrl = "https://registry.example/claude-mem/latest";
    const releaseBaseUrl = "https://proxy.example/bun-releases";
    const localCalls: string[] = [];
    const networkCalls: string[] = [];
    const localFetch = (async (input: unknown) => {
      const url = requestUrl(input);
      localCalls.push(url);
      if (
        url.startsWith(`http://127.0.0.1:${CLAUDE_MEM_DEFAULT_WORKER_PORT}/`) &&
        (url.endsWith("/health") || url.endsWith("/api/health"))
      ) {
        return new Response(JSON.stringify({ status: "ok", version: "17.20.5" }), { status: 200 });
      }
      throw new Error(`unexpected loopback fetch: ${url}`);
    }) as typeof fetch;
    const networkFetch = (async (input: unknown) => {
      const url = requestUrl(input);
      networkCalls.push(url);
      if (url === registryUrl) {
        return new Response(JSON.stringify({ version: "17.20.9" }), { status: 200 });
      }
      if (url === `${releaseBaseUrl}/bun-windows-x64.zip`) {
        return new Response(new Uint8Array([0x50, 0x4b, 0x05, 0x06]), { status: 200 });
      }
      throw new Error(`unexpected network fetch: ${url}`);
    }) as typeof fetch;

    const service = createClaudeMemService({
      env: { HOME: home, USERPROFILE: home },
      homeDir: home,
      dataDir,
      settingsPath,
      managedPluginRoot: pluginDir,
      managedBunRoot: managedBunDir,
      platform: "win32",
      bunReleaseBaseUrl: releaseBaseUrl,
      npmRegistryUrl: registryUrl,
      fetch: localFetch,
      networkFetch,
      requestTimeoutMs: 50,
      startTimeoutMs: 300,
      sleep: async () => undefined,
      isProcessAlive: () => false,
      killProcess: () => undefined,
      runner: {
        async run(command, args) {
          if (command === "tar.exe" && args[0] === "-xf") {
            const destDir = args[3]!;
            await mkdir(join(destDir, "bun-windows-x64"), { recursive: true });
            await writeFile(join(destDir, "bun-windows-x64", "bun.exe"), "managed-1.5.0", "utf8");
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          if (args.includes("--version")) {
            return { exitCode: 0, stdout: "1.5.0\n", stderr: "" };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
    });

    await service.getStatus();
    expect(localCalls.length).toBeGreaterThan(0);
    expect(localCalls.every((url) => url.startsWith("http://127.0.0.1:"))).toBe(true);
    expect(networkCalls).toEqual([]);

    localCalls.length = 0;
    await service.checkHealth();
    expect(localCalls.length).toBeGreaterThan(0);
    expect(networkCalls).toEqual([]);

    localCalls.length = 0;
    networkCalls.length = 0;
    const update = await service.checkPluginUpdate({ force: true });
    expect(update).toMatchObject({
      currentVersion: "17.20.1",
      latestVersion: "17.20.9",
      updateAvailable: true,
      canAutoUpdate: true,
    });
    expect(networkCalls).toEqual([registryUrl]);
    // checkPluginUpdate 仍需本地健康探测，但外网 registry 只能走 networkFetch。
    expect(localCalls.every((url) => url.startsWith("http://127.0.0.1:"))).toBe(true);

    localCalls.length = 0;
    networkCalls.length = 0;
    const upgraded = await service.upgradeBun();
    expect(upgraded).toMatchObject({
      bunVersion: "1.5.0",
      bunPath: join(managedBunDir, "bin", "bun.exe"),
      bunLeakWarning: false,
    });
    expect(networkCalls).toEqual([`${releaseBaseUrl}/bun-windows-x64.zip`]);
    // 托管下载只走 networkFetch，本地 Worker 探测与重启仍只走 loopback fetch。
    expect(localCalls.every((url) => url.startsWith("http://127.0.0.1:"))).toBe(true);
  });

  it("starts managed worker with --daemon without prewriting worker.pid, cleans stale pid and falls back only when missing", async () => {
    const root = await createTempRoot("zcode-claude-mem-daemon-pid-");
    const home = join(root, "home");
    const dataDir = join(home, ".zcode", "claude-mem");
    const settingsPath = join(dataDir, "settings.json");
    const pluginDir = join(home, ".zcode", "v2", "claude-mem");
    const bunPath = join(home, ".bun", "bin", "bun.exe");
    const workerScript = join(pluginDir, "scripts", "worker-service.cjs");
    const port = CLAUDE_MEM_DEFAULT_WORKER_PORT;
    await mkdir(join(pluginDir, "scripts"), { recursive: true });
    await writeFile(workerScript, "// worker\n", "utf8");
    await mkdir(dataDir, { recursive: true });
    const settings = {
      enabled: true,
      providerId: "zai-provider",
      modelId: "glm-5",
      apiBaseUrl: "https://api.z.example/v1",
      apiKey: "test-key",
      workerPort: port,
    };
    await writeJson(settingsPath, settings);
    await writeJson(join(dataDir, "worker.pid"), { pid: 999999, port });

    let spawned = false;
    let pidExistedDuringSpawn = true;
    const spawnCalls: ClaudeMemWorkerSpawnInput[] = [];
    const healthFetch = (async (input: unknown) => {
      const url = requestUrl(input);
      if (
        spawned &&
        url.startsWith(`http://127.0.0.1:${port}/`) &&
        (url.endsWith("/health") || url.endsWith("/api/health"))
      ) {
        return new Response(JSON.stringify({ status: "ok", version: "17.20.5" }), { status: 200 });
      }
      return new Response("unhealthy", { status: 503 });
    }) as typeof fetch;
    const service = createClaudeMemService({
      env: { HOME: home, USERPROFILE: home },
      homeDir: home,
      dataDir,
      settingsPath,
      managedPluginRoot: pluginDir,
      bunBinary: bunPath,
      bunVersion: "1.5.0",
      fetch: healthFetch,
      requestTimeoutMs: 50,
      startTimeoutMs: 300,
      sleep: async () => undefined,
      isProcessAlive: () => false,
      killProcess: () => undefined,
      spawnWorker: async (input) => {
        spawnCalls.push(input);
        pidExistedDuringSpawn = await readFile(join(dataDir, "worker.pid"), "utf8").then(
          () => true,
          () => false,
        );
        spawned = true;
        // 轻量 mock 不写 worker.pid，健康就绪后应由 service 兜底补写。
        return { pid: 4321, kill: () => undefined };
      },
    });

    const status = await service.startWorker();
    expect(status).toMatchObject({ workerHealthy: true, workerPort: port });
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]!.args).toEqual(["--no-install", workerScript, "--daemon"]);
    expect(spawnCalls[0]!.env?.CLAUDE_MEM_WORKER_PORT).toBe(String(port));
    expect(spawnCalls[0]!.env?.CLAUDE_MEM_DATA_DIR).toBe(dataDir);
    expect(pidExistedDuringSpawn).toBe(false);
    expect(await readJson(join(dataDir, "worker.pid"))).toEqual({ pid: 4321, port });

    // 真实 --daemon 已自行写 worker.pid 时，健康就绪后不得覆盖其 PID。
    const dataDirReal = join(home, ".zcode", "claude-mem-real-pid");
    const settingsPathReal = join(dataDirReal, "settings.json");
    await mkdir(dataDirReal, { recursive: true });
    await writeJson(settingsPathReal, settings);
    let spawnedReal = false;
    const realFetch = (async (input: unknown) => {
      const url = requestUrl(input);
      if (
        spawnedReal &&
        url.startsWith(`http://127.0.0.1:${port}/`) &&
        (url.endsWith("/health") || url.endsWith("/api/health"))
      ) {
        return new Response(JSON.stringify({ status: "ok", version: "17.20.5" }), { status: 200 });
      }
      return new Response("unhealthy", { status: 503 });
    }) as typeof fetch;
    const serviceReal = createClaudeMemService({
      env: { HOME: home, USERPROFILE: home },
      homeDir: home,
      dataDir: dataDirReal,
      settingsPath: settingsPathReal,
      managedPluginRoot: pluginDir,
      bunBinary: bunPath,
      bunVersion: "1.5.0",
      fetch: realFetch,
      requestTimeoutMs: 50,
      startTimeoutMs: 300,
      sleep: async () => undefined,
      isProcessAlive: () => false,
      killProcess: () => undefined,
      spawnWorker: async () => {
        await writeJson(join(dataDirReal, "worker.pid"), { pid: 7777, port });
        spawnedReal = true;
        return { pid: 7777, kill: () => undefined };
      },
    });
    await serviceReal.startWorker();
    expect(await readJson(join(dataDirReal, "worker.pid"))).toEqual({ pid: 7777, port });
  });

  it("stops and waits for an old <17.5.0 worker before spawning managed --daemon", async () => {
    const root = await createTempRoot("zcode-claude-mem-old-worker-");
    const home = join(root, "home");
    const dataDir = join(home, ".zcode", "claude-mem");
    const settingsPath = join(dataDir, "settings.json");
    const pluginDir = join(home, ".zcode", "v2", "claude-mem");
    const bunPath = join(home, ".bun", "bin", "bun.exe");
    const workerScript = join(pluginDir, "scripts", "worker-service.cjs");
    const port = CLAUDE_MEM_DEFAULT_WORKER_PORT;
    await mkdir(join(pluginDir, "scripts"), { recursive: true });
    await writeFile(workerScript, "// worker\n", "utf8");
    await mkdir(dataDir, { recursive: true });
    await writeJson(settingsPath, {
      enabled: true,
      providerId: "zai-provider",
      modelId: "glm-5",
      apiBaseUrl: "https://api.z.example/v1",
      apiKey: "test-key",
      workerPort: port,
    });
    await writeJson(join(dataDir, "worker.pid"), { pid: 7777, port });

    let oldAlive = true;
    let oldHealthy = true;
    let newHealthy = false;
    let killedOld = 0;
    let sleptBeforeSpawn = 0;
    let oldAliveAtSpawn: boolean | undefined;
    let pidExistedDuringSpawn = true;
    const spawnCalls: ClaudeMemWorkerSpawnInput[] = [];
    const fetchImpl = (async (input: unknown) => {
      const url = requestUrl(input);
      if (
        url.startsWith(`http://127.0.0.1:${port}/`) &&
        (url.endsWith("/health") || url.endsWith("/api/health"))
      ) {
        if (oldHealthy) {
          return new Response(JSON.stringify({ status: "ok", version: "17.2.4" }), { status: 200 });
        }
        if (newHealthy) {
          return new Response(JSON.stringify({ status: "ok", version: "17.20.5" }), {
            status: 200,
          });
        }
      }
      return new Response("unhealthy", { status: 503 });
    }) as typeof fetch;
    const service = createClaudeMemService({
      env: { HOME: home, USERPROFILE: home },
      homeDir: home,
      dataDir,
      settingsPath,
      managedPluginRoot: pluginDir,
      bunBinary: bunPath,
      bunVersion: "1.5.0",
      fetch: fetchImpl,
      requestTimeoutMs: 50,
      startTimeoutMs: 300,
      sleep: async () => {
        if (spawnCalls.length === 0) {
          sleptBeforeSpawn += 1;
          oldAlive = false;
        }
      },
      isProcessAlive: (pid) => pid === 7777 && oldAlive,
      killProcess: (pid) => {
        if (pid === 7777) {
          killedOld += 1;
          oldHealthy = false;
        }
      },
      spawnWorker: async (input) => {
        spawnCalls.push(input);
        oldAliveAtSpawn = oldAlive;
        pidExistedDuringSpawn = await readFile(join(dataDir, "worker.pid"), "utf8").then(
          () => true,
          () => false,
        );
        await writeJson(join(dataDir, "worker.pid"), { pid: 8888, port });
        newHealthy = true;
        return { pid: 8888, kill: () => undefined };
      },
    });

    const status = await service.startWorker();
    expect(killedOld).toBe(1);
    expect(sleptBeforeSpawn).toBeGreaterThan(0);
    expect(oldAliveAtSpawn).toBe(false);
    expect(pidExistedDuringSpawn).toBe(false);
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]!.args).toEqual(["--no-install", workerScript, "--daemon"]);
    expect(status).toMatchObject({ workerHealthy: true, workerPort: port });
    expect(await readJson(join(dataDir, "worker.pid"))).toEqual({ pid: 8888, port });
  });

  it("prunes expired/excess observations with reinforcement preservation, auto-vacuums, clears project and toggles tool_uses search", async () => {
    const root = await createTempRoot("zcode-claude-mem-prune-");
    const home = join(root, "home");
    const dataDir = join(home, ".zcode", "claude-mem");
    const settingsPath = join(dataDir, "settings.json");
    const dbPath = join(dataDir, "claude-mem.db");
    const pluginDir = join(home, ".zcode", "v2", "claude-mem");
    await mkdir(join(pluginDir, "scripts"), { recursive: true });
    await writeFile(join(pluginDir, "scripts", "worker-service.cjs"), "// worker\n", "utf8");
    await mkdir(dataDir, { recursive: true });
    await writeJson(settingsPath, {
      enabled: true,
      providerId: "zai-provider",
      modelId: "glm-5",
      apiBaseUrl: "https://api.z.example/v1",
      apiKey: "test-key",
      workerPort: CLAUDE_MEM_DEFAULT_WORKER_PORT,
      observationRetentionDays: 90,
      maxObservationsPerProject: 2,
      toolUsesRetentionDays: 7,
      toolUsesSearchEnabled: false,
    });

    let nowMs = Date.UTC(2026, 11, 25, 12, 0, 0);
    const dayMs = 24 * 60 * 60 * 1000;
    const bigPayload = "X".repeat(20_000);
    const db = new DatabaseSync(dbPath);
    openDatabases.push(db);
    db.exec(`
      CREATE TABLE observations (
        id INTEGER PRIMARY KEY,
        project TEXT,
        text TEXT,
        created_at_epoch INTEGER,
        last_reinforced TEXT,
        relevance_count INTEGER DEFAULT 0,
        occurrence_count INTEGER DEFAULT 1
      );
      CREATE TABLE observation_files (observation_id INTEGER, path TEXT);
      CREATE TABLE tool_uses (id INTEGER PRIMARY KEY, project TEXT, tool_input TEXT, created_at_epoch INTEGER);
      CREATE TABLE session_summaries (id INTEGER PRIMARY KEY, project TEXT, summary TEXT);
    `);
    const insertObs = db.prepare(
      "INSERT INTO observations (id, project, text, created_at_epoch, last_reinforced, relevance_count) VALUES (?, ?, ?, ?, ?, ?)",
    );
    // proj-a: 1 条超 90 天且未强化（必删）、1 条超 90 天但 10 天前被强化（续命保留）、2 条近期记忆（与续命共 3 条，超 max=2 会淘汰最旧一条）。
    insertObs.run(1, "proj-a", `expired-${bigPayload}`, nowMs - 120 * dayMs, null, 0);
    insertObs.run(2, "proj-a", `reinforced-${bigPayload}`, nowMs - 120 * dayMs, "2026-12-15", 5);
    insertObs.run(3, "proj-a", `recent-old-${bigPayload}`, nowMs - 20 * dayMs, null, 0);
    insertObs.run(4, "proj-a", `recent-new-${bigPayload}`, nowMs - 2 * dayMs, null, 1);
    // proj-b: 1 条近期记忆（保留）
    insertObs.run(5, "proj-b", `keep-b-${bigPayload}`, nowMs - 1 * dayMs, null, 0);
    db.prepare("INSERT INTO observation_files (observation_id, path) VALUES (?, ?)").run(1, "/a.ts");
    db.prepare("INSERT INTO observation_files (observation_id, path) VALUES (?, ?)").run(4, "/b.ts");
    const insertTool = db.prepare(
      "INSERT INTO tool_uses (id, project, tool_input, created_at_epoch) VALUES (?, ?, ?, ?)",
    );
    insertTool.run(10, "proj-a", bigPayload, nowMs - 10 * dayMs);
    insertTool.run(11, "proj-a", "fresh", nowMs - 2 * dayMs);
    insertTool.run(12, "proj-b", "fresh-b", nowMs - 1 * dayMs);
    db.prepare("INSERT INTO session_summaries (id, project, summary) VALUES (?, ?, ?)").run(1, "proj-a", "sum-a");
    db.prepare("INSERT INTO session_summaries (id, project, summary) VALUES (?, ?, ?)").run(2, "proj-b", "sum-b");
    db.close();

    let killCount = 0;
    let spawnCount = 0;
    const service = createClaudeMemService({
      env: { HOME: home, USERPROFILE: home },
      homeDir: home,
      dataDir,
      settingsPath,
      dbPath,
      managedPluginRoot: pluginDir,
      bunBinary: join(home, ".bun", "bin", "bun"),
      bunVersion: "1.5.0",
      now: () => nowMs,
      fetch: notFoundFetch,
      requestTimeoutMs: 50,
      startTimeoutMs: 100,
      sleep: async (ms) => {
        nowMs += ms;
      },
      killProcess: () => {
        killCount += 1;
      },
      spawnWorker: () => {
        spawnCount += 1;
        return { pid: 8888, kill: () => undefined };
      },
      isProcessAlive: () => false,
    });
    const memoryService = createMemoryService({ claudeMem: service });

    // 1) 裁剪 + 自动 VACUUM 缩容
    const pruned = await memoryService.pruneClaudeMemStorage!({ forceVacuum: false });
    expect(pruned.deletedObservations).toBe(2); // id=1 (过期) + id=3 (超出 proj-a 上限 2)
    expect(pruned.deletedToolUses).toBe(1); // id=10 (超 7 天)
    expect(pruned.vacuumed).toBe(true);
    expect(pruned.bytesAfter).toBeLessThan(pruned.bytesBefore);
    expect(pruned.reclaimedBytes).toBeGreaterThan(0);

    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    openDatabases.push(verifyDb);
    const remainingIds = (
      verifyDb.prepare("SELECT id FROM observations ORDER BY id").all() as Array<{ id: number }>
    ).map((r) => r.id);
    // id=2 虽然创建于 120 天前，但 2026-12-15 被强化，成功续命并排在 id=3 之前保留。
    expect(remainingIds).toEqual([2, 4, 5]);
    const remainingFiles = (
      verifyDb.prepare("SELECT observation_id FROM observation_files").all() as Array<{
        observation_id: number;
      }>
    ).map((r) => r.observation_id);
    expect(remainingFiles).toEqual([4]);
    verifyDb.close();

    // 2) 再次运行无新增可删数据时跳过 VACUUM。
    const noopPrune = await service.pruneStorage({ forceVacuum: false });
    expect(noopPrune.deletedObservations).toBe(0);
    expect(noopPrune.deletedToolUses).toBe(0);
    expect(noopPrune.vacuumed).toBe(false);

    // 3) 按项目清空 proj-a 并自动 VACUUM，保留 proj-b 完整数据。
    const cleared = await memoryService.clearClaudeMemProject!("proj-a");
    expect(cleared.deletedObservations).toBe(2);
    expect(cleared.deletedToolUses).toBe(1);
    expect(cleared.vacuumed).toBe(true);
    const verifyAfterClear = new DatabaseSync(dbPath, { readOnly: true });
    openDatabases.push(verifyAfterClear);
    const leftAfterClear = (
      verifyAfterClear.prepare("SELECT id, project FROM observations").all() as Array<{
        id: number;
        project: string;
      }>
    );
    expect(leftAfterClear).toEqual([{ id: 5, project: "proj-b" }]);
    const leftSummaries = (
      verifyAfterClear.prepare("SELECT project FROM session_summaries").all() as Array<{
        project: string;
      }>
    ).map((r) => r.project);
    expect(leftSummaries).toEqual(["proj-b"]);
    verifyAfterClear.close();

    // 4) 仅更新保留策略不重启 Worker；切换 toolUsesSearchEnabled 写入 env 并触发 Worker 重启。
    killCount = 0;
    spawnCount = 0;
    await service.updateSettings({ observationRetentionDays: 60, maxObservationsPerProject: 3000 });
    expect(killCount).toBe(0);
    expect(spawnCount).toBe(0);
    await service.updateSettings({ toolUsesSearchEnabled: true, toolUsesRetentionDays: 14 });
    expect(spawnCount).toBe(1);
    const updatedSettings = await readJson<Record<string, unknown>>(settingsPath);
    const updatedEnv = updatedSettings.env as Record<string, string>;
    expect(updatedSettings).toMatchObject({
      observationRetentionDays: 60,
      maxObservationsPerProject: 3000,
      toolUsesRetentionDays: 14,
      toolUsesSearchEnabled: true,
    });
    expect(updatedEnv.CLAUDE_MEM_TOOL_USES_SEARCH_ENABLED).toBe("true");
    expect(updatedEnv.CLAUDE_MEM_TOOL_USES_RETENTION_DAYS).toBe("14");
    expect(await service.getStatus()).toMatchObject({
      observationRetentionDays: 60,
      maxObservationsPerProject: 3000,
      toolUsesRetentionDays: 14,
      toolUsesSearchEnabled: true,
      databaseSizeBytes: expect.any(Number),
    });
  });

  it("resolves worker-service.cjs across plugin layouts and defaults to the standard path", async () => {
    const root = await createTempRoot("zcode-claude-mem-worker-script-");
    const layouts = [
      join("scripts", "worker-service.cjs"),
      join("plugin", "scripts", "worker-service.cjs"),
      join("node_modules", "claude-mem", "plugin", "scripts", "worker-service.cjs"),
      join("node_modules", "claude-mem", "scripts", "worker-service.cjs"),
      join("scripts", "worker.js"),
    ];
    for (const [index, layout] of layouts.entries()) {
      const pluginDir = join(root, `plugin-${index}`);
      const scriptPath = join(pluginDir, layout);
      await mkdir(join(scriptPath, ".."), { recursive: true });
      await writeFile(scriptPath, "// worker script\n", "utf8");
      expect(await resolveWorkerScriptPath(pluginDir)).toBe(scriptPath);
    }
    const precedenceDir = join(root, "plugin-precedence");
    const rootScript = join(precedenceDir, "scripts", "worker-service.cjs");
    const nestedScript = join(precedenceDir, "plugin", "scripts", "worker-service.cjs");
    await mkdir(join(rootScript, ".."), { recursive: true });
    await mkdir(join(nestedScript, ".."), { recursive: true });
    await writeFile(rootScript, "// root worker\n", "utf8");
    await writeFile(nestedScript, "// nested worker\n", "utf8");
    expect(await resolveWorkerScriptPath(precedenceDir)).toBe(rootScript);

    const emptyDir = join(root, "empty-plugin");
    await mkdir(emptyDir, { recursive: true });
    expect(await resolveWorkerScriptPath(emptyDir)).toBe(
      join(emptyDir, "scripts", "worker-service.cjs"),
    );
  });

  it("explicitly rejects antigravity-acp providers as the claude-mem observer model", async () => {
    const antigravityProviderSettingsService = {
      async getView() {
        return {
          providers: [
            {
              providerId: "antigravity-account",
              providerName: "Antigravity",
              enabled: true,
              executable: true,
              effectiveConfig: {
                api: { type: "antigravity-acp", baseUrl: "https://antigravity.example" },
                access: { apiKey: "antigravity-token" },
              },
              models: [
                {
                  modelId: "gemini-3-pro",
                  enabled: true,
                  executable: true,
                  effectiveConfig: { modelId: "gemini-3-pro" },
                },
              ],
            },
          ],
        };
      },
    };
    await expect(
      resolveClaudeMemObserverModel(
        { providerSettingsService: antigravityProviderSettingsService },
        { providerId: "antigravity-account", modelId: "gemini-3-pro" },
      ),
    ).rejects.toMatchObject({
      name: "ClaudeMemServiceError",
      code: "CLAUDE_MEM_ANTIGRAVITY_OBSERVER_FORBIDDEN",
      message: "Antigravity ACP accounts cannot be used as the claude-mem observer model.",
    });
    await expect(
      resolveClaudeMemObserverModel(
        {
          resolveObserverModel: () => ({
            providerId: "antigravity-account",
            modelId: "gemini-3-pro",
            apiBaseUrl: "https://antigravity.example",
            apiKey: "antigravity-token",
            apiFormat: "antigravity-acp",
          }),
        },
        { providerId: "antigravity-account", modelId: "gemini-3-pro" },
      ),
    ).rejects.toBeInstanceOf(ClaudeMemServiceError);

    expect(() =>
      buildClaudeMemSettings({
        resolved: {
          providerId: "antigravity-account",
          modelId: "gemini-3-pro",
          apiBaseUrl: "https://antigravity.example",
          apiKey: "antigravity-token",
          apiFormat: "antigravity-acp",
        },
        existing: null,
        settingsInput: {},
        defaultWorkerPort: CLAUDE_MEM_DEFAULT_WORKER_PORT,
      }),
    ).toThrowError("Antigravity ACP accounts cannot be used as the claude-mem observer model.");
    expect(() =>
      buildClaudeMemSettings({
        resolved: null,
        existing: {
          providerId: "antigravity-account",
          modelId: "gemini-3-pro",
          apiBaseUrl: "https://antigravity.example",
          apiKey: "antigravity-token",
          apiFormat: "antigravity-acp",
        },
        settingsInput: {},
        defaultWorkerPort: CLAUDE_MEM_DEFAULT_WORKER_PORT,
      }),
    ).toThrowError("Antigravity ACP accounts cannot be used as the claude-mem observer model.");

    const standardProviderSettingsService = {
      async getView() {
        return {
          providers: [
            {
              providerId: "zai-provider",
              providerName: "Z.ai",
              enabled: true,
              executable: true,
              effectiveConfig: {
                api: { type: "anthropic-messages", baseUrl: "https://api.z.example/v1" },
                access: { apiKey: "standard-key" },
              },
              models: [
                {
                  modelId: "glm-5",
                  enabled: true,
                  executable: true,
                  effectiveConfig: { modelId: "glm-5" },
                },
              ],
            },
          ],
        };
      },
    };
    await expect(
      resolveClaudeMemObserverModel(
        { providerSettingsService: standardProviderSettingsService },
        { providerId: "zai-provider", modelId: "glm-5" },
      ),
    ).resolves.toMatchObject({
      providerId: "zai-provider",
      modelId: "glm-5",
      apiFormat: "anthropic-messages",
      apiKey: "standard-key",
    });

    const root = await createTempRoot("zcode-claude-mem-antigravity-service-");
    const home = join(root, "home");
    await mkdir(home, { recursive: true });
    const service = createClaudeMemService({
      env: { HOME: home, USERPROFILE: home },
      homeDir: home,
      providerSettingsService: antigravityProviderSettingsService,
      fetch: notFoundFetch,
      requestTimeoutMs: 50,
      killProcess: () => undefined,
      isProcessAlive: () => false,
    });
    await expect(
      service.installAndConfigure({ providerId: "antigravity-account", modelId: "gemini-3-pro" }),
    ).rejects.toMatchObject({ code: "CLAUDE_MEM_ANTIGRAVITY_OBSERVER_FORBIDDEN" });
  });

  it("maps observer api formats to CLAUDE_MEM_PROVIDER and openai-compatible env keys", () => {
    const openaiSettings = buildClaudeMemSettings({
      resolved: {
        providerId: "openai-provider",
        modelId: "gpt-5",
        apiBaseUrl: "https://api.openai.example/v1",
        apiKey: "openai-key",
        apiFormat: "openai-compatible",
      },
      existing: null,
      settingsInput: { dataDir: "/tmp/zcode-claude-mem" },
      defaultWorkerPort: CLAUDE_MEM_DEFAULT_WORKER_PORT,
    });
    const openaiEnv = openaiSettings.env as Record<string, string>;
    expect(openaiSettings.CLAUDE_MEM_PROVIDER).toBe("openai-compatible");
    expect(openaiEnv.CLAUDE_MEM_PROVIDER).toBe("openai-compatible");
    expect(openaiEnv.CLAUDE_MEM_OPENAI_COMPAT_BASE_URL).toBe("https://api.openai.example/v1");
    expect(openaiEnv.CLAUDE_MEM_OPENAI_COMPAT_API_KEY).toBe("openai-key");
    expect(openaiEnv.CLAUDE_MEM_OPENAI_COMPAT_MODEL).toBe("gpt-5");
    expect(openaiSettings.CLAUDE_MEM_DATA_DIR).toBe("/tmp/zcode-claude-mem");
    expect(openaiEnv.CLAUDE_MEM_DATA_DIR).toBe("/tmp/zcode-claude-mem");

    const geminiSettings = buildClaudeMemSettings({
      resolved: {
        providerId: "gemini-provider",
        modelId: "gemini-3-pro",
        apiBaseUrl: "https://gemini.example/v1",
        apiKey: "gemini-key",
        apiFormat: "google-gemini",
      },
      existing: null,
      settingsInput: {},
      defaultWorkerPort: CLAUDE_MEM_DEFAULT_WORKER_PORT,
    });
    expect(geminiSettings.CLAUDE_MEM_PROVIDER).toBe("gemini");
    expect((geminiSettings.env as Record<string, string>).CLAUDE_MEM_PROVIDER).toBe("gemini");
  });

  it("resolves isolated settings/data paths and idempotently strips legacy claude-mem hooks/MCPs while preserving unrelated config", async () => {
    const root = await createTempRoot("zcode-claude-mem-sync-");
    const home = join(root, "home");
    const zcodeHome = join(root, "zcode-home");
    const pluginDir = join(home, ".zcode", "v2", "claude-mem");
    await mkdir(join(home, ".claude-mem"), { recursive: true });
    await mkdir(join(pluginDir, "scripts"), { recursive: true });
    await mkdir(join(zcodeHome, "claude-mem"), { recursive: true });
    await writeFile(
      join(pluginDir, "plugin.json"),
      JSON.stringify({ name: "claude-mem", version: "1.0.0-test" }),
      "utf8",
    );
    await writeFile(
      join(zcodeHome, "claude-mem", "settings.json"),
      JSON.stringify({
        enabled: true,
        providerId: "zai-provider",
        modelId: "glm-5",
        apiBaseUrl: "https://api.z.example/v1",
        apiKey: "test-key",
      }),
      "utf8",
    );

    expect(
      resolveClaudeMemDataDir({ homeDir: home, zcodeHome, env: { HOME: home, USERPROFILE: home } }),
    ).toBe(join(zcodeHome, CLAUDE_MEM_ZCODE_DATA_SUBDIR));
    expect(
      resolveClaudeMemSettingsPath({
        env: { HOME: home, USERPROFILE: home, ZCODE_HOME: zcodeHome },
      }),
    ).toBe(join(zcodeHome, "claude-mem", "settings.json"));
    expect(resolveClaudeMemSettingsPath({ env: { HOME: home, USERPROFILE: home } })).toBe(
      join(home, ".zcode", "claude-mem", "settings.json"),
    );

    const profileA = join(zcodeHome, "v2", "antigravity", "profiles", "profile-a");
    const profileB = join(zcodeHome, "antigravity-acp", "profiles", "profile-b");
    const profileFresh = join(zcodeHome, "v2", "antigravity", "profiles", "profile-fresh");
    for (const dir of [profileA, profileB, profileFresh]) {
      await mkdir(join(dir, "config"), { recursive: true });
    }
    const builtinGroup = buildAntigravityBuiltinGuardrailGroup({ profileDir: profileA });
    await writeJson(join(profileA, "config", "hooks.json"), {
      "claude-mem": {
        enabled: true,
        mode: "antigravity-cli",
        Stop: [
          {
            hooks: [
              {
                type: "command",
                command:
                  "bun /opt/claude-mem/scripts/hook-runner.js --mode antigravity-cli --event Stop",
                statusMessage: "claude-mem",
              },
            ],
          },
        ],
      },
      "zcode-builtin-guardrail": builtinGroup,
      "zcode-hook-bridge": { enabled: true, PreToolUse: [] },
      "user-plugin-group": { enabled: true, PreToolUse: [] },
    });
    await writeJson(join(profileA, "hooks.json"), {
      "claude-mem": { enabled: true },
      "keep-root-group": { enabled: true },
    });
    await writeJson(join(profileA, "config", "mcp_config.json"), {
      mcpServers: {
        "claude-mem": {
          command: "bun",
          args: ["/opt/claude-mem/scripts/mcp-server.js", "--mode", "antigravity-cli"],
        },
        "keep-mcp": { command: "node", args: ["keep-mcp.js"] },
      },
    });
    await writeJson(join(profileA, "config", "mcp.json"), {
      mcpServers: {
        "claude-mem": {
          command: "bun",
          args: ["/opt/claude-mem/scripts/mcp-server.js", "--mode", "antigravity-cli"],
        },
        "keep-legacy-mcp": { command: "node", args: ["keep-legacy-mcp.js"] },
      },
    });
    await writeJson(join(profileB, "config", "hooks.json"), {
      "claude-mem": { enabled: true, Stop: [] },
      "zcode-builtin-guardrail": builtinGroup,
      "zcode-hook-bridge": { enabled: true, PreToolUse: [] },
    });
    await writeJson(join(profileB, "config", "mcp_config.json"), {
      mcpServers: {
        "claude-mem": {
          command: "bun",
          args: ["/opt/claude-mem/scripts/mcp-server.js", "--mode", "antigravity-cli"],
        },
        "keep-mcp-b": { command: "node", args: ["keep-mcp-b.js"] },
      },
    });
    await writeJson(join(profileFresh, "config", "hooks.json"), {
      "zcode-builtin-guardrail": builtinGroup,
    });
    const freshGroupsBefore = await readFile(join(profileFresh, "config", "hooks.json"), "utf8");

    const nativeConfigPath = join(home, ".zcode", "cli", "config.json");
    await writeJson(nativeConfigPath, {
      hooks: {
        enabled: true,
        events: {
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [
                { type: "command", command: "echo existing-native-hook", enabled: true },
                {
                  type: "command",
                  command:
                    "bun /opt/claude-mem/scripts/hook-runner.js --mode zcode-native --event PreToolUse",
                  enabled: true,
                  statusMessage: "claude-mem",
                  zcodeClaudeMem: true,
                },
              ],
            },
            {
              matcher: "*",
              hooks: [
                {
                  type: "command",
                  command:
                    "bun /opt/claude-mem/plugin/scripts/worker-service.cjs hook zcode pre-tool-use",
                  enabled: true,
                },
              ],
            },
          ],
          SessionStart: [
            {
              hooks: [
                {
                  type: "command",
                  command: "bun /opt/claude-mem/plugin/scripts/worker-service.cjs start",
                  enabled: true,
                },
              ],
            },
            {
              hooks: [{ type: "command", command: "echo keep-session-hook", enabled: true }],
            },
          ],
        },
      },
      mcp: {
        servers: {
          "existing-native-server": {
            type: "stdio",
            command: "node",
            args: ["existing-server.js"],
            enabled: true,
          },
          "claude-mem": {
            type: "stdio",
            command: "bun",
            args: ["/opt/claude-mem/scripts/mcp-server.js", "--mode", "zcode-native"],
          },
        },
      },
    });

    const syncOptions = {
      env: { HOME: home, USERPROFILE: home, ZCODE_HOME: zcodeHome },
      homeDir: home,
      zcodeHome,
      nativeConfigPath,
      bunPath: join(home, ".bun", "bin", "bun"),
      pluginRoot: pluginDir,
    };
    const enabledResult = await syncClaudeMemIntegration(syncOptions);
    expect(enabledResult.enabled).toBe(true);
    expect(enabledResult.nativeHooksChanged).toBe(true);
    expect(enabledResult.nativeMcpChanged).toBe(true);
    expect(enabledResult.profiles).toHaveLength(3);
    const profileAResult = enabledResult.profiles.find((item) => item.profileDir === profileA);
    const profileBResult = enabledResult.profiles.find((item) => item.profileDir === profileB);
    const profileFreshResult = enabledResult.profiles.find(
      (item) => item.profileDir === profileFresh,
    );
    expect(profileAResult).toMatchObject({ hooksChanged: true, mcpChanged: true });
    expect(profileBResult).toMatchObject({ hooksChanged: true, mcpChanged: true });
    expect(profileFreshResult).toMatchObject({ hooksChanged: false, mcpChanged: false });

    const nativeConfig = await readJson<{
      hooks?: { events?: Record<string, Array<{ hooks: Array<{ command: string }> }>> };
      mcp?: { servers: Record<string, unknown> };
    }>(nativeConfigPath);
    expect(JSON.stringify(nativeConfig)).not.toContain("claude-mem");
    expect(JSON.stringify(nativeConfig)).not.toContain("hook-runner.js");
    expect(JSON.stringify(nativeConfig)).not.toContain("worker-service.cjs");
    expect(
      nativeConfig.hooks?.events?.PreToolUse?.some((matcher) =>
        matcher.hooks.some((hook) => hook.command === "echo existing-native-hook"),
      ),
    ).toBe(true);
    expect(
      nativeConfig.hooks?.events?.SessionStart?.some((matcher) =>
        matcher.hooks.some((hook) => hook.command === "echo keep-session-hook"),
      ),
    ).toBe(true);
    expect(nativeConfig.mcp?.servers["existing-native-server"]).toBeTruthy();
    expect(nativeConfig.mcp?.servers[CLAUDE_MEM_MCP_SERVER_NAME]).toBeUndefined();

    const profileAGroups = await readJson<Record<string, unknown>>(
      join(profileA, "config", "hooks.json"),
    );
    expect(profileAGroups).not.toHaveProperty(CLAUDE_MEM_HOOK_GROUP_NAME);
    expect(profileAGroups[ANTIGRAVITY_BUILTIN_GUARDRAIL_GROUP_NAME]).toBeTruthy();
    expect(profileAGroups["zcode-hook-bridge"]).toEqual({ enabled: true, PreToolUse: [] });
    expect(profileAGroups["user-plugin-group"]).toEqual({ enabled: true, PreToolUse: [] });
    const profileARootGroups = await readJson<Record<string, unknown>>(
      join(profileA, "hooks.json"),
    );
    expect(profileARootGroups).not.toHaveProperty(CLAUDE_MEM_HOOK_GROUP_NAME);
    expect(profileARootGroups["keep-root-group"]).toEqual({ enabled: true });
    const profileAMcp = await readJson<{ mcpServers: Record<string, unknown> }>(
      join(profileA, "config", "mcp_config.json"),
    );
    expect(profileAMcp.mcpServers[CLAUDE_MEM_MCP_SERVER_NAME]).toBeUndefined();
    expect(profileAMcp.mcpServers["keep-mcp"]).toBeTruthy();
    const profileALegacyMcp = await readJson<{ mcpServers: Record<string, unknown> }>(
      join(profileA, "config", "mcp.json"),
    );
    expect(profileALegacyMcp.mcpServers[CLAUDE_MEM_MCP_SERVER_NAME]).toBeUndefined();
    expect(profileALegacyMcp.mcpServers["keep-legacy-mcp"]).toBeTruthy();

    const profileBGroups = await readJson<Record<string, unknown>>(
      join(profileB, "config", "hooks.json"),
    );
    expect(profileBGroups).not.toHaveProperty(CLAUDE_MEM_HOOK_GROUP_NAME);
    expect(profileBGroups[ANTIGRAVITY_BUILTIN_GUARDRAIL_GROUP_NAME]).toBeTruthy();
    expect(profileBGroups["zcode-hook-bridge"]).toEqual({ enabled: true, PreToolUse: [] });
    const profileBMcp = await readJson<{ mcpServers: Record<string, unknown> }>(
      join(profileB, "config", "mcp_config.json"),
    );
    expect(profileBMcp.mcpServers[CLAUDE_MEM_MCP_SERVER_NAME]).toBeUndefined();
    expect(profileBMcp.mcpServers["keep-mcp-b"]).toBeTruthy();

    // Fresh profile only contains the builtin guardrail group (whose managed script
    // path lives under the temp root) and is left byte-for-byte untouched by sync.
    const freshGroupsText = await readFile(join(profileFresh, "config", "hooks.json"), "utf8");
    expect(freshGroupsText).toBe(freshGroupsBefore);
    expect(JSON.parse(freshGroupsText)).toEqual({
      [ANTIGRAVITY_BUILTIN_GUARDRAIL_GROUP_NAME]: builtinGroup,
    });

    const secondResult = await syncClaudeMemIntegration(syncOptions);
    expect(secondResult.enabled).toBe(true);
    expect(secondResult.nativeHooksChanged).toBe(false);
    expect(secondResult.nativeMcpChanged).toBe(false);
    for (const profile of secondResult.profiles) {
      expect(profile.hooksChanged).toBe(false);
      expect(profile.mcpChanged).toBe(false);
    }

    await expect(
      syncClaudeMemIntegrationIfConfigured({
        ...syncOptions,
        env: { HOME: home, USERPROFILE: home, ZCODE_HOME: join(root, "empty-zcode-home") },
        zcodeHome: join(root, "empty-zcode-home"),
      }),
    ).resolves.toBeNull();
  });

  it("cleans legacy claude-mem entries at startup without a new settings file, narrows ownership, and honors ZCODE_HOME", async () => {
    const root = await createTempRoot("zcode-claude-mem-upgrade-cleanup-");
    const home = join(root, "home");
    const zcodeHome = join(root, "custom-zcode-home");
    await mkdir(home, { recursive: true });
    await mkdir(zcodeHome, { recursive: true });
    const nativeConfigPath = join(zcodeHome, "cli", "config.json");
    const profileDir = join(zcodeHome, "v2", "antigravity", "profiles", "upgrade-profile");
    await writeJson(nativeConfigPath, {
      hooks: {
        events: {
          PreToolUse: [
            {
              matcher: "*",
              hooks: [
                {
                  type: "command",
                  command: "bun /opt/other-plugin/hooks/hook-runner.js --event PreToolUse",
                },
                {
                  type: "command",
                  command:
                    "bun /opt/claude-mem/plugin/scripts/worker-service.cjs hook zcode pre-tool-use",
                },
                {
                  type: "command",
                  command: "node /x/hook-runner.js --data ~/.zcode/claude-mem/",
                },
                {
                  type: "command",
                  command: "node /opt/claude-mem/scripts/mcp-server.js",
                  zcodeClaudeMem: true,
                },
              ],
            },
          ],
        },
      },
      mcp: {
        servers: {
          "keep-server": { command: "node", args: ["keep.js"] },
          "claude-mem": {
            command: "bun",
            args: ["/opt/claude-mem/plugin/scripts/mcp-server.js", "--mode", "zcode-native"],
          },
        },
      },
    });
    await writeJson(join(profileDir, "hooks.json"), {
      "claude-mem": { enabled: true },
      "keep-group": { enabled: true },
    });
    await writeJson(join(profileDir, "config", "mcp_config.json"), {
      mcpServers: {
        "claude-mem": {
          command: "bun",
          args: ["/opt/claude-mem/plugin/scripts/mcp-server.js"],
        },
        "foreign-runner": {
          command: "node",
          args: ["/opt/other/mcp-server.js"],
          zcodeClaudeMem: false,
        },
      },
    });
    const env = { HOME: home, USERPROFILE: home, ZCODE_HOME: zcodeHome };
    // No `<zcodeHome>/claude-mem/settings.json` exists: exactly the upgrade case.
    const result = await syncClaudeMemIntegrationIfConfigured({ env, homeDir: home, zcodeHome });
    expect(result).toBeNull();

    const nativeAfter = await readJson<{
      hooks?: { events?: Record<string, Array<{ hooks: Array<{ command: string }> }>> };
      mcp?: { servers: Record<string, unknown> };
    }>(nativeConfigPath);
    const serializedNative = JSON.stringify(nativeAfter);
    expect(serializedNative).toContain("other-plugin/hooks/hook-runner.js");
    // 修复原因：脚本名与 claude-mem 目录出现在不同参数/路径里时不能拼成归属；只有同一个脚本路径 token 才匹配。
    expect(serializedNative).toContain("node /x/hook-runner.js --data ~/.zcode/claude-mem/");
    expect(serializedNative).toContain("keep-server");
    expect(serializedNative).not.toContain("/opt/claude-mem");
    expect(serializedNative).not.toContain("worker-service.cjs");
    expect(serializedNative).not.toContain("mcp-server.js");

    const groupsAfter = await readJson<Record<string, unknown>>(join(profileDir, "hooks.json"));
    expect(groupsAfter).not.toHaveProperty("claude-mem");
    expect(groupsAfter["keep-group"]).toEqual({ enabled: true });
    const mcpAfter = await readJson<{ mcpServers: Record<string, unknown> }>(
      join(profileDir, "config", "mcp_config.json"),
    );
    expect(mcpAfter.mcpServers["claude-mem"]).toBeUndefined();
    expect(mcpAfter.mcpServers["foreign-runner"]).toBeTruthy();

    // The services cleanup caller uses the same pure predicates and honors ZCODE_HOME.
    const serviceNativePath = join(zcodeHome, "cli", "config.json");
    await writeJson(serviceNativePath, {
      hooks: {
        events: {
          Stop: [
            {
              hooks: [
                { type: "command", command: "bun /opt/other/hook-runner.js" },
                { type: "command", command: "bun /opt/claude-mem/scripts/hook-runner.js" },
              ],
            },
          ],
        },
      },
    });
    await cleanupClaudeMemManagedConfig({ homeDir: home, env: env as NodeJS.ProcessEnv });
    const serviceAfter = await readJson<{
      hooks?: { events?: Record<string, Array<{ hooks: Array<{ command: string }> }>> };
    }>(serviceNativePath);
    const serviceHooks = JSON.stringify(serviceAfter);
    expect(serviceHooks).toContain("other/hook-runner.js");
    expect(serviceHooks).not.toContain("/opt/claude-mem/scripts/hook-runner.js");
  });

  it("browses, searches, previews and deletes observations via Worker API with SQLite fallback", async () => {
    const root = await createTempRoot("zcode-claude-mem-data-");
    const home = join(root, "home");
    const pluginDir = join(home, ".zcode", "v2", "claude-mem");
    const dataDir = join(home, ".zcode", "claude-mem");
    await mkdir(dataDir, { recursive: true });
    await mkdir(join(pluginDir, "scripts"), { recursive: true });
    await writeJson(join(dataDir, "settings.json"), {
      enabled: true,
      providerId: "zai-provider",
      modelId: "glm-5",
      apiBaseUrl: "https://api.z.example/v1",
      apiKey: "test-key",
      workerPort: 37877,
    });
    const db = createObservationsDatabase(join(dataDir, "claude-mem.db"));
    const alphaOne = seedObservation(db, {
      project: "alpha",
      title: "Auth token rotation",
      text: "Refresh token rotation for login sessions",
      createdAt: 1_700_000_000_100,
    });
    seedObservation(db, {
      project: "alpha",
      title: "Deploy checklist",
      text: "Staging rollout checklist",
      createdAt: 1_700_000_000_200,
    });
    const betaOne = seedObservation(db, {
      project: "beta",
      title: "Database schema",
      text: "Token indexes for observations table",
      createdAt: 1_700_000_000_300,
    });
    const mockWorker = await startMockClaudeMemWorker(db);
    const services = createProviderServices();
    const service = createClaudeMemService({
      env: { HOME: home, USERPROFILE: home },
      homeDir: home,
      defaultWorkerPort: mockWorker.port,
      credentialService: services.credentialService,
      providerSettingsService: services.providerSettingsService,
      settingService: services.settingService,
      killProcess: () => undefined,
      isProcessAlive: () => false,
      requestTimeoutMs: 500,
    });
    // 首次 sync 写入可被发现的 worker port 与 pid 文件。
    await writeJson(join(dataDir, "worker.pid"), {
      pid: 999999,
      port: mockWorker.port,
    });

    const projects = await service.listProjects();
    expect(projects).toEqual([
      expect.objectContaining({ project: "beta", observationCount: 1 }),
      expect.objectContaining({ project: "alpha", observationCount: 2 }),
    ]);

    const alphaPage = await service.searchObservations({
      project: "alpha",
      limit: 1,
      offset: 0,
    });
    expect(alphaPage.total).toBe(2);
    expect(alphaPage.observations).toHaveLength(1);
    expect(alphaPage.observations[0]?.project).toBe("alpha");
    expect(alphaPage.observations[0]?.title).toBe("Deploy checklist");

    const queryResult = await service.searchObservations({ query: "token", limit: 10 });
    expect(queryResult.total).toBe(2);
    expect(queryResult.observations.map((item) => item.title)).toEqual(
      expect.arrayContaining(["Auth token rotation", "Database schema"]),
    );

    const detail = await service.getObservation(alphaOne);
    expect(detail).toMatchObject({
      id: String(alphaOne),
      project: "alpha",
      title: "Auth token rotation",
      text: "Refresh token rotation for login sessions",
    });

    // Worker DELETE 失败时由 SQLite 写连接兜底删除。
    mockWorker.failDelete(true);
    await expect(service.deleteObservation(betaOne)).resolves.toBe(true);
    mockWorker.failDelete(false);
    expect(await service.getObservation(betaOne)).toBeNull();
    const remainingBeta = db
      .prepare("SELECT COUNT(*) AS count FROM observations WHERE id = ?")
      .get(betaOne) as {
      count: number;
    };
    expect(remainingBeta.count).toBe(0);

    // Worker 关闭后，浏览、搜索、详情与单条删除继续通过只读/读写 SQLite 工作。
    await mockWorker.close();
    const degradedStatus = await service.getStatus();
    expect(degradedStatus.viewState).toBe("degraded");
    expect(degradedStatus.degradedReason).toBe("worker_unreachable");
    expect(degradedStatus.workerHealthy).toBe(false);
    expect(await service.listProjects()).toEqual([
      expect.objectContaining({ project: "alpha", observationCount: 2 }),
    ]);
    const sqliteSearch = await service.searchObservations({ query: "Auth", limit: 10 });
    expect(sqliteSearch.total).toBe(1);
    expect(sqliteSearch.observations[0]?.title).toBe("Auth token rotation");
    expect(await service.getObservation(alphaOne)).toMatchObject({
      title: "Auth token rotation",
      project: "alpha",
    });
    await expect(service.deleteObservation(alphaOne)).resolves.toBe(true);
    expect(await service.getObservation(alphaOne)).toBeNull();
    const afterDelete = db.prepare("SELECT COUNT(*) AS count FROM observations").get() as {
      count: number;
    };
    expect(afterDelete.count).toBe(1);
  });

  it("aggregates three-table project counts, filters by type with stable typeCounts, and deletes prompts/summaries without id collisions", async () => {
    const root = await createTempRoot("zcode-claude-mem-three-table-");
    const home = join(root, "home");
    const dataDir = join(home, ".zcode", "claude-mem");
    const settingsPath = join(dataDir, "settings.json");
    await mkdir(dataDir, { recursive: true });
    await writeJson(settingsPath, {
      enabled: true,
      providerId: "zai-provider",
      modelId: "glm-5",
      apiBaseUrl: "https://api.z.example/v1",
      apiKey: "test-key",
      workerPort: 37877,
    });
    const dbPath = join(dataDir, "claude-mem.db");
    const db = createObservationsDatabase(dbPath);
    db.exec(`
      CREATE TABLE user_prompts (
        id INTEGER PRIMARY KEY,
        project TEXT,
        prompt_text TEXT,
        created_at_epoch INTEGER
      );
      CREATE TABLE session_summaries (
        id INTEGER PRIMARY KEY,
        project TEXT,
        request TEXT,
        investigated TEXT,
        learned TEXT,
        completed TEXT,
        next_steps TEXT,
        created_at_epoch INTEGER
      );
    `);
    const alphaOne = seedObservation(db, {
      project: "alpha",
      title: "Auth token rotation",
      text: "Refresh token rotation for login sessions",
      createdAt: 1_700_000_000_100,
      type: "bugfix",
    });
    seedObservation(db, {
      project: "alpha",
      title: "Deploy checklist",
      text: "Staging rollout checklist",
      createdAt: 1_700_000_000_200,
      type: "feature",
    });
    seedObservation(db, {
      project: "__zeno_self_check__",
      title: "probe",
      text: "probe",
      createdAt: 1_700_000_000_250,
      type: "discovery",
    });
    // 与 observations 同号主键 1，用于验证按 recordKind 精准读写删不跨表撞 ID。
    db.prepare(
      "INSERT INTO user_prompts (id, project, prompt_text, created_at_epoch) VALUES (?, ?, ?, ?)",
    ).run(1, "alpha", "Rotation plan line one\nsecond line", 1_700_000_000_300);
    db.prepare(
      "INSERT INTO session_summaries (id, project, request, investigated, learned, completed, next_steps, created_at_epoch) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(1, "alpha", "Summarize auth", "looked at tokens", "learned rotation", "done step", "next step", 1_700_000_000_400);
    db.prepare(
      "INSERT INTO session_summaries (id, project, request, created_at_epoch) VALUES (?, ?, ?, ?)",
    ).run(2, "beta", "Beta summary", 1_700_000_000_500);
    db.prepare(
      "INSERT INTO session_summaries (id, project, request, created_at_epoch) VALUES (?, ?, ?, ?)",
    ).run(3, "alpha", "Alpha follow-up summary", 1_700_000_000_600);

    // Worker 仅返回项目名（旧版 /api/projects 行为），断言 SQLite 三表精确计数合并覆盖 0。
    const mockWorker = await startMockClaudeMemWorker(db);
    const realFetch = globalThis.fetch.bind(globalThis);
    const service = createClaudeMemService({
      env: { HOME: home, USERPROFILE: home },
      homeDir: home,
      dataDir,
      settingsPath,
      dbPath,
      defaultWorkerPort: mockWorker.port,
      fetch: async (input, init) => {
        const url = requestUrl(input);
        if (url.endsWith("/api/projects")) {
          return new Response(JSON.stringify(["alpha", "beta", "__zeno_self_check__"]), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return realFetch(input as never, init);
      },
      killProcess: () => undefined,
      isProcessAlive: () => false,
      requestTimeoutMs: 500,
    });
    await writeJson(join(dataDir, "worker.pid"), { pid: 999999, port: mockWorker.port });

    const projects = await service.listProjects();
    expect(projects).toHaveLength(2);
    expect(projects).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          project: "alpha",
          observationCount: 2,
          promptCount: 1,
          summaryCount: 2,
          totalCount: 5,
        }),
        expect.objectContaining({
          project: "beta",
          observationCount: 0,
          promptCount: 0,
          summaryCount: 1,
          totalCount: 1,
        }),
      ]),
    );
    expect(projects.some((item) => item.project === "__zeno_self_check__")).toBe(false);

    // 全类型浏览：typeCounts 覆盖三表且所有类型总计 = 5（1 bugfix + 1 feature + 1 prompt + 2 summaries）。
    const allPage = await service.searchObservations({ project: "alpha", type: "all", limit: 10 });
    expect(allPage.total).toBe(5);
    expect(allPage.allTypesTotal).toBe(5);
    expect(allPage.typeCounts).toMatchObject({ bugfix: 1, feature: 1, prompt: 1, summary: 2 });
    expect(allPage.observations.map((item) => item.recordKind)).toEqual(
      expect.arrayContaining(["observation", "prompt", "summary"]),
    );

    // 切到具体类型后，其余类型计数不得归零（不受选中 type 折叠）。
    const bugfixOnly = await service.searchObservations({ project: "alpha", type: "bugfix", limit: 10 });
    expect(bugfixOnly.total).toBe(1);
    expect(bugfixOnly.observations[0]?.title).toBe("Auth token rotation");
    expect(bugfixOnly.allTypesTotal).toBe(5);
    expect(bugfixOnly.typeCounts).toMatchObject({ bugfix: 1, feature: 1, prompt: 1, summary: 2 });

    const promptOnly = await service.searchObservations({ project: "alpha", type: "prompt", limit: 10 });
    expect(promptOnly.observations).toHaveLength(1);
    expect(promptOnly.observations[0]).toMatchObject({ id: "1", recordKind: "prompt", type: "prompt" });

    const summaryOnly = await service.searchObservations({ project: "alpha", type: "summary", limit: 10 });
    expect(summaryOnly.observations).toHaveLength(2);
    expect(summaryOnly.observations.map((item) => item.id)).toEqual(["3", "1"]);
    const authSummary = summaryOnly.observations.find((item) => item.id === "1");
    expect(authSummary).toMatchObject({
      id: "1",
      recordKind: "summary",
      type: "summary",
      title: "Summarize auth",
    });
    expect(authSummary?.text).toContain("looked at tokens");

    // 按 recordKind 精准读取与删除：同号主键 1 不跨表误读误删。
    expect(await service.getObservation("1", { recordKind: "prompt" })).toMatchObject({
      recordKind: "prompt",
      id: "1",
    });
    expect(await service.getObservation("1", { recordKind: "observation" })).toMatchObject({
      recordKind: "observation",
      title: "Auth token rotation",
    });
    await expect(service.deleteObservation("1", { recordKind: "prompt" })).resolves.toBe(true);
    expect(await service.getObservation("1", { recordKind: "prompt" })).toBeNull();
    // observations 同号主键 1 与 summary 同号主键 1 均保留。
    expect(await service.getObservation("1", { recordKind: "observation" })).toMatchObject({
      title: "Auth token rotation",
    });
    expect(await service.getObservation("1", { recordKind: "summary" })).toMatchObject({
      recordKind: "summary",
    });
    const workerDel = mockWorker.requests.filter((req) => req.method === "DELETE");
    expect(workerDel).toEqual([]);

    // 删除 summary id=1 也不触碰 observations id=1 / beta summary id=2。
    await expect(service.deleteObservation("1", { recordKind: "summary" })).resolves.toBe(true);
    expect(await service.getObservation("1", { recordKind: "summary" })).toBeNull();
    expect(await service.getObservation("1", { recordKind: "observation" })).toMatchObject({
      title: "Auth token rotation",
    });

    // 按项目清理清空三表（observations + prompts + summaries）并 VACUUM 缩容，保留其它项目。
    const cleared = await service.clearProjectMemories("alpha");
    expect(cleared.vacuumed).toBe(true);
    expect(cleared.deletedObservations).toBe(2);
    expect(cleared.deletedSummaries).toBe(1);
    const remainingProjects = await service.listProjects();
    expect(remainingProjects).toEqual([
      expect.objectContaining({ project: "beta", summaryCount: 1, totalCount: 1 }),
    ]);
    expect(remainingProjects.some((item) => item.project === "alpha")).toBe(false);
    void alphaOne;
    await mockWorker.close();
  });

  it("resolves strict 3-state UI view model and renders minimal onboarding, ready, degraded and remote states", async () => {
    const root = await createTempRoot("zcode-claude-mem-ui-");
    const home = join(root, "home");
    const dataDir = join(home, ".zcode", "claude-mem");
    await mkdir(dataDir, { recursive: true });
    await writeJson(join(dataDir, "settings.json"), {
      enabled: true,
      providerId: "zai-provider",
      modelId: "glm-5",
      apiBaseUrl: "https://api.z.example/v1",
      apiKey: "test-key",
    });
    const services = createProviderServices();
    const service = createClaudeMemService({
      env: { HOME: home, USERPROFILE: home },
      homeDir: home,
      pluginRoot: join(home, ".zcode", "v2", "claude-mem"),
      bunBinary: join(home, ".bun", "bin", "bun"),
      credentialService: services.credentialService,
      providerSettingsService: services.providerSettingsService,
      settingService: services.settingService,
      killProcess: () => undefined,
      isProcessAlive: () => false,
    });
    // 显式 seam 让状态检测无需真实安装目录/进程即可执行。
    const status: ClaudeMemStatus = await service.getStatus();
    expect(status.bunInstalled).toBe(true);
    expect(status.pluginInstalled).toBe(true);
    expect(status.configured).toBe(true);
    expect(status.viewState).toBe("degraded");

    const modelOptions = [
      {
        providerId: "zai-provider",
        modelId: "glm-5",
        providerLabel: "Z.ai",
        modelLabel: "GLM-5",
      },
    ];
    const unconfiguredStatus: Partial<ClaudeMemStatus> = {
      bunInstalled: true,
      pluginInstalled: false,
      configured: false,
      workerRunning: false,
      workerHealthy: false,
      workerPort: null,
      viewState: "unconfigured",
      missingDependencies: ["claude-mem", "observer-model"],
    };
    const unconfiguredUi = resolveClaudeMemUiState({
      isDesktop: true,
      status: unconfiguredStatus,
    });
    expect(unconfiguredUi).toMatchObject({
      viewState: "unconfigured",
      showOnboardingCard: true,
      showOnboardingWizard: true,
      showMasterSwitch: false,
      showSettingsDrawerTrigger: false,
      showMemoryBrowser: false,
      showRecoveryBanner: false,
      satisfiedDependencies: ["bun"],
      missingDependencies: ["claude-mem", "observer-model"],
    });
    const unconfiguredMarkup = renderToStaticMarkup(
      createElement(ClaudeMemSettingsView, {
        isDesktop: true,
        status: unconfiguredStatus,
        modelOptions,
        onInstallAndEnable: () => undefined,
      }),
    );
    expect(unconfiguredMarkup).toContain('data-testid="claude-mem-onboarding-card"');
    expect(unconfiguredMarkup).toContain("claude-mem-model-select");
    expect(unconfiguredMarkup).toContain("Z.ai / GLM-5");
    expect(unconfiguredMarkup).toContain("一键安装并启用");
    expect(unconfiguredMarkup).toContain("Bun 运行时");
    expect(unconfiguredMarkup).not.toContain("claude-mem-settings-gear");
    expect(unconfiguredMarkup).not.toContain("claude-mem-memory-browser");
    expect(unconfiguredMarkup).not.toContain("claude-mem-recovery-banner");
    expect(unconfiguredMarkup).not.toContain("claude-mem-remote-notice");

    const observations: ClaudeMemObservation[] = [
      {
        id: "101",
        project: "alpha",
        title: "Auth token rotation",
        text: "Refresh token rotation details",
        createdAt: 1_700_000_000_000,
      },
    ];
    const readyStatus: Partial<ClaudeMemStatus> = {
      bunInstalled: true,
      pluginInstalled: true,
      configured: true,
      workerRunning: true,
      workerHealthy: true,
      workerPort: 37877,
      viewState: "ready",
      enabled: true,
      observerProviderId: "zai-provider",
      observerModelId: "glm-5",
      observerModelLabel: "Z.ai / GLM-5",
      searchByMeaning: true,
      observationCount: 1,
    };
    const readyUi = resolveClaudeMemUiState({ isDesktop: true, status: readyStatus });
    expect(readyUi).toMatchObject({
      viewState: "ready",
      showOnboardingCard: false,
      showOnboardingWizard: false,
      showMasterSwitch: true,
      showSettingsDrawerTrigger: true,
      showMemoryBrowser: true,
      showRecoveryBanner: false,
    });
    const readyMarkup = renderToStaticMarkup(
      createElement(ClaudeMemSettingsView, {
        isDesktop: true,
        status: readyStatus,
        modelOptions,
        observations,
        totalObservations: 1,
      }),
    );
    expect(readyMarkup).toContain('data-testid="settings-memory-switch"');
    expect(readyMarkup).toContain("claude-mem-settings-gear");
    expect(readyMarkup).toContain("claude-mem-memory-browser");
    expect(readyMarkup).toContain("claude-mem-search-input");
    expect(readyMarkup).toContain('data-testid="claude-mem-delete-button-101"');
    expect(readyMarkup).toContain('data-testid="claude-mem-observation-detail"');
    expect(readyMarkup).toContain("Auth token rotation");
    expect(readyMarkup).toContain("Z.ai / GLM-5");
    expect(readyMarkup).not.toContain("claude-mem-onboarding-card");
    expect(readyMarkup).not.toContain("claude-mem-install-button");
    expect(readyMarkup).not.toContain("claude-mem-model-select");
    expect(readyMarkup).not.toContain("一键安装并启用");
    expect(readyMarkup).not.toContain("claude-mem-recovery-banner");
    expect(readyMarkup).not.toContain("claude-mem-settings-drawer");

    const degradedStatus: Partial<ClaudeMemStatus> = {
      ...readyStatus,
      workerRunning: false,
      workerHealthy: false,
      viewState: "degraded",
      degradedReason: "worker_unreachable",
    };
    const degradedUi = resolveClaudeMemUiState({ isDesktop: true, status: degradedStatus });
    expect(degradedUi).toMatchObject({
      viewState: "degraded",
      showOnboardingCard: false,
      showOnboardingWizard: false,
      showMasterSwitch: true,
      showSettingsDrawerTrigger: true,
      showMemoryBrowser: true,
      showRecoveryBanner: true,
    });
    expect(degradedUi.recoveryActions).toEqual(["restart_worker", "check_config"]);
    const degradedMarkup = renderToStaticMarkup(
      createElement(ClaudeMemSettingsView, {
        isDesktop: true,
        status: degradedStatus,
        modelOptions,
        observations,
        totalObservations: 1,
      }),
    );
    expect(degradedMarkup).toContain('data-testid="claude-mem-recovery-banner"');
    expect(degradedMarkup).toContain("重启 Worker");
    expect(degradedMarkup).toContain("检查配置");
    expect(degradedMarkup).toContain('data-testid="settings-memory-switch"');
    expect(degradedMarkup).toContain("claude-mem-settings-gear");
    expect(degradedMarkup).toContain("claude-mem-memory-browser");
    expect(degradedMarkup).not.toContain("claude-mem-onboarding-card");
    expect(degradedMarkup).not.toContain("一键安装并启用");

    const remoteUi = resolveClaudeMemUiState({
      isDesktop: false,
      status: readyStatus,
    });
    expect(remoteUi).toMatchObject({
      isRemote: true,
      showMasterSwitch: true,
      showRemoteNotice: true,
      showOnboardingCard: false,
      showSettingsDrawerTrigger: false,
      showMemoryBrowser: false,
      showRecoveryBanner: false,
    });
    const remoteMarkup = renderToStaticMarkup(
      createElement(ClaudeMemSettingsView, {
        isDesktop: false,
        status: readyStatus,
        modelOptions,
        observations,
        totalObservations: 1,
      }),
    );
    expect(remoteMarkup).toContain('data-testid="settings-memory-switch"');
    expect(remoteMarkup).toContain('data-testid="claude-mem-remote-notice"');
    expect(remoteMarkup).not.toContain("claude-mem-onboarding-card");
    expect(remoteMarkup).not.toContain("claude-mem-settings-gear");
    expect(remoteMarkup).not.toContain("claude-mem-memory-browser");
    expect(remoteMarkup).not.toContain("claude-mem-recovery-banner");
    expect(remoteMarkup).not.toContain("Auth token rotation");
  });

  it("renders memory drawer toggles (searchByMeaning & autoUpdate on by default), version check, filters antigravity-acp models and persists patch callbacks", async () => {
    const modelOptions = [
      {
        providerId: "zai-provider",
        modelId: "glm-5",
        providerLabel: "Z.ai",
        modelLabel: "GLM-5",
      },
      {
        providerId: "antigravity-profile-acct-a",
        modelId: "claude-sonnet",
        providerLabel: "Antigravity Account A",
        modelLabel: "Claude Sonnet",
        apiType: "antigravity-acp",
      },
      {
        providerId: "antigravity-acp",
        modelId: "claude-opus",
        providerLabel: "Antigravity Legacy",
        modelLabel: "Claude Opus",
      },
    ];
    const readyStatus: Partial<ClaudeMemStatus> = {
      bunInstalled: true,
      pluginInstalled: true,
      configured: true,
      workerRunning: true,
      workerHealthy: true,
      workerPort: 37877,
      viewState: "ready",
      enabled: true,
      observerProviderId: "zai-provider",
      observerModelId: "glm-5",
      observerModelLabel: "Z.ai / GLM-5",
      pluginVersion: "17.20.1",
      latestPluginVersion: "17.20.5",
      pluginUpdateAvailable: true,
      pluginUpdateMajor: false,
      searchByMeaning: true,
      autoUpdateEnabled: true,
      redactEnabled: false,
      rulesInjectMode: "file",
    };
    const readSwitchTag = (markup: string, testId: string): string => {
      const match = new RegExp(`<[^>]*data-testid="${testId}"[^>]*>`).exec(markup);
      return match?.[0] ?? "";
    };

    expect(resolveClaudeMemDrawerToggles(null)).toEqual({
      searchByMeaning: true,
      autoUpdateEnabled: true,
      toolUsesSearchEnabled: false,
      redactEnabled: false,
      rulesInjectMode: "file",
    });
    expect(filterClaudeMemModelOptions(modelOptions).map((option) => option.providerId)).toEqual([
      "zai-provider",
    ]);

    const defaultMarkup = renderToStaticMarkup(
      createElement(ClaudeMemSettingsView, {
        isDesktop: true,
        status: readyStatus,
        modelOptions,
        defaultDrawerOpen: true,
        onCheckPluginUpdate: () => undefined,
        onUpgradePlugin: () => undefined,
      }),
    );
    expect(defaultMarkup).toContain('data-testid="claude-mem-settings-drawer"');
    expect(defaultMarkup).toContain('data-testid="claude-mem-plugin-update-banner"');
    expect(defaultMarkup).toContain('data-testid="claude-mem-upgrade-plugin"');
    expect(defaultMarkup).toContain('data-testid="claude-mem-check-plugin-update"');
    expect(defaultMarkup).toContain("v17.20.1");
    expect(defaultMarkup).toContain("v17.20.5");
    expect(defaultMarkup).toContain("本地语义检索（SQLite 多语言向量）");
    expect(defaultMarkup).toContain("默认开启");
    expect(defaultMarkup).toContain("自动更新记忆引擎");
    expect(defaultMarkup).toContain("敏感信息自动脱敏");
    expect(defaultMarkup).toContain("规则智能注入（My Rules）");
    expect(defaultMarkup).not.toContain("Chroma");
    expect(defaultMarkup).not.toContain("claude-mem-chroma-switch");
    expect(defaultMarkup).toContain("Z.ai / GLM-5");
    expect(defaultMarkup).not.toContain("Antigravity Account A");
    expect(defaultMarkup).not.toContain("Antigravity Legacy");
    expect(defaultMarkup).not.toContain("Claude Opus");
    expect(readSwitchTag(defaultMarkup, "claude-mem-search-by-meaning-switch")).toContain(
      'aria-checked="true"',
    );
    expect(readSwitchTag(defaultMarkup, "claude-mem-auto-update-switch")).toContain(
      'aria-checked="true"',
    );
    expect(readSwitchTag(defaultMarkup, "claude-mem-redact-switch")).toContain(
      'aria-checked="false"',
    );
    expect(readSwitchTag(defaultMarkup, "claude-mem-rules-inject-switch")).toContain(
      'aria-checked="false"',
    );
    expect(readSwitchTag(defaultMarkup, "claude-mem-rules-inject-switch")).toContain(
      'data-mode="file"',
    );

    const toggledMarkup = renderToStaticMarkup(
      createElement(ClaudeMemSettingsView, {
        isDesktop: true,
        status: {
          ...readyStatus,
          searchByMeaning: false,
          autoUpdateEnabled: false,
          redactEnabled: true,
          rulesInjectMode: "smart",
        },
        modelOptions,
        defaultDrawerOpen: true,
      }),
    );
    expect(readSwitchTag(toggledMarkup, "claude-mem-search-by-meaning-switch")).toContain(
      'aria-checked="false"',
    );
    expect(readSwitchTag(toggledMarkup, "claude-mem-auto-update-switch")).toContain(
      'aria-checked="false"',
    );
    expect(readSwitchTag(toggledMarkup, "claude-mem-redact-switch")).toContain(
      'aria-checked="true"',
    );
    expect(readSwitchTag(toggledMarkup, "claude-mem-rules-inject-switch")).toContain(
      'aria-checked="true"',
    );
    expect(readSwitchTag(toggledMarkup, "claude-mem-rules-inject-switch")).toContain(
      'data-mode="smart"',
    );

    const updates: unknown[] = [];
    let refreshes = 0;
    const memoryService = {
      updateClaudeMemSettings: async (patch: unknown) => {
        updates.push(patch);
        return readyStatus as ClaudeMemStatus;
      },
    };
    const refreshStatus = async () => {
      refreshes += 1;
    };
    await persistClaudeMemDrawerToggle({
      memoryService,
      kind: "searchByMeaning",
      enabled: false,
      refreshStatus,
    });
    await persistClaudeMemDrawerToggle({
      memoryService,
      kind: "autoUpdateEnabled",
      enabled: false,
      refreshStatus,
    });
    await persistClaudeMemDrawerToggle({
      memoryService,
      kind: "redactEnabled",
      enabled: true,
      refreshStatus,
    });
    await persistClaudeMemDrawerToggle({
      memoryService,
      kind: "rulesInjectMode",
      enabled: true,
      refreshStatus,
    });
    await persistClaudeMemDrawerToggle({
      memoryService,
      kind: "rulesInjectMode",
      enabled: false,
      refreshStatus,
    });
    expect(updates).toEqual([
      { searchByMeaning: false },
      { autoUpdateEnabled: false },
      { redactEnabled: true },
      { rulesInjectMode: "smart" },
      { rulesInjectMode: "file" },
    ]);
    expect(refreshes).toBe(5);
    expect(buildClaudeMemDrawerTogglePatch("searchByMeaning", false)).toEqual({
      searchByMeaning: false,
    });
    expect(buildClaudeMemDrawerTogglePatch("autoUpdateEnabled", true)).toEqual({
      autoUpdateEnabled: true,
    });
    expect(resolveClaudeMemDashboardUrl(undefined)).toBe("http://127.0.0.1:37877");
    expect(resolveClaudeMemDashboardUrl(null)).toBe("http://127.0.0.1:37877");
    expect(resolveClaudeMemDashboardUrl(41234)).toBe("http://127.0.0.1:41234");

    const onboardingMarkup = renderToStaticMarkup(
      createElement(ClaudeMemSettingsView, {
        isDesktop: true,
        status: {
          bunInstalled: true,
          pluginInstalled: false,
          configured: false,
          workerRunning: false,
          workerHealthy: false,
          workerPort: null,
          viewState: "unconfigured",
        },
        modelOptions,
      }),
    );
    expect(onboardingMarkup).toContain("Z.ai / GLM-5");
    expect(onboardingMarkup).not.toContain("Antigravity Account A");
    expect(onboardingMarkup).not.toContain("Antigravity Legacy");
  });

  it("shows the Windows Bun leak warning only when bunLeakWarning is true without reverting configured users to onboarding", () => {
    const baseStatus: Partial<ClaudeMemStatus> = {
      bunInstalled: true,
      pluginInstalled: true,
      configured: true,
      workerRunning: true,
      workerHealthy: true,
      workerPort: 37877,
      viewState: "ready",
      enabled: true,
      observerProviderId: "zai-provider",
      observerModelId: "glm-5",
      observerModelLabel: "Z.ai / GLM-5",
    };
    const warnedMarkup = renderToStaticMarkup(
      createElement(ClaudeMemSettingsView, {
        isDesktop: true,
        status: { ...baseStatus, bunVersion: "1.4.3", bunLeakWarning: true },
      }),
    );
    expect(warnedMarkup).toContain('data-testid="claude-mem-bun-leak-warning"');
    expect(warnedMarkup).toContain("1.4.3");
    expect(warnedMarkup).toContain("bun upgrade");
    expect(warnedMarkup).toContain("1.4.5");
    expect(warnedMarkup).toContain('data-view-state="ready"');
    expect(warnedMarkup).not.toContain("claude-mem-onboarding-card");
    expect(warnedMarkup).not.toContain("claude-mem-install-button");

    const safeMarkup = renderToStaticMarkup(
      createElement(ClaudeMemSettingsView, {
        isDesktop: true,
        status: { ...baseStatus, bunVersion: "1.4.5", bunLeakWarning: false },
      }),
    );
    expect(safeMarkup).not.toContain('data-testid="claude-mem-bun-leak-warning"');
    expect(safeMarkup).not.toContain("bun upgrade");

    const degradedWarnedMarkup = renderToStaticMarkup(
      createElement(ClaudeMemSettingsView, {
        isDesktop: true,
        status: {
          ...baseStatus,
          viewState: "degraded",
          workerRunning: false,
          workerHealthy: false,
          degradedReason: "worker_unreachable",
          bunVersion: "1.4.3",
          bunLeakWarning: true,
        },
      }),
    );
    expect(degradedWarnedMarkup).toContain('data-testid="claude-mem-bun-leak-warning"');
    expect(degradedWarnedMarkup).toContain('data-view-state="degraded"');
    expect(degradedWarnedMarkup).toContain('data-testid="claude-mem-recovery-banner"');
    expect(degradedWarnedMarkup).not.toContain("claude-mem-onboarding-card");

    const remoteMarkup = renderToStaticMarkup(
      createElement(ClaudeMemSettingsView, {
        isDesktop: false,
        status: { ...baseStatus, bunVersion: "1.4.3", bunLeakWarning: true },
        onUpgradeBun: () => undefined,
      }),
    );
    expect(remoteMarkup).not.toContain('data-testid="claude-mem-bun-leak-warning"');
    expect(remoteMarkup).not.toContain('data-testid="claude-mem-upgrade-bun"');

    // 未传入 onUpgradeBun 时不渲染升级按钮；传入后在 ready / degraded / unconfigured 态均提供一键升级按钮。
    expect(warnedMarkup).not.toContain('data-testid="claude-mem-upgrade-bun"');
    const upgradeableReadyMarkup = renderToStaticMarkup(
      createElement(ClaudeMemSettingsView, {
        isDesktop: true,
        status: { ...baseStatus, bunVersion: "1.3.12", bunLeakWarning: true },
        onUpgradeBun: () => undefined,
      }),
    );
    expect(upgradeableReadyMarkup).toContain('data-testid="claude-mem-upgrade-bun"');
    const upgradeableUnconfiguredMarkup = renderToStaticMarkup(
      createElement(ClaudeMemSettingsView, {
        isDesktop: true,
        status: {
          ...baseStatus,
          configured: false,
          viewState: "unconfigured",
          bunVersion: "1.3.12",
          bunLeakWarning: true,
        },
        onUpgradeBun: () => undefined,
      }),
    );
    expect(upgradeableUnconfiguredMarkup).toContain('data-testid="claude-mem-upgrade-bun"');
    const safeWithHandlerMarkup = renderToStaticMarkup(
      createElement(ClaudeMemSettingsView, {
        isDesktop: true,
        status: { ...baseStatus, bunVersion: "1.5.0", bunLeakWarning: false },
        onUpgradeBun: () => undefined,
      }),
    );
    expect(safeWithHandlerMarkup).not.toContain('data-testid="claude-mem-upgrade-bun"');
  });
});

describe("claude-mem uninstall data retention and full purge (Ticket 01)", () => {
  it("keeps claude-mem.db by default and removes the whole data dir with deleteData true", async () => {
    const root = await createTempRoot("zcode-claude-mem-uninstall-");
    const home = join(root, "home");
    const dataDir = join(root, "claude-mem-data");
    const settingsPath = join(dataDir, "settings.json");
    const dbPath = join(dataDir, "claude-mem.db");
    const pluginDir = join(home, ".zcode", "v2", "claude-mem");
    await mkdir(join(pluginDir, "files"), { recursive: true });
    await writeFile(join(pluginDir, "files", "worker.js"), "worker", "utf8");
    const settings = {
      enabled: true,
      providerId: "zai-provider",
      modelId: "glm-5",
      apiBaseUrl: "https://api.z.example/v1",
      apiKey: "test-key",
      workerPort: CLAUDE_MEM_DEFAULT_WORKER_PORT,
    };
    const createService = () =>
      createClaudeMemService({
        env: { HOME: home, USERPROFILE: home },
        homeDir: home,
        dataDir,
        settingsPath,
        managedPluginRoot: pluginDir,
        bunBinary: join(home, ".bun", "bin", "bun"),
        bunVersion: "1.4.5",
        fetch: createHealthFetch(CLAUDE_MEM_DEFAULT_WORKER_PORT, false).fetch,
        killProcess: () => undefined,
        isProcessAlive: () => false,
        requestTimeoutMs: 200,
      });
    const seedData = async () => {
      await mkdir(dataDir, { recursive: true });
      await writeJson(settingsPath, settings);
      await writeFile(dbPath, "sqlite", "utf8");
      await writeFile(`${dbPath}-wal`, "wal", "utf8");
      await writeFile(`${dbPath}-shm`, "shm", "utf8");
    };

    await seedData();
    const service = createService();
    await service.uninstall();
    await expect(readFile(settingsPath, "utf8")).rejects.toThrow();
    await expect(readFile(join(pluginDir, "files", "worker.js"), "utf8")).rejects.toThrow();
    // deleteData: false（默认）保留数据库文件以便重装恢复。
    await expect(readFile(dbPath, "utf8")).resolves.toBeDefined();
    await expect(readFile(`${dbPath}-wal`, "utf8")).resolves.toBeDefined();
    await expect(readFile(`${dbPath}-shm`, "utf8")).resolves.toBeDefined();

    await seedData();
    await service.uninstall({ deleteData: false });
    await expect(readFile(dbPath, "utf8")).resolves.toBeDefined();

    await seedData();
    await service.uninstall({ deleteData: true });
    await expect(readFile(dbPath, "utf8")).rejects.toThrow();
    await expect(readFile(`${dbPath}-wal`, "utf8")).rejects.toThrow();
    await expect(readFile(`${dbPath}-shm`, "utf8")).rejects.toThrow();
    await expect(readFile(settingsPath, "utf8")).rejects.toThrow();
    const status = await service.getStatus();
    expect(status.databasePath).toBe(dbPath);
    expect(status.enabled).toBe(true);
  });
});

describe("claude-mem Option 2 resident lifecycle, API routing alignment, model switch restart & E2E diagnostics", () => {
  it("runs full E2E diagnose() with zero-residue save->read->delete probe and observer model connectivity check", async () => {
    const root = await createTempRoot("zcode-claude-mem-diagnose-");
    const home = join(root, "home");
    const dataDir = join(root, "data");
    const settingsPath = join(dataDir, "settings.json");
    const pluginDir = join(home, ".zcode", "v2", "claude-mem");
    const bunPath = join(home, ".zcode", "v2", "bun", "bin", "bun");
    await mkdir(join(pluginDir, "node_modules", "claude-mem", "plugin", "scripts"), {
      recursive: true,
    });
    await writeJson(join(pluginDir, "node_modules", "claude-mem", "package.json"), {
      name: "claude-mem",
      version: "17.20.5",
    });
    await writeFile(
      join(pluginDir, "node_modules", "claude-mem", "plugin", "scripts", "worker-service.cjs"),
      "// mock",
      "utf8",
    );
    await mkdir(join(bunPath, ".."), { recursive: true });
    await writeFile(bunPath, "bun", "utf8");

    const store = new Map<number, { id: number; text: string; title?: string; project?: string }>();
    let nextId = 100;
    const workerRequests: string[] = [];
    const observerRequests: Array<{ url: string; auth?: string; model?: string }> = [];

    const localFetch = (async (input: unknown, init?: RequestInit) => {
      const url = requestUrl(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.startsWith("http://127.0.0.1:8789/")) {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const body = init?.body ? (JSON.parse(String(init.body)) as { model?: string }) : {};
        observerRequests.push({
          url,
          auth: headers.authorization,
          model: body.model,
        });
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ choices: [{ message: { content: "ok" } }] }),
        } as Response;
      }
      workerRequests.push(`${method} ${url}`);
      if (url.endsWith("/api/health")) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({ status: "ok", version: "17.20.5", initialized: true }),
        } as Response;
      }
      if (url.includes("/api/observations?") && method === "GET") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({ items: [...store.values()], hasMore: false, offset: 0, limit: 1 }),
        } as Response;
      }
      if (url.includes("/api/search?") && method === "GET") {
        // 真实 17.20.5 无 query/filter 时拒绝 /api/search
        return {
          ok: false,
          status: 400,
          text: async () => JSON.stringify({ error: "Either query or filters required for search" }),
        } as Response;
      }
      if (url.endsWith("/api/memory/save") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          text: string;
          title?: string;
          project?: string;
        };
        const id = ++nextId;
        store.set(id, { id, text: body.text, title: body.title, project: body.project });
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ id }),
        } as Response;
      }
      const singleMatch = /\/api\/observation\/(\d+)$/u.exec(url);
      if (singleMatch) {
        const id = Number(singleMatch[1]);
        if (method === "GET") {
          const item = store.get(id);
          return item
            ? ({ ok: true, status: 200, text: async () => JSON.stringify(item) } as Response)
            : ({ ok: false, status: 404, text: async () => "not found" } as Response);
        }
        if (method === "DELETE") {
          const existed = store.delete(id);
          return existed
            ? ({ ok: true, status: 200, text: async () => JSON.stringify({ deleted: true }) } as Response)
            : ({ ok: false, status: 404, text: async () => "not found" } as Response);
        }
      }
      return { ok: false, status: 404, text: async () => "not found" } as Response;
    }) as typeof fetch;

    await writeJson(settingsPath, {
      enabled: true,
      providerId: "new-provider",
      modelId: "cn:hy4.1-flash",
      apiBaseUrl: "http://127.0.0.1:8789/v1",
      apiKey: "sk-super-secret-probe-key",
      apiFormat: "openai-chat-completions",
      observerProviderId: "new-provider",
      observerModelId: "cn:hy4.1-flash",
      observerModelLabel: "新供应商/cn:hy4.1-flash",
      workerPort: 37877,
    });

    const service = createClaudeMemService({
      env: { HOME: home, USERPROFILE: home },
      homeDir: home,
      dataDir,
      settingsPath,
      managedPluginRoot: pluginDir,
      bunBinary: bunPath,
      bunVersion: "1.4.5",
      fetch: localFetch,
      settingService: {
        get: async () => ({ claudeMemEnabled: true, memoryEnabled: false }),
        update: async () => undefined,
      },
      requestTimeoutMs: 500,
    });

    const result = await service.diagnose();
    expect(result.ok).toBe(true);
    expect(result.checks.map((c) => `${c.id}:${c.status}`)).toEqual([
      "config:pass",
      "worker:pass",
      "storage_roundtrip:pass",
      "observer_model:pass",
    ]);
    // 探针写入后必须彻底清理，不留测试脏数据
    expect(store.size).toBe(0);
    // 无搜索词列表查询应走 /api/observations 而非触发 400 的 /api/search
    expect(workerRequests.some((r) => r.includes("GET http://127.0.0.1:37877/api/observations?"))).toBe(true);
    expect(workerRequests.some((r) => r.includes("/api/search?"))).toBe(false);
    // 单条查询和删除应优先走 17.x 单数 /api/observation/:id
    expect(workerRequests.some((r) => r.includes("GET http://127.0.0.1:37877/api/observation/101"))).toBe(true);
    expect(workerRequests.some((r) => r.includes("DELETE http://127.0.0.1:37877/api/observation/101"))).toBe(true);
    expect(observerRequests).toHaveLength(1);
    expect(observerRequests[0]).toMatchObject({
      url: "http://127.0.0.1:8789/v1/chat/completions",
      model: "cn:hy4.1-flash",
    });

    // Observer 模型报错时应精准报 fail 且绝不泄露 API Key
    const failingService = createClaudeMemService({
      env: { HOME: home, USERPROFILE: home },
      homeDir: home,
      dataDir,
      settingsPath,
      managedPluginRoot: pluginDir,
      bunBinary: bunPath,
      bunVersion: "1.4.5",
      fetch: (async (input: unknown, init?: RequestInit) => {
        const url = requestUrl(input);
        if (url.startsWith("http://127.0.0.1:8789/")) {
          return {
            ok: false,
            status: 401,
            text: async () => JSON.stringify({ error: { message: "bad key sk-super-secret-probe-key" } }),
          } as Response;
        }
        return await localFetch(input, init);
      }) as typeof fetch,
      settingService: {
        get: async () => ({ claudeMemEnabled: true, memoryEnabled: false }),
        update: async () => undefined,
      },
      requestTimeoutMs: 500,
    });
    const failedDiag = await failingService.diagnose();
    expect(failedDiag.ok).toBe(false);
    const modelCheck = failedDiag.checks.find((c) => c.id === "observer_model");
    expect(modelCheck?.status).toBe("fail");
    expect(modelCheck?.error).toContain("HTTP 401");
    expect(modelCheck?.error).not.toContain("sk-super-secret-probe-key");
  });

  it("migrates legacy idleSleepEnabled=true/900 to Option 2 resident mode on start, deduplicates ensureWorkerRunning, and restarts on model change", async () => {
    const root = await createTempRoot("zcode-claude-mem-option2-");
    const home = join(root, "home");
    const dataDir = join(root, "data");
    const settingsPath = join(dataDir, "settings.json");
    const pluginDir = join(home, ".zcode", "v2", "claude-mem");
    const bunPath = join(home, ".zcode", "v2", "bun", "bin", "bun");
    await mkdir(join(pluginDir, "node_modules", "claude-mem", "plugin", "scripts"), {
      recursive: true,
    });
    await writeJson(join(pluginDir, "node_modules", "claude-mem", "package.json"), {
      name: "claude-mem",
      version: "17.20.5",
    });
    await writeFile(
      join(pluginDir, "node_modules", "claude-mem", "plugin", "scripts", "worker-service.cjs"),
      "// mock",
      "utf8",
    );
    await mkdir(join(bunPath, ".."), { recursive: true });
    await writeFile(bunPath, "bun", "utf8");

    // 模拟升级前存量 settings.json（无 idleSleepPolicyVersion，旧默认 idleSleepEnabled=true / 900）
    await writeJson(settingsPath, {
      enabled: true,
      providerId: "new-provider",
      modelId: "old-model",
      apiBaseUrl: "http://127.0.0.1:8789/v1",
      apiKey: "test-key",
      apiFormat: "openai-chat-completions",
      idleSleepEnabled: true,
      idleExitSec: 900,
      CLAUDE_MEM_IDLE_SLEEP_ENABLED: "true",
      CLAUDE_MEM_IDLE_EXIT_SEC: "900",
      workerPort: 37877,
    });

    let healthy = false;
    const spawnedEnvs: Array<Record<string, string | undefined>> = [];
    const killedPids: number[] = [];
    let nextPid = 9000;
    const service = createClaudeMemService({
      env: { HOME: home, USERPROFILE: home },
      homeDir: home,
      dataDir,
      settingsPath,
      managedPluginRoot: pluginDir,
      bunBinary: bunPath,
      bunVersion: "1.4.5",
      fetch: (async (input: unknown) => {
        const url = requestUrl(input);
        if (healthy && url.includes("/api/health")) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ status: "ok", version: "17.20.5" }),
          } as Response;
        }
        throw new Error("ECONNREFUSED");
      }) as typeof fetch,
      spawnWorker: (spawnInput) => {
        spawnedEnvs.push({ ...spawnInput.env });
        const pid = ++nextPid;
        healthy = true;
        return {
          pid,
          kill: () => {
            killedPids.push(pid);
            healthy = false;
          },
        };
      },
      killProcess: (pid) => {
        killedPids.push(pid);
        healthy = false;
      },
      isProcessAlive: () => false,
      resolveObserverModel: ({ providerId, modelId }) => ({
        providerId,
        modelId,
        apiBaseUrl: "http://127.0.0.1:8789/v1",
        apiKey: "test-key",
        apiFormat: "openai-chat-completions",
        label: `${providerId}/${modelId}`,
      }),
      requestTimeoutMs: 300,
      startTimeoutMs: 1_000,
      sleep: async () => undefined,
    });

    // 并发调用 ensureWorkerRunning 单飞合并为一次 spawn，并自动把历史 900s 休眠迁移为常驻 0s
    const [ok1, ok2] = await Promise.all([
      service.ensureWorkerRunning(),
      service.ensureWorkerRunning(),
    ]);
    expect(ok1).toBe(true);
    expect(ok2).toBe(true);
    expect(spawnedEnvs).toHaveLength(1);
    expect(spawnedEnvs[0]?.CLAUDE_MEM_IDLE_SLEEP_ENABLED).toBe("false");
    expect(spawnedEnvs[0]?.CLAUDE_MEM_IDLE_EXIT_SEC).toBe("0");

    const migrated = await readJson<Record<string, unknown>>(settingsPath);
    expect(migrated.idleSleepEnabled).toBe(false);
    expect(migrated.idleExitSec).toBe(0);
    expect(migrated.idleSleepPolicyVersion).toBe(2);
    expect(migrated.CLAUDE_MEM_OPENAI_COMPAT_MODEL).toBe("old-model");

    // 即使经 installAndConfigure 切换模型，也必须重启旧 Worker 并写入顶层与 env 新模型
    await service.installAndConfigure({ providerId: "new-provider", modelId: "cn:hy4.1-flash" });
    expect(killedPids.length).toBeGreaterThan(0);
    expect(spawnedEnvs).toHaveLength(2);
    expect(spawnedEnvs[1]?.CLAUDE_MEM_OPENAI_COMPAT_MODEL).toBe("cn:hy4.1-flash");
    const updated = await readJson<Record<string, unknown>>(settingsPath);
    expect(updated.CLAUDE_MEM_OPENAI_COMPAT_MODEL).toBe("cn:hy4.1-flash");
    expect((updated.env as Record<string, string>).CLAUDE_MEM_OPENAI_COMPAT_MODEL).toBe(
      "cn:hy4.1-flash",
    );
  });
});
