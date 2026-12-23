import { clearAppData } from "#e2e/helpers/desktop-app";
import { waitForUpstreamRequest } from "#e2e/helpers/conversation-session-network";
import { assertNonBlockingPlanCard, waitForPlanCard } from "#e2e/helpers/plan-presentation";
import {
  E2E_REPLY_TOKEN,
  getV4Messages,
  prepareV4ConversationE2E,
  sendV4Prompt,
  waitForV4AssistantMessageContaining,
  waitForV4ComposerText,
  waitForV4ConversationState,
  waitForV4UserMessageContaining,
} from "#e2e/helpers/v4-conversation";

const PROMPT_MARKER = "E2E_PLAN_APPROVAL_FEEDBACK_USER_MESSAGE";
const ENTER_MARKER = "E2E_PLAN_APPROVAL_ENTER_PLAN";
const EXIT_MARKER = "E2E_PLAN_APPROVAL_EXIT_PLAN";
const FEEDBACK_MARKER = "E2E_PLAN_APPROVAL_FEEDBACK";
const PLAN_MARKER = "E2E_PLAN_APPROVAL_PLAN_BODY";
const EXIT_TOOL_CALL_ID = "toolu_e2e_plan_approval_exit_plan_mode";

describe("conversation session plan presentation natural feedback reply", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("自然回复以真实用户消息进入下一轮，历史方案卡片保持只读", async function () {
    this.timeout(120_000);
    await prepareV4ConversationE2E();

    const runId = Date.now();
    const prompt = [
      `${PROMPT_MARKER}_${runId}: present a plan.`,
      `${ENTER_MARKER}: retired mode entry probe.`,
      `${EXIT_MARKER}: call ExitPlanMode with the proposed plan.`,
    ].join(" ");
    const feedback = `${FEEDBACK_MARKER}_${runId}: add explicit test coverage before implementation.`;

    await sendV4Prompt(prompt);
    await waitForV4ComposerText("", "composer should clear after sending prompt");
    await waitForV4UserMessageContaining(PROMPT_MARKER);
    const state = await waitForV4ConversationState(
      (snapshot) => Boolean(snapshot.sessionId),
      "plan feedback 用例没有创建会话",
    );
    const sessionId = state.sessionId!;
    await waitForUpstreamRequest(
      {
        includes: [PROMPT_MARKER, ENTER_MARKER, EXIT_MARKER],
        excludes: ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
      },
      "initial plan presentation request",
      60_000,
    );

    const card = await waitForPlanCard({ label: "Plan", bodyIncludes: PLAN_MARKER });
    assertNonBlockingPlanCard(card);
    await waitForV4ConversationState(
      (snapshot) =>
        snapshot.sessionId === sessionId && snapshot.state === "idle" && snapshot.queueCount === 0,
      "方案展示后本轮没有结束为空闲",
      30_000,
    );

    await sendV4Prompt(feedback);
    await waitForUpstreamRequest(
      {
        includes: [feedback, EXIT_TOOL_CALL_ID, PLAN_MARKER, "Presented the Plan"],
        excludes: ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
      },
      "plan feedback continuation request",
      60_000,
    );
    await waitForV4UserMessageContaining(feedback);
    const userMessages = await getV4Messages("user");
    expect(userMessages.some((message) => message.text.includes(feedback))).toBe(true);
    expect(
      userMessages.find((message) => message.text.includes(feedback))?.text,
    ).not.toContain("The plan was not approved by the user.");

    await waitForV4AssistantMessageContaining(E2E_REPLY_TOKEN, 60_000);
    await waitForV4ConversationState(
      (snapshot) =>
        snapshot.sessionId === sessionId && snapshot.state === "idle" && snapshot.queueCount === 0,
      "反馈自然回复后没有收口",
      30_000,
    );
  });
});
