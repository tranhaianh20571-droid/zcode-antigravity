import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type Server, type ServerResponse } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  ANTIGRAVITY_BUILTIN_GUARDRAIL_GROUP_NAME,
  AntigravityProfileHooksComposer,
  CLAUDE_MEM_HOOK_GROUP_NAME,
  CLAUDE_MEM_MCP_SERVER_NAME,
  buildAntigravityBuiltinGuardrailGroup,
  syncClaudeMemIntegration,
} from "@zcode/adapters/antigravity";
import { createConfig } from "@zcode/adapters/config";
import {
  CLAUDE_MEM_LEAN_DEFAULTS,
  resolveEffectiveNativeMemoryEnabled,
  type ClaudeMemObservation,
  type ClaudeMemStatus,
} from "@zcode/shared";
import { createClaudeMemService } from "../../../../../packages/services/src/memory/claudeMemService.ts";
import type {
  ClaudeMemCommandResult,
  ClaudeMemCommandRunner,
} from "../../../../../packages/services/src/memory/claudeMemService.ts";
import { resolveClaudeMemUiState } from "../../../../../packages/ui/src/settings/claudeMemViewState.ts";
import { ClaudeMemSettingsView } from "../../../../../packages/ui/src/settings/ClaudeMemSettingsView.tsx";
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
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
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

function createFakeInstallRunner(options: {
  readonly homeDir: string;
  readonly pluginDir: string;
  readonly calls: string[];
}): ClaudeMemCommandRunner {
  return {
    async run(command, args): Promise<ClaudeMemCommandResult> {
      const line = [command, ...args].join(" ");
      options.calls.push(line);
      if (/bun\.sh\/install/u.test(line) || command.includes("powershell") || command === "bash") {
        const bunDir = join(options.homeDir, ".bun", "bin");
        await mkdir(bunDir, { recursive: true });
        await writeFile(join(bunDir, process.platform === "win32" ? "bun.exe" : "bun"), "fake-bun", "utf8");
        await writeFile(join(bunDir, "bun"), "fake-bun", "utf8");
        return { exitCode: 0, stdout: "bun installed", stderr: "" };
      }
      if (args.includes("add") && args.includes("claude-mem")) {
        await mkdir(join(options.pluginDir, "scripts"), { recursive: true });
        await writeFile(
          join(options.pluginDir, "plugin.json"),
          JSON.stringify({ name: "claude-mem", version: "1.0.0-test" }),
          "utf8",
        );
        await writeFile(join(options.pluginDir, "scripts", "worker.js"), "// fake worker\n", "utf8");
        await writeFile(
          join(options.pluginDir, "scripts", "hook-runner.js"),
          "// fake hook runner\n",
          "utf8",
        );
        await writeFile(
          join(options.pluginDir, "scripts", "mcp-server.js"),
          "// fake mcp server\n",
          "utf8",
        );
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

describe("Unified claude-mem memory backend & 3-state minimal settings UI (Ticket 10)", () => {
  it("detects dependencies, installs missing bun/plugin and writes lean settings from an existing ZCode provider model", async () => {
    const root = await createTempRoot("zcode-claude-mem-install-");
    const home = join(root, "home");
    const workspace = join(root, "workspace");
    await mkdir(home, { recursive: true });
    await mkdir(workspace, { recursive: true });
    const dbPath = join(home, ".claude-mem", "claude-mem.db");
    await mkdir(join(home, ".claude-mem"), { recursive: true });
    const db = createObservationsDatabase(dbPath);
    seedObservation(db, {
      project: "alpha",
      title: "Auth flow",
      text: "Login uses token rotation",
      createdAt: 1_700_000_000_000,
    });
    const mockWorker = await startMockClaudeMemWorker(db);
    const pluginDir = join(home, ".zcode", "v2", "claude-mem");
    const runnerCalls: string[] = [];
    const runner = createFakeInstallRunner({ homeDir: home, pluginDir, calls: runnerCalls });
    const services = createProviderServices();
    const integrationChanges: boolean[] = [];
    const service = createClaudeMemService({
      env: { PATH: "", HOME: home, USERPROFILE: home },
      homeDir: home,
      defaultWorkerPort: mockWorker.port,
      runner,
      credentialService: services.credentialService,
      providerSettingsService: services.providerSettingsService,
      settingService: services.settingService,
      onIntegrationChanged: (enabled) => {
        integrationChanges.push(enabled);
      },
      killProcess: () => undefined,
      isProcessAlive: () => false,
      sleep: async () => undefined,
      startTimeoutMs: 300,
      requestTimeoutMs: 500,
    });

    const before = await service.getStatus();
    expect(before).toMatchObject({
      bunInstalled: false,
      pluginInstalled: false,
      configured: false,
      viewState: "unconfigured",
    });

    const status = await service.installAndConfigure({
      providerId: "zai-provider",
      modelId: "glm-5",
    });
    expect(runnerCalls.length).toBeGreaterThanOrEqual(2);
    expect(runnerCalls.some((call) => call.includes("claude-mem"))).toBe(true);
    expect(status).toMatchObject({
      bunInstalled: true,
      pluginInstalled: true,
      configured: true,
      workerRunning: true,
      workerHealthy: true,
      workerPort: mockWorker.port,
      viewState: "ready",
      observerProviderId: "zai-provider",
      observerModelId: "glm-5",
      enabled: true,
    });
    expect(services.credentialLoads).toContain("provider:zai-provider:apiKey");
    expect(services.hostSettingsUpdates.at(-1)).toEqual({
      claudeMemEnabled: true,
      memoryEnabled: false,
    });
    expect(integrationChanges).toEqual([true]);

    const settingsPath = join(home, ".claude-mem", "settings.json");
    const settings = await readJson(settingsPath);
    expect(settings).toMatchObject({
      enabled: true,
      providerId: "zai-provider",
      modelId: "glm-5",
      apiBaseUrl: "https://api.z.example/v1",
      apiKey: "secret-from-credential-store",
      chromaEnabled: CLAUDE_MEM_LEAN_DEFAULTS.chromaEnabled,
      skipReadOnlyTools: true,
      idleSleepEnabled: true,
      disableTodoHijack: true,
      runtime: "bun",
      storage: "sqlite-fts5",
      workerPort: mockWorker.port,
    });
    expect(settings.chromaEnabled).toBe(false);
    expect(JSON.stringify(settings)).toContain("CLAUDE_MEM_DISABLE_TODO_HIJACK");
    expect(JSON.stringify(settings)).not.toContain("\"chromaEnabled\":true");

    const health = await service.checkHealth();
    expect(health).toMatchObject({ healthy: true, port: mockWorker.port });

    const stopped = await service.stopWorker();
    expect(stopped.workerPort).toBe(mockWorker.port);
    await expect(
      readFile(join(home, ".claude-mem", "worker.pid"), "utf8"),
    ).rejects.toThrow();

    // 统一后端开启时，原生 memoryEnabled 在 runtime config 中被强制关闭。
    expect(
      resolveEffectiveNativeMemoryEnabled({ memoryEnabled: true, claudeMemEnabled: true }),
    ).toBe(false);
    expect(resolveEffectiveNativeMemoryEnabled({ memoryEnabled: true })).toBe(true);
    const configResult = createConfig({ env: {}, skipUserConfig: true, workingDirectory: workspace });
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
  });

  it("syncs claude-mem hooks and MCP to native ZCode config and Antigravity profiles, then removes only owned entries", async () => {
    const root = await createTempRoot("zcode-claude-mem-sync-");
    const home = join(root, "home");
    const zcodeHome = join(root, "zcode-home");
    const profileDir = join(zcodeHome, "v2", "antigravity", "profiles", "profile-a");
    const pluginDir = join(home, ".zcode", "v2", "claude-mem");
    await mkdir(join(home, ".claude-mem"), { recursive: true });
    await mkdir(join(pluginDir, "scripts"), { recursive: true });
    await mkdir(join(profileDir, "config"), { recursive: true });
    await writeFile(
      join(pluginDir, "plugin.json"),
      JSON.stringify({ name: "claude-mem", version: "1.0.0-test" }),
      "utf8",
    );
    await writeFile(
      join(home, ".claude-mem", "settings.json"),
      JSON.stringify({
        enabled: true,
        providerId: "zai-provider",
        modelId: "glm-5",
        apiBaseUrl: "https://api.z.example/v1",
        apiKey: "test-key",
      }),
      "utf8",
    );
    const nativeConfigPath = join(home, ".zcode", "cli", "config.json");
    await writeJson(nativeConfigPath, {
      hooks: {
        enabled: true,
        events: {
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [{ type: "command", command: "echo existing-native-hook", enabled: true }],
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
        },
      },
    });
    const composer = new AntigravityProfileHooksComposer(profileDir);
    await composer.setGroup(ANTIGRAVITY_BUILTIN_GUARDRAIL_GROUP_NAME, buildAntigravityBuiltinGuardrailGroup({ profileDir }));
    await composer.setGroup("zcode-hook-bridge", { enabled: true, PreToolUse: [] });

    const enabledResult = await syncClaudeMemIntegration({
      env: { HOME: home, USERPROFILE: home },
      homeDir: home,
      zcodeHome,
      antigravityProfileDirs: [profileDir],
      nativeConfigPath,
      bunPath: join(home, ".bun", "bin", "bun"),
      pluginRoot: pluginDir,
    });
    expect(enabledResult.enabled).toBe(true);
    expect(enabledResult.profiles).toHaveLength(1);
    expect(enabledResult.profiles[0]?.hooksChanged).toBe(true);
    expect(enabledResult.profiles[0]?.mcpChanged).toBe(true);

    const nativeConfig = await readJson<{
      hooks: { enabled: boolean; events: Record<string, Array<{ matcher?: string; hooks: Array<Record<string, unknown>> }>> };
      mcp: { servers: Record<string, Record<string, unknown>> };
    }>(nativeConfigPath);
    expect(nativeConfig.mcp.servers["existing-native-server"]).toBeTruthy();
    expect(nativeConfig.mcp.servers[CLAUDE_MEM_MCP_SERVER_NAME]).toMatchObject({
      type: "stdio",
      args: expect.arrayContaining([expect.stringContaining("mcp-server.js"), "--mode", "zcode-native"]),
      env: expect.objectContaining({
        CLAUDE_MEM_DISABLE_TODO_HIJACK: "true",
        CLAUDE_MEM_DISABLE_TODO_TOOLS: "true",
      }),
    });
    expect(nativeConfig.hooks.events.PreToolUse).toHaveLength(2);
    expect(
      nativeConfig.hooks.events.PreToolUse.some((matcher) =>
        matcher.hooks.some((hook) => hook.command === "echo existing-native-hook"),
      ),
    ).toBe(true);
    expect(
      nativeConfig.hooks.events.PreToolUse.some((matcher) =>
        matcher.hooks.some((hook) => /claude-mem|hook-runner\.js/u.test(String(hook.command))),
      ),
    ).toBe(true);
    for (const event of ["SessionStart", "UserPromptSubmit", "Stop"]) {
      expect(nativeConfig.hooks.events[event]).toBeTruthy();
    }

    const profileGroups = await composer.readGroups();
    expect(profileGroups[CLAUDE_MEM_HOOK_GROUP_NAME]).toMatchObject({
      enabled: true,
      mode: "antigravity-cli",
    });
    expect(JSON.stringify(profileGroups[CLAUDE_MEM_HOOK_GROUP_NAME])).toContain("antigravity-cli");
    expect(profileGroups[ANTIGRAVITY_BUILTIN_GUARDRAIL_GROUP_NAME]).toBeTruthy();
    expect(profileGroups["zcode-hook-bridge"]).toEqual({ enabled: true, PreToolUse: [] });
    const profileMcp = await readJson<{ mcpServers: Record<string, Record<string, unknown>> }>(
      join(profileDir, "config", "mcp_config.json"),
    );
    expect(profileMcp.mcpServers[CLAUDE_MEM_MCP_SERVER_NAME]).toMatchObject({
      args: expect.arrayContaining([expect.stringContaining("mcp-server.js"), "--mode", "antigravity-cli"]),
      env: expect.objectContaining({ CLAUDE_MEM_DISABLE_TODO_HIJACK: "true" }),
    });

    const disabledResult = await syncClaudeMemIntegration({
      env: { HOME: home, USERPROFILE: home },
      homeDir: home,
      zcodeHome,
      antigravityProfileDirs: [profileDir],
      nativeConfigPath,
      bunPath: join(home, ".bun", "bin", "bun"),
      pluginRoot: pluginDir,
      enabled: false,
    });
    expect(disabledResult.enabled).toBe(false);

    const cleanedNative = await readJson(nativeConfigPath);
    expect(JSON.stringify(cleanedNative)).not.toContain("claude-mem");
    expect(JSON.stringify(cleanedNative)).not.toContain("hook-runner.js");
    expect(
      (cleanedNative as { hooks: { events: Record<string, Array<{ hooks: Array<{ command: string }> }>> } })
        .hooks.events.PreToolUse.some((matcher) =>
          matcher.hooks.some((hook) => hook.command === "echo existing-native-hook"),
        ),
    ).toBe(true);
    expect(
      (cleanedNative as { mcp: { servers: Record<string, unknown> } }).mcp.servers[
        "existing-native-server"
      ],
    ).toBeTruthy();

    const cleanedGroups = await composer.readGroups();
    expect(cleanedGroups).not.toHaveProperty(CLAUDE_MEM_HOOK_GROUP_NAME);
    expect(cleanedGroups[ANTIGRAVITY_BUILTIN_GUARDRAIL_GROUP_NAME]).toBeTruthy();
    expect(cleanedGroups["zcode-hook-bridge"]).toEqual({ enabled: true, PreToolUse: [] });
    const cleanedProfileMcp = await readFile(join(profileDir, "config", "mcp_config.json"), "utf8");
    expect(cleanedProfileMcp).not.toContain("claude-mem");
  });

  it("browses, searches, previews and deletes observations via Worker API with SQLite fallback", async () => {
    const root = await createTempRoot("zcode-claude-mem-data-");
    const home = join(root, "home");
    const pluginDir = join(home, ".zcode", "v2", "claude-mem");
    await mkdir(join(home, ".claude-mem"), { recursive: true });
    await mkdir(join(pluginDir, "scripts"), { recursive: true });
    await writeJson(join(home, ".claude-mem", "settings.json"), {
      enabled: true,
      providerId: "zai-provider",
      modelId: "glm-5",
      apiBaseUrl: "https://api.z.example/v1",
      apiKey: "test-key",
      workerPort: 37777,
    });
    const db = createObservationsDatabase(join(home, ".claude-mem", "claude-mem.db"));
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
    await writeJson(join(home, ".claude-mem", "worker.pid"), {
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
    const remainingBeta = db.prepare("SELECT COUNT(*) AS count FROM observations WHERE id = ?").get(betaOne) as {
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

  it("resolves strict 3-state UI view model and renders minimal onboarding, ready, degraded and remote states", async () => {
    const root = await createTempRoot("zcode-claude-mem-ui-");
    const home = join(root, "home");
    await mkdir(join(home, ".claude-mem"), { recursive: true });
    await writeJson(join(home, ".claude-mem", "settings.json"), {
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
      workerPort: 37777,
      viewState: "ready",
      enabled: true,
      observerProviderId: "zai-provider",
      observerModelId: "glm-5",
      observerModelLabel: "Z.ai / GLM-5",
      chromaEnabled: false,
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
});
