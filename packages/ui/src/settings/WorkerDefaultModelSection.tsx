import { useCallback, useEffect, useMemo, useState } from "react";
import { ZCODE_AGENT_PROVIDER, type AgentSummary, type ModelSelection } from "@zcode/shared";
import type { IServiceAccessor } from "@zcode/services";
import { Alert, AlertDescription } from "@/components/ui/alert.js";
import { useModelSelectionServiceView } from "@/hooks/useModelSelectionView.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { buildRegistryModelSelectGroups, filterWorkerModelSelectGroups } from "@/lib/modelSelectionGroups.js";
import { parseModelPickerValue } from "@/lib/zcodeSessionProjection.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import {
  SubagentModelOverrideControl,
  type SubagentModelCatalogStatus,
} from "@/settings/SubagentsSection.js";

export interface WorkerDefaultModelSectionProps {
  services: IServiceAccessor;
}

function toWorkerModelSelection(
  model: string | undefined,
  thoughtLevel?: string,
): ModelSelection | undefined {
  const trimmed = model?.trim();
  if (!trimmed || trimmed === "inherit") return undefined;
  const selection = parseModelPickerValue(trimmed);
  const reasoningLevel = thoughtLevel?.trim();
  return {
    providerId: selection.providerId,
    modelId: selection.modelId,
    ...(reasoningLevel ? { options: { reasoningLevel } } : {}),
  };
}

/**
 * 「模型与协同」设置页的独立 Worker 默认模型卡：
 * 绑定内置 worker 槽位（agents-state.json 的 builtInModelSelectionOverrides.worker），
 * 不再借壳 general-purpose；候选由 SubagentModelOverrideControl 过滤 antigravity-acp 模型。
 */
export function WorkerDefaultModelSection({ services }: WorkerDefaultModelSectionProps) {
  const { intl } = useZCodeIntl();
  const [workerAgent, setWorkerAgent] = useState<AgentSummary | null>(null);
  const [loadingAgent, setLoadingAgent] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [reloadVersion, setReloadVersion] = useState(0);

  const modelSelectionRead = useModelSelectionServiceView(services.modelSelectionService);
  const modelSelectionState = modelSelectionRead.state;
  const modelSelectionView = modelSelectionState.status === "ready" ? modelSelectionState.view : null;
  const modelCatalogStatus: SubagentModelCatalogStatus =
    modelSelectionState.status === "ready"
      ? "ready"
      : modelSelectionState.status === "loading" ||
          (modelSelectionState.status === "unavailable" &&
            modelSelectionState.reason === "remote-waiting")
        ? "loading"
        : "unavailable";

  useEffect(() => {
    let cancelled = false;
    setLoadingAgent(true);
    setLoadError(null);
    void services.subagentsService
      .list({
        workspacePath: "",
        provider: ZCODE_AGENT_PROVIDER,
        mode: "settingsUserOnly",
      })
      .then((result) => {
        if (cancelled) return;
        const found = result.agents.find((agent) => agent.name === "worker") ?? null;
        setWorkerAgent(found);
        setLoadingAgent(false);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        logger.warn("[settings] 读取内置 worker 默认模型失败", {
          error: error instanceof Error ? error.message : String(error),
        });
        setLoadError(error instanceof Error ? error.message : String(error));
        setLoadingAgent(false);
      });
    return () => {
      cancelled = true;
    };
  }, [services.subagentsService, reloadVersion]);

  const modelGroups = useMemo(() => {
    if (!modelSelectionView) return [];
    return filterWorkerModelSelectGroups(
      buildRegistryModelSelectGroups(ZCODE_AGENT_PROVIDER, modelSelectionView),
      modelSelectionView,
    );
  }, [modelSelectionView]);

  const handleModelOverrideChange = useCallback(
    async (
      _agent: AgentSummary,
      config: { model?: string; thoughtLevel?: string; inheritParent?: boolean },
    ) => {
      setSaveError(null);
      const modelSelection = toWorkerModelSelection(config.model, config.thoughtLevel);
      try {
        await services.subagentsService.setBuiltInModelOverride({
          agentName: "worker",
          modelSelection,
          ...(config.inheritParent && !modelSelection ? { inheritParentModel: true } : {}),
        });
      } catch (error) {
        logger.warn("[settings] 保存内置 worker 默认模型失败", {
          error: error instanceof Error ? error.message : String(error),
        });
        setSaveError(error instanceof Error ? error.message : String(error));
        // 抛回给 SubagentModelOverrideControl：由控件回滚未落盘的本地选择状态。
        throw error;
      }
      setWorkerAgent((previous) => {
        const nextInherit = Boolean(config.inheritParent && !modelSelection);
        if (!previous) {
          return {
            id: "built-in:built-in:worker",
            name: "worker",
            description: "",
            scope: "built-in",
            source: "built-in",
            enabled: true,
            readOnly: true,
            systemPrompt: "",
            path: "built-in:worker",
            tools: ["*"],
            modelSelection,
            modelSelectionOverride: modelSelection,
            ...(nextInherit ? { inheritParentModel: true } : {}),
          };
        }
        return {
          ...previous,
          modelSelection,
          modelSelectionOverride: modelSelection,
          inheritParentModel: nextInherit ? true : undefined,
        };
      });
      setReloadVersion((version) => version + 1);
    },
    [services.subagentsService],
  );

  return (
    <section className="space-y-3" data-testid="settings-model-collaboration-worker-default">
      <div className="space-y-1">
        <h3 className="text-ui-lg font-semibold text-foreground">
          {intl.formatMessage({ id: "settings.modelCollaboration.workerDefault.title" })}
        </h3>
        <p className="max-w-3xl text-ui-base leading-6 text-foreground-subtle">
          {intl.formatMessage({ id: "settings.modelCollaboration.workerDefault.description" })}
        </p>
      </div>
      <SettingsGroupCard>
        <SettingsRow
          controlLayout="wide"
          label={intl.formatMessage({ id: "settings.modelCollaboration.workerDefault.rowLabel" })}
          description={intl.formatMessage({
            id: "settings.modelCollaboration.workerDefault.rowDescription",
          })}
          control={
            workerAgent ? (
              <SubagentModelOverrideControl
                agent={workerAgent}
                disabled={false}
                modelGroups={modelGroups}
                modelSelectionView={modelSelectionView}
                modelCatalogStatus={modelCatalogStatus}
                onModelOverrideChange={handleModelOverrideChange}
              />
            ) : (
              <span className="text-ui-sm text-foreground-subtle">
                {intl.formatMessage({
                  id: loadingAgent
                    ? "common.loading"
                    : "settings.subagents.reasoningUnavailable",
                })}
              </span>
            )
          }
        />
        {loadError || saveError ? (
          <div className="border-t border-border px-4 py-3">
            <Alert variant="destructive">
              <AlertDescription data-testid="settings-model-collaboration-worker-default-error">
                {saveError ?? loadError}
              </AlertDescription>
            </Alert>
          </div>
        ) : null}
      </SettingsGroupCard>
    </section>
  );
}
