import { ASK_USER_QUESTION_E2E_CLOCK_SCALE_ENV } from "@zcode/shared";
import {
  TID_SETTINGS_ASK_USER_QUESTION_AUTO_RESOLUTION_SWITCH,
  TID_SETTINGS_BACK_BUTTON,
  TID_SETTINGS_PAGE,
  TID_SETTINGS_SECTION_NAV,
  TID_TASK_ITEM,
  TID_TASK_SETTINGS_BUTTON,
  testId,
} from "@zcode/shared/test-ids";
import {
  countAgentSessionLogEvents,
  readAgentSessionEventCounts,
  waitForAgentSessionEventCounts,
  waitForAgentSessionLogEvent,
} from "#e2e/helpers/agent-session-events";
import {
  countUpstreamRequests,
  getLatestUpstreamToolResultByToolCallId,
  getUpstreamRequestEvidence,
  waitForUpstreamRequest,
} from "#e2e/helpers/conversation-session-network";
import { waitForToolCallBlockByToolName } from "#e2e/helpers/conversation-session-tool";
import { clearAppData, clickTestIdByDom, readSettings } from "#e2e/helpers/desktop-app";
import {
  E2E_REPLY_TOKEN,
  getV4ConversationState,
  prepareV4ConversationE2E,
  sendV4Prompt,
  waitForV4AssistantMessageContaining,
  waitForV4ComposerText,
  waitForV4ConversationState,
  waitForV4UserMessageContaining,
} from "#e2e/helpers/v4-conversation";

const PROMPT_MARKER = "E2E_ASK_AUTO_RESOLUTION_SNOOZE_FIRST";
const QUESTION_MARKER = "E2E_ASK_AUTO_RESOLUTION_SNOOZE_QUESTION";
const DRAFT_ANSWER_MARKER = "E2E_ASK_AUTO_RESOLUTION_SNOOZE_DRAFT";
const FINAL_MARKER = "E2E_ASK_AUTO_RESOLUTION_SNOOZE_DONE";
const TOOL_CALL_ID = "toolu_e2e_ask_auto_resolution_snooze";
const FINAL_FIXTURE_ID = "upstream-ask-auto-resolution-snooze-final";
const ALREADY_SNOOZED_EVENT = "zcode_protocol.v4.interaction_auto_resolution_already_snoozed";

describe("AskUserQuestion 自动决议暂停幂等 E2E", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("侧栏徽标与弹窗收起共享幂等 snooze，跨加速 deadline 仍暂停并保留草稿", async function () {
    this.timeout(180_000);
    const clockScale = requireInjectedClockScale();
    const acceleratedDeadlineMs = Math.ceil(300_000 / clockScale);

    await prepareV4ConversationE2E();
    await setAutoResolutionEnabled(true);

    const prompt =
      `${PROMPT_MARKER}: call AskUserQuestion exactly once, then wait for my answer. ` +
      `After the answer, reply with ${FINAL_MARKER}.`;
    await sendV4Prompt(prompt);
    await waitForV4ComposerText("", "AskUserQuestion 首发后输入框没有清空");
    await waitForV4UserMessageContaining(PROMPT_MARKER);
    await waitForToolCallBlockByToolName("AskUserQuestion", 60_000);
    await waitForElicitationDialogContaining(QUESTION_MARKER);

    const waitingState = await getV4ConversationState();
    const sessionId = waitingState.sessionId;
    if (!sessionId) {
      throw new Error(`AskUserQuestion 等待态缺少会话 ID: ${JSON.stringify(waitingState)}`);
    }

    const eventsWaiting = await waitForAgentSessionEventCounts(
      sessionId,
      (counts) => (counts.permission_requested ?? 0) >= 1,
      "AskUserQuestion 等待态没有记录 permission_requested 运行事件",
    );
    expect(eventsWaiting.permission_resolved ?? 0).toBe(0);
    expect(eventsWaiting.turn_complete ?? 0).toBe(0);
    expect(eventsWaiting.tool_call_result ?? 0).toBe(0);

    const mainRequestsBeforeSnooze = await countUpstreamRequests({ includes: [PROMPT_MARKER] });
    expect(mainRequestsBeforeSnooze).toBe(1);

    // 等待倒计时与侧栏可暂停徽标同时出现，证明 autoResolution 进入计时态。
    await waitForSnoozableTaskBadge(sessionId);
    await waitForElicitationCountdown();

    // 首次暂停从侧栏任务徽标发起（source=taskBadge）。
    expect(await clickSnoozableTaskBadge(sessionId)).toBe(true);
    await waitForTaskBadgeSnoozed(sessionId);
    await waitForElicitationCountdownGone();
    expect(await countAgentSessionLogEvents(sessionId, ALREADY_SNOOZED_EVENT)).toBe(0);

    // 跨过加速后的五分钟 deadline 仍保持挂起：暂停后不自动拒绝、不新增主请求。
    await browser.pause(acceleratedDeadlineMs + 1_000);
    await waitForElicitationDialogContaining(QUESTION_MARKER);
    await waitForTaskBadgeSnoozed(sessionId);
    expect(await countUpstreamRequests({ includes: [PROMPT_MARKER] })).toBe(
      mainRequestsBeforeSnooze,
    );
    expect((await getV4ConversationState()).stopRequested).toBe(false);
    const eventsAfterDeadline = await readAgentSessionEventCounts(sessionId);
    expect(eventsAfterDeadline.permission_requested ?? 0).toBeGreaterThanOrEqual(1);
    expect(eventsAfterDeadline.permission_resolved ?? 0).toBe(0);
    expect(eventsAfterDeadline.turn_complete ?? 0).toBe(0);
    expect(eventsAfterDeadline.tool_call_result ?? 0).toBe(0);

    // 弹窗收起路径对同一挂起项再次发送 snooze，CLI 必须以 alreadySnoozed 幂等收口。
    const collapseButton = await $('[data-testid="elicitation-collapse-button"]');
    await collapseButton.waitForClickable({
      timeout: 10_000,
      timeoutMsg: "AskUserQuestion 收起按钮没有出现或不可点击",
    });
    await collapseButton.click();

    const capsule = await $('[data-testid="v4-collapsed-interaction-capsule"]');
    await capsule.waitForDisplayed({
      timeout: 10_000,
      timeoutMsg: "AskUserQuestion 收起后没有显示紧凑胶囊",
    });
    expect(await capsule.getAttribute("data-interaction-kind")).toBe("userInput");
    await waitForAgentSessionLogEvent(
      sessionId,
      ALREADY_SNOOZED_EVENT,
      1,
      "弹窗收起路径没有记录已暂停幂等日志（interaction_auto_resolution_already_snoozed）",
    );

    // 展开后写入草稿，再次收起/展开验证暂停态下草稿保留。
    const expandButton = await $('[data-testid="v4-collapsed-interaction-expand"]');
    await expandButton.waitForClickable({
      timeout: 10_000,
      timeoutMsg: "紧凑胶囊展开按钮没有出现或不可点击",
    });
    await expandButton.click();
    await waitForCapsuleGone();

    const input = await $('[data-elicitation-dialog-body="true"] textarea');
    await input.waitForDisplayed({
      timeout: 30_000,
      timeoutMsg: "AskUserQuestion 重新展开后自定义回答输入框没有出现",
    });
    const draftAnswer = `${DRAFT_ANSWER_MARKER}_${Date.now()}`;
    await input.click();
    await input.setValue(draftAnswer);
    await browser.waitUntil(async () => (await input.getValue()) === draftAnswer, {
      timeout: 10_000,
      timeoutMsg: "AskUserQuestion 自定义回答草稿没有写入输入框",
    });

    const collapseAgain = await $('[data-testid="elicitation-collapse-button"]');
    await collapseAgain.waitForClickable({
      timeout: 10_000,
      timeoutMsg: "AskUserQuestion 再次收起按钮没有出现或不可点击",
    });
    await collapseAgain.click();
    await capsule.waitForDisplayed({
      timeout: 10_000,
      timeoutMsg: "AskUserQuestion 再次收起后没有显示紧凑胶囊",
    });
    const draftStateText = (
      await $('[data-testid="v4-collapsed-interaction-draft-state"]').getText()
    ).trim();
    expect(["草稿已保留", "Draft saved"]).toContain(draftStateText);
    expect(await input.isDisplayed()).toBe(false);

    // 暂停态下再次收起/展开只折叠本地视图：不新增主请求、不自动收口。
    expect(await countUpstreamRequests({ includes: [PROMPT_MARKER] })).toBe(
      mainRequestsBeforeSnooze,
    );
    const eventsAfterSecondCollapse = await readAgentSessionEventCounts(sessionId);
    expect(eventsAfterSecondCollapse.permission_resolved ?? 0).toBe(0);
    expect(eventsAfterSecondCollapse.turn_complete ?? 0).toBe(0);

    const expandAgain = await $('[data-testid="v4-collapsed-interaction-expand"]');
    await expandAgain.waitForClickable({
      timeout: 10_000,
      timeoutMsg: "紧凑胶囊再次展开按钮没有出现或不可点击",
    });
    await expandAgain.click();
    await waitForCapsuleGone();
    await input.waitForDisplayed({
      timeout: 30_000,
      timeoutMsg: "AskUserQuestion 再次展开后弹窗没有恢复显示",
    });
    await browser.waitUntil(async () => (await input.getValue()) === draftAnswer, {
      timeout: 10_000,
      timeoutMsg: "AskUserQuestion 暂停态下再次展开没有保留草稿",
    });

    // 人工提交保留的草稿答案，本轮唯一收口。
    await input.click();
    await browser.keys("Enter");

    await waitForUpstreamRequest(
      {
        includes: [draftAnswer, PROMPT_MARKER],
      },
      "AskUserQuestion 暂停后人工提交的草稿答案没有进入下一次模型请求",
      60_000,
    );
    await browser.waitUntil(
      async () => (await getLatestUpstreamToolResultByToolCallId(TOOL_CALL_ID)) !== null,
      {
        timeout: 15_000,
        timeoutMsg: "最终模型请求中没有 AskUserQuestion tool_result",
      },
    );
    const toolResult = await getLatestUpstreamToolResultByToolCallId(TOOL_CALL_ID);
    if (!toolResult) throw new Error("最终模型请求中没有 AskUserQuestion tool_result");
    expect(toolResult.isError).toBe(false);
    expect(toolResult.content).toContain(draftAnswer);

    await waitForV4AssistantMessageContaining(E2E_REPLY_TOKEN, 60_000);
    await waitForV4ConversationState(
      (snapshot) => snapshot.sessionId === sessionId && snapshot.state === "idle",
      "AskUserQuestion 暂停后提交答案没有收口会话",
      60_000,
    );

    const finalEvidence = await getUpstreamRequestEvidence({
      includes: [draftAnswer, PROMPT_MARKER],
    });
    const matchedFinal = finalEvidence.find((evidence) => evidence.fixtureId === FINAL_FIXTURE_ID);
    expect(matchedFinal).toBeDefined();
    expect(matchedFinal?.status).toBe("complete");
    expect(matchedFinal?.statusCode).toBe(200);
    expect(matchedFinal?.responseTextPreview).toContain(E2E_REPLY_TOKEN);

    const finalEvents = await waitForAgentSessionEventCounts(
      sessionId,
      (counts) => (counts.permission_resolved ?? 0) === 1 && (counts.turn_complete ?? 0) >= 1,
      "AskUserQuestion 暂停后提交答案没有记录唯一 permission_resolved 与 turn_complete",
    );
    expect(finalEvents.permission_requested ?? 0).toBeGreaterThanOrEqual(1);
    expect(finalEvents.permission_resolved).toBe(1);
    expect(finalEvents.turn_complete ?? 0).toBeGreaterThanOrEqual(1);
    expect(finalEvents.tool_call_result ?? 0).toBeGreaterThanOrEqual(1);
    expect(await countUpstreamRequests({ includes: [PROMPT_MARKER] })).toBe(
      mainRequestsBeforeSnooze + 1,
    );

    await browser.waitUntil(
      async () =>
        browser.execute(
          () =>
            !document.querySelector('[data-testid="v4-collapsed-interaction-capsule"]') &&
            !document.querySelector('[data-elicitation-dialog-body="true"]'),
        ),
      {
        timeout: 10_000,
        timeoutMsg: "AskUserQuestion 提交后胶囊与弹窗没有清除",
      },
    );
  });
});

function requireInjectedClockScale(): number {
  const rawScale = process.env[ASK_USER_QUESTION_E2E_CLOCK_SCALE_ENV]?.trim();
  const scale = Number(rawScale);
  if (!Number.isFinite(scale) || scale < 20 || scale > 30) {
    throw new Error(
      `本候选需要 ${ASK_USER_QUESTION_E2E_CLOCK_SCALE_ENV}=20（允许 20-30），` +
        "以 test 环境的可注入 runtime clock 跨越原五分钟 deadline。",
    );
  }
  return scale;
}

async function setAutoResolutionEnabled(enabled: boolean): Promise<void> {
  await openAgentBehaviorSettings();
  if ((await readAutoResolutionSwitch()) !== enabled) {
    await clickTestIdByDom(TID_SETTINGS_ASK_USER_QUESTION_AUTO_RESOLUTION_SWITCH, {
      timeout: 15_000,
      timeoutMsg: "提问自动继续开关不可点击",
    });
  }
  await browser.waitUntil(
    async () => {
      const checked = await readAutoResolutionSwitch();
      const persisted = (await readSettings()).askUserQuestionAutoResolutionEnabled;
      return checked === enabled && persisted === enabled;
    },
    {
      timeout: 15_000,
      timeoutMsg: `提问自动继续设置没有持久化为 ${String(enabled)}`,
    },
  );
  await clickTestIdByDom(TID_SETTINGS_BACK_BUTTON, {
    timeout: 15_000,
    timeoutMsg: "设置页返回按钮没有出现",
  });
}

async function openAgentBehaviorSettings(): Promise<void> {
  await clickTestIdByDom(TID_TASK_SETTINGS_BUTTON, {
    timeout: 15_000,
    timeoutMsg: "没有找到设置入口按钮",
  });
  await browser.waitUntil(
    async () =>
      browser.execute(
        (settingsPageTestId) =>
          Boolean(document.querySelector(`[data-testid="${settingsPageTestId}"]`)),
        TID_SETTINGS_PAGE,
      ),
    { timeout: 15_000, timeoutMsg: "设置页没有打开" },
  );
  await clickTestIdByDom(testId(TID_SETTINGS_SECTION_NAV, "agentBehavior"), {
    timeout: 15_000,
    timeoutMsg: "设置页没有行为与工具分区入口",
  });
  await browser.waitUntil(async () => (await readAutoResolutionSwitch()) !== null, {
    timeout: 15_000,
    timeoutMsg: "行为与工具设置没有提问自动继续开关",
  });
}

function readAutoResolutionSwitch(): Promise<boolean | null> {
  return browser.execute((switchTestId) => {
    const control = document.querySelector<HTMLElement>(`[data-testid="${switchTestId}"]`);
    if (!control) return null;
    return (
      control.getAttribute("aria-checked") === "true" ||
      control.getAttribute("data-state") === "checked"
    );
  }, TID_SETTINGS_ASK_USER_QUESTION_AUTO_RESOLUTION_SWITCH);
}

async function waitForElicitationDialogContaining(text: string, timeout = 60_000): Promise<void> {
  let latest = "";
  try {
    await browser.waitUntil(
      async () => {
        latest = await getElicitationDialogText();
        return latest.includes(text);
      },
      {
        timeout,
        timeoutMsg: `AskUserQuestion 问答卡片没有显示预期内容: ${text}`,
      },
    );
  } catch (error) {
    latest = await getElicitationDialogText().catch(() => latest);
    throw new Error(`AskUserQuestion 问答卡片没有显示预期内容: ${text}; latest=${latest}`, {
      cause: error,
    });
  }
}

function getElicitationDialogText(): Promise<string> {
  return browser.execute(() => {
    const normalizeText = (value: string | null | undefined) =>
      (value ?? "").replace(/\u00a0/g, " ").trim();
    return normalizeText(
      document.querySelector<HTMLElement>('[data-elicitation-dialog-body="true"]')?.innerText,
    );
  });
}

async function waitForElicitationCountdown(): Promise<void> {
  await browser.waitUntil(
    async () =>
      browser.execute(() => {
        const countdown = document.querySelector<HTMLElement>(
          "[data-elicitation-countdown-seconds]",
        );
        return Boolean(countdown && countdown.offsetParent !== null);
      }),
    {
      timeout: 15_000,
      timeoutMsg: "AskUserQuestion 等待态没有显示自动继续倒计时",
    },
  );
}

async function waitForElicitationCountdownGone(): Promise<void> {
  await browser.waitUntil(
    async () =>
      browser.execute(() => !document.querySelector("[data-elicitation-countdown-seconds]")),
    {
      timeout: 15_000,
      timeoutMsg: "AskUserQuestion 暂停后倒计时没有消失",
    },
  );
}

async function waitForSnoozableTaskBadge(sessionId: string): Promise<void> {
  const rowTestId = testId(TID_TASK_ITEM, sessionId);
  await browser.waitUntil(
    async () =>
      browser.execute((testIdValue) => {
        const row = document.querySelector<HTMLElement>(`[data-testid="${testIdValue}"]`);
        return Boolean(
          row?.querySelector(
            'button[data-task-interaction-badge="userInput"][data-countdown-snoozable="true"]',
          ),
        );
      }, rowTestId),
    {
      timeout: 15_000,
      timeoutMsg: `侧栏任务项 ${sessionId} 没有显示可暂停的 AskUserQuestion 徽标`,
    },
  );
}

async function clickSnoozableTaskBadge(sessionId: string): Promise<boolean> {
  const rowTestId = testId(TID_TASK_ITEM, sessionId);
  return browser.execute((testIdValue) => {
    const row = document.querySelector<HTMLElement>(`[data-testid="${testIdValue}"]`);
    const badge = row?.querySelector<HTMLButtonElement>(
      'button[data-task-interaction-badge="userInput"][data-countdown-snoozable="true"]',
    );
    if (!badge) return false;
    badge.click();
    return true;
  }, rowTestId);
}

async function waitForTaskBadgeSnoozed(sessionId: string): Promise<void> {
  const rowTestId = testId(TID_TASK_ITEM, sessionId);
  await browser.waitUntil(
    async () =>
      browser.execute((testIdValue) => {
        const row = document.querySelector<HTMLElement>(`[data-testid="${testIdValue}"]`);
        if (!row) return false;
        const snoozable = row.querySelector(
          'button[data-task-interaction-badge="userInput"][data-countdown-snoozable="true"]',
        );
        const snoozed = row.querySelector(
          'span[data-task-interaction-badge="userInput"]:not([data-countdown-snoozable])',
        );
        return !snoozable && Boolean(snoozed);
      }, rowTestId),
    {
      timeout: 15_000,
      timeoutMsg: `侧栏任务项 ${sessionId} 的 AskUserQuestion 徽标没有进入已暂停态`,
    },
  );
}

async function waitForCapsuleGone(): Promise<void> {
  await browser.waitUntil(
    async () =>
      browser.execute(
        () => !document.querySelector('[data-testid="v4-collapsed-interaction-capsule"]'),
      ),
    {
      timeout: 10_000,
      timeoutMsg: "重新展开后紧凑胶囊没有收起",
    },
  );
}
