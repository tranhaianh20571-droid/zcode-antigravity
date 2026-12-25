import { useCallback, useEffect, useMemo, useState, type ChangeEvent } from "react";
import { Loader2, Settings } from "lucide-react";
import { CLAUDE_MEM_MIN_SAFE_BUN_VERSION_WINDOWS } from "@zcode/shared";
import type {
  ClaudeMemObservation,
  ClaudeMemProjectSummary,
  ClaudeMemSearchInput,
  ClaudeMemSearchResult,
  ClaudeMemStatus,
} from "@zcode/shared";
import {
  TID_CLAUDE_MEM_CHECK_CONFIG,
  TID_CLAUDE_MEM_PLUGIN_UPDATE_BANNER,
  TID_CLAUDE_MEM_RECOVERY_BANNER,
  TID_CLAUDE_MEM_REMOTE_NOTICE,
  TID_CLAUDE_MEM_RESTART_WORKER,
  TID_CLAUDE_MEM_SETTINGS_GEAR,
  TID_CLAUDE_MEM_UPGRADE_BUN,
  TID_CLAUDE_MEM_UPGRADE_PLUGIN,
  TID_SETTINGS_CLAUDE_MEM_SECTION,
  TID_SETTINGS_MEMORY_SWITCH,
} from "@zcode/shared/test-ids";
import { Alert, AlertDescription } from "@/components/ui/alert.js";
import { Button } from "@/components/ui/button.js";
import { Switch } from "@/components/ui/switch.js";
import { useOptionalZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { resolveClaudeMemUiState } from "@/settings/claudeMemViewState.js";
import { ClaudeMemMemoryBrowser } from "@/settings/ClaudeMemMemoryBrowser.js";
import { ClaudeMemOnboardingCard } from "@/settings/ClaudeMemOnboardingCard.js";
import { ClaudeMemSettingsDrawer } from "@/settings/ClaudeMemSettingsDrawer.js";
import {
  decodeClaudeMemModelValue,
  encodeClaudeMemModelValue,
  filterClaudeMemModelOptions,
  getClaudeMemModelOptionValue,
  readClaudeMemErrorMessage,
  resolveClaudeMemDrawerToggles,
  type ClaudeMemModelOption,
  type ClaudeMemModelSelection,
} from "@/settings/claudeMemSettingsTypes.js";

export {
  decodeClaudeMemModelValue,
  encodeClaudeMemModelValue,
  type ClaudeMemModelOption,
  type ClaudeMemModelSelection,
} from "@/settings/claudeMemSettingsTypes.js";

export interface ClaudeMemSettingsViewProps {
  readonly isDesktop?: boolean;
  readonly status?: Partial<ClaudeMemStatus> | null;
  readonly claudeMemStatus?: Partial<ClaudeMemStatus> | null;
  readonly loading?: boolean;
  readonly error?: string | null;
  readonly enabled?: boolean;
  readonly claudeMemEnabled?: boolean;
  readonly modelOptions?: readonly ClaudeMemModelOption[];
  readonly selectedModelValue?: string | null;
  readonly drawerOpen?: boolean;
  readonly defaultDrawerOpen?: boolean;
  readonly defaultQuery?: string;
  readonly initialQuery?: string;
  readonly defaultProject?: string;
  readonly projects?: readonly ClaudeMemProjectSummary[];
  readonly initialProjects?: readonly ClaudeMemProjectSummary[];
  readonly observations?: readonly ClaudeMemObservation[];
  readonly initialObservations?: readonly ClaudeMemObservation[];
  readonly totalObservations?: number;
  readonly initialTotalObservations?: number;
  readonly selectedObservation?: ClaudeMemObservation | null;
  readonly observationDetail?: ClaudeMemObservation | null;
  readonly dashboardUrl?: string;
  readonly readOnly?: boolean;
  readonly onSelectModel?: (value: string) => void;
  readonly onInstallAndEnable?: (input: ClaudeMemModelSelection | null) => Promise<void> | void;
  readonly onInstall?: (input: ClaudeMemModelSelection | null) => Promise<void> | void;
  readonly onToggleEnabled?: (enabled: boolean) => Promise<void> | void;
  readonly onToggleClaudeMem?: (enabled: boolean) => Promise<void> | void;
  readonly onClaudeMemEnabledChange?: (enabled: boolean) => Promise<void> | void;
  readonly onMemoryEnabledChange?: (enabled: boolean) => Promise<void> | void;
  readonly onRestartWorker?: () => Promise<void> | void;
  readonly onStopWorker?: () => Promise<void> | void;
  readonly onCheckConfig?: () => Promise<void> | void;
  readonly onUpgradeBun?: () => Promise<void> | void;
  readonly onCheckPluginUpdate?: () => Promise<void> | void;
  readonly onUpgradePlugin?: () => Promise<void> | void;
  readonly onOpenDashboard?: () => Promise<void> | void;
  readonly onUninstall?: (options?: { readonly deleteData?: boolean }) => Promise<void> | void;
  readonly onRerunSetup?: () => void;
  readonly onToggleSearchByMeaning?: (enabled: boolean) => Promise<void> | void;
  readonly onToggleRedact?: (enabled: boolean) => Promise<void> | void;
  readonly onToggleRulesInject?: (enabled: boolean) => Promise<void> | void;
  readonly onToggleAutoUpdate?: (enabled: boolean) => Promise<void> | void;
  readonly onUpdateObserverModel?: (input: ClaudeMemModelSelection) => Promise<void> | void;
  readonly onSaveObserverModel?: (input: ClaudeMemModelSelection) => Promise<void> | void;
  readonly onSearch?: (input: ClaudeMemSearchInput) => Promise<ClaudeMemSearchResult>;
  readonly onGetObservation?: (id: string) => Promise<ClaudeMemObservation | null>;
  readonly onDeleteObservation?: (id: string) => Promise<boolean | void>;
  readonly onRefresh?: () => Promise<void> | void;
  readonly onDrawerOpenChange?: (open: boolean) => void;
}

const EMPTY_MODEL_OPTIONS: readonly ClaudeMemModelOption[] = [];

export function ClaudeMemSettingsView(props: ClaudeMemSettingsViewProps) {
  const {
    status: statusProp,
    claudeMemStatus,
    isDesktop: isDesktopProp,
    enabled: enabledProp,
    claudeMemEnabled,
    modelOptions: modelOptionsProp,
    selectedModelValue: selectedModelValueProp,
    defaultDrawerOpen,
    drawerOpen: drawerOpenProp,
    loading,
    error: errorProp,
    onSelectModel,
    onInstallAndEnable,
    onInstall,
    onToggleEnabled,
    onToggleClaudeMem,
    onClaudeMemEnabledChange,
    onMemoryEnabledChange,
    onRestartWorker,
    onCheckConfig,
    onUpgradeBun,
    onCheckPluginUpdate,
    onUpgradePlugin,
    onSaveObserverModel,
    onUpdateObserverModel,
    onToggleSearchByMeaning,
    onToggleRedact,
    onToggleRulesInject,
    onToggleAutoUpdate,
    onUninstall,
    onDrawerOpenChange,
  } = props;
  const { intl } = useOptionalZCodeIntl();
  const status = statusProp ?? claudeMemStatus ?? null;
  const isDesktop = isDesktopProp !== false;
  const enabled = enabledProp ?? claudeMemEnabled ?? status?.enabled;
  const uiState = useMemo(
    () =>
      resolveClaudeMemUiState({
        isDesktop,
        status,
        loading,
        error: errorProp,
        enabled,
      }),
    [enabled, errorProp, isDesktop, loading, status],
  );
  const modelOptions = useMemo(
    () => filterClaudeMemModelOptions(modelOptionsProp ?? EMPTY_MODEL_OPTIONS),
    [modelOptionsProp],
  );
  const drawerToggles = useMemo(() => resolveClaudeMemDrawerToggles(status), [status]);

  const initialSelectedModel = useMemo(() => {
    if (selectedModelValueProp !== undefined && selectedModelValueProp !== null) {
      return selectedModelValueProp;
    }
    if (status?.observerProviderId && status?.observerModelId) {
      return encodeClaudeMemModelValue({
        providerId: status.observerProviderId,
        modelId: status.observerModelId,
      });
    }
    const first = modelOptions[0];
    return first ? getClaudeMemModelOptionValue(first) : "";
  }, [modelOptions, selectedModelValueProp, status?.observerModelId, status?.observerProviderId]);
  const [selectedModelValue, setSelectedModelValue] = useState(initialSelectedModel);
  const [drawerModelValue, setDrawerModelValue] = useState(initialSelectedModel);
  useEffect(() => {
    if (selectedModelValueProp !== undefined && selectedModelValueProp !== null) {
      setSelectedModelValue(selectedModelValueProp);
      setDrawerModelValue(selectedModelValueProp);
      return;
    }
    if (status?.observerProviderId && status?.observerModelId) {
      const value = encodeClaudeMemModelValue({
        providerId: status.observerProviderId,
        modelId: status.observerModelId,
      });
      setSelectedModelValue(value);
      setDrawerModelValue(value);
      return;
    }
    const first = modelOptions[0];
    if (first) {
      const value = getClaudeMemModelOptionValue(first);
      setSelectedModelValue((current) => current || value);
      setDrawerModelValue((current) => current || value);
    }
  }, [modelOptions, selectedModelValueProp, status?.observerModelId, status?.observerProviderId]);

  const [localDrawerOpen, setLocalDrawerOpen] = useState(defaultDrawerOpen ?? false);
  const drawerOpen = drawerOpenProp ?? localDrawerOpen;
  const setDrawerOpen = useCallback(
    (open: boolean) => {
      setLocalDrawerOpen(open);
      onDrawerOpenChange?.(open);
    },
    [onDrawerOpenChange],
  );
  const [installing, setInstalling] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [upgradingBun, setUpgradingBun] = useState(false);
  const [checkingPluginUpdate, setCheckingPluginUpdate] = useState(false);
  const [upgradingPlugin, setUpgradingPlugin] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const handleModelChange = useCallback(
    (event: ChangeEvent<HTMLSelectElement>) => {
      const value = event.target.value;
      setSelectedModelValue(value);
      onSelectModel?.(value);
    },
    [onSelectModel],
  );
  const handleDrawerModelChange = useCallback((event: ChangeEvent<HTMLSelectElement>) => {
    setDrawerModelValue(event.target.value);
  }, []);
  const handleInstall = useCallback(async () => {
    const selection = decodeClaudeMemModelValue(selectedModelValue);
    const handler = onInstallAndEnable ?? onInstall;
    setActionError(null);
    setInstalling(true);
    try {
      await handler?.(selection);
    } catch (error) {
      const message = readClaudeMemErrorMessage(error);
      setActionError(message);
      logger.warn("[claude-mem-settings] 安装 claude-mem 失败", { error: message });
    } finally {
      setInstalling(false);
    }
  }, [onInstall, onInstallAndEnable, selectedModelValue]);
  const handleToggle = useCallback(
    async (nextEnabled: boolean) => {
      const handler =
        onToggleEnabled ?? onToggleClaudeMem ?? onClaudeMemEnabledChange ?? onMemoryEnabledChange;
      setActionError(null);
      setToggling(true);
      try {
        await handler?.(nextEnabled);
      } catch (error) {
        const message = readClaudeMemErrorMessage(error);
        setActionError(message);
        logger.warn("[claude-mem-settings] 保存记忆开关失败", { error: message });
      } finally {
        setToggling(false);
      }
    },
    [onClaudeMemEnabledChange, onMemoryEnabledChange, onToggleClaudeMem, onToggleEnabled],
  );
  const handleRestart = useCallback(async () => {
    setActionError(null);
    try {
      await onRestartWorker?.();
    } catch (error) {
      const message = readClaudeMemErrorMessage(error);
      setActionError(message);
      logger.warn("[claude-mem-settings] 重启 Worker 失败", { error: message });
    }
  }, [onRestartWorker]);
  const handleCheckConfig = useCallback(async () => {
    setActionError(null);
    try {
      await onCheckConfig?.();
    } catch (error) {
      const message = readClaudeMemErrorMessage(error);
      setActionError(message);
      logger.warn("[claude-mem-settings] 检查记忆配置失败", { error: message });
    }
  }, [onCheckConfig]);
  const handleUpgradeBun = useCallback(async () => {
    if (!onUpgradeBun || upgradingBun) return;
    setActionError(null);
    setUpgradingBun(true);
    try {
      await onUpgradeBun();
    } catch (error) {
      const message = readClaudeMemErrorMessage(error);
      setActionError(message);
      logger.warn("[claude-mem-settings] 一键升级 Bun 失败", { error: message });
    } finally {
      setUpgradingBun(false);
    }
  }, [onUpgradeBun, upgradingBun]);
  const handleCheckPluginUpdate = useCallback(async () => {
    if (!onCheckPluginUpdate || checkingPluginUpdate) return;
    setActionError(null);
    setCheckingPluginUpdate(true);
    try {
      await onCheckPluginUpdate();
    } catch (error) {
      const message = readClaudeMemErrorMessage(error);
      setActionError(message);
      logger.warn("[claude-mem-settings] 检查 claude-mem 更新失败", { error: message });
    } finally {
      setCheckingPluginUpdate(false);
    }
  }, [checkingPluginUpdate, onCheckPluginUpdate]);
  const handleUpgradePlugin = useCallback(async () => {
    if (!onUpgradePlugin || upgradingPlugin) return;
    setActionError(null);
    setUpgradingPlugin(true);
    try {
      await onUpgradePlugin();
    } catch (error) {
      const message = readClaudeMemErrorMessage(error);
      setActionError(message);
      logger.warn("[claude-mem-settings] 更新 claude-mem 插件失败", { error: message });
    } finally {
      setUpgradingPlugin(false);
    }
  }, [onUpgradePlugin, upgradingPlugin]);
  const handleSaveObserverModel = useCallback(async () => {
    const selection = decodeClaudeMemModelValue(drawerModelValue);
    if (!selection) return;
    const handler = onUpdateObserverModel ?? onSaveObserverModel;
    setActionError(null);
    try {
      await handler?.(selection);
    } catch (error) {
      const message = readClaudeMemErrorMessage(error);
      setActionError(message);
      logger.warn("[claude-mem-settings] 更新记忆总结模型失败", { error: message });
    }
  }, [drawerModelValue, onSaveObserverModel, onUpdateObserverModel]);
  const handleToggleSearchByMeaning = useCallback(
    async (checked: boolean) => {
      setActionError(null);
      try {
        await onToggleSearchByMeaning?.(checked);
      } catch (error) {
        const message = readClaudeMemErrorMessage(error);
        setActionError(message);
        logger.warn("[claude-mem-settings] 切换本地语义检索失败", { error: message });
      }
    },
    [onToggleSearchByMeaning],
  );
  const handleToggleRedact = useCallback(
    async (checked: boolean) => {
      setActionError(null);
      try {
        await onToggleRedact?.(checked);
      } catch (error) {
        const message = readClaudeMemErrorMessage(error);
        setActionError(message);
        logger.warn("[claude-mem-settings] 切换敏感信息自动脱敏失败", { error: message });
      }
    },
    [onToggleRedact],
  );
  const handleToggleRulesInject = useCallback(
    async (checked: boolean) => {
      setActionError(null);
      try {
        await onToggleRulesInject?.(checked);
      } catch (error) {
        const message = readClaudeMemErrorMessage(error);
        setActionError(message);
        logger.warn("[claude-mem-settings] 切换规则智能注入失败", { error: message });
      }
    },
    [onToggleRulesInject],
  );
  const handleToggleAutoUpdate = useCallback(
    async (checked: boolean) => {
      setActionError(null);
      try {
        await onToggleAutoUpdate?.(checked);
      } catch (error) {
        const message = readClaudeMemErrorMessage(error);
        setActionError(message);
        logger.warn("[claude-mem-settings] 切换自动更新开关失败", { error: message });
      }
    },
    [onToggleAutoUpdate],
  );
  const handleUninstall = useCallback(
    async (options?: { readonly deleteData?: boolean }) => {
      setActionError(null);
      try {
        await onUninstall?.(options);
      } catch (error) {
        const message = readClaudeMemErrorMessage(error);
        setActionError(message);
        logger.warn("[claude-mem-settings] 卸载 claude-mem 失败", { error: message });
      }
    },
    [onUninstall],
  );

  const recoveryReason = useMemo(() => {
    const reason = uiState.degradedReason;
    if (reason === "worker_unreachable") {
      return intl.formatMessage({
        id: "settings.memory.claudeMem.recovery.reason.worker_unreachable",
      });
    }
    if (reason === "observer_credentials_invalid") {
      return intl.formatMessage({
        id: "settings.memory.claudeMem.recovery.reason.observer_credentials_invalid",
      });
    }
    return intl.formatMessage({ id: "settings.memory.claudeMem.recovery.reason.generic" });
  }, [intl, uiState.degradedReason]);

  const totalForSummary = props.totalObservations ?? props.initialTotalObservations ?? 0;
  const headerStatusSummary = useMemo(() => {
    const modelLabel =
      uiState.observerModelLabel ??
      intl.formatMessage({ id: "settings.memory.claudeMem.status.unknownModel" });
    return intl.formatMessage(
      { id: "settings.memory.claudeMem.status.summary" },
      { model: modelLabel, count: totalForSummary },
    );
  }, [intl, totalForSummary, uiState.observerModelLabel]);

  const bunLeakWarningBanner =
    !uiState.isRemote && status?.bunLeakWarning === true ? (
      <div
        data-testid="claude-mem-bun-leak-warning"
        role="status"
        className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-ui-sm text-foreground"
      >
        <span className="min-w-0 flex-1">
          {intl.formatMessage(
            { id: "settings.memory.claudeMem.bunLeakWarning" },
            {
              version: status.bunVersion?.trim() || "?",
              minVersion: CLAUDE_MEM_MIN_SAFE_BUN_VERSION_WINDOWS,
            },
          )}
        </span>
        {onUpgradeBun ? (
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={props.loading || upgradingBun || installing || toggling || props.readOnly}
              data-testid={TID_CLAUDE_MEM_UPGRADE_BUN}
              onClick={() => {
                void handleUpgradeBun();
              }}
            >
              {upgradingBun ? (
                <>
                  <Loader2 className="mr-1.5 size-3.5 animate-spin" aria-hidden="true" />
                  {intl.formatMessage({ id: "settings.memory.claudeMem.bunUpgrade.upgrading" })}
                </>
              ) : (
                intl.formatMessage({ id: "settings.memory.claudeMem.bunUpgrade.action" })
              )}
            </Button>
          </div>
        ) : null}
      </div>
    ) : null;

  const pluginUpdateBanner =
    !uiState.isRemote && status?.pluginUpdateAvailable === true && status.latestPluginVersion ? (
      <div
        data-testid={TID_CLAUDE_MEM_PLUGIN_UPDATE_BANNER}
        role="status"
        className={
          status.pluginUpdateMajor
            ? "flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-ui-sm text-foreground"
            : "flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface px-3 py-2 text-ui-sm text-foreground"
        }
      >
        <span className="min-w-0 flex-1">
          {intl.formatMessage(
            {
              id: status.pluginUpdateMajor
                ? "settings.memory.claudeMem.pluginUpdate.majorAvailable"
                : "settings.memory.claudeMem.pluginUpdate.available",
            },
            {
              latest: status.latestPluginVersion,
              current: status.pluginVersion?.trim() || "?",
            },
          )}
        </span>
        {onUpgradePlugin ? (
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={
                props.loading || upgradingPlugin || installing || toggling || props.readOnly
              }
              data-testid={TID_CLAUDE_MEM_UPGRADE_PLUGIN}
              onClick={() => {
                void handleUpgradePlugin();
              }}
            >
              {upgradingPlugin ? (
                <>
                  <Loader2 className="mr-1.5 size-3.5 animate-spin" aria-hidden="true" />
                  {intl.formatMessage({ id: "settings.memory.claudeMem.pluginUpdate.updating" })}
                </>
              ) : (
                intl.formatMessage({ id: "settings.memory.claudeMem.pluginUpdate.action" })
              )}
            </Button>
          </div>
        ) : null}
      </div>
    ) : null;

  const errorMessage = actionError ?? props.error ?? null;
  const masterSwitch = (
    <Switch
      aria-label={intl.formatMessage({ id: "settings.memory.claudeMem.masterLabel" })}
      checked={uiState.masterSwitchEnabled}
      disabled={props.loading || toggling || props.readOnly}
      data-testid={TID_SETTINGS_MEMORY_SWITCH}
      data-role="claude-mem-master-switch"
      onCheckedChange={(checked) => {
        void handleToggle(checked);
      }}
    />
  );

  const renderMasterHeader = (withGear: boolean) => (
    <div
      className="flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3"
      data-testid="claude-mem-master-header"
    >
      <div className="flex min-w-0 items-center gap-3">
        {masterSwitch}
        <div className="min-w-0">
          <div className="text-ui-base font-medium text-foreground">
            {intl.formatMessage({ id: "settings.memory.claudeMem.masterLabel" })}
          </div>
          <div className="truncate text-ui-sm text-foreground-subtle">{headerStatusSummary}</div>
        </div>
      </div>
      {withGear ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-md"
          aria-label={intl.formatMessage({ id: "settings.memory.claudeMem.settings" })}
          data-testid={TID_CLAUDE_MEM_SETTINGS_GEAR}
          onClick={() => setDrawerOpen(!drawerOpen)}
        >
          <Settings className="size-4" aria-hidden="true" />
        </Button>
      ) : null}
    </div>
  );

  if (uiState.isRemote) {
    return (
      <section
        className="space-y-3"
        data-testid={TID_SETTINGS_CLAUDE_MEM_SECTION}
        data-view-state={uiState.viewState}
        data-remote="true"
        aria-label={intl.formatMessage({ id: "settings.memory.claudeMem.title" })}
      >
        {renderMasterHeader(false)}
        <div
          data-testid={TID_CLAUDE_MEM_REMOTE_NOTICE}
          className="rounded-xl border border-dashed border-border px-4 py-6 text-center text-ui-base text-foreground-subtle"
        >
          {intl.formatMessage({ id: "settings.memory.claudeMem.remoteNotice" })}
        </div>
      </section>
    );
  }

  if (uiState.viewState === "unconfigured") {
    return (
      <section
        className="space-y-3"
        data-testid={TID_SETTINGS_CLAUDE_MEM_SECTION}
        data-view-state="unconfigured"
        aria-label={intl.formatMessage({ id: "settings.memory.claudeMem.title" })}
      >
        {bunLeakWarningBanner}
        <ClaudeMemOnboardingCard
          uiState={uiState}
          modelOptions={modelOptions}
          selectedModelValue={selectedModelValue}
          installing={installing}
          errorMessage={errorMessage}
          readOnly={props.readOnly}
          onModelChange={handleModelChange}
          onInstall={() => {
            void handleInstall();
          }}
        />
      </section>
    );
  }

  return (
    <section
      className="space-y-3"
      data-testid={TID_SETTINGS_CLAUDE_MEM_SECTION}
      data-view-state={uiState.viewState}
      aria-label={intl.formatMessage({ id: "settings.memory.claudeMem.title" })}
    >
      {renderMasterHeader(uiState.showSettingsDrawerTrigger)}
      {bunLeakWarningBanner}
      {pluginUpdateBanner}
      {uiState.showRecoveryBanner ? (
        <div
          data-testid={TID_CLAUDE_MEM_RECOVERY_BANNER}
          className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-ui-sm text-foreground"
        >
          <span className="min-w-0 flex-1 truncate">{recoveryReason}</span>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid={TID_CLAUDE_MEM_RESTART_WORKER}
              onClick={() => {
                void handleRestart();
              }}
            >
              {intl.formatMessage({ id: "settings.memory.claudeMem.recovery.restart" })}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid={TID_CLAUDE_MEM_CHECK_CONFIG}
              onClick={() => {
                void handleCheckConfig();
              }}
            >
              {intl.formatMessage({ id: "settings.memory.claudeMem.recovery.checkConfig" })}
            </Button>
          </div>
        </div>
      ) : null}
      {errorMessage ? (
        <Alert data-testid="claude-mem-action-error">
          <AlertDescription>{errorMessage}</AlertDescription>
        </Alert>
      ) : null}
      {drawerOpen && uiState.showSettingsDrawerTrigger ? (
        <ClaudeMemSettingsDrawer
          modelOptions={modelOptions}
          drawerModelValue={drawerModelValue}
          searchByMeaning={drawerToggles.searchByMeaning}
          redactEnabled={drawerToggles.redactEnabled}
          rulesInjectMode={drawerToggles.rulesInjectMode}
          autoUpdateEnabled={drawerToggles.autoUpdateEnabled}
          pluginVersion={status?.pluginVersion}
          latestPluginVersion={status?.latestPluginVersion}
          pluginUpdateAvailable={status?.pluginUpdateAvailable}
          checkingPluginUpdate={checkingPluginUpdate}
          upgradingPlugin={upgradingPlugin}
          readOnly={props.readOnly}
          onModelChange={handleDrawerModelChange}
          onSaveModel={() => {
            void handleSaveObserverModel();
          }}
          onToggleSearchByMeaning={(checked) => {
            void handleToggleSearchByMeaning(checked);
          }}
          onToggleRedact={(checked) => {
            void handleToggleRedact(checked);
          }}
          onToggleRulesInject={(checked) => {
            void handleToggleRulesInject(checked);
          }}
          onToggleAutoUpdate={(checked) => {
            void handleToggleAutoUpdate(checked);
          }}
          onCheckPluginUpdate={
            onCheckPluginUpdate
              ? () => {
                  void handleCheckPluginUpdate();
                }
              : undefined
          }
          onUpgradePlugin={
            onUpgradePlugin
              ? () => {
                  void handleUpgradePlugin();
                }
              : undefined
          }
          onRestart={() => {
            void handleRestart();
          }}
          onStop={() => {
            void props.onStopWorker?.();
          }}
          onOpenDashboard={() => {
            void props.onOpenDashboard?.();
          }}
          onRerunSetup={() => props.onRerunSetup?.()}
          onUninstall={(options) => {
            void handleUninstall(options);
          }}
          onClose={() => setDrawerOpen(false)}
        />
      ) : null}
      {uiState.showMemoryBrowser ? (
        <ClaudeMemMemoryBrowser
          projects={props.projects}
          initialProjects={props.initialProjects}
          observations={props.observations}
          initialObservations={props.initialObservations}
          totalObservations={props.totalObservations}
          initialTotalObservations={props.initialTotalObservations}
          selectedObservation={props.selectedObservation}
          observationDetail={props.observationDetail}
          defaultQuery={props.defaultQuery}
          initialQuery={props.initialQuery}
          defaultProject={props.defaultProject}
          readOnly={props.readOnly}
          onSearch={props.onSearch}
          onGetObservation={props.onGetObservation}
          onDeleteObservation={props.onDeleteObservation}
          onRefresh={props.onRefresh}
        />
      ) : null}
    </section>
  );
}

export const ClaudeMemSettingsSection = ClaudeMemSettingsView;
