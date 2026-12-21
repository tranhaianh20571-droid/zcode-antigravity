import { clearAppData } from "#e2e/helpers/desktop-app";
import {
  getLatestUpstreamToolResultByToolCallId,
  waitForUpstreamRequest,
} from "#e2e/helpers/conversation-session-network";
import {
  E2E_REPLY_TOKEN,
  getV4ConfigProjection,
  prepareV4ConversationE2E,
  sendV4Prompt,
  waitForV4AssistantMessageContaining,
  waitForV4ComposerText,
  waitForV4ConversationState,
  waitForV4UserMessageContaining,
} from "#e2e/helpers/v4-conversation";

describe("conversation session plan review gate actions", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("stage=spec 经 Refine 退回修改保持 Plan，明确批准直接实施才退出 Plan", async function () {
    this.timeout(150_000);
    await prepareV4ConversationE2E();

    const feedback = `E2E_PLAN_REVIEW_GATE_ACTIONS_REFINE_FEEDBACK_${Date.now()}`;
    const prompt = [
      "E2E_PLAN_REVIEW_GATE_ACTIONS: enter plan mode and request a spec review.",
      "E2E_PLAN_REVIEW_GATE_ACTIONS_ENTER: call EnterPlanMode before drafting.",
      'E2E_PLAN_REVIEW_GATE_ACTIONS_SPEC: call ExitPlanMode with stage="spec".',
    ].join(" ");

    await sendV4Prompt(prompt);
    await waitForV4ComposerText("", "actions prompt 发送后输入框没有清空");
    await waitForV4UserMessageContaining("E2E_PLAN_REVIEW_GATE_ACTIONS");
    await waitForUpstreamRequest(
      {
        includes: [
          "E2E_PLAN_REVIEW_GATE_ACTIONS",
          "E2E_PLAN_REVIEW_GATE_ACTIONS_ENTER",
          "E2E_PLAN_REVIEW_GATE_ACTIONS_SPEC",
        ],
        excludes: ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
      },
      "plan review gate actions initial request",
      60_000,
    );
    await browser.waitUntil(
      async () =>
        (await getLatestUpstreamToolResultByToolCallId("toolu_e2e_plan_review_gate_actions_enter"))
          ?.isError === false,
      { timeout: 60_000, timeoutMsg: "actions EnterPlanMode 没有成功执行" },
    );
    await waitForActionsReviewStage("spec", "E2E_PLAN_REVIEW_GATE_ACTIONS_SPEC_BODY_V1", [
      "approveContinue",
      "approveImplement",
      "saveOnly",
      "refine",
    ]);
    expect((await getV4ConfigProjection()).planEnabled).toBe(true);

    const feedbackInput = await $('[data-testid="plan-review-feedback"]');
    await feedbackInput.waitForDisplayed({
      timeout: 10_000,
      timeoutMsg: "Spec 审阅卡片没有反馈输入框",
    });
    await feedbackInput.click();
    await feedbackInput.setValue(feedback);
    await browser.waitUntil(async () => (await feedbackInput.getValue()) === feedback, {
      timeout: 10_000,
      timeoutMsg: "Spec 审阅反馈草稿没有写入输入框",
    });
    await clickActionsReviewAction("refine");
    await waitForActionsReviewStage("spec", "E2E_PLAN_REVIEW_GATE_ACTIONS_SPEC_BODY_V2", [
      "approveContinue",
      "approveImplement",
      "saveOnly",
      "refine",
    ]);
    await waitForUpstreamRequest(
      {
        includes: [
          "toolu_e2e_plan_review_gate_actions_spec_v1",
          "The plan was not approved by the user.",
          feedback,
        ],
        excludes: ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
      },
      "plan review gate refine feedback request",
      60_000,
    );
    expect((await getV4ConfigProjection()).planEnabled).toBe(true);

    await clickActionsReviewAction("approveImplement");
    await waitForActionsReviewActionGone("approveImplement");
    await browser.waitUntil(async () => (await getV4ConfigProjection()).planEnabled === false, {
      timeout: 10_000,
      timeoutMsg: "Spec 直接实施批准后没有退出 Plan 模式",
    });
    await waitForUpstreamRequest(
      {
        includes: [
          "toolu_e2e_plan_review_gate_actions_spec_v2",
          "E2E_PLAN_REVIEW_GATE_ACTIONS_SPEC_BODY_V2",
          "User has approved your plan",
        ],
        excludes: ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
      },
      "plan review gate spec direct implementation request",
      60_000,
    );
    await waitForV4AssistantMessageContaining(E2E_REPLY_TOKEN);
    await waitForV4ConversationState(
      (snapshot) => snapshot.state === "idle",
      "Spec 直接实施最终回复后当前轮没有收口",
      30_000,
    );
  });
});

async function waitForActionsReviewStage(
  stage: string,
  planMarker: string,
  actions: readonly string[],
) {
  let latest = { stage: "", plan: "", actions: [] as string[] };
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
          actions: Array.from(
            document.querySelectorAll<HTMLElement>('[data-testid^="plan-review-action-"]'),
          ).map((element) => element.getAttribute("data-testid") ?? ""),
        };
      });
      return (
        latest.stage.includes(stage) &&
        latest.plan.includes(planMarker) &&
        actions.every((action) => latest.actions.includes(`plan-review-action-${action}`))
      );
    },
    {
      timeout: 60_000,
      timeoutMsg: `Plan review ${stage} 卡片未显示预期阶段/正文/动作; latest=${JSON.stringify(latest)}`,
    },
  );
}

async function clickActionsReviewAction(action: string) {
  const button = await $(`[data-testid="plan-review-action-${action}"]`);
  await button.waitForClickable({
    timeout: 10_000,
    timeoutMsg: `Plan review 动作按钮不可点击: ${action}`,
  });
  await button.click();
}

async function waitForActionsReviewActionGone(action: string) {
  await browser.waitUntil(
    async () =>
      !(await browser.execute(
        (testId) => Boolean(document.querySelector(`[data-testid="${testId}"]`)),
        `plan-review-action-${action}`,
      )),
    {
      timeout: 30_000,
      timeoutMsg: `Plan review 动作按钮未消失: ${action}`,
    },
  );
}
