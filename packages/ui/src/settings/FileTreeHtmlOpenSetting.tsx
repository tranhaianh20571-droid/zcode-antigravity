import { useEffect, useState } from "react";
import { Input } from "@/components/ui/input.js";
import { Switch } from "@/components/ui/switch.js";
import { toast } from "@/components/ui/toast.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

/**
 * 「单击 HTML 文件时在内置浏览器中打开」。这是本机用户的界面偏好，固定读写本机 base host 的设置，
 * 设置页在远端 workspace 下渲染时也不写到远端。文件树读同一份设置。
 */
export function FileTreeHtmlOpenSetting() {
  const { intl } = useZCodeIntl();
  const { settings, update } = useSettings({ services: useBaseWorkspaceServices() });
  const [saving, setSaving] = useState(false);
  const label = intl.formatMessage({ id: "settings.browser.htmlClickOpensBrowser" });

  const handleChange = async (enabled: boolean) => {
    setSaving(true);
    try {
      await update({ fileTreeHtmlClickOpensBrowser: enabled });
    } catch (error) {
      logger.warn("[settings] 更新 HTML 文件打开方式失败", { error: String(error) });
      toast(intl.formatMessage({ id: "settings.browser.htmlClickOpensBrowserSaveError" }));
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsRow
      searchId="settings.browser.htmlClickOpensBrowser"
      label={label}
      description={intl.formatMessage({
        id: "settings.browser.htmlClickOpensBrowserDescription",
      })}
      control={
        <Switch
          aria-label={label}
          checked={settings?.fileTreeHtmlClickOpensBrowser === true}
          disabled={saving || !settings}
          onCheckedChange={(checked) => void handleChange(checked)}
        />
      }
    />
  );
}

const MIN_RETAINED_PROJECTS = 1;
const MAX_RETAINED_PROJECTS = 32;
const DEFAULT_RETAINED_PROJECTS = 8;

function parseSettingValue(raw: string): number | null {
  if (!/^\d+$/u.test(raw.trim())) return null;
  const value = Number(raw.trim());
  return Number.isInteger(value) &&
    value >= MIN_RETAINED_PROJECTS &&
    value <= MAX_RETAINED_PROJECTS
    ? value
    : null;
}

/**
 * 「交互视图常驻项目数上限」：本机桌面偏好，固定读写本机 base host 的设置。
 * 设置页在远端 workspace 下渲染时也不写到远端；GenUiProjectPool 读取同一份设置。
 */
export function GenUiRetentionSetting() {
  const { intl } = useZCodeIntl();
  const { settings, update } = useSettings({ services: useBaseWorkspaceServices() });
  const current = settings?.genUiMaxRetainedProjects ?? DEFAULT_RETAINED_PROJECTS;
  const [draft, setDraft] = useState(String(current));
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setDraft(String(current));
  }, [current]);

  const save = async (raw: string) => {
    const next = parseSettingValue(raw);
    if (next === null) {
      setDraft(String(current));
      return;
    }
    if (next === current) {
      setDraft(String(current));
      return;
    }
    setSaving(true);
    try {
      await update({ genUiMaxRetainedProjects: next });
      setDraft(String(next));
    } catch (error) {
      logger.warn("[settings] 更新交互视图常驻项目上限失败", { error: String(error) });
      toast(intl.formatMessage({ id: "settings.genUiRetention.saveError" }));
      setDraft(String(current));
    } finally {
      setSaving(false);
    }
  };

  const label = intl.formatMessage({ id: "settings.genUiRetention.title" });
  return (
    <SettingsRow
      searchId="settings.genUiRetention"
      label={label}
      description={intl.formatMessage({ id: "settings.genUiRetention.description" })}
      control={
        <Input
          type="number"
          min={MIN_RETAINED_PROJECTS}
          max={MAX_RETAINED_PROJECTS}
          step={1}
          inputMode="numeric"
          aria-label={label}
          data-testid="settings-gen-ui-retention-input"
          value={draft}
          disabled={saving || !settings}
          onChange={(event) => setDraft(event.currentTarget.value)}
          onBlur={(event) => void save(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") void save(event.currentTarget.value);
          }}
          className="w-[120px]"
        />
      }
    />
  );
}
