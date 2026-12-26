import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  CLAUDE_MEM_DEFAULT_IDLE_SLEEP_EXIT_SEC,
  CLAUDE_MEM_LEAN_DEFAULTS,
  CLAUDE_MEM_MIN_VERSION,
  compareClaudeMemSemver,
  evaluateClaudeMemPluginUpdate,
  isWindowsBunLeakVersion,
  removeClaudeMemHookGroupFromJson,
  removeClaudeMemMcpServersFromMcpConfig,
  removeClaudeMemNativeHooksFromConfig,
  removeClaudeMemNativeMcpServersFromConfig,
  resolveClaudeMemStatusViewState,
  type ClaudeMemHealth,
  type ClaudeMemResolvedModel,
  type ClaudeMemRulesInjectMode,
  type ClaudeMemStatus,
} from "@zcode/shared";
import { atomicWritePrivateTextFile, resolveZcodeHome } from "@zcode/shared/node";
import {
  ClaudeMemServiceError,
  asNonEmptyString,
  asNonNegativeInteger,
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
  readonly resolveObserverModel?: (input: {
    readonly providerId: string;
    readonly modelId: string;
  }) => Promise<ClaudeMemResolvedModel | null> | ClaudeMemResolvedModel | null;
  readonly providerSettingsService?: ClaudeMemProviderSettingsReader;
  readonly credentialService?: ClaudeMemCredentialReader;
}

const ANTIGRAVITY_ACP_API_TYPE = "antigravity-acp";
const CLAUDE_MEM_READ_ONLY_SKIP_TOOLS =
  "Read,Glob,Grep,LS,ListDir,FindByName,read_file,grep_search,find_by_name,list_dir";

function isAntigravityAcpApiFormat(value: unknown): boolean {
  return typeof value === "string" && value.trim().toLowerCase() === ANTIGRAVITY_ACP_API_TYPE;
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
  const model = provider.models?.find((item) => asNonEmptyString(item.modelId) === input.modelId);
  if (!model) return null;
  const providerConfig = asRecord(provider.effectiveConfig) ?? {};
  const personalConfig = asRecord(provider.personalConfig);
  const modelConfig = asRecord(model.effectiveConfig) ?? {};
  const providerApi = asRecord(providerConfig.api) ?? asRecord(personalConfig?.api) ?? undefined;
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
  readonly searchByMeaning?: boolean;
  readonly redactEnabled?: boolean;
  readonly rulesInjectMode?: ClaudeMemRulesInjectMode;
  readonly autoUpdateEnabled?: boolean;
  readonly toolUsesSearchEnabled?: boolean;
  readonly toolUsesRetentionDays?: number;
  readonly observationRetentionDays?: number;
  readonly maxObservationsPerProject?: number;
  readonly skipReadOnlyTools?: boolean;
  readonly idleSleepEnabled?: boolean;
  readonly idleExitSec?: number;
  readonly disableTodoHijack?: boolean;
  readonly workerPort?: number;
}

export function isHostManagedOnlyClaudeMemPatch(patch: ClaudeMemBuildSettingsInput): boolean {
  return (
    patch.providerId === undefined &&
    patch.modelId === undefined &&
    patch.searchByMeaning === undefined &&
    patch.redactEnabled === undefined &&
    patch.rulesInjectMode === undefined &&
    patch.toolUsesSearchEnabled === undefined &&
    patch.toolUsesRetentionDays === undefined &&
    patch.skipReadOnlyTools === undefined &&
    patch.idleSleepEnabled === undefined &&
    patch.idleExitSec === undefined &&
    patch.disableTodoHijack === undefined &&
    patch.workerPort === undefined &&
    (patch.autoUpdateEnabled !== undefined ||
      patch.observationRetentionDays !== undefined ||
      patch.maxObservationsPerProject !== undefined)
  );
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

export function parseRulesInjectMode(value: unknown): ClaudeMemRulesInjectMode | undefined {
  if (value === "smart" || value === "file") return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "smart" || normalized === "file") return normalized;
  }
  return undefined;
}

export function hasLegacyChromaKeys(rawSettings: Record<string, unknown> | null): boolean {
  if (!rawSettings) return false;
  return (
    "chromaEnabled" in rawSettings ||
    "CLAUDE_MEM_CHROMA_ENABLED" in rawSettings ||
    "CLAUDE_MEM_CHROMA_ENABLED" in (asRecord(rawSettings.env) ?? {})
  );
}

export interface ClaudeMemRawSettingsSummary {
  readonly searchByMeaning: boolean;
  readonly autoUpdateEnabled: boolean;
  readonly redactEnabled: boolean;
  readonly rulesInjectMode: ClaudeMemRulesInjectMode;
  readonly toolUsesSearchEnabled: boolean;
  readonly toolUsesRetentionDays: number;
  readonly observationRetentionDays: number;
  readonly maxObservationsPerProject: number;
  readonly configured: boolean;
  readonly enabled: boolean;
  readonly observerProviderId?: string;
  readonly observerModelId?: string;
  readonly observerModelLabel?: string;
  readonly apiBaseUrl?: string;
}

export async function readClaudeMemSettingsRaw(
  settingsPath: string,
  onWarn?: (error: unknown) => void,
): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(settingsPath, "utf8"));
    return asRecord(parsed) ?? null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") onWarn?.(error);
    return null;
  }
}

export type ClaudeMemWorkerStartMode = "reuse" | "replace" | "spawn";

/** 健康端口上若是 <17.5.0 旧版（如被外部插件缓存劫持的 17.2.4），必须先停旧再拉起托管新版。 */
export function resolveClaudeMemWorkerStartMode(health: ClaudeMemHealth): ClaudeMemWorkerStartMode {
  if (!health.healthy) return "spawn";
  const compared = compareClaudeMemSemver(health.version, CLAUDE_MEM_MIN_VERSION);
  return compared !== null && compared < 0 ? "replace" : "reuse";
}

export function extractClaudeMemRawSettingsSummary(
  rawSettings: Record<string, unknown> | null,
): ClaudeMemRawSettingsSummary {
  const rawSettingsEnv = asRecord(rawSettings?.env);
  const searchByMeaning =
    parseBooleanSetting(rawSettings?.searchByMeaning) ??
    parseBooleanSetting(rawSettingsEnv?.CLAUDE_MEM_SEARCH_BY_MEANING) ??
    CLAUDE_MEM_LEAN_DEFAULTS.searchByMeaning;
  const autoUpdateEnabled =
    parseBooleanSetting(rawSettings?.autoUpdateEnabled) ??
    CLAUDE_MEM_LEAN_DEFAULTS.autoUpdateEnabled;
  const redactEnabled =
    parseBooleanSetting(rawSettings?.redactEnabled) ??
    parseBooleanSetting(rawSettingsEnv?.CLAUDE_MEM_REDACT_ENABLED) ??
    CLAUDE_MEM_LEAN_DEFAULTS.redactEnabled;
  const rulesInjectMode: ClaudeMemRulesInjectMode =
    parseRulesInjectMode(rawSettings?.rulesInjectMode) ??
    parseRulesInjectMode(rawSettingsEnv?.CLAUDE_MEM_RULES_INJECT_MODE) ??
    CLAUDE_MEM_LEAN_DEFAULTS.rulesInjectMode;
  const toolUsesSearchEnabled =
    parseBooleanSetting(rawSettings?.toolUsesSearchEnabled) ??
    parseBooleanSetting(rawSettings?.CLAUDE_MEM_TOOL_USES_SEARCH_ENABLED) ??
    parseBooleanSetting(rawSettingsEnv?.CLAUDE_MEM_TOOL_USES_SEARCH_ENABLED) ??
    CLAUDE_MEM_LEAN_DEFAULTS.toolUsesSearchEnabled;
  const toolUsesRetentionDays =
    asNonNegativeInteger(rawSettings?.toolUsesRetentionDays) ??
    asNonNegativeInteger(rawSettings?.CLAUDE_MEM_TOOL_USES_RETENTION_DAYS) ??
    asNonNegativeInteger(rawSettingsEnv?.CLAUDE_MEM_TOOL_USES_RETENTION_DAYS) ??
    CLAUDE_MEM_LEAN_DEFAULTS.toolUsesRetentionDays;
  const observationRetentionDays =
    asNonNegativeInteger(rawSettings?.observationRetentionDays) ??
    CLAUDE_MEM_LEAN_DEFAULTS.observationRetentionDays;
  const maxObservationsPerProject =
    asNonNegativeInteger(rawSettings?.maxObservationsPerProject) ??
    CLAUDE_MEM_LEAN_DEFAULTS.maxObservationsPerProject;
  const observerProviderId = asNonEmptyString(
    rawSettings?.providerId ?? rawSettings?.observerProviderId,
  );
  const observerModelId = asNonEmptyString(rawSettings?.modelId ?? rawSettings?.observerModelId);
  const observerModelLabel = asNonEmptyString(rawSettings?.observerModelLabel);
  const apiBaseUrl = asNonEmptyString(
    rawSettings?.apiBaseUrl ?? rawSettings?.baseUrl ?? rawSettingsEnv?.ANTHROPIC_BASE_URL,
  );
  const configured = Boolean(rawSettings && observerProviderId && observerModelId && apiBaseUrl);
  const enabled = rawSettings ? rawSettings.enabled !== false : true;
  return {
    searchByMeaning,
    autoUpdateEnabled,
    redactEnabled,
    rulesInjectMode,
    toolUsesSearchEnabled,
    toolUsesRetentionDays,
    observationRetentionDays,
    maxObservationsPerProject,
    configured,
    enabled,
    ...(observerProviderId ? { observerProviderId } : {}),
    ...(observerModelId ? { observerModelId } : {}),
    ...(observerModelLabel ? { observerModelLabel } : {}),
    ...(apiBaseUrl ? { apiBaseUrl } : {}),
  };
}

export function buildClaudeMemWorkerEnv(input: {
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly rawSettings: Record<string, unknown>;
  readonly dataDir: string;
  readonly port: number;
}): NodeJS.ProcessEnv {
  const settingsEnv = asRecord(input.rawSettings.env);
  return {
    ...input.baseEnv,
    ...(settingsEnv
      ? Object.fromEntries(
          Object.entries(settingsEnv).filter(([, value]) => typeof value === "string") as Array<
            [string, string]
          >,
        )
      : {}),
    CLAUDE_MEM_DATA_DIR: input.dataDir,
    CLAUDE_MEM_WORKER_PORT: String(input.port),
  };
}

export function composeClaudeMemStatus(input: {
  readonly bun: { readonly installed: boolean; readonly path?: string };
  readonly plugin: { readonly installed: boolean; readonly path?: string };
  readonly bunVersion?: string;
  readonly installedPluginVersion?: string;
  readonly platform: NodeJS.Platform;
  readonly summary: ClaudeMemRawSettingsSummary;
  readonly settingsPath: string;
  readonly databasePath: string;
  readonly endpointPid: number | null;
  readonly endpointPreferredPort?: number;
  readonly pidAlive: boolean;
  readonly health: ClaudeMemHealth;
  readonly credentialsValid?: boolean;
  readonly observationCount: number;
  readonly databaseSizeBytes?: number;
  readonly cachedUpdate?: {
    readonly checkedAt: string;
    readonly latestVersion?: string;
    readonly error?: string;
  };
}): ClaudeMemStatus {
  const { bun, plugin, summary, health, credentialsValid } = input;
  const bunLeakWarning = isWindowsBunLeakVersion(input.bunVersion, input.platform);
  const workerRunning = health.healthy || input.pidAlive;
  const workerPort = health.healthy ? health.port : (input.endpointPreferredPort ?? null);
  const view = resolveClaudeMemStatusViewState({
    bunInstalled: bun.installed,
    pluginInstalled: plugin.installed,
    configured: summary.configured,
    enabled: summary.enabled,
    workerHealthy: health.healthy,
    ...(credentialsValid !== undefined ? { credentialsValid } : {}),
  });
  let degradedReason = view.degradedReason;
  if (summary.configured && summary.enabled !== false && credentialsValid === false) {
    degradedReason = "observer_credentials_invalid";
  } else if (summary.configured && summary.enabled !== false && !health.healthy) {
    degradedReason = "worker_unreachable";
  }
  const pluginVersion = input.installedPluginVersion ?? health.version;
  const updateEval = input.cachedUpdate?.latestVersion
    ? evaluateClaudeMemPluginUpdate(pluginVersion, input.cachedUpdate.latestVersion)
    : undefined;
  const missingDependencies: string[] = [];
  if (!bun.installed) missingDependencies.push("bun");
  if (!plugin.installed) missingDependencies.push("claude-mem");
  if (!summary.configured) missingDependencies.push("observer-model");
  return {
    bunInstalled: bun.installed,
    pluginInstalled: plugin.installed,
    configured: summary.configured,
    workerRunning,
    workerPort,
    workerHealthy: health.healthy,
    viewState: view.viewState,
    ...(degradedReason ? { degradedReason } : {}),
    ...(bun.path ? { bunPath: bun.path } : {}),
    ...(plugin.path ? { pluginRoot: plugin.path } : {}),
    settingsPath: input.settingsPath,
    databasePath: input.databasePath,
    workerPid: input.endpointPid,
    enabled: summary.enabled,
    ...(summary.observerProviderId ? { observerProviderId: summary.observerProviderId } : {}),
    ...(summary.observerModelId ? { observerModelId: summary.observerModelId } : {}),
    ...(summary.observerModelLabel ? { observerModelLabel: summary.observerModelLabel } : {}),
    ...(summary.apiBaseUrl ? { apiBaseUrl: summary.apiBaseUrl } : {}),
    ...(input.bunVersion ? { bunVersion: input.bunVersion } : {}),
    bunLeakWarning,
    ...(pluginVersion ? { pluginVersion } : {}),
    ...(input.cachedUpdate?.latestVersion
      ? { latestPluginVersion: input.cachedUpdate.latestVersion }
      : {}),
    ...(updateEval ? { pluginUpdateAvailable: updateEval.updateAvailable } : {}),
    ...(updateEval ? { pluginUpdateMajor: updateEval.isMajorUpgrade } : {}),
    ...(input.cachedUpdate?.checkedAt
      ? { pluginUpdateCheckedAt: input.cachedUpdate.checkedAt }
      : {}),
    ...(input.cachedUpdate?.error ? { pluginUpdateError: input.cachedUpdate.error } : {}),
    searchByMeaning: summary.searchByMeaning,
    autoUpdateEnabled: summary.autoUpdateEnabled,
    redactEnabled: summary.redactEnabled,
    rulesInjectMode: summary.rulesInjectMode,
    toolUsesSearchEnabled: summary.toolUsesSearchEnabled,
    toolUsesRetentionDays: summary.toolUsesRetentionDays,
    observationRetentionDays: summary.observationRetentionDays,
    maxObservationsPerProject: summary.maxObservationsPerProject,
    ...(input.databaseSizeBytes !== undefined
      ? { databaseSizeBytes: input.databaseSizeBytes }
      : {}),
    observationCount: input.observationCount,
    ...(missingDependencies.length > 0 ? { missingDependencies } : {}),
    ...(credentialsValid !== undefined ? { credentialsValid } : {}),
  };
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
      existing?.apiBaseUrl ?? existing?.baseUrl ?? asRecord(existing?.env)?.ANTHROPIC_BASE_URL,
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
        Object.entries(existingEnv).filter(([, value]) => typeof value === "string"),
      ) as Record<string, string>)
    : {};
  const searchByMeaning =
    settingsInput.searchByMeaning ??
    (typeof existing?.searchByMeaning === "boolean" ? existing.searchByMeaning : undefined) ??
    parseBooleanSetting(existing?.CLAUDE_MEM_SEARCH_BY_MEANING) ??
    parseBooleanSetting(existingEnvStrings.CLAUDE_MEM_SEARCH_BY_MEANING) ??
    CLAUDE_MEM_LEAN_DEFAULTS.searchByMeaning;
  const autoUpdateEnabled =
    settingsInput.autoUpdateEnabled ??
    (typeof existing?.autoUpdateEnabled === "boolean" ? existing.autoUpdateEnabled : undefined) ??
    CLAUDE_MEM_LEAN_DEFAULTS.autoUpdateEnabled;
  const toolUsesSearchEnabled =
    settingsInput.toolUsesSearchEnabled ??
    (typeof existing?.toolUsesSearchEnabled === "boolean"
      ? existing.toolUsesSearchEnabled
      : undefined) ??
    parseBooleanSetting(existing?.CLAUDE_MEM_TOOL_USES_SEARCH_ENABLED) ??
    parseBooleanSetting(existingEnvStrings.CLAUDE_MEM_TOOL_USES_SEARCH_ENABLED) ??
    CLAUDE_MEM_LEAN_DEFAULTS.toolUsesSearchEnabled;
  const toolUsesRetentionDays =
    asNonNegativeInteger(settingsInput.toolUsesRetentionDays) ??
    asNonNegativeInteger(existing?.toolUsesRetentionDays) ??
    asNonNegativeInteger(existing?.CLAUDE_MEM_TOOL_USES_RETENTION_DAYS) ??
    asNonNegativeInteger(existingEnvStrings.CLAUDE_MEM_TOOL_USES_RETENTION_DAYS) ??
    CLAUDE_MEM_LEAN_DEFAULTS.toolUsesRetentionDays;
  const observationRetentionDays =
    asNonNegativeInteger(settingsInput.observationRetentionDays) ??
    asNonNegativeInteger(existing?.observationRetentionDays) ??
    CLAUDE_MEM_LEAN_DEFAULTS.observationRetentionDays;
  const maxObservationsPerProject =
    asNonNegativeInteger(settingsInput.maxObservationsPerProject) ??
    asNonNegativeInteger(existing?.maxObservationsPerProject) ??
    CLAUDE_MEM_LEAN_DEFAULTS.maxObservationsPerProject;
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
      CLAUDE_MEM_DEFAULT_IDLE_SLEEP_EXIT_SEC);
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
    CLAUDE_MEM_TOOL_USES_RETENTION_DAYS: String(toolUsesRetentionDays),
    CLAUDE_MEM_SKIP_SUBAGENT_OBSERVATIONS: "true",
    CLAUDE_MEM_SKIP_READ_ONLY_TOOLS: String(skipReadOnlyTools),
    ...(skipReadOnlyTools ? { CLAUDE_MEM_SKIP_TOOLS: CLAUDE_MEM_READ_ONLY_SKIP_TOOLS } : {}),
    CLAUDE_MEM_CONTEXT_OBSERVATIONS: String(CLAUDE_MEM_LEAN_DEFAULTS.contextObservations),
    CLAUDE_MEM_SEARCH_BY_MEANING: String(searchByMeaning),
    CLAUDE_MEM_REDACT_ENABLED: String(redactEnabled),
    CLAUDE_MEM_REDACT_GENERIC_ENABLED: String(redactEnabled),
    CLAUDE_MEM_RULES_INJECT_MODE: rulesInjectMode,
    CLAUDE_MEM_WORK_STATE_ENABLED: "false",
    CLAUDE_MEM_DISABLE_TODO_HIJACK: String(disableTodoHijack),
    CLAUDE_MEM_DISABLE_TODO_TOOLS: String(disableTodoHijack),
    CLAUDE_MEM_WELCOME_HINT_ENABLED: "false",
    CLAUDE_MEM_SEMANTIC_INJECT: "false",
    CLAUDE_MEM_TOOL_USES_SEARCH_ENABLED: String(toolUsesSearchEnabled),
    CLAUDE_MEM_COMPACTION_NOTE_ENABLED: "false",
    CLAUDE_MEM_FOLDER_CLAUDEMD_ENABLED: "false",
    CLAUDE_MEM_AUTO_UPDATE: "false",
    CLAUDE_MEM_MODEL: modelId,
    CLAUDE_MEM_PROVIDER_ID: providerId,
    CLAUDE_MEM_PROVIDER: claudeMemProvider,
    ...(claudeMemProvider === "openai-compatible"
      ? {
          // 同步写入顶层与 env，兼容 claude-mem 17.x 扁平 settings.json 读取与进程环境变量读取。
          CLAUDE_MEM_OPENAI_COMPAT_BASE_URL: apiBaseUrl,
          CLAUDE_MEM_OPENAI_COMPAT_API_KEY: apiKey,
          CLAUDE_MEM_OPENAI_COMPAT_MODEL: modelId,
        }
      : {}),
  };
  const env: Record<string, string> = {
    ...existingEnvStrings,
    ...claudeMemSettingsKeys,
    ANTHROPIC_BASE_URL: apiBaseUrl,
    ANTHROPIC_API_KEY: apiKey,
    ...(resolved?.headers && Object.keys(resolved.headers).length > 0
      ? { CLAUDE_MEM_PROVIDER_HEADERS: JSON.stringify(resolved.headers) }
      : {}),
  };
  delete env.CLAUDE_MEM_CHROMA_ENABLED;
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
    searchByMeaning,
    autoUpdateEnabled,
    toolUsesSearchEnabled,
    toolUsesRetentionDays,
    observationRetentionDays,
    maxObservationsPerProject,
    skipReadOnlyTools,
    idleSleepEnabled,
    idleExitSec,
    idleSleepPolicyVersion: 2,
    disableTodoHijack,
    redactEnabled,
    rulesInjectMode,
    runtime: "bun",
    storage: "sqlite-fts5",
    workerPort,
    env,
  };
  delete next.chromaEnabled;
  delete next.CLAUDE_MEM_CHROMA_ENABLED;
  if (!skipReadOnlyTools) {
    delete next.CLAUDE_MEM_SKIP_TOOLS;
  }
  if (claudeMemProvider !== "openai-compatible") {
    delete next.CLAUDE_MEM_OPENAI_COMPAT_BASE_URL;
    delete next.CLAUDE_MEM_OPENAI_COMPAT_API_KEY;
    delete next.CLAUDE_MEM_OPENAI_COMPAT_MODEL;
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
  const zcodeHome = resolveZcodeHome(input.homeDir, { env: input.env });
  const nativeConfigPath = join(zcodeHome, "cli", "config.json");
  const nativeRaw = await readJsonFileIfPresent(nativeConfigPath);
  if (nativeRaw) {
    const hooksChanged = removeClaudeMemNativeHooksFromConfig(nativeRaw);
    const mcpChanged = removeClaudeMemNativeMcpServersFromConfig(nativeRaw);
    if (hooksChanged || mcpChanged) {
      await atomicWritePrivateTextFile(nativeConfigPath, `${JSON.stringify(nativeRaw, null, 2)}\n`);
    }
  }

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
        if (hooksJson && removeClaudeMemHookGroupFromJson(hooksJson)) {
          await atomicWritePrivateTextFile(hooksPath, `${JSON.stringify(hooksJson, null, 2)}\n`);
        }
      }
      for (const mcpPath of [
        join(profileDir, "config", "mcp.json"),
        join(profileDir, "config", "mcp_config.json"),
      ]) {
        const mcpJson = await readJsonFileIfPresent(mcpPath);
        if (mcpJson && removeClaudeMemMcpServersFromMcpConfig(mcpJson)) {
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
