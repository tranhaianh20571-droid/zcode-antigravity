/**
 * 桌面壁纸验收。spec：docs/ui/desktop-wallpaper.md §6
 */
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TID_TASK_SETTINGS_BUTTON, TID_SETTINGS_SECTION_NAV, testId } from "@zcode/shared/test-ids";
import {
  clearAppData,
  clickTestIdByDom,
  DEFAULT_WORKSPACE,
  getE2EAppDataPaths,
  waitForWorkspaceApp,
} from "#e2e/helpers/desktop-app";

// 48x30 的纯色 PNG，足够验证加载与样式，不触发缩放。
const FIXTURE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAADAAAAAeCAIAAADlxgqWAAAAMElEQVR42u3OMQ0AAAgDsMlBE+qQigkOjiYV0FTPKxESEhISEhISEhISEhISEhK6tNrLX5ugK9inAAAAAElFTkSuQmCC";

async function openAppearance() {
  await clickTestIdByDom(TID_TASK_SETTINGS_BUTTON);
  await clickTestIdByDom(testId(TID_SETTINGS_SECTION_NAV, "appearance"));
}

/** 下一次 dialog.showOpenDialog 回放指定文件。 */
async function replayNextOpenDialog(filePath: string) {
  await browser.electron.execute((electron, selected) => {
    const original = electron.dialog.showOpenDialog;
    electron.dialog.showOpenDialog = (async () => {
      electron.dialog.showOpenDialog = original;
      return { canceled: false, filePaths: [selected] };
    }) as typeof original;
  }, filePath);
}

const hasWallpaperAttribute = () =>
  browser.execute(() => document.documentElement.hasAttribute("data-app-wallpaper"));

/** 窗口外框计算背景色的 alpha；color-mix 序列化为 color(srgb r g b / a)，不透明时为 rgb()。 */
const frameAlpha = () =>
  browser.execute(() => {
    const frame = document.querySelector("[data-desktop-window-frame]");
    if (!frame) return -1;
    const color = getComputedStyle(frame).backgroundColor;
    const match = /\/\s*([\d.]+)\s*\)$/.exec(color) ?? /rgba\([^)]*,\s*([\d.]+)\)$/.exec(color);
    return match ? Number(match[1]) : 1;
  });

async function chooseOption(triggerTestId: string, label: string) {
  await clickTestIdByDom(triggerTestId);
  // Radix Select 的选项挂在 body 下的 portal 里，按可见文本精确匹配。
  await browser.waitUntil(
    async () =>
      browser.execute((text) => {
        const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
          (element) => element.textContent?.trim() === text,
        );
        option?.click();
        return Boolean(option);
      }, label),
    { timeout: 10_000, timeoutMsg: `下拉选项 ${label} 没有出现` },
  );
}

async function readWallpaperSetting(appDataDir: string) {
  const raw = JSON.parse(await readFile(join(appDataDir, "setting.json"), "utf-8")) as {
    desktopWallpaper?: { fileId?: string; surfaceOpacity?: number } | null;
  };
  return raw.desktopWallpaper;
}

describe("桌面壁纸", () => {
  after(async () => {
    await clearAppData();
  });

  it("导入、调节、重载保留、协议拒绝非法地址、移除恢复默认", async function () {
    this.timeout(180_000);
    await waitForWorkspaceApp(DEFAULT_WORKSPACE, 45_000);
    const { appDataDir } = getE2EAppDataPaths();

    // 场景 1：默认无壁纸
    expect(await hasWallpaperAttribute()).toBe(false);
    expect(await $('[data-testid="app-wallpaper-layer"]').isExisting()).toBe(false);
    expect(await frameAlpha()).toBe(1);

    // 场景 2：导入
    const fixtureDir = await mkdtemp(join(tmpdir(), "zcode-wallpaper-e2e-"));
    const fixture = join(fixtureDir, "wallpaper.png");
    await writeFile(fixture, Buffer.from(FIXTURE_PNG_BASE64, "base64"));
    await openAppearance();
    await replayNextOpenDialog(fixture);
    await clickTestIdByDom("settings-wallpaper-import");
    await $('[data-testid="settings-wallpaper-preview"]').waitForDisplayed({ timeout: 15_000 });
    await browser.waitUntil(hasWallpaperAttribute, {
      timeout: 15_000,
      timeoutMsg: "导入后 html 没有出现 data-app-wallpaper",
    });
    const setting = await readWallpaperSetting(appDataDir);
    expect(setting?.fileId).toMatch(/^[0-9a-f]{16}\.png$/);
    expect(await readdir(join(appDataDir, "wallpapers"))).toEqual([setting!.fileId]);
    expect(await frameAlpha()).toBeLessThan(1);
    const naturalWidth = await browser.execute(
      () => document.querySelector<HTMLImageElement>(".app-wallpaper-media")?.naturalWidth ?? 0,
    );
    expect(naturalWidth).toBeGreaterThan(0);
    await browser.saveScreenshot(
      join(process.env.ZCODE_E2E_ARTIFACT_DIR ?? fixtureDir, "desktop-wallpaper-enabled.png"),
    );

    // 场景 3：调节
    await chooseOption("settings-wallpaper-surface-opacity", "100%");
    await browser.waitUntil(async () => (await frameAlpha()) === 1, {
      timeout: 10_000,
      timeoutMsg: "界面不透明度 100% 后外框仍是半透明",
    });
    await chooseOption("settings-wallpaper-dim", "30%");
    await chooseOption("settings-wallpaper-blur", "8px");
    await browser.waitUntil(
      async () =>
        browser.execute(() => {
          const media = document.querySelector(".app-wallpaper-media");
          const dim = document.querySelector(".app-wallpaper-dim");
          return Boolean(
            media &&
            dim &&
            getComputedStyle(media).filter.includes("blur(8px)") &&
            getComputedStyle(dim).opacity === "0.3",
          );
        }),
      { timeout: 10_000, timeoutMsg: "压暗与模糊没有作用到壁纸层" },
    );
    await chooseOption("settings-wallpaper-surface-opacity", "60%");
    await browser.waitUntil(async () => (await frameAlpha()) < 1, { timeout: 10_000 });

    // 场景 4：重载后保留
    await browser.refresh();
    await waitForWorkspaceApp(DEFAULT_WORKSPACE, 45_000);
    await browser.waitUntil(hasWallpaperAttribute, {
      timeout: 15_000,
      timeoutMsg: "重载后壁纸没有恢复",
    });

    // 场景 5：协议只解析库内平面文件名
    const rejected = await browser.executeAsync((done: (loaded: boolean) => void) => {
      const image = new Image();
      image.onload = () => done(true);
      image.onerror = () => done(false);
      image.src = "zcode-wallpaper://image/..%2Fsetting.json";
    });
    expect(rejected).toBe(false);

    // 场景 6：移除
    await openAppearance();
    await clickTestIdByDom("settings-wallpaper-remove");
    await browser.waitUntil(async () => !(await hasWallpaperAttribute()), {
      timeout: 10_000,
      timeoutMsg: "移除后 data-app-wallpaper 仍存在",
    });
    expect(await frameAlpha()).toBe(1);
    expect(await readWallpaperSetting(appDataDir)).toBeNull();
  });
});
