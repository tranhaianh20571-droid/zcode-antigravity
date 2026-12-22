import { modeTriggerColor } from "@/chat-input-toolbar/display-help.js";
import { memo, useCallback, useMemo } from "react";
import { ChevronDownIcon, LightbulbIcon, ShieldCheckIcon } from "lucide-react";
import type { ZCodeConfigOption } from "@zcode/shared";
import {
  TID_CHAT_MODE_SELECT_TRIGGER,
  TID_CHAT_MODE_SELECT_ITEM,
  TID_V4_COMPOSER_EXECUTION_POLICY_HINT,
  TID_V4_COMPOSER_INPUT,
  testId,
} from "@zcode/shared/test-ids";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu.js";
import { RollingToolbarLabel } from "@/chat-input-toolbar/RollingToolbarLabel.js";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useConfirmDialogStore } from "@/store/confirmDialogStore.js";
import { isCoarseTouchDevice } from "@/lib/pickerFocus.js";
import { useShortcutCommandLabel } from "@/shortcuts/useShortcutBindings.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import {
  getNextConfigSelectValue,
  useToolbarShortcutBindings,
} from "@/v4/composer/toolbarShortcuts.js";
import type { V4ComposerToolbarProps } from "@/v4/composer/V4ComposerToolbar.js";

function noop(): void {}

const GOVERNANCE_MODES = ["native", "intent"] as const;

/**
 * 输入框底部 2 档入口治理模式（Native / Intent）：
 * - Native：按 Settings 执行权限策略（Build / Guarded / YOLO）直接运行；
 * - Intent：意图层只读 + 独立实验目录免审批，越界走意图确认。
 * 执行权限策略统一由 Settings 管理，这里只做旁路轻提示，不再提供 Build/Guarded/YOLO 切换。
 */
function V4ComposerModeSwitchImpl({
  draftConfig,
  disabled,
  activeConfigPicker,
  onConfigPickerOpenChange,
  onSwitchMode,
}: Pick<
  V4ComposerToolbarProps,
  | "workspacePath"
  | "workspaceIdentity"
  | "provider"
  | "draftConfig"
  | "disabled"
  | "activeConfigPicker"
  | "onConfigPickerOpenChange"
  | "onSwitchMode"
>) {
  const { intl } = useZCodeIntl();
  const modeShortcutLabel = useShortcutCommandLabel("cycleSessionMode");
  const intentEnabled = draftConfig?.planEnabled ?? false;
  const selectedMode = intentEnabled ? "intent" : "native";
  const modeOption = useMemo<ZCodeConfigOption>(
    () => ({
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: selectedMode,
      options: GOVERNANCE_MODES.map((mode) => ({ value: mode, name: mode })),
    }),
    [selectedMode],
  );
  const cycle = useCallback(() => {
    const next = getNextConfigSelectValue(modeOption);
    if (next) onSwitchMode(next === "intent" ? "plan" : "plan-off");
  }, [modeOption, onSwitchMode]);
  useToolbarShortcutBindings({
    hasAnyOption: Boolean(draftConfig),
    toolbarDisabled: disabled,
    modelMenuDisabled: true,
    modeOption,
    onCycleSessionMode: cycle,
    onOpenModelMenu: noop,
    onCycleThoughtLevel: noop,
  });
  if (!draftConfig) return null;
  const SelectedIcon = intentEnabled ? LightbulbIcon : ShieldCheckIcon;
  const selectedLabel = intl.formatMessage({ id: `chat.mode.${selectedMode}` });
  const executionMode = draftConfig.mode ?? "build";
  const executionPolicyLabel =
    executionMode === "build" ||
    executionMode === "guarded" ||
    executionMode === "yolo" ||
    executionMode === "edit"
      ? intl.formatMessage({ id: `mode.label.glm.${executionMode}` })
      : executionMode;
  return (
    <div className="flex min-w-0 items-center gap-1">
      <DropdownMenu
        open={activeConfigPicker === "mode"}
        onOpenChange={(open) => onConfigPickerOpenChange("mode", open)}
      >
        <ControlHintTooltip
          title={intl.formatMessage({ id: "chat.toolbar.mode.label" })}
          shortcut={modeShortcutLabel}
          open={activeConfigPicker === "mode" ? false : undefined}
        >
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="sm"
              disabled={disabled}
              data-testid={TID_CHAT_MODE_SELECT_TRIGGER}
              data-governance-mode={selectedMode}
              data-composer-collapse-priority="1"
              aria-label={intl.formatMessage({ id: "chat.toolbar.mode.label" })}
              className={cn(
                "group/mode h-7 gap-1 rounded-lg px-2 text-ui-base data-[composer-compact=true]:w-7 data-[composer-compact=true]:px-0",
                modeTriggerColor(intentEnabled ? "plan" : "build"),
              )}
            >
              <SelectedIcon className="size-4" />
              <span className="inline group-data-[composer-compact=true]/mode:hidden">
                <RollingToolbarLabel label={selectedLabel} />
              </span>
              <ChevronDownIcon className="size-3.5 group-data-[composer-compact=true]/mode:hidden" />
            </Button>
          </DropdownMenuTrigger>
        </ControlHintTooltip>
        <DropdownMenuContent
          side="top"
          sideOffset={4}
          className="w-72"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (!useConfirmDialogStore.getState().pendingRequest && !isCoarseTouchDevice())
              document
                .querySelector<HTMLElement>(`[data-testid="${TID_V4_COMPOSER_INPUT}"]`)
                ?.focus();
          }}
        >
          <DropdownMenuRadioGroup
            value={selectedMode}
            onValueChange={(value) => {
              onSwitchMode(value === "intent" ? "plan" : "plan-off");
            }}
          >
            {GOVERNANCE_MODES.map((mode) => {
              const ModeIcon = mode === "intent" ? LightbulbIcon : ShieldCheckIcon;
              return (
                <DropdownMenuRadioItem
                  key={mode}
                  value={mode}
                  data-testid={testId(TID_CHAT_MODE_SELECT_ITEM, mode)}
                  className="min-h-13 items-start gap-3 py-2"
                >
                  <ModeIcon className="mt-0.5 size-4.5 shrink-0" />
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span>{intl.formatMessage({ id: `chat.mode.${mode}` })}</span>
                    <span className="text-ui-sm text-foreground-subtle">
                      {intl.formatMessage({ id: `chat.mode.${mode}.description` })}
                    </span>
                  </span>
                </DropdownMenuRadioItem>
              );
            })}
          </DropdownMenuRadioGroup>
          <DropdownMenuSeparator />
          <div
            data-testid="v4-composer-execution-policy-menu-hint"
            className="px-2 py-1.5 text-ui-sm leading-5 text-foreground-subtle"
          >
            {intl.formatMessage(
              { id: "chat.mode.executionPolicyHint" },
              { policy: executionPolicyLabel },
            )}
          </div>
        </DropdownMenuContent>
      </DropdownMenu>
      <ControlHintTooltip title={intl.formatMessage({ id: "chat.mode.executionPolicyManagedInSettings" })}>
        <span
          data-testid={TID_V4_COMPOSER_EXECUTION_POLICY_HINT}
          data-composer-collapse-priority="3"
          className="hidden px-1 text-ui-sm text-foreground-subtle min-[480px]:inline"
        >
          {intl.formatMessage(
            { id: "chat.mode.executionPolicyHint" },
            { policy: executionPolicyLabel },
          )}
        </span>
      </ControlHintTooltip>
    </div>
  );
}
export const V4ComposerModeSwitch = memo(V4ComposerModeSwitchImpl);
