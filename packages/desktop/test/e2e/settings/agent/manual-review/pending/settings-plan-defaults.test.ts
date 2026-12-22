import {
  TID_SETTINGS_BACK_BUTTON,
  TID_SETTINGS_DEFAULT_GOVERNANCE_MODE_OPTION,
  TID_SETTINGS_DEFAULT_GOVERNANCE_MODE_SELECT,
  TID_SETTINGS_DEFAULT_PERMISSION_MODE_OPTION,
  TID_SETTINGS_DEFAULT_PERMISSION_MODE_SELECT,
  TID_SETTINGS_PAGE,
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
const policyTrigger = () => $(`[data-testid="${TID_SETTINGS_DEFAULT_PERMISSION_MODE_SELECT}"]`);
const governanceTrigger = () =>
  $(`[data-testid="${TID_SETTINGS_DEFAULT_GOVERNANCE_MODE_SELECT}"]`);

// 05b T1/T5：执行权限策略（Build / Guarded / YOLO）与默认入口模式（Native / Intent）统一在 Settings 管理。
describe("Settings：默认入口模式与执行权限策略", () => {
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
    await waitForTestIdByDom(TID_SETTINGS_DEFAULT_GOVERNANCE_MODE_SELECT, {
      timeout: 15_000,
      timeoutMsg: "行为与工具设置没有默认入口模式选择器",
    });
    await waitForTestIdByDom(TID_SETTINGS_DEFAULT_PERMISSION_MODE_SELECT, {
      timeout: 15_000,
      timeoutMsg: "行为与工具设置没有执行权限策略选择器",
    });
  });

  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("默认值正确，修改后落盘并在重开设置与新会话草稿中生效", async function () {
    this.timeout(120_000);
    const initial = await readSettings();
    expect(initial.defaultGovernanceMode ?? "native").toBe("native");
    expect(initial.defaultPermissionMode ?? "build").toBe("build");

    await selectByTestId(
      TID_SETTINGS_DEFAULT_GOVERNANCE_MODE_SELECT,
      testId(TID_SETTINGS_DEFAULT_GOVERNANCE_MODE_OPTION, "intent"),
    );
    await selectByTestId(
      TID_SETTINGS_DEFAULT_PERMISSION_MODE_SELECT,
      testId(TID_SETTINGS_DEFAULT_PERMISSION_MODE_OPTION, "guarded"),
    );
    await browser.waitUntil(
      async () => {
        const settings = await readSettings();
        return (
          settings.defaultGovernanceMode === "intent" &&
          settings.defaultPermissionMode === "guarded"
        );
      },
      { timeout: 15_000, timeoutMsg: "Settings 默认入口模式/执行权限策略没有落盘" },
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
    expect(await policyTrigger().getText()).toMatch(/Guarded/i);
    expect(await governanceTrigger().getText()).toMatch(/Intent/i);
    // 已移除的旧 Plan 设置与规划文档目录不能再出现。
    expect(await $('[data-testid="settings-plan-auto-enter-switch"]').isExisting()).toBe(false);
    expect(await $('[data-testid="settings-plan-review-rhythm-select"]').isExisting()).toBe(false);
    expect(
      await $('[data-testid="settings-plan-artifact-directories-input"]').isExisting(),
    ).toBe(false);
    expect(await $('[data-testid="settings-plan-artifact-directories"]').isExisting()).toBe(false);
    expect(await page().getText()).not.toContain("规划文档目录");

    // 新会话草稿严格采用最新 Settings：执行策略 guarded + 入口模式 Intent。
    await clickTestIdByDom(TID_SETTINGS_BACK_BUTTON, { timeout: 15_000 });
    await startNewV4Draft();
    await browser.waitUntil(
      async () => {
        const projection = await getV4ConfigProjection();
        return projection.mode === "guarded" && projection.planEnabled === true;
      },
      {
        timeout: 15_000,
        timeoutMsg: "新会话草稿没有同时使用默认入口模式 Intent 与执行策略 guarded",
      },
    );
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
