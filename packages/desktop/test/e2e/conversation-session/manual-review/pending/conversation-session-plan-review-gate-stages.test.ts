import { readAgentSessionEventCounts } from "#e2e/helpers/agent-session-events";
import { clearAppData } from "#e2e/helpers/desktop-app";
import {
  waitForUpstreamRequest,
} from "#e2e/helpers/conversation-session-network";
import {
  assertNonBlockingPlanCard,
  getPlanCards,
  waitForPlanCard,
  waitForPlanCardCount,
} from "#e2e/helpers/plan-presentation";
import {
  E2E_REPLY_TOKEN,
  prepareV4ConversationE2E,
  sendV4Prompt,
  waitForV4AssistantMessageContaining,
  waitForV4ComposerText,
  waitForV4ConversationState,
  waitForV4UserMessageContaining,
} from "#e2e/helpers/v4-conversation";

const PROMPT_MARKER = "E2E_PLAN_REVIEW_GATE_STAGES";
const ENTER_MARKER = "E2E_PLAN_REVIEW_GATE_ENTER_PLAN";
const SPEC_MARKER = "E2E_PLAN_REVIEW_GATE_SPEC";
const TICKETS_MARKER = "E2E_PLAN_REVIEW_GATE_TICKETS";
const SPEC_PLAN_MARKER = "E2E_PLAN_REVIEW_GATE_SPEC_BODY";
const TICKETS_PLAN_MARKER = "E2E_PLAN_REVIEW_GATE_TICKETS_BODY";
const SPEC_TOOL_CALL_ID = "toolu_e2e_plan_review_gate_spec_exit";
const TICKETS_TOOL_CALL_ID = "toolu_e2e_plan_review_gate_tickets_exit";

describe("conversation session plan presentation stages", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("Spec 与 Tickets 均以非阻塞卡片忠实呈现 Markdown，不按正则拆票，自然回复推进", async function () {
    this.timeout(150_000);
    await prepareV4ConversationE2E();

    const runId = Date.now();
    const prompt = [
      `${PROMPT_MARKER}_${runId}: present a staged deliverable.`,
      `${ENTER_MARKER}: retired mode entry probe.`,
      `${SPEC_MARKER}: call ExitPlanMode with stage="spec" and the spec plan.`,
      `${TICKETS_MARKER}: on the next user reply submit stage="tickets".`,
    ].join(" ");

    await sendV4Prompt(prompt);
    await waitForV4ComposerText("", "plan presentation prompt 发送后输入框没有清空");
    await waitForV4UserMessageContaining(PROMPT_MARKER);
    const state = await waitForV4ConversationState(
      (snapshot) => Boolean(snapshot.sessionId),
      "stages 用例没有创建会话",
    );
    const sessionId = state.sessionId;
    await waitForUpstreamRequest(
      {
        includes: [PROMPT_MARKER, ENTER_MARKER, SPEC_MARKER, TICKETS_MARKER],
        excludes: ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
      },
      "plan presentation stages initial request",
      60_000,
    );

    const specCard = await waitForPlanCard({
      label: "Spec",
      bodyIncludes: SPEC_PLAN_MARKER,
    });
    assertNonBlockingPlanCard(specCard);
    expect(specCard.collapsed).toBe(false);
    await waitForV4ConversationState(
      (snapshot) =>
        snapshot.sessionId === sessionId && snapshot.state === "idle" && snapshot.queueCount === 0,
      "Spec 方案展示后本轮没有收口",
      30_000,
    );

    // 自然回复推进到下一阶段：模型重提 Tickets 方案，仍以非阻塞卡片展示。
    await sendV4Prompt("proceed-to-tickets-step");
    await waitForUpstreamRequest(
      {
        includes: [SPEC_TOOL_CALL_ID, "proceed-to-tickets-step"],
        excludes: ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
      },
      "plan presentation stages tickets request",
      60_000,
    );
    const ticketsCard = await waitForPlanCard({
      label: "Tickets",
      bodyIncludes: TICKETS_PLAN_MARKER,
    });
    assertNonBlockingPlanCard(ticketsCard);
    expect(ticketsCard.collapsed).toBe(false);
    expect(ticketsCard.ticketCount).toBe(0);
    expect(ticketsCard.bodyText).toContain("T1: Add data layer");
    expect(ticketsCard.bodyText).toContain("T2: Wire UI");
    expect(ticketsCard.bodyText).toContain("Blocked by: T1");
    await waitForPlanCardCount(2);
    await waitForV4ConversationState(
      (snapshot) =>
        snapshot.sessionId === sessionId && snapshot.state === "idle" && snapshot.queueCount === 0,
      "Tickets 方案展示后本轮没有收口",
      30_000,
    );

    await sendV4Prompt("start-implementation-after-tickets");
    await waitForUpstreamRequest(
      {
        includes: [TICKETS_TOOL_CALL_ID, "start-implementation-after-tickets"],
        excludes: ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
      },
      "plan presentation stages final request",
      60_000,
    );
    await waitForV4AssistantMessageContaining(E2E_REPLY_TOKEN);
    await waitForV4ConversationState(
      (snapshot) =>
        snapshot.sessionId === sessionId && snapshot.state === "idle" && snapshot.queueCount === 0,
      "Tickets 自然回复后没有收口",
      30_000,
    );

    const cards = await getPlanCards();
    expect(cards).toHaveLength(2);
    for (const card of cards) assertNonBlockingPlanCard(card);
    const events = await readAgentSessionEventCounts(sessionId!);
    expect(events.permission_requested ?? 0).toBe(0);
    expect(events.permission_resolved ?? 0).toBe(0);
  });
});
