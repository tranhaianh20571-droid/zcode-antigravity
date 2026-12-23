import {
  TID_CHAT_MODE_SELECT_ITEM,
  TID_CHAT_MODE_SELECT_TRIGGER,
  testId,
} from "@zcode/shared/test-ids";
import {
  getV4ConfigProjection,
  prepareV4ConversationE2E,
  setDefaultExecutionPolicyViaSettings,
  switchV4Mode,
} from "#e2e/helpers/v4-conversation";

// 05b T5：Build / Guarded / YOLO 收口到 Settings 统一管理并实时同步活跃会话；
// 输入框只保留 Native / Intent 2 档入口模式，不再出现旧 YOLO 切换确认弹窗。
describe("执行权限策略收口 Settings（原 YOLO 切换确认）", () => {
  before(async () => {
    await prepareV4ConversationE2E();
  });

  it("Settings 切换 YOLO/Guarded 实时生效且保留当前入口模式，输入框菜单仅 Native/Intent", async function () {
    this.timeout(120_000);
    await switchV4Mode("build");
    await setDefaultExecutionPolicyViaSettings("yolo");
    await browser.waitUntil(async () => (await getV4ConfigProjection()).mode === "yolo", {
      timeout: 15_000,
      timeoutMsg: "Settings 切换 YOLO 未同步到 Composer/会话",
    });
    expect(await $('[data-testid="yolo-confirmation-dialog"]').isExisting()).toBe(false);

    const trigger = $(`[data-testid="${TID_CHAT_MODE_SELECT_TRIGGER}"]`);
    await trigger.click();
    await $(`[data-testid="${testId(TID_CHAT_MODE_SELECT_ITEM, "native")}"]`).waitForDisplayed();
    await $(`[data-testid="${testId(TID_CHAT_MODE_SELECT_ITEM, "intent")}"]`).waitForDisplayed();
    for (const legacy of ["build", "guarded", "yolo"]) {
      expect(
        await $(`[data-testid="${testId(TID_CHAT_MODE_SELECT_ITEM, legacy)}"]`).isExisting(),
      ).toBe(false);
    }
    await $(`[data-testid="${testId(TID_CHAT_MODE_SELECT_ITEM, "intent")}"]`).click();
    await browser.waitUntil(
      async () => {
        const projection = await getV4ConfigProjection();
        return projection.mode === "yolo" && projection.planEnabled === true;
      },
      { timeout: 15_000, timeoutMsg: "Intent 入口模式没有保留 YOLO 执行策略" },
    );

    // 修改执行策略不改变已有会话的入口模式。
    await setDefaultExecutionPolicyViaSettings("guarded");
    await browser.waitUntil(
      async () => {
        const projection = await getV4ConfigProjection();
        return projection.mode === "guarded" && projection.planEnabled === true;
      },
      { timeout: 15_000, timeoutMsg: "Settings 切换 Guarded 时不应重置 Intent 入口模式" },
    );
    await switchV4Mode("native");
    await browser.waitUntil(
      async () => {
        const projection = await getV4ConfigProjection();
        return projection.mode === "guarded" && projection.planEnabled === false;
      },
      { timeout: 15_000, timeoutMsg: "切回 Native 后执行策略不应变化" },
    );
  });
});
