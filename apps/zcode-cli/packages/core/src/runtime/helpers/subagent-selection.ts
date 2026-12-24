import { createCoreError, CoreErrorType, type ModelSelection } from "../deps.js";
import { cloneModelSelection } from "../model-selection.js";
import type {
  ExternalTurnExecutorPort,
  ModelCatalogEntry,
  ModelCatalogPort,
  WorkerModelPreview,
} from "@zcode/contracts";
import { resolveModelReference } from "../../tool/handlers/model-reference.js";
import type {
  EffectiveModelSelectionResolver,
  EffectiveModelSelectionResult,
} from "@zcode/shared/model-selection";
import {
  BUILTIN_MODEL_PROVIDER_IDS,
  isAntigravityAcpProvider,
  normalizeOfficialGlmModelId,
  type AgentProfile,
} from "@zcode/shared";

/**
 * 内置子智能体的默认模型规则（docs/subagents-built-in-model-overrides.md「默认行为」）：
 * 父会话在 Coding Plan 且用 GLM-5.4 / GLM-5.3 时，没有单独设置模型的内置子智能体改用同 Provider 的 Flash。
 * 这些常量只在这里定义，规则的判断与构造也只在这里，避免字面量散落。
 */
export const SUBAGENT_DEFAULT_FLASH_MODEL_ID = "GLM-5.3-Flash";

/** 触发默认规则的父模型（官方规范 ID，比较前先规范化大小写）。 */
const SUBAGENT_FLASH_DEFAULT_PARENT_MODEL_IDS: ReadonlySet<string> = new Set([
  "GLM-5.4",
  "GLM-5.3",
]);

/** Coding Plan 的 Provider：z.ai 与 BigModel 的个人版、团队版。Start Plan 不在其中。 */
const CODING_PLAN_PROVIDER_IDS: ReadonlySet<string> = new Set([
  BUILTIN_MODEL_PROVIDER_IDS.zaiIndividualCodingPlan,
  BUILTIN_MODEL_PROVIDER_IDS.zaiTeamCodingPlan,
  BUILTIN_MODEL_PROVIDER_IDS.bigmodelIndividualCodingPlan,
  BUILTIN_MODEL_PROVIDER_IDS.bigmodelTeamCodingPlan,
]);

/** 父模型命中规则时返回同 Provider 下的 Flash 选择（不带档位，档位由解析器补）；否则返回 undefined。 */
export function resolveSubagentDefaultFlashSelection(
  parentSelection: ModelSelection | null | undefined,
): ModelSelection | undefined {
  if (!parentSelection || !CODING_PLAN_PROVIDER_IDS.has(parentSelection.providerId)) {
    return undefined;
  }
  if (
    !SUBAGENT_FLASH_DEFAULT_PARENT_MODEL_IDS.has(
      normalizeOfficialGlmModelId(parentSelection.modelId),
    )
  ) {
    return undefined;
  }
  return { providerId: parentSelection.providerId, modelId: SUBAGENT_DEFAULT_FLASH_MODEL_ID };
}

const SUBAGENT_SELECTION_MESSAGES = {
  "selection-missing": "No model selected / 未选择模型",
  "account-connection-unavailable": "Account connection unavailable / 当前账号连接不可用",
  "provider-not-found": "Provider unavailable / 供应商不存在或不可用",
  "model-not-found": "Model unavailable / 模型不存在或不可用",
  "reasoning-level-missing": "No reasoning level selected / 未选择思考档位",
  "reasoning-level-not-supported": "Reasoning level unsupported / 不支持所选思考档位",
} satisfies Record<NonNullable<EffectiveModelSelectionResult["selectionIssue"]>, string>;

/** 显式 profile 是待解析意图；继承与内部 override 已有执行归属，不重新对应账号。 */
export function resolveSubagentSelection(input: {
  profileSelection?: ModelSelection | null;
  parentSelection?: ModelSelection | null;
  overrideSelection?: ModelSelection;
  /** 内置 profile 且没选「跟随主模型」：没有显式模型时允许套用默认模型规则。 */
  applyDefaultModelRule?: boolean;
  resolveSelection?: EffectiveModelSelectionResolver;
}): { hasConcreteModel: boolean; selection: ModelSelection } {
  const explicit = input.profileSelection;
  // 默认规则（Coding Plan + GLM-5.4/5.3 → 同 Provider 的 Flash）与显式模型走同一条解析路径，
  // 档位不沿用父会话档位：由解析器按「用户主动选模型」的同一规则补（该模型最高档），
  // 和用户在设置页手动选 Flash 拿到的档位一致。
  // 这里解析失败（模型列表没有 Flash 等）不能 throw：Flash 是系统替用户选的，用户没指定过，
  // 失败就退回原来的继承路径，不能让子任务整体起不来；显式覆盖失败要报错的语义不变。
  const defaultFlash =
    !explicit && !input.overrideSelection && input.applyDefaultModelRule && input.resolveSelection
      ? resolveSubagentDefaultFlashSelection(input.parentSelection)
      : undefined;
  if (defaultFlash) {
    // Flash 是系统选的，没有用户档位可沿用：请解析器补档位。
    // 必须声明 completeMissingReasoningLevel：生产解析器对缺档位默认回 reasoning-level-missing，
    // 不声明的话规则永远不会命中。
    const resolved = input.resolveSelection!(defaultFlash, {
      completeMissingReasoningLevel: true,
    });
    if (resolved.effectiveSelection && !resolved.selectionIssue) {
      return {
        hasConcreteModel: true,
        selection: cloneModelSelection(resolved.effectiveSelection),
      };
    }
  }
  const result: EffectiveModelSelectionResult = input.overrideSelection
    ? { effectiveSelection: input.overrideSelection }
    : explicit
      ? input.resolveSelection
        ? input.resolveSelection(cloneModelSelection(explicit))
        : { effectiveSelection: explicit }
      : { effectiveSelection: input.parentSelection ?? null };
  if (!result.effectiveSelection || result.selectionIssue) {
    const reason = result.selectionIssue ?? "selection-missing";
    const requested = input.overrideSelection ?? explicit ?? input.parentSelection;
    const identity = requested ? `; selection=${requested.providerId}/${requested.modelId}` : "";
    // 解析失败不能落回父模型，否则会悄悄改变用户显式指定的子任务模型。
    // 公共错误投影不读取结构化字段（只有 selectionIssue 时消费方看不到）；后台也只保留 message。
    // 因此同时给既有 reason 和消息补上原因，两个消费路径都能定位，不增加专用错误协议。
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      `Cannot start subagent: ${SUBAGENT_SELECTION_MESSAGES[reason]} [reason=${reason}${identity}]`,
      {
        recoverable: true,
        context: {
          selectionIssue: reason,
          reason,
          ...(result.effectiveSelection
            ? {
                providerId: result.effectiveSelection.providerId,
                modelId: result.effectiveSelection.modelId,
              }
            : {}),
        },
      },
    );
  }
  return {
    hasConcreteModel: explicit != null,
    selection: cloneModelSelection(result.effectiveSelection),
  };
}
// ============================================================
// Worker 显式模型解析（纯函数）
// ============================================================
// 优先级：本次调用显式指定 → 设置页内置 worker 的模型/思考覆盖（builtInModelSelectionOverrides.worker）
// → 继承主会话。后两级沿用 resolveSubagentSelection（覆盖挂在 worker profile 的 modelSelection 上）；
// resolveWorkerModelSelection 只处理显式指定：对照模型目录校验模型与思考档位，非法时明确报错并列出候选，不静默回落。
// 票 01 起 worker 拥有独立槽位，不再借壳 general-purpose 覆盖；worker 默认链也不套用 Flash 替换规则。

export interface WorkerModelResolutionInput {
  explicitModel?: string;
  explicitReasoningEffort?: string;
  /** 只给 reasoning_effort 时作为基底的模型：设置页覆盖（未选跟随主模型时）或主会话模型。 */
  baseSelection?: ModelSelection | null;
  catalog?: Pick<ModelCatalogPort, "listModels">;
}

export interface WorkerModelResolutionResult {
  selection: ModelSelection;
}

function trimmed(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized ? normalized : undefined;
}

function resolutionError(message: string): Error {
  return createCoreError(CoreErrorType.ConfigurationError, message, { recoverable: true });
}

export function hasExplicitWorkerModel(input: {
  explicitModel?: string;
  explicitReasoningEffort?: string;
}): boolean {
  return (
    trimmed(input.explicitModel) !== undefined ||
    trimmed(input.explicitReasoningEffort) !== undefined
  );
}

export function resolveWorkerModelSelection(
  input: WorkerModelResolutionInput,
): WorkerModelResolutionResult {
  const explicitModel = trimmed(input.explicitModel);
  const explicitReasoningEffort = trimmed(input.explicitReasoningEffort);
  if (!explicitModel && !explicitReasoningEffort) {
    throw resolutionError(
      "resolveWorkerModelSelection requires an explicit model or reasoning_effort.",
    );
  }
  return resolveExplicit(input, explicitModel, explicitReasoningEffort);
}

function resolveExplicit(
  input: WorkerModelResolutionInput,
  explicitModel: string | undefined,
  explicitReasoningEffort: string | undefined,
): WorkerModelResolutionResult {
  const entries = input.catalog?.listModels();
  if (!entries) {
    throw resolutionError(
      "Cannot resolve the explicitly requested worker model: this host does not provide a model catalog. Omit `model` and `reasoning_effort` to use the configured Worker default or inherit the session model.",
    );
  }

  let selection: ModelSelection;
  let entry: (typeof entries)[number];
  if (explicitModel) {
    // 先查全量目录：显式点中目录内 antigravity-acp 模型时保留返回该 selection，交由下游
    // assertWorkerModelAllowed / previewSubagentWorkerModel 给出「Antigravity 不可作 Worker」专属报错与原生候选。
    const fullResolution = resolveModelReference(explicitModel, entries);
    if (
      fullResolution.ok &&
      isAntigravityAcpProvider(
        fullResolution.entry.providerId,
        fullResolution.entry.providerApiType,
      )
    ) {
      selection = cloneModelSelection(fullResolution.selection);
      entry = fullResolution.entry;
    } else {
      // 根因：直接拿含 antigravity-acp 的全量目录做未命中候选解析，会把不可作 Worker 的 Antigravity 模型列进
      // 推荐清单；且父会话为 Antigravity 时，其 current 条目会把裸原生模型名误判为 other_provider（跨 provider 拒绝）。
      // 修复：非 Antigravity 命中的显式解析统一在原生候选子集上进行（保留原生条目的 current / disabledReason）。
      const nativeEntries = entries.filter(
        (item) => !isAntigravityAcpProvider(item.providerId, item.providerApiType),
      );
      const resolution = resolveModelReference(explicitModel, nativeEntries);
      if (!resolution.ok) {
        throw resolutionError(`Cannot start worker: ${resolution.message}`);
      }
      selection = cloneModelSelection(resolution.selection);
      entry = resolution.entry;
    }
  } else {
    const base = input.baseSelection ? cloneModelSelection(input.baseSelection) : undefined;
    if (!base) {
      throw resolutionError(
        "Cannot start worker with an explicit reasoning_effort: no base model is available. Pass `model` as well.",
      );
    }
    const resolution = resolveModelReference(`${base.providerId}/${base.modelId}`, entries);
    if (!resolution.ok) {
      throw resolutionError(`Cannot start worker: ${resolution.message}`);
    }
    entry = resolution.entry;
    selection = {
      ...base,
      providerId: entry.providerId,
      modelId: entry.modelId,
      ...(base.options?.reasoningLevel
        ? { options: { ...base.options, reasoningLevel: base.options.reasoningLevel } }
        : {}),
    };
  }

  if (explicitReasoningEffort) {
    const matched = entry.reasoningLevels.find(
      (candidate) => candidate.toLowerCase() === explicitReasoningEffort.toLowerCase(),
    );
    if (!matched) {
      const candidates =
        entry.reasoningLevels.length > 0
          ? `Available reasoning efforts for ${entry.providerId}/${entry.modelId}: ${entry.reasoningLevels.join(", ")}.`
          : `${entry.providerId}/${entry.modelId} has no reasoning efforts; omit \`reasoning_effort\`.`;
      throw resolutionError(
        `Cannot start worker: reasoning effort "${explicitReasoningEffort}" is not supported. ${candidates}`,
      );
    }
    selection = {
      ...selection,
      options: { ...selection.options, reasoningLevel: matched },
    };
  }

  return { selection };
}

// ============================================================
// Worker 模型统一解析链（确认预览与启动期共用）、Antigravity 排除
// ============================================================

export interface SubagentChildModelResolutionInput {
  profile: Pick<AgentProfile, "name" | "source" | "modelSelection" | "inheritParentModel">;
  parentSelection?: ModelSelection | null;
  /** 父 turn 当前活跃模型的 Selection（未选具体子模型时复用父 Model 实例的同等 Selection）。 */
  inheritedModelSelection?: ModelSelection;
  explicitModel?: string;
  explicitReasoningEffort?: string;
  modelOverrideSelection?: ModelSelection;
  catalog?: Pick<ModelCatalogPort, "listModels">;
  resolveSelection?: EffectiveModelSelectionResolver;
}

/**
 * 子代理 childSelection 的唯一解析实现（纯同步、零写副作用）：
 * - worker：本次显式 model/reasoning_effort > 设置页 worker 覆盖 > 继承主会话（不套用 Flash 默认规则）；
 * - general-purpose / Explore / 自定义 profile：保留既有覆盖、默认规则与继承语义。
 */
export function resolveSubagentChildModelSelection(input: SubagentChildModelResolutionInput): {
  selection: ModelSelection;
  hasConcreteModel: boolean;
} {
  const { profile } = input;
  const builtInWorker = profile.name === "worker" && profile.source === "built-in";
  const builtInGeneralPurpose = profile.name === "general-purpose" && profile.source === "built-in";
  const workerResolution =
    (builtInWorker || builtInGeneralPurpose) &&
    !input.modelOverrideSelection &&
    hasExplicitWorkerModel({
      explicitModel: input.explicitModel,
      explicitReasoningEffort: input.explicitReasoningEffort,
    })
      ? resolveWorkerModelSelection({
          explicitModel: input.explicitModel,
          explicitReasoningEffort: input.explicitReasoningEffort,
          baseSelection:
            profile.inheritParentModel !== true && profile.modelSelection
              ? profile.modelSelection
              : (input.parentSelection ?? undefined),
          catalog: input.catalog,
        })
      : undefined;

  if (workerResolution) {
    return { selection: workerResolution.selection, hasConcreteModel: true };
  }

  const resolved = resolveSubagentSelection({
    profileSelection: profile.modelSelection,
    parentSelection: input.parentSelection,
    overrideSelection: input.modelOverrideSelection,
    // 内置 worker 严格走「worker 默认 > 继承主模型」单一链，不用 GLM Flash 默认规则替换继承；
    // 其它内置 agent 且未选「跟随主模型」时保持既有默认规则。
    applyDefaultModelRule:
      profile.source === "built-in" && !builtInWorker && profile.inheritParentModel !== true,
    resolveSelection: input.resolveSelection,
  });
  if (
    !input.modelOverrideSelection &&
    !resolved.hasConcreteModel &&
    input.inheritedModelSelection
  ) {
    return {
      selection: cloneModelSelection(input.inheritedModelSelection),
      hasConcreteModel: false,
    };
  }
  return resolved;
}

export interface AntigravityWorkerGuardOptions {
  catalog?: Pick<ModelCatalogPort, "listModels">;
  externalTurnExecutor?: Pick<ExternalTurnExecutorPort, "supportsSelection">;
}

/**
 * 判断 Worker 最终 Selection 是否属于 Antigravity ACP 外部引擎：
 * 1) externalTurnExecutor.supportsSelection（与主会话 ACP 分流完全同源，识别账号级自定义 providerId）；
 * 2) 模型目录 providerApiType === "antigravity-acp"；
 * 3) providerId 命名前缀/包含 antigravity-acp（目录/执行器缺席时的确定性兜底）。
 */
function isAntigravityAcpWorkerModel(
  selection: Pick<ModelSelection, "providerId" | "modelId">,
  options: AntigravityWorkerGuardOptions = {},
): boolean {
  if (isAntigravityAcpProvider(selection.providerId)) return true;
  try {
    if (options.externalTurnExecutor?.supportsSelection(selection as ModelSelection) === true) {
      return true;
    }
  } catch {
    // 外部执行器探针异常不阻断其它判据。
  }
  const entries = options.catalog?.listModels() ?? [];
  const matched = entries.find(
    (entry) =>
      entry.providerId === selection.providerId &&
      (!selection.modelId || entry.modelId === selection.modelId),
  );
  return isAntigravityAcpProvider(
    matched?.providerId ?? selection.providerId,
    matched?.providerApiType,
  );
}

/** 列出可用于原生 Worker 的候选（过滤 antigravity-acp 与不可选条目），供可恢复报错展示。 */
function listNativeWorkerModelCandidates(
  catalog?: Pick<ModelCatalogPort, "listModels">,
  limit = 16,
): string[] {
  if (!catalog) return [];
  let entries: ModelCatalogEntry[] = [];
  try {
    entries = catalog.listModels();
  } catch {
    return [];
  }
  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const entry of entries) {
    if (entry.disabledReason || isAntigravityAcpProvider(entry.providerId, entry.providerApiType)) {
      continue;
    }
    const key = `${entry.providerId}/${entry.modelId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push(key);
    if (candidates.length >= limit) break;
  }
  return candidates;
}

function buildAntigravityWorkerModelMessage(
  selection: Pick<ModelSelection, "providerId" | "modelId">,
  catalog?: Pick<ModelCatalogPort, "listModels">,
): string {
  const candidates = listNativeWorkerModelCandidates(catalog);
  const candidateText =
    candidates.length > 0
      ? `Available native Worker models: ${candidates.join(", ")}.`
      : "Pass `model` as a configured native API model reference (for example `providerId/modelId`), or configure a native Worker default in Settings > Models & collaboration.";
  return [
    `Antigravity ACP models cannot run as Zeno execution Workers (requested ${selection.providerId}/${selection.modelId}).`,
    "Antigravity runs in its own external agy.exe ACP process reserved for the Intent layer; child Workers execute on native API model adapters.",
    candidateText,
    "Recover by omitting `model` when the session model is native, or retry Agent with `model` set to one of the native models above (or set a native default for `worker`).",
  ].join(" ");
}

/** 内置 worker 最终落选的模型若属于 Antigravity ACP 则抛可恢复配置错误（附原生模型候选）。 */
export function assertWorkerModelAllowed(
  selection: ModelSelection,
  options: AntigravityWorkerGuardOptions = {},
): void {
  if (!isAntigravityAcpWorkerModel(selection, options)) return;
  throw createCoreError(
    CoreErrorType.ConfigurationError,
    buildAntigravityWorkerModelMessage(selection, options.catalog),
    {
      recoverable: true,
      context: {
        reason: "worker_model_antigravity_forbidden",
        providerId: selection.providerId,
        modelId: selection.modelId,
        candidates: listNativeWorkerModelCandidates(options.catalog),
      },
    },
  );
}

/** 确认弹窗展示用的模型标签：模型名 + 思考档位（缺档位时回退目录默认档位，与执行默认值口径一致）。 */
export function formatWorkerModelLabel(
  selection: ModelSelection,
  catalog?: Pick<ModelCatalogPort, "listModels">,
): string {
  let level = selection.options?.reasoningLevel;
  if (!level && catalog) {
    try {
      const entry = catalog
        .listModels()
        .find(
          (item) => item.providerId === selection.providerId && item.modelId === selection.modelId,
        );
      level = entry?.defaultReasoningLevel;
    } catch {
      // 目录读取异常时只展示模型名。
    }
  }
  return level ? `${selection.modelId} · ${level}` : selection.modelId;
}

/**
 * 确认窗前预览与确认浮层 resolvedModelLabel 共用的解析入口：
 * 与 subagent.ts 启动期使用同一个 resolveSubagentChildModelSelection，保证「看到的就是即将执行的」。
 * 内置 worker 额外做 antigravity-acp 拒绝；显式模型/档位非法也在这里提前返回可恢复文案。
 */
export function previewSubagentWorkerModel(input: {
  agentType: string;
  profile?: AgentProfile;
  explicitModel?: string;
  explicitReasoningEffort?: string;
  parentSelection?: ModelSelection;
  catalog?: Pick<ModelCatalogPort, "listModels">;
  externalTurnExecutor?: Pick<ExternalTurnExecutorPort, "supportsSelection">;
  resolveSelection?: EffectiveModelSelectionResolver;
}): WorkerModelPreview {
  const profile: AgentProfile = input.profile ?? {
    name: input.agentType,
    description: "",
    source: input.agentType === "worker" ? "built-in" : "user",
    systemPrompt: "",
  };
  const isWorker = profile.name === "worker" && (profile.source === "built-in" || !input.profile);
  try {
    const { selection } = resolveSubagentChildModelSelection({
      profile,
      ...(input.parentSelection ? { parentSelection: input.parentSelection } : {}),
      ...(input.explicitModel ? { explicitModel: input.explicitModel } : {}),
      ...(input.explicitReasoningEffort
        ? { explicitReasoningEffort: input.explicitReasoningEffort }
        : {}),
      ...(input.catalog ? { catalog: input.catalog } : {}),
      ...(input.resolveSelection ? { resolveSelection: input.resolveSelection } : {}),
    });
    if (
      isWorker &&
      isAntigravityAcpWorkerModel(selection, {
        ...(input.catalog ? { catalog: input.catalog } : {}),
        ...(input.externalTurnExecutor ? { externalTurnExecutor: input.externalTurnExecutor } : {}),
      })
    ) {
      return {
        ok: false,
        message: buildAntigravityWorkerModelMessage(selection, input.catalog),
      };
    }
    return { ok: true, modelLabel: formatWorkerModelLabel(selection, input.catalog) };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}
