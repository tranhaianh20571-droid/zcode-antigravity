import { CLAUDE_MEM_DEFAULT_WORKER_PORT, CLAUDE_MEM_KNOWN_OBSERVATION_TYPES } from "@zcode/shared";
import type {
  ClaudeMemObservation,
  ClaudeMemProjectSummary,
  ClaudeMemRecordKind,
  ClaudeMemRulesInjectMode,
  ClaudeMemSettingsPatch,
  ClaudeMemStatus,
} from "@zcode/shared";

export const CLAUDE_MEM_ANTIGRAVITY_ACP_API_TYPE = "antigravity-acp";
export const CLAUDE_MEM_ANTIGRAVITY_PROVIDER_ID_PREFIX = "antigravity-profile-";

export const CLAUDE_MEM_MEMORY_PAGE_SIZE = 20;
export const CLAUDE_MEM_RETENTION_DAY_OPTIONS = [30, 60, 90, 180, 365, 0] as const;
export const CLAUDE_MEM_MAX_PER_PROJECT_OPTIONS = [500, 1000, 1500, 3000, 5000, 0] as const;
export const CLAUDE_MEM_TOOL_USES_RETENTION_DAY_OPTIONS = [3, 7, 14, 30, 0] as const;

export interface ClaudeMemModelOption {
  readonly providerId: string;
  readonly modelId: string;
  readonly providerLabel?: string;
  readonly modelLabel?: string;
  readonly label?: string;
  readonly providerName?: string;
  readonly modelName?: string;
  /** Provider API type from ProviderSettingsView (used to exclude Antigravity ACP accounts). */
  readonly apiType?: string;
}

export interface ClaudeMemModelSelection {
  readonly providerId: string;
  readonly modelId: string;
}

export function encodeClaudeMemModelValue(selection: ClaudeMemModelSelection): string {
  return `${selection.providerId}::${selection.modelId}`;
}

export function decodeClaudeMemModelValue(
  value: string | null | undefined,
): ClaudeMemModelSelection | null {
  if (!value) return null;
  const separator = value.indexOf("::");
  if (separator <= 0) return null;
  const providerId = value.slice(0, separator).trim();
  const modelId = value.slice(separator + 2).trim();
  if (!providerId || !modelId) return null;
  return { providerId, modelId };
}

export function getClaudeMemModelOptionValue(option: ClaudeMemModelOption): string {
  return encodeClaudeMemModelValue(option);
}

export function getClaudeMemModelOptionLabel(option: ClaudeMemModelOption): string {
  const provider = option.providerLabel ?? option.providerName ?? option.providerId;
  const model = option.modelLabel ?? option.modelName ?? option.modelId;
  return `${provider} / ${model}`;
}

/**
 * Antigravity ACP accounts must never be offered as the claude-mem observer
 * model: their OAuth credentials/entitlements are not valid for background
 * summarization. Keep the guard in shared UI option helpers so onboarding and
 * the settings drawer filter identically even when fed raw provider views.
 */
export function isAntigravityAcpClaudeMemProvider(providerId: string, apiType?: string): boolean {
  const normalizedApiType = apiType?.trim().toLowerCase();
  if (normalizedApiType === CLAUDE_MEM_ANTIGRAVITY_ACP_API_TYPE) return true;
  const normalizedProviderId = providerId.trim().toLowerCase();
  return (
    normalizedProviderId.includes(CLAUDE_MEM_ANTIGRAVITY_ACP_API_TYPE) ||
    normalizedProviderId.startsWith(CLAUDE_MEM_ANTIGRAVITY_PROVIDER_ID_PREFIX)
  );
}

export function isAntigravityAcpClaudeMemModelOption(option: ClaudeMemModelOption): boolean {
  return isAntigravityAcpClaudeMemProvider(option.providerId, option.apiType);
}

export function filterClaudeMemModelOptions(
  options: readonly ClaudeMemModelOption[],
): ClaudeMemModelOption[] {
  return options.filter((option) => !isAntigravityAcpClaudeMemModelOption(option));
}

export interface ClaudeMemDrawerToggles {
  readonly searchByMeaning: boolean;
  readonly redactEnabled: boolean;
  readonly rulesInjectMode: ClaudeMemRulesInjectMode;
  readonly autoUpdateEnabled: boolean;
  readonly toolUsesSearchEnabled: boolean;
}

export function resolveClaudeMemDrawerToggles(
  status?: Partial<ClaudeMemStatus> | null,
): ClaudeMemDrawerToggles {
  return {
    // 新版 claude-mem 内置本地多语言语义检索与 Zeno 托管自动更新均默认开启，仅在显式关闭时为 false。
    searchByMeaning: status?.searchByMeaning !== false,
    redactEnabled: status?.redactEnabled === true,
    rulesInjectMode: status?.rulesInjectMode === "smart" ? "smart" : "file",
    autoUpdateEnabled: status?.autoUpdateEnabled !== false,
    toolUsesSearchEnabled: status?.toolUsesSearchEnabled === true,
  };
}

export function buildClaudeMemSearchByMeaningPatch(enabled: boolean): ClaudeMemSettingsPatch {
  return { searchByMeaning: enabled };
}

export function buildClaudeMemAutoUpdatePatch(enabled: boolean): ClaudeMemSettingsPatch {
  return { autoUpdateEnabled: enabled };
}

export function buildClaudeMemToolUsesSearchPatch(enabled: boolean): ClaudeMemSettingsPatch {
  return { toolUsesSearchEnabled: enabled };
}

export function buildClaudeMemRedactPatch(enabled: boolean): ClaudeMemSettingsPatch {
  return { redactEnabled: enabled };
}

export function buildClaudeMemRulesInjectPatch(enabled: boolean): ClaudeMemSettingsPatch {
  return { rulesInjectMode: enabled ? "smart" : "file" };
}

export function resolveClaudeMemDashboardUrl(workerPort?: number | null): string {
  return `http://127.0.0.1:${workerPort ?? CLAUDE_MEM_DEFAULT_WORKER_PORT}`;
}

export type ClaudeMemDrawerToggleKind =
  | "searchByMeaning"
  | "redactEnabled"
  | "rulesInjectMode"
  | "autoUpdateEnabled"
  | "toolUsesSearchEnabled";

export function buildClaudeMemDrawerTogglePatch(
  kind: ClaudeMemDrawerToggleKind,
  enabled: boolean,
): ClaudeMemSettingsPatch {
  if (kind === "searchByMeaning") return buildClaudeMemSearchByMeaningPatch(enabled);
  if (kind === "autoUpdateEnabled") return buildClaudeMemAutoUpdatePatch(enabled);
  if (kind === "toolUsesSearchEnabled") return buildClaudeMemToolUsesSearchPatch(enabled);
  if (kind === "redactEnabled") return buildClaudeMemRedactPatch(enabled);
  return buildClaudeMemRulesInjectPatch(enabled);
}

export function formatClaudeMemBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

/**
 * 统一抽屉开关落盘路径：先通过 Host updateClaudeMemSettings 持久化对应 patch，
 * 再刷新状态快照，确保 UI 展示与隔离 settings.json 一致。
 */
export async function persistClaudeMemDrawerToggle(params: {
  readonly memoryService: {
    updateClaudeMemSettings?: (patch: ClaudeMemSettingsPatch) => Promise<ClaudeMemStatus>;
  };
  readonly kind: ClaudeMemDrawerToggleKind;
  readonly enabled: boolean;
  readonly refreshStatus: () => Promise<void>;
}): Promise<void> {
  await params.memoryService.updateClaudeMemSettings?.(
    buildClaudeMemDrawerTogglePatch(params.kind, params.enabled),
  );
  await params.refreshStatus();
}

export function readClaudeMemErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function formatClaudeMemObservationTime(timestamp: number | undefined): string {
  if (!timestamp || !Number.isFinite(timestamp)) return "";
  try {
    return new Date(timestamp).toLocaleString();
  } catch {
    return "";
  }
}

export function claudeMemObservationPreview(observation: ClaudeMemObservation): string {
  const text = observation.text ?? observation.content ?? observation.subtitle ?? "";
  const normalized = text.replace(/\s+/gu, " ").trim();
  if (normalized.length <= 140) return normalized;
  return `${normalized.slice(0, 137)}…`;
}

export const CLAUDE_MEM_DRAFT_PROJECT_PREFIX = "draft-";

export function isClaudeMemDraftProject(project: string): boolean {
  return project.trim().startsWith(CLAUDE_MEM_DRAFT_PROJECT_PREFIX);
}

export function resolveClaudeMemProjectTotal(project: ClaudeMemProjectSummary): number {
  if (typeof project.totalCount === "number" && Number.isFinite(project.totalCount)) {
    return Math.max(0, project.totalCount);
  }
  if (typeof project.promptCount === "number" || typeof project.summaryCount === "number") {
    return (
      Math.max(0, project.observationCount) +
      Math.max(0, project.promptCount ?? 0) +
      Math.max(0, project.summaryCount ?? 0)
    );
  }
  if (typeof project.observationCount === "number" && project.observationCount > 0) {
    return Math.max(0, project.observationCount);
  }
  const detailTotal =
    Math.max(0, project.promptCount ?? 0) + Math.max(0, project.summaryCount ?? 0);
  return detailTotal > 0 ? detailTotal : Math.max(0, project.observationCount);
}

/** 类型分类展示顺序（本地化名称由 UI 映射；未知类型按原名兜底）。 */
export const CLAUDE_MEM_TYPE_FILTER_ORDER = [
  "all",
  "prompt",
  "summary",
  ...CLAUDE_MEM_KNOWN_OBSERVATION_TYPES,
] as const;

const CLAUDE_MEM_KNOWN_TYPE_SET = new Set<string>(CLAUDE_MEM_TYPE_FILTER_ORDER);

export function buildClaudeMemTypeFilterOptions(
  typeCounts: Readonly<Record<string, number>> | undefined,
  allTypesTotal: number | undefined,
): ReadonlyArray<{ readonly value: string; readonly count: number }> {
  const counts = typeCounts ?? {};
  const entries = Object.entries(counts);
  const options: Array<{ readonly value: string; readonly count: number }> = [];
  let total = 0;
  for (const count of Object.values(counts)) {
    if (Number.isFinite(count) && count > 0) total += count;
  }
  if (typeof allTypesTotal === "number" && Number.isFinite(allTypesTotal)) {
    total = Math.max(total, allTypesTotal);
  }
  options.push({ value: "all", count: total });
  const ordered: string[] = [];
  for (const candidate of CLAUDE_MEM_TYPE_FILTER_ORDER) {
    if (candidate === "all") continue;
    const raw = Object.keys(counts).find((key) => key.toLowerCase() === candidate.toLowerCase());
    const count = raw ? (counts[raw] ?? 0) : 0;
    if (count > 0 || candidate === "prompt" || candidate === "summary") {
      ordered.push(raw ?? candidate);
    }
  }
  for (const entry of entries) {
    const lower = entry[0].toLowerCase();
    if (CLAUDE_MEM_KNOWN_TYPE_SET.has(lower)) continue;
    if (!Number.isFinite(entry[1]) || entry[1] <= 0) continue;
    ordered.push(entry[0]);
  }
  for (const value of ordered) {
    const raw = Object.keys(counts).find((key) => key.toLowerCase() === value.toLowerCase());
    options.push({ value, count: raw ? (counts[raw] ?? 0) : 0 });
  }
  return options;
}

export type ClaudeMemTypeBadgeTone = "prompt" | "summary" | "discovery" | "bugfix" | "change" | "feature" | "decision" | "refactor" | "neutral";

export function resolveClaudeMemTypeBadgeTone(type: string | undefined): ClaudeMemTypeBadgeTone {
  const normalized = (type ?? "").trim().toLowerCase();
  if (
    normalized === "prompt" ||
    normalized === "summary" ||
    normalized === "discovery" ||
    normalized === "bugfix" ||
    normalized === "change" ||
    normalized === "feature" ||
    normalized === "decision" ||
    normalized === "refactor"
  ) {
    return normalized;
  }
  return "neutral";
}

export function readClaudeMemRecordKind(observation: ClaudeMemObservation): ClaudeMemRecordKind {
  if (observation.recordKind === "prompt" || observation.recordKind === "summary") {
    return observation.recordKind;
  }
  return "observation";
}

export function formatClaudeMemUpdatedAt(timestamp: number | undefined): string {
  if (!timestamp || !Number.isFinite(timestamp)) return "";
  try {
    return new Date(timestamp).toLocaleString();
  } catch {
    return "";
  }
}

const CLAUDE_MEM_TYPE_LABEL_KEYS = [
  "prompt",
  "summary",
  "discovery",
  "bugfix",
  "change",
  "feature",
  "decision",
  "refactor",
  "observation",
] as const;

export function resolveClaudeMemTypeLabelKey(type: string | undefined): string | undefined {
  const normalized = (type ?? "").trim().toLowerCase();
  return CLAUDE_MEM_TYPE_LABEL_KEYS.includes(normalized as (typeof CLAUDE_MEM_TYPE_LABEL_KEYS)[number])
    ? `settings.memory.claudeMem.browser.type.${normalized}`
    : undefined;
}

export function resolveClaudeMemObservationType(observation: ClaudeMemObservation): string {
  if (observation.recordKind === "prompt") return "prompt";
  if (observation.recordKind === "summary") return "summary";
  return observation.type?.trim() || "observation";
}
