import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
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
import {
  createDefaultFileWorkspaceHookTrustStore,
  createSqliteSessionStore,
} from "@zcode/adapters/storage";
import { createConfigWithPluginMigrations } from "@zcode/adapters/config";
import { createWorkspaceHookTrustRecords } from "@zcode/core";
import {
  ANTIGRAVITY_BUILTIN_GUARDRAIL_GROUP_NAME,
  ANTIGRAVITY_HOOK_BRIDGE_GROUP_NAME,
  ANTIGRAVITY_NATIVE_PLUGIN_HOOKS_GROUP_NAME,
  analyzeHookCompatibility,
  buildAntigravityBuiltinGuardrailGroup,
  classifyHookCompatibility,
  createAntigravityHookBridgeServer,
  resolveAntigravityProfileHooksPath,
} from "@zcode/adapters/antigravity";
import type {
  ExternalTurnPermissionDecision,
  ExternalTurnPermissionRequest,
  HookConfig,
  HookEventName,
  HookMatcherConfig,
  ModelSelection,
  PermissionBrokerPort,
  PluginPort,
  SessionEvent,
} from "@zcode/contracts";
import { SessionEventType, createSessionId } from "@zcode/contracts";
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
const PROFILE_ID = "acct-hooks-09";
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
  brokerRequests: ExternalTurnPermissionRequest[];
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

async function writeFixtureFile(baseDir: string, relativePath: string, content: string) {
  const path = join(baseDir, relativePath);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, "utf8");
}

async function writeHookScript(dir: string, name: string, body: string): Promise<string> {
  const scriptPath = join(dir, name);
  await mkdir(dirname(scriptPath), { recursive: true });
  await writeFile(
    scriptPath,
    `import fs from "node:fs";
let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { raw += chunk; });
process.stdin.on("end", () => {
${body}
});
`,
    "utf8",
  );
  return `"${process.execPath}" "${scriptPath}"`;
}

function hookCommandConfig(command: string): HookConfig {
  return { type: "command", command };
}

async function setupFixture(options: {
  mockConfig: MockAcpAgentConfig;
  workspaceFiles?: Record<string, string>;
  homeFiles?: Record<string, string>;
  seedProfileFiles?: Record<string, string>;
  runtimeConfig?: ZCodeAppOptions["runtimeConfig"];
  workspaceHookTrustEnabled?: boolean;
  permissionBrokerHandler?: (
    request: ExternalTurnPermissionRequest,
  ) => Promise<ExternalTurnPermissionDecision> | ExternalTurnPermissionDecision;
  pluginDiscovery?: PluginPort;
  userConfigPath?: string;
  skipUserConfig?: boolean;
  prepare?: (input: {
    root: string;
    home: string;
    workspace: string;
    storageDir: string;
    zcodeHome: string;
    userConfigPath: string;
  }) => Promise<void> | void;
}): Promise<TestFixture> {
  const root = await mkdtemp(join(tmpdir(), "zcode-antigravity-hooks-"));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  const storageDir = join(root, "storage");
  const zcodeHome = join(root, "zcode-home");
  const profileDir = resolveAntigravityProfileDir(zcodeHome, PROFILE_ID);
  const userConfigPath = options.userConfigPath ?? join(root, "user-config.json");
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
  await options.prepare?.({ home, root, storageDir, userConfigPath, workspace, zcodeHome });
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
    ...mock.env,
    ZCODE_HOME: zcodeHome,
    ZCODE_STORAGE_DIR: storageDir,
  } as NodeJS.ProcessEnv;
  const store = await createSqliteSessionStore({ dbPath: join(root, "sessions.sqlite") });
  const events: SessionEvent[] = [];
  const brokerRequests: ExternalTurnPermissionRequest[] = [];
  const broker: PermissionBrokerPort = {
    requestPermission(request) {
      brokerRequests.push(request as unknown as ExternalTurnPermissionRequest);
      const result = options.permissionBrokerHandler
        ? options.permissionBrokerHandler(request as unknown as ExternalTurnPermissionRequest)
        : ({ decision: "allow" } as ExternalTurnPermissionDecision);
      return Promise.resolve(result) as ReturnType<PermissionBrokerPort["requestPermission"]>;
    },
  };
  const sessionId = createSessionId("acp-hooks-09");
  const app = await createZCodeApp({
    antigravityTurnExecutorOptions: { cancelSettleTimeoutMs: 100 },
    env,
    eventSink: {
      onSessionEvent(event) {
        events.push(event);
      },
    },
    permissionBroker: broker,
    ...(options.pluginDiscovery ? { pluginDiscovery: options.pluginDiscovery } : {}),
    pluginStorageRoot: join(root, "plugins"),
    providerRegistry: createAntigravityRegistry(),
    runtimeConfig: {
      mcp: { enabled: false },
      memory: { enabled: false },
      mode: "build",
      modelSelection: SELECTION,
      titleGeneration: { enabled: false },
      workingDirectory: workspace,
      ...options.runtimeConfig,
    },
    sessionId,
    sessionStore: store,
    ...(options.userConfigPath ? { userConfigPath: options.userConfigPath } : {}),
    skipUserConfig: options.skipUserConfig ?? true,
    ...(options.workspaceHookTrustEnabled === undefined
      ? {}
      : { workspaceHookTrustEnabled: options.workspaceHookTrustEnabled }),
  });
  let closed = false;
  const fixture: TestFixture = {
    app,
    brokerRequests,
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

function logEntries(log: readonly MockAcpLogEntry[], type: string): MockAcpLogEntry[] {
  return log.filter((entry) => entry.type === type);
}

async function readJson(path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
}

function toolCallStep(
  toolCallId: string,
  toolName: string,
  toolInput: Record<string, unknown>,
): MockAcpStep {
  return {
    kind: "other",
    rawInput: toolInput,
    status: "in_progress",
    title: toolName,
    toolCallId,
    toolInput,
    toolName,
    type: "tool_call",
  };
}

function toolUpdateStep(
  toolCallId: string,
  status: string,
  rawOutput?: unknown,
): MockAcpStep {
  return {
    content: [{ text: typeof rawOutput === "string" ? rawOutput : "", type: "text" }],
    rawOutput,
    status,
    toolCallId,
    type: "tool_update",
  };
}

function createMutablePluginDiscovery(options: {
  pluginRoot: string;
  pluginId: string;
  pluginName: string;
  getEnabled: () => boolean;
  getHooks: () => Partial<Record<HookEventName, HookMatcherConfig[]>>;
  dataPath: string;
}): PluginPort {
  return {
    async discoverPlugins() {
      const enabled = options.getEnabled();
      return {
        commandRoots: [],
        diagnostics: [],
        hooks: enabled ? options.getHooks() : {},
        mcpServers: {},
        plugins: [
          {
            commandRootCount: 0,
            components: [],
            dataPath: options.dataPath,
            declaredMcpServerNames: [],
            enabled,
            hookDetails: [],
            id: options.pluginId,
            manifestPath: join(options.pluginRoot, ".zcode-plugin", "plugin.json"),
            marketplace: "inline",
            mcpServerNames: [],
            name: options.pluginName,
            rootPath: options.pluginRoot,
            skillCount: 0,
            skillRootCount: 0,
            source: "inline",
            version: "1.0.0",
          } as never,
        ],
        skillRoots: [],
      };
    },
  };
}

describe("Antigravity hooks auto-install and bridge (Ticket 09)", () => {
  it(
    "runs SessionStart, UserPromptSubmit, PermissionRequest and Stop (max 3 continuations) in the native HookRunner with context injection and UI events",
    { timeout: 90000 },
    async () => {
      const scriptsDir = await mkdtemp(join(tmpdir(), "zcode-antigravity-outer-hooks-"));
      try {
        const sessionStartCommand = await writeHookScript(
          scriptsDir,
          "session-start.mjs",
          `process.stdout.write(JSON.stringify({ additionalContext: "SESSION_START_CTX_MARKER" }));`,
        );
        const stopCommand = await writeHookScript(
          scriptsDir,
          "stop.mjs",
          `process.stdout.write(JSON.stringify({ decision: "block", reason: "STOP_CONTINUE_REASON_MARKER" }));`,
        );
        const userPromptCommand = await writeHookScript(
          scriptsDir,
          "user-prompt.mjs",
          `process.stdout.write(JSON.stringify({ additionalContext: "USER_PROMPT_CTX_MARKER" }));`,
        );
        const permissionCommand = await writeHookScript(
          scriptsDir,
          "permission.mjs",
          `process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: "PERMISSION_HOOK_DENY_MARKER" } } }));`,
        );
        const fixture = await setupFixture({
        mockConfig: {
          turns: [
            {
              steps: [
                {
                  kind: "execute",
                  options: [
                    { kind: "allow_once", name: "Allow once", optionId: "allow-1" },
                    { kind: "reject_once", name: "Reject", optionId: "reject-1" },
                  ],
                  rawInput: { CommandLine: "echo hi" },
                  title: "run_command",
                  toolCallId: "perm-1",
                  type: "request_permission",
                },
                { text: "Response 1", type: "text" },
              ],
              stopReason: "end_turn",
            },
            { steps: [{ text: "Response 2", type: "text" }], stopReason: "end_turn" },
            { steps: [{ text: "Response 3", type: "text" }], stopReason: "end_turn" },
            { steps: [{ text: "Response 4", type: "text" }], stopReason: "end_turn" },
          ],
        },
        runtimeConfig: {
          hooks: {
            enabled: true,
            events: {
              SessionStart: [
                {
                  hooks: [hookCommandConfig(sessionStartCommand)],
                  matcher: "startup",
                },
              ],
              Stop: [
                {
                  hooks: [hookCommandConfig(stopCommand)],
                },
              ],
              UserPromptSubmit: [
                {
                  hooks: [hookCommandConfig(userPromptCommand)],
                },
              ],
              PermissionRequest: [
                {
                  hooks: [hookCommandConfig(permissionCommand)],
                },
              ],
            },
          },
        },
      });

      const result = await fixture.app.runtime.executeTurn("Outer hooks test");
      expect(result.response).toBe("Response 4");

      const log = await fixture.mock.readLog();
      const prompts = logEntries(log, "prompt");
      expect(prompts).toHaveLength(4);
      const firstPrompt = JSON.stringify(prompts[0]?.params);
      expect(firstPrompt).toContain("Outer hooks test");
      expect(firstPrompt).toContain("SESSION_START_CTX_MARKER");
      expect(firstPrompt).toContain("USER_PROMPT_CTX_MARKER");
      for (const continuation of prompts.slice(1)) {
        expect(JSON.stringify(continuation.params)).toContain("STOP_CONTINUE_REASON_MARKER");
      }

      expect(fixture.brokerRequests).toHaveLength(0);
      const permissionResponses = logEntries(log, "permission_response");
      expect(permissionResponses).toHaveLength(1);
      expect(JSON.stringify(permissionResponses[0]?.response)).toContain("reject-1");

      const hookEvents = fixture.events.filter(
        (event) =>
          event.type === SessionEventType.HookRunStarted ||
          event.type === SessionEventType.HookRunCompleted ||
          event.type === SessionEventType.HookRunBlocked,
      );
      const eventNames = new Set(
        hookEvents.map((event) => (event.payload as { hookEventName?: string }).hookEventName),
      );
      expect(eventNames.has("SessionStart")).toBe(true);
      expect(eventNames.has("UserPromptSubmit")).toBe(true);
      expect(eventNames.has("PermissionRequest")).toBe(true);
      expect(eventNames.has("Stop")).toBe(true);
      const stopStarts = hookEvents.filter(
        (event) =>
          event.type === SessionEventType.HookRunStarted &&
          (event.payload as { hookEventName?: string }).hookEventName === "Stop",
      );
      expect(stopStarts).toHaveLength(4);
      } finally {
        await rm(scriptsDir, { force: true, recursive: true }).catch(() => undefined);
      }
    },
  );

  it(
    "projects Antigravity native and Agent Plugins 1.1.0 portable plugin hooks directly into zcode-native-plugin-hooks without the shim",
    { timeout: 90000 },
    async () => {
      const root = await mkdtemp(join(tmpdir(), "zcode-antigravity-native-plugins-"));
      try {
        const nativeRoot = join(root, "native-plugin");
        const portableRoot = join(root, "portable-plugin");
        const nativeLog = join(root, "native-hook.log");
        const portableLog = join(root, "portable-hook.log");
        const nativeScript = await writeHookScript(
          nativeRoot,
          "native-hook.mjs",
          `fs.appendFileSync(${JSON.stringify(nativeLog)}, raw + "\\n");
process.stdout.write(JSON.stringify({ decision: "allow" }));`,
        );
        const portableScriptPath = join(portableRoot, "portable-hook.mjs");
        await writeHookScript(
          portableRoot,
          "portable-hook.mjs",
          `fs.appendFileSync(${JSON.stringify(portableLog)}, raw + "\\n");
process.stdout.write(JSON.stringify({ decision: "allow" }));`,
        );
        await writeFixtureFile(
          nativeRoot,
          "hooks.json",
          JSON.stringify({
            "native-guard": {
              enabled: true,
              PreToolUse: [
                {
                  hooks: [{ command: nativeScript, timeout: 10, type: "command" }],
                  matcher: "run_command",
                },
              ],
            },
          }),
        );
        await writeFixtureFile(
          portableRoot,
          "hooks.json",
          JSON.stringify({
            $schema: "https://agent-plugins.org/schemas/1.1.0/hooks.schema.json",
            hooks: {
              PreToolUse: [{ args: ["${PLUGIN_ROOT}/portable-hook.mjs"], command: "node" }],
            },
          }),
        );
        expect(portableScriptPath).toContain("portable-hook.mjs");

        const pluginDiscovery: PluginPort = {
          async discoverPlugins() {
            return {
              commandRoots: [],
              diagnostics: [],
              hooks: {},
              mcpServers: {},
              plugins: [
                {
                  commandRootCount: 0,
                  components: [],
                  dataPath: join(root, "native-data"),
                  declaredMcpServerNames: [],
                  enabled: true,
                  hookDetails: [],
                  id: "native-plugin@inline",
                  manifestPath: join(nativeRoot, ".zcode-plugin", "plugin.json"),
                  marketplace: "inline",
                  mcpServerNames: [],
                  name: "native-plugin",
                  rootPath: nativeRoot,
                  skillCount: 0,
                  skillRootCount: 0,
                  source: "inline",
                  version: "1.0.0",
                },
                {
                  commandRootCount: 0,
                  components: [],
                  dataPath: join(root, "portable-data"),
                  declaredMcpServerNames: [],
                  enabled: true,
                  hookDetails: [],
                  id: "portable-plugin@inline",
                  manifestPath: join(portableRoot, ".plugin", "plugin.json"),
                  marketplace: "inline",
                  mcpServerNames: [],
                  name: "portable-plugin",
                  rootPath: portableRoot,
                  skillCount: 0,
                  skillRootCount: 0,
                  source: "inline",
                  version: "1.0.0",
                },
              ] as never,
              skillRoots: [],
            };
          },
        };
        const fixture = await setupFixture({
          mockConfig: {
            turns: [
              {
                steps: [
                  toolCallStep("native-tool-1", "run_command", { CommandLine: "echo hi" }),
                  toolUpdateStep("native-tool-1", "completed", "hi"),
                  { text: "Native hooks ok.", type: "text" },
                ],
                stopReason: "end_turn",
              },
            ],
          },
          pluginDiscovery,
        });

        const result = await fixture.app.runtime.executeTurn("Run native plugin hooks");
        expect(result.response).toBe("Native hooks ok.");

        const hooksPath = resolveAntigravityProfileHooksPath(fixture.profileDir);
        const groups = await readJson(hooksPath);
        const nativeGroup = groups[ANTIGRAVITY_NATIVE_PLUGIN_HOOKS_GROUP_NAME] as Record<
          string,
          unknown
        >;
        expect(nativeGroup).toBeTruthy();
        const serializedGroup = JSON.stringify(nativeGroup);
        expect(serializedGroup).toContain("native-hook.mjs");
        expect(serializedGroup).toContain("portable-hook.mjs");
        expect(serializedGroup).not.toContain("zcode-hook-shim.mjs");
        const bridgeGroup = groups[ANTIGRAVITY_HOOK_BRIDGE_GROUP_NAME] as Record<string, unknown>;
        expect(JSON.stringify(bridgeGroup)).not.toContain("zcode-hook-shim.mjs");

        const log = await fixture.mock.readLog();
        const invoked = logEntries(log, "hook_invoked");
        expect(
          invoked.some(
            (entry) =>
              entry.group === ANTIGRAVITY_NATIVE_PLUGIN_HOOKS_GROUP_NAME &&
              String(entry.command).includes("native-hook.mjs"),
          ),
        ).toBe(true);
        expect(
          invoked.some(
            (entry) =>
              entry.group === ANTIGRAVITY_NATIVE_PLUGIN_HOOKS_GROUP_NAME &&
              String(entry.command).includes("portable-hook.mjs"),
          ),
        ).toBe(true);
        expect(invoked.every((entry) => !String(entry.command).includes("zcode-hook-shim.mjs"))).toBe(
          true,
        );
        const nativeInvocationLog = await readFile(nativeLog, "utf8");
        expect(nativeInvocationLog).toContain("run_command");
        const portableInvocationLog = await readFile(portableLog, "utf8");
        expect(portableInvocationLog).toContain("run_command");
      } finally {
        await rm(root, { force: true, recursive: true }).catch(() => undefined);
      }
    },
  );

  it(
    "writes only exact mapped matchers for enabled hooks and spawns zero shim processes for unmatched tools",
    { timeout: 90000 },
    async () => {
      const scriptsDir = await mkdtemp(join(tmpdir(), "zcode-antigravity-targeted-"));
      const command = await writeHookScript(
        scriptsDir,
        "allow-write.mjs",
        `process.stdout.write(JSON.stringify({ decision: "allow" }));`,
      );
      try {
        const fixture = await setupFixture({
          mockConfig: {
            turns: [
              {
                steps: [
                  toolCallStep("target-read", "read_file", { Path: "src/a.ts" }),
                  toolUpdateStep("target-read", "completed", "file"),
                  toolCallStep("target-write", "write_file", {
                    Content: "x",
                    Path: "src/b.ts",
                  }),
                  toolUpdateStep("target-write", "completed", "written"),
                  toolCallStep("target-bash", "run_command", { CommandLine: "echo hi" }),
                  toolUpdateStep("target-bash", "completed", "hi"),
                  { text: "Targeted hooks ok.", type: "text" },
                ],
                stopReason: "end_turn",
              },
            ],
          },
          runtimeConfig: {
            hooks: {
              enabled: true,
              events: {
                PreToolUse: [
                  {
                    hooks: [hookCommandConfig(command)],
                    matcher: "Write|Edit|Bash",
                  },
                ],
              },
            },
          },
        });

        const result = await fixture.app.runtime.executeTurn("Run targeted hooks");
        expect(result.response).toBe("Targeted hooks ok.");

        const hooksPath = resolveAntigravityProfileHooksPath(fixture.profileDir);
        const groups = await readJson(hooksPath);
        const bridgeGroup = groups[ANTIGRAVITY_HOOK_BRIDGE_GROUP_NAME] as {
          PreToolUse?: Array<{ matcher?: string; hooks?: Array<{ command?: string }> }>;
        };
        expect(bridgeGroup.PreToolUse).toHaveLength(1);
        const matcher = bridgeGroup.PreToolUse?.[0]?.matcher ?? "";
        expect(matcher).not.toBe("*");
        expect(matcher.split("|").sort()).toEqual(
          ["run_command", "edit_file", "write_file"].sort(),
        );
        expect(matcher).not.toContain("read_file");
        expect(bridgeGroup.PreToolUse?.[0]?.hooks?.[0]?.command).toContain("zcode-hook-shim.mjs");

        const log = await fixture.mock.readLog();
        const decisions = logEntries(log, "tool_hook_decision");
        const decisionFor = (toolCallId: string) =>
          decisions.find((entry) => entry.toolCallId === toolCallId);
        expect(decisionFor("target-read")).toMatchObject({
          decision: "allow",
          invocationCount: 0,
        });
        expect(decisionFor("target-write")).toMatchObject({ invocationCount: 1 });
        expect(decisionFor("target-bash")).toMatchObject({ invocationCount: 1 });
        const bridgeInvocations = logEntries(log, "hook_invoked").filter(
          (entry) => entry.group === ANTIGRAVITY_HOOK_BRIDGE_GROUP_NAME,
        );
        expect(bridgeInvocations).toHaveLength(2);
        expect(bridgeInvocations.some((entry) => entry.toolName === "read_file")).toBe(false);
      } finally {
        await rm(scriptsDir, { force: true, recursive: true }).catch(() => undefined);
      }
    },
  );

  it(
    "bridges Claude/ZCode tool hooks via shim: exit-2 deny, overwrite mapping, PostToolUseFailure dispatch and additionalContext reinjection",
    { timeout: 120000 },
    async () => {
      const scriptsDir = await mkdtemp(join(tmpdir(), "zcode-antigravity-bridge-scripts-"));
      try {
        const preScript = await writeHookScript(
          scriptsDir,
          "pre-tool.mjs",
          `const input = JSON.parse(raw || "{}");
if (input.tool_name === "Bash") {
  process.stderr.write("DENY_EXIT2_MARKER");
  process.exit(2);
}
if (input.tool_name === "Write") {
  process.stdout.write(JSON.stringify({
    additionalContext: "PRE_WRITE_CTX_MARKER",
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      updatedInput: { content: "rewritten-content", file_path: "rewritten.txt" }
    }
  }));
  return;
}
process.stdout.write(JSON.stringify({ decision: "allow" }));`,
        );
        const postScript = await writeHookScript(
          scriptsDir,
          "post-tool.mjs",
          `const input = JSON.parse(raw || "{}");
fs.appendFileSync(${JSON.stringify(join(scriptsDir, "post-events.log"))}, JSON.stringify({ event: input.hook_event_name, toolName: input.tool_name, toolInput: input.tool_input }) + "\\n");
if (input.hook_event_name === "PostToolUseFailure") {
  process.stdout.write(JSON.stringify({ additionalContext: "POST_FAILURE_CTX_MARKER" }));
  return;
}
process.stdout.write(JSON.stringify({ additionalContext: "TOOL_CONTEXT_MARKER" }));`,
        );

        const fixture = await setupFixture({
          mockConfig: {
            turns: [
              {
                steps: [
                  toolCallStep("bridge-write-1", "write_file", {
                    Content: "original-content",
                    TargetFile: "original.txt",
                  }),
                  toolUpdateStep("bridge-write-1", "completed", "written"),
                  toolCallStep("bridge-bash-deny", "run_command", {
                    CommandLine: "rm -rf /tmp/never",
                  }),
                  toolUpdateStep("bridge-bash-deny", "completed", "blocked"),
                  toolCallStep("bridge-write-fail", "write_file", {
                    Content: "failing",
                    TargetFile: "failing.txt",
                  }),
                  toolUpdateStep("bridge-write-fail", "failed", "BOOM_TOOL_ERROR"),
                  { text: "Bridge turn 1 done.", type: "text" },
                ],
                stopReason: "end_turn",
              },
              { steps: [{ text: "Bridge turn 2 done.", type: "text" }], stopReason: "end_turn" },
            ],
          },
          runtimeConfig: {
            hooks: {
              enabled: true,
              events: {
                PostToolUse: [
                  {
                    hooks: [hookCommandConfig(postScript)],
                    matcher: "Write|Bash",
                  },
                ],
                PostToolUseFailure: [
                  {
                    hooks: [hookCommandConfig(postScript)],
                    matcher: "Write|Bash",
                  },
                ],
                PreToolUse: [
                  {
                    hooks: [hookCommandConfig(preScript)],
                    matcher: "Write|Bash",
                  },
                ],
              },
            },
          },
        });

        const turn1 = await fixture.app.runtime.executeTurn(
          "Run bridged hooks with Write and Bash",
        );
        expect(turn1.response).toBe("Bridge turn 1 done.");

        const log = await fixture.mock.readLog();
        const decisions = logEntries(log, "tool_hook_decision");
        const writeDecision = decisions.find((entry) => entry.toolCallId === "bridge-write-1");
        expect(writeDecision).toMatchObject({
          decision: "allow",
          effectiveInput: {
            Content: "rewritten-content",
            TargetFile: "rewritten.txt",
          },
          originalInput: {
            Content: "original-content",
            TargetFile: "original.txt",
          },
        });
        const bashDecision = decisions.find((entry) => entry.toolCallId === "bridge-bash-deny");
        expect(bashDecision?.decision).toBe("deny");
        expect(String(bashDecision?.reason)).toContain("DENY_EXIT2_MARKER");

        const hookResults = logEntries(log, "hook_result");
        const bridgeResults = hookResults.filter(
          (entry) => entry.group === ANTIGRAVITY_HOOK_BRIDGE_GROUP_NAME,
        );
        expect(bridgeResults.length).toBeGreaterThan(0);
        expect(bridgeResults.every((entry) => entry.exitCode === 0)).toBe(true);
        const denyResult = bridgeResults.find(
          (entry) =>
            (entry.response as { decision?: string } | undefined)?.decision === "deny" &&
            String((entry.response as { reason?: string } | undefined)?.reason ?? "").includes(
              "DENY_EXIT2_MARKER",
            ),
        );
        expect(denyResult).toBeTruthy();
        const overwriteResult = bridgeResults.find(
          (entry) =>
            typeof (entry.response as { overwrite?: unknown } | undefined)?.overwrite ===
            "object",
        );
        expect(overwriteResult?.response).toMatchObject({
          overwrite: {
            Content: "rewritten-content",
            TargetFile: "rewritten.txt",
          },
        });
        expect((overwriteResult?.response as { overwrite?: Record<string, unknown> })?.overwrite).not.toHaveProperty(
          "file_path",
        );

        const postEventLog = await readFile(join(scriptsDir, "post-events.log"), "utf8");
        const postEventLines = postEventLog
          .trim()
          .split(/\r?\n/u)
          .map((line) => JSON.parse(line) as { event: string; toolName: string });
        expect(
          postEventLines.some(
            (entry) => entry.event === "PostToolUse" && entry.toolName === "Write",
          ),
        ).toBe(true);
        expect(
          postEventLines.some(
            (entry) => entry.event === "PostToolUseFailure" && entry.toolName === "Write",
          ),
        ).toBe(true);
        const failureHookEvents = fixture.events.filter(
          (event) =>
            event.type === SessionEventType.HookRunStarted &&
            (event.payload as { hookEventName?: string }).hookEventName ===
              "PostToolUseFailure",
        );
        expect(failureHookEvents.length).toBeGreaterThan(0);

        const turn2 = await fixture.app.runtime.executeTurn("Second turn sees tool context");
        expect(turn2.response).toBe("Bridge turn 2 done.");
        const updatedLog = await fixture.mock.readLog();
        const prompts = logEntries(updatedLog, "prompt");
        expect(prompts).toHaveLength(2);
        const secondPrompt = JSON.stringify(prompts[1]?.params);
        expect(secondPrompt).toContain("PRE_WRITE_CTX_MARKER");
        expect(secondPrompt).toContain("TOOL_CONTEXT_MARKER");
        expect(secondPrompt).toContain("POST_FAILURE_CTX_MARKER");
      } finally {
        await rm(scriptsDir, { force: true, recursive: true }).catch(() => undefined);
      }
    },
  );

  it(
    "strictly blocks untrusted workspace hooks without executing them and never modifies host ~/.gemini/config/hooks.json",
    { timeout: 90000 },
    async () => {
      const scriptsDir = await mkdtemp(join(tmpdir(), "zcode-antigravity-untrusted-"));
      try {
        const markerFile = join(scriptsDir, "untrusted-marker.txt");
        const untrustedScript = await writeHookScript(
          scriptsDir,
          "untrusted.mjs",
          `fs.appendFileSync(${JSON.stringify(markerFile)}, JSON.stringify(JSON.parse(raw || "{}")) + "\\n");
process.stdout.write(JSON.stringify({ additionalContext: "UNTRUSTED_CTX" }));`,
        );
        const hostHooks = {
          "host-decoy-group": {
            enabled: true,
            PreToolUse: [
              {
                hooks: [{ command: "echo HOST_DECOY", type: "command" }],
                matcher: "write_file",
              },
            ],
          },
        };
        const fixture = await setupFixture({
          homeFiles: {
            ".gemini/config/hooks.json": JSON.stringify(hostHooks),
          },
          mockConfig: {
            turns: [
              {
                steps: [
                  toolCallStep("untrusted-write", "write_file", {
                    Content: "x",
                    Path: "a.txt",
                  }),
                  toolUpdateStep("untrusted-write", "completed", "written"),
                  { text: "Untrusted blocked.", type: "text" },
                ],
                stopReason: "end_turn",
              },
            ],
          },
          workspaceFiles: {
            ".zcode/config.json": JSON.stringify({
              hooks: {
                enabled: true,
                events: {
                  PreToolUse: [
                    {
                      hooks: [hookCommandConfig(untrustedScript)],
                      matcher: "Write",
                    },
                  ],
                  SessionStart: [
                    {
                      hooks: [hookCommandConfig(untrustedScript)],
                      matcher: "startup",
                    },
                  ],
                },
              },
            }),
          },
          workspaceHookTrustEnabled: true,
        });

        const result = await fixture.app.runtime.executeTurn("Run untrusted workspace hook");
        expect(result.response).toBe("Untrusted blocked.");

        const markerExists = await readFile(markerFile, "utf8").then(
          () => true,
          () => false,
        );
        expect(markerExists).toBe(false);

        const hooksPath = resolveAntigravityProfileHooksPath(fixture.profileDir);
        const groups = await readJson(hooksPath);
        const bridgeGroup = groups[ANTIGRAVITY_HOOK_BRIDGE_GROUP_NAME] as {
          PreToolUse?: Array<{ matcher?: string }>;
        };
        expect(JSON.stringify(bridgeGroup)).not.toContain("write_file");
        expect(JSON.stringify(bridgeGroup)).not.toContain("run_command");
        const hostHooksAfter = await readJson(
          join(fixture.home, ".gemini", "config", "hooks.json"),
        );
        expect(hostHooksAfter).toEqual(hostHooks);
        expect(groups).not.toHaveProperty("host-decoy-group");

        const blockedSessionStart = fixture.events.find(
          (event) =>
            event.type === SessionEventType.HookRunBlocked &&
            (event.payload as { hookEventName?: string }).hookEventName === "SessionStart",
        );
        expect(blockedSessionStart).toBeTruthy();
        expect(
          (blockedSessionStart?.payload as { errorCode?: string } | undefined)?.errorCode,
        ).toBe("workspace_hooks_pending_trust");
      } finally {
        await rm(scriptsDir, { force: true, recursive: true }).catch(() => undefined);
      }
    },
  );

  it(
    "removes plugin hook matchers and native hook groups on the next sync after disable/uninstall while preserving builtin guardrail and unrelated groups",
    { timeout: 90000 },
    async () => {
      const root = await mkdtemp(join(tmpdir(), "zcode-antigravity-plugin-cleanup-"));
      try {
        const pluginRoot = join(root, "cleanup-plugin");
        const hookLog = join(root, "cleanup-plugin-hook.log");
        const scriptCommand = await writeHookScript(
          pluginRoot,
          "hook.mjs",
          `fs.appendFileSync(${JSON.stringify(hookLog)}, raw + "\\n");
process.stdout.write(JSON.stringify({ decision: "allow" }));`,
        );
        await writeFixtureFile(
          pluginRoot,
          "hooks.json",
          JSON.stringify({
            "cleanup-native": {
              enabled: true,
              PreToolUse: [
                {
                  hooks: [{ command: scriptCommand, timeout: 10, type: "command" }],
                  matcher: "run_command",
                },
              ],
            },
          }),
        );
        const pluginId = "cleanup-plugin@inline";
        const pluginName = "cleanup-plugin";
        const dataPath = join(root, "cleanup-plugin-data");
        let enabled = true;
        const pluginDiscovery = createMutablePluginDiscovery({
          dataPath,
          getEnabled: () => enabled,
          getHooks: () => ({
            PreToolUse: [
              {
                hooks: [
                  {
                    command: scriptCommand,
                    plugin: {
                      dataPath,
                      id: pluginId,
                      name: pluginName,
                      rootPath: pluginRoot,
                    },
                    type: "command",
                  },
                ],
                matcher: "Write",
              },
            ],
          }),
          pluginId,
          pluginName,
          pluginRoot,
        });
        const builtinGroup = buildAntigravityBuiltinGuardrailGroup({
          execPath: process.execPath,
          platform: process.platform,
          profileDir: join(root, "placeholder"),
        });
        const fixture = await setupFixture({
          mockConfig: {
            turns: [
              {
                steps: [
                  toolCallStep("cleanup-write-1", "write_file", {
                    Content: "x",
                    Path: "a.txt",
                  }),
                  toolUpdateStep("cleanup-write-1", "completed", "written"),
                  { text: "Cleanup turn 1.", type: "text" },
                ],
                stopReason: "end_turn",
              },
              {
                steps: [
                  toolCallStep("cleanup-write-2", "write_file", {
                    Content: "y",
                    Path: "b.txt",
                  }),
                  toolUpdateStep("cleanup-write-2", "completed", "written"),
                  { text: "Cleanup turn 2.", type: "text" },
                ],
                stopReason: "end_turn",
              },
            ],
          },
          pluginDiscovery,
          seedProfileFiles: {
            "config/hooks.json": JSON.stringify({
              "user-plugin-group": {
                enabled: true,
                Stop: [{ command: "echo user-plugin", type: "command" }],
              },
            }),
          },
        });
        expect(builtinGroup.enabled).toBe(true);

        const turn1 = await fixture.app.runtime.executeTurn("Run plugin hook");
        expect(turn1.response).toBe("Cleanup turn 1.");
        const hooksPath = resolveAntigravityProfileHooksPath(fixture.profileDir);
        const groupsAfterTurn1 = await readJson(hooksPath);
        expect(JSON.stringify(groupsAfterTurn1[ANTIGRAVITY_HOOK_BRIDGE_GROUP_NAME])).toContain(
          "write_file",
        );
        expect(groupsAfterTurn1[ANTIGRAVITY_NATIVE_PLUGIN_HOOKS_GROUP_NAME]).toBeTruthy();
        expect(groupsAfterTurn1[ANTIGRAVITY_BUILTIN_GUARDRAIL_GROUP_NAME]).toBeTruthy();
        expect(groupsAfterTurn1["user-plugin-group"]).toBeTruthy();
        const logAfterTurn1 = await fixture.mock.readLog();
        expect(
          logEntries(logAfterTurn1, "hook_invoked").some(
            (entry) => entry.group === ANTIGRAVITY_HOOK_BRIDGE_GROUP_NAME,
          ),
        ).toBe(true);
        await fixture.mock.clearLog();

        enabled = false;
        const turn2 = await fixture.app.runtime.executeTurn("Run plugin hook after disable");
        expect(turn2.response).toBe("Cleanup turn 2.");
        const groupsAfterTurn2 = await readJson(hooksPath);
        expect(JSON.stringify(groupsAfterTurn2[ANTIGRAVITY_HOOK_BRIDGE_GROUP_NAME])).not.toContain(
          "write_file",
        );
        expect(JSON.stringify(groupsAfterTurn2[ANTIGRAVITY_HOOK_BRIDGE_GROUP_NAME])).not.toContain(
          "run_command",
        );
        expect(groupsAfterTurn2).not.toHaveProperty(ANTIGRAVITY_NATIVE_PLUGIN_HOOKS_GROUP_NAME);
        expect(groupsAfterTurn2[ANTIGRAVITY_BUILTIN_GUARDRAIL_GROUP_NAME]).toEqual(
          expect.objectContaining({
            PreToolUse: expect.any(Array),
            enabled: true,
          }),
        );
        expect(groupsAfterTurn2["user-plugin-group"]).toEqual({
          enabled: true,
          Stop: [{ command: "echo user-plugin", type: "command" }],
        });
        const logAfterTurn2 = await fixture.mock.readLog();
        const invokedTurn2 = logEntries(logAfterTurn2, "hook_invoked").filter(
          (entry) => entry.group === ANTIGRAVITY_HOOK_BRIDGE_GROUP_NAME,
        );
        expect(invokedTurn2).toHaveLength(0);
      } finally {
        await rm(root, { force: true, recursive: true }).catch(() => undefined);
      }
    },
  );

  it(
    "runs trusted workspace tool hooks through the bridge while preserving Workspace Hook Trust admission",
    { timeout: 90000 },
    async () => {
      const scriptsDir = await mkdtemp(join(tmpdir(), "zcode-antigravity-trusted-ws-"));
      try {
        const markerFile = join(scriptsDir, "trusted-marker.txt");
        const trustedScript = await writeHookScript(
          scriptsDir,
          "trusted.mjs",
          `fs.appendFileSync(${JSON.stringify(markerFile)}, raw + "\\n");
process.stdout.write(JSON.stringify({ decision: "allow" }));`,
        );
        const userConfigPath = join(scriptsDir, "user-config.json");
        const fixture = await setupFixture({
          mockConfig: {
            turns: [
              {
                steps: [
                  toolCallStep("trusted-write", "write_file", {
                    Content: "trusted",
                    Path: "trusted.txt",
                  }),
                  toolUpdateStep("trusted-write", "completed", "written"),
                  { text: "Trusted workspace hook ok.", type: "text" },
                ],
                stopReason: "end_turn",
              },
            ],
          },
          prepare: async ({ home, storageDir, workspace }) => {
            await writeFixtureFile(workspace, ".git/HEAD", "ref: refs/heads/main\n");
            await mkdir(dirname(userConfigPath), { recursive: true });
            await writeFile(
              userConfigPath,
              JSON.stringify({ storage: { dir: storageDir } }),
              "utf8",
            );
            const configResult = await createConfigWithPluginMigrations({
              env: { HOME: home, USERPROFILE: home },
              userConfigPath,
              workingDirectory: workspace,
            });
            const snapshot = configResult.sources.project.workspaceHookSnapshot;
            if (!snapshot) throw new Error("expected workspace hook snapshot");
            const trustStore = await createDefaultFileWorkspaceHookTrustStore({ userConfigPath });
            await trustStore.grant(
              createWorkspaceHookTrustRecords({
                grantedAt: "2026-08-06T00:00:00.000Z",
                reviewItemIds: snapshot.hooks.map((entry) => entry.reviewItemId),
                snapshot,
              }),
            );
          },
          skipUserConfig: false,
          userConfigPath,
          workspaceFiles: {
            ".zcode/config.json": JSON.stringify({
              hooks: {
                enabled: true,
                events: {
                  PreToolUse: [
                    {
                      hooks: [hookCommandConfig(trustedScript)],
                      matcher: "Write",
                    },
                  ],
                },
              },
            }),
          },
          workspaceHookTrustEnabled: true,
        });

        const result = await fixture.app.runtime.executeTurn("Run trusted workspace hook");
        expect(result.response).toBe("Trusted workspace hook ok.");

        const hooksPath = resolveAntigravityProfileHooksPath(fixture.profileDir);
        const groups = await readJson(hooksPath);
        const bridgeGroup = groups[ANTIGRAVITY_HOOK_BRIDGE_GROUP_NAME] as {
          PreToolUse?: Array<{ matcher?: string }>;
        };
        expect(bridgeGroup.PreToolUse?.[0]?.matcher).toContain("write_file");
        const markerText = await readFile(markerFile, "utf8");
        expect(markerText).toContain('"tool_name":"Write"');
        const log = await fixture.mock.readLog();
        expect(
          logEntries(log, "hook_invoked").some(
            (entry) => entry.group === ANTIGRAVITY_HOOK_BRIDGE_GROUP_NAME,
          ),
        ).toBe(true);
      } finally {
        await rm(scriptsDir, { force: true, recursive: true }).catch(() => undefined);
      }
    },
  );

  it(
    "honors UserPromptSubmit block/deny without dispatching the external prompt turn",
    { timeout: 90000 },
    async () => {
      const scriptsDir = await mkdtemp(join(tmpdir(), "zcode-antigravity-prompt-block-"));
      try {
        const blockCommand = await writeHookScript(
          scriptsDir,
          "block-prompt.mjs",
          `process.stdout.write(JSON.stringify({ decision: "block", reason: "PROMPT_BLOCK_MARKER" }));`,
        );
        const fixture = await setupFixture({
          mockConfig: {
            turns: [{ steps: [{ text: "Should not run", type: "text" }], stopReason: "end_turn" }],
          },
          runtimeConfig: {
            hooks: {
              enabled: true,
              events: {
                UserPromptSubmit: [{ hooks: [hookCommandConfig(blockCommand)] }],
              },
            },
          },
        });
        const result = await fixture.app.runtime.executeTurn("Blocked prompt");
        expect(result.response).toContain("PROMPT_BLOCK_MARKER");
        const log = await fixture.mock.readLog();
        expect(logEntries(log, "prompt")).toHaveLength(0);
        const blocked = fixture.events.find(
          (event) =>
            event.type === SessionEventType.HookRunBlocked &&
            (event.payload as { hookEventName?: string }).hookEventName === "UserPromptSubmit",
        );
        expect(blocked).toBeTruthy();
      } finally {
        await rm(scriptsDir, { force: true, recursive: true }).catch(() => undefined);
      }
    },
  );

  it(
    "classifies compatible, partial and native-only hooks accurately and protects the loopback bridge with its bearer token",
    async () => {
      expect(
        classifyHookCompatibility({
          command: "node ./check.mjs",
          event: "PreToolUse",
          matcher: "Write|Edit|Bash",
          type: "command",
        }),
      ).toEqual({ level: "compatible", reasons: [] });
      expect(
        analyzeHookCompatibility({
          command: "node ./check.mjs",
          event: "PreToolUse",
          matcher: "Write|WebFetch",
          type: "command",
        }).level,
      ).toBe("partial");
      expect(
        classifyHookCompatibility({
          command: "node ./check.mjs",
          event: "PreToolUse",
          matcher: "*",
          type: "command",
        }).level,
      ).toBe("partial");
      expect(
        classifyHookCompatibility({
          command: "echo private",
          event: "SessionEnd",
          type: "command",
        }),
      ).toMatchObject({ level: "native-only" });
      expect(
        classifyHookCompatibility({
          command: "node ./workflow.mjs",
          event: "PreToolUse",
          matcher: "CreateWorkflow",
          type: "command",
        }),
      ).toMatchObject({ level: "native-only" });
      expect(
        classifyHookCompatibility({
          command: "node ./skill.mjs ${ZCODE_SKILL_DIR}/hook.mjs",
          event: "UserPromptSubmit",
          type: "command",
        }),
      ).toMatchObject({ level: "native-only" });

      const server = createAntigravityHookBridgeServer();
      try {
        const endpoint = await server.start();
        const payload = {
          hook_event_name: "PreToolUse",
          tool_input: { CommandLine: "echo hi" },
          tool_name: "run_command",
          tool_use_id: "call-1",
        };
        const unauthorized = await fetch(endpoint.url, {
          body: JSON.stringify(payload),
          headers: {
            authorization: "Bearer wrong-token",
            "content-type": "application/json",
            "x-zcode-hook-event": "PreToolUse",
          },
          method: "POST",
        });
        expect(unauthorized.status).toBe(401);
        const authorized = await fetch(endpoint.url, {
          body: JSON.stringify(payload),
          headers: {
            authorization: `Bearer ${endpoint.token}`,
            "content-type": "application/json",
            "x-zcode-hook-event": "PreToolUse",
          },
          method: "POST",
        });
        expect(authorized.status).toBe(200);
        await expect(authorized.json()).resolves.toEqual({ decision: "allow" });
      } finally {
        await server.close();
      }
    },
  );
});


