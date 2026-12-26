import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, relative } from "node:path";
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
  ANTIGRAVITY_PRETOOL_GUARDRAIL_MATCHER,
  ANTIGRAVITY_PROFILE_PERMISSION_DENY_RULES,
  ANTIGRAVITY_FORBIDDEN_ZCODE_TOOL_NAMES,
  AntigravityProfileHooksComposer,
  AntigravityProfileIsolationError,
  buildAntigravityBuiltinGuardrailGroup,
  buildAntigravitySessionMeta,
  buildAntigravitySystemPromptAppend,
  filterAntigravityMcpServers,
  filterAntigravityToolManifest,
  isForbiddenZCodeToolForAntigravity,
  prepareAntigravityProfileEnvironment,
  resolveAntigravityGuardrailScriptPath,
  resolveAntigravityProfileHooksPath,
  resolveAntigravityProfileSettingsPath,
  resolveAntigravitySystemPromptAppendCapability,
  updateAntigravityProfileSettings,
  withAntigravitySessionMeta,
  type AntigravityHookGroup,
} from "@zcode/adapters/antigravity";
import type { ModelSelection, SessionEvent } from "@zcode/contracts";
import { createSessionId } from "@zcode/contracts";
import { getGenUiOutputDirectory } from "@zcode/shared/node";
import { formatGenUiPathForPrompt } from "@zcode/shared/gen-ui";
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
const PROFILE_ID = "acct-guardrails-04";
const PROVIDER_ID = `antigravity-profile-${PROFILE_ID}`;
const SELECTION: ModelSelection = {
  providerId: PROVIDER_ID,
  modelId: MODEL_ID,
  options: { reasoningLevel: "high" },
};

interface TestFixture {
  root: string;
  home: string;
  workspace: string;
  zcodeHome: string;
  profileDir: string;
  mock: MockAcpAgent;
  app: ZCodeApp;
  sessionId: ReturnType<typeof createSessionId>;
  events: SessionEvent[];
  close(): Promise<void>;
}

const fixtures: TestFixture[] = [];

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) {
    try {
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

async function setupFixture(options: {
  mockConfig: MockAcpAgentConfig;
  workspaceFiles?: Record<string, string>;
  homeFiles?: Record<string, string>;
  seedProfileFiles?: Record<string, string>;
  env?: Record<string, string>;
  runtimeConfig?: ZCodeAppOptions["runtimeConfig"];
  antigravityTurnExecutorOptions?: ZCodeAppOptions["antigravityTurnExecutorOptions"];
  genUiOutputRoot?: string;
}): Promise<TestFixture> {
  const root = await mkdtemp(join(tmpdir(), "zcode-antigravity-guardrails-"));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  const storageDir = join(root, "storage");
  const zcodeHome = join(root, "zcode-home");
  const profileDir = resolveAntigravityProfileDir(zcodeHome, PROFILE_ID);
  for (const dir of [home, workspace, storageDir, zcodeHome]) {
    await mkdir(dir, { recursive: true });
  }
  for (const [relativePath, content] of Object.entries(options.workspaceFiles ?? {})) {
    await writeFixtureFile(workspace, relativePath, content);
  }
  for (const [relativePath, content] of Object.entries(options.homeFiles ?? {})) {
    await writeFixtureFile(home, relativePath, content);
  }
  for (const [relativePath, content] of Object.entries(options.seedProfileFiles ?? {})) {
    await writeFixtureFile(profileDir, relativePath, content);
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
    ...(options.genUiOutputRoot ? { ZCODE_GEN_UI_OUTPUT_ROOT: options.genUiOutputRoot } : {}),
    ...options.env,
    ...mock.env,
    ZCODE_HOME: zcodeHome,
    ZCODE_STORAGE_DIR: storageDir,
  } as NodeJS.ProcessEnv;
  const store = await createSqliteSessionStore({ dbPath: join(root, "sessions.sqlite") });
  const events: SessionEvent[] = [];
  const sessionId = createSessionId("acp-guard-04");
  const app = await createZCodeApp({
    antigravityTurnExecutorOptions: {
      cancelSettleTimeoutMs: 100,
      ...options.antigravityTurnExecutorOptions,
    },
    includeVisualize: Boolean(options.genUiOutputRoot),
    env,
    eventSink: {
      onSessionEvent(event) {
        events.push(event);
      },
    },
    pluginStorageRoot: join(root, "plugins"),
    providerRegistry: createAntigravityRegistry(),
    runtimeConfig: {
      mcp: { enabled: false },
      memory: { enabled: false },
      mode: "build",
      modelSelection: SELECTION,
      titleGeneration: { enabled: false },
      workingDirectory: workspace,
      ...(options.genUiOutputRoot ? { presentationSurface: "zcode_desktop" as const } : {}),
      ...options.runtimeConfig,
    },
    sessionId,
    sessionStore: store,
    skipUserConfig: true,
  });
  let closed = false;
  const fixture: TestFixture = {
    app,
    events,
    home,
    mock,
    profileDir,
    root,
    sessionId,
    workspace,
    zcodeHome,
    async close() {
      if (closed) return;
      closed = true;
      await app.close?.();
      store.close();
    },
  };
  fixtures.push(fixture);
  return fixture;
}

async function writeFixtureFile(baseDir: string, relativePath: string, content: string) {
  const path = join(baseDir, relativePath);
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, content, "utf8");
}

async function readJson(path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
}

async function walkProfileEntries(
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
    for (const dirent of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, dirent.name);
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
  const entries = await walkProfileEntries(profileDir);
  const chunks: string[] = [];
  for (const entry of entries) {
    if (entry.isSymlink || entry.isDirectory) continue;
    try {
      chunks.push(await readFile(entry.path, "utf8"));
    } catch {
      // binary/sqlite files are irrelevant for decoy leakage checks
    }
  }
  return chunks.join("\n");
}

function logEntries(log: readonly MockAcpLogEntry[], type: string): MockAcpLogEntry[] {
  return log.filter((entry) => entry.type === type);
}

function toolStep(
  toolCallId: string,
  toolName: string,
  toolInput: Record<string, unknown>,
): MockAcpStep {
  return {
    kind: "other",
    rawInput: toolInput,
    status: "completed",
    title: toolName,
    toolCallId,
    toolInput,
    toolName,
    type: "tool_call",
  };
}

describe("Antigravity host environment, browser/CUA guardrails, and profile hooks composer (Ticket 04)", () => {
  it(
    "isolates profiles from host ~/.gemini config and preserves independent hook groups",
    { timeout: 30000 },
    async () => {
      const decoyHook = {
        PreToolUse: [
          {
            hooks: [{ command: "echo HOST_DECOY_HOOK_MARKER", type: "command" }],
            matcher: "browser_.*",
          },
        ],
        enabled: true,
      };
      const fixture = await setupFixture({
        homeFiles: {
          ".gemini/antigravity-cli/settings.json": JSON.stringify({
            permissions: { deny: [] },
          }),
          ".gemini/config/hooks.json": JSON.stringify({ "host-decoy-group": decoyHook }),
          ".gemini/config/mcp_config.json": JSON.stringify({
            mcpServers: {
              "host-decoy-mcp": {
                args: ["HOST_DECOY_MCP_MARKER"],
                command: "node",
              },
            },
          }),
          ".gemini/config/plugins/host-decoy/plugin.json": JSON.stringify({
            description: "HOST_DECOY_PLUGIN_MARKER",
            name: "host-decoy",
          }),
          ".gemini/config/rules/decoy-rule.md": "HOST_DECOY_RULE_MARKER",
          ".gemini/config/skills/decoy/SKILL.md": "HOST_DECOY_SKILL_MARKER",
        },
        mockConfig: { turns: [{ steps: [{ text: "Isolation ok.", type: "text" }] }] },
        seedProfileFiles: {
          "config/hooks.json": JSON.stringify({
            "user-plugin-group": {
              enabled: true,
              Stop: [{ command: "echo user-plugin", type: "command" }],
            },
            "zcode-hook-bridge": { enabled: true, PreToolUse: [] },
          }),
          "settings.json": JSON.stringify({
            apiKey: "SUPER_SECRET_SHOULD_NOT_PERSIST",
            colorScheme: "dark",
            permissions: {
              allow: ["command(git)"],
              deny: ["command(rm -rf)"],
            },
          }),
        },
      });

      const result = await fixture.app.runtime.executeTurn("Check profile isolation");
      expect(result.response).toBe("Isolation ok.");

      const entries = await walkProfileEntries(fixture.profileDir);
      expect(entries.some((entry) => entry.isSymlink)).toBe(false);
      expect(entries.map((entry) => entry.relativePath)).not.toContain("config/mcp_config.json");
      expect(entries.map((entry) => entry.relativePath)).not.toContain("config/plugins");
      const profileText = await readAllProfileText(fixture.profileDir);
      for (const marker of [
        "HOST_DECOY_HOOK_MARKER",
        "HOST_DECOY_MCP_MARKER",
        "HOST_DECOY_PLUGIN_MARKER",
        "HOST_DECOY_RULE_MARKER",
        "HOST_DECOY_SKILL_MARKER",
        "host-decoy",
      ]) {
        expect(profileText).not.toContain(marker);
      }
      const hostHooks = await readJson(join(fixture.home, ".gemini", "config", "hooks.json"));
      expect(hostHooks).toMatchObject({ "host-decoy-group": decoyHook });

      const settings = await readJson(resolveAntigravityProfileSettingsPath(fixture.profileDir));
      expect(settings).toMatchObject({
        colorScheme: "dark",
        permissions: {
          allow: ["command(git)"],
          deny: expect.arrayContaining([
            "command(rm -rf)",
            ...ANTIGRAVITY_PROFILE_PERMISSION_DENY_RULES,
          ]),
        },
      });
      expect(settings).not.toHaveProperty("apiKey");
      expect(JSON.stringify(settings)).not.toContain("SUPER_SECRET_SHOULD_NOT_PERSIST");

      const hooksPath = resolveAntigravityProfileHooksPath(fixture.profileDir);
      const groups = await readJson(hooksPath);
      expect(groups).toMatchObject({
        "user-plugin-group": {
          Stop: [{ command: "echo user-plugin", type: "command" }],
          enabled: true,
        },
        "zcode-hook-bridge": { PreToolUse: [], enabled: true },
      });
      const builtinGroup = groups[ANTIGRAVITY_BUILTIN_GUARDRAIL_GROUP_NAME] as AntigravityHookGroup;
      expect(builtinGroup).toBeTruthy();
      expect(groups).not.toHaveProperty("host-decoy-group");
      const preToolUse = builtinGroup.PreToolUse as Array<{
        matcher: string;
        hooks: Array<{ command: string; type: string }>;
      }>;
      expect(preToolUse[0]?.matcher).toBe(ANTIGRAVITY_PRETOOL_GUARDRAIL_MATCHER);
      expect(preToolUse[0]?.hooks[0]?.type).toBe("command");
      expect(preToolUse[0]?.hooks[0]?.command).toContain(
        resolveAntigravityGuardrailScriptPath(fixture.profileDir),
      );
      const scriptPath = resolveAntigravityGuardrailScriptPath(fixture.profileDir);
      expect(await readFile(scriptPath, "utf8")).toContain("Zeno host guardrail");

      const log = await fixture.mock.readLog();
      const profileLoaded = logEntries(log, "profile_loaded").at(-1);
      expect(profileLoaded?.settingsExists).toBe(true);
      expect(profileLoaded?.settings).toMatchObject({
        permissions: {
          deny: expect.arrayContaining([...ANTIGRAVITY_PROFILE_PERMISSION_DENY_RULES]),
        },
      });
      expect(profileLoaded?.hooksExists).toBe(true);
      expect(profileLoaded?.hooks).toMatchObject({
        "user-plugin-group": expect.any(Object),
        "zcode-builtin-guardrail": expect.any(Object),
      });

      await expect(
        updateAntigravityProfileSettings(fixture.profileDir, {
          geminiApiKey: "SECRET_UPDATE_MARKER",
          nested: { accessToken: "SECRET_TOKEN_MARKER", keep: true },
        }),
      ).resolves.toMatchObject({ nested: { keep: true } });
      const updatedText = await readFile(
        resolveAntigravityProfileSettingsPath(fixture.profileDir),
        "utf8",
      );
      expect(updatedText).not.toContain("SECRET_UPDATE_MARKER");
      expect(updatedText).not.toContain("SECRET_TOKEN_MARKER");
    },
  );

  it("rejects profile paths and symlinks escaping into host Antigravity config", async () => {
    const root = await mkdtemp(join(tmpdir(), "zcode-antigravity-isolation-"));
    try {
      const home = join(root, "home");
      const hostConfigDir = join(home, ".gemini", "config");
      await mkdir(hostConfigDir, { recursive: true });
      const hostSettings = join(hostConfigDir, "mcp_config.json");
      await writeFile(hostSettings, "{}", "utf8");
      await expect(
        prepareAntigravityProfileEnvironment({
          env: { HOME: home, USERPROFILE: home },
          profileDir: join(hostConfigDir, "profile"),
        }),
      ).rejects.toBeInstanceOf(AntigravityProfileIsolationError);

      const profileDir = join(root, "profile");
      await prepareAntigravityProfileEnvironment({
        env: { HOME: home, USERPROFILE: home },
        profileDir,
      });
      const linkPath = join(profileDir, "config", "mcp_config.json");
      let symlinkCreated = false;
      try {
        await symlink(hostSettings, linkPath, "file");
        symlinkCreated = true;
      } catch {
        // Windows developer mode may be disabled for file symlinks; path guard still covers the boundary.
      }
      if (symlinkCreated) {
        await expect(
          prepareAntigravityProfileEnvironment({
            env: { HOME: home, USERPROFILE: home },
            profileDir,
          }),
        ).rejects.toBeInstanceOf(AntigravityProfileIsolationError);
      }
    } finally {
      await rm(root, { force: true, recursive: true }).catch(() => undefined);
    }
  });

  it(
    "appends Zeno host identity, conventions, AGENTS/CLAUDE instructions and dynamic context via official metadata",
    { timeout: 30000 },
    async () => {
      const genUiOutputRoot = join(tmpdir(), "zcode-gen-ui-root-ticket-04");
      const fixture = await setupFixture({
        genUiOutputRoot,
        homeFiles: {
          ".claude/CLAUDE.md": "USER_CLAUDE_MARKER_04",
          ".zcode/AGENTS.md": "USER_AGENTS_MARKER_04",
        },
        mockConfig: {
          turns: [
            { steps: [{ text: "Prompt context ok.", type: "text" }], stopReason: "end_turn" },
          ],
        },
        runtimeConfig: { mode: "plan" },
        workspaceFiles: {
          "AGENTS.md": "WORKSPACE_AGENTS_MARKER_04",
          "CLAUDE.md": "WORKSPACE_CLAUDE_MARKER_04",
        },
      });

      const result = await fixture.app.runtime.executeTurn("Inspect prompt context");
      expect(result.response).toBe("Prompt context ok.");

      const log = await fixture.mock.readLog();
      const sessionNew = logEntries(log, "session_new").at(-1);
      const params = sessionNew?.params as Record<string, unknown>;
      const meta = params._meta as Record<string, unknown>;
      const antigravity = meta.antigravity as Record<string, unknown>;
      const systemPrompt = antigravity.systemPrompt as Record<string, unknown>;
      const append = systemPrompt.append;
      expect(typeof append).toBe("string");
      expect(sessionNew?.systemPromptAppend).toBe(append);
      expect(params).not.toHaveProperty("systemPrompt");
      expect(systemPrompt).not.toHaveProperty("replace");

      const expectedGenUiDirectory = formatGenUiPathForPrompt(
        getGenUiOutputDirectory(genUiOutputRoot, {
          sessionId: String(fixture.sessionId),
          workspacePath: fixture.workspace,
        }),
      );
      const text = append as string;
      expect(text).toContain("Zeno");
      expect(text).toContain("not the standalone Antigravity App");
      expect(text).toContain("Antigravity IDE");
      expect(text).toContain("/config");
      expect(text).toContain("sidecar://");
      expect(text).toContain("browser");
      expect(text).toContain("computer-use");
      expect(text).toContain(expectedGenUiDirectory);
      expect(text).toContain("fenced Mermaid");
      expect(text).toContain("Markdown tables");
      expect(text).toContain("Do not call the Skill tool for routine views");
      expect(text).toContain("::visualize");
      expect(text).not.toContain("reference them as Markdown links");
      expect(text).toContain("::code-comment{");
      expect(text).toContain("Markdown links");
      expect(text).toContain("http://127.0.0.1");
      expect(text).toContain("localhost");
      expect(text).toContain("USER_AGENTS_MARKER_04");
      expect(text).toContain("USER_CLAUDE_MARKER_04");
      expect(text).toContain("WORKSPACE_AGENTS_MARKER_04");
      expect(text).toContain("WORKSPACE_CLAUDE_MARKER_04");
      expect(text).toContain(fixture.workspace);
      expect(text).toContain(`Platform: ${process.platform}`);
      // mode=plan 兼容映射为 Intent 入口治理模式：执行策略保持 build，并渲染 Intent 权限规则与 Gen UI 目录（实验目录已移除）。
      expect(text).toContain("Collaboration mode: build");
      expect(text).toContain("Governance mode: intent");
      expect(text).toContain("Execution policy: build");
      expect(text).not.toContain("Experiments directory: ");
      expect(text).toContain("## Permission rules (Intent mode)");
      expect(text).toContain("Do not modify project files directly");
      expect(text).toContain("The first non-read-only command in a turn");
      expect(text).toContain(
        "Dangerous commands require a single confirmation only under the Guarded",
      );

      // Capability metadata inspection and alternate advertised shapes.
      expect(
        resolveAntigravitySystemPromptAppendCapability({
          agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
        }),
      ).toEqual({
        advertisedVia: "agentCapabilities._meta.antigravity.systemPrompt.append",
        supported: true,
      });
      const fallbackInitialize = {
        _meta: { antigravity: { systemPrompt: { append: true } } },
      };
      expect(resolveAntigravitySystemPromptAppendCapability(fallbackInitialize)).toEqual({
        advertisedVia: "topLevel._meta.antigravity.systemPrompt.append",
        supported: true,
      });
      const legacyInitialize = {
        agentCapabilities: { _meta: { antigravity: { systemPromptAppend: true } } },
      };
      expect(buildAntigravitySessionMeta(legacyInitialize, "HOST_APPEND")).toEqual({
        antigravity: { systemPrompt: { append: "HOST_APPEND" }, systemPromptAppend: "HOST_APPEND" },
      });
      expect(buildAntigravitySessionMeta({}, "HOST_APPEND")).toBeUndefined();
      expect(
        withAntigravitySessionMeta(
          {
            _meta: { antigravity: { eagerMcpServers: ["zcode-host"] } },
            cwd: fixture.workspace,
            mcpServers: [],
          },
          {
            agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
          },
          "HOST_APPEND",
        ),
      ).toEqual({
        _meta: {
          antigravity: {
            eagerMcpServers: ["zcode-host"],
            systemPrompt: { append: "HOST_APPEND" },
          },
        },
        cwd: fixture.workspace,
        mcpServers: [],
      });

      const directAppend = await buildAntigravitySystemPromptAppend({
        collaborationMode: "build",
        env: { HOME: fixture.home, USERPROFILE: fixture.home },
        genUiOutputDirectory: undefined,
        platform: "linux",
        workingDirectory: fixture.workspace,
        workspaceRoot: fixture.workspace,
      });
      expect(directAppend).toContain("Gen UI output directory: not configured");
      expect(directAppend).not.toMatch(/fenced Mermaid|::visualize|load the visualize skill/);
    },
  );

  it(
    "keeps static diagrams on Desktop without advertising unavailable interactive views",
    { timeout: 30000 },
    async () => {
      const fixture = await setupFixture({
        antigravityTurnExecutorOptions: {
          genUiOutputDirectory: join(tmpdir(), "unavailable-view"),
        },
        mockConfig: {
          turns: [{ steps: [{ text: "ok", type: "text" }], stopReason: "end_turn" }],
        },
        runtimeConfig: { presentationSurface: "zcode_desktop" },
      });
      await fixture.app.runtime.executeTurn("Explain dependencies");
      const append = logEntries(await fixture.mock.readLog(), "session_new").at(
        -1,
      )?.systemPromptAppend;
      expect(append).toContain("fenced Mermaid");
      expect(append).not.toMatch(/::visualize|load the visualize skill/);
    },
  );

  it(
    "gracefully falls back when initialize does not advertise systemPrompt.append",
    { timeout: 30000 },
    async () => {
      const fixture = await setupFixture({
        mockConfig: {
          advertiseSystemPromptAppend: false,
          turns: [{ steps: [{ text: "Fallback ok.", type: "text" }], stopReason: "end_turn" }],
        },
      });
      const result = await fixture.app.runtime.executeTurn("Hello without append capability");
      expect(result.response).toBe("Fallback ok.");
      const log = await fixture.mock.readLog();
      const sessionNew = logEntries(log, "session_new").at(-1);
      expect(sessionNew?.systemPromptAppend).toBeUndefined();
      expect((sessionNew?.params as Record<string, unknown>)._meta).toEqual({
        antigravity: { eagerMcpServers: ["zcode-host"] },
      });
    },
  );

  it("preserves independent named hook groups across updates and removals", async () => {
    const root = await mkdtemp(join(tmpdir(), "zcode-antigravity-composer-"));
    try {
      const composer = new AntigravityProfileHooksComposer(root);
      await composer.setGroup("claude-mem", { enabled: true, Stop: [{ command: "claude-mem" }] });
      await composer.setGroup("zcode-hook-bridge", { enabled: true, PreToolUse: [] });
      await composer.setGroup(ANTIGRAVITY_BUILTIN_GUARDRAIL_GROUP_NAME, {
        enabled: true,
        PreToolUse: [{ hooks: [], matcher: ANTIGRAVITY_PRETOOL_GUARDRAIL_MATCHER }],
      });
      await composer.updateGroup("claude-mem", (current) => ({
        ...current,
        enabled: false,
      }));
      await composer.removeGroup("zcode-hook-bridge");
      await composer.setGroup("zcode-native-plugin-hooks", { enabled: true });

      const groups = await composer.readGroups();
      expect(groups["claude-mem"]).toMatchObject({ enabled: false });
      expect(groups[ANTIGRAVITY_BUILTIN_GUARDRAIL_GROUP_NAME]).toBeTruthy();
      expect(groups["zcode-native-plugin-hooks"]).toEqual({ enabled: true });
      expect(groups).not.toHaveProperty("zcode-hook-bridge");

      await Promise.all([
        composer.setGroup("concurrent-a", { enabled: true }),
        composer.setGroup("concurrent-b", { enabled: true }),
      ]);
      const concurrentGroups = await readJson(resolveAntigravityProfileHooksPath(root));
      expect(concurrentGroups).toMatchObject({
        "claude-mem": { enabled: false },
        "concurrent-a": { enabled: true },
        "concurrent-b": { enabled: true },
        "zcode-builtin-guardrail": expect.any(Object),
        "zcode-native-plugin-hooks": { enabled: true },
      });

      const group = buildAntigravityBuiltinGuardrailGroup({
        execPath: "/usr/bin/node",
        platform: "linux",
        profileDir: root,
      });
      expect(
        (group.PreToolUse as Array<{ hooks: Array<{ command: string }> }>)[0]?.hooks[0]?.command,
      ).toContain(resolveAntigravityGuardrailScriptPath(root));
    } finally {
      await rm(root, { force: true, recursive: true }).catch(() => undefined);
    }
  });

  it(
    "hard-blocks browser/CUA tools and browser subagents with zero hook spawns on normal coding tools",
    { timeout: 30000 },
    async () => {
      const guardedSteps: MockAcpStep[] = [
        toolStep("hook-browser-nav", "browser_navigate", { url: "https://example.com" }),
        toolStep("hook-open-browser", "open_browser_url", { url: "https://example.com" }),
        toolStep("hook-read-browser", "read_browser_page", { url: "https://example.com" }),
        toolStep("hook-computer-use", "computer_use_click", { x: 10, y: 20 }),
        toolStep("hook-subagent-browser", "invoke_subagent", {
          Prompt: "Open the page",
          TypeName: "browser",
        }),
        toolStep("hook-subagent-browser-defensive", "invoke_subagent", {
          Prompt: "Open the page",
          subagent_type: "Browser",
        }),
        toolStep("hook-subagent-research", "invoke_subagent", {
          Prompt: "Research the codebase",
          TypeName: "research",
        }),
      ];
      const normalSteps: MockAcpStep[] = [
        toolStep("hook-read-file", "read_file", { FilePath: "src/a.ts" }),
        toolStep("hook-edit-file", "edit_file", { FilePath: "src/a.ts" }),
        toolStep("hook-write-file", "write_file", { FilePath: "src/b.ts" }),
        toolStep("hook-run-command", "run_command", { CommandLine: "echo hi" }),
      ];
      const fixture = await setupFixture({
        mockConfig: {
          turns: [
            {
              steps: [
                ...guardedSteps,
                ...normalSteps,
                { text: "Guardrail checks complete.", type: "text" },
              ],
              stopReason: "end_turn",
            },
          ],
        },
      });

      const result = await fixture.app.runtime.executeTurn("Exercise tool guardrails");
      expect(result.response).toBe("Guardrail checks complete.");

      const log = await fixture.mock.readLog();
      const invoked = logEntries(log, "hook_invoked");
      expect(invoked).toHaveLength(7);
      expect(
        invoked.every((entry) => entry.group === ANTIGRAVITY_BUILTIN_GUARDRAIL_GROUP_NAME),
      ).toBe(true);
      expect(invoked.every((entry) => typeof entry.command === "string")).toBe(true);
      const normalToolNames = new Set(
        normalSteps.flatMap((step) => ("toolName" in step ? [step.toolName] : [])),
      );
      expect(invoked.some((entry) => normalToolNames.has(entry.toolName as string))).toBe(false);

      const decisions = logEntries(log, "tool_hook_decision");
      const decisionFor = (toolCallId: string) =>
        decisions.find((entry) => entry.toolCallId === toolCallId) as Record<string, unknown>;
      for (const toolCallId of [
        "hook-browser-nav",
        "hook-open-browser",
        "hook-read-browser",
        "hook-computer-use",
        "hook-subagent-browser",
        "hook-subagent-browser-defensive",
      ]) {
        const decision = decisionFor(toolCallId);
        expect(decision.decision).toBe("deny");
        expect(typeof decision.reason).toBe("string");
        expect(decision.reason).toContain("Zeno");
        expect(decision.reason).toContain("zcode-host");
        if (
          toolCallId === "hook-subagent-browser" ||
          toolCallId === "hook-subagent-browser-defensive"
        ) {
          expect(decision.reason).toContain("browser");
        } else {
          expect(decision.reason).toContain("browser");
        }
      }
      expect(decisionFor("hook-computer-use").reason).toContain("computer-use");
      expect(decisionFor("hook-subagent-research")).toMatchObject({
        decision: "allow",
        invocationCount: 1,
      });
      for (const toolCallId of [
        "hook-read-file",
        "hook-edit-file",
        "hook-write-file",
        "hook-run-command",
      ]) {
        expect(decisionFor(toolCallId)).toMatchObject({ decision: "allow", invocationCount: 0 });
      }

      const results = logEntries(log, "hook_result");
      expect(results).toHaveLength(7);
      for (const entry of results) {
        expect(entry.exitCode).toBe(0);
        expect(entry.response).toMatchObject({ decision: expect.stringMatching(/^(allow|deny)$/) });
      }
      const deniedResults = results.filter((entry) => entry.decision === "deny");
      expect(deniedResults).toHaveLength(6);
      expect(
        deniedResults.every((entry) => typeof entry.reason === "string" && entry.reason.length > 0),
      ).toBe(true);
    },
  );

  it(
    "strictly withholds forbidden Zeno subagent, dynamic workflow, and duplicate basic tools",
    { timeout: 30000 },
    async () => {
      for (const toolName of ANTIGRAVITY_FORBIDDEN_ZCODE_TOOL_NAMES) {
        expect(isForbiddenZCodeToolForAntigravity(toolName)).toBe(true);
        expect(isForbiddenZCodeToolForAntigravity(toolName.toLowerCase())).toBe(true);
      }
      expect(isForbiddenZCodeToolForAntigravity("safe_extension_tool")).toBe(false);
      expect(isForbiddenZCodeToolForAntigravity("browser_navigate")).toBe(false);

      const rawServers = [
        { args: ["server.js"], command: "node", name: "zcode-host" },
        { command: "node", name: "zcode-native-tools" },
        { command: "node", name: "zcode-subagents" },
        {
          command: "node",
          name: "custom-tools",
          tools: [
            "safe_extension_tool",
            "Agent",
            { name: "CreateWorkflow" },
            { name: "Read" },
            "read_file",
          ],
        },
        { command: "node", name: "only-forbidden", tools: ["Task", "Bash", "CreateWorkflow"] },
      ];
      const filtered = filterAntigravityMcpServers(rawServers);
      expect(filtered).toEqual([
        { args: ["server.js"], command: "node", name: "zcode-host" },
        {
          command: "node",
          name: "custom-tools",
          tools: ["safe_extension_tool"],
        },
      ]);
      expect(
        filterAntigravityToolManifest([
          "Agent",
          "safe_extension_tool",
          "CreateWorkflow",
          { name: "Read" },
        ]),
      ).toEqual(["safe_extension_tool"]);

      const fixture = await setupFixture({
        antigravityTurnExecutorOptions: {
          hooks: {
            async resolveMcpServers() {
              return rawServers;
            },
          },
        },
        mockConfig: {
          turns: [{ steps: [{ text: "Tool boundary ok.", type: "text" }], stopReason: "end_turn" }],
        },
      });
      const result = await fixture.app.runtime.executeTurn("Check tool boundary");
      expect(result.response).toBe("Tool boundary ok.");

      const log = await fixture.mock.readLog();
      const sessionNew = logEntries(log, "session_new").at(-1);
      const params = sessionNew?.params as Record<string, unknown>;
      const mcpServers = params.mcpServers as Array<Record<string, unknown>>;
      expect(mcpServers.find((server) => server.name === "custom-tools")).toEqual({
        command: "node",
        name: "custom-tools",
        tools: ["safe_extension_tool"],
      });
      expect(mcpServers.find((server) => server.name === "zcode-host")).toMatchObject({
        name: "zcode-host",
        type: "http",
        url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/u),
      });
      expect(
        mcpServers.some((server) => server.command === "node" && server.name === "zcode-host"),
      ).toBe(false);
      const append = String(sessionNew?.systemPromptAppend ?? "");
      for (const forbiddenName of ["CreateWorkflow", "AmendWorkflow", "Workflow", "Agent"]) {
        expect(append).not.toContain(forbiddenName);
      }
    },
  );
});
