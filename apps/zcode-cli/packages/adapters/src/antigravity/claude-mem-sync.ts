import { mkdir, readFile, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  CLAUDE_MEM_HOOK_GROUP_NAME,
  CLAUDE_MEM_MCP_SERVER_NAME,
  CLAUDE_MEM_SETTINGS_FILENAME,
  CLAUDE_MEM_ZCODE_DATA_SUBDIR,
} from "@zcode/shared";
import { atomicWritePrivateTextFile } from "@zcode/shared/node";
import { AntigravityProfileHooksComposer } from "./profile-hooks-composer.js";
import { resolveAntigravityProfileConfigDir } from "./profile-isolation.js";

export {
  CLAUDE_MEM_HOOK_GROUP_NAME,
  CLAUDE_MEM_MCP_SERVER_NAME,
} from "@zcode/shared";

export interface ClaudeMemSyncOptions {
  readonly homeDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly zcodeHome?: string;
  /** Explicit profile directories; omit to scan isolated profile roots under zcodeHome. */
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

function resolveZcodeHome(
  home: string,
  options: Pick<ClaudeMemSyncOptions, "env" | "zcodeHome">,
): string {
  const env = options.env ?? process.env;
  const explicit = options.zcodeHome?.trim() || env.ZCODE_HOME?.trim();
  return explicit && explicit.length > 0 ? resolve(explicit) : resolve(join(home, ".zcode"));
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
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

export function resolveClaudeMemDataDir(
  options: Pick<ClaudeMemSyncOptions, "homeDir" | "env" | "zcodeHome"> = {},
): string {
  const env = options.env ?? process.env;
  const home = resolveHomeDir(env, options.homeDir);
  return join(resolveZcodeHome(home, options), CLAUDE_MEM_ZCODE_DATA_SUBDIR);
}

export function resolveClaudeMemSettingsPath(
  options: Pick<ClaudeMemSyncOptions, "homeDir" | "env" | "zcodeHome"> = {},
): string {
  return join(resolveClaudeMemDataDir(options), CLAUDE_MEM_SETTINGS_FILENAME);
}

export async function isClaudeMemUnifiedMemoryEnabled(
  options: Pick<ClaudeMemSyncOptions, "homeDir" | "env" | "zcodeHome"> = {},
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

function isClaudeMemHookObject(value: unknown): boolean {
  const record = asRecord(value);
  if (!record) return false;
  if (record.zcodeClaudeMem === true || record.claudeMem === true) return true;
  if (
    record.id === CLAUDE_MEM_HOOK_GROUP_NAME ||
    record.name === CLAUDE_MEM_HOOK_GROUP_NAME ||
    record.statusMessage === CLAUDE_MEM_HOOK_GROUP_NAME
  ) {
    return true;
  }
  const command = record.command;
  if (typeof command !== "string") return false;
  if (/claude-mem/iu.test(command)) return true;
  if (/hook-runner\.js/iu.test(command)) return true;
  // Official claude-mem hook entries invoke `worker-service.cjs hook zcode ...`
  // or `worker-service.cjs start`; recognize them even without a claude-mem path.
  if (
    /worker-service\.cjs/iu.test(command) &&
    /(?:\bhook\s+zcode\b|\bstart\b)/iu.test(command)
  ) {
    return true;
  }
  return false;
}

function filterClaudeMemHookMatchers(list: readonly unknown[]): {
  readonly next: unknown[];
  readonly changed: boolean;
} {
  const next: unknown[] = [];
  let changed = false;
  for (const matcher of list) {
    const matcherRecord = asRecord(matcher);
    if (!matcherRecord) {
      next.push(matcher);
      continue;
    }
    if (
      matcherRecord.id === CLAUDE_MEM_HOOK_GROUP_NAME ||
      matcherRecord.name === CLAUDE_MEM_HOOK_GROUP_NAME
    ) {
      changed = true;
      continue;
    }
    if (!Array.isArray(matcherRecord.hooks)) {
      if (typeof matcherRecord.command === "string" && isClaudeMemHookObject(matcherRecord)) {
        changed = true;
      } else {
        next.push(matcher);
      }
      continue;
    }
    const nextHooks = matcherRecord.hooks.filter((hook) => !isClaudeMemHookObject(hook));
    if (nextHooks.length !== matcherRecord.hooks.length) changed = true;
    if (nextHooks.length === matcherRecord.hooks.length) {
      next.push(matcher);
    } else if (nextHooks.length > 0) {
      next.push({ ...matcherRecord, hooks: nextHooks });
    }
  }
  return { next, changed };
}

function removeNativeClaudeMemHooks(hooks: Record<string, unknown>): boolean {
  const events = asRecord(hooks.events);
  if (!events) return false;
  let changed = false;
  for (const [eventName, matchersValue] of Object.entries(events)) {
    if (!Array.isArray(matchersValue)) continue;
    const { next, changed: eventChanged } = filterClaudeMemHookMatchers(matchersValue);
    if (eventChanged) {
      changed = true;
      if (next.length === 0) delete events[eventName];
      else events[eventName] = next;
    }
  }
  if (Object.keys(events).length === 0) {
    delete hooks.events;
  }
  return changed;
}

function removeNativeClaudeMemMcpServer(config: Record<string, unknown>): boolean {
  const mcp = asRecord(config.mcp);
  if (!mcp) return false;
  const servers = asRecord(mcp.servers);
  if (!servers || !(CLAUDE_MEM_MCP_SERVER_NAME in servers)) return false;
  delete servers[CLAUDE_MEM_MCP_SERVER_NAME];
  if (Object.keys(servers).length === 0) delete mcp.servers;
  else mcp.servers = servers;
  if (Object.keys(mcp).length === 0) delete config.mcp;
  else config.mcp = mcp;
  return true;
}

async function removeClaudeMemGroupFromJsonFile(path: string): Promise<boolean> {
  const groups = await readJsonObject(path);
  if (!(CLAUDE_MEM_HOOK_GROUP_NAME in groups)) return false;
  delete groups[CLAUDE_MEM_HOOK_GROUP_NAME];
  await writeJsonObject(path, groups);
  return true;
}

async function removeClaudeMemMcpServerFromJsonFile(path: string): Promise<boolean> {
  const config = await readJsonObject(path);
  const servers = asRecord(config.mcpServers);
  if (!servers || !(CLAUDE_MEM_MCP_SERVER_NAME in servers)) return false;
  delete servers[CLAUDE_MEM_MCP_SERVER_NAME];
  config.mcpServers = servers;
  await writeJsonObject(path, config);
  return true;
}

async function listAntigravityProfileDirs(
  home: string,
  options: ClaudeMemSyncOptions,
): Promise<string[]> {
  if (options.antigravityProfileDirs) {
    return dedupePaths(options.antigravityProfileDirs.map((dir) => resolve(dir)));
  }
  const zcodeHome = resolveZcodeHome(home, options);
  const roots = [
    join(zcodeHome, "antigravity-acp", "profiles"),
    join(zcodeHome, "v2", "antigravity", "profiles"),
  ];
  const profileDirs: string[] = [];
  for (const root of roots) {
    let entries;
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) profileDirs.push(join(root, entry.name));
    }
  }
  return dedupePaths(profileDirs);
}

function dedupePaths(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const path of paths) {
    const key = process.platform === "win32" ? path.toLowerCase() : path;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(path);
  }
  return result;
}

async function removeClaudeMemProfileMcpServers(
  profileDir: string,
): Promise<{ readonly path: string; readonly changed: boolean }> {
  const configDir = resolveAntigravityProfileConfigDir(profileDir);
  const primaryPath = join(configDir, "mcp_config.json");
  const legacyPath = join(configDir, "mcp.json");
  const primaryChanged = await removeClaudeMemMcpServerFromJsonFile(primaryPath);
  const legacyChanged =
    legacyPath !== primaryPath
      ? await removeClaudeMemMcpServerFromJsonFile(legacyPath)
      : false;
  return { path: primaryPath, changed: primaryChanged || legacyChanged };
}

/**
 * Idempotently removes legacy external `claude-mem` hooks and external MCP server
 * entries from ZCode's native user config and every isolated Antigravity profile.
 * It never writes new external hooks or MCP servers: the unified memory integration
 * runs in-process against the local worker. Unrelated hook groups (notably
 * `zcode-builtin-guardrail` and `zcode-hook-bridge`) and unrelated MCP servers are
 * preserved.
 */
export async function syncClaudeMemIntegration(
  options: ClaudeMemSyncOptions = {},
): Promise<ClaudeMemSyncResult> {
  const env = options.env ?? process.env;
  const home = resolveHomeDir(env, options.homeDir);
  const enabled = await resolveSyncEnabled(options);
  const nativeConfigPath =
    options.nativeConfigPath?.trim() ||
    options.nativeSettingsPath?.trim() ||
    join(home, ".zcode", "cli", "config.json");

  let nativeHooksChanged = false;
  let nativeMcpChanged = false;
  if (options.writeNative !== false) {
    const nativeConfig = await readJsonObject(nativeConfigPath);
    const hooks = asRecord(nativeConfig.hooks) ?? {};
    nativeHooksChanged = removeNativeClaudeMemHooks(hooks);
    if (nativeHooksChanged) {
      const remainingEvents = asRecord(hooks.events);
      if (!remainingEvents || Object.keys(remainingEvents).length === 0) {
        delete nativeConfig.hooks;
      } else {
        nativeConfig.hooks = hooks;
      }
    }
    nativeMcpChanged = removeNativeClaudeMemMcpServer(nativeConfig);
    if (nativeHooksChanged || nativeMcpChanged) {
      await writeJsonObject(nativeConfigPath, nativeConfig);
    }
  }

  const profileResults: ClaudeMemProfileSyncResult[] = [];
  if (options.writeProfiles !== false) {
    const profileDirs = await listAntigravityProfileDirs(home, options);
    for (const profileDir of profileDirs) {
      const composer = new AntigravityProfileHooksComposer(profileDir);
      const removedConfigGroup = await composer.removeGroup(CLAUDE_MEM_HOOK_GROUP_NAME);
      const removedLegacyRootGroup = await removeClaudeMemGroupFromJsonFile(
        join(profileDir, "hooks.json"),
      );
      const mcp = await removeClaudeMemProfileMcpServers(profileDir);
      profileResults.push({
        profileDir,
        hooksPath: composer.hooksPath,
        mcpConfigPath: mcp.path,
        hooksChanged: removedConfigGroup || removedLegacyRootGroup,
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
