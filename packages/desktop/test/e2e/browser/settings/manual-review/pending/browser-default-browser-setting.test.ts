import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { PlatformChannels } from "@zcode/shared";
import {
  TID_SETTINGS_BROWSER_DEFAULT_BROWSER_ITEM,
  TID_SETTINGS_BROWSER_DEFAULT_BROWSER_TRIGGER,
  TID_SETTINGS_BROWSER_EXTERNAL_CONNECTION_ROW,
  TID_SETTINGS_BROWSER_EXTENSION_ROW,
  TID_SETTINGS_BROWSER_EXTENSION_STATUS,
  TID_SETTINGS_BROWSER_EXTENSIONS_PAGE_LINK,
  TID_SETTINGS_PAGE,
  TID_SETTINGS_SECTION_NAV,
  TID_TASK_SETTINGS_BUTTON,
  testId,
} from "@zcode/shared/test-ids";
import {
  clearAppData,
  clickTestIdByDom,
  clickTestIdByWebDriver,
  getE2EAppDataPaths,
  waitForTestIdByDom,
} from "#e2e/helpers/desktop-app";
import { prepareConversationE2E, waitForToastContaining } from "#e2e/helpers/conversation-session";
import { reloadElectronSessionPreservingBrowserProfile } from "#e2e/helpers/e2e-electron-reload";
import { sel } from "#e2e/helpers/selectors";

// BU-E2E-029（docs/browser-use/2026-11-18-chrome-extension-backend-spec.md §5.1/§8）：
// 「默认浏览器」与「启用浏览器控制」同卡片、紧跟开关，没有单独分区；「导入 Chrome 登录状态」在「浏览器数据」卡片第一行
// （BS-037，Windows 不显示导入行）；默认是内置浏览器，此时不显示按浏览器的连接行，改为常驻一行合并的外部浏览器连接行
// （Chrome / Edge 共用一行，test id 与按浏览器的连接行分开）；
// 选 Google Chrome / Microsoft Edge 后写入本机 setting.json，并只显示对应浏览器的「控制我的 …」行与其连接状态；
// 重启后仍保留；改回内置浏览器后按浏览器的连接行消失，换成常驻的外部浏览器连接行。
// E2E 运行不监听扩展端口，连接状态显示的是「端口不可用」，这里只断言状态元素存在，不断言已连接；
// 常驻行的「已连接 / 未连接」两种状态由打桩与 Main 推送驱动后断言。
// 扩展页链接：把 Main 的状态与「打开扩展页」handler 换成桩，得到「未安装」状态，点击步骤里的
// chrome://extensions，断言请求带的是所选浏览器、复制结果弹出提示。真实打开 / 复制由 Main 按平台决定（spec §8），
// 不在 E2E 里执行，避免打开开发机上的真实浏览器。

type DefaultBrowser = "iab" | "chrome" | "edge";
const OPTION_LABELS: Record<DefaultBrowser, readonly string[]> = {
  iab: ["内置浏览器", "Built-in browser"],
  chrome: ["Google Chrome"],
  edge: ["Microsoft Edge"],
};
const REMOVED_SECTION_TITLES = ["使用其他浏览器", "Use another browser"];
/** 打桩返回的扩展目录；常驻行与按浏览器连接行都展示它，E2E 据此断言目录可见。 */
const STUB_EXTENSION_DIRECTORY = "/tmp/zcode-e2e/browser-extension";
const ROW_LABELS: Record<Exclude<DefaultBrowser, "iab">, readonly string[]> = {
  chrome: ["控制我的 Google Chrome", "Control my Google Chrome"],
  edge: ["控制我的 Microsoft Edge", "Control my Microsoft Edge"],
};

async function openBrowserSettings(): Promise<void> {
  await clickTestIdByDom(TID_TASK_SETTINGS_BUTTON, { timeout: 15_000 });
  await waitForTestIdByDom(TID_SETTINGS_PAGE, { timeout: 15_000 });
  await clickTestIdByDom(testId(TID_SETTINGS_SECTION_NAV, "browser"), { timeout: 15_000 });
  await waitForTestIdByDom(TID_SETTINGS_BROWSER_DEFAULT_BROWSER_TRIGGER, {
    timeout: 15_000,
    timeoutMsg: "浏览器设置页没有「默认浏览器」下拉",
  });
}

async function expectPlacedUnderBrowserControl(): Promise<void> {
  const placement = await browser.execute((removedTitles: readonly string[]) => {
    const control = document.querySelector(
      '[data-settings-search-id="settings.browser.control.title"]',
    );
    const defaultRow = document.querySelector(
      '[data-settings-search-id="settings.browser.otherBrowser.defaultBrowser"]',
    );
    const importRow = document.querySelector(
      '[data-settings-search-id="settings.browser.import.title"]',
    );
    const clearCacheRow = document.querySelector(
      '[data-settings-search-id="settings.browser.clearCache.title"]',
    );
    const pageText = document.body.innerText;
    return {
      nextToControl: Boolean(control && defaultRow && control.nextElementSibling === defaultRow),
      removedSectionShown: removedTitles.some((title) => pageText.includes(title)),
      importFirstInDataCard: importRow
        ? Boolean(clearCacheRow && importRow.nextElementSibling === clearCacheRow)
        : navigator.userAgent.includes("Windows"),
    };
  }, REMOVED_SECTION_TITLES);
  expect(placement).toEqual({
    nextToControl: true,
    removedSectionShown: false,
    importFirstInDataCard: true,
  });
}

async function expectSelected(browserChoice: DefaultBrowser): Promise<void> {
  const trigger = $(sel(TID_SETTINGS_BROWSER_DEFAULT_BROWSER_TRIGGER));
  await browser.waitUntil(
    async () => OPTION_LABELS[browserChoice].includes((await trigger.getText()).trim()),
    { timeout: 15_000, timeoutMsg: `下拉没有显示 ${browserChoice}` },
  );
  for (const extensionBrowser of ["chrome", "edge"] as const) {
    const row = $(sel(testId(TID_SETTINGS_BROWSER_EXTENSION_ROW, extensionBrowser)));
    if (extensionBrowser === browserChoice) {
      await row.waitForDisplayed({
        timeout: 15_000,
        timeoutMsg: `选 ${browserChoice} 后没有出现「控制我的 …」行`,
      });
      expect(ROW_LABELS[extensionBrowser]).toContain((await row.getText()).trim());
      await waitForTestIdByDom(TID_SETTINGS_BROWSER_EXTENSION_STATUS, {
        timeout: 15_000,
        timeoutMsg: "「控制我的 …」行没有连接状态",
      });
    } else {
      await row.waitForExist({
        reverse: true,
        timeout: 15_000,
        timeoutMsg: `选 ${browserChoice} 时不应显示 ${extensionBrowser} 的连接行`,
      });
    }
  }
}

/** 打桩返回的已连接浏览器；常驻行要列出已连接的浏览器全名，E2E 据此断言。 */
const STUB_CONNECTED_BROWSERS = [
  { name: "Google Chrome", extensionVersion: "0.1.4" },
  { name: "Microsoft Edge", extensionVersion: "0.1.4" },
] as const;

async function stubExtensionMainHandlers(
  connectedBrowsers: readonly { name: string; extensionVersion: string }[] = [],
): Promise<void> {
  await browser.electron.execute(
    (electron, statusChannel, pageChannel, extensionDirectory, browsers) => {
      const state = globalThis as typeof globalThis & { __extensionsPageRequests?: string[] };
      state.__extensionsPageRequests = [];
      electron.ipcMain.removeHandler(statusChannel);
      electron.ipcMain.handle(statusChannel, () => ({
        listening: true,
        extensionDirectory,
        browsers: [...browsers],
      }));
      electron.ipcMain.removeHandler(pageChannel);
      electron.ipcMain.handle(pageChannel, (_event, browserChoice: string) => {
        state.__extensionsPageRequests?.push(browserChoice);
        return { result: "copied", url: `${browserChoice}://extensions` };
      });
    },
    PlatformChannels.GetChromeExtensionBridgeStatus,
    PlatformChannels.OpenBrowserExtensionsPage,
    STUB_EXTENSION_DIRECTORY,
    connectedBrowsers,
  );
}

async function extensionsPageRequests(): Promise<string[]> {
  return browser.electron.execute(() => {
    const state = globalThis as typeof globalThis & { __extensionsPageRequests?: string[] };
    return [...(state.__extensionsPageRequests ?? [])];
  });
}

async function expectExtensionsPageLink(browserChoice: "chrome" | "edge"): Promise<void> {
  const link = $(sel(TID_SETTINGS_BROWSER_EXTENSIONS_PAGE_LINK));
  await link.waitForDisplayed({ timeout: 15_000, timeoutMsg: "未安装状态没有扩展页链接" });
  expect((await link.getText()).trim()).toBe(`${browserChoice}://extensions`);
  const before = (await extensionsPageRequests()).length;
  await clickTestIdByDom(TID_SETTINGS_BROWSER_EXTENSIONS_PAGE_LINK, { timeout: 15_000 });
  await waitForToastContaining(["已复制", "Copied"], "点击扩展页链接后没有复制提示");
  await browser.waitUntil(
    async () => (await extensionsPageRequests()).slice(before).join(",") === browserChoice,
    { timeout: 15_000, timeoutMsg: `扩展页请求不是 ${browserChoice}` },
  );
}

/** 默认浏览器为内置浏览器时的常驻外部浏览器连接行：只断言行与状态元素存在，状态可能是「端口不可用」。 */
async function expectExternalConnectionRow(): Promise<void> {
  const row = $(sel(TID_SETTINGS_BROWSER_EXTERNAL_CONNECTION_ROW));
  await row.waitForDisplayed({
    timeout: 15_000,
    timeoutMsg: "默认浏览器为内置浏览器时没有外部浏览器连接行",
  });
  await waitForTestIdByDom(TID_SETTINGS_BROWSER_EXTENSION_STATUS, {
    timeout: 15_000,
    timeoutMsg: "外部浏览器连接行没有连接状态",
  });
}

/** Main 推送一次桥接状态；连接行只接收推送、不轮询（spec §8），推送后行必须跟着更新。 */
async function pushExtensionBridgeStatus(
  connectedBrowsers: readonly { name: string; extensionVersion: string }[],
): Promise<void> {
  await browser.electron.execute(
    (electron, statusChangedChannel, extensionDirectory, browsers) => {
      const status = { listening: true, extensionDirectory, browsers: [...browsers] };
      for (const win of electron.BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.webContents.send(statusChangedChannel, status);
      }
    },
    PlatformChannels.ChromeExtensionBridgeStatusChanged,
    STUB_EXTENSION_DIRECTORY,
    connectedBrowsers,
  );
}

interface ExternalConnectionRowSnapshot {
  state: string | null;
  text: string;
  hasDirectory: boolean;
  hasOpenFolder: boolean;
  linkCount: number;
}

/**
 * 读取常驻外部浏览器连接行当前的渲染结果。连接行与「默认浏览器」行同卡片、互为兄弟，
 * 用「默认浏览器」行定位卡片，再取包含常驻行标签的那一行，避免把页面其他文本算进来。
 */
async function readExternalConnectionRow(): Promise<ExternalConnectionRowSnapshot | null> {
  return browser.execute(
    (rowTestId, statusTestId, linkTestIdPrefix, extensionDirectory) => {
      const label = document.querySelector(`[data-testid="${rowTestId}"]`);
      const card = document.querySelector(
        '[data-settings-search-id="settings.browser.otherBrowser.defaultBrowser"]',
      )?.parentElement;
      const row = [...(card?.children ?? [])].find((child) => child.contains(label as Node));
      if (!row) return null;
      const text = row.textContent ?? "";
      return {
        state:
          row.querySelector(`[data-testid="${statusTestId}"]`)?.getAttribute("data-state") ?? null,
        text,
        hasDirectory: text.includes(extensionDirectory),
        hasOpenFolder: text.includes("打开扩展文件夹") || text.includes("Open extension folder"),
        linkCount: row.querySelectorAll(`[data-testid^="${linkTestIdPrefix}"]`).length,
      };
    },
    TID_SETTINGS_BROWSER_EXTERNAL_CONNECTION_ROW,
    TID_SETTINGS_BROWSER_EXTENSION_STATUS,
    TID_SETTINGS_BROWSER_EXTENSIONS_PAGE_LINK,
    STUB_EXTENSION_DIRECTORY,
  );
}

async function waitForExternalConnectionRowState(
  state: "connected" | "notInstalled" | "unavailable",
): Promise<void> {
  await browser.waitUntil(async () => (await readExternalConnectionRow())?.state === state, {
    timeout: 15_000,
    timeoutMsg: `外部浏览器连接行的状态不是 ${state}`,
  });
}

/** 常驻行未连接时：Chrome、Edge 各有一段安装步骤和可点的扩展页地址，另有扩展目录与「打开扩展文件夹」。 */
async function expectExternalConnectionRowNotInstalled(): Promise<void> {
  await waitForExternalConnectionRowState("notInstalled");
  for (const extensionBrowser of ["chrome", "edge"] as const) {
    const linkId = testId(TID_SETTINGS_BROWSER_EXTENSIONS_PAGE_LINK, extensionBrowser);
    const link = $(sel(linkId));
    await link.waitForDisplayed({
      timeout: 15_000,
      timeoutMsg: `常驻外部浏览器连接行没有 ${extensionBrowser} 的扩展页链接`,
    });
    expect((await link.getText()).trim()).toBe(`${extensionBrowser}://extensions`);
    const before = (await extensionsPageRequests()).length;
    await clickTestIdByDom(linkId, { timeout: 15_000 });
    await waitForToastContaining(["已复制", "Copied"], "点击扩展页链接后没有复制提示");
    await browser.waitUntil(
      async () => (await extensionsPageRequests()).slice(before).join(",") === extensionBrowser,
      { timeout: 15_000, timeoutMsg: `扩展页请求不是 ${extensionBrowser}` },
    );
  }
  const row = await readExternalConnectionRow();
  expect(row).toMatchObject({ hasDirectory: true, hasOpenFolder: true, linkCount: 2 });
}

/**
 * 常驻行已连接时：只显示绿色「已连接」并列出已连接的浏览器全名，不显示安装步骤、扩展目录与「打开扩展文件夹」。
 * 行标签本身也含两个浏览器名，所以这里断言的是用「 · 」连接的列表，而不是任意出现。
 */
async function expectExternalConnectionRowConnected(): Promise<void> {
  await waitForExternalConnectionRowState("connected");
  const row = await readExternalConnectionRow();
  expect(row).toMatchObject({ hasDirectory: false, hasOpenFolder: false, linkCount: 0 });
  expect(row?.text).toContain("Google Chrome · Microsoft Edge");
}

async function choose(browserChoice: DefaultBrowser): Promise<void> {
  await clickTestIdByWebDriver(TID_SETTINGS_BROWSER_DEFAULT_BROWSER_TRIGGER, { timeout: 15_000 });
  await $(sel(testId(TID_SETTINGS_BROWSER_DEFAULT_BROWSER_ITEM, browserChoice))).waitForDisplayed({
    timeout: 15_000,
    timeoutMsg: "下拉没有展开",
  });
  await clickTestIdByDom(testId(TID_SETTINGS_BROWSER_DEFAULT_BROWSER_ITEM, browserChoice), {
    timeout: 15_000,
  });
}

async function expectPersisted(browserChoice: DefaultBrowser): Promise<void> {
  const settingsFile = join(getE2EAppDataPaths().appDataDir, "setting.json");
  await browser.waitUntil(
    async () => {
      const saved = JSON.parse(await readFile(settingsFile, "utf8")) as Record<string, unknown>;
      return saved.browserUseDefaultBrowser === browserChoice;
    },
    {
      timeout: 15_000,
      timeoutMsg: `setting.json 里 browserUseDefaultBrowser 不是 ${browserChoice}`,
    },
  );
}

describe("BU-E2E-029：默认浏览器设置", () => {
  after(async () => {
    await clearAppData();
  });

  it("默认内置浏览器常驻外部浏览器连接行；选 Chrome / Edge 显示对应连接行与可点的扩展页链接并落盘，重启后保留；改回内置浏览器后换成常驻行并可安装", async function () {
    this.timeout(240_000);
    await prepareConversationE2E({ skipProvider: true });
    await openBrowserSettings();
    await expectPlacedUnderBrowserControl();
    await expectSelected("iab");
    await expectExternalConnectionRow();
    await stubExtensionMainHandlers();

    await choose("chrome");
    await expectSelected("chrome");
    await expectPersisted("chrome");
    await expectExtensionsPageLink("chrome");

    await choose("edge");
    await expectSelected("edge");
    await expectPersisted("edge");
    await expectExtensionsPageLink("edge");

    await reloadElectronSessionPreservingBrowserProfile(browser);
    await prepareConversationE2E({ skipProvider: true });
    await openBrowserSettings();
    await expectSelected("edge");
    // 重载后重新打桩：最后一步要让常驻行以「未连接」状态挂载，才能断言安装步骤、扩展目录与打开入口。
    await stubExtensionMainHandlers();

    await choose("iab");
    await expectSelected("iab");
    await expectPersisted("iab");
    await expectExternalConnectionRow();
    await expectExternalConnectionRowNotInstalled();

    // 连接状态只走 Main 推送（spec §8）：推一次「已连接」必须换成绿标与浏览器全名列表，
    // 再推回「未连接」必须恢复安装步骤——浏览器关掉后行要跟着退回未连接。
    await pushExtensionBridgeStatus(STUB_CONNECTED_BROWSERS);
    await expectExternalConnectionRowConnected();
    await pushExtensionBridgeStatus([]);
    await waitForExternalConnectionRowState("notInstalled");
  });
});
