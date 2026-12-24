import {
  TID_V4_COLLAPSED_INTERACTION_QUEUE,
  TID_V4_INTERACTION_QUEUE_BAR,
  TID_V4_INTERACTION_QUEUE_COUNTER,
  TID_V4_INTERACTION_QUEUE_MENU_TRIGGER,
  TID_V4_INTERACTION_QUEUE_NEXT,
} from "@zcode/shared/test-ids";
import { clearAppData } from "#e2e/helpers/desktop-app";
import {
  prepareV4ConversationE2E,
  sendV4Prompt,
  waitForV4AssistantMessageContaining,
  waitForV4ConversationState,
} from "#e2e/helpers/v4-conversation";

const PROMPT_MARKER = "E2E_INTERACTION_QUEUE_PROMPT";

// 05b T4：多条并发挂起交互（同一条 assistant 消息并行两个 AskUserQuestion）时，
// 展开弹窗顶部与收起胶囊显示 1 / N 计数、上一条/下一条与下拉直选，
// 折叠态按 interactionId 独立维护，任一条收口后自动收敛到剩余项。
describe("并发挂起交互排队 E2E（T4）", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("1 / 2 排队切换、收起保留折叠态并在决议后自动回显剩余项", async function () {
    this.timeout(120_000);
    await prepareV4ConversationE2E();
    await sendV4Prompt(`${PROMPT_MARKER} ${Date.now()}: ask two concurrent questions.`);

    await $(`[data-testid="${TID_V4_INTERACTION_QUEUE_BAR}"]`).waitForDisplayed({
      timeout: 60_000,
      timeoutMsg: "并发挂起交互没有展示排队条",
    });
    const waitForCounter = async (expected: string) => {
      await browser.waitUntil(
        async () =>
          (await $(`[data-testid="${TID_V4_INTERACTION_QUEUE_COUNTER}"]`).getText()).trim() ===
          expected,
        { timeout: 15_000, timeoutMsg: `排队计数没有变为 ${expected}` },
      );
    };
    await waitForCounter("1 / 2");
    const card = () => $('[data-elicitation-dialog-card="true"]');
    await browser.waitUntil(
      async () => (await card().getText()).includes("E2E_INTERACTION_QUEUE_Q1"),
      { timeout: 15_000, timeoutMsg: "队首交互不是 Q1" },
    );

    // 收起 Q1：胶囊同步显示排队计数与切换入口（折叠态按 Q1 独立保存）。
    await $('[data-testid="elicitation-collapse-button"]').click();
    await $('[data-testid="v4-collapsed-interaction-capsule"]').waitForDisplayed({
      timeout: 15_000,
    });
    await $(`[data-testid="${TID_V4_COLLAPSED_INTERACTION_QUEUE}"]`).waitForDisplayed({
      timeout: 15_000,
    });
    await waitForCounter("1 / 2");

    // 通过下一条切换到 Q2：Q2 立即展开，计数更新为 2 / 2。
    await $(`[data-testid="${TID_V4_INTERACTION_QUEUE_NEXT}"]`).click();
    await waitForCounter("2 / 2");
    await browser.waitUntil(
      async () =>
        (await card().isDisplayed()) &&
        (await card().getText()).includes("E2E_INTERACTION_QUEUE_Q2"),
      { timeout: 15_000, timeoutMsg: "切换到 Q2 后没有展开 Q2 卡片" },
    );

    // 下拉直选应列出两条交互（含来源与摘要）。
    await $(`[data-testid="${TID_V4_INTERACTION_QUEUE_MENU_TRIGGER}"]`).click();
    await browser.waitUntil(
      async () =>
        browser.execute(
          () =>
            document.querySelectorAll('[data-testid^="v4-interaction-queue-item-"]').length >= 2,
        ),
      { timeout: 15_000, timeoutMsg: "排队下拉没有列出两条挂起交互" },
    );
    await browser.keys("Escape");

    // 先批准 Q2；Q2 收口后自动回显仍处于收起态的 Q1（仅剩 1 条时按规格收敛隐藏排队控件）。
    const defaultOption = await card().$("button*=Use default");
    await defaultOption.click();
    await browser.waitUntil(
      async () => !(await $(`[data-testid="${TID_V4_INTERACTION_QUEUE_COUNTER}"]`).isExisting()),
      { timeout: 15_000, timeoutMsg: "Q2 收口后单条交互仍显示排队计数" },
    );
    await $(`[data-testid="${TID_V4_COLLAPSED_INTERACTION_QUEUE}"]`).waitForExist({
      reverse: true,
      timeout: 15_000,
      timeoutMsg: "Q2 收口后单条交互仍显示收起态排队控件",
    });
    await $('[data-testid="v4-collapsed-interaction-capsule"]').waitForDisplayed({
      timeout: 15_000,
      timeoutMsg: "Q2 收口后没有自动回显收起的 Q1",
    });

    // 展开 Q1 并批准，两条交互全部收口后排队条与胶囊消失。
    await $('[data-testid="v4-collapsed-interaction-expand"]').click();
    await browser.waitUntil(
      async () =>
        (await card().isDisplayed()) &&
        (await card().getText()).includes("E2E_INTERACTION_QUEUE_Q1"),
      { timeout: 15_000, timeoutMsg: "展开 Q1 后卡片内容不正确" },
    );
    const firstDefaultOption = await card().$("button*=Use default");
    await firstDefaultOption.click();
    await $(`[data-testid="${TID_V4_INTERACTION_QUEUE_BAR}"]`).waitForExist({
      reverse: true,
      timeout: 15_000,
    });
    await waitForV4AssistantMessageContaining("E2E_INTERACTION_QUEUE_DONE", 60_000);
    await waitForV4ConversationState(
      (state) => state.state === "idle" && state.queueCount === 0,
      "并发交互处理后会话没有回到 idle",
    );
  });
});
