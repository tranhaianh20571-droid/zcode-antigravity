import { TID_CHAT_TOOL_CALL_BLOCK, testId } from "@zcode/shared/test-ids";

import { clearAppData } from "#e2e/helpers/desktop-app";
import {
  expandAssistantHistoriesWithContent,
  waitForToolCallBlockContaining,
} from "#e2e/helpers/conversation-session-tool";
import {
  assertNonBlockingPlanCard,
  clickPlanCardControl,
  waitForPlanCard,
  waitForPlanDetailSidePane,
} from "#e2e/helpers/plan-presentation";
import {
  prepareV4ConversationE2E,
  sendV4Prompt,
  waitForV4AssistantMessageContaining,
  waitForV4ConversationState,
  waitForV4UserMessageContaining,
} from "#e2e/helpers/v4-conversation";
import { waitForUpstreamRequest } from "#e2e/helpers/conversation-session-network";

const PROMPT_MARKER = "E2E_PLAN_DIRECTORY_ORDER";
const ENTER_MARKER = "E2E_PLAN_DIRECTORY_ENTER";
const EXIT_MARKER = "E2E_PLAN_DIRECTORY_EXIT";
const PLAN_TITLE = "E2E_PLAN_DIRECTORY_TITLE";
const CONTINUATION_MARKER = "E2E_PLAN_DIRECTORY_CONTINUATION";

describe("conversation session plan directory and original tool order", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("keeps a completed plan at its tool row and opens it from the plan card side pane entry", async function () {
    this.timeout(120_000);
    await prepareV4ConversationE2E();

    const prompt = [
      `${PROMPT_MARKER}: present a plan deliverable.`,
      `${ENTER_MARKER}: retired mode entry probe.`,
      `${EXIT_MARKER}: call ExitPlanMode with a Markdown H1 exactly named ${PLAN_TITLE}.`,
      `On the next user reply continue with the exact text ${CONTINUATION_MARKER}.`,
    ].join(" ");
    await sendV4Prompt(prompt);
    await waitForV4UserMessageContaining(PROMPT_MARKER);
    const state = await waitForV4ConversationState(
      (snapshot) => Boolean(snapshot.sessionId),
      "plan directory 用例没有创建会话",
    );
    const sessionId = state.sessionId!;
    await waitForUpstreamRequest(
      {
        includes: [PROMPT_MARKER, ENTER_MARKER, EXIT_MARKER],
        excludes: ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
      },
      "plan directory initial request",
      60_000,
    );
    await waitForUpstreamRequest(
      {
        includes: [EXIT_MARKER],
        excludes: ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
      },
      "plan directory ExitPlanMode request",
      60_000,
    );
    const planBlock = await waitForToolCallBlockContaining(PLAN_TITLE, 60_000);
    const toolCallId = planBlock.toolCallId;
    if (!toolCallId) {
      throw new Error(`ExitPlanMode block 缺少 toolCallId: ${JSON.stringify(planBlock)}`);
    }

    expect(await $('[data-status-capsule="plan"]').isExisting()).toBe(false);
    const card = await waitForPlanCard({ label: "Plan", bodyIncludes: PLAN_TITLE });
    assertNonBlockingPlanCard(card);
    expect(card.collapsed).toBe(false);
    await waitForV4ConversationState(
      (snapshot) =>
        snapshot.sessionId === sessionId && snapshot.state === "idle" && snapshot.queueCount === 0,
      "方案展示后本轮没有结束为空闲",
      30_000,
    );

    // 自然回复驱动后续 assistant 消息，验证计划卡片仍保持在后续正文之前。
    await sendV4Prompt(`directory-followup-${Date.now()}: continue.`);
    await waitForV4AssistantMessageContaining(CONTINUATION_MARKER, 60_000);
    await expandAssistantHistoriesWithContent();
    await waitForPlanBeforeContinuation(toolCallId, CONTINUATION_MARKER, 30_000);

    // 低调的侧边栏入口按需打开完整方案详情。
    await clickPlanCardControl("plan-card-open-side-pane");
    await waitForPlanDetailSidePane(toolCallId, PLAN_TITLE);
  });
});

async function waitForPlanBeforeContinuation(
  toolCallId: string,
  continuation: string,
  timeoutMs: number,
) {
  const planTestId = testId(TID_CHAT_TOOL_CALL_BLOCK, toolCallId);
  await browser.waitUntil(
    () =>
      browser.execute(
        (toolTestId, text) => {
          const plan = document.querySelector(`[data-testid="${toolTestId}"]`);
          const continuationMessage = Array.from(
            document.querySelectorAll<HTMLElement>(
              '[data-testid="v4-session-pane-workspace-main"] [data-row-id][class~="group/assistant-row"]',
            ),
          ).find((element) => element.innerText.includes(text));
          if (!plan || !continuationMessage) return false;
          return Boolean(
            plan.compareDocumentPosition(continuationMessage) & Node.DOCUMENT_POSITION_FOLLOWING,
          );
        },
        planTestId,
        continuation,
      ),
    {
      timeout: timeoutMs,
      timeoutMsg: "ExitPlanMode 计划卡片没有保持在后续 assistant 正文之前",
    },
  );
}
