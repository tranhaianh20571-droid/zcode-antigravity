import { mkdir, readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  CLAUDE_MEM_HOOK_GROUP_NAME,
  CLAUDE_MEM_MCP_SERVER_NAME,
  CLAUDE_MEM_SETTINGS_DIRNAME,
  CLAUDE_MEM_SETTINGS_FILENAME,
} from "@zcode/shared";
import { atomicWritePrivateTextFile } from "@zcode/shared/node";
import { AntigravityProfileHooksComposer, type AntigravityHookGroup } from "./profile-hooks-composer.js";
import { resolveAntigravityProfileConfigDir } from "./profile-isolation.js";

export {
  CLAUDE_MEM_HOOK_GROUP_NAME,
  CLAUDE_MEM_MCP_SERVER_NAME,
} from "@zcode/shared";

const CLAUDE_MEM_NATIVE_HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "Stop",
] as const;

type ClaudeMemHookEventName = (typeof CLAUDE_MEM_NATIVE_HOOK_EVENTS)[number];

const TOOL_HOOK_EVENTS = new Set<string>([
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
]);

export interface ClaudeMemSyncOptions {
  readonly homeDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly zcodeHome?: string;
  /** Explicit profile directories; omit to scan zcodeHome/v2/antigravity/profiles. */
  readonly antigravityProfileDirs?: readonly string[];
  readonly nativeConfigPath?: string;
  readonly nativeSettingsPath?: string;
  readonly bunPath?: string;
  readonly pluginRoot?: string;
  readonly enabled?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly writeNative?: boolean;
  readonly writeProfiles?: boolean;
}

export interface ClaudeMemProfileSyncResult {
  readonly profileDir: string;
  readonly hooksPath: string;
  readonly mcpConfigPath: string;
  readonly hooksChanged: boolean;
  readonly mcpChanged: boolean;
}

export interface ClaudeMemSyncResult {
  readonly enabled: boolean;
  readonly nativeConfigPath: string;
  readonly nativeHooksChanged: boolean;
  readonly nativeMcpChanged: boolean;
  readonly profiles: readonly ClaudeMemProfileSyncResult[];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function resolveHomeDir(env: Readonly<Record<string, string | undefined>>, explicit?: string): string {
  const candidate = explicit?.trim() || env.HOME?.trim() || env.USERPROFILE?.trim();
  return candidate && candidate.length > 0 ? resolve(candidate) : homedir();
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await readFile(path, "utf8");
    return true;
  } catch {
    try {
      const entries = await readdir(path);
      return entries.length >= 0;
    } catch {
      return false;
    }
  }
}

async function directoryExists(path: string): Promise<boolean> {
  try {
    await readdir(path);
    return true;
  } catch {
    return false;
  }
}

async function readJsonObject(path: string): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    return asRecord(parsed) ?? {};
  } catch {
    return {};
  }
}

async function writeJsonObject(path: string, value: Record<string, unknown>): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await atomicWritePrivateTextFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

function quoteShellArgument(value: string, platform: NodeJS.Platform): string {
  if (platform === "win32") return `"${value.replaceAll('"', '""')}"`;
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function buildCommandString(
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform,
): string {
  return [command, ...args].map((part) => quoteShellArgument(part, platform)).join(" ");
}

export function resolveClaudeMemSettingsPath(
  options: Pick<ClaudeMemSyncOptions, "homeDir" | "env"> = {},
): string {
  const home = resolveHomeDir(options.env ?? process.env, options.homeDir);
  return join(home, CLAUDE_MEM_SETTINGS_DIRNAME, CLAUDE_MEM_SETTINGS_FILENAME);
}

export async function isClaudeMemUnifiedMemoryEnabled(
  options: Pick<ClaudeMemSyncOptions, "homeDir" | "env"> = {},
): Promise<boolean> {
  const settingsPath = resolveClaudeMemSettingsPath(options);
  if (!(await pathExists(settingsPath))) return false;
  const settings = await readJsonObject(settingsPath);
  return settings.enabled !== false;
}

async function resolveSyncEnabled(options: ClaudeMemSyncOptions): Promise<boolean> {
  if (typeof options.enabled === "boolean") return options.enabled;
  const settings = await readJsonObject(resolveClaudeMemSettingsPath(options));
  return settings.enabled !== false;
}

async function resolvePluginRoot(
  home: string,
  options: ClaudeMemSyncOptions,
): Promise<string> {
  if (options.pluginRoot?.trim()) return resolve(options.pluginRoot.trim());
  const managed = join(home, ".zcode", "v2", "claude-mem");
  if (await directoryExists(managed)) return managed;
  const claudeMem = join(home, ".claude", "plugins", "claude-mem");
  if (await directoryExists(claudeMem)) return claudeMem;
  return managed;
}

async function resolveBunPath(home: string, options: ClaudeMemSyncOptions): Promise<string> {
  if (options.bunPath?.trim()) return options.bunPath.trim();
  const candidates =
    (options.platform ?? process.platform) === "win32"
      ? [join(home, ".bun", "bin", "bun.exe"), join(home, ".bun", "bin", "bun.cmd")]
      : [join(home, ".bun", "bin", "bun")];
  for (const candidate of candidates) {
    if (await pathExists(candidate)) return candidate;
  }
  return "bun";
}

function buildClaudeMemEnv(): Record<string, string> {
  return {
    CLAUDE_MEM_DISABLE_TODO_HIJACK: "true",
    CLAUDE_MEM_DISABLE_TODO_TOOLS: "true",
    CLAUDE_MEM_SKIP_READ_ONLY_TOOLS: "true",
    CLAUDE_MEM_MEMORY_ONLY: "true",
  };
}

function buildHookCommand(input: {
  readonly bunPath: string;
  readonly pluginRoot: string;
  readonly event: ClaudeMemHookEventName;
  readonly mode: "zcode-native" | "antigravity-cli";
  readonly platform: NodeJS.Platform;
}): string {
  const script = join(input.pluginRoot, "scripts", "hook-runner.js");
  return buildCommandString(
    input.bunPath,
    [script, "--mode", input.mode, "--event", input.event],
    input.platform,
  );
}

function buildAntigravityHookGroup(input: {
  readonly bunPath: string;
  readonly pluginRoot: string;
  readonly platform: NodeJS.Platform;
}): AntigravityHookGroup {
  const group: Record<string, unknown> = {
    enabled: true,
    mode: "antigravity-cli",
  };
  for (const event of CLAUDE_MEM_NATIVE_HOOK_EVENTS) {
    const hook = {
      type: "command",
      command: buildHookCommand({
        ...input,
        event,
        mode: "antigravity-cli",
      }),
      timeout: 15,
      statusMessage: "claude-mem",
    };
    group[event] = [
      {
        ...(TOOL_HOOK_EVENTS.has(event) ? { matcher: "*" } : {}),
        hooks: [hook],
      },
    ];
  }
  return group;
}

function buildAntigravityMcpServer(input: {
  readonly bunPath: string;
  readonly pluginRoot: string;
}): Record<string, unknown> {
  return {
    command: input.bunPath,
    args: [join(input.pluginRoot, "scripts", "mcp-server.js"), "--mode", "antigravity-cli"],
    env: buildClaudeMemEnv(),
    disabled: false,
  };
}

function buildNativeMcpServer(input: {
  readonly bunPath: string;
  readonly pluginRoot: string;
}): Record<string, unknown> {
  return {
    type: "stdio",
    command: input.bunPath,
    args: [join(input.pluginRoot, "scripts", "mcp-server.js"), "--mode", "zcode-native"],
    env: buildClaudeMemEnv(),
    enabled: true,
  };
}

function isClaudeMemHookObject(value: unknown): boolean {
  const record = asRecord(value);
  if (!record) return false;
  if (record.zcodeClaudeMem === true || record.claudeMem === true) return true;
  const command = record.command;
  if (typeof command !== "string") return false;
  return /claude-mem/iu.test(command);
}

function removeNativeClaudeMemHooks(hooks: Record<string, unknown>): boolean {
  const events = asRecord(hooks.events);
  if (!events) return false;
  let changed = false;
  for (const [eventName, matchersValue] of Object.entries(events)) {
    if (!Array.isArray(matchersValue)) continue;
    const nextMatchers: unknown[] = [];
    for (const matcher of matchersValue) {
      const matcherRecord = asRecord(matcher);
      if (!matcherRecord || !Array.isArray(matcherRecord.hooks)) {
        nextMatchers.push(matcher);
        continue;
      }
      const nextHooks = matcherRecord.hooks.filter((hook) => !isClaudeMemHookObject(hook));
      if (nextHooks.length !== matcherRecord.hooks.length) changed = true;
      if (nextHooks.length === matcherRecord.hooks.length) {
        nextMatchers.push(matcher);
      } else if (nextHooks.length > 0) {
        nextMatchers.push({ ...matcherRecord, hooks: nextHooks });
      }
    }
    if (nextMatchers.length === 0) delete events[eventName];
    else if (nextMatchers.length !== matchersValue.length) events[eventName] = nextMatchers;
  }
  if (Object.keys(events).length === 0) {
    delete hooks.events;
  }
  return changed;
}

function addNativeClaudeMemHooks(
  hooks: Record<string, unknown>,
  input: { readonly bunPath: string; readonly pluginRoot: string; readonly platform: NodeJS.Platform },
): void {
  const events = asRecord(hooks.events) ?? {};
  hooks.enabled = hooks.enabled !== false;
  for (const event of CLAUDE_MEM_NATIVE_HOOK_EVENTS) {
    const current = Array.isArray(events[event]) ? [...(events[event] as unknown[])] : [];
    const filtered = current.filter((matcher) => {
      const matcherRecord = asRecord(matcher);
      if (!matcherRecord || !Array.isArray(matcherRecord.hooks)) return true;
      return !matcherRecord.hooks.some(isClaudeMemHookObject);
    });
    const hook = {
      type: "command",
      command: buildHookCommand({
        ...input,
        event,
        mode: "zcode-native",
      }),
      enabled: true,
      timeoutMs: 15_000,
      statusMessage: "claude-mem",
      zcodeClaudeMem: true,
    };
    filtered.push({
      ...(TOOL_HOOK_EVENTS.has(event) ? { matcher: "*" } : {}),
      hooks: [hook],
    });
    events[event] = filtered;
  }
  if (!hooks.enabled) hooks.enabled = true;
  hooks.events = events;
}

function setNativeMcpServer(
  config: Record<string, unknown>,
  server: Record<string, unknown> | null,
): boolean {
  const mcp = asRecord(config.mcp) ?? {};
  const servers = asRecord(mcp.servers) ?? {};
  let changed = false;
  if (server) {
    const before = servers[CLAUDE_MEM_MCP_SERVER_NAME];
    if (JSON.stringify(before) !== JSON.stringify(server)) changed = true;
    servers[CLAUDE_MEM_MCP_SERVER_NAME] = server;
    mcp.servers = servers;
    config.mcp = mcp;
    return changed;
  }
  if (CLAUDE_MEM_MCP_SERVER_NAME in servers) {
    delete servers[CLAUDE_MEM_MCP_SERVER_NAME];
    changed = true;
  }
  if (Object.keys(servers).length === 0) {
    delete mcp.servers;
  } else {
    mcp.servers = servers;
  }
  if (Object.keys(mcp).length === 0) {
    delete config.mcp;
  } else {
    config.mcp = mcp;
  }
  return changed;
}

async function listAntigravityProfileDirs(
  home: string,
  options: ClaudeMemSyncOptions,
): Promise<string[]> {
  if (options.antigravityProfileDirs) {
    return options.antigravityProfileDirs.map((dir) => resolve(dir));
  }
  const zcodeHome = options.zcodeHome?.trim() || join(home, ".zcode");
  const root = join(zcodeHome, "v2", "antigravity", "profiles");
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(root, entry.name));
}

async function syncProfileMcpConfig(
  profileDir: string,
  server: Record<string, unknown> | null,
): Promise<{ readonly path: string; readonly changed: boolean }> {
  const configDir = resolveAntigravityProfileConfigDir(profileDir);
  const path = join(configDir, "mcp_config.json");
  const config = await readJsonObject(path);
  const servers = asRecord(config.mcpServers) ?? {};
  let changed = false;
  if (server) {
    const before = servers[CLAUDE_MEM_MCP_SERVER_NAME];
    if (JSON.stringify(before) !== JSON.stringify(server)) changed = true;
    servers[CLAUDE_MEM_MCP_SERVER_NAME] = server;
    config.mcpServers = servers;
  } else {
    if (CLAUDE_MEM_MCP_SERVER_NAME in servers) {
      delete servers[CLAUDE_MEM_MCP_SERVER_NAME];
      changed = true;
    }
    if (Object.keys(servers).length === 0 && Object.keys(config).length === 0) {
      return { path, changed: false };
    }
    config.mcpServers = servers;
  }
  if (changed || server) {
    await writeJsonObject(path, config);
  }
  return { path, changed };
}

/**
 * Synchronizes the unified `claude-mem` hooks and MCP server into ZCode's
 * native user config and every isolated Antigravity profile. Disabling removes
 * only entries owned by claude-mem and preserves sibling hook groups/MCP
 * servers (notably `zcode-builtin-guardrail`).
 */
export async function syncClaudeMemIntegration(
  options: ClaudeMemSyncOptions = {},
): Promise<ClaudeMemSyncResult> {
  const env = options.env ?? process.env;
  const home = resolveHomeDir(env, options.homeDir);
  const platform = options.platform ?? process.platform;
  const enabled = await resolveSyncEnabled(options);
  const bunPath = await resolveBunPath(home, options);
  const pluginRoot = await resolvePluginRoot(home, options);
  const nativeConfigPath =
    options.nativeConfigPath?.trim() ||
    options.nativeSettingsPath?.trim() ||
    join(home, ".zcode", "cli", "config.json");

  let nativeHooksChanged = false;
  let nativeMcpChanged = false;
  if (options.writeNative !== false) {
    const nativeConfig = await readJsonObject(nativeConfigPath);
    const hooks = asRecord(nativeConfig.hooks) ?? {};
    if (enabled) {
      addNativeClaudeMemHooks(hooks, { bunPath, pluginRoot, platform });
      nativeConfig.hooks = hooks;
      nativeMcpChanged = setNativeMcpServer(
        nativeConfig,
        buildNativeMcpServer({ bunPath, pluginRoot }),
      );
      nativeHooksChanged = true;
    } else {
      nativeHooksChanged = removeNativeClaudeMemHooks(hooks);
      const remainingEvents = asRecord(hooks.events);
      if (!remainingEvents || Object.keys(remainingEvents).length === 0) {
        delete nativeConfig.hooks;
      } else {
        nativeConfig.hooks = hooks;
      }
      nativeMcpChanged = setNativeMcpServer(nativeConfig, null);
    }
    if (nativeHooksChanged || nativeMcpChanged || enabled) {
      await writeJsonObject(nativeConfigPath, nativeConfig);
    }
  }

  const profileResults: ClaudeMemProfileSyncResult[] = [];
  if (options.writeProfiles !== false) {
    const profileDirs = await listAntigravityProfileDirs(home, options);
    for (const profileDir of profileDirs) {
      const composer = new AntigravityProfileHooksComposer(profileDir);
      let hooksChanged = false;
      if (enabled) {
        const group = buildAntigravityHookGroup({ bunPath, pluginRoot, platform });
        const before = await composer.getGroup(CLAUDE_MEM_HOOK_GROUP_NAME);
        hooksChanged = JSON.stringify(before) !== JSON.stringify(group);
        await composer.setGroup(CLAUDE_MEM_HOOK_GROUP_NAME, group);
      } else {
        hooksChanged = await composer.removeGroup(CLAUDE_MEM_HOOK_GROUP_NAME);
      }
      const mcp = await syncProfileMcpConfig(
        profileDir,
        enabled ? buildAntigravityMcpServer({ bunPath, pluginRoot }) : null,
      );
      profileResults.push({
        profileDir,
        hooksPath: composer.hooksPath,
        mcpConfigPath: mcp.path,
        hooksChanged,
        mcpChanged: mcp.changed,
      });
    }
  }

  return {
    enabled,
    nativeConfigPath,
    nativeHooksChanged,
    nativeMcpChanged,
    profiles: profileResults,
  };
}

/**
 * Auto-sync entry for app startup / Antigravity profile preparation. If no
 * claude-mem settings file exists at all, leave existing host/profile hook
 * configuration completely untouched.
 */
export async function syncClaudeMemIntegrationIfConfigured(
  options: ClaudeMemSyncOptions = {},
): Promise<ClaudeMemSyncResult | null> {
  const settingsPath = resolveClaudeMemSettingsPath(options);
  if (!(await pathExists(settingsPath))) return null;
  return await syncClaudeMemIntegration(options);
}
