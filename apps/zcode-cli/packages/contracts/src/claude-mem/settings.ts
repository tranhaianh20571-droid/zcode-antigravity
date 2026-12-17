import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  CLAUDE_MEM_DEFAULT_WORKER_PORT,
  CLAUDE_MEM_LEAN_DEFAULTS,
  CLAUDE_MEM_SETTINGS_FILENAME,
  CLAUDE_MEM_WORKER_PID_FILENAME,
  CLAUDE_MEM_WORKER_PORT_FILENAME,
  CLAUDE_MEM_ZCODE_DATA_SUBDIR,
  type ClaudeMemRulesInjectMode,
} from "@zcode/shared";
import type { ClaudeMemRuntimeClientOptions, ClaudeMemRuntimeState } from "./contract.js";

type EnvLike = Readonly<Record<string, string | undefined>>;
type SettingsRecord = Record<string, unknown>;

function asRecord(value: unknown): SettingsRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as SettingsRecord)
    : undefined;
}

function normalizePort(value: unknown): number | undefined {
  let parsed: number | undefined;
  if (typeof value === "number") parsed = value;
  else if (typeof value === "string" && /^\d+$/u.test(value.trim())) parsed = Number(value.trim());
  if (parsed === undefined || !Number.isInteger(parsed) || parsed <= 0 || parsed > 65_535) {
    return undefined;
  }
  return parsed;
}

function resolveHomeDir(env: EnvLike, explicit?: string): string {
  const candidate = explicit?.trim() || env.HOME?.trim() || env.USERPROFILE?.trim();
  return candidate && candidate.length > 0 ? resolve(candidate) : homedir();
}

function resolveZcodeHome(home: string, options: Pick<ClaudeMemRuntimeClientOptions, "env" | "zcodeHome">): string {
  const env = options.env ?? process.env;
  const explicit = options.zcodeHome?.trim() || env.ZCODE_HOME?.trim();
  return explicit && explicit.length > 0 ? resolve(explicit) : resolve(join(home, ".zcode"));
}

export function resolveClaudeMemRuntimeDataDir(
  options: Pick<ClaudeMemRuntimeClientOptions, "homeDir" | "env" | "zcodeHome"> = {},
): string {
  const env = options.env ?? process.env;
  const home = resolveHomeDir(env, options.homeDir);
  return join(resolveZcodeHome(home, options), CLAUDE_MEM_ZCODE_DATA_SUBDIR);
}

export function resolveClaudeMemRuntimeSettingsPath(
  options: Pick<ClaudeMemRuntimeClientOptions, "homeDir" | "env" | "zcodeHome"> = {},
): string {
  return join(resolveClaudeMemRuntimeDataDir(options), CLAUDE_MEM_SETTINGS_FILENAME);
}

async function readSettingsFile(path: string): Promise<SettingsRecord | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    return asRecord(parsed);
  } catch {
    return undefined;
  }
}

function parsePortFile(text: string): number | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === "number" || typeof parsed === "string") return normalizePort(parsed);
    const record = asRecord(parsed);
    if (record && "port" in record) return normalizePort(record.port);
  } catch {
    // plain port files fall through to direct parsing
  }
  const direct = normalizePort(trimmed);
  if (direct !== undefined) return direct;
  const match = /"port"\s*:\s*"?(\d+)"?/u.exec(trimmed);
  return match ? normalizePort(match[1]) : undefined;
}

async function readPortFile(path: string): Promise<number | undefined> {
  try {
    return parsePortFile(await readFile(path, "utf8"));
  } catch {
    return undefined;
  }
}

function normalizeRulesInjectMode(value: unknown): ClaudeMemRulesInjectMode {
  return typeof value === "string" && value.trim().toLowerCase() === "smart" ? "smart" : "file";
}

function resolveRulesInjectMode(settings: SettingsRecord | undefined): ClaudeMemRulesInjectMode {
  if (!settings) return CLAUDE_MEM_LEAN_DEFAULTS.rulesInjectMode;
  const env = asRecord(settings.env);
  const raw =
    settings.CLAUDE_MEM_RULES_INJECT_MODE ??
    env?.CLAUDE_MEM_RULES_INJECT_MODE ??
    settings.rulesInjectMode;
  return raw === undefined
    ? CLAUDE_MEM_LEAN_DEFAULTS.rulesInjectMode
    : normalizeRulesInjectMode(raw);
}

async function resolveWorkerPort(settings: SettingsRecord | undefined, dataDir: string): Promise<number> {
  const portFilePort = await readPortFile(join(dataDir, CLAUDE_MEM_WORKER_PORT_FILENAME));
  if (portFilePort !== undefined) return portFilePort;
  const pidFilePort = await readPortFile(join(dataDir, CLAUDE_MEM_WORKER_PID_FILENAME));
  if (pidFilePort !== undefined) return pidFilePort;
  const env = asRecord(settings?.env);
  return (
    normalizePort(settings?.CLAUDE_MEM_WORKER_PORT) ??
    normalizePort(env?.CLAUDE_MEM_WORKER_PORT) ??
    normalizePort(settings?.workerPort) ??
    CLAUDE_MEM_DEFAULT_WORKER_PORT
  );
}

export async function resolveClaudeMemRuntimeState(
  options: ClaudeMemRuntimeClientOptions,
): Promise<ClaudeMemRuntimeState> {
  const dataDir = resolveClaudeMemRuntimeDataDir(options);
  const settingsPath = join(dataDir, CLAUDE_MEM_SETTINGS_FILENAME);
  const settings = await readSettingsFile(settingsPath);
  const enabled = settings !== undefined && settings.enabled !== false;
  return {
    enabled,
    rulesInjectMode: resolveRulesInjectMode(settings),
    workerPort: await resolveWorkerPort(settings, dataDir),
    dataDir,
    settingsPath,
  };
}
