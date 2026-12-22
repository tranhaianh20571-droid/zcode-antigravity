import {
  TID_CHAT_MODE_SELECT_TRIGGER,
  TID_CHAT_MODE_SELECT_ITEM,
  TID_V4_COMPOSER_EXECUTION_POLICY_HINT,
  testId,
} from "@zcode/shared/test-ids";
import { clearAppData } from "#e2e/helpers/desktop-app";
import {
  getV4ConfigProjection,
  prepareV4ConversationE2E,
  switchV4Mode,
} from "#e2e/helpers/v4-conversation";
import { getUpstreamRequestRecordCount } from "#e2e/helpers/conversation-session-network";

// 05b T5：输入框仅 Native / Intent 两档入口模式；执行权限策略（Build / Guarded / YOLO）
// 由 Settings 统一管理并在输入框旁路轻透出，两者相互独立。
describe("Native/Intent 入口模式与执行权限策略独立", () => {
  after(async () => {
    await clearAppData();
  });

  it("菜单只有 Native / Intent 两项，切换只改入口模式不改 Settings 执行策略，不触发请求", async () => {
    await prepareV4ConversationE2E();
    await switchV4Mode("yolo");
    expect(await getV4ConfigProjection()).toMatchObject({ mode: "yolo", planEnabled: false });
    const before = await getUpstreamRequestRecordCount();
    const trigger = $(`[data-testid="${TID_CHAT_MODE_SELECT_TRIGGER}"]`);
    await trigger.click();
    const nativeItem = $(`[data-testid="${testId(TID_CHAT_MODE_SELECT_ITEM, "native")}"]`);
    const intentItem = $(`[data-testid="${testId(TID_CHAT_MODE_SELECT_ITEM, "intent")}"]`);
    await nativeItem.waitForDisplayed();
    await intentItem.waitForDisplayed();
    expect(await nativeItem.getText()).toMatch(/Native/);
    expect(await intentItem.getText()).toMatch(/Intent/);
    expect(await nativeItem.getAttribute("role")).toBe("menuitemradio");
    expect(await intentItem.getAttribute("role")).toBe("menuitemradio");
    // 旧三档执行策略不再出现在输入框菜单中。
    expect(
      await $(`[data-testid="${testId(TID_CHAT_MODE_SELECT_ITEM, "build")}"]`).isExisting(),
    ).toBe(false);
    expect(
      await $(`[data-testid="${testId(TID_CHAT_MODE_SELECT_ITEM, "guarded")}"]`).isExisting(),
    ).toBe(false);
    expect(
      await $(`[data-testid="${testId(TID_CHAT_MODE_SELECT_ITEM, "yolo")}"]`).isExisting(),
    ).toBe(false);

    await intentItem.click();
    await intentItem.waitForExist({ reverse: true });
    await browser.waitUntil(
      async () => {
        const projection = await getV4ConfigProjection();
        return projection.mode === "yolo" && projection.planEnabled === true;
      },
      { timeout: 15000, timeoutMsg: "切换 Intent 没有保留 yolo 执行策略" },
    );
    // 旁路轻提示当前执行策略（Policy: YOLO）。
    expect(await $(`[data-testid="${TID_V4_COMPOSER_EXECUTION_POLICY_HINT}"]`).getText()).toMatch(
      /YOLO/,
    );

    await trigger.click();
    const intentAgain = $(`[data-testid="${testId(TID_CHAT_MODE_SELECT_ITEM, "intent")}"]`);
    await intentAgain.waitForDisplayed();
    expect(await intentAgain.getAttribute("aria-checked")).toBe("true");
    await $(`[data-testid="${testId(TID_CHAT_MODE_SELECT_ITEM, "native")}"]`).click();
    await intentAgain.waitForExist({ reverse: true });
    await browser.waitUntil(
      async () => {
        const projection = await getV4ConfigProjection();
        return projection.mode === "yolo" && projection.planEnabled === false;
      },
      { timeout: 15000, timeoutMsg: "切回 Native 没有保留 yolo 执行策略" },
    );
    expect(await getUpstreamRequestRecordCount()).toBe(before);
  });
});
