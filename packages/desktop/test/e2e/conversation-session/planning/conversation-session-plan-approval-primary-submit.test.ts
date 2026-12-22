import { readAgentSessionEventCounts } from "#e2e/helpers/agent-session-events";
import { clearAppData } from "#e2e/helpers/desktop-app";
import { waitForUpstreamRequest } from "#e2e/helpers/conversation-session-network";
import { assertNonBlockingPlanCard, waitForPlanCard } from "#e2e/helpers/plan-presentation";
import {
  E2E_REPLY_TOKEN,
  prepareV4ConversationE2E,
  sendV4Prompt,
  waitForV4AssistantMessageContaining,
  waitForV4ConversationState,
  waitForV4UserMessageContaining,
} from "#e2e/helpers/v4-conversation";

const PROMPT_MARKER = "E2E_PLAN_APPROVAL_PRIMARY_SUBMIT";
const ENTER_MARKER = "E2E_PLAN_APPROVAL_PRIMARY_SUBMIT_ENTER_PLAN";
const EXIT_MARKER = "E2E_PLAN_APPROVAL_PRIMARY_SUBMIT_EXIT_PLAN";
const PLAN_MARKER = "E2E_PLAN_APPROVAL_PRIMARY_SUBMIT_PLAN_BODY";
const EXIT_TOOL_CALL_ID = "toolu_e2e_plan_approval_primary_submit_exit";

describe("conversation session plan presentation primary flow", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("ExitPlanMode 非阻塞展示完整方案并结束本轮，没有审批弹窗/按钮，自然回复续轮", async function () {
    this.timeout(120_000);
    await prepareV4ConversationE2E();

    const prompt = [
      `${PROMPT_MARKER}: present the proposed plan.`,
      `${ENTER_MARKER}: retired mode entry probe.`,
      `${EXIT_MARKER}: call ExitPlanMode with the proposed plan.`,
    ].join(" ");
    await sendV4Prompt(prompt);
    await waitForV4UserMessageContaining(PROMPT_MARKER);
    const state = await waitForV4ConversationState(
      (snapshot) => Boolean(snapshot.sessionId),
      "primary flow 用例没有创建会话",
    );
    const sessionId = state.sessionId!;
    await waitForUpstreamRequest(
      {
        includes: [PROMPT_MARKER, ENTER_MARKER, EXIT_MARKER],
        excludes: ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
      },
      "primary flow initial request",
      60_000,
    );

    const card = await waitForPlanCard({ label: "Plan", bodyIncludes: PLAN_MARKER });
    assertNonBlockingPlanCard(card);
    expect(card.collapsed).toBe(false);
    await waitForV4ConversationState(
      (snapshot) =>
        snapshot.sessionId === sessionId && snapshot.state === "idle" && snapshot.queueCount === 0,
      "方案展示后本轮没有结束为空闲",
      30_000,
    );
    const events = await readAgentSessionEventCounts(sessionId);
    expect(events.permission_requested ?? 0).toBe(0);
    expect(events.permission_resolved ?? 0).toBe(0);

    await sendV4Prompt(`primary-followup-${Date.now()}: looks good, proceed.`);
    await waitForUpstreamRequest(
      {
        includes: [EXIT_TOOL_CALL_ID, PLAN_MARKER],
        excludes: ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
      },
      "primary flow follow-up request",
      60_000,
    );
    await waitForV4AssistantMessageContaining(E2E_REPLY_TOKEN, 60_000);
    await waitForV4ConversationState(
      (snapshot) =>
        snapshot.sessionId === sessionId && snapshot.state === "idle" && snapshot.queueCount === 0,
      "自然回复后没有收口",
      30_000,
    );
  });
});
