import { readAgentSessionEventCounts } from "#e2e/helpers/agent-session-events";
import { clearAppData } from "#e2e/helpers/desktop-app";
import {
  countUpstreamRequests,
  waitForUpstreamRequest,
} from "#e2e/helpers/conversation-session-network";
import {
  assertNonBlockingPlanCard,
  waitForPlanCard,
} from "#e2e/helpers/plan-presentation";
import {
  getV4ConfigProjection,
  prepareV4ConversationE2E,
  sendV4Prompt,
  switchV4Mode,
  waitForV4ComposerText,
  waitForV4ConversationState,
  waitForV4UserMessageContaining,
} from "#e2e/helpers/v4-conversation";

describe("conversation session plan presentation auto-end turn", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("stage=plan 非阻塞展示后自动结束本轮、不增加上游请求并保持 Intent 入口", async function () {
    this.timeout(150_000);
    await prepareV4ConversationE2E();
    await switchV4Mode("intent");
    await browser.waitUntil(async () => (await getV4ConfigProjection()).planEnabled === true, {
      timeout: 15_000,
      timeoutMsg: "切换 Intent 入口模式失败",
    });

    const prompt = [
      "E2E_PLAN_REVIEW_GATE_SAVE_ONLY: present a single-stage plan.",
      "E2E_PLAN_REVIEW_GATE_SAVE_ONLY_ENTER: retired mode entry probe.",
      'E2E_PLAN_REVIEW_GATE_SAVE_ONLY_PLAN: call ExitPlanMode with stage="plan".',
    ].join(" ");

    await sendV4Prompt(prompt);
    await waitForV4ComposerText("", "save-only prompt 发送后输入框没有清空");
    await waitForV4UserMessageContaining("E2E_PLAN_REVIEW_GATE_SAVE_ONLY");
    const state = await waitForV4ConversationState(
      (snapshot) => Boolean(snapshot.sessionId),
      "save-only 用例没有创建会话",
    );
    const sessionId = state.sessionId;
    await waitForUpstreamRequest(
      {
        includes: [
          "E2E_PLAN_REVIEW_GATE_SAVE_ONLY",
          "E2E_PLAN_REVIEW_GATE_SAVE_ONLY_ENTER",
          "E2E_PLAN_REVIEW_GATE_SAVE_ONLY_PLAN",
        ],
        excludes: ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
      },
      "plan presentation save-only initial request",
      60_000,
    );
    const card = await waitForPlanCard({
      label: "Plan",
      bodyIncludes: "E2E_PLAN_REVIEW_GATE_SAVE_ONLY_BODY",
    });
    assertNonBlockingPlanCard(card);
    expect(card.collapsed).toBe(false);
    await waitForV4ConversationState(
      (snapshot) =>
        snapshot.sessionId === sessionId && snapshot.state === "idle" && snapshot.queueCount === 0,
      "方案展示后本轮没有自动收口为空闲",
      30_000,
    );

    const requestsAfterDisplay = await countUpstreamRequests({
      includes: ["E2E_PLAN_REVIEW_GATE_SAVE_ONLY"],
    });
    await browser.pause(1500);
    expect(
      await countUpstreamRequests({ includes: ["E2E_PLAN_REVIEW_GATE_SAVE_ONLY"] }),
    ).toBe(requestsAfterDisplay);
    expect((await getV4ConfigProjection()).planEnabled).toBe(true);
    const events = await readAgentSessionEventCounts(sessionId!);
    expect(events.permission_requested ?? 0).toBe(0);
    expect(events.permission_resolved ?? 0).toBe(0);
    expect(events.turn_complete ?? 0).toBeGreaterThanOrEqual(1);
  });
});
