import { readAgentSessionEventCounts } from "#e2e/helpers/agent-session-events";
import { clearAppData } from "#e2e/helpers/desktop-app";
import { waitForUpstreamRequest } from "#e2e/helpers/conversation-session-network";
import {
  assertNonBlockingPlanCard,
  waitForPlanCard,
} from "#e2e/helpers/plan-presentation";
import {
  prepareV4ConversationE2E,
  sendV4Prompt,
  waitForV4ConversationState,
} from "#e2e/helpers/v4-conversation";

const PROMPT = "E2E_PLAN_REVIEW_COLLAPSE_STAGES";
const SPEC_BODY = "E2E_PLAN_REVIEW_COLLAPSE_SPEC_BODY";

describe("ExitPlanMode 非阻塞展示不进入挂起交互/收起核对模式", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("Spec 方案在消息流内默认展开，不产生 pendingInteraction、收起胶囊或核对提示条", async function () {
    this.timeout(180_000);
    await prepareV4ConversationE2E();

    const runId = Date.now();
    const promptMarker = `${PROMPT}_${runId}`;
    await sendV4Prompt(
      [
        `${promptMarker}: present a spec deliverable.`,
        "E2E_PLAN_REVIEW_COLLAPSE_ENTER_PLAN: retired plan entry probe.",
        'E2E_PLAN_REVIEW_COLLAPSE_SPEC: call ExitPlanMode with stage="spec".',
        "E2E_PLAN_REVIEW_COLLAPSE_TICKETS: only on a later user reply.",
      ].join(" "),
    );
    const state = await waitForV4ConversationState(
      (snapshot) => Boolean(snapshot.sessionId),
      "collapse-verify 用例没有创建会话",
    );
    const sessionId = state.sessionId!;
    await waitForUpstreamRequest(
      {
        includes: [promptMarker, "E2E_PLAN_REVIEW_COLLAPSE_SPEC"],
        excludes: ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
      },
      "plan presentation collapse-verify request",
      60_000,
    );

    const card = await waitForPlanCard({ label: "Spec", bodyIncludes: SPEC_BODY });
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
    expect(events.turn_complete ?? 0).toBeGreaterThanOrEqual(1);
    expect(
      await browser.execute(
        () =>
          !document.querySelector('[data-testid="v4-collapsed-interaction-capsule"]') &&
          !document.querySelector('[data-testid="elicitation-dialog-body"]') &&
          !document.querySelector('[data-testid="v4-verify-mode-banner"]'),
      ),
    ).toBe(true);
  });
});
