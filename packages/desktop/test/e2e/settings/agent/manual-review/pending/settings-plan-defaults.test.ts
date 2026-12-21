import {
  TID_SETTINGS_BACK_BUTTON,
  TID_SETTINGS_DEFAULT_PERMISSION_MODE_OPTION,
  TID_SETTINGS_DEFAULT_PERMISSION_MODE_SELECT,
  TID_SETTINGS_PAGE,
  TID_SETTINGS_PLAN_REVIEW_RHYTHM_OPTION,
  TID_SETTINGS_PLAN_REVIEW_RHYTHM_SELECT,
  TID_SETTINGS_SECTION_NAV,
  TID_TASK_SETTINGS_BUTTON,
  testId,
} from "@zcode/shared/test-ids";
import {
  clearAppData,
  clickTestIdByDom,
  clickTestIdByWebDriver,
  pinE2ELocale,
  readSettings,
  waitForTestIdByDom,
} from "#e2e/helpers/desktop-app";
import {
  getV4ConfigProjection,
  prepareV4ConversationE2E,
  startNewV4Draft,
} from "#e2e/helpers/v4-conversation";

const nav = testId(TID_SETTINGS_SECTION_NAV, "agentBehavior");
const page = () => $(`[data-testid="${TID_SETTINGS_PAGE}"]`);
const modeTrigger = () => $(`[data-testid="${TID_SETTINGS_DEFAULT_PERMISSION_MODE_SELECT}"]`);
const rhythmTrigger = () => $(`[data-testid="${TID_SETTINGS_PLAN_REVIEW_RHYTHM_SELECT}"]`);

// Ticket 03：新会话默认权限模式与 Plan 规划节奏（Settings → 行为与工具）。
describe("Plan 设置：新会话默认权限模式与规划节奏", () => {
  before(async () => {
    await prepareV4ConversationE2E();
    await pinE2ELocale("zh-CN");
    await clickTestIdByDom(TID_TASK_SETTINGS_BUTTON, {
      timeout: 15_000,
      timeoutMsg: "没有找到设置入口按钮",
    });
    await page().waitForDisplayed({ timeout: 15_000 });
    await clickTestIdByDom(nav, {
      timeout: 15_000,
      timeoutMsg: "设置页没有出现行为与工具分区入口",
    });
    await waitForTestIdByDom(TID_SETTINGS_DEFAULT_PERMISSION_MODE_SELECT, {
      timeout: 15_000,
      timeoutMsg: "行为与工具设置没有新会话默认权限模式选择器",
    });
    await waitForTestIdByDom(TID_SETTINGS_PLAN_REVIEW_RHYTHM_SELECT, {
      timeout: 15_000,
      timeoutMsg: "行为与工具设置没有 Plan 规划节奏选择器",
    });
  });

  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("默认值正确，修改后落盘并在重开设置与新会话草稿中生效", async function () {
    this.timeout(120_000);
    const initial = await readSettings();
    expect(initial.defaultPermissionMode ?? "build").toBe("build");
    expect(initial.planReviewRhythm ?? "adaptive").toBe("adaptive");

    await selectByTestId(
      TID_SETTINGS_DEFAULT_PERMISSION_MODE_SELECT,
      testId(TID_SETTINGS_DEFAULT_PERMISSION_MODE_OPTION, "guarded"),
    );
    await browser.waitUntil(
      async () => (await readSettings()).defaultPermissionMode === "guarded",
      { timeout: 15_000, timeoutMsg: "新会话默认权限模式没有保存为 guarded" },
    );
    await selectByTestId(
      TID_SETTINGS_PLAN_REVIEW_RHYTHM_SELECT,
      testId(TID_SETTINGS_PLAN_REVIEW_RHYTHM_OPTION, "two-stage"),
    );
    await browser.waitUntil(
      async () =>
        (await readSettings()).defaultPermissionMode === "guarded" &&
        (await readSettings()).planReviewRhythm === "two-stage",
      { timeout: 15_000, timeoutMsg: "Plan 规划节奏没有保存为 two-stage" },
    );

    // 关闭设置重新打开，选择器恢复已保存值。
    await clickTestIdByDom(TID_SETTINGS_BACK_BUTTON, { timeout: 15_000 });
    await clickTestIdByDom(TID_TASK_SETTINGS_BUTTON, {
      timeout: 15_000,
      timeoutMsg: "重新打开设置失败",
    });
    await page().waitForDisplayed({ timeout: 15_000 });
    await clickTestIdByDom(nav, { timeout: 15_000 });
    await waitForTestIdByDom(TID_SETTINGS_DEFAULT_PERMISSION_MODE_SELECT, { timeout: 15_000 });
    const modeText = await modeTrigger().getText();
    expect(modeText).toMatch(/Guarded/i);
    const rhythmText = await rhythmTrigger().getText();
    expect(rhythmText).toMatch(/两段|two-stage/i);

    // 新会话草稿应继承默认权限模式 guarded（隔离 HOME 无 Recent 覆盖）。
    await clickTestIdByDom(TID_SETTINGS_BACK_BUTTON, { timeout: 15_000 });
    await startNewV4Draft();
    await browser.waitUntil(async () => (await getV4ConfigProjection()).mode === "guarded", {
      timeout: 15_000,
      timeoutMsg: "新会话草稿没有使用默认权限模式 guarded",
    });
  });
});

async function selectByTestId(triggerId: string, itemId: string) {
  await waitForTestIdByDom(triggerId, {
    timeout: 15_000,
    timeoutMsg: `没有找到下拉触发器 ${triggerId}`,
  });
  await clickTestIdByWebDriver(triggerId, {
    timeout: 15_000,
    timeoutMsg: `下拉触发器不可点击 ${triggerId}`,
  });
  await waitForTestIdByDom(itemId, {
    timeout: 15_000,
    timeoutMsg: `下拉菜单没有出现选项 ${itemId}`,
  });
  await clickTestIdByWebDriver(itemId, {
    timeout: 15_000,
    timeoutMsg: `下拉选项不可点击 ${itemId}`,
  });
}
