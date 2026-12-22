import { TID_CHAT_WORKFLOW_RUN_DIGEST } from "@zcode/shared";
import { clearAppData } from "#e2e/helpers/desktop-app";
import {
  readAgentSessionEventCounts,
  waitForAgentSessionEventCounts,
} from "#e2e/helpers/agent-session-events";
import { readDynamicWorkflowGrayMockStatus } from "#e2e/helpers/dynamic-workflow-gray";
import {
  countUpstreamRequests,
  getLatestUpstreamToolResultByToolCallId,
  getUpstreamRequestToolNames,
  waitForCompletedUpstreamFixtureEvidence,
  waitForUpstreamRequest,
} from "#e2e/helpers/conversation-session-network";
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

// Ticket 02：CreateWorkflow 确认窗收起为胶囊，保留 Refine 修改意见草稿；收起态无工具核对
// 并带入结论作为 Refine 反馈提交（拒绝启动 workflow），确认未起 run 且结果/run 记录唯一收口。
const PROMPT_MARKER = "E2E_CW_VERIFY_PROMPT";
const RUN_NAME = "E2E_CW_VERIFY_RUN";
const TOOL_MARKER = "E2E_CW_VERIFY_TOOL";
const QUESTION_MARKER = "E2E_CW_VERIFY_QUESTION";
const DRAFT_MARKER = "E2E_CW_VERIFY_DRAFT";
const VERIFY_QUESTION_MARKER = "E2E_CW_VERIFY_QUESTION_TEXT";
const CONCLUSION_MARKER = "E2E_CW_VERIFY_CONCLUSION";
const CREATE_TOOL_CALL_ID = "toolu_e2e_cw_verify_create";
const FINAL_FIXTURE_ID = "upstream-collapse-workflow-final";
const WORKFLOW_BLOCK = '[data-workflow-permission-block="true"]';
const REFINE_INPUT = 'textarea[data-permission-feedback-option="workflowRefine"]';
const RUN_DIGEST = `[data-testid^="${TID_CHAT_WORKFLOW_RUN_DIGEST}"]`;
const RUN_LINE = '[data-workflow-run-line="true"]';
const ASK_SIDE_QUESTION_PROMPT_PREFIX =
  "You are answering a quick read-only verification side question about the current conversation.";

describe("CreateWorkflow 确认窗收起与带入核对结论 E2E", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("收起保留 Refine 草稿、无工具核对、带入结论拒绝并阻止 workflow run", async function () {
    this.timeout(240000);
    await prepareV4ConversationE2E();
    expect((await readDynamicWorkflowGrayMockStatus()).scenario).toBe("alwaysOn");
    const runId = Date.now();
    const prompt = [
      `${PROMPT_MARKER}_${runId}: Load the dynamic-workflows Skill and create workflow ${RUN_NAME}.`,
      `${TOOL_MARKER}: require approval before starting the workflow.`,
      `${QUESTION_MARKER}: include this marker in the confirmation prompt.`,
    ].join(" ");
    const draftFeedback = `${DRAFT_MARKER}_${runId} 原始 Refine 草稿`;
    const verifyQuestion = `${VERIFY_QUESTION_MARKER}_${runId} 这个工作流确认窗会执行什么？`;

    await sendV4Prompt(prompt);
    await waitForV4ComposerText("", "CreateWorkflow 用例首发后输入框没有清空");
    await waitForV4PermissionDialogInComposerDock(120000);
    await browser.waitUntil(
      async () =>
        browser.execute(
          (selector: string, expected: string) =>
            document.querySelector<HTMLElement>(selector)?.innerText.includes(expected) ?? false,
          WORKFLOW_BLOCK,
          RUN_NAME,
        ),
      { timeout: 30000, timeoutMsg: `确认窗没有画出工作流 ${RUN_NAME}` },
    );
    const sessionId = (await getV4ConversationState()).sessionId ?? "";
    if (!sessionId) throw new Error("CreateWorkflow 等待态缺少会话 ID");
    const waitingEvents = await waitForAgentSessionEventCounts(
      sessionId,
      (counts) => (counts.permission_requested ?? 0) >= 1,
      "CreateWorkflow 等待态没有记录 permission_requested",
    );
    expect(waitingEvents.permission_resolved ?? 0).toBe(0);
    expect(waitingEvents.turn_complete ?? 0).toBe(0);
    const mainRequestsBefore = await countMainRequests();
    // 主请求：Skill 调用 + 收到 Skill 结果后的 CreateWorkflow 调用。
    expect(mainRequestsBefore).toBe(2);

    const refineInput = await $(REFINE_INPUT);
    await refineInput.waitForDisplayed({
      timeout: 15000,
      timeoutMsg: "确认窗没有 Refine 修改意见输入框",
    });
    await refineInput.setValue(draftFeedback);
    expect(await $('[data-testid="permission-import-verify-conclusion"]').isExisting()).toBe(false);

    const collapseButton = await $('[data-testid="permission-collapse-button"]');
    await collapseButton.waitForClickable({
      timeout: 10000,
      timeoutMsg: "CreateWorkflow 确认窗没有收起按钮",
    });
    await collapseButton.click();
    await waitForWorkflowCapsule();
    await waitForVerifyModeBanner();

    expect(await isWorkflowDockVisible()).toBe(false);
    expect(await $(RUN_DIGEST).isExisting()).toBe(false);
    expect(await $(RUN_LINE).isExisting()).toBe(false);
    expect(await countMainRequests()).toBe(mainRequestsBefore);
    expect(await getLatestUpstreamToolResultByToolCallId(CREATE_TOOL_CALL_ID)).toBeNull();
    const afterCollapseEvents = await readAgentSessionEventCounts(sessionId);
    expect(afterCollapseEvents.permission_resolved ?? 0).toBe(0);
    expect(afterCollapseEvents.turn_complete ?? 0).toBe(0);
    expect((await getV4ConversationState()).stopRequested).toBe(false);

    // 收起态无工具核对快问。
    await setV4ComposerText(verifyQuestion);
    await waitForV4ComposerText(verifyQuestion, "收起工作流确认窗后 Composer 没有写入核对问题");
    await $('[data-testid="v4-composer-send"]').click();
    await waitForUpstreamRequest(
      { includes: [verifyQuestion, ASK_SIDE_QUESTION_PROMPT_PREFIX] },
      "工作流收起态核对快问没有发往无工具旁路",
      60000,
    );
    await waitForV4ComposerText("", "工作流核对快问成功后输入框没有清空");
    expect(
      await getUpstreamRequestToolNames({
        includes: [verifyQuestion, ASK_SIDE_QUESTION_PROMPT_PREFIX],
      }),
    ).toEqual([]);
    const askEvidence = await waitForCompletedUpstreamFixtureEvidence(
      { includes: [verifyQuestion, ASK_SIDE_QUESTION_PROMPT_PREFIX] },
      {
        fixtureId: "upstream-collapse-workflow-side-question",
        timeoutMsg: "工作流核对快问的 fixture 响应未完成",
      },
    );
    expect(askEvidence?.status).toBe("complete");
    expect(askEvidence?.statusCode).toBe(200);
    expect(askEvidence?.responseTextPreview).toContain(CONCLUSION_MARKER);
    const answerNode = await $('[data-testid="v4-verify-mode-answer"]');
    await answerNode.waitForDisplayed({ timeout: 15000, timeoutMsg: "工作流核对结论没有显示" });
    expect(await answerNode.getText()).toContain(CONCLUSION_MARKER);
    expect(await isWorkflowDockVisible()).toBe(false);
    const mainMessages = await getV4Messages();
    expect(mainMessages.some((message) => message.text.includes(verifyQuestion))).toBe(false);
    expect(mainMessages.some((message) => message.text.includes(CONCLUSION_MARKER))).toBe(false);
    expect(await countMainRequests()).toBe(mainRequestsBefore);
    expect(await getLatestUpstreamToolResultByToolCallId(CREATE_TOOL_CALL_ID)).toBeNull();
    expect(await $(RUN_DIGEST).isExisting()).toBe(false);
    expect(await $(RUN_LINE).isExisting()).toBe(false);
    const duringVerifyEvents = await readAgentSessionEventCounts(sessionId);
    expect(duringVerifyEvents.permission_resolved ?? 0).toBe(0);
    expect(duringVerifyEvents.turn_complete ?? 0).toBe(0);

    // 展开恢复 Refine 草稿；带入结论后 Enter 作为 Refine 反馈提交，不起 run。
    await (await $('[data-testid="v4-collapsed-interaction-expand"]')).click();
    await waitForWorkflowCapsuleGone();
    await waitForV4PermissionDialogInComposerDock(30000);
    await browser.waitUntil(async () => (await refineInput.getValue()) === draftFeedback, {
      timeout: 10000,
      timeoutMsg: "CreateWorkflow 确认窗重新展开后 Refine 草稿没有保留",
    });
    const importButton = await $('[data-testid="permission-import-verify-conclusion"]');
    await importButton.waitForDisplayed({
      timeout: 10000,
      timeoutMsg: "CreateWorkflow 窗没有带入核对结论按钮",
    });
    expect(await importButton.getAttribute("title")).toContain(CONCLUSION_MARKER);
    await importButton.click();
    await browser.waitUntil(async () => (await refineInput.getValue()) === CONCLUSION_MARKER, {
      timeout: 10000,
      timeoutMsg: "带入核对结论没有写入 Refine 修改意见",
    });
    await refineInput.click();
    await browser.keys("Enter");

    await waitForUpstreamRequest(
      {
        includes: [
          CONCLUSION_MARKER,
          TOOL_MARKER,
          CREATE_TOOL_CALL_ID,
          "The workflow run was not approved by the user.",
        ],
      },
      "CreateWorkflow Refine 带入结论提交后没有进入主模型请求",
      60000,
    );
    const toolResult = await pollToolResult(
      CREATE_TOOL_CALL_ID,
      "最终主请求缺少 CreateWorkflow 工具结果",
    );
    expect(toolResult.isError).toBe(true);
    expect(toolResult.content).toContain("The workflow run was not approved by the user.");
    expect(toolResult.content).not.toContain(CONCLUSION_MARKER);
    expect(toolResult.content).not.toContain(draftFeedback);

    const revised = await waitForCompletedUpstreamFixtureEvidence(
      { includes: [CONCLUSION_MARKER, CREATE_TOOL_CALL_ID] },
      {
        fixtureId: FINAL_FIXTURE_ID,
        timeoutMsg: "CreateWorkflow Refine 拒绝后的最终主请求 fixture 响应未完成",
      },
    );
    expect(revised).toBeDefined();
    expect(revised?.status).toBe("complete");
    expect(revised?.statusCode).toBe(200);
    expect(revised?.responseTextPreview).toContain("upstream-e2e-ok");
    const finalRequestBody = JSON.stringify(revised?.requestJson);
    const toolResultAt = finalRequestBody.indexOf(`"tool_use_id":"${CREATE_TOOL_CALL_ID}"`);
    expect(toolResultAt).toBeGreaterThanOrEqual(0);
    expect(finalRequestBody.indexOf(CONCLUSION_MARKER)).toBeGreaterThan(toolResultAt);
    expect(finalRequestBody).not.toContain(draftFeedback);
    expect(finalRequestBody).not.toContain(verifyQuestion);

    await waitForV4AssistantMessageContaining("upstream-e2e-ok", 60000);
    await waitForV4ConversationState(
      (snapshot) => snapshot.sessionId === sessionId && snapshot.state === "idle",
      "CreateWorkflow Refine 拒绝后会话没有收口",
      60000,
    );
    const finalEvents = await waitForAgentSessionEventCounts(
      sessionId,
      (counts) => (counts.permission_resolved ?? 0) === 1 && (counts.turn_complete ?? 0) >= 1,
      "CreateWorkflow Refine 拒绝后运行记录没有唯一 permission_resolved 与 turn_complete",
    );
    expect(finalEvents.permission_resolved).toBe(1);
    expect(finalEvents.turn_complete ?? 0).toBeGreaterThanOrEqual(1);
    expect(await countMainRequests()).toBe(mainRequestsBefore + 1);
    expect(await hasV4PermissionDialog()).toBe(false);
    expect(await $('[data-testid="v4-collapsed-interaction-capsule"]').isExisting()).toBe(false);
    expect(await $(RUN_DIGEST).isExisting()).toBe(false);
    expect(await $(RUN_LINE).isExisting()).toBe(false);
  });
});

async function waitForWorkflowCapsule() {
  const capsule = await $('[data-testid="v4-collapsed-interaction-capsule"]');
  await capsule.waitForDisplayed({
    timeout: 10000,
    timeoutMsg: "CreateWorkflow 确认窗收起后没有显示胶囊",
  });
  expect(await capsule.getAttribute("data-interaction-kind")).toBe("permission");
  expect(await $('[data-testid="v4-collapsed-interaction-title"]').getText()).toContain(
    "CreateWorkflow",
  );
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

async function waitForWorkflowCapsuleGone() {
  await browser.waitUntil(
    async () =>
      browser.execute(
        () => !document.querySelector('[data-testid="v4-collapsed-interaction-capsule"]'),
      ),
    { timeout: 10000, timeoutMsg: "CreateWorkflow 确认窗展开后胶囊没有收起" },
  );
}

async function isWorkflowDockVisible() {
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
