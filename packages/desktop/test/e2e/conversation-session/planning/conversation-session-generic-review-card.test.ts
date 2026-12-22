import { readAgentSessionEventCounts } from "#e2e/helpers/agent-session-events";
import { clearAppData } from "#e2e/helpers/desktop-app";
import {
  assertNonBlockingPlanCard,
  clickPlanCardControl,
  getPlanCards,
  waitForPlanCard,
  waitForPlanCardCollapsed,
  waitForPlanDetailSidePane,
} from "#e2e/helpers/plan-presentation";
import {
  getV4ConfigProjection,
  prepareV4ConversationE2E,
  sendV4Prompt,
  switchV4Mode,
  waitForV4AssistantMessageContaining,
  waitForV4ConversationState,
} from "#e2e/helpers/v4-conversation";

const NATIVE_PROMPT_MARKER = "E2E_GENERIC_REVIEW_NATIVE";
const INTENT_PROMPT_MARKER = "E2E_GENERIC_REVIEW_INTENT";
const NATIVE_EXIT_TOOL_ID = "toolu_e2e_generic_review_native_exit";

async function waitForIdle(sessionId: string | null | undefined, timeoutMsg: string) {
  await waitForV4ConversationState(
    (state) =>
      state.state === "idle" &&
      state.queueCount === 0 &&
      (sessionId === undefined || state.sessionId === sessionId),
    timeoutMsg,
  );
}

// 05c R2 / 16-plan-mode：ExitPlanMode 是消息流内非阻塞、默认完整展开的突显展示卡片，
// Native 与 Intent 双模式均可直接调用；单一自由 label、默认展开、可收起/展开/侧边栏/复制，
// 无审批按钮、无正则任务票拆分、无 pending interaction，结束后等待用户自然回复续轮。
describe("方案突显展示卡片 E2E（Native / Intent 双模式，非阻塞）", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("Native：PRD 卡片默认完整展开且无审批/拆票，收起展开与侧边栏可用，自然回复续轮", async function () {
    this.timeout(180_000);
    await prepareV4ConversationE2E();

    await sendV4Prompt(`${NATIVE_PROMPT_MARKER} ${Date.now()}: present the PRD deliverable card.`);
    const state = await waitForV4ConversationState(
      (snapshot) => Boolean(snapshot.sessionId),
      "Native 方案展示用例没有创建会话",
    );
    const sessionId = state.sessionId;
    const card = await waitForPlanCard({
      label: "PRD",
      bodyIncludes: "Task A: Draft scope",
    });
    assertNonBlockingPlanCard(card);
    expect(card.collapsed).toBe(false);
    expect(card.bodyText).toContain("Task B: Build (blocked by Task A)");
    expect(card.hasToggle).toBe(true);
    expect(card.hasOpenSidePane).toBe(true);
    expect(card.hasCopy).toBe(true);

    // 非阻塞：展示后直接结束本轮并回到 idle，等待用户自然回复；无 pending interaction。
    await waitForIdle(sessionId, "Native 方案展示后没有结束本轮");
    const events = await readAgentSessionEventCounts(sessionId!);
    expect(events.permission_requested ?? 0).toBe(0);
    expect(events.permission_resolved ?? 0).toBe(0);
    expect((await getV4ConfigProjection()).planEnabled ?? false).toBe(false);

    // 默认展开 → 收起隐藏正文 → 再展开恢复完整美化 Markdown。
    await clickPlanCardControl("plan-card-toggle");
    await waitForPlanCardCollapsed(true);
    expect((await getPlanCards())[0]?.bodyText ?? "").toBe("");
    await clickPlanCardControl("plan-card-toggle");
    await waitForPlanCardCollapsed(false);
    expect((await getPlanCards())[0]?.bodyText).toContain("Task A: Draft scope");

    // 低调的侧边栏入口按需打开完整方案详情。
    await clickPlanCardControl("plan-card-open-side-pane");
    await waitForPlanDetailSidePane(NATIVE_EXIT_TOOL_ID, "Task A: Draft scope");

    // 下一轮自然回复驱动新模型请求并收口。
    await sendV4Prompt(
      `native-followup-${Date.now()}: looks good, continue with the plan.`,
    );
    await waitForV4AssistantMessageContaining("E2E_GENERIC_REVIEW_NATIVE_CONTINUE_OK", 60_000);
    await waitForIdle(sessionId, "Native 方案自然回复后没有回到 idle");
    const finalEvents = await readAgentSessionEventCounts(sessionId!);
    expect(finalEvents.permission_requested ?? 0).toBe(0);
    expect(finalEvents.permission_resolved ?? 0).toBe(0);
  });

  it("Intent：自由 label 卡片默认展开且不弹授权/审批，不切离 Intent，自然回复续轮", async function () {
    this.timeout(180_000);
    await prepareV4ConversationE2E();
    await switchV4Mode("intent");
    await browser.waitUntil(async () => (await getV4ConfigProjection()).planEnabled === true, {
      timeout: 15_000,
      timeoutMsg: "切换 Intent 入口模式失败",
    });

    await sendV4Prompt(`${INTENT_PROMPT_MARKER} ${Date.now()}: present the specification card.`);
    const state = await waitForV4ConversationState(
      (snapshot) => Boolean(snapshot.sessionId),
      "Intent 方案展示用例没有创建会话",
    );
    const sessionId = state.sessionId;
    const card = await waitForPlanCard({
      label: "Intent",
      bodyIncludes: "Implement the requested change in src/a.ts.",
    });
    assertNonBlockingPlanCard(card);
    expect(card.collapsed).toBe(false);

    await waitForIdle(sessionId, "Intent 方案展示后没有结束本轮");
    const events = await readAgentSessionEventCounts(sessionId!);
    // ExitPlanMode 携带的旧 intentGrant 不再授予租约、不触发授权浮层。
    expect(events.permission_requested ?? 0).toBe(0);
    expect(events.permission_resolved ?? 0).toBe(0);
    expect((await getV4ConfigProjection()).planEnabled).toBe(true);

    await sendV4Prompt(
      `intent-followup-${Date.now()}: start implementing step 1.`,
    );
    await waitForV4AssistantMessageContaining("E2E_GENERIC_REVIEW_INTENT_DONE", 60_000);
    await waitForIdle(sessionId, "Intent 方案自然回复后没有回到 idle");
    expect((await getV4ConfigProjection()).planEnabled).toBe(true);
    expect(await getPlanCards()).toHaveLength(1);
  });
});
