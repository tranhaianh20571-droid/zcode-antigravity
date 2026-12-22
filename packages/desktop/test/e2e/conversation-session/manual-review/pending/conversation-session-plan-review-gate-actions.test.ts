import { clearAppData } from "#e2e/helpers/desktop-app";
import { waitForUpstreamRequest } from "#e2e/helpers/conversation-session-network";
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

describe("conversation session plan presentation non-blocking refine flow", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("默认展开展示方案；自然回复反馈后模型可重新呈现修订版；全程无审批按钮与弹窗", async function () {
    this.timeout(150_000);
    await prepareV4ConversationE2E();
    const runId = Date.now();
    const feedback = `E2E_PLAN_REVIEW_GATE_ACTIONS_REFINE_FEEDBACK_${runId}: add rollout steps.`;
    const prompt = [
      "E2E_PLAN_REVIEW_GATE_ACTIONS: present a spec deliverable.",
      "E2E_PLAN_REVIEW_GATE_ACTIONS_ENTER: retired mode entry probe.",
      'E2E_PLAN_REVIEW_GATE_ACTIONS_SPEC: call ExitPlanMode with stage="spec".',
    ].join(" ");

    await sendV4Prompt(prompt);
    await waitForV4ComposerText("", "actions prompt 发送后输入框没有清空");
    await waitForV4UserMessageContaining("E2E_PLAN_REVIEW_GATE_ACTIONS");
    const state = await waitForV4ConversationState(
      (snapshot) => Boolean(snapshot.sessionId),
      "actions 用例没有创建会话",
    );
    const sessionId = state.sessionId;
    await waitForUpstreamRequest(
      {
        includes: [
          "E2E_PLAN_REVIEW_GATE_ACTIONS",
          "E2E_PLAN_REVIEW_GATE_ACTIONS_ENTER",
          "E2E_PLAN_REVIEW_GATE_ACTIONS_SPEC",
        ],
        excludes: ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
      },
      "plan presentation actions initial request",
      60_000,
    );
    const firstCard = await waitForPlanCard({
      label: "Spec",
      bodyIncludes: "E2E_PLAN_REVIEW_GATE_ACTIONS_SPEC_BODY_V1",
    });
    assertNonBlockingPlanCard(firstCard);
    expect(firstCard.collapsed).toBe(false);
    await waitForV4ConversationState(
      (snapshot) =>
        snapshot.sessionId === sessionId && snapshot.state === "idle" && snapshot.queueCount === 0,
      "首版方案展示后没有结束本轮",
      30_000,
    );

    // 下一轮自然回复作为反馈发送；模型据此重提修订方案（仍为非阻塞展示）。
    await sendV4Prompt(feedback);
    await waitForUpstreamRequest(
      {
        includes: [
          "toolu_e2e_plan_review_gate_actions_spec_v1",
          "E2E_PLAN_REVIEW_GATE_ACTIONS_REFINE_FEEDBACK",
        ],
        excludes: ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
      },
      "plan presentation actions feedback request",
      60_000,
    );
    const secondCard = await waitForPlanCard({
      label: "Spec",
      bodyIncludes: "E2E_PLAN_REVIEW_GATE_ACTIONS_SPEC_BODY_V2",
    });
    assertNonBlockingPlanCard(secondCard);
    expect(secondCard.collapsed).toBe(false);
    await waitForPlanCardCount(2);
    await waitForV4ConversationState(
      (snapshot) =>
        snapshot.sessionId === sessionId && snapshot.state === "idle" && snapshot.queueCount === 0,
      "修订版方案展示后没有结束本轮",
      30_000,
    );

    // 历史卡片保留；自然回复后进入最终收口。
    await sendV4Prompt(`actions-followup-${Date.now()}: proceed with the revised spec.`);
    await waitForUpstreamRequest(
      {
        includes: [
          "toolu_e2e_plan_review_gate_actions_spec_v2",
          "E2E_PLAN_REVIEW_GATE_ACTIONS_SPEC_BODY_V2",
        ],
        excludes: ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
      },
      "plan presentation actions final request",
      60_000,
    );
    await waitForV4AssistantMessageContaining(E2E_REPLY_TOKEN);
    await waitForV4ConversationState(
      (snapshot) =>
        snapshot.sessionId === sessionId && snapshot.state === "idle" && snapshot.queueCount === 0,
      "修订版方案自然回复后没有收口",
      30_000,
    );
    const cards = await getPlanCards();
    expect(cards).toHaveLength(2);
    assertNonBlockingPlanCard(cards[0]!);
    assertNonBlockingPlanCard(cards[1]!);
  });
});
