import { mkdir, readFile, readdir, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  CLAUDE_MEM_HOOK_GROUP_NAME,
  CLAUDE_MEM_SETTINGS_FILENAME,
  CLAUDE_MEM_ZCODE_DATA_SUBDIR,
  removeClaudeMemHookGroupFromJson,
  removeClaudeMemMcpServersFromMcpConfig,
  removeClaudeMemNativeHooksFromConfig,
  removeClaudeMemNativeMcpServersFromConfig,
} from "@zcode/shared";
import {
  atomicWritePrivateTextFile,
  resolveHomeDir,
  resolveZcodeHome,
} from "@zcode/shared/node";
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

async function removeClaudeMemGroupFromJsonFile(path: string): Promise<boolean> {
  const groups = await readJsonObject(path);
  if (!removeClaudeMemHookGroupFromJson(groups)) return false;
  await writeJsonObject(path, groups);
  return true;
}

async function removeClaudeMemMcpServersFromJsonFile(path: string): Promise<boolean> {
  const config = await readJsonObject(path);
  if (!removeClaudeMemMcpServersFromMcpConfig(config)) return false;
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
  const primaryChanged = await removeClaudeMemMcpServersFromJsonFile(primaryPath);
  const legacyChanged =
    legacyPath !== primaryPath
      ? await removeClaudeMemMcpServersFromJsonFile(legacyPath)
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
    join(resolveZcodeHome(home, options), "cli", "config.json");

  let nativeHooksChanged = false;
  let nativeMcpChanged = false;
  if (options.writeNative !== false) {
    const nativeConfig = await readJsonObject(nativeConfigPath);
    nativeHooksChanged = removeClaudeMemNativeHooksFromConfig(nativeConfig);
    nativeMcpChanged = removeClaudeMemNativeMcpServersFromConfig(nativeConfig);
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
 * Auto-sync entry for app startup / Antigravity profile preparation.
 *
 * 修复原因：旧实现只要 `<zcodeHome>/claude-mem/settings.json` 不存在就直接返回，
 * 导致从旧 Hook/MCP 接入升级、尚未生成新设置文件的用户永远清理不到历史残留。
 * 清理本身幂等且只删除 claude-mem 归属条目，因此启动时始终执行；返回值仍保持
 * “未配置时为 null”的既有契约。
 */
export async function syncClaudeMemIntegrationIfConfigured(
  options: ClaudeMemSyncOptions = {},
): Promise<ClaudeMemSyncResult | null> {
  const settingsPath = resolveClaudeMemSettingsPath(options);
  const configured = await pathExists(settingsPath);
  const result = await syncClaudeMemIntegration(options);
  return configured ? result : null;
}
