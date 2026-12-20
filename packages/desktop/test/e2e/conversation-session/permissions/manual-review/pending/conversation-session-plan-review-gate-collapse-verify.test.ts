import {
  readAgentSessionEventCounts,
  waitForAgentSessionEventCounts,
} from "#e2e/helpers/agent-session-events";
import {
  countUpstreamRequests,
  getLatestUpstreamToolResultByToolCallId,
  getUpstreamRequestEvidence,
  getUpstreamRequestToolNames,
  waitForCompletedUpstreamFixtureEvidence,
} from "#e2e/helpers/conversation-session-network";
import { clearAppData } from "#e2e/helpers/desktop-app";
import {
  E2E_REPLY_TOKEN,
  clickV4Send,
  getV4ConfigProjection,
  getV4ConversationState,
  getV4Messages,
  prepareV4ConversationE2E,
  sendV4Prompt,
  setV4ComposerText,
  waitForV4AssistantMessageContaining,
  waitForV4ComposerText,
} from "#e2e/helpers/v4-conversation";

const PROMPT = "E2E_PLAN_REVIEW_COLLAPSE_STAGES";
const SPEC_BODY = "E2E_PLAN_REVIEW_COLLAPSE_SPEC_BODY";
const SPEC_TOOL = "toolu_e2e_plan_review_collapse_spec_exit";
const TICKETS_TOOL = "toolu_e2e_plan_review_collapse_tickets_exit";
const VERIFY_QUESTION = "E2E_PLAN_REVIEW_COLLAPSE_VERIFY_QUESTION";
const CONCLUSION = "E2E_PLAN_REVIEW_COLLAPSE_CONCLUSION";
const VERIFY_PREFIX =
  "You are answering a quick read-only verification side question about the current conversation.";

function byTestId(id: string) {
  return `[data-testid="${id}"]`;
}

describe("ExitPlanMode 收起和只读核对", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("保留 Spec 反馈草稿，显式带入核对结论，只有明确批准才推进审阅", async function () {
    this.timeout(180_000);
    await prepareV4ConversationE2E();

    const runId = Date.now();
    const promptMarker = `${PROMPT}_${runId}`;
    const draft = `E2E_PLAN_REVIEW_COLLAPSE_DRAFT_${runId}`;
    const question = `${VERIFY_QUESTION}_${runId} 这份计划需要核对什么？`;
    const mainQuery = {
      includes: [promptMarker],
      excludes: [VERIFY_PREFIX, "Generate a concise title"],
    };
    const verifyQuery = { includes: [question, VERIFY_PREFIX] };

    await sendV4Prompt(
      [
        `${promptMarker}: review a plan in two stages.`,
        "E2E_PLAN_REVIEW_COLLAPSE_ENTER_PLAN: call EnterPlanMode.",
        'E2E_PLAN_REVIEW_COLLAPSE_SPEC: submit ExitPlanMode with stage="spec".',
        'E2E_PLAN_REVIEW_COLLAPSE_TICKETS: after approval submit stage="tickets".',
      ].join(" "),
    );
    const specStage = await $('[data-plan-review-stage="spec"]');
    await specStage.waitForDisplayed({ timeout: 60_000 });
    expect(await $(byTestId("plan-review-plan-body")).getText()).toContain(SPEC_BODY);
    const { sessionId } = await getV4ConversationState();
    if (!sessionId) throw new Error("Spec 审阅未绑定会话");
    const initial = await waitForAgentSessionEventCounts(
      sessionId,
      (counts) => (counts.permission_requested ?? 0) >= 1,
      "Spec 审阅未进入 CLI 等待态",
    );
    expect(initial.permission_requested).toBe(1);
    expect(initial.permission_resolved ?? 0).toBe(0);
    expect(initial.turn_complete ?? 0).toBe(0);
    const mainRequests = await countUpstreamRequests(mainQuery);
    expect(mainRequests).toBe(2);

    const assertStillPending = async () => {
      const events = await readAgentSessionEventCounts(sessionId);
      expect(events.permission_requested).toBe(1);
      expect(events.permission_resolved ?? 0).toBe(0);
      expect(events.turn_complete ?? 0).toBe(0);
      expect(await getLatestUpstreamToolResultByToolCallId(SPEC_TOOL)).toBeNull();
      expect(await countUpstreamRequests(mainQuery)).toBe(mainRequests);
      expect((await getV4ConfigProjection()).planEnabled).toBe(true);
    };

    const feedback = await $(byTestId("plan-review-feedback"));
    await feedback.setValue(draft);
    expect(await feedback.getValue()).toBe(draft);
    await $(byTestId("elicitation-collapse-button")).click();
    const capsule = await $(byTestId("v4-collapsed-interaction-capsule"));
    await capsule.waitForDisplayed({ timeout: 10_000 });
    expect(await capsule.getAttribute("data-interaction-kind")).toBe("userInput");
    expect(["草稿已保留", "Draft saved"]).toContain(
      (await $(byTestId("v4-collapsed-interaction-draft-state")).getText()).trim(),
    );
    expect(await specStage.isDisplayed()).toBe(false);
    await $(byTestId("v4-verify-mode-banner")).waitForDisplayed({ timeout: 10_000 });
    await assertStillPending();

    await setV4ComposerText(question);
    await waitForV4ComposerText(question, "核对问题没有进入 Composer");
    await clickV4Send();
    const evidence = await waitForCompletedUpstreamFixtureEvidence(verifyQuery, {
      fixtureId: "upstream-plan-review-collapse-side-question",
      timeoutMsg: "收起态无工具核对快问未完成",
    });
    expect(evidence.statusCode).toBe(200);
    expect(evidence.responseTextPreview).toContain(CONCLUSION);
    expect(await getUpstreamRequestToolNames(verifyQuery)).toEqual([]);
    const answer = await $(byTestId("v4-verify-mode-answer"));
    await answer.waitForDisplayed({ timeout: 15_000 });
    expect(await answer.getText()).toContain(CONCLUSION);
    expect(await capsule.isDisplayed()).toBe(true);
    await assertStillPending();

    await $(byTestId("v4-collapsed-interaction-expand")).click();
    await capsule.waitForDisplayed({ reverse: true, timeout: 10_000 });
    await specStage.waitForDisplayed({ timeout: 10_000 });
    await browser.waitUntil(async () => (await feedback.getValue()) === draft, {
      timeout: 10_000,
      timeoutMsg: "展开 Spec 审阅后未保留原草稿",
    });
    await $(byTestId("elicitation-import-verify-conclusion")).click();
    await browser.waitUntil(async () => (await feedback.getValue()) === CONCLUSION, {
      timeout: 10_000,
      timeoutMsg: "显式带入未把核对结论写入反馈框",
    });
    await assertStillPending();

    await $(byTestId("plan-review-action-approveContinue")).click();
    await $('[data-plan-review-stage="tickets"]').waitForDisplayed({ timeout: 60_000 });
    expect((await getV4ConfigProjection()).planEnabled).toBe(true);
    expect(await getLatestUpstreamToolResultByToolCallId(SPEC_TOOL)).toMatchObject({
      isError: false,
    });
    const ticketsWaiting = await waitForAgentSessionEventCounts(
      sessionId,
      (counts) => (counts.permission_requested ?? 0) >= 2,
      "批准继续后 CLI 未提交 Tickets 审阅",
    );
    expect(ticketsWaiting.permission_resolved).toBe(1);
    expect(ticketsWaiting.turn_complete ?? 0).toBe(0);
    expect(await getLatestUpstreamToolResultByToolCallId(TICKETS_TOOL)).toBeNull();

    await $(byTestId("plan-review-action-approveImplement")).click();
    await browser.waitUntil(async () => (await getV4ConfigProjection()).planEnabled === false, {
      timeout: 10_000,
      timeoutMsg: "批准 Tickets 后没有退出 Plan 模式",
    });
    await waitForV4AssistantMessageContaining(E2E_REPLY_TOKEN);
    expect(await getLatestUpstreamToolResultByToolCallId(TICKETS_TOOL)).toMatchObject({
      isError: false,
    });
    const complete = await waitForAgentSessionEventCounts(
      sessionId,
      (counts) => (counts.turn_complete ?? 0) >= 1,
      "审批后主轮次未完成",
    );
    expect(complete.permission_requested).toBe(2);
    expect(complete.permission_resolved).toBe(2);
    expect(complete.turn_complete).toBe(1);

    // 阶段批准只提交决议；核对结论即使带入反馈框也不会自动发到主轮次。
    const mainRequestsAfterApprove = await getUpstreamRequestEvidence(mainQuery);
    expect(mainRequestsAfterApprove.length).toBeGreaterThan(mainRequests);
    const mainHistory = JSON.stringify([
      ...mainRequestsAfterApprove.map((record) => record.requestJson),
      ...(await getV4Messages()).map((message) => message.text),
    ]);
    for (const marker of [VERIFY_QUESTION, CONCLUSION, draft]) {
      expect(mainHistory).not.toContain(marker);
    }
  });
});
