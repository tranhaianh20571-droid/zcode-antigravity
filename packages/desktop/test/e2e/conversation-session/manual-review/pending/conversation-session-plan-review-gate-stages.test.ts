import { clearAppData } from "#e2e/helpers/desktop-app";
import {
  getLatestUpstreamToolResultByToolCallId,
  waitForUpstreamRequest,
} from "#e2e/helpers/conversation-session-network";
import { waitForToolCallBlockByToolName } from "#e2e/helpers/conversation-session-tool";
import {
  E2E_REPLY_TOKEN,
  getV4ConfigProjection,
  prepareV4ConversationE2E,
  sendV4Prompt,
  waitForV4AssistantMessageContaining,
  waitForV4ComposerText,
  waitForV4UserMessageContaining,
} from "#e2e/helpers/v4-conversation";

const PROMPT_MARKER = "E2E_PLAN_REVIEW_GATE_STAGES";
const ENTER_MARKER = "E2E_PLAN_REVIEW_GATE_ENTER_PLAN";
const SPEC_MARKER = "E2E_PLAN_REVIEW_GATE_SPEC";
const TICKETS_MARKER = "E2E_PLAN_REVIEW_GATE_TICKETS";
const SPEC_PLAN_MARKER = "E2E_PLAN_REVIEW_GATE_SPEC_BODY";
const TICKETS_PLAN_MARKER = "E2E_PLAN_REVIEW_GATE_TICKETS_BODY";
const ENTER_TOOL_CALL_ID = "toolu_e2e_plan_review_gate_enter_plan";
const SPEC_TOOL_CALL_ID = "toolu_e2e_plan_review_gate_spec_exit";
const TICKETS_TOOL_CALL_ID = "toolu_e2e_plan_review_gate_tickets_exit";

describe("conversation session plan review gate stages", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("stage=spec 批准继续后保持 Plan，stage=tickets 按依赖开始实施后退出 Plan", async function () {
    this.timeout(150_000);
    await prepareV4ConversationE2E();

    const runId = Date.now();
    const prompt = [
      `${PROMPT_MARKER}_${runId}: enter plan mode and request a staged review.`,
      `${ENTER_MARKER}: call EnterPlanMode before drafting.`,
      `${SPEC_MARKER}: call ExitPlanMode with stage="spec" and the spec plan.`,
      `${TICKETS_MARKER}: after the spec is approved, submit Tickets with stage="tickets".`,
    ].join(" ");

    await sendV4Prompt(prompt);
    await waitForV4ComposerText("", "plan review gate prompt 发送后输入框没有清空");
    await waitForV4UserMessageContaining(PROMPT_MARKER);
    await waitForUpstreamRequest(
      {
        includes: [PROMPT_MARKER, ENTER_MARKER, SPEC_MARKER, TICKETS_MARKER],
        excludes: ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
      },
      "plan review gate initial request",
      60_000,
    );
    await browser.waitUntil(
      async () =>
        (await getLatestUpstreamToolResultByToolCallId(ENTER_TOOL_CALL_ID))?.isError === false,
      { timeout: 60_000, timeoutMsg: "EnterPlanMode 没有成功执行" },
    );
    await waitForUpstreamRequest(
      {
        includes: [SPEC_MARKER, ENTER_TOOL_CALL_ID],
        excludes: ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
      },
      "plan review gate spec request",
      60_000,
    );
    await waitForToolCallBlockByToolName("ExitPlanMode", 60_000);
    await waitForPlanReviewStage("spec", SPEC_PLAN_MARKER, [
      "approveContinue",
      "approveImplement",
      "saveOnly",
      "refine",
    ]);
    expect((await getV4ConfigProjection()).planEnabled).toBe(true);

    await clickPlanReviewAction("approveContinue");
    await waitForPlanReviewActionGone("approveContinue");
    await waitForUpstreamRequest(
      {
        includes: [SPEC_TOOL_CALL_ID, "User approved the spec review"],
        excludes: ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
      },
      "plan review gate spec continue request",
      60_000,
    );
    expect((await getV4ConfigProjection()).planEnabled).toBe(true);

    await waitForPlanReviewStage("tickets", TICKETS_PLAN_MARKER, [
      "approveImplement",
      "saveOnly",
      "refine",
    ]);
    const ticketsText = await browser.execute(
      () =>
        document.querySelector<HTMLElement>('[data-testid="plan-review-tickets"]')?.innerText ?? "",
    );
    expect(ticketsText).toContain("T1");
    expect(ticketsText).toContain("T2");
    expect(ticketsText).toMatch(/Blocked by:\s*T1|依赖[:：]\s*T1/);
    expect((await getV4ConfigProjection()).planEnabled).toBe(true);

    await clickPlanReviewAction("approveImplement");
    await waitForPlanReviewActionGone("approveImplement");
    await browser.waitUntil(async () => (await getV4ConfigProjection()).planEnabled === false, {
      timeout: 10_000,
      timeoutMsg: "批准 Tickets 后没有退出 Plan 模式",
    });
    await waitForUpstreamRequest(
      {
        includes: [TICKETS_TOOL_CALL_ID, TICKETS_PLAN_MARKER, "User has approved your plan"],
        excludes: [
          "The plan was not approved by the user.",
          "Generate a concise title",
          "CRITICAL: Respond with TEXT ONLY",
        ],
      },
      "plan review gate tickets implementation request",
      60_000,
    );
    await waitForV4AssistantMessageContaining(E2E_REPLY_TOKEN);
  });
});

async function waitForPlanReviewStage(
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

async function clickPlanReviewAction(action: string) {
  const button = await $(`[data-testid="plan-review-action-${action}"]`);
  await button.waitForClickable({
    timeout: 10_000,
    timeoutMsg: `Plan review 动作按钮不可点击: ${action}`,
  });
  await button.click();
}

async function waitForPlanReviewActionGone(action: string) {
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
