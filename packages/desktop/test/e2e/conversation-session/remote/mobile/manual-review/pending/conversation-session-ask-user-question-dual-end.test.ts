import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { TID_TASK_ITEM, TID_V4_SESSION_PANE, testId } from "@zcode/shared/test-ids";
import {
  countAgentSessionLogEvents,
  readAgentSessionEventCounts,
  waitForAgentSessionEventCounts,
  waitForAgentSessionLogEvent,
} from "#e2e/helpers/agent-session-events";
import { clearAppData } from "#e2e/helpers/desktop-app";
import { e2eMobileBrowserLaunchOptions } from "#e2e/helpers/e2e-mobile-browser-executable";
import {
  countUpstreamRequests,
  getLatestUpstreamToolResultByToolCallId,
  getUpstreamRequestEvidence,
  waitForUpstreamRequest,
} from "#e2e/helpers/conversation-session-network";
import { openMobilePairingPage, seedMobileFixtureLogin } from "#e2e/helpers/mobile-pairing";
import {
  getV4ConversationState,
  prepareV4ConversationE2E,
  sendV4Prompt,
  startNewV4Draft,
  waitForV4AssistantMessageContaining,
  waitForV4ConversationState,
} from "#e2e/helpers/v4-conversation";
import { obtainUnreadPairingUrl, showMobileTaskHome } from "#e2e/helpers/web-remote-unread";

const CONVERGE_PROMPT_MARKER = "E2E_ASK_DUAL_END_CONVERGE";
const CONVERGE_TOOL_MARKER = "E2E_ASK_DUAL_END_CONVERGE_TOOL";
const CONVERGE_QUESTION_MARKER = "E2E_ASK_DUAL_END_CONVERGE_QUESTION";
const CONVERGE_DESKTOP_DRAFT_MARKER = "E2E_ASK_DUAL_END_CONVERGE_DESKTOP_DRAFT";
const CONVERGE_MOBILE_ANSWER_MARKER = "E2E_ASK_DUAL_END_MOBILE_ANSWER";
const CONVERGE_TOOL_CALL_ID = "toolu_e2e_ask_dual_converge";
const CONVERGE_FINAL_FIXTURE_ID = "upstream-conversation-ask-user-question-dual-end-converge-final";

const CONCURRENT_PROMPT_MARKER = "E2E_ASK_DUAL_END_CONCURRENT";
const CONCURRENT_TOOL_MARKER = "E2E_ASK_DUAL_END_CONCURRENT_TOOL";
const CONCURRENT_QUESTION_MARKER = "E2E_ASK_DUAL_END_CONCURRENT_QUESTION";
const CONCURRENT_ANSWER_PREFIX = "E2E_ASK_DUAL_END_CONCURRENT_ANSWER";
const CONCURRENT_TOOL_CALL_ID = "toolu_e2e_ask_dual_concurrent";
const CONCURRENT_FINAL_FIXTURE_ID =
  "upstream-conversation-ask-user-question-dual-end-concurrent-final";

const ALREADY_RESOLVED_EVENT = "zcode_protocol.v4.interaction_already_resolved";

const artifactDir = resolve(process.env.ZCODE_E2E_ARTIFACT_DIR ?? ".e2e-artifacts/ask-dual-end");

describe("AskUserQuestion 双端（desktop-continuous / web-remote-replayable）收起与收敛 E2E", () => {
  before(async function () {
    this.timeout(120000);
    await prepareV4ConversationE2E();
  });

  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("桌面与手机本地收起互不影响，手机提交后双端胶囊清除且只产生一次权威结果", async function () {
    this.timeout(180000);
    const runId = Date.now();
    const desktopDraft = `${CONVERGE_DESKTOP_DRAFT_MARKER}_${runId}`;
    const mobileAnswer = `${CONVERGE_MOBILE_ANSWER_MARKER}_${runId}`;
    const prompt = [
      `${CONVERGE_PROMPT_MARKER}_${runId}: Trigger the AskUserQuestion tool exactly once.`,
      `${CONVERGE_TOOL_MARKER}: ask one question before continuing.`,
      `${CONVERGE_QUESTION_MARKER}: include this marker in the question text.`,
      "The desktop and mobile clients will collapse their own view before the mobile client submits.",
      "After the user answers, continue with a brief acknowledgement.",
    ].join(" ");

    await startNewV4Draft();
    await sendV4Prompt(prompt);
    await waitForDesktopElicitationDialogContaining(CONVERGE_QUESTION_MARKER);

    const waitingState = await getV4ConversationState();
    const sessionId = waitingState.sessionId;
    const taskId = waitingState.taskId;
    if (!sessionId || !taskId) {
      throw new Error(`AskUserQuestion 等待态缺少会话 ID: ${JSON.stringify(waitingState)}`);
    }
    const eventsBefore = await waitForAgentSessionEventCounts(
      sessionId,
      (counts) => (counts.permission_requested ?? 0) >= 1,
      "AskUserQuestion 等待态没有记录 permission_requested 运行事件",
    );
    expect(eventsBefore.permission_resolved ?? 0).toBe(0);
    expect(eventsBefore.turn_complete ?? 0).toBe(0);
    expect(await countUpstreamRequests({ includes: [CONVERGE_PROMPT_MARKER] })).toBe(1);

    let mobile: PairedMobile | undefined;
    try {
      mobile = await openPairedMobile({
        taskId,
        questionMarker: CONVERGE_QUESTION_MARKER,
        caseMarker: "ASK-DUAL-END-01",
        phase: "converge-pairing",
      });
      const mobileDialog = mobileDialogLocator(mobile.page, CONVERGE_QUESTION_MARKER);
      const mobileCapsule = mobile.page.getByTestId("v4-collapsed-interaction-capsule");

      // 桌面写入草稿并收起：只影响本端视图；手机端仍保持展开且草稿独立。
      const desktopInput = await desktopElicitationTextarea();
      await desktopInput.click();
      await desktopInput.setValue(desktopDraft);
      await browser.waitUntil(async () => (await desktopInput.getValue()) === desktopDraft, {
        timeout: 10000,
        timeoutMsg: "桌面端 AskUserQuestion 草稿没有写入输入框",
      });
      await clickDesktopCollapse();
      await waitForDesktopCapsule("userInput");
      expect(await desktopInput.isDisplayed()).toBe(false);

      expect(await mobileDialog.isVisible()).toBe(true);
      expect(await mobileCapsule.count()).toBe(0);
      const mobileInput = mobile.page.locator('[data-elicitation-dialog-body="true"] textarea');
      await mobileInput.waitFor({ state: "visible", timeout: 15000 });
      expect(await mobileInput.inputValue()).toBe("");

      // 手机端写入自己的草稿并收起：桌面端胶囊保持原状，运行记录仍无决议。
      await mobileInput.fill(mobileAnswer);
      expect(await mobileInput.inputValue()).toBe(mobileAnswer);
      await mobile.page.getByTestId("elicitation-collapse-button").click();
      await mobileCapsule.waitFor({ state: "visible", timeout: 15000 });
      expect(await mobileCapsule.getAttribute("data-interaction-kind")).toBe("userInput");
      await assertCapsuleDraftState(mobile.page);
      expect(await mobileDialog.isVisible()).toBe(false);

      const desktopCapsule = await $('[data-testid="v4-collapsed-interaction-capsule"]');
      expect(await desktopCapsule.isDisplayed()).toBe(true);
      const eventsAfterCollapse = await readAgentSessionEventCounts(sessionId);
      expect(eventsAfterCollapse.permission_resolved ?? 0).toBe(0);
      expect(eventsAfterCollapse.turn_complete ?? 0).toBe(0);
      expect(await countUpstreamRequests({ includes: [CONVERGE_PROMPT_MARKER] })).toBe(1);
      expect((await getV4ConversationState()).stopRequested).toBe(false);

      // 桌面展开：草稿保留；手机仍保持自己的收起胶囊。
      await clickDesktopExpand();
      await desktopInput.waitForDisplayed({
        timeout: 30000,
        timeoutMsg: "桌面端 AskUserQuestion 重新展开后弹窗没有恢复显示",
      });
      await browser.waitUntil(async () => (await desktopInput.getValue()) === desktopDraft, {
        timeout: 10000,
        timeoutMsg: "桌面端重新展开后草稿没有保留",
      });
      expect(await mobileCapsule.isVisible()).toBe(true);
      expect(await mobileDialog.isVisible()).toBe(false);

      // 手机展开：草稿保留；桌面展开状态不受影响。
      await mobileCapsule.getByTestId("v4-collapsed-interaction-expand").click();
      await mobileDialog.waitFor({ state: "visible", timeout: 30000 });
      await mobileInput.waitFor({ state: "visible", timeout: 15000 });
      expect(await mobileInput.inputValue()).toBe(mobileAnswer);
      expect(await desktopInput.isDisplayed()).toBe(true);
      expect(await desktopInput.getValue()).toBe(desktopDraft);

      // 手机提交答案：双端清除阻塞交互，桌面保留但未提交的草稿不进入模型请求。
      await mobileInput.focus();
      await mobileInput.press("Enter");
      await waitForUpstreamRequest(
        { includes: [mobileAnswer, CONVERGE_TOOL_MARKER] },
        "手机端提交的 AskUserQuestion 答案没有进入下一次模型请求",
        60000,
      );

      await waitForDesktopNoInteraction("手机提交后桌面端胶囊与弹窗没有清除");
      await waitForMobileNoInteraction(mobile.page, "手机提交后手机端胶囊与弹窗没有清除");
      await waitForV4AssistantMessageContaining("upstream-e2e-ok", 60000);
      await mobileSessionPane(mobile.page, taskId)
        .getByText("upstream-e2e-ok", { exact: false })
        .first()
        .waitFor({ timeout: 60000 });
      await waitForV4ConversationState(
        (snapshot) => snapshot.sessionId === sessionId && snapshot.state === "idle",
        "手机提交后桌面会话没有收口",
        60000,
      );

      const toolResult = await waitForUpstreamToolResult(CONVERGE_TOOL_CALL_ID);
      expect(toolResult.isError).toBe(false);
      expect(toolResult.content).toContain(mobileAnswer);
      expect(toolResult.content).not.toContain(desktopDraft);

      const finalEvidence = await getUpstreamRequestEvidence({ includes: [mobileAnswer] });
      const matchedFinal = finalEvidence.find(
        (evidence) => evidence.fixtureId === CONVERGE_FINAL_FIXTURE_ID,
      );
      expect(matchedFinal).toBeDefined();
      expect(matchedFinal?.status).toBe("complete");
      expect(matchedFinal?.statusCode).toBe(200);
      expect(matchedFinal?.responseTextPreview).toContain("upstream-e2e-ok");

      const finalEvents = await waitForAgentSessionEventCounts(
        sessionId,
        (counts) => (counts.permission_resolved ?? 0) === 1 && (counts.turn_complete ?? 0) >= 1,
        "手机提交后运行记录没有唯一 permission_resolved 与 turn_complete",
      );
      expect(finalEvents.permission_requested ?? 0).toBeGreaterThanOrEqual(1);
      expect(finalEvents.permission_resolved).toBe(1);
      expect(finalEvents.turn_complete ?? 0).toBeGreaterThanOrEqual(1);
      expect(finalEvents.tool_call_result ?? 0).toBeGreaterThanOrEqual(1);
      expect(await countUpstreamRequests({ includes: [CONVERGE_PROMPT_MARKER] })).toBe(2);
      expect(await countUpstreamRequests({ includes: [desktopDraft] })).toBe(0);
      expect(await countUpstreamRequests({ includes: [mobileAnswer] })).toBe(1);
      expect(mobile.pageErrors).toEqual([]);
    } catch (error) {
      if (mobile) {
        await mobile.page
          .screenshot({ path: resolve(artifactDir, "ASK-DUAL-END-01-failure.png") })
          .catch(() => undefined);
      }
      throw error;
    } finally {
      await mobile?.chrome.close().catch(() => undefined);
    }
  });

  it("桌面与手机并发提交同一 AskUserQuestion 只产生一次权威结果且双端清除", async function () {
    this.timeout(180000);
    const runId = Date.now();
    const desktopAnswer = `${CONCURRENT_ANSWER_PREFIX}_DESKTOP_${runId}`;
    const mobileAnswer = `${CONCURRENT_ANSWER_PREFIX}_MOBILE_${runId}`;
    const prompt = [
      `${CONCURRENT_PROMPT_MARKER}_${runId}: Trigger the AskUserQuestion tool exactly once.`,
      `${CONCURRENT_TOOL_MARKER}: ask one question before continuing.`,
      `${CONCURRENT_QUESTION_MARKER}: include this marker in the question text.`,
      "Both clients will submit their own answer at the same time.",
      "After the user answers, continue with a brief acknowledgement.",
    ].join(" ");

    await startNewV4Draft();
    await sendV4Prompt(prompt);
    await waitForDesktopElicitationDialogContaining(CONCURRENT_QUESTION_MARKER);

    const waitingState = await getV4ConversationState();
    const sessionId = waitingState.sessionId;
    const taskId = waitingState.taskId;
    if (!sessionId || !taskId) {
      throw new Error(`AskUserQuestion 等待态缺少会话 ID: ${JSON.stringify(waitingState)}`);
    }
    await waitForAgentSessionEventCounts(
      sessionId,
      (counts) => (counts.permission_requested ?? 0) >= 1,
      "并发决议用例没有记录 permission_requested 运行事件",
    );
    expect(await countUpstreamRequests({ includes: [CONCURRENT_PROMPT_MARKER] })).toBe(1);

    let mobile: PairedMobile | undefined;
    try {
      mobile = await openPairedMobile({
        taskId,
        questionMarker: CONCURRENT_QUESTION_MARKER,
        caseMarker: "ASK-DUAL-END-02",
        phase: "concurrent-pairing",
      });
      const mobileInput = mobile.page.locator('[data-elicitation-dialog-body="true"] textarea');
      const desktopInput = await desktopElicitationTextarea();

      await desktopInput.click();
      await desktopInput.setValue(desktopAnswer);
      await browser.waitUntil(async () => (await desktopInput.getValue()) === desktopAnswer, {
        timeout: 10000,
        timeoutMsg: "并发决议用例桌面端草稿没有写入输入框",
      });
      await mobileInput.waitFor({ state: "visible", timeout: 15000 });
      await mobileInput.fill(mobileAnswer);
      expect(await mobileInput.inputValue()).toBe(mobileAnswer);

      // 两端在同一时刻提交各自答案：只有一端成为权威结果，另一端按幂等语义收口。
      await Promise.all([
        clickDesktopPrimaryAction(),
        mobile.page.evaluate(() => {
          const footer = document.querySelector<HTMLElement>(
            '[data-elicitation-dialog-footer="true"]',
          );
          const buttons = footer?.querySelectorAll<HTMLButtonElement>("button");
          const primary = buttons?.[buttons.length - 1];
          if (!primary) throw new Error("mobile primary submit button missing");
          primary.click();
        }),
      ]);

      await waitForUpstreamRequest(
        {
          includes: [CONCURRENT_TOOL_MARKER, CONCURRENT_ANSWER_PREFIX],
        },
        "并发提交后没有进入下一次模型请求",
        60000,
      );
      await waitForDesktopNoInteraction("并发提交后桌面端胶囊与弹窗没有清除");
      await waitForMobileNoInteraction(mobile.page, "并发提交后手机端胶囊与弹窗没有清除");
      await waitForV4AssistantMessageContaining("upstream-e2e-ok", 60000);
      await mobileSessionPane(mobile.page, taskId)
        .getByText("upstream-e2e-ok", { exact: false })
        .first()
        .waitFor({ timeout: 60000 });

      const toolResult = await waitForUpstreamToolResult(CONCURRENT_TOOL_CALL_ID);
      expect(toolResult.isError).toBe(false);
      const desktopWon = toolResult.content.includes(desktopAnswer);
      const mobileWon = toolResult.content.includes(mobileAnswer);
      expect(desktopWon !== mobileWon).toBe(true);

      const finalEvidence = await getUpstreamRequestEvidence({
        includes: [CONCURRENT_ANSWER_PREFIX],
      });
      expect(finalEvidence).toHaveLength(1);
      expect(finalEvidence[0]?.fixtureId).toBe(CONCURRENT_FINAL_FIXTURE_ID);
      expect(finalEvidence[0]?.status).toBe("complete");
      expect(finalEvidence[0]?.statusCode).toBe(200);
      expect(finalEvidence[0]?.responseTextPreview).toContain("upstream-e2e-ok");

      const finalEvents = await waitForAgentSessionEventCounts(
        sessionId,
        (counts) => (counts.permission_resolved ?? 0) === 1 && (counts.turn_complete ?? 0) >= 1,
        "并发提交后运行记录没有唯一 permission_resolved 与 turn_complete",
      );
      expect(finalEvents.permission_requested ?? 0).toBeGreaterThanOrEqual(1);
      expect(finalEvents.permission_resolved).toBe(1);
      expect(finalEvents.turn_complete ?? 0).toBeGreaterThanOrEqual(1);
      expect(finalEvents.tool_call_result ?? 0).toBeGreaterThanOrEqual(1);
      expect(await countUpstreamRequests({ includes: [CONCURRENT_PROMPT_MARKER] })).toBe(2);
      const desktopAnswerRequests = await countUpstreamRequests({ includes: [desktopAnswer] });
      const mobileAnswerRequests = await countUpstreamRequests({ includes: [mobileAnswer] });
      expect(desktopAnswerRequests + mobileAnswerRequests).toBe(1);
      await waitForAgentSessionLogEvent(
        sessionId,
        ALREADY_RESOLVED_EVENT,
        1,
        "并发提交后没有记录幂等重复决议（interaction_already_resolved）",
        15000,
      );
      expect(
        await countAgentSessionLogEvents(sessionId, ALREADY_RESOLVED_EVENT),
      ).toBeGreaterThanOrEqual(1);
      expect(mobile.pageErrors).toEqual([]);
    } catch (error) {
      if (mobile) {
        await mobile.page
          .screenshot({ path: resolve(artifactDir, "ASK-DUAL-END-02-failure.png") })
          .catch(() => undefined);
      }
      throw error;
    } finally {
      await mobile?.chrome.close().catch(() => undefined);
    }
  });
});

interface PairedMobile {
  chrome: Browser;
  page: Page;
  pageErrors: string[];
}

async function openPairedMobile(options: {
  taskId: string;
  questionMarker: string;
  caseMarker: string;
  phase: string;
}): Promise<PairedMobile> {
  const endpoint = process.env.ZCODE_WEB_REMOTE_CONTROL_URL;
  if (!endpoint) {
    throw new Error(
      `${options.caseMarker}: 缺少 loopback 手机 Web 远控夹具（ZCODE_WEB_REMOTE_CONTROL_URL）`,
    );
  }
  await mkdir(artifactDir, { recursive: true });
  const pairingUrl = await obtainUnreadPairingUrl(new URL(endpoint).origin);
  const chrome = await chromium.launch({
    ...e2eMobileBrowserLaunchOptions(),
    headless: true,
  });
  const pageErrors: string[] = [];
  try {
    const context = await chrome.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      locale: "zh-CN",
    });
    await seedMobileFixtureLogin(context);
    const page = await context.newPage();
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await openMobilePairingPage(page, pairingUrl, {
      artifactDir,
      caseMarker: options.caseMarker,
      phase: options.phase,
      readySelector: '[data-testid="sidebar"], [data-mobile-page="chat"]',
    });
    await showMobileTaskHome(page);
    for (const toggle of await page.getByTestId("virtual-project-toggle").all()) {
      if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
    }
    await page.getByTestId(testId(TID_TASK_ITEM, options.taskId)).first().click();
    await mobileSessionPane(page, options.taskId).waitFor({ timeout: 60000 });
    await mobileDialogLocator(page, options.questionMarker).waitFor({
      state: "visible",
      timeout: 60000,
    });
    return { chrome, page, pageErrors };
  } catch (error) {
    await chrome.close().catch(() => undefined);
    throw error;
  }
}

function mobileSessionPane(page: Page, taskId: string) {
  return page.locator(`[data-testid^="${TID_V4_SESSION_PANE}-"][data-session-id="${taskId}"]`);
}

function mobileDialogLocator(page: Page, questionMarker: string) {
  return page.locator('[data-elicitation-dialog-body="true"]').filter({ hasText: questionMarker });
}

async function desktopElicitationTextarea() {
  const input = await $('[data-elicitation-dialog-body="true"] textarea');
  await input.waitForDisplayed({
    timeout: 30000,
    timeoutMsg: "AskUserQuestion 自定义回答输入框没有出现",
  });
  return input;
}

async function clickDesktopCollapse() {
  const collapseButton = await $('[data-testid="elicitation-collapse-button"]');
  await collapseButton.waitForClickable({
    timeout: 10000,
    timeoutMsg: "AskUserQuestion 收起按钮没有出现或不可点击",
  });
  await collapseButton.click();
}

async function clickDesktopExpand() {
  const expandButton = await $('[data-testid="v4-collapsed-interaction-expand"]');
  await expandButton.waitForClickable({
    timeout: 10000,
    timeoutMsg: "AskUserQuestion 紧凑胶囊展开按钮没有出现或不可点击",
  });
  await expandButton.click();
}

async function clickDesktopPrimaryAction() {
  await browser.execute(() => {
    const footer = document.querySelector<HTMLElement>('[data-elicitation-dialog-footer="true"]');
    const buttons = footer?.querySelectorAll<HTMLButtonElement>("button");
    const primary = buttons?.[buttons.length - 1];
    if (!primary) throw new Error("desktop primary submit button missing");
    primary.click();
  });
}

async function waitForDesktopCapsule(kind: "userInput" | "permission" | "pluginInstall") {
  await browser.waitUntil(
    async () =>
      browser.execute((expectedKind) => {
        const capsule = document.querySelector<HTMLElement>(
          '[data-testid="v4-collapsed-interaction-capsule"]',
        );
        return (
          Boolean(capsule) &&
          capsule!.getClientRects().length > 0 &&
          capsule!.getAttribute("data-interaction-kind") === expectedKind
        );
      }, kind),
    {
      timeout: 10000,
      timeoutMsg: `收起后没有显示 ${kind} 紧凑胶囊`,
    },
  );
}

async function assertCapsuleDraftState(page: Page): Promise<void> {
  const text = (await page.getByTestId("v4-collapsed-interaction-draft-state").innerText()).trim();
  expect(["草稿已保留", "Draft saved"]).toContain(text);
}

async function waitForDesktopNoInteraction(timeoutMsg: string) {
  await browser.waitUntil(
    async () =>
      browser.execute(
        () =>
          !document.querySelector('[data-testid="v4-collapsed-interaction-capsule"]') &&
          !document.querySelector('[data-elicitation-dialog-body="true"]'),
      ),
    { timeout: 30000, timeoutMsg },
  );
}

async function waitForMobileNoInteraction(page: Page, timeoutMsg: string) {
  let latest: Record<string, unknown> = {};
  try {
    await page.waitForFunction(
      () =>
        !document.querySelector('[data-testid="v4-collapsed-interaction-capsule"]') &&
        !document.querySelector('[data-elicitation-dialog-body="true"]'),
      undefined,
      { timeout: 30000 },
    );
  } catch (error) {
    latest = await page
      .evaluate(() => ({
        hasCapsule: Boolean(
          document.querySelector('[data-testid="v4-collapsed-interaction-capsule"]'),
        ),
        hasDialog: Boolean(document.querySelector('[data-elicitation-dialog-body="true"]')),
        bodyText: (document.body?.innerText ?? "").slice(0, 1200),
      }))
      .catch(() => ({}));
    throw new Error(`${timeoutMsg}; latest=${JSON.stringify(latest)}`, { cause: error });
  }
}

async function waitForDesktopElicitationDialogContaining(text: string, timeout = 60000) {
  let latest = "";
  try {
    await browser.waitUntil(
      async () => {
        latest = await browser.execute(() => {
          const normalizeText = (value: string | null | undefined) =>
            (value ?? "").replace(/\u00a0/g, " ").trim();
          return normalizeText(
            document.querySelector<HTMLElement>('[data-elicitation-dialog-body="true"]')?.innerText,
          );
        });
        return latest.includes(text);
      },
      {
        timeout,
        timeoutMsg: `AskUserQuestion 问答卡片没有显示预期内容: ${text}`,
      },
    );
  } catch (error) {
    latest = await browser.execute(() => {
      const normalizeText = (value: string | null | undefined) =>
        (value ?? "").replace(/\u00a0/g, " ").trim();
      return normalizeText(
        document.querySelector<HTMLElement>('[data-elicitation-dialog-body="true"]')?.innerText,
      );
    });
    throw new Error(`AskUserQuestion 问答卡片没有显示预期内容: ${text}; latest=${latest}`, {
      cause: error,
    });
  }
}

async function waitForUpstreamToolResult(toolCallId: string) {
  await browser.waitUntil(
    async () => (await getLatestUpstreamToolResultByToolCallId(toolCallId)) !== null,
    {
      timeout: 15000,
      timeoutMsg: `最终模型请求中没有 ${toolCallId} 的 tool_result`,
    },
  );
  const toolResult = await getLatestUpstreamToolResultByToolCallId(toolCallId);
  if (!toolResult) throw new Error(`最终模型请求中没有 ${toolCallId} 的 tool_result`);
  return toolResult;
}
