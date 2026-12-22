import { clearAppData } from "#e2e/helpers/desktop-app";
import {
  getV4ConfigProjection,
  prepareV4ConversationE2E,
  sendV4Prompt,
  switchV4Mode,
  waitForV4AssistantMessageContaining,
  waitForV4ConversationState,
} from "#e2e/helpers/v4-conversation";

const NATIVE_PROMPT_MARKER = "E2E_GENERIC_REVIEW_NATIVE";
const INTENT_PROMPT_MARKER = "E2E_GENERIC_REVIEW_INTENT";

async function waitForReviewCard(input: {
  label: string;
  expectedActions: readonly string[];
  expectTickets: boolean;
}) {
  await browser.waitUntil(
    async () => {
      const state = await browser.execute(() => {
        const badge = document.querySelector<HTMLElement>('[data-testid="plan-review-stage"]');
        const tickets = document.querySelectorAll<HTMLElement>('[data-testid="plan-review-ticket"]');
        const actions = Array.from(
          document.querySelectorAll<HTMLElement>('[data-testid^="plan-review-action-"]'),
        ).map((element) => element.getAttribute("data-testid") ?? "");
        return {
          label: (badge?.innerText ?? "").trim(),
          ticketCount: tickets.length,
          actions,
        };
      });
      return (
        state.label === input.label &&
        state.actions.includes("plan-review-action-approveImplement") &&
        (!input.expectTickets || state.ticketCount >= 2) &&
        input.expectedActions.every((action) => state.actions.includes(`plan-review-action-${action}`))
      );
    },
    {
      timeout: 60_000,
      timeoutMsg: `通用审阅卡片没有展示预期 label/任务视图/动作: ${JSON.stringify(input)}`,
    },
  );
}

// 05b T5 / 16-plan-mode：ExitPlanMode 作为方法论中立的通用审阅与确认卡片，
// Native 与 Intent 双模式均可直接调用；自由 label、hasNextStage、intentGrant 与内容自适应任务视图。
describe("通用审阅确认卡片 E2E（Native / Intent 双模式）", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("Native 与 Intent 均可直接调用；自由标签与任务视图自适应；Intent 批准后仍保持 Intent", async function () {
    this.timeout(180_000);
    await prepareV4ConversationE2E();

    // 1) Native 模式：不需要先进入 Plan 模式，直接呈现 PRD 标签 + 内容自适应任务视图；approveContinue 中性动作。
    await sendV4Prompt(`${NATIVE_PROMPT_MARKER} ${Date.now()}: present the PRD review card.`);
    await waitForReviewCard({
      label: "PRD",
      expectedActions: ["approveContinue", "approveImplement", "saveOnly", "refine"],
      expectTickets: true,
    });
    await $('[data-testid="plan-review-action-approveContinue"]').click();
    await waitForV4AssistantMessageContaining("E2E_GENERIC_REVIEW_NATIVE_CONTINUE_OK", 60_000);
    await waitForV4ConversationState(
      (state) => state.state === "idle" && state.queueCount === 0,
      "Native 审阅卡片 approveContinue 后没有回到 idle",
    );

    // 2) Intent 模式：卡片可申请本 turn 有界意图租约（intentGrant）；approveImplement 不切离 Intent。
    await switchV4Mode("intent");
    await browser.waitUntil(async () => (await getV4ConfigProjection()).planEnabled === true, {
      timeout: 15_000,
      timeoutMsg: "切换 Intent 入口模式失败",
    });
    await sendV4Prompt(`${INTENT_PROMPT_MARKER} ${Date.now()}: request the intent grant.`);
    await waitForReviewCard({
      label: "Intent",
      expectedActions: ["approveImplement", "saveOnly", "refine"],
      expectTickets: false,
    });
    const approveImplement = await $('[data-testid="plan-review-action-approveImplement"]');
    expect(await approveImplement.getText()).toMatch(/intent|意图/i);
    expect(await $('[data-testid="plan-review-action-approveContinue"]').isExisting()).toBe(false);
    await approveImplement.click();
    await waitForV4AssistantMessageContaining("E2E_GENERIC_REVIEW_INTENT_DONE", 60_000);
    await waitForV4ConversationState(
      (state) => state.state === "idle" && state.queueCount === 0,
      "Intent 审阅卡片 approveImplement 后没有回到 idle",
    );
    // Intent 模式下批准通用审阅卡片不强迫切离 Intent。
    expect((await getV4ConfigProjection()).planEnabled).toBe(true);
  });
});
