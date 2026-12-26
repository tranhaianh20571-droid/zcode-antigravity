/**
 * Shared contracts for the unified `claude-mem` memory backend.
 *
 * These types are intentionally browser-safe so the Host service, CLI adapter
 * sync bridge and Settings UI all speak the same vocabulary without importing
 * Node-only modules.
 */

export type ClaudeMemRulesInjectMode = "file" | "smart";

export const CLAUDE_MEM_SETTINGS_DIRNAME = ".zcode/claude-mem";
export const CLAUDE_MEM_ZCODE_DATA_SUBDIR = "claude-mem";
export const CLAUDE_MEM_SETTINGS_FILENAME = "settings.json";
export const CLAUDE_MEM_DATABASE_FILENAME = "claude-mem.db";
export const CLAUDE_MEM_WORKER_PID_FILENAME = "worker.pid";
export const CLAUDE_MEM_WORKER_PORT_FILENAME = "worker.port";
export const CLAUDE_MEM_DEFAULT_WORKER_PORT = 37877;
export const CLAUDE_MEM_MIN_SAFE_BUN_VERSION_WINDOWS = "1.4.5";
export const CLAUDE_MEM_MIN_VERSION = "17.5.0";
export const CLAUDE_MEM_NPM_PACKAGE_NAME = "claude-mem";
export const CLAUDE_MEM_UPDATE_CHECK_TTL_MS = 24 * 60 * 60 * 1000;
export const CLAUDE_MEM_HOOK_GROUP_NAME = "claude-mem";
export const CLAUDE_MEM_MCP_SERVER_NAME = "claude-mem";
export const CLAUDE_MEM_MANAGED_PLUGIN_DIRNAME = "claude-mem";

export const CLAUDE_MEM_DEFAULT_IDLE_SLEEP_EXIT_SEC = 900;

export const CLAUDE_MEM_LEAN_DEFAULTS = {
  mode: "code--zh",
  searchByMeaning: true,
  redactEnabled: false,
  rulesInjectMode: "file" as ClaudeMemRulesInjectMode,
  includeAllSources: true,
  idleSleepEnabled: false,
  idleExitSec: 0,
  dedupEnabled: true,
  reinforceAlpha: "0.5",
  toolUsesRetentionDays: 7,
  observationRetentionDays: 90,
  maxObservationsPerProject: 1500,
  skipReadOnlyTools: true,
  skipSubagentObservations: true,
  contextObservations: 50,
  disableTodoHijack: true,
  workStateEnabled: false,
  welcomeHintEnabled: false,
  semanticInjectEnabled: false,
  toolUsesSearchEnabled: false,
  compactionNoteEnabled: false,
  folderClaudeMdEnabled: false,
  /** Zeno 托管层自动更新开关（默认开启，仅静默追同主版本）；写入插件 env 的 CLAUDE_MEM_AUTO_UPDATE 始终保持 false。 */
  autoUpdateEnabled: true,
} as const;

const SEMVER_PATTERN = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u;

export interface ParsedClaudeMemSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease?: string;
}

export function parseClaudeMemSemver(version: string | undefined): ParsedClaudeMemSemver | null {
  if (typeof version !== "string") return null;
  const match = SEMVER_PATTERN.exec(version.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) {
    return null;
  }
  return {
    major,
    minor,
    patch,
    ...(match[4] ? { prerelease: match[4] } : {}),
  };
}

/** 返回 -1 / 0 / 1，任一版本号无效时返回 null。 */
export function compareClaudeMemSemver(
  left: string | undefined,
  right: string | undefined,
): -1 | 0 | 1 | null {
  const a = parseClaudeMemSemver(left);
  const b = parseClaudeMemSemver(right);
  if (!a || !b) return null;
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  if (a.prerelease === b.prerelease) return 0;
  if (!a.prerelease) return 1;
  if (!b.prerelease) return -1;
  return a.prerelease < b.prerelease ? -1 : 1;
}

export function evaluateClaudeMemPluginUpdate(
  currentVersion: string | undefined,
  latestVersion: string | undefined,
): {
  readonly updateAvailable: boolean;
  readonly isMajorUpgrade: boolean;
  readonly canAutoUpdate: boolean;
} {
  const current = parseClaudeMemSemver(currentVersion);
  const latest = parseClaudeMemSemver(latestVersion);
  if (!current || !latest) {
    return { updateAvailable: false, isMajorUpgrade: false, canAutoUpdate: false };
  }
  const compared = compareClaudeMemSemver(currentVersion, latestVersion);
  if (compared === null || compared >= 0) {
    return { updateAvailable: false, isMajorUpgrade: false, canAutoUpdate: false };
  }
  const isMajorUpgrade = latest.major > current.major;
  return {
    updateAvailable: true,
    isMajorUpgrade,
    canAutoUpdate: !isMajorUpgrade,
  };
}

/**
 * Windows Bun `< 1.4.5` has a known native memory leak when running the
 * long-lived claude-mem worker. Returns true only for win32 + semver `< 1.4.5`.
 */
export function isWindowsBunLeakVersion(bunVersion: string | undefined, platform: string): boolean {
  if (platform !== "win32") return false;
  const compared = compareClaudeMemSemver(bunVersion, CLAUDE_MEM_MIN_SAFE_BUN_VERSION_WINDOWS);
  return compared !== null && compared < 0;
}

export type ClaudeMemViewState = "unconfigured" | "ready" | "degraded";

export interface ClaudeMemStatus {
  readonly bunInstalled: boolean;
  readonly pluginInstalled: boolean;
  readonly configured: boolean;
  readonly workerRunning: boolean;
  readonly workerPort: number | null;
  readonly workerHealthy: boolean;
  readonly viewState: ClaudeMemViewState;
  readonly degradedReason?: string;
  readonly bunPath?: string;
  readonly pluginRoot?: string;
  readonly settingsPath?: string;
  readonly databasePath?: string;
  readonly workerPid?: number | null;
  readonly enabled?: boolean;
  readonly observerProviderId?: string;
  readonly observerModelId?: string;
  readonly observerModelLabel?: string;
  readonly apiBaseUrl?: string;
  readonly searchByMeaning?: boolean;
  readonly redactEnabled?: boolean;
  readonly rulesInjectMode?: ClaudeMemRulesInjectMode;
  readonly autoUpdateEnabled?: boolean;
  readonly toolUsesSearchEnabled?: boolean;
  readonly toolUsesRetentionDays?: number;
  readonly observationRetentionDays?: number;
  readonly maxObservationsPerProject?: number;
  readonly databaseSizeBytes?: number;
  readonly pluginVersion?: string;
  readonly latestPluginVersion?: string;
  readonly pluginUpdateAvailable?: boolean;
  readonly pluginUpdateMajor?: boolean;
  readonly pluginUpdateCheckedAt?: string;
  readonly pluginUpdateError?: string;
  readonly bunVersion?: string;
  readonly bunLeakWarning?: boolean;
  readonly observationCount?: number;
  readonly missingDependencies?: readonly string[];
  readonly credentialsValid?: boolean;
}

export interface ClaudeMemPluginUpdateCheckResult {
  readonly currentVersion?: string;
  readonly latestVersion?: string;
  readonly updateAvailable: boolean;
  readonly isMajorUpgrade: boolean;
  readonly canAutoUpdate: boolean;
  readonly checkedAt: string;
  readonly error?: string;
}

export interface ClaudeMemStorageMaintenanceResult {
  readonly deletedObservations: number;
  /** 按项目清空时一并删除的 user_prompts 条数（additive，旧结果缺省视为 0）。 */
  readonly deletedPrompts?: number;
  /** 按项目清空时一并删除的 session_summaries 条数（additive，旧结果缺省视为 0）。 */
  readonly deletedSummaries?: number;
  readonly deletedToolUses: number;
  readonly vacuumed: boolean;
  readonly bytesBefore: number;
  readonly bytesAfter: number;
  readonly reclaimedBytes: number;
  readonly project?: string;
}

export interface ClaudeMemHealth {
  readonly healthy: boolean;
  readonly port: number | null;
  readonly status?: string;
  readonly version?: string;
  readonly error?: string;
}

export type ClaudeMemDiagnosticStatus = "pass" | "warn" | "fail";

export type ClaudeMemDiagnosticCheckId =
  | "config"
  | "worker"
  | "storage_roundtrip"
  | "observer_model";

export interface ClaudeMemDiagnosticCheck {
  readonly id: ClaudeMemDiagnosticCheckId;
  readonly status: ClaudeMemDiagnosticStatus;
  readonly durationMs: number;
  readonly detail?: string;
  readonly error?: string;
}

export interface ClaudeMemDiagnosticsResult {
  readonly ok: boolean;
  readonly checkedAt: string;
  readonly durationMs: number;
  readonly checks: readonly ClaudeMemDiagnosticCheck[];
}

export interface ClaudeMemProjectSummary {
  readonly project: string;
  readonly name?: string;
  readonly observationCount: number;
  readonly promptCount?: number;
  readonly summaryCount?: number;
  /** 三表总条数（observations + user_prompts + session_summaries）；旧结构缺省回退 observationCount。 */
  readonly totalCount?: number;
  readonly updatedAt?: number;
}

/** 统一三表浏览的记录种类：observations / user_prompts / session_summaries。 */
export type ClaudeMemRecordKind = "observation" | "prompt" | "summary";

/**
 * claude-mem 常见分类的约定展示顺序（本地化名称由 UI 映射）；
 * 未知 type 仍按原名兜底展示，不在此处做白名单裁剪。
 */
export const CLAUDE_MEM_KNOWN_OBSERVATION_TYPES = [
  "discovery",
  "bugfix",
  "change",
  "feature",
  "decision",
  "refactor",
] as const;

/** 按 recordKind 精准单条读取/删除的可选参数；缺省 "observation" 保持向后兼容。 */
export interface ClaudeMemObservationLookupOptions {
  readonly recordKind?: ClaudeMemRecordKind;
}

export interface ClaudeMemObservation {
  readonly id: string;
  readonly project?: string;
  readonly type?: string;
  /** 记录所在表种类，缺省视为 "observation"（兼容旧结构）。 */
  readonly recordKind?: ClaudeMemRecordKind;
  readonly title?: string;
  readonly subtitle?: string;
  readonly text: string;
  readonly content?: string;
  readonly narrative?: string;
  readonly facts?: string;
  readonly concepts?: string;
  readonly filesRead?: readonly string[];
  readonly filesModified?: readonly string[];
  readonly createdAt?: number;
  readonly updatedAt?: number;
  readonly metadata?: Record<string, unknown>;
  readonly [key: string]: unknown;
}

export interface ClaudeMemSearchInput {
  readonly project?: string;
  readonly query?: string;
  readonly limit?: number;
  readonly offset?: number;
  /** 类型筛选：undefined / "all" 表示全部；"prompt" 筛 user_prompts；"summary" 筛 session_summaries；其余按 observations.type 大小写不敏感匹配。 */
  readonly type?: string;
}

export interface ClaudeMemSearchResult {
  readonly observations: readonly ClaudeMemObservation[];
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
  /** 按当前 project + query 条件统计的各类型完整条数（不受当前选中的 type 折叠）。 */
  readonly typeCounts?: Readonly<Record<string, number>>;
  /** 按当前 project + query 条件统计的全部类型总条数。 */
  readonly allTypesTotal?: number;
}

export interface ClaudeMemSettingsFile {
  readonly enabled: boolean;
  readonly providerId: string;
  readonly modelId: string;
  readonly apiBaseUrl: string;
  readonly apiKey: string;
  readonly apiFormat?: string;
  readonly observerProviderId?: string;
  readonly observerModelId?: string;
  readonly observerModelLabel?: string;
  readonly searchByMeaning?: boolean;
  readonly redactEnabled?: boolean;
  readonly rulesInjectMode?: ClaudeMemRulesInjectMode;
  readonly autoUpdateEnabled?: boolean;
  readonly toolUsesSearchEnabled?: boolean;
  readonly toolUsesRetentionDays?: number;
  readonly observationRetentionDays?: number;
  readonly maxObservationsPerProject?: number;
  readonly bunVersion?: string;
  readonly bunLeakWarning?: boolean;
  readonly skipReadOnlyTools: boolean;
  readonly idleSleepEnabled: boolean;
  readonly disableTodoHijack: boolean;
  readonly runtime?: "bun" | string;
  readonly storage?: "sqlite-fts5" | string;
  readonly workerPort?: number;
  readonly env?: Readonly<Record<string, string>>;
}

export interface ClaudeMemInstallInput {
  readonly providerId: string;
  readonly modelId: string;
  readonly searchByMeaning?: boolean;
  readonly redactEnabled?: boolean;
  readonly rulesInjectMode?: ClaudeMemRulesInjectMode;
  readonly autoUpdateEnabled?: boolean;
  readonly toolUsesSearchEnabled?: boolean;
  readonly toolUsesRetentionDays?: number;
  readonly observationRetentionDays?: number;
  readonly maxObservationsPerProject?: number;
  readonly bunVersion?: string;
  readonly bunLeakWarning?: boolean;
  readonly skipReadOnlyTools?: boolean;
  readonly idleSleepEnabled?: boolean;
  readonly disableTodoHijack?: boolean;
  readonly workerPort?: number;
}

export interface ClaudeMemSettingsPatch {
  readonly providerId?: string;
  readonly modelId?: string;
  readonly searchByMeaning?: boolean;
  readonly redactEnabled?: boolean;
  readonly rulesInjectMode?: ClaudeMemRulesInjectMode;
  readonly autoUpdateEnabled?: boolean;
  readonly toolUsesSearchEnabled?: boolean;
  readonly toolUsesRetentionDays?: number;
  readonly observationRetentionDays?: number;
  readonly maxObservationsPerProject?: number;
  readonly bunVersion?: string;
  readonly bunLeakWarning?: boolean;
  readonly skipReadOnlyTools?: boolean;
  readonly idleSleepEnabled?: boolean;
  readonly idleExitSec?: number;
  readonly disableTodoHijack?: boolean;
  readonly workerPort?: number;
  readonly enabled?: boolean;
}

export interface ClaudeMemResolvedModel {
  readonly providerId: string;
  readonly modelId: string;
  readonly apiBaseUrl: string;
  readonly apiKey: string;
  readonly apiFormat?: string;
  readonly label?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface ClaudeMemCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface ResolveEffectiveNativeMemoryInput {
  readonly memoryEnabled: boolean;
  readonly claudeMemEnabled?: boolean;
}

/**
 * Native ZCode memory extraction must never run in parallel with the unified
 * `claude-mem` backend: enabling `claude-mem` always wins and disables native
 * extraction even if a stale `memoryEnabled: true` remains persisted.
 */
export function resolveEffectiveNativeMemoryEnabled(
  input: ResolveEffectiveNativeMemoryInput,
): boolean {
  if (input.claudeMemEnabled === true) return false;
  return input.memoryEnabled === true;
}

export function resolveClaudeMemStatusViewState(input: {
  readonly bunInstalled: boolean;
  readonly pluginInstalled: boolean;
  readonly configured: boolean;
  readonly enabled?: boolean;
  readonly workerHealthy: boolean;
  readonly credentialsValid?: boolean;
}): { readonly viewState: ClaudeMemViewState; readonly degradedReason?: string } {
  const observerReady = input.configured;
  if (!input.bunInstalled || !input.pluginInstalled || !observerReady) {
    return { viewState: "unconfigured" };
  }
  if (input.enabled === false) {
    return { viewState: "ready" };
  }
  if (input.credentialsValid === false) {
    return { viewState: "degraded", degradedReason: "observer_credentials_invalid" };
  }
  if (!input.workerHealthy) {
    return { viewState: "degraded", degradedReason: "worker_unreachable" };
  }
  return { viewState: "ready" };
}
