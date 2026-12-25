import { useMemo, type ChangeEvent } from "react";
import { Loader2 } from "lucide-react";
import type { ClaudeMemRulesInjectMode } from "@zcode/shared";
import {
  TID_CLAUDE_MEM_AUTO_UPDATE_SWITCH,
  TID_CLAUDE_MEM_CHECK_PLUGIN_UPDATE,
  TID_CLAUDE_MEM_SETTINGS_DRAWER,
} from "@zcode/shared/test-ids";
import { Button } from "@/components/ui/button.js";
import { Switch } from "@/components/ui/switch.js";
import { useOptionalZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  decodeClaudeMemModelValue,
  filterClaudeMemModelOptions,
  getClaudeMemModelOptionLabel,
  getClaudeMemModelOptionValue,
  type ClaudeMemModelOption,
} from "@/settings/claudeMemSettingsTypes.js";

export interface ClaudeMemSettingsDrawerProps {
  readonly modelOptions: readonly ClaudeMemModelOption[];
  readonly drawerModelValue: string;
  readonly searchByMeaning: boolean;
  readonly redactEnabled: boolean;
  readonly rulesInjectMode: ClaudeMemRulesInjectMode;
  readonly autoUpdateEnabled: boolean;
  readonly pluginVersion?: string;
  readonly latestPluginVersion?: string;
  readonly pluginUpdateAvailable?: boolean;
  readonly checkingPluginUpdate?: boolean;
  readonly upgradingPlugin?: boolean;
  readonly readOnly?: boolean;
  readonly onModelChange: (event: ChangeEvent<HTMLSelectElement>) => void;
  readonly onSaveModel: () => void;
  readonly onToggleSearchByMeaning: (enabled: boolean) => void;
  readonly onToggleRedact: (enabled: boolean) => void;
  readonly onToggleRulesInject: (enabled: boolean) => void;
  readonly onToggleAutoUpdate?: (enabled: boolean) => void;
  readonly onCheckPluginUpdate?: () => void;
  readonly onUpgradePlugin?: () => void;
  readonly onRestart: () => void;
  readonly onStop: () => void;
  readonly onOpenDashboard: () => void;
  readonly onRerunSetup: () => void;
  readonly onUninstall: (options?: { readonly deleteData?: boolean }) => void;
  readonly onClose: () => void;
}

export function ClaudeMemSettingsDrawer({
  modelOptions,
  drawerModelValue,
  searchByMeaning,
  redactEnabled,
  rulesInjectMode,
  autoUpdateEnabled,
  pluginVersion,
  latestPluginVersion,
  pluginUpdateAvailable,
  checkingPluginUpdate,
  upgradingPlugin,
  readOnly,
  onModelChange,
  onSaveModel,
  onToggleSearchByMeaning,
  onToggleRedact,
  onToggleRulesInject,
  onToggleAutoUpdate,
  onCheckPluginUpdate,
  onUpgradePlugin,
  onRestart,
  onStop,
  onOpenDashboard,
  onRerunSetup,
  onUninstall,
  onClose,
}: ClaudeMemSettingsDrawerProps) {
  const { intl } = useOptionalZCodeIntl();
  const visibleModelOptions = useMemo(
    () => filterClaudeMemModelOptions(modelOptions),
    [modelOptions],
  );
  const rulesInjectEnabled = rulesInjectMode === "smart";
  return (
    <aside
      data-testid={TID_CLAUDE_MEM_SETTINGS_DRAWER}
      className="space-y-4 rounded-xl border border-border bg-card p-4"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-ui-base font-semibold text-foreground">
          {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.title" })}
        </h3>
        <Button type="button" variant="ghost" size="sm" onClick={onClose}>
          {intl.formatMessage({ id: "common.close" })}
        </Button>
      </div>
      <div className="space-y-1.5">
        <label
          htmlFor="claude-mem-drawer-model-select"
          className="block text-ui-sm font-medium text-foreground-subtle"
        >
          {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.observerModel" })}
        </label>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <select
            id="claude-mem-drawer-model-select"
            data-testid="claude-mem-drawer-model-select"
            value={drawerModelValue}
            disabled={readOnly || visibleModelOptions.length === 0}
            onChange={onModelChange}
            className="h-8 min-w-0 flex-1 rounded-lg border border-input-border bg-input px-3 text-ui-base text-foreground outline-none focus-visible:border-input-border-focused"
          >
            {visibleModelOptions.map((option) => (
              <option
                key={getClaudeMemModelOptionValue(option)}
                value={getClaudeMemModelOptionValue(option)}
              >
                {getClaudeMemModelOptionLabel(option)}
              </option>
            ))}
          </select>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={readOnly || !decodeClaudeMemModelValue(drawerModelValue)}
            onClick={onSaveModel}
          >
            {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.saveModel" })}
          </Button>
        </div>
      </div>
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-ui-base font-medium text-foreground">
            {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.searchByMeaning" })}
          </div>
          <div className="text-ui-sm text-foreground-subtle">
            {intl.formatMessage({
              id: "settings.memory.claudeMem.drawer.searchByMeaningDescription",
            })}
          </div>
        </div>
        <Switch
          aria-label={intl.formatMessage({
            id: "settings.memory.claudeMem.drawer.searchByMeaning",
          })}
          checked={searchByMeaning}
          disabled={readOnly}
          onCheckedChange={onToggleSearchByMeaning}
          data-testid="claude-mem-search-by-meaning-switch"
        />
      </div>
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-ui-base font-medium text-foreground">
            {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.redact" })}
          </div>
          <div className="text-ui-sm text-foreground-subtle">
            {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.redactDescription" })}
          </div>
        </div>
        <Switch
          aria-label={intl.formatMessage({ id: "settings.memory.claudeMem.drawer.redact" })}
          checked={redactEnabled}
          disabled={readOnly}
          onCheckedChange={onToggleRedact}
          data-testid="claude-mem-redact-switch"
        />
      </div>
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-ui-base font-medium text-foreground">
            {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.rulesInject" })}
          </div>
          <div className="text-ui-sm text-foreground-subtle">
            {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.rulesInjectDescription" })}
          </div>
        </div>
        <Switch
          aria-label={intl.formatMessage({ id: "settings.memory.claudeMem.drawer.rulesInject" })}
          checked={rulesInjectEnabled}
          disabled={readOnly}
          onCheckedChange={onToggleRulesInject}
          data-testid="claude-mem-rules-inject-switch"
          data-mode={rulesInjectMode}
        />
      </div>
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-ui-base font-medium text-foreground">
            {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.autoUpdate" })}
          </div>
          <div className="text-ui-sm text-foreground-subtle">
            {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.autoUpdateDescription" })}
          </div>
        </div>
        <Switch
          aria-label={intl.formatMessage({ id: "settings.memory.claudeMem.drawer.autoUpdate" })}
          checked={autoUpdateEnabled}
          disabled={readOnly}
          onCheckedChange={(checked) => {
            onToggleAutoUpdate?.(checked);
          }}
          data-testid={TID_CLAUDE_MEM_AUTO_UPDATE_SWITCH}
        />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface px-3 py-2">
        <div className="min-w-0 text-ui-sm text-foreground-subtle">
          {intl.formatMessage(
            { id: "settings.memory.claudeMem.drawer.versionLabel" },
            {
              version: pluginVersion
                ? `v${pluginVersion}`
                : intl.formatMessage({ id: "settings.memory.claudeMem.drawer.versionUnknown" }),
            },
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {onCheckPluginUpdate ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={readOnly || checkingPluginUpdate || upgradingPlugin}
              data-testid={TID_CLAUDE_MEM_CHECK_PLUGIN_UPDATE}
              onClick={onCheckPluginUpdate}
            >
              {checkingPluginUpdate ? (
                <>
                  <Loader2 className="mr-1.5 size-3.5 animate-spin" aria-hidden="true" />
                  {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.checkingUpdate" })}
                </>
              ) : (
                intl.formatMessage({ id: "settings.memory.claudeMem.drawer.checkUpdate" })
              )}
            </Button>
          ) : null}
          {pluginUpdateAvailable && latestPluginVersion && onUpgradePlugin ? (
            <Button
              type="button"
              size="sm"
              variant="default"
              disabled={readOnly || upgradingPlugin || checkingPluginUpdate}
              onClick={onUpgradePlugin}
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
          ) : null}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant="outline" onClick={onRestart}>
          {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.restartWorker" })}
        </Button>
        <Button type="button" size="sm" variant="outline" onClick={onStop}>
          {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.stopWorker" })}
        </Button>
        <Button type="button" size="sm" variant="outline" onClick={onOpenDashboard}>
          {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.openDashboard" })}
        </Button>
        <Button type="button" size="sm" variant="outline" onClick={onRerunSetup}>
          {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.rerunSetup" })}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="destructive"
          data-testid="claude-mem-uninstall-keep-data"
          onClick={() => onUninstall({ deleteData: false })}
        >
          {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.uninstallKeepData" })}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="destructive"
          data-testid="claude-mem-uninstall-delete-data"
          onClick={() => onUninstall({ deleteData: true })}
        >
          {intl.formatMessage({ id: "settings.memory.claudeMem.drawer.uninstallDeleteData" })}
        </Button>
      </div>
    </aside>
  );
}
