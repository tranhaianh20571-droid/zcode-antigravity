import { access, mkdir, rm } from "node:fs/promises";
import { clearAppData } from "#e2e/helpers/desktop-app";
import {
  readAgentSessionEventCounts,
  waitForAgentSessionEventCounts,
} from "#e2e/helpers/agent-session-events";
import {
  countUpstreamRequests,
  getLatestUpstreamToolResultByToolCallId,
  getUpstreamRequestEvidence,
  getUpstreamRequestToolNames,
  waitForCompletedUpstreamFixtureEvidence,
  waitForUpstreamRequest,
} from "#e2e/helpers/conversation-session-network";
import { resolveE2ERuntimePath } from "#e2e/helpers/e2e-runtime-paths";
import {
  getV4ConversationState,
  getV4Messages,
  hasV4PermissionDialog,
  prepareV4ConversationE2E,
  sendV4Prompt,
  setV4ComposerText,
  waitForV4AssistantMessageContaining,
  waitForV4ComposerText,
  waitForV4ConversationState,
  waitForV4PermissionDialogInComposerDock,
} from "#e2e/helpers/v4-conversation";

// Ticket 02：普通权限确认窗收起为胶囊后保留拒绝反馈草稿，收起态无工具核对并带入结论，
// 重新展开后拒绝该工具调用，确认未执行写文件且结果/run 记录唯一收口。
const CASE_DIR = "conversation-session-collapsed-permission-verify";
const TARGET_DIR = resolveE2ERuntimePath(CASE_DIR);
const TARGET_FILE = resolveE2ERuntimePath(CASE_DIR, "deny-output.txt");
const PROMPT_MARKER = "E2E_PERMISSION_VERIFY_PROMPT";
const TOOL_MARKER = "E2E_PERMISSION_VERIFY_TOOL";
const DRAFT_MARKER = "E2E_PERMISSION_VERIFY_DRAFT";
const VERIFY_QUESTION_MARKER = "E2E_PERMISSION_VERIFY_QUESTION";
const CONCLUSION_MARKER = "E2E_PERMISSION_VERIFY_CONCLUSION";
const TOOL_CALL_ID = "toolu_e2e_permission_verify";
const FINAL_FIXTURE_ID = "upstream-collapse-permission-final";
const ASK_SIDE_QUESTION_PROMPT_PREFIX =
  "You are answering a quick read-only verification side question about the current conversation.";

describe("普通权限确认窗收起与带入核对结论 E2E", () => {
  let sessionId = "";

  before(async () => {
    await rm(TARGET_DIR, { recursive: true, force: true });
    await mkdir(TARGET_DIR, { recursive: true });
  });

  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
    await rm(TARGET_DIR, { recursive: true, force: true });
  });

  it("收起保留拒绝反馈草稿、无工具核对、带入结论拒绝并阻止写文件", async function () {
    this.timeout(180000);
    await prepareV4ConversationE2E();
    const runId = Date.now();
    const prompt = [
      `${PROMPT_MARKER}_${runId}: Use the Write tool once to create the marker file.`,
      `${TOOL_MARKER}: require permission before writing.`,
    ].join(" ");
    const draftFeedback = `${DRAFT_MARKER}_${runId} 原始拒绝草稿`;
    const verifyQuestion = `${VERIFY_QUESTION_MARKER}_${runId} 这次写入是否必须先审批？`;

    await sendV4Prompt(prompt);
    await waitForV4ComposerText("", "Write 权限用例首发后输入框没有清空");
    const dockState = await waitForV4PermissionDialogInComposerDock(60000);
    expect(dockState.inDock).toBe(true);
    expect(dockState.composerHidden).toBe(true);
    sessionId = (await getV4ConversationState()).sessionId ?? "";
    if (!sessionId) throw new Error("权限等待态缺少会话 ID");
    const waitingEvents = await waitForAgentSessionEventCounts(
      sessionId,
      (counts) => (counts.permission_requested ?? 0) >= 1,
      "普通权限等待态没有记录 permission_requested",
    );
    expect(waitingEvents.permission_resolved ?? 0).toBe(0);
    expect(waitingEvents.turn_complete ?? 0).toBe(0);
    const mainRequestsBefore = await countMainRequests();
    expect(mainRequestsBefore).toBe(1);

    const feedbackInput = await $("[data-permission-feedback-option]");
    await feedbackInput.waitForDisplayed({
      timeout: 15000,
      timeoutMsg: "权限确认窗没有拒绝反馈输入框",
    });
    await feedbackInput.setValue(draftFeedback);
    expect(await $('[data-testid="permission-import-verify-conclusion"]').isExisting()).toBe(false);

    const collapseButton = await $('[data-testid="permission-collapse-button"]');
    await collapseButton.waitForClickable({ timeout: 10000, timeoutMsg: "权限确认窗没有收起按钮" });
    await collapseButton.click();
    await waitForPermissionCapsule();
    await waitForVerifyModeBanner();

    // 收起不批准也不拒绝：工具未执行、无 tool_result、无 run 决议。
    expect(await isPermissionDockVisible()).toBe(false);
    expect(await fileExists(TARGET_FILE)).toBe(false);
    expect(await countMainRequests()).toBe(mainRequestsBefore);
    expect(await getLatestUpstreamToolResultByToolCallId(TOOL_CALL_ID)).toBeNull();
    const afterCollapseEvents = await readAgentSessionEventCounts(sessionId);
    expect(afterCollapseEvents.permission_resolved ?? 0).toBe(0);
    expect(afterCollapseEvents.turn_complete ?? 0).toBe(0);
    expect((await getV4ConversationState()).stopRequested).toBe(false);

    // 收起态核对快问走 askSideQuestion 无工具请求。
    await setV4ComposerText(verifyQuestion);
    await waitForV4ComposerText(verifyQuestion, "收起权限窗后 Composer 没有写入核对问题");
    await $('[data-testid="v4-composer-send"]').click();
    await waitForUpstreamRequest(
      { includes: [verifyQuestion, ASK_SIDE_QUESTION_PROMPT_PREFIX] },
      "权限收起态核对快问没有发往无工具旁路",
      60000,
    );
    await waitForV4ComposerText("", "权限核对快问成功后输入框没有清空");
    expect(
      await getUpstreamRequestToolNames({
        includes: [verifyQuestion, ASK_SIDE_QUESTION_PROMPT_PREFIX],
      }),
    ).toEqual([]);
    const askEvidence = await waitForCompletedUpstreamFixtureEvidence(
      { includes: [verifyQuestion, ASK_SIDE_QUESTION_PROMPT_PREFIX] },
      {
        fixtureId: "upstream-collapse-permission-side-question",
        timeoutMsg: "权限核对快问的 fixture 响应未完成",
      },
    );
    expect(askEvidence?.status).toBe("complete");
    expect(askEvidence?.statusCode).toBe(200);
    expect(askEvidence?.responseTextPreview).toContain(CONCLUSION_MARKER);
    const answerNode = await $('[data-testid="v4-verify-mode-answer"]');
    await answerNode.waitForDisplayed({ timeout: 15000, timeoutMsg: "权限核对结论没有显示" });
    expect(await answerNode.getText()).toContain(CONCLUSION_MARKER);
    expect(await isPermissionDockVisible()).toBe(false);
    const mainMessages = await getV4Messages();
    expect(mainMessages.some((message) => message.text.includes(verifyQuestion))).toBe(false);
    expect(mainMessages.some((message) => message.text.includes(CONCLUSION_MARKER))).toBe(false);
    expect(await countMainRequests()).toBe(mainRequestsBefore);
    expect(await getLatestUpstreamToolResultByToolCallId(TOOL_CALL_ID)).toBeNull();
    expect(await fileExists(TARGET_FILE)).toBe(false);

    // 展开恢复权限窗与草稿；带入结论写入反馈输入，不执行 Write。
    await (await $('[data-testid="v4-collapsed-interaction-expand"]')).click();
    await waitForPermissionCapsuleGone();
    await waitForV4PermissionDialogInComposerDock(30000);
    await browser.waitUntil(async () => (await feedbackInput.getValue()) === draftFeedback, {
      timeout: 10000,
      timeoutMsg: "权限确认窗重新展开后拒绝反馈草稿没有保留",
    });
    const importButton = await $('[data-testid="permission-import-verify-conclusion"]');
    await importButton.waitForDisplayed({
      timeout: 10000,
      timeoutMsg: "权限窗没有带入核对结论按钮",
    });
    expect(await importButton.getAttribute("title")).toContain(CONCLUSION_MARKER);
    await importButton.click();
    await browser.waitUntil(async () => (await feedbackInput.getValue()) === CONCLUSION_MARKER, {
      timeout: 10000,
      timeoutMsg: "带入核对结论没有写入权限拒绝反馈输入",
    });
    await feedbackInput.click();
    await browser.keys("Enter");

    await waitForUpstreamRequest(
      {
        includes: [
          CONCLUSION_MARKER,
          TOOL_MARKER,
          TOOL_CALL_ID,
          "The user doesn't want to proceed with this tool use",
          "To tell you how to proceed, the user said:",
        ],
      },
      "权限窗带入结论拒绝后没有进入主模型请求",
      60000,
    );
    const toolResult = await pollToolResult(TOOL_CALL_ID, "最终主请求缺少权限拒绝 tool_result");
    expect(toolResult.isError).toBe(true);
    expect(toolResult.content).toContain("The user doesn't want to proceed with this tool use");
    expect(toolResult.content).toContain("To tell you how to proceed, the user said:");
    expect(toolResult.content).toContain(CONCLUSION_MARKER);
    expect(toolResult.content).not.toContain(draftFeedback);
    expect(await fileExists(TARGET_FILE)).toBe(false);

    await waitForV4AssistantMessageContaining("upstream-e2e-ok", 60000);
    await waitForV4ConversationState(
      (snapshot) => snapshot.sessionId === sessionId && snapshot.state === "idle",
      "权限拒绝后会话没有收口",
      60000,
    );
    const finalEvidence = (
      await getUpstreamRequestEvidence({
        includes: [CONCLUSION_MARKER, TOOL_MARKER, TOOL_CALL_ID],
      })
    ).find((item) => item.fixtureId === FINAL_FIXTURE_ID);
    expect(finalEvidence).toBeDefined();
    expect(finalEvidence?.status).toBe("complete");
    expect(finalEvidence?.statusCode).toBe(200);
    expect(finalEvidence?.responseTextPreview).toContain("upstream-e2e-ok");
    const finalEvents = await waitForAgentSessionEventCounts(
      sessionId,
      (counts) => (counts.permission_resolved ?? 0) === 1 && (counts.turn_complete ?? 0) >= 1,
      "权限拒绝后运行记录没有唯一 permission_resolved 与 turn_complete",
    );
    expect(finalEvents.permission_resolved).toBe(1);
    expect(finalEvents.turn_complete ?? 0).toBeGreaterThanOrEqual(1);
    expect(finalEvents.tool_batch_complete ?? 0).toBeGreaterThanOrEqual(1);
    expect(await countMainRequests()).toBe(mainRequestsBefore + 1);
    expect(await hasV4PermissionDialog()).toBe(false);
    expect(await $('[data-testid="v4-collapsed-interaction-capsule"]').isExisting()).toBe(false);
    expect(await fileExists(TARGET_FILE)).toBe(false);
  });
});

async function waitForPermissionCapsule() {
  const capsule = await $('[data-testid="v4-collapsed-interaction-capsule"]');
  await capsule.waitForDisplayed({ timeout: 10000, timeoutMsg: "权限窗收起后没有显示胶囊" });
  expect(await capsule.getAttribute("data-interaction-kind")).toBe("permission");
  expect(await $('[data-testid="v4-collapsed-interaction-title"]').getText()).toContain("Write");
  const draftStateText = (
    await $('[data-testid="v4-collapsed-interaction-draft-state"]').getText()
  ).trim();
  expect(["草稿已保留", "Draft saved"]).toContain(draftStateText);
}

async function waitForVerifyModeBanner() {
  // 05c R3：默认收起态只在输入框 placeholder 显示核对轻提示，不再常驻空提示横条。
  await browser.waitUntil(
    async () =>
      browser.execute(() => {
        const composer = document.querySelector<HTMLElement>('[data-testid="v4-composer"]');
        const input = document.querySelector<HTMLElement>('[data-testid="v4-composer-input"]');
        if (!composer || !input) return false;
        const style = getComputedStyle(composer);
        const placeholder = input.getAttribute("aria-placeholder") ?? "";
        return (
          style.display !== "none" &&
          composer.getAttribute("aria-hidden") !== "true" &&
          /核对提问模式（不打断挂起项）|Verification question mode/u.test(placeholder) &&
          !document.querySelector('[data-testid="v4-verify-mode-banner"]')
        );
      }),
    { timeout: 10000, timeoutMsg: "收起后 Composer 没有解锁或 placeholder 未显示核对轻提示" },
  );
}

async function waitForPermissionCapsuleGone() {
  await browser.waitUntil(
    async () =>
      browser.execute(
        () => !document.querySelector('[data-testid="v4-collapsed-interaction-capsule"]'),
      ),
    { timeout: 10000, timeoutMsg: "权限窗展开后胶囊没有收起" },
  );
}

async function isPermissionDockVisible() {
  return browser.execute(() => {
    const listbox = document.querySelector<HTMLElement>(
      '[data-v4-composer-dock="true"] [role="listbox"]',
    );
    return Boolean(listbox && listbox.offsetParent !== null);
  });
}

async function pollToolResult(toolCallId: string, timeoutMsg: string) {
  let result = await getLatestUpstreamToolResultByToolCallId(toolCallId);
  if (!result) {
    await browser.waitUntil(
      async () => {
        result = await getLatestUpstreamToolResultByToolCallId(toolCallId);
        return result !== null;
      },
      { timeout: 15000, timeoutMsg },
    );
  }
  if (!result) throw new Error(timeoutMsg);
  return result;
}

async function countMainRequests() {
  return countUpstreamRequests({
    includes: [PROMPT_MARKER],
    excludes: [ASK_SIDE_QUESTION_PROMPT_PREFIX],
  });
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
