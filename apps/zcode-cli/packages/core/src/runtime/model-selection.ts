import type { ExternalTurnExecutorPort, ModelCatalogPort, ModelSelection } from "@zcode/contracts";
import { isAntigravityAcpProvider } from "@zcode/shared";

export function cloneModelSelection(selection: ModelSelection): ModelSelection {
  return {
    providerId: selection.providerId,
    modelId: selection.modelId,
    ...(selection.options ? { options: { ...selection.options } } : {}),
  };
}

interface ExternalTurnSelectionRuntime {
  externalTurnExecutor?: Pick<ExternalTurnExecutorPort, "supportsSelection">;
  modelCatalogPort?: Pick<ModelCatalogPort, "listModels">;
}

/**
 * 判断选型是否由外部执行器（如 Antigravity `agy.exe` ACP）承载，而非 Zeno 原生 AI SDK Model。
 * 判据与 Worker 外部引擎排除同源：providerId 命名/api 类型 → externalTurnExecutor.supportsSelection → 目录 providerApiType。
 */
export function isExternalTurnModelSelection(
  runtime: ExternalTurnSelectionRuntime,
  selection: ModelSelection,
): boolean {
  if (isAntigravityAcpProvider(selection.providerId)) return true;
  try {
    if (runtime.externalTurnExecutor?.supportsSelection(selection) === true) return true;
  } catch {
    // 外部执行器探针异常时继续检查目录判据，不能因探针异常误走 AI SDK factory。
  }
  const entry = findCatalogEntry(runtime, selection);
  return Boolean(entry && isAntigravityAcpProvider(entry.providerId, entry.providerApiType));
}

/**
 * 从 modelCatalogPort 读取匹配条目的 contextWindow（外部执行器选型专用，不触碰 AI SDK factory）。
 * 目录缺席、未命中或数值非法时回退 null（V4 ModelSelected/product-projection 兼容 null）。
 */
export function readCatalogModelContextWindow(
  runtime: ExternalTurnSelectionRuntime,
  selection: ModelSelection,
): number | null {
  const contextWindow = findCatalogEntry(runtime, selection)?.contextWindow;
  return typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow > 0
    ? contextWindow
    : null;
}

function findCatalogEntry(
  runtime: ExternalTurnSelectionRuntime,
  selection: ModelSelection,
): ReturnType<ModelCatalogPort["listModels"]>[number] | undefined {
  try {
    return runtime.modelCatalogPort
      ?.listModels()
      .find(
        (entry) => entry.providerId === selection.providerId && entry.modelId === selection.modelId,
      );
  } catch {
    return undefined;
  }
}
