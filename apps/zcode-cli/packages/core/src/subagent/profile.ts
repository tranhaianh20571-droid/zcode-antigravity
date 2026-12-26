import { basename } from "node:path";
import {
  inheritPermissionMode,
  restrictPermissionMode,
  type CollaborationMode,
} from "@zcode/contracts";
import type { WorkerDispatchPermissionSource } from "@zcode/shared/zcode-protocol-v4";
import { GENERAL_PURPOSE_AGENT_TYPE, buildGeneralPurposeSystemPrompt } from "./general-purpose.js";
import { WORKER_AGENT_TYPE, buildWorkerSystemPrompt } from "./worker.js";
import { EXPLORE_AGENT_TYPE } from "./explore.js";
import {
  EXPLORE_AGENT_ALLOWED_TOOLS,
  formatExploreAllowedToolsForAgentDescription,
} from "./explore-tools.js";
import { filterSubagentChildToolNames } from "./tool-policy.js";
import type {
  ModelSelection,
  AgentProfile,
  AgentPermissionMode,
  BuiltInSubagentModelSelectionOverrides,
  BuiltInSubagentName,
} from "@zcode/shared";
export type { BuiltInSubagentModelSelectionOverrides };
export { parseAgentProfileFromMarkdown } from "@zcode/shared";
export type {
  AgentProfile,
  AgentPermissionMode,
  AgentProfileSource,
  AgentMemoryScope,
  AgentProfileParseDiagnostic,
  AgentProfileLoadResult,
} from "@zcode/shared";

export const DEFAULT_SUBAGENT_TYPE = GENERAL_PURPOSE_AGENT_TYPE;

export interface ResolvedSubagentExecutionPolicy {
  /** 执行层生效权限模式（与给出 Worker 的 child runtime 计算一致）。 */
  mode: CollaborationMode;
  /** 该生效策略的来源（Settings 继承 / 用户自配 profile / 插件或项目 restrictOnly profile）。 */
  source: WorkerDispatchPermissionSource;
}

/**
 * 解析派生子代理的生效执行权限模式与来源（唯一实现，subagent 创建与 Intent 派发确认共用）：
 * - 用户显式配置的 permissionMode 优先于全局执行策略（可放宽或收紧）；
 * - 外部插件 / 项目 restrictOnly profile 只能收紧父会话模式；
 * - 未声明 / default / auto 时继承 Settings 执行策略。
 */
export function resolveSubagentExecutionPolicy(
  parentMode: CollaborationMode | undefined,
  profile: Pick<AgentProfile, "permissionMode" | "permissionModeRestrictOnly"> | undefined,
): ResolvedSubagentExecutionPolicy {
  const parentBase = parentMode && parentMode !== "plan" ? parentMode : "build";
  const permissionMode = profile?.permissionMode;
  const restrictOnly = profile?.permissionModeRestrictOnly === true;
  const applyDeclared = (mode: CollaborationMode): CollaborationMode =>
    restrictOnly ? restrictPermissionMode(parentBase, mode) : mode;
  let mode: CollaborationMode;
  switch (permissionMode) {
    case "bypassPermissions":
    case "dontAsk":
      // 用户显式配置的 yolo 优先于全局执行策略（解除 inheritPermissionMode 对用户自配 yolo 的强压）。
      mode = applyDeclared(inheritPermissionMode(parentBase, "yolo"));
      break;
    case "acceptEdits":
      mode = applyDeclared("edit");
      break;
    case "auto":
    case "default":
    case undefined:
      mode = parentBase;
      break;
    case "plan":
      mode = applyDeclared("plan");
      break;
    default:
      mode = parentBase;
      break;
  }
  const source: WorkerDispatchPermissionSource =
    permissionMode === "bypassPermissions" ||
    permissionMode === "dontAsk" ||
    permissionMode === "acceptEdits" ||
    permissionMode === "plan"
      ? restrictOnly
        ? "restricted-profile"
        : "user-profile"
      : "settings";
  return { mode, source };
}

export function resolveSubagentPermissionMode(
  parentMode: CollaborationMode | undefined,
  permissionMode: AgentPermissionMode | undefined,
  restrictOnly: boolean,
): CollaborationMode {
  return resolveSubagentExecutionPolicy(parentMode, {
    permissionMode,
    permissionModeRestrictOnly: restrictOnly,
  }).mode;
}

export function createBuiltInExploreAgentProfile(
  options: { modelSelection?: ModelSelection; inheritParentModel?: boolean } = {},
): AgentProfile {
  return {
    name: EXPLORE_AGENT_TYPE,
    description:
      'Read-only search agent for broad fan-out searches — when answering means sweeping many files, directories, or naming conventions and you only need the conclusion, not the file dumps. It reads excerpts rather than whole files, so it locates code; it doesn\'t review or audit it. Specify search breadth: "medium" for moderate exploration, "very thorough" for multiple locations and naming conventions.',
    color: "cyan",
    injectAgentsMd: false,
    ...(options.modelSelection ? { modelSelection: options.modelSelection } : {}),
    ...(options.inheritParentModel ? { inheritParentModel: true } : {}),
    source: "built-in",
    systemPrompt: "",
    tools: ["Bash", "Glob", "Grep", "Read", "WebFetch", "WebSearch", "TodoWrite"],
  };
}

export function isBuiltInExploreAgentProfile(
  profile: Pick<AgentProfile, "name" | "source">,
): boolean {
  // 用户/项目 profile 可以同名覆盖内置 Explore，不能只按名称套用内置行为。
  return profile.name === EXPLORE_AGENT_TYPE && profile.source === "built-in";
}

export function isBuiltInGeneralPurposeAgentProfile(
  profile: Pick<AgentProfile, "name" | "source">,
): boolean {
  return profile.name === GENERAL_PURPOSE_AGENT_TYPE && profile.source === "built-in";
}

export function isBuiltInWorkerAgentProfile(
  profile: Pick<AgentProfile, "name" | "source">,
): boolean {
  // worker 是内置保留名；只有 loader 写入 source === "built-in" 才套用内置执行底盘。
  return profile.name === WORKER_AGENT_TYPE && profile.source === "built-in";
}

/** 内置只读 Worker 变体（`read_only: true`）：仍保留 worker 身份与模型链，但工具面收窄为 Explore 只读工具集。 */
export function isBuiltInReadOnlyWorkerAgentProfile(
  profile: AgentProfile | undefined,
): boolean {
  return isBuiltInWorkerAgentProfile(profile ?? { name: "", source: "user" }) &&
    (profile as AgentProfile).readOnly === true;
}

/** 生成内置只读 Worker 变体（仅在派发/恢复解析时内存构造，不写回 profile 注册表或持久化配置）。 */
export function withBuiltInReadOnlyWorkerProfile(profile: AgentProfile): AgentProfile {
  if (!isBuiltInWorkerAgentProfile(profile)) return profile;
  return {
    ...profile,
    readOnly: true,
    systemPrompt: buildWorkerSystemPrompt({ readOnly: true }),
    tools: [...EXPLORE_AGENT_ALLOWED_TOOLS],
  };
}

export function createBuiltInWorkerAgentProfile(
  options: { modelSelection?: ModelSelection; inheritParentModel?: boolean } = {},
): AgentProfile {
  return {
    name: WORKER_AGENT_TYPE,
    description:
      "Intent execution Worker for delegated multi-step implementation and verification tasks. Pass `role` and optional `role_prompt` to give it a focused expert identity, and `acceptance_criteria` for its definition of done. Only available in Intent mode.",
    color: "green",
    injectAgentsMd: true,
    ...(options.modelSelection ? { modelSelection: options.modelSelection } : {}),
    ...(options.inheritParentModel ? { inheritParentModel: true } : {}),
    source: "built-in",
    systemPrompt: buildWorkerSystemPrompt(),
    tools: ["*"],
  };
}

/** 当前治理模式下新建 Agent 的默认内置类型。 */
export function resolveDefaultSubagentTypeForGovernance(
  governanceMode: "native" | "intent" | undefined,
): string {
  return governanceMode === "intent" ? WORKER_AGENT_TYPE : GENERAL_PURPOSE_AGENT_TYPE;
}

/**
 * 新建 Agent 的可用列表过滤：Native 隐藏内置 worker，Intent 隐藏内置 general-purpose；
 * Explore 与自定义/插件 profile 两模式均保留。仅用于 Agent 工具列表/描述，不影响 SendMessage 按全量 profiles 续接。
 */
export function filterAgentProfilesForGovernance(
  profiles: readonly AgentProfile[],
  governanceMode: "native" | "intent" | undefined,
): AgentProfile[] {
  if (governanceMode === "intent") {
    return profiles.filter((profile) => !isBuiltInGeneralPurposeAgentProfile(profile));
  }
  if (governanceMode === "native") {
    return profiles.filter((profile) => !isBuiltInWorkerAgentProfile(profile));
  }
  return [...profiles];
}

/**
 * 新建内置子代理的模式互斥校验（大小写与空格/连字符/下划线近似写法一并拦截，防止绕过后由 runner 模糊匹配放行）。
 * 返回 null 表示不冲突；只针对内置 worker / general-purpose，自定义 profile 名不在此列。
 */
function normalizeSubagentTypeKey(value: string): string {
  return value
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/[\p{White_Space}\p{Pd}_]+/gu, "");
}

/** 是否指向内置保留名 worker（含大小写/分隔符近似写法）。 */
export function isWorkerSubagentTypeName(value: string | undefined): boolean {
  return value !== undefined && normalizeSubagentTypeKey(value) === "worker";
}

export function checkBuiltInSubagentModeConflict(
  requestedType: string | undefined,
  governanceMode: "native" | "intent" | undefined,
): string | null {
  const normalized = requestedType ? normalizeSubagentTypeKey(requestedType) : "";
  if (!normalized) return null;
  if (normalized === "worker" && governanceMode !== "intent") {
    return "subagent_type 'worker' is only available in Intent mode. In Native mode, omit subagent_type (defaults to 'general-purpose') or pass 'general-purpose' or 'Explore'.";
  }
  if (normalized === "generalpurpose" && governanceMode === "intent") {
    return "subagent_type 'general-purpose' is only available in Native mode. In Intent mode, use subagent_type 'worker' (default) or read-only 'Explore' instead. To continue an existing agent, use SendMessage with its agentId.";
  }
  return null;
}

export function normalizeAgentProfiles(
  profiles: readonly AgentProfile[],
  options: {
    builtInModelSelectionOverrides?: BuiltInSubagentModelSelectionOverrides;
    /** 选了「跟随主模型」的内置 agent；已有具体覆盖的 agent 以覆盖为准。 */
    builtInModelInheritParent?: readonly BuiltInSubagentName[];
  } = {},
): AgentProfile[] {
  const overrides = options.builtInModelSelectionOverrides ?? {};
  const inheritParent = new Set(options.builtInModelInheritParent ?? []);
  const active = new Map<string, AgentProfile>();
  active.set(
    DEFAULT_SUBAGENT_TYPE,
    createBuiltInGeneralPurposeAgentProfile({
      modelSelection: overrides[DEFAULT_SUBAGENT_TYPE],
      inheritParentModel: inheritParent.has(DEFAULT_SUBAGENT_TYPE),
    }),
  );
  active.set(
    EXPLORE_AGENT_TYPE,
    createBuiltInExploreAgentProfile({
      modelSelection: overrides[EXPLORE_AGENT_TYPE],
      inheritParentModel: inheritParent.has(EXPLORE_AGENT_TYPE),
    }),
  );
  active.set(
    WORKER_AGENT_TYPE,
    createBuiltInWorkerAgentProfile({
      modelSelection: overrides[WORKER_AGENT_TYPE],
      inheritParentModel: inheritParent.has(WORKER_AGENT_TYPE),
    }),
  );
  for (const profile of profiles) {
    // worker 为内置保留名，不允许 user/project 同名 profile 覆盖内置 worker 槽位。
    if (profile.source !== "built-in" && profile.name.trim().toLowerCase() === WORKER_AGENT_TYPE) {
      continue;
    }
    active.set(profile.name, profile);
  }
  return Array.from(active.values());
}

export function createBuiltInGeneralPurposeAgentProfile(
  options: { modelSelection?: ModelSelection; inheritParentModel?: boolean } = {},
): AgentProfile {
  return {
    name: DEFAULT_SUBAGENT_TYPE,
    description:
      "General-purpose agent for researching complex questions, searching for code, and executing multi-step tasks. When you are searching for a keyword or file and are not confident that you will find the right match in the first few tries use this agent to perform the search for you.",
    // 内置子智能体使用显式身份色，避免 UI 按名称 hash 后把 general-purpose 显示为红色。
    color: "blue",
    injectAgentsMd: true,
    ...(options.modelSelection ? { modelSelection: options.modelSelection } : {}),
    ...(options.inheritParentModel ? { inheritParentModel: true } : {}),
    source: "built-in",
    systemPrompt: buildGeneralPurposeSystemPrompt(),
    tools: ["*"],
  };
}

export function formatAgentProfilesForPrompt(
  profiles: readonly AgentProfile[],
  options: { embeddedSearchEnabled?: boolean; governanceMode?: "native" | "intent" } = {},
): string | null {
  const active = filterAgentProfilesForGovernance(
    normalizeAgentProfiles(profiles),
    options.governanceMode,
  );
  if (active.length === 0) return null;

  return [
    "Available agent types and the tools they have access to:",
    ...active.map((profile) => formatAgentProfileForPrompt(profile, options)),
  ].join("\n");
}

export function formatAgentProfileForPrompt(
  profile: Readonly<AgentProfile>,
  options: { embeddedSearchEnabled?: boolean } = {},
): string {
  const tools = isBuiltInExploreAgentProfile(profile)
    ? formatExploreAllowedToolsForAgentDescription(options)
    : profile.tools
      ? filterSubagentChildToolNames(profile.tools, profile.disallowedTools)
      : undefined;
  const toolText = typeof tools === "string" ? tools : tools?.join(", ");
  return `- ${profile.name}: ${profile.description}${toolText ? ` (Tools: ${toolText})` : ""}`;
}

export function agentProfileDisplayName(profile: AgentProfile): string {
  return profile.path ? `${profile.name} (${basename(profile.path)})` : profile.name;
}
