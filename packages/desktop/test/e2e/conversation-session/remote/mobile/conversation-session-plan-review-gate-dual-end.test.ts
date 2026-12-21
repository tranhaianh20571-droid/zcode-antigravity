import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { TID_TASK_ITEM, TID_V4_SESSION_PANE, testId } from "@zcode/shared/test-ids";
import {
  readAgentSessionEventCounts,
  waitForAgentSessionEventCounts,
} from "#e2e/helpers/agent-session-events";
import { clearAppData } from "#e2e/helpers/desktop-app";
import { e2eMobileBrowserLaunchOptions } from "#e2e/helpers/e2e-mobile-browser-executable";
import {
  getLatestUpstreamToolResultByToolCallId,
  waitForUpstreamRequest,
} from "#e2e/helpers/conversation-session-network";
import { openMobilePairingPage, seedMobileFixtureLogin } from "#e2e/helpers/mobile-pairing";
import {
  E2E_REPLY_TOKEN,
  getV4ConfigProjection,
  getV4ConversationState,
  prepareV4ConversationE2E,
  sendV4Prompt,
  startNewV4Draft,
  waitForV4AssistantMessageContaining,
  waitForV4ConversationState,
} from "#e2e/helpers/v4-conversation";
import { obtainUnreadPairingUrl, showMobileTaskHome } from "#e2e/helpers/web-remote-unread";

const PROMPT_MARKER = "E2E_PLAN_REVIEW_DUAL";
const ENTER_MARKER = "E2E_PLAN_REVIEW_DUAL_ENTER";
const SPEC_MARKER = "E2E_PLAN_REVIEW_DUAL_SPEC";
const BODY_MARKER = "E2E_PLAN_REVIEW_DUAL_BODY";
const ENTER_TOOL_CALL_ID = "toolu_e2e_plan_review_dual_enter";
const EXIT_TOOL_CALL_ID = "toolu_e2e_plan_review_dual_spec_exit";
const artifactDir = resolve(
  process.env.ZCODE_E2E_ARTIFACT_DIR ?? ".e2e-artifacts/plan-review-dual",
);

describe("Plan Review Gate 双端（desktop-continuous / web-remote-replayable）E2E", () => {
  before(async function () {
    this.timeout(120000);
    await prepareV4ConversationE2E();
  });

  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("桌面与手机展开同一 Spec 审阅卡片，手机收起保留草稿并批准继续后双端收敛", async function () {
    this.timeout(180000);
    const runId = Date.now();
    const desktopFeedback = `${PROMPT_MARKER}_FEEDBACK_${runId}`;
    const mobileFeedback = `${PROMPT_MARKER}_MOBILE_DRAFT_${runId}`;
    const prompt = [
      `${PROMPT_MARKER}_${runId}: enter plan mode and request a staged spec review.`,
      `${ENTER_MARKER}: call EnterPlanMode before drafting.`,
      `${SPEC_MARKER}: call ExitPlanMode with stage="spec" and body ${BODY_MARKER}.`,
    ].join(" ");

    await startNewV4Draft();
    await sendV4Prompt(prompt);
    await waitForUpstreamRequest(
      {
        includes: [PROMPT_MARKER, ENTER_MARKER, SPEC_MARKER],
        excludes: ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
      },
      "plan review dual initial request",
      60_000,
    );
    await browser.waitUntil(
      async () =>
        (await getLatestUpstreamToolResultByToolCallId(ENTER_TOOL_CALL_ID))?.isError === false,
      { timeout: 60_000, timeoutMsg: "plan review dual EnterPlanMode 没有成功执行" },
    );
    await waitForDesktopPlanReviewCard(BODY_MARKER);

    const state = await getV4ConversationState();
    const sessionId = state.sessionId;
    const taskId = state.taskId;
    if (!sessionId || !taskId) {
      throw new Error(`plan review dual 等待态缺少会话 ID: ${JSON.stringify(state)}`);
    }
    const eventsBefore = await waitForAgentSessionEventCounts(
      sessionId,
      (counts) => (counts.permission_requested ?? 0) >= 1,
      "plan review dual 等待态没有记录 permission_requested",
    );
    expect(eventsBefore.permission_resolved ?? 0).toBe(0);
    expect(eventsBefore.turn_complete ?? 0).toBe(0);
    expect((await getV4ConfigProjection()).planEnabled).toBe(true);

    let mobile: PairedMobile | undefined;
    try {
      mobile = await openPairedMobile(taskId, "PLAN-REVIEW-DUAL-01", "pairing");
      const mobileDialog = mobile.page
        .locator('[data-elicitation-dialog-body="true"]')
        .filter({ hasText: BODY_MARKER });
      const mobileCapsule = mobile.page.getByTestId("v4-collapsed-interaction-capsule");
      await mobileDialog.waitFor({ state: "visible", timeout: 30_000 });

      // 桌面写入反馈并收起：仅影响本端视图，手机仍展开且草稿独立。
      const desktopInput = await $('[data-testid="plan-review-feedback"]');
      await desktopInput.waitForDisplayed({ timeout: 15_000 });
      await desktopInput.click();
      await desktopInput.setValue(desktopFeedback);
      await browser.waitUntil(async () => (await desktopInput.getValue()) === desktopFeedback, {
        timeout: 10_000,
        timeoutMsg: "Plan review 桌面反馈草稿没有写入",
      });
      await clickDesktopCollapse();
      await waitForDesktopCapsule("userInput");
      expect(await desktopInput.isDisplayed()).toBe(false);
      expect(await mobileDialog.isVisible()).toBe(true);
      expect(await mobileCapsule.count()).toBe(0);

      // 手机写入自己的反馈并收起；桌面胶囊保持，运行记录仍无决议。
      const mobileInput = mobile.page.locator('[data-testid="plan-review-feedback"]');
      await mobileInput.waitFor({ state: "visible", timeout: 15_000 });
      expect(await mobileInput.inputValue()).toBe("");
      await mobileInput.fill(mobileFeedback);
      await mobile.page.getByTestId("elicitation-collapse-button").click();
      await mobileCapsule.waitFor({ state: "visible", timeout: 15_000 });
      expect(await mobileCapsule.getAttribute("data-interaction-kind")).toBe("userInput");
      await assertMobileCapsuleDraftState(mobile.page);
      expect(await mobileDialog.isVisible()).toBe(false);
      await waitForDesktopCapsule("userInput");
      const beforeResolution = await readAgentSessionEventCounts(sessionId);
      expect(beforeResolution.permission_resolved ?? 0).toBe(0);

      // 手机展开恢复自己的草稿，点击阶段按钮批准继续；桌面与手机随 snapshot 清除。
      await mobile.page.getByTestId("v4-collapsed-interaction-expand").click();
      await mobileDialog.waitFor({ state: "visible", timeout: 15_000 });
      await browser.waitUntil(async () => (await mobileInput.inputValue()) === mobileFeedback, {
        timeout: 10_000,
        timeoutMsg: "手机重新展开后 Plan review 反馈草稿没有保留",
      });
      await mobile.page.getByTestId("plan-review-action-approveContinue").click();

      await waitForDesktopNoInteraction("手机批准后桌面胶囊与审阅卡片没有清除");
      await waitForMobileNoInteraction(mobile.page, "手机批准后审阅卡片没有清除");
      expect((await getV4ConfigProjection()).planEnabled).toBe(true);
      await waitForUpstreamRequest(
        {
          includes: [EXIT_TOOL_CALL_ID, BODY_MARKER, "User approved the spec review"],
          excludes: ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
        },
        "plan review dual spec continue request",
        60_000,
      );
      await waitForV4AssistantMessageContaining(E2E_REPLY_TOKEN);
      await waitForV4ConversationState(
        (snapshot) => snapshot.sessionId === sessionId && snapshot.state === "idle",
        "plan review dual 批准继续后没有收口",
        60_000,
      );
      const finalEvents = await waitForAgentSessionEventCounts(
        sessionId,
        (counts) => (counts.permission_resolved ?? 0) === 1 && (counts.turn_complete ?? 0) >= 1,
        "plan review dual 没有记录唯一 permission_resolved 与 turn_complete",
      );
      expect(finalEvents.permission_requested ?? 0).toBeGreaterThanOrEqual(1);
      expect(finalEvents.permission_resolved).toBe(1);
      expect(mobile.pageErrors).toEqual([]);
    } catch (error) {
      if (mobile) {
        await mobile.page
          .screenshot({ path: resolve(artifactDir, "PLAN-REVIEW-DUAL-failure.png") })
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

async function openPairedMobile(
  taskId: string,
  caseMarker: string,
  phase: string,
): Promise<PairedMobile> {
  const endpoint = process.env.ZCODE_WEB_REMOTE_CONTROL_URL;
  if (!endpoint) {
    throw new Error(
      `${caseMarker}: 缺少 loopback 手机 Web 远控夹具（ZCODE_WEB_REMOTE_CONTROL_URL）`,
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
      caseMarker,
      phase,
      readySelector: '[data-testid="sidebar"], [data-mobile-page="chat"]',
    });
    await showMobileTaskHome(page);
    for (const toggle of await page.getByTestId("virtual-project-toggle").all()) {
      if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
    }
    await page.getByTestId(testId(TID_TASK_ITEM, taskId)).first().click();
    await page
      .locator(`[data-testid^="${TID_V4_SESSION_PANE}-"][data-session-id="${taskId}"]`)
      .waitFor({ timeout: 60_000 });
    return { chrome, page, pageErrors };
  } catch (error) {
    await chrome.close().catch(() => undefined);
    throw error;
  }
}

async function waitForDesktopPlanReviewCard(planMarker: string) {
  await browser.waitUntil(
    async () =>
      browser.execute((marker) => {
        const stage = document.querySelector<HTMLElement>('[data-testid="plan-review-stage"]');
        const body = document.querySelector<HTMLElement>('[data-testid="plan-review-plan-body"]');
        return Boolean(
          stage &&
          stage.innerText.trim().toLowerCase().includes("spec") &&
          body?.innerText.includes(marker),
        );
      }, planMarker),
    {
      timeout: 60_000,
      timeoutMsg: `桌面未显示包含 ${planMarker} 的 Plan review 卡片`,
    },
  );
}

async function clickDesktopCollapse() {
  const collapseButton = await $('[data-testid="elicitation-collapse-button"]');
  await collapseButton.waitForClickable({
    timeout: 10_000,
    timeoutMsg: "Plan review 收起按钮没有出现或不可点击",
  });
  await collapseButton.click();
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
      timeout: 10_000,
      timeoutMsg: `收起后没有显示 ${kind} 紧凑胶囊`,
    },
  );
}

async function assertMobileCapsuleDraftState(page: Page) {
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
    { timeout: 30_000, timeoutMsg },
  );
}

async function waitForMobileNoInteraction(page: Page, timeoutMsg: string) {
  try {
    await page.waitForFunction(
      () =>
        !document.querySelector('[data-testid="v4-collapsed-interaction-capsule"]') &&
        !document.querySelector('[data-elicitation-dialog-body="true"]'),
      undefined,
      { timeout: 30_000 },
    );
  } catch (error) {
    throw new Error(timeoutMsg, { cause: error });
  }
}
