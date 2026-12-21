import { clearAppData } from "#e2e/helpers/desktop-app";
import {
  countUpstreamRequests,
  getLatestUpstreamToolResultByToolCallId,
  waitForUpstreamRequest,
} from "#e2e/helpers/conversation-session-network";
import {
  getV4ConfigProjection,
  prepareV4ConversationE2E,
  sendV4Prompt,
  waitForV4ComposerText,
  waitForV4ConversationState,
  waitForV4UserMessageContaining,
} from "#e2e/helpers/v4-conversation";

describe("conversation session plan review gate save only", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("stage=plan 仅保存保持 Plan 并直接收口本轮", async function () {
    this.timeout(150_000);
    await prepareV4ConversationE2E();

    const prompt = [
      "E2E_PLAN_REVIEW_GATE_SAVE_ONLY: enter plan mode and request a single-stage plan review.",
      "E2E_PLAN_REVIEW_GATE_SAVE_ONLY_ENTER: call EnterPlanMode before drafting.",
      'E2E_PLAN_REVIEW_GATE_SAVE_ONLY_PLAN: call ExitPlanMode with stage="plan".',
    ].join(" ");

    await sendV4Prompt(prompt);
    await waitForV4ComposerText("", "save-only prompt 发送后输入框没有清空");
    await waitForV4UserMessageContaining("E2E_PLAN_REVIEW_GATE_SAVE_ONLY");
    await waitForUpstreamRequest(
      {
        includes: [
          "E2E_PLAN_REVIEW_GATE_SAVE_ONLY",
          "E2E_PLAN_REVIEW_GATE_SAVE_ONLY_ENTER",
          "E2E_PLAN_REVIEW_GATE_SAVE_ONLY_PLAN",
        ],
        excludes: ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
      },
      "plan review gate save-only initial request",
      60_000,
    );
    await browser.waitUntil(
      async () =>
        (
          await getLatestUpstreamToolResultByToolCallId(
            "toolu_e2e_plan_review_gate_save_only_enter",
          )
        )?.isError === false,
      { timeout: 60_000, timeoutMsg: "save-only EnterPlanMode 没有成功执行" },
    );
    await waitForSaveOnlyPlanReview("E2E_PLAN_REVIEW_GATE_SAVE_ONLY_BODY");
    expect((await getV4ConfigProjection()).planEnabled).toBe(true);

    const requestsBeforeSave = await countUpstreamRequests({
      includes: ["E2E_PLAN_REVIEW_GATE_SAVE_ONLY"],
    });
    await clickSaveOnlyReviewAction();
    await waitForSaveOnlyReviewActionGone();
    await waitForV4ConversationState(
      (snapshot) => snapshot.state === "idle",
      "仅保存后本轮没有收口为空闲",
      30_000,
    );
    expect((await getV4ConfigProjection()).planEnabled).toBe(true);
    expect(await countUpstreamRequests({ includes: ["E2E_PLAN_REVIEW_GATE_SAVE_ONLY"] })).toBe(
      requestsBeforeSave,
    );
  });
});

async function waitForSaveOnlyPlanReview(planMarker: string) {
  let latest = { stage: "", plan: "" };
  await browser.waitUntil(
    async () => {
      latest = await browser.execute(() => {
        const stageElement = document.querySelector<HTMLElement>(
          '[data-testid="plan-review-stage"]',
        );
        const planBody = document.querySelector<HTMLElement>(
          '[data-testid="plan-review-plan-body"]',
        );
        return {
          stage: (stageElement?.innerText ?? "").trim().toLowerCase(),
          plan: planBody?.innerText ?? "",
        };
      });
      return latest.stage.includes("plan") && latest.plan.includes(planMarker);
    },
    {
      timeout: 60_000,
      timeoutMsg: `Plan review plan 卡片未显示预期正文; latest=${JSON.stringify(latest)}`,
    },
  );
}

async function clickSaveOnlyReviewAction() {
  const button = await $('[data-testid="plan-review-action-saveOnly"]');
  await button.waitForClickable({
    timeout: 10_000,
    timeoutMsg: "Plan review 仅保存按钮不可点击",
  });
  await button.click();
}

async function waitForSaveOnlyReviewActionGone() {
  await browser.waitUntil(
    async () =>
      !(await browser.execute(() =>
        Boolean(document.querySelector('[data-testid="plan-review-action-saveOnly"]')),
      )),
    {
      timeout: 30_000,
      timeoutMsg: "Plan review 仅保存按钮未消失",
    },
  );
}
