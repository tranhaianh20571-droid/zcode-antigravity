/**
 * 设置 → 外观 → 壁纸。spec：docs/ui/desktop-wallpaper.md
 * 设置页是 desktopWallpaper 的唯一写入者；Main 只负责把图片写入壁纸库。
 */
import { useCallback, useState } from "react";
import {
  DESKTOP_WALLPAPER_BLUR_OPTIONS,
  DESKTOP_WALLPAPER_DEFAULTS,
  DESKTOP_WALLPAPER_DIM_OPTIONS,
  DESKTOP_WALLPAPER_FITS,
  DESKTOP_WALLPAPER_SURFACE_OPACITY_OPTIONS,
  type DesktopWallpaperFit,
  type DesktopWallpaperSettings,
} from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import { Card, CardContent } from "@/components/ui/card.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { toast } from "@/components/ui/toast.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { runUserActionAsync } from "@/lib/userActionTelemetry.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

type WallpaperStyleKey = "fit" | "surfaceOpacity" | "blur" | "dim";

const percent = (value: number) => `${Math.round(value * 100)}%`;

function StyleSelect<T extends string | number>(props: {
  testId: string;
  ariaLabel: string;
  value: T;
  options: readonly T[];
  format: (value: T) => string;
  onChange: (value: T) => void;
}) {
  return (
    <Select
      value={String(props.value)}
      onValueChange={(raw) => {
        const next = props.options.find((option) => String(option) === raw);
        if (next !== undefined) props.onChange(next);
      }}
    >
      <SelectTrigger
        size="lg"
        className="w-[260px] min-w-0 justify-between"
        data-testid={props.testId}
        aria-label={props.ariaLabel}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {props.options.map((option) => (
          <SelectItem key={String(option)} value={String(option)}>
            {props.format(option)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export function DesktopWallpaperSettingsCard() {
  const platform = usePlatform();
  if (!platform.importDesktopWallpaper || !platform.desktopWallpaperUrl) return null;
  return (
    <DesktopWallpaperSettingsCardContent
      importWallpaper={platform.importDesktopWallpaper}
      buildUrl={platform.desktopWallpaperUrl}
    />
  );
}

function DesktopWallpaperSettingsCardContent(props: {
  importWallpaper: NonNullable<ReturnType<typeof usePlatform>["importDesktopWallpaper"]>;
  buildUrl: (fileId: string) => string;
}) {
  const { importWallpaper, buildUrl } = props;
  const { intl } = useZCodeIntl();
  const baseServices = useBaseWorkspaceServices();
  // 壁纸属于本机：即使设置页挂在远端 workspace 下，也固定写本机 Host 设置。
  const { settings, update } = useSettings({ services: baseServices });
  const wallpaper = settings?.desktopWallpaper ?? null;
  const [importing, setImporting] = useState(false);

  const commit = useCallback(
    async (action: string, trigger: "button" | "select", next: DesktopWallpaperSettings | null) => {
      await runUserActionAsync({
        input: { featureId: "settings.appearance", action, trigger },
        operation: () => update({ desktopWallpaper: next }),
        completed: {
          resultSource: "setting_service",
          stateAfter: next ? "enabled" : "disabled",
        },
        failureStage: "settings_commit",
      });
    },
    [update],
  );

  const handleImport = useCallback(async () => {
    setImporting(true);
    try {
      const response = await importWallpaper();
      if (response.status === "canceled") return;
      if (response.status === "failed") {
        toast(intl.formatMessage({ id: `settings.wallpaper.importError.${response.code}` }));
        return;
      }
      const { fileId, name, animated } = response.result;
      await commit("import_wallpaper", "button", {
        ...DESKTOP_WALLPAPER_DEFAULTS,
        // 换图时保留用户已调好的样式。
        ...(wallpaper
          ? {
              fit: wallpaper.fit,
              surfaceOpacity: wallpaper.surfaceOpacity,
              blur: wallpaper.blur,
              dim: wallpaper.dim,
            }
          : {}),
        fileId,
        name,
        animated,
      });
    } catch {
      toast(intl.formatMessage({ id: "settings.wallpaper.importError.read-failed" }));
    } finally {
      setImporting(false);
    }
  }, [commit, importWallpaper, intl, wallpaper]);

  const handleRemove = useCallback(() => {
    void commit("remove_wallpaper", "button", null).catch(() => {});
  }, [commit]);

  const changeStyle = useCallback(
    <K extends WallpaperStyleKey>(key: K, value: DesktopWallpaperSettings[K]) => {
      if (!wallpaper) return;
      void commit("change_wallpaper_style", "select", { ...wallpaper, [key]: value }).catch(
        () => {},
      );
    },
    [commit, wallpaper],
  );

  const fitLabel = (fit: DesktopWallpaperFit) =>
    intl.formatMessage({ id: `settings.wallpaper.fit.${fit}` });

  return (
    <div className="min-w-0 space-y-3">
      <div>
        <h3 className="text-ui-lg font-semibold text-foreground">
          {intl.formatMessage({ id: "settings.wallpaper.title" })}
        </h3>
        <p className="mt-1 text-ui-base leading-6 text-foreground-subtle">
          {intl.formatMessage({ id: "settings.wallpaper.description" })}
        </p>
      </div>
      <Card className="border border-border bg-card py-0 shadow-none">
        <CardContent className="space-y-0 px-0">
          <SettingsRow
            searchId="settings.wallpaper.image"
            label={intl.formatMessage({ id: "settings.wallpaper.image" })}
            description={
              wallpaper
                ? wallpaper.name
                : intl.formatMessage({ id: "settings.wallpaper.imageDescription" })
            }
            control={
              <div className="flex items-center gap-2">
                {wallpaper ? (
                  <img
                    data-testid="settings-wallpaper-preview"
                    src={buildUrl(wallpaper.fileId)}
                    alt=""
                    loading="lazy"
                    decoding="async"
                    className="h-8 w-14 shrink-0 rounded-md border border-border object-cover"
                  />
                ) : null}
                <Button
                  type="button"
                  size="lg"
                  variant="outline"
                  data-testid="settings-wallpaper-import"
                  disabled={importing}
                  onClick={() => void handleImport()}
                >
                  {intl.formatMessage({
                    id: wallpaper ? "settings.wallpaper.replace" : "settings.wallpaper.choose",
                  })}
                </Button>
                {wallpaper ? (
                  <Button
                    type="button"
                    size="lg"
                    variant="ghost"
                    data-testid="settings-wallpaper-remove"
                    onClick={handleRemove}
                  >
                    {intl.formatMessage({ id: "settings.wallpaper.remove" })}
                  </Button>
                ) : null}
              </div>
            }
          />
          {wallpaper ? (
            <>
              <SettingsRow
                searchId="settings.wallpaper.fit"
                label={intl.formatMessage({ id: "settings.wallpaper.fit" })}
                control={
                  <StyleSelect
                    testId="settings-wallpaper-fit"
                    ariaLabel={intl.formatMessage({ id: "settings.wallpaper.fit" })}
                    value={wallpaper.fit}
                    options={DESKTOP_WALLPAPER_FITS}
                    format={fitLabel}
                    onChange={(value) => changeStyle("fit", value)}
                  />
                }
              />
              <SettingsRow
                searchId="settings.wallpaper.surfaceOpacity"
                label={intl.formatMessage({ id: "settings.wallpaper.surfaceOpacity" })}
                description={intl.formatMessage({
                  id: "settings.wallpaper.surfaceOpacityDescription",
                })}
                control={
                  <StyleSelect
                    testId="settings-wallpaper-surface-opacity"
                    ariaLabel={intl.formatMessage({ id: "settings.wallpaper.surfaceOpacity" })}
                    value={wallpaper.surfaceOpacity}
                    options={DESKTOP_WALLPAPER_SURFACE_OPACITY_OPTIONS}
                    format={percent}
                    onChange={(value) => changeStyle("surfaceOpacity", value)}
                  />
                }
              />
              <SettingsRow
                searchId="settings.wallpaper.blur"
                label={intl.formatMessage({ id: "settings.wallpaper.blur" })}
                control={
                  <StyleSelect
                    testId="settings-wallpaper-blur"
                    ariaLabel={intl.formatMessage({ id: "settings.wallpaper.blur" })}
                    value={wallpaper.blur}
                    options={DESKTOP_WALLPAPER_BLUR_OPTIONS}
                    format={(value) => `${value}px`}
                    onChange={(value) => changeStyle("blur", value)}
                  />
                }
              />
              <SettingsRow
                searchId="settings.wallpaper.dim"
                label={intl.formatMessage({ id: "settings.wallpaper.dim" })}
                description={intl.formatMessage({ id: "settings.wallpaper.dimDescription" })}
                control={
                  <StyleSelect
                    testId="settings-wallpaper-dim"
                    ariaLabel={intl.formatMessage({ id: "settings.wallpaper.dim" })}
                    value={wallpaper.dim}
                    options={DESKTOP_WALLPAPER_DIM_OPTIONS}
                    format={percent}
                    onChange={(value) => changeStyle("dim", value)}
                  />
                }
              />
            </>
          ) : null}
        </CardContent>
      </Card>
    </div>
  );
}
