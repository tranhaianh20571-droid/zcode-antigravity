import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  ClaudeMemDiagnosticsResult,
  ClaudeMemInstallInput,
  ClaudeMemObservationLookupOptions,
  ClaudeMemProjectSummary,
  ClaudeMemSearchInput,
  ClaudeMemSearchResult,
  ClaudeMemSettingsPatch,
  ClaudeMemStatus,
} from "@zcode/shared";
import type { IMemoryService, IServiceAccessor } from "@zcode/services";
import type { ProviderSettingsView } from "@zcode/services";
import { Alert, AlertDescription } from "@/components/ui/alert.js";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { ServiceProvider } from "@/hooks/useServices.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useSettings, updateSettingsAndRefreshSnapshot } from "@/hooks/useSettingService.js";
import { useOptionalZCodeIntl } from "@/i18n/IntlProvider.js";
import { runUserActionAsync } from "@/lib/userActionTelemetry.js";
import { logger } from "@/logger.js";
import {
  SettingsScopeBlockedNotice,
  resolveSettingsScopeBlock,
  useSettingsScope,
  type SettingsScopeDevice,
} from "@/settings-scope/index.js";
import { PluginScopeMenu } from "@/settings/PluginScopeMenu.js";
import {
  ClaudeMemSettingsView,
  type ClaudeMemModelOption,
  type ClaudeMemModelSelection,
  type ClaudeMemSettingsViewProps,
} from "@/settings/ClaudeMemSettingsView.js";
import {
  formatClaudeMemBytes,
  isAntigravityAcpClaudeMemProvider,
  persistClaudeMemDrawerToggle,
  resolveClaudeMemDashboardUrl,
} from "@/settings/claudeMemSettingsTypes.js";

interface MemorySettingsPageProps {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
  isDesktop: boolean;
  workspaceDisplayNames: readonly string[];
}

const LOCAL_MEMORY_DEVICE = { kind: "local" } as const;

export function MemorySettingsPage(props: MemorySettingsPageProps) {
  const services = useBaseWorkspaceServices();
  // 手机保留当前 Host 的入口，不挂载桌面设备目录或申请 source-settings attachment。
  if (props.isDesktop) return <DesktopMemorySettingsPage {...props} />;
  return (
    <ServiceProvider services={services}>
      <MemoryDeviceSettings
        services={services}
        device={LOCAL_MEMORY_DEVICE}
        isDesktop={false}
        workspaceDisplayNames={props.workspaceDisplayNames}
      />
    </ServiceProvider>
  );
}

/** 设备选择与其他配置页同源；开关属于设备，不提供项目级选项。 */
function DesktopMemorySettingsPage({
  workspacePath,
  workspaceIdentity,
  isDesktop,
  workspaceDisplayNames,
}: MemorySettingsPageProps) {
  const scope = useSettingsScope({ workspacePath, workspaceIdentity });
  const groups = useMemo(
    () =>
      scope.groups
        .map((group) => ({
          ...group,
          options: group.options.filter((option) => option.kind === "user"),
        }))
        .filter((group) => group.options.length > 0),
    [scope.groups],
  );
  const blocked = resolveSettingsScopeBlock(scope, true);
  const user = scope.user.status === "ready" ? scope.user : null;

  return (
    <div className="space-y-6">
      {isDesktop ? (
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          <PluginScopeMenu
            groups={groups}
            selectedScopeKey={scope.selectedScopeKey}
            selectedDevice={scope.device}
            triggerTestId="settings-memory-device-trigger"
            onScopeKeyChange={scope.setSelectedScopeKey}
          />
        </div>
      ) : null}
      {blocked ? (
        <SettingsScopeBlockedNotice state={blocked} device={scope.device} />
      ) : user ? (
        // 切换设备时卸载旧投影，防止旧开关、保存错误和 catalog 短暂显示在新设备下。
        <ServiceProvider services={user.unscopedServices} key={scope.selectedScopeKey}>
          <MemoryDeviceSettings
            services={user.unscopedServices}
            device={scope.device}
            isDesktop={isDesktop}
            workspaceDisplayNames={workspaceDisplayNames}
          />
        </ServiceProvider>
      ) : null}
    </div>
  );
}

type ClaudeMemMemoryService = Pick<
  IMemoryService,
  | "getClaudeMemStatus"
  | "installClaudeMem"
  | "upgradeClaudeMemBun"
  | "checkClaudeMemPluginUpdate"
  | "upgradeClaudeMemPlugin"
  | "pruneClaudeMemStorage"
  | "clearClaudeMemProject"
  | "setClaudeMemEnabled"
  | "updateClaudeMemSettings"
  | "restartClaudeMemWorker"
  | "stopClaudeMemWorker"
  | "uninstallClaudeMem"
  | "checkClaudeMemHealth"
  | "diagnoseClaudeMem"
  | "listClaudeMemProjects"
  | "searchClaudeMemObservations"
  | "getClaudeMemObservation"
  | "deleteClaudeMemObservation"
>;

function extractModelOptions(view: ProviderSettingsView): ClaudeMemModelOption[] {
  const options: ClaudeMemModelOption[] = [];
  for (const provider of view.providers) {
    if (!provider.enabled || !provider.executable) continue;
    const apiType = provider.effectiveConfig.api?.type?.trim().toLowerCase();
    // 合规边界：Antigravity ACP 账号凭据仅限官方运行时，绝不作为后台 Observer 模型。
    if (isAntigravityAcpClaudeMemProvider(provider.providerId, apiType)) continue;
    for (const model of provider.models) {
      if (!model.enabled || !model.executable) continue;
      options.push({
        providerId: provider.providerId,
        modelId: model.modelId,
        providerLabel: provider.providerName?.trim() || provider.providerId,
        modelLabel: model.modelId,
        ...(apiType ? { apiType } : {}),
      });
    }
  }
  return options;
}

function MemoryDeviceSettings({
  services,
  device,
  isDesktop,
  workspaceDisplayNames,
}: {
  services: IServiceAccessor;
  device: SettingsScopeDevice;
  isDesktop: boolean;
  workspaceDisplayNames: readonly string[];
}) {
  const { intl } = useOptionalZCodeIntl();
  const platform = useOptionalPlatform();
  const { settings, loading, error, refresh } = useSettings({ services });
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [status, setStatus] = useState<Partial<ClaudeMemStatus> | null>(null);
  const [projects, setProjects] = useState<readonly ClaudeMemProjectSummary[]>([]);
  const [rerunOnboarding, setRerunOnboarding] = useState(false);
  const [statusLoading, setStatusLoading] = useState(false);
  const [modelOptions, setModelOptions] = useState<readonly ClaudeMemModelOption[]>([]);
  const isLocal = device.kind === "local";
  const memoryService = services.memoryService;
  const claudeMemAvailable =
    typeof memoryService.getClaudeMemStatus === "function" &&
    typeof memoryService.installClaudeMem === "function";
  const canUpgradeBun = typeof memoryService.upgradeClaudeMemBun === "function";
  const canCheckPluginUpdate = typeof memoryService.checkClaudeMemPluginUpdate === "function";
  const canUpgradePlugin = typeof memoryService.upgradeClaudeMemPlugin === "function";
  const canPruneStorage = typeof memoryService.pruneClaudeMemStorage === "function";
  const canClearProject = typeof memoryService.clearClaudeMemProject === "function";
  const canDiagnose = typeof memoryService.diagnoseClaudeMem === "function";
  const canViewLocalMemories = isDesktop && isLocal;

  const refreshStatus = useCallback(async () => {
    if (!claudeMemAvailable) return;
    setStatusLoading(true);
    try {
      const next = await memoryService.getClaudeMemStatus?.();
      if (next) setStatus(next);
      if (typeof memoryService.listClaudeMemProjects === "function") {
        const nextProjects = await memoryService.listClaudeMemProjects().catch(() => undefined);
        if (nextProjects) setProjects(nextProjects);
      }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setSaveError((current) => current ?? message);
      logger.warn("[memory-settings] 读取 claude-mem 状态失败", { error: message });
    } finally {
      setStatusLoading(false);
    }
  }, [claudeMemAvailable, memoryService]);

  useEffect(() => {
    if (!canViewLocalMemories || !claudeMemAvailable) return;
    void refreshStatus();
  }, [canViewLocalMemories, claudeMemAvailable, refreshStatus]);

  useEffect(() => {
    if (!canViewLocalMemories) return;
    let cancelled = false;
    const providerSettingsService = services.providerSettingsService as
      | { getView?: () => Promise<ProviderSettingsView> }
      | undefined;
    if (!providerSettingsService?.getView) return;
    void providerSettingsService
      .getView()
      .then((view) => {
        if (cancelled) return;
        setModelOptions(extractModelOptions(view));
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        const message = cause instanceof Error ? cause.message : String(cause);
        logger.warn("[memory-settings] 读取已配置模型列表失败", { error: message });
      });
    return () => {
      cancelled = true;
    };
  }, [canViewLocalMemories, services.providerSettingsService]);

  const persistClaudeMemSettings = useCallback(
    async (patch: { claudeMemEnabled: boolean; memoryEnabled?: boolean }) => {
      await updateSettingsAndRefreshSnapshot({
        settingService: services.settingService,
        patch,
      });
      if (isLocal) {
        await services.onboardingRecordService
          ?.updateRecordPreferences({ memoryEnabled: patch.claudeMemEnabled })
          .catch((cause: unknown) => logger.warn("[memory-settings] 回写引导记录失败", cause));
      }
    },
    [isLocal, services],
  );

  const onToggleClaudeMemEnabled = useCallback(
    async (enabled: boolean) => {
      setSaving(true);
      setSaveError(null);
      try {
        await runUserActionAsync({
          input: { featureId: "settings.memory", action: "toggle_memory", trigger: "switch" },
          operation: async () => {
            if (claudeMemAvailable) {
              await memoryService.setClaudeMemEnabled?.(enabled);
            }
            await persistClaudeMemSettings({
              claudeMemEnabled: enabled,
              ...(enabled ? { memoryEnabled: false } : {}),
            });
            await refreshStatus();
          },
          completed: {
            resultSource: "shared_settings",
            stateAfter: enabled ? "enabled" : "disabled",
          },
          failureStage: "settings_commit",
        });
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        setSaveError(message);
        logger.warn("[memory-settings] 保存设备记忆开关失败", { device, error: message });
        throw cause;
      } finally {
        setSaving(false);
      }
    },
    [claudeMemAvailable, device, memoryService, persistClaudeMemSettings, refreshStatus],
  );

  const onInstallAndEnable = useCallback(
    async (selection: ClaudeMemModelSelection | null) => {
      if (!selection) return;
      setSaving(true);
      setSaveError(null);
      try {
        if (claudeMemAvailable) {
          const input: ClaudeMemInstallInput = {
            providerId: selection.providerId,
            modelId: selection.modelId,
          };
          await memoryService.installClaudeMem?.(input);
        }
        await persistClaudeMemSettings({ claudeMemEnabled: true, memoryEnabled: false });
        setRerunOnboarding(false);
        await refreshStatus();
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        setSaveError(message);
        logger.warn("[memory-settings] 一键安装并启用 claude-mem 失败", { error: message });
        throw cause;
      } finally {
        setSaving(false);
      }
    },
    [claudeMemAvailable, memoryService, persistClaudeMemSettings, refreshStatus],
  );

  const onRestartWorker = useCallback(async () => {
    await memoryService.restartClaudeMemWorker?.();
    await refreshStatus();
  }, [memoryService, refreshStatus]);

  const onStopWorker = useCallback(async () => {
    await memoryService.stopClaudeMemWorker?.();
    await refreshStatus();
  }, [memoryService, refreshStatus]);

  const onCheckConfig = useCallback(async () => {
    await memoryService.checkClaudeMemHealth?.();
    await refreshStatus();
  }, [memoryService, refreshStatus]);

  const onDiagnose = useCallback(async (): Promise<ClaudeMemDiagnosticsResult | null> => {
    const result = await memoryService.diagnoseClaudeMem?.();
    await refreshStatus();
    return result ?? null;
  }, [memoryService, refreshStatus]);

  const onUpgradeBun = useCallback(async () => {
    setSaveError(null);
    const next = await memoryService.upgradeClaudeMemBun?.();
    if (next) setStatus(next);
    await refreshStatus();
    if (next?.bunVersion && next.bunLeakWarning !== true) {
      toast(
        intl.formatMessage(
          { id: "settings.memory.claudeMem.bunUpgrade.succeeded" },
          { version: next.bunVersion },
        ),
      );
    }
  }, [intl, memoryService, refreshStatus]);

  const onCheckPluginUpdate = useCallback(async () => {
    setSaveError(null);
    const result = await memoryService.checkClaudeMemPluginUpdate?.({ force: true });
    await refreshStatus();
    if (!result) return;
    if (result.error) {
      toast(
        intl.formatMessage(
          { id: "settings.memory.claudeMem.pluginUpdate.checkFailed" },
          { error: result.error },
        ),
      );
      return;
    }
    if (result.updateAvailable && result.latestVersion) {
      toast(
        intl.formatMessage(
          { id: "settings.memory.claudeMem.pluginUpdate.foundToast" },
          { latest: result.latestVersion },
        ),
      );
      return;
    }
    toast(
      intl.formatMessage(
        { id: "settings.memory.claudeMem.pluginUpdate.upToDate" },
        {
          version:
            result.currentVersion ??
            result.latestVersion ??
            intl.formatMessage({ id: "settings.memory.claudeMem.drawer.versionUnknown" }),
        },
      ),
    );
  }, [intl, memoryService, refreshStatus]);

  const onUpgradePlugin = useCallback(async () => {
    setSaveError(null);
    const next = await memoryService.upgradeClaudeMemPlugin?.();
    if (next) setStatus(next);
    await refreshStatus();
    if (next?.pluginVersion) {
      toast(
        intl.formatMessage(
          { id: "settings.memory.claudeMem.pluginUpdate.succeeded" },
          { version: next.pluginVersion },
        ),
      );
    }
  }, [intl, memoryService, refreshStatus]);

  const onUpdateObserverModel = useCallback(
    async (selection: ClaudeMemModelSelection) => {
      if (claudeMemAvailable) {
        // 修复原因：此前改模型走 installClaudeMem 会 reuse 旧 Worker 进程，环境变量未刷新；
        // 优先走 updateClaudeMemSettings 确保重启生效，旧 Host 再回退 installClaudeMem。
        if (typeof memoryService.updateClaudeMemSettings === "function") {
          await memoryService.updateClaudeMemSettings({
            providerId: selection.providerId,
            modelId: selection.modelId,
          });
        } else {
          await memoryService.installClaudeMem?.({
            providerId: selection.providerId,
            modelId: selection.modelId,
          });
        }
      }
      await refreshStatus();
    },
    [claudeMemAvailable, memoryService, refreshStatus],
  );

  const onToggleSearchByMeaning = useCallback(
    async (enabled: boolean) => {
      await persistClaudeMemDrawerToggle({
        memoryService,
        kind: "searchByMeaning",
        enabled,
        refreshStatus,
      });
    },
    [memoryService, refreshStatus],
  );

  const onToggleRedact = useCallback(
    async (enabled: boolean) => {
      await persistClaudeMemDrawerToggle({
        memoryService,
        kind: "redactEnabled",
        enabled,
        refreshStatus,
      });
    },
    [memoryService, refreshStatus],
  );

  const onToggleRulesInject = useCallback(
    async (enabled: boolean) => {
      await persistClaudeMemDrawerToggle({
        memoryService,
        kind: "rulesInjectMode",
        enabled,
        refreshStatus,
      });
    },
    [memoryService, refreshStatus],
  );

  const onToggleAutoUpdate = useCallback(
    async (enabled: boolean) => {
      await persistClaudeMemDrawerToggle({
        memoryService,
        kind: "autoUpdateEnabled",
        enabled,
        refreshStatus,
      });
    },
    [memoryService, refreshStatus],
  );

  const onToggleToolUsesSearch = useCallback(
    async (enabled: boolean) => {
      await persistClaudeMemDrawerToggle({
        memoryService,
        kind: "toolUsesSearchEnabled",
        enabled,
        refreshStatus,
      });
    },
    [memoryService, refreshStatus],
  );

  const onUpdateRetentionSettings = useCallback(
    async (
      patch: Pick<
        ClaudeMemSettingsPatch,
        "observationRetentionDays" | "maxObservationsPerProject" | "toolUsesRetentionDays"
      >,
    ) => {
      await memoryService.updateClaudeMemSettings?.(patch);
      await refreshStatus();
    },
    [memoryService, refreshStatus],
  );

  const onPruneStorage = useCallback(async () => {
    setSaveError(null);
    const result = await memoryService.pruneClaudeMemStorage?.({ forceVacuum: true });
    await refreshStatus();
    if (result) {
      toast(
        intl.formatMessage(
          { id: "settings.memory.claudeMem.storage.prunedToast" },
          {
            observations: result.deletedObservations,
            toolUses: result.deletedToolUses,
            before: formatClaudeMemBytes(result.bytesBefore),
            after: formatClaudeMemBytes(result.bytesAfter),
          },
        ),
      );
    }
  }, [intl, memoryService, refreshStatus]);

  const onClearProject = useCallback(
    async (project: string) => {
      setSaveError(null);
      const result = await memoryService.clearClaudeMemProject?.(project);
      // 清理成功后统一刷新 status + projects：主浏览器与右上角齿轮抽屉共享同一份受控状态，双向即时同步。
      await refreshStatus();
      if (result) {
        const deletedTotal =
          result.deletedObservations + (result.deletedPrompts ?? 0) + (result.deletedSummaries ?? 0);
        toast(
          intl.formatMessage(
            { id: "settings.memory.claudeMem.storage.clearedProjectToast" },
            {
              project,
              before: formatClaudeMemBytes(result.bytesBefore),
              after: formatClaudeMemBytes(result.bytesAfter),
              count: deletedTotal,
              reclaimed: formatClaudeMemBytes(result.reclaimedBytes),
            },
          ),
        );
      }
    },
    [intl, memoryService, refreshStatus],
  );

  const onUninstall = useCallback(
    async (options?: { readonly deleteData?: boolean }) => {
      await memoryService.uninstallClaudeMem?.(options);
      await persistClaudeMemSettings({ claudeMemEnabled: false });
      await refreshStatus();
    },
    [memoryService, persistClaudeMemSettings, refreshStatus],
  );

  const onSearch = useCallback(
    async (input: ClaudeMemSearchInput): Promise<ClaudeMemSearchResult> => {
      const result = await memoryService.searchClaudeMemObservations?.(input);
      return (
        result ?? {
          observations: [],
          total: 0,
          limit: input.limit ?? 20,
          offset: input.offset ?? 0,
        }
      );
    },
    [memoryService],
  );

  const onGetObservation = useCallback(
    async (id: string, options?: ClaudeMemObservationLookupOptions) =>
      (await memoryService.getClaudeMemObservation?.(id, options)) ?? null,
    [memoryService],
  );

  const onDeleteObservation = useCallback(
    async (id: string, options?: ClaudeMemObservationLookupOptions) =>
      (await memoryService.deleteClaudeMemObservation?.(id, options)) ?? false,
    [memoryService],
  );

  const onOpenDashboard = useCallback(async () => {
    const url = resolveClaudeMemDashboardUrl(status?.workerPort);
    if (platform?.openExternal) {
      await platform.openExternal(url);
      return;
    }
    if (typeof window !== "undefined") {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  }, [platform, status?.workerPort]);

  const onRerunSetup = useCallback(() => {
    setRerunOnboarding(true);
  }, []);

  const effectiveStatus = useMemo(
    () => (rerunOnboarding && status ? { ...status, state: "unconfigured" as const } : status),
    [rerunOnboarding, status],
  );

  const readError = error instanceof Error ? error.message : error ? String(error) : null;
  const combinedError = saveError ?? readError;
  const claudeMemEnabled = settings?.claudeMemEnabled === true;

  return (
    <div className="space-y-4">
      {readError ? (
        <Alert data-testid="settings-memory-error">
          <AlertDescription>{readError}</AlertDescription>
          <Button variant="outline" onClick={() => void refresh()}>
            {intl.formatMessage({ id: "common.retry" })}
          </Button>
        </Alert>
      ) : null}
      {!settings && !readError ? (
        <SettingsScopeBlockedNotice state="connecting" device={device} />
      ) : settings ? (
        <MemorySettingsSection
          memoryEnabled={settings.memoryEnabled === true}
          claudeMemEnabled={claudeMemEnabled}
          status={effectiveStatus}
          projects={projects}
          loading={loading || statusLoading || saving}
          error={combinedError}
          disabled={loading || saving || Boolean(readError)}
          isDesktop={canViewLocalMemories}
          remoteDevice={!isLocal}
          projectMemoryViewerAvailable={canViewLocalMemories}
          workspaceDisplayNames={workspaceDisplayNames}
          modelOptions={modelOptions}
          onClaudeMemEnabledChange={onToggleClaudeMemEnabled}
          onInstallAndEnable={onInstallAndEnable}
          onRestartWorker={onRestartWorker}
          onStopWorker={onStopWorker}
          onCheckConfig={onCheckConfig}
          onDiagnose={canDiagnose ? onDiagnose : undefined}
          onUpgradeBun={canUpgradeBun ? onUpgradeBun : undefined}
          onCheckPluginUpdate={canCheckPluginUpdate ? onCheckPluginUpdate : undefined}
          onUpgradePlugin={canUpgradePlugin ? onUpgradePlugin : undefined}
          onOpenDashboard={onOpenDashboard}
          onRerunSetup={onRerunSetup}
          onUpdateObserverModel={onUpdateObserverModel}
          onToggleSearchByMeaning={onToggleSearchByMeaning}
          onToggleRedact={onToggleRedact}
          onToggleRulesInject={onToggleRulesInject}
          onToggleAutoUpdate={onToggleAutoUpdate}
          onToggleToolUsesSearch={onToggleToolUsesSearch}
          onUpdateRetentionSettings={onUpdateRetentionSettings}
          onPruneStorage={canPruneStorage ? onPruneStorage : undefined}
          onClearProject={canClearProject ? onClearProject : undefined}
          onUninstall={onUninstall}
          onSearch={onSearch}
          onGetObservation={onGetObservation}
          onDeleteObservation={onDeleteObservation}
          onRefresh={refreshStatus}
        />
      ) : null}
    </div>
  );
}

export interface MemorySettingsSectionProps extends Omit<
  ClaudeMemSettingsViewProps,
  | "status"
  | "claudeMemStatus"
  | "enabled"
  | "claudeMemEnabled"
  | "isDesktop"
  | "modelOptions"
  | "loading"
  | "error"
> {
  readonly memoryEnabled?: boolean;
  readonly claudeMemEnabled?: boolean;
  readonly memoryService?: Partial<ClaudeMemMemoryService>;
  readonly status?: Partial<ClaudeMemStatus> | null;
  readonly claudeMemStatus?: Partial<ClaudeMemStatus> | null;
  readonly modelOptions?: readonly ClaudeMemModelOption[];
  readonly loading?: boolean;
  readonly error?: string | null;
  readonly disabled?: boolean;
  readonly isDesktop?: boolean;
  readonly projectMemoryViewerAvailable?: boolean;
  readonly remoteDevice?: boolean;
  readonly workspaceDisplayNames?: readonly string[];
}

export function MemorySettingsSection({
  memoryEnabled,
  claudeMemEnabled,
  memoryService,
  status,
  claudeMemStatus,
  modelOptions,
  loading,
  error,
  disabled: _disabled,
  isDesktop,
  projectMemoryViewerAvailable,
  remoteDevice,
  workspaceDisplayNames: _workspaceDisplayNames,
  ...viewProps
}: MemorySettingsSectionProps) {
  const [fetchedStatus, setFetchedStatus] = useState<Partial<ClaudeMemStatus> | null>(null);
  const resolvedIsDesktop =
    isDesktop ??
    (projectMemoryViewerAvailable !== undefined ? projectMemoryViewerAvailable : !remoteDevice);
  const statusProp = status ?? claudeMemStatus;

  useEffect(() => {
    if (statusProp || !resolvedIsDesktop) return;
    const loader = memoryService?.getClaudeMemStatus;
    if (typeof loader !== "function") return;
    let cancelled = false;
    void loader()
      .then((next) => {
        if (!cancelled) setFetchedStatus(next);
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          logger.warn("[memory-settings] 加载 claude-mem 状态失败", {
            error: cause instanceof Error ? cause.message : String(cause),
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [memoryService, resolvedIsDesktop, statusProp]);

  const effectiveStatus = statusProp ?? fetchedStatus;
  const effectiveEnabled = claudeMemEnabled ?? memoryEnabled ?? effectiveStatus?.enabled;

  return (
    <ClaudeMemSettingsView
      {...viewProps}
      isDesktop={resolvedIsDesktop}
      status={effectiveStatus}
      enabled={effectiveEnabled}
      modelOptions={modelOptions}
      loading={loading}
      error={error ?? null}
    />
  );
}
