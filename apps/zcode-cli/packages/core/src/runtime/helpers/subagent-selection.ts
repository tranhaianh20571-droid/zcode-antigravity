import { createCoreError, CoreErrorType, type ModelSelection } from "../deps.js";
import { cloneModelSelection } from "../model-selection.js";
import type { ModelCatalogPort } from "@zcode/contracts";
import { resolveModelReference } from "../../tool/handlers/model-reference.js";
import type {
  EffectiveModelSelectionResolver,
  EffectiveModelSelectionResult,
} from "@zcode/shared/model-selection";
import {
  BUILTIN_MODEL_PROVIDER_IDS,
  normalizeOfficialGlmModelId,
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
// 优先级：本次调用显式指定 → 设置页内置 general-purpose 的模型/思考覆盖 → 继承主会话。
// 后两级沿用既有 resolveSubagentSelection（设置页覆盖是 Worker 默认值的唯一来源，不另设配置字段）；
// 本函数只处理显式指定：对照模型目录校验模型与思考档位，非法时明确报错并列出候选，不静默回落。
// 修复原因：Pass 4A 初版新增 workerDefaultModel 配置字段，与设置页 general-purpose 覆盖重复，
// 两条写入路径会互相覆盖；用户已明确要求复用现有子智能体配置。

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
  return trimmed(input.explicitModel) !== undefined || trimmed(input.explicitReasoningEffort) !== undefined;
}

export function resolveWorkerModelSelection(
  input: WorkerModelResolutionInput,
): WorkerModelResolutionResult {
  const explicitModel = trimmed(input.explicitModel);
  const explicitReasoningEffort = trimmed(input.explicitReasoningEffort);
  if (!explicitModel && !explicitReasoningEffort) {
    throw resolutionError("resolveWorkerModelSelection requires an explicit model or reasoning_effort.");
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
    const resolution = resolveModelReference(explicitModel, entries);
    if (!resolution.ok) {
      throw resolutionError(`Cannot start worker: ${resolution.message}`);
    }
    selection = cloneModelSelection(resolution.selection);
    entry = resolution.entry;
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
