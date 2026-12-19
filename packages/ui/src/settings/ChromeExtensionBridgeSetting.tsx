import { useCallback, useEffect, useState } from "react";
import { CheckIcon, LoaderCircle } from "lucide-react";
import {
  BROWSER_USE_DEFAULT_BROWSER_NAMES,
  BROWSER_USE_EXTENSIONS_PAGE_URLS,
  DEFAULT_BROWSER_USE_DEFAULT_BROWSER,
  browserUseDefaultBrowserSchema,
  type BrowserUseExtensionBrowser,
  type ChromeExtensionBridgeStatus,
} from "@zcode/shared";
import {
  TID_SETTINGS_BROWSER_DEFAULT_BROWSER_ITEM,
  TID_SETTINGS_BROWSER_DEFAULT_BROWSER_TRIGGER,
  TID_SETTINGS_BROWSER_EXTERNAL_CONNECTION_ROW,
  TID_SETTINGS_BROWSER_EXTENSION_ROW,
  TID_SETTINGS_BROWSER_EXTENSION_STATUS,
  TID_SETTINGS_BROWSER_EXTENSIONS_PAGE_LINK,
  testId,
} from "@zcode/shared/test-ids";
import { Button } from "@/components/ui/button.js";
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
import { logger } from "@/logger.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

/**
 * 「默认浏览器」下拉，以及它下面的外部浏览器连接行；放在「启用浏览器控制」开关之后。
 * 设置只读写本机 base host（Host 每次 discovery 现读）；连接状态唯一来源是 Main 的扩展 backend。
 * 默认浏览器选外部浏览器时显示按浏览器的连接行，选内置浏览器时显示合并两个浏览器的常驻连接行；
 * 两种连接行互斥，任何时候只订阅一次桥接状态。
 * spec：docs/browser-use/2026-11-18-chrome-extension-backend-spec.md §5.1、§8
 */
export function DefaultBrowserSettings() {
  const { intl } = useZCodeIntl();
  const { settings, update } = useSettings({ services: useBaseWorkspaceServices() });
  const [saving, setSaving] = useState(false);
  const label = intl.formatMessage({ id: "settings.browser.otherBrowser.defaultBrowser" });
  const value = settings?.browserUseDefaultBrowser ?? DEFAULT_BROWSER_USE_DEFAULT_BROWSER;

  const handleValueChange = async (rawValue: string) => {
    const parsed = browserUseDefaultBrowserSchema.safeParse(rawValue);
    if (!parsed.success || parsed.data === value) return;
    setSaving(true);
    try {
      await update({ browserUseDefaultBrowser: parsed.data });
    } catch (error) {
      logger.warn("[settings] 更新默认浏览器失败", { error: String(error) });
      toast(intl.formatMessage({ id: "settings.browser.otherBrowser.saveError" }));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <SettingsRow
        searchId="settings.browser.otherBrowser.defaultBrowser"
        label={label}
        description={intl.formatMessage({
          id: "settings.browser.otherBrowser.defaultBrowserDescription",
        })}
        control={
          <Select
            value={value}
            disabled={saving || !settings}
            onValueChange={(next) => void handleValueChange(next)}
          >
            <SelectTrigger
              size="lg"
              className="w-full min-w-0 justify-between"
              aria-label={label}
              data-testid={TID_SETTINGS_BROWSER_DEFAULT_BROWSER_TRIGGER}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent position="popper" align="end" sideOffset={4}>
              {browserUseDefaultBrowserSchema.options.map((browser) => (
                <SelectItem
                  key={browser}
                  value={browser}
                  data-testid={testId(TID_SETTINGS_BROWSER_DEFAULT_BROWSER_ITEM, browser)}
                >
                  {intl.formatMessage({ id: `settings.browser.otherBrowser.option.${browser}` })}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
      />
      {value === "iab" ? (
        <ExternalBrowserConnectionRow />
      ) : (
        <ExtensionBrowserConnectionRow browser={value} />
      )}
    </>
  );
}

/**
 * 设置页要展示的外部浏览器，顺序即安装步骤的展示顺序。
 * 与 browserUseDefaultBrowserSchema 的非 iab 取值一致；设置里不提供其他 Chromium 浏览器（spec §1）。
 */
const EXTENSION_BROWSERS: readonly BrowserUseExtensionBrowser[] = ["chrome", "edge"];

/**
 * 扩展桥接状态：挂载时读一次，之后只接收 Main 推送，不轮询（spec §8）。
 * 两种连接行共用这一份订阅，避免同一页面出现两条状态写入路径。
 */
function useChromeExtensionBridgeStatus(): ChromeExtensionBridgeStatus | null {
  const platform = usePlatform();
  const [status, setStatus] = useState<ChromeExtensionBridgeStatus | null>(null);

  useEffect(() => {
    if (!platform.getChromeExtensionBridgeStatus) return;
    let disposed = false;
    void platform
      .getChromeExtensionBridgeStatus()
      .then((next) => {
        if (!disposed) setStatus(next);
      })
      .catch((error: unknown) => {
        logger.warn("[DefaultBrowserSettings] read status failed", error);
      });
    const unsubscribe = platform.onChromeExtensionBridgeStatusChanged?.((next) => {
      if (!disposed) setStatus(next);
    });
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, [platform]);

  return status;
}

/** 打开（或复制）某个浏览器的扩展页地址；Main 按平台决定直接打开还是写剪贴板（spec §8）。 */
function useOpenExtensionsPage(): (browser: BrowserUseExtensionBrowser) => Promise<void> {
  const platform = usePlatform();
  const { intl } = useZCodeIntl();

  return useCallback(
    async (browser: BrowserUseExtensionBrowser) => {
      if (!platform.openBrowserExtensionsPage) return;
      const url = BROWSER_USE_EXTENSIONS_PAGE_URLS[browser];
      try {
        const result = await platform.openBrowserExtensionsPage(browser);
        if (result.result === "copied") {
          toast(intl.formatMessage({ id: "settings.browser.otherBrowser.extensionsPageCopied" }));
        }
      } catch (error) {
        logger.warn("[DefaultBrowserSettings] open extensions page failed", error);
        toast(
          intl.formatMessage({ id: "settings.browser.otherBrowser.extensionsPageFailed" }, { url }),
        );
      }
    },
    [intl, platform],
  );
}

/** 「打开扩展文件夹」：Chrome 与 Edge 共用同一目录；pending 只影响这颗按钮。 */
function OpenExtensionFolderButton() {
  const platform = usePlatform();
  const { intl } = useZCodeIntl();
  const [opening, setOpening] = useState(false);

  const handleOpenFolder = useCallback(async () => {
    if (!platform.openChromeExtensionDirectory) return;
    setOpening(true);
    try {
      const result = await platform.openChromeExtensionDirectory();
      if (!result.success) {
        logger.warn("[DefaultBrowserSettings] open folder failed", result.error);
        toast(intl.formatMessage({ id: "settings.browser.otherBrowser.openFailed" }));
      }
    } finally {
      setOpening(false);
    }
  }, [intl, platform]);

  return (
    <Button
      type="button"
      size="lg"
      variant="outline"
      disabled={opening}
      onClick={() => void handleOpenFolder()}
      className="min-w-24"
    >
      {opening ? <LoaderCircle className="size-4 animate-spin" aria-hidden="true" /> : null}
      {intl.formatMessage({ id: "settings.browser.otherBrowser.openFolder" })}
    </Button>
  );
}

/** 「已连接」绿标：两种连接行共用同一份样式与 test id。 */
function ConnectedStatusBadge() {
  const { intl } = useZCodeIntl();
  return (
    <span
      role="status"
      data-testid={TID_SETTINGS_BROWSER_EXTENSION_STATUS}
      data-state="connected"
      className="inline-flex items-center gap-1 rounded-md bg-success-surface px-2 py-0.5 text-ui-sm text-success-surface-foreground"
    >
      <CheckIcon className="size-3.5" aria-hidden="true" />
      {intl.formatMessage({ id: "settings.browser.otherBrowser.connected" })}
    </span>
  );
}

/** 「控制我的 Chrome / Edge」：已连接时只显示「已连接」；未连接时提示安装扩展并给出该浏览器的步骤。 */
function ExtensionBrowserConnectionRow({ browser }: { browser: BrowserUseExtensionBrowser }) {
  const platform = usePlatform();
  const { intl } = useZCodeIntl();
  const status = useChromeExtensionBridgeStatus();
  const openExtensionsPage = useOpenExtensionsPage();

  if (!platform.getChromeExtensionBridgeStatus || !platform.openChromeExtensionDirectory) {
    return null;
  }

  const browserLabel = intl.formatMessage({
    id: `settings.browser.otherBrowser.option.${browser}`,
  });
  const browserName = BROWSER_USE_DEFAULT_BROWSER_NAMES[browser];
  const connected = status?.browsers.some((item) => item.name === browserName) === true;
  // 不包外层元素：SettingsRow 靠 first:border-t-0 画行间分隔线，包一层会让它变成首行而丢掉上边框。
  const label = (
    <span data-testid={testId(TID_SETTINGS_BROWSER_EXTENSION_ROW, browser)}>
      {intl.formatMessage({ id: `settings.browser.otherBrowser.control.${browser}` })}
    </span>
  );

  if (connected) {
    return <SettingsRow label={label} control={<ConnectedStatusBadge />} />;
  }

  const unavailable = status?.listening === false;
  return (
    <SettingsRow
      label={label}
      control={unavailable ? null : <OpenExtensionFolderButton />}
      detail={
        status ? (
          <div className="space-y-1 text-ui-base text-foreground-subtle">
            <div
              role="status"
              data-testid={TID_SETTINGS_BROWSER_EXTENSION_STATUS}
              data-state={unavailable ? "unavailable" : "notInstalled"}
            >
              {unavailable
                ? intl.formatMessage({ id: "settings.browser.otherBrowser.unavailable" })
                : intl.formatMessage(
                    { id: "settings.browser.otherBrowser.notInstalled" },
                    { browser: browserLabel },
                  )}
            </div>
            {unavailable ? null : (
              <>
                <ExtensionSteps
                  text={intl.formatMessage({
                    id: `settings.browser.otherBrowser.steps.${browser}`,
                  })}
                  url={BROWSER_USE_EXTENSIONS_PAGE_URLS[browser]}
                  onOpen={
                    platform.openBrowserExtensionsPage
                      ? () => void openExtensionsPage(browser)
                      : undefined
                  }
                />
                <div className="break-all font-mono text-ui-sm select-text">
                  {status.extensionDirectory}
                </div>
              </>
            )}
          </div>
        ) : null
      }
    />
  );
}

/**
 * 默认浏览器为内置浏览器时的常驻外部浏览器连接行：合并 Chrome / Edge 两个浏览器的连接状态，
 * 让用户不切换默认浏览器也能装扩展、看到连接状态。只读连接状态，不写默认浏览器设置（spec §5.1、§8）。
 */
function ExternalBrowserConnectionRow() {
  const platform = usePlatform();
  const { intl } = useZCodeIntl();
  const status = useChromeExtensionBridgeStatus();
  const openExtensionsPage = useOpenExtensionsPage();

  if (!platform.getChromeExtensionBridgeStatus || !platform.openChromeExtensionDirectory) {
    return null;
  }

  const connectedBrowsers = EXTENSION_BROWSERS.filter((browser) =>
    status?.browsers.some((item) => item.name === BROWSER_USE_DEFAULT_BROWSER_NAMES[browser]),
  );
  const unavailable = status?.listening === false;
  // 不包外层元素：SettingsRow 靠 first:border-t-0 画行间分隔线，包一层会让它变成首行而丢掉上边框。
  const label = (
    <span data-testid={TID_SETTINGS_BROWSER_EXTERNAL_CONNECTION_ROW}>
      {intl.formatMessage({ id: "settings.browser.otherBrowser.externalConnection" })}
    </span>
  );
  const description = intl.formatMessage({
    id: "settings.browser.otherBrowser.externalConnectionDescription",
  });

  if (connectedBrowsers.length > 0) {
    return (
      <SettingsRow
        label={label}
        description={description}
        control={<ConnectedStatusBadge />}
        // 合并行不区分浏览器，连接上了要让人看得出连的是哪一个；这里只列浏览器全名，不给安装步骤。
        detail={
          <div className="text-ui-base text-foreground-subtle">
            {connectedBrowsers
              .map((browser) =>
                intl.formatMessage({ id: `settings.browser.otherBrowser.option.${browser}` }),
              )
              .join(" · ")}
          </div>
        }
      />
    );
  }

  return (
    <SettingsRow
      label={label}
      description={description}
      control={unavailable ? null : <OpenExtensionFolderButton />}
      detail={
        status ? (
          <div className="space-y-1 text-ui-base text-foreground-subtle">
            <div
              role="status"
              data-testid={TID_SETTINGS_BROWSER_EXTENSION_STATUS}
              data-state={unavailable ? "unavailable" : "notInstalled"}
            >
              {unavailable
                ? intl.formatMessage({ id: "settings.browser.otherBrowser.unavailable" })
                : intl.formatMessage({ id: "settings.browser.otherBrowser.externalNotInstalled" })}
            </div>
            {unavailable ? null : (
              <>
                {EXTENSION_BROWSERS.map((browser) => (
                  <div key={browser} className="space-y-1">
                    <div className="font-medium text-foreground">
                      {intl.formatMessage({
                        id: `settings.browser.otherBrowser.option.${browser}`,
                      })}
                    </div>
                    <ExtensionSteps
                      text={intl.formatMessage({
                        id: `settings.browser.otherBrowser.steps.${browser}`,
                      })}
                      url={BROWSER_USE_EXTENSIONS_PAGE_URLS[browser]}
                      // 这一行有两段步骤，链接 test id 按浏览器区分，避免和按浏览器连接行的单链接混淆。
                      linkTestId={testId(TID_SETTINGS_BROWSER_EXTENSIONS_PAGE_LINK, browser)}
                      onOpen={
                        platform.openBrowserExtensionsPage
                          ? () => void openExtensionsPage(browser)
                          : undefined
                      }
                    />
                  </div>
                ))}
                <div className="break-all font-mono text-ui-sm select-text">
                  {status.extensionDirectory}
                </div>
              </>
            )}
          </div>
        ) : null
      }
    />
  );
}

/** 安装步骤里的扩展页地址做成可点的链接；不支持打开的平台（Web 远控）保持纯文字。 */
function ExtensionSteps({
  text,
  url,
  onOpen,
  linkTestId = TID_SETTINGS_BROWSER_EXTENSIONS_PAGE_LINK,
}: {
  text: string;
  url: string;
  onOpen?: () => void;
  linkTestId?: string;
}) {
  const [before, after = ""] = text.split("{url}");
  return (
    <div>
      {before}
      {onOpen ? (
        <button
          type="button"
          data-testid={linkTestId}
          onClick={onOpen}
          className="rounded-sm text-icon-blue underline-offset-2 outline-none hover:underline focus-visible:underline focus-visible:outline-2 focus-visible:outline-ring"
        >
          {url}
        </button>
      ) : (
        url
      )}
      {after}
    </div>
  );
}
