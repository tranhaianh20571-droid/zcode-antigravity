import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  CLAUDE_MEM_HOOK_GROUP_NAME,
  CLAUDE_MEM_LEAN_DEFAULTS,
  CLAUDE_MEM_MCP_SERVER_NAME,
  type ClaudeMemResolvedModel,
  type ClaudeMemRulesInjectMode,
} from "@zcode/shared";
import { atomicWritePrivateTextFile } from "@zcode/shared/node";
import {
  ClaudeMemServiceError,
  asNonEmptyString,
  asRecord,
  normalizePort,
} from "./claudeMemCommandRuntime.js";

interface ClaudeMemProviderConfigShape {
  readonly providerName?: unknown;
  readonly label?: unknown;
  readonly access?: unknown;
  readonly api?: unknown;
}

interface ClaudeMemProviderModelShape {
  readonly modelId?: unknown;
  readonly enabled?: unknown;
  readonly executable?: unknown;
  readonly effectiveConfig?: unknown;
}

interface ClaudeMemProviderShape {
  readonly providerId?: unknown;
  readonly providerName?: unknown;
  readonly enabled?: unknown;
  readonly executable?: unknown;
  readonly effectiveConfig?: ClaudeMemProviderConfigShape;
  readonly personalConfig?: ClaudeMemProviderConfigShape;
  readonly models?: readonly ClaudeMemProviderModelShape[];
}

export interface ClaudeMemProviderSettingsReader {
  getView(): Promise<{ readonly providers?: readonly ClaudeMemProviderShape[] }>;
}

export interface ClaudeMemCredentialReader {
  load(key: string): Promise<string | null>;
}

export interface ClaudeMemObserverResolverDeps {
  readonly resolveObserverModel?: (
    input: { readonly providerId: string; readonly modelId: string },
  ) => Promise<ClaudeMemResolvedModel | null> | ClaudeMemResolvedModel | null;
  readonly providerSettingsService?: ClaudeMemProviderSettingsReader;
  readonly credentialService?: ClaudeMemCredentialReader;
}

const ANTIGRAVITY_ACP_API_TYPE = "antigravity-acp";
const CLAUDE_MEM_READ_ONLY_SKIP_TOOLS =
  "Read,Glob,Grep,LS,ListDir,FindByName,read_file,grep_search,find_by_name,list_dir";

function isAntigravityAcpApiFormat(value: unknown): boolean {
  return (
    typeof value === "string" &&
    value.trim().toLowerCase() === ANTIGRAVITY_ACP_API_TYPE
  );
}

function throwAntigravityObserverForbidden(): never {
  throw new ClaudeMemServiceError(
    "CLAUDE_MEM_ANTIGRAVITY_OBSERVER_FORBIDDEN",
    "Antigravity ACP accounts cannot be used as the claude-mem observer model.",
  );
}

export async function resolveClaudeMemObserverModel(
  deps: ClaudeMemObserverResolverDeps,
  input: { readonly providerId: string; readonly modelId: string },
): Promise<ClaudeMemResolvedModel | null> {
  if (deps.resolveObserverModel) {
    const resolved = await deps.resolveObserverModel(input);
    if (isAntigravityAcpApiFormat(resolved?.apiFormat)) {
      throwAntigravityObserverForbidden();
    }
    return resolved;
  }
  if (!deps.providerSettingsService) return null;
  const view = await deps.providerSettingsService.getView();
  const provider = view.providers?.find(
    (item) => asNonEmptyString(item.providerId) === input.providerId,
  );
  if (!provider) return null;
  const model = provider.models?.find(
    (item) => asNonEmptyString(item.modelId) === input.modelId,
  );
  if (!model) return null;
  const providerConfig = asRecord(provider.effectiveConfig) ?? {};
  const personalConfig = asRecord(provider.personalConfig);
  const modelConfig = asRecord(model.effectiveConfig) ?? {};
  const providerApi =
    asRecord(providerConfig.api) ?? asRecord(personalConfig?.api) ?? undefined;
  const modelApi = asRecord(modelConfig.api) ?? undefined;
  const apiFormatCandidates = [
    providerApi?.type,
    providerApi?.apiFormat,
    modelApi?.type,
    modelApi?.apiFormat,
    providerConfig.apiFormat,
    personalConfig?.apiFormat,
    modelConfig.apiFormat,
  ]
    .map((value) => asNonEmptyString(value))
    .filter((value): value is string => Boolean(value));
  if (apiFormatCandidates.some((value) => isAntigravityAcpApiFormat(value))) {
    throwAntigravityObserverForbidden();
  }
  const apiFormat = apiFormatCandidates[0];
  const apiBaseUrl =
    asNonEmptyString(modelApi?.baseUrl) ??
    asNonEmptyString(providerApi?.baseUrl) ??
    asNonEmptyString(providerConfig.baseUrl) ??
    asNonEmptyString(personalConfig?.baseUrl) ??
    asNonEmptyString(modelConfig.baseUrl);
  if (!apiBaseUrl) return null;
  const access = asRecord(providerConfig.access) ?? asRecord(personalConfig?.access);
  let apiKey = asNonEmptyString(access?.apiKey);
  const explicitCredentialKey = asNonEmptyString(access?.apiKeyCredentialKey);
  if (!apiKey && deps.credentialService) {
    const keys = [
      explicitCredentialKey,
      `provider:${input.providerId}:apiKey`,
      `provider:${input.providerId}`,
      `provider-api-key:${input.providerId}`,
      `apiKey:${input.providerId}`,
      `${input.providerId}:apiKey`,
      input.providerId,
    ].filter((key): key is string => Boolean(key));
    for (const key of keys) {
      const value = await deps.credentialService.load(key).catch(() => null);
      const normalized = asNonEmptyString(value);
      if (normalized) {
        apiKey = normalized;
        break;
      }
    }
  }
  if (!apiKey) return null;
  const providerLabel =
    asNonEmptyString(provider.providerName) ??
    asNonEmptyString((providerConfig as ClaudeMemProviderConfigShape).providerName) ??
    asNonEmptyString((providerConfig as ClaudeMemProviderConfigShape).label) ??
    input.providerId;
  return {
    providerId: input.providerId,
    modelId: input.modelId,
    apiBaseUrl,
    apiKey,
    ...(apiFormat ? { apiFormat } : {}),
    label: `${providerLabel}/${input.modelId}`,
  };
}

export interface ClaudeMemBuildSettingsInput {
  readonly providerId?: string;
  readonly modelId?: string;
  readonly enabled?: boolean;
  readonly dataDir?: string;
  readonly chromaEnabled?: boolean;
  readonly searchByMeaning?: boolean;
  readonly redactEnabled?: boolean;
  readonly rulesInjectMode?: ClaudeMemRulesInjectMode;
  readonly skipReadOnlyTools?: boolean;
  readonly idleSleepEnabled?: boolean;
  readonly idleExitSec?: number;
  readonly disableTodoHijack?: boolean;
  readonly workerPort?: number;
}

function normalizePositiveIdleExitSec(value: unknown): number | undefined {
  const normalized = normalizeIdleExitSec(value);
  return normalized !== undefined && normalized > 0 ? normalized : undefined;
}

function normalizeIdleExitSec(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  if (typeof value === "string" && /^\d+$/u.test(value.trim())) {
    const parsed = Number(value.trim());
    if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed;
  }
  return undefined;
}

function resolveClaudeMemProvider(apiFormat: string | undefined): string {
  const normalized = apiFormat?.trim().toLowerCase() ?? "";
  if (normalized.includes("openai")) return "openai-compatible";
  if (normalized.includes("gemini") || normalized.includes("google")) return "gemini";
  return "claude";
}

export function parseBooleanSetting(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true") return true;
    if (normalized === "false") return false;
  }
  return undefined;
}

export function parseRulesInjectMode(
  value: unknown,
): ClaudeMemRulesInjectMode | undefined {
  if (value === "smart" || value === "file") return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "smart" || normalized === "file") return normalized;
  }
  return undefined;
}

export function buildClaudeMemSettings(input: {
  readonly resolved: ClaudeMemResolvedModel | null | undefined;
  readonly existing: Record<string, unknown> | null;
  readonly settingsInput: ClaudeMemBuildSettingsInput;
  readonly defaultWorkerPort: number;
  readonly dataDir?: string;
}): Record<string, unknown> {
  const { resolved, existing, settingsInput, defaultWorkerPort } = input;
  if (
    isAntigravityAcpApiFormat(resolved?.apiFormat) ||
    isAntigravityAcpApiFormat(existing?.apiFormat)
  ) {
    throwAntigravityObserverForbidden();
  }
  const providerId =
    resolved?.providerId ??
    asNonEmptyString(existing?.providerId ?? existing?.observerProviderId) ??
    settingsInput.providerId;
  const modelId =
    resolved?.modelId ??
    asNonEmptyString(existing?.modelId ?? existing?.observerModelId) ??
    settingsInput.modelId;
  const apiBaseUrl =
    resolved?.apiBaseUrl ??
    asNonEmptyString(
      existing?.apiBaseUrl ??
        existing?.baseUrl ??
        asRecord(existing?.env)?.ANTHROPIC_BASE_URL,
    );
  const apiKey =
    resolved?.apiKey ??
    asNonEmptyString(existing?.apiKey ?? asRecord(existing?.env)?.ANTHROPIC_API_KEY);
  if (!apiBaseUrl || !apiKey || !providerId || !modelId) {
    throw new ClaudeMemServiceError(
      "CLAUDE_MEM_CREDENTIALS_MISSING",
      "claude-mem settings require provider API base URL and credentials.",
    );
  }
  const existingEnv = asRecord(existing?.env);
  const existingEnvStrings: Record<string, string> = existingEnv
    ? (Object.fromEntries(
        Object.entries(existingEnv).filter(
          ([, value]) => typeof value === "string",
        ),
      ) as Record<string, string>)
    : {};
  const searchByMeaning =
    settingsInput.searchByMeaning ??
    settingsInput.chromaEnabled ??
    (typeof existing?.searchByMeaning === "boolean" ? existing.searchByMeaning : undefined) ??
    (typeof existing?.chromaEnabled === "boolean" ? existing.chromaEnabled : undefined) ??
    CLAUDE_MEM_LEAN_DEFAULTS.searchByMeaning;
  const redactEnabled =
    settingsInput.redactEnabled ??
    (typeof existing?.redactEnabled === "boolean"
      ? existing.redactEnabled
      : CLAUDE_MEM_LEAN_DEFAULTS.redactEnabled);
  const existingRulesInjectMode: ClaudeMemRulesInjectMode | undefined =
    existing?.rulesInjectMode === "smart" || existing?.rulesInjectMode === "file"
      ? existing.rulesInjectMode
      : undefined;
  const rulesInjectMode =
    settingsInput.rulesInjectMode ??
    existingRulesInjectMode ??
    CLAUDE_MEM_LEAN_DEFAULTS.rulesInjectMode;
  const skipReadOnlyTools =
    settingsInput.skipReadOnlyTools ??
    (typeof existing?.skipReadOnlyTools === "boolean"
      ? existing.skipReadOnlyTools
      : CLAUDE_MEM_LEAN_DEFAULTS.skipReadOnlyTools);
  const idleSleepEnabled =
    settingsInput.idleSleepEnabled ??
    (typeof existing?.idleSleepEnabled === "boolean"
      ? existing.idleSleepEnabled
      : CLAUDE_MEM_LEAN_DEFAULTS.idleSleepEnabled);
  const idleExitSec = !idleSleepEnabled
    ? 0
    : (normalizeIdleExitSec(settingsInput.idleExitSec) ??
      normalizePositiveIdleExitSec(existing?.idleExitSec) ??
      normalizePositiveIdleExitSec(existing?.CLAUDE_MEM_IDLE_EXIT_SEC) ??
      normalizePositiveIdleExitSec(existingEnvStrings.CLAUDE_MEM_IDLE_EXIT_SEC) ??
      CLAUDE_MEM_LEAN_DEFAULTS.idleExitSec);
  const disableTodoHijack =
    settingsInput.disableTodoHijack ??
    (typeof existing?.disableTodoHijack === "boolean"
      ? existing.disableTodoHijack
      : CLAUDE_MEM_LEAN_DEFAULTS.disableTodoHijack);
  const workerPort =
    normalizePort(settingsInput.workerPort) ??
    normalizePort(existing?.workerPort) ??
    normalizePort(existing?.CLAUDE_MEM_WORKER_PORT) ??
    normalizePort(existingEnvStrings.CLAUDE_MEM_WORKER_PORT) ??
    defaultWorkerPort;
  const dataDir = settingsInput.dataDir ?? input.dataDir;
  const mode =
    asNonEmptyString(existing?.CLAUDE_MEM_MODE) ??
    asNonEmptyString(existingEnvStrings.CLAUDE_MEM_MODE) ??
    CLAUDE_MEM_LEAN_DEFAULTS.mode;
  const apiFormat = resolved?.apiFormat ?? asNonEmptyString(existing?.apiFormat);
  const claudeMemProvider = resolveClaudeMemProvider(apiFormat);
  const observerModelLabel =
    resolved?.label ?? asNonEmptyString(existing?.observerModelLabel) ?? `${modelId}`;
  const claudeMemSettingsKeys: Record<string, string> = {
    ...(dataDir ? { CLAUDE_MEM_DATA_DIR: dataDir } : {}),
    CLAUDE_MEM_WORKER_PORT: String(workerPort),
    CLAUDE_MEM_MODE: mode,
    CLAUDE_MEM_SESSION_START_INCLUDE_ALL_SOURCES: String(
      CLAUDE_MEM_LEAN_DEFAULTS.includeAllSources,
    ),
    CLAUDE_MEM_IDLE_SLEEP_ENABLED: String(idleSleepEnabled),
    CLAUDE_MEM_IDLE_EXIT_SEC: String(idleExitSec),
    CLAUDE_MEM_DEDUP_ENABLED: "true",
    CLAUDE_MEM_REINFORCE_ALPHA: CLAUDE_MEM_LEAN_DEFAULTS.reinforceAlpha,
    CLAUDE_MEM_TOOL_USES_RETENTION_DAYS: String(
      CLAUDE_MEM_LEAN_DEFAULTS.toolUsesRetentionDays,
    ),
    CLAUDE_MEM_SKIP_SUBAGENT_OBSERVATIONS: "true",
    CLAUDE_MEM_SKIP_READ_ONLY_TOOLS: String(skipReadOnlyTools),
    ...(skipReadOnlyTools ? { CLAUDE_MEM_SKIP_TOOLS: CLAUDE_MEM_READ_ONLY_SKIP_TOOLS } : {}),
    CLAUDE_MEM_CONTEXT_OBSERVATIONS: String(CLAUDE_MEM_LEAN_DEFAULTS.contextObservations),
    CLAUDE_MEM_SEARCH_BY_MEANING: String(searchByMeaning),
    CLAUDE_MEM_CHROMA_ENABLED: String(searchByMeaning),
    CLAUDE_MEM_REDACT_ENABLED: String(redactEnabled),
    CLAUDE_MEM_REDACT_GENERIC_ENABLED: String(redactEnabled),
    CLAUDE_MEM_RULES_INJECT_MODE: rulesInjectMode,
    CLAUDE_MEM_WORK_STATE_ENABLED: "false",
    CLAUDE_MEM_DISABLE_TODO_HIJACK: String(disableTodoHijack),
    CLAUDE_MEM_DISABLE_TODO_TOOLS: String(disableTodoHijack),
    CLAUDE_MEM_WELCOME_HINT_ENABLED: "false",
    CLAUDE_MEM_SEMANTIC_INJECT: "false",
    CLAUDE_MEM_TOOL_USES_SEARCH_ENABLED: "false",
    CLAUDE_MEM_COMPACTION_NOTE_ENABLED: "false",
    CLAUDE_MEM_FOLDER_CLAUDEMD_ENABLED: "false",
    CLAUDE_MEM_AUTO_UPDATE: "false",
    CLAUDE_MEM_MODEL: modelId,
    CLAUDE_MEM_PROVIDER_ID: providerId,
    CLAUDE_MEM_PROVIDER: claudeMemProvider,
  };
  const env: Record<string, string> = {
    ...existingEnvStrings,
    ...claudeMemSettingsKeys,
    ANTHROPIC_BASE_URL: apiBaseUrl,
    ANTHROPIC_API_KEY: apiKey,
    ...(resolved?.headers && Object.keys(resolved.headers).length > 0
      ? { CLAUDE_MEM_PROVIDER_HEADERS: JSON.stringify(resolved.headers) }
      : {}),
    ...(claudeMemProvider === "openai-compatible"
      ? {
          CLAUDE_MEM_OPENAI_COMPAT_BASE_URL: apiBaseUrl,
          CLAUDE_MEM_OPENAI_COMPAT_API_KEY: apiKey,
          CLAUDE_MEM_OPENAI_COMPAT_MODEL: modelId,
        }
      : {}),
  };
  if (!skipReadOnlyTools) {
    delete env.CLAUDE_MEM_SKIP_TOOLS;
  }
  if (claudeMemProvider !== "openai-compatible") {
    delete env.CLAUDE_MEM_OPENAI_COMPAT_BASE_URL;
    delete env.CLAUDE_MEM_OPENAI_COMPAT_API_KEY;
    delete env.CLAUDE_MEM_OPENAI_COMPAT_MODEL;
  }
  const base: Record<string, unknown> = existing ?? {};
  const next: Record<string, unknown> = {
    ...base,
    ...claudeMemSettingsKeys,
    enabled: settingsInput.enabled ?? existing?.enabled !== false,
    providerId,
    modelId,
    apiBaseUrl,
    apiKey,
    ...(apiFormat ? { apiFormat } : {}),
    observerProviderId: providerId,
    observerModelId: modelId,
    observerModelLabel,
    chromaEnabled: searchByMeaning,
    searchByMeaning,
    skipReadOnlyTools,
    idleSleepEnabled,
    idleExitSec,
    disableTodoHijack,
    redactEnabled,
    rulesInjectMode,
    runtime: "bun",
    storage: "sqlite-fts5",
    workerPort,
    env,
  };
  if (!skipReadOnlyTools) {
    delete next.CLAUDE_MEM_SKIP_TOOLS;
  }
  return next;
}

/**
 * Cleanly removes claude-mem-owned hooks and MCP entries from `~/.zcode/cli/config.json`
 * and every isolated Antigravity profile while preserving all unrelated hook groups
 * (such as `zcode-builtin-guardrail`) and MCP servers. Idempotent: files are only
 * rewritten when a claude-mem entry was actually present.
 */
export async function cleanupClaudeMemManagedConfig(input: {
  readonly homeDir: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<void> {
  const nativeConfigPath = join(input.homeDir, ".zcode", "cli", "config.json");
  const nativeRaw = await readJsonFileIfPresent(nativeConfigPath);
  if (nativeRaw) {
    let changed = false;
    const mcp = asRecord(nativeRaw.mcp);
    const mcpServers = asRecord(mcp?.servers);
    if (mcpServers && CLAUDE_MEM_MCP_SERVER_NAME in mcpServers) {
      delete mcpServers[CLAUDE_MEM_MCP_SERVER_NAME];
      changed = true;
      if (Object.keys(mcpServers).length === 0) {
        delete mcp!.servers;
      }
      if (Object.keys(mcp!).length === 0) {
        delete nativeRaw.mcp;
      }
    }
    const hooks = asRecord(nativeRaw.hooks);
    const events = asRecord(hooks?.events);
    if (events) {
      for (const [eventName, list] of Object.entries(events)) {
        if (!Array.isArray(list)) continue;
        const { next, changed: eventChanged } = filterClaudeMemHookMatchers(list);
        if (eventChanged) {
          changed = true;
          if (next.length === 0) delete events[eventName];
          else events[eventName] = next;
        }
      }
      if (Object.keys(events).length === 0) delete hooks!.events;
      if (hooks && Object.keys(hooks).length === 0) delete nativeRaw.hooks;
    }
    if (changed) {
      await atomicWritePrivateTextFile(
        nativeConfigPath,
        `${JSON.stringify(nativeRaw, null, 2)}\n`,
      );
    }
  }

  const zcodeHome = input.env.ZCODE_HOME?.trim() || join(input.homeDir, ".zcode");
  const profileRoots = [
    join(zcodeHome, "antigravity-acp", "profiles"),
    join(zcodeHome, "v2", "antigravity", "profiles"),
  ];
  for (const root of profileRoots) {
    const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const profileDir = join(root, entry.name);
      for (const hooksPath of [
        join(profileDir, "hooks.json"),
        join(profileDir, "config", "hooks.json"),
      ]) {
        const hooksJson = await readJsonFileIfPresent(hooksPath);
        if (hooksJson && CLAUDE_MEM_HOOK_GROUP_NAME in hooksJson) {
          delete hooksJson[CLAUDE_MEM_HOOK_GROUP_NAME];
          await atomicWritePrivateTextFile(
            hooksPath,
            `${JSON.stringify(hooksJson, null, 2)}\n`,
          );
        }
      }
      for (const mcpPath of [
        join(profileDir, "config", "mcp.json"),
        join(profileDir, "config", "mcp_config.json"),
      ]) {
        const mcpJson = await readJsonFileIfPresent(mcpPath);
        if (!mcpJson) continue;
        let changed = false;
        for (const key of ["mcpServers", "servers"]) {
          const servers = asRecord(mcpJson[key]);
          if (servers && CLAUDE_MEM_MCP_SERVER_NAME in servers) {
            delete servers[CLAUDE_MEM_MCP_SERVER_NAME];
            changed = true;
          }
        }
        if (changed) {
          await atomicWritePrivateTextFile(mcpPath, `${JSON.stringify(mcpJson, null, 2)}\n`);
        }
      }
    }
  }
}

async function readJsonFileIfPresent(path: string): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    return asRecord(parsed) ?? null;
  } catch {
    return null;
  }
}

function isClaudeMemManagedHookObject(value: unknown): boolean {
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
      if (isClaudeMemManagedHookObject(matcherRecord)) {
        changed = true;
      } else {
        next.push(matcher);
      }
      continue;
    }
    const nextHooks = matcherRecord.hooks.filter(
      (hook) => !isClaudeMemManagedHookObject(hook),
    );
    if (nextHooks.length !== matcherRecord.hooks.length) changed = true;
    if (nextHooks.length === matcherRecord.hooks.length) {
      next.push(matcher);
    } else if (nextHooks.length > 0) {
      next.push({ ...matcherRecord, hooks: nextHooks });
    }
  }
  return { next, changed };
}
