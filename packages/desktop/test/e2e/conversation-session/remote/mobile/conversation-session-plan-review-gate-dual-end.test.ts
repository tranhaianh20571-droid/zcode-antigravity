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
import { waitForUpstreamRequest } from "#e2e/helpers/conversation-session-network";
import { assertNonBlockingPlanCard, waitForPlanCard } from "#e2e/helpers/plan-presentation";
import { openMobilePairingPage, seedMobileFixtureLogin } from "#e2e/helpers/mobile-pairing";
import {
  E2E_REPLY_TOKEN,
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
const EXIT_TOOL_CALL_ID = "toolu_e2e_plan_review_dual_spec_exit";
const artifactDir = resolve(
  process.env.ZCODE_E2E_ARTIFACT_DIR ?? ".e2e-artifacts/plan-review-dual",
);

describe("方案展示卡片双端（desktop-continuous / web-remote-replayable）E2E", () => {
  before(async function () {
    this.timeout(120000);
    await prepareV4ConversationE2E();
  });

  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("桌面与手机都渲染默认展开的非阻塞 Spec 卡片，无待审批交互，自然回复后双端收敛", async function () {
    this.timeout(180000);
    const runId = Date.now();
    const prompt = [
      `${PROMPT_MARKER}_${runId}: present a spec deliverable.`,
      `${ENTER_MARKER}: retired mode entry probe.`,
      `${SPEC_MARKER}: call ExitPlanMode with stage="spec" and body ${BODY_MARKER}.`,
    ].join(" ");

    await startNewV4Draft();
    await sendV4Prompt(prompt);
    await waitForUpstreamRequest(
      {
        includes: [PROMPT_MARKER, ENTER_MARKER, SPEC_MARKER],
        excludes: ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
      },
      "plan presentation dual initial request",
      60_000,
    );

    const desktopCard = await waitForPlanCard({ label: "Spec", bodyIncludes: BODY_MARKER });
    assertNonBlockingPlanCard(desktopCard);
    expect(desktopCard.collapsed).toBe(false);

    const state = await getV4ConversationState();
    const sessionId = state.sessionId;
    const taskId = state.taskId;
    if (!sessionId || !taskId) {
      throw new Error(`plan presentation dual 用例缺少会话 ID: ${JSON.stringify(state)}`);
    }
    await waitForV4ConversationState(
      (snapshot) =>
        snapshot.sessionId === sessionId && snapshot.state === "idle" && snapshot.queueCount === 0,
      "plan presentation dual 展示后本轮没有结束",
      30_000,
    );
    const eventsAfterDisplay = await waitForAgentSessionEventCounts(
      sessionId,
      (counts) => (counts.turn_complete ?? 0) >= 1,
      "plan presentation dual 展示后没有记录 turn_complete",
    );
    expect(eventsAfterDisplay.permission_requested ?? 0).toBe(0);
    expect(eventsAfterDisplay.permission_resolved ?? 0).toBe(0);

    let mobile: PairedMobile | undefined;
    try {
      mobile = await openPairedMobile(taskId, "PLAN-REVIEW-DUAL-01", "pairing");
      const mobileCard = mobile.page
        .locator('[data-testid="plan-card"]')
        .filter({ hasText: BODY_MARKER });
      await mobileCard.waitFor({ state: "visible", timeout: 30_000 });
      expect(await mobileCard.getAttribute("data-plan-card-collapsed")).toBe("false");
      expect(await mobileCard.locator('[data-testid="plan-card-label"]').innerText()).toContain(
        "Spec",
      );
      expect(await mobile.page.getByTestId("v4-collapsed-interaction-capsule").count()).toBe(0);
      expect(await mobile.page.locator('[data-elicitation-dialog-body="true"]').count()).toBe(0);

      // 桌面自然回复驱动下一轮；双端随 continuous / replayable 更新同一会话。
      await sendV4Prompt(`dual-followup-${runId}: looks good, proceed.`);
      await waitForUpstreamRequest(
        {
          includes: [EXIT_TOOL_CALL_ID, BODY_MARKER],
          excludes: ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
        },
        "plan presentation dual follow-up request",
        60_000,
      );
      await waitForV4AssistantMessageContaining(E2E_REPLY_TOKEN);
      await mobile.page
        .getByText(E2E_REPLY_TOKEN)
        .first()
        .waitFor({ state: "visible", timeout: 60_000 });
      await waitForV4ConversationState(
        (snapshot) =>
          snapshot.sessionId === sessionId &&
          snapshot.state === "idle" &&
          snapshot.queueCount === 0,
        "plan presentation dual 自然回复后没有收口",
        60_000,
      );
      const finalEvents = await waitForAgentSessionEventCounts(
        sessionId,
        (counts) => (counts.turn_complete ?? 0) >= 2,
        "plan presentation dual 未记录第二轮 turn_complete",
      );
      expect(finalEvents.permission_requested ?? 0).toBe(0);
      expect(finalEvents.permission_resolved ?? 0).toBe(0);
      expect((await readAgentSessionEventCounts(sessionId)).permission_requested ?? 0).toBe(0);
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
