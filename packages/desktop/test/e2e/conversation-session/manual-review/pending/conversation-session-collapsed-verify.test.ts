import { clearAppData } from "#e2e/helpers/desktop-app";
import {
  readAgentSessionEventCounts,
  waitForAgentSessionEventCounts,
} from "#e2e/helpers/agent-session-events";
import {
  countUpstreamRequests,
  expectNoUpstreamRequestForTextWithin,
  getLatestUpstreamToolResultByToolCallId,
  getUpstreamRequestEvidence,
  getUpstreamRequestToolNames,
  waitForCompletedUpstreamFixtureEvidence,
  waitForUpstreamRequest,
} from "#e2e/helpers/conversation-session-network";
import { waitForToolCallBlockByToolName } from "#e2e/helpers/conversation-session-tool";
import { TID_V4_SESSION_PANE } from "@zcode/shared/test-ids";
import {
  clickV4Send,
  getV4ComposerText,
  getV4ConversationState,
  getV4Messages,
  getV4PaneSnapshot,
  prepareV4ConversationE2E,
  sendV4Prompt,
  setV4ComposerText,
  startNewV4Draft,
  waitForV4AssistantMessageContaining,
  waitForV4ComposerText,
  waitForV4ConversationState,
  waitForV4UserMessageContaining,
} from "#e2e/helpers/v4-conversation";

// Ticket 02：阻塞交互收起为胶囊后的只读核对旁路（无工具快问带入结论、/side 只读查仓、
// 关闭核对开关仍可收起/保稿/恢复审批）。全部走真实 Electron → Host → CLI 与离线合成回放。
const PROMPT_MARKER = "E2E_COLLAPSE_VERIFY_PROMPT";
const TOOL_MARKER = "E2E_COLLAPSE_VERIFY_TOOL";
const QUESTION_MARKER = "E2E_COLLAPSE_VERIFY_QUESTION";
const DRAFT_ANSWER_MARKER = "E2E_COLLAPSE_VERIFY_ANSWER";
const VERIFY_QUESTION_MARKER = "E2E_COLLAPSE_VERIFY_QUESTION_TEXT";
const VERIFY_CONCLUSION_MARKER = "E2E_COLLAPSE_VERIFY_CONCLUSION";
const ASK_SIDE_QUESTION_PROMPT_PREFIX =
  "You are answering a quick read-only verification side question about the current conversation.";
const TOOL_CALL_ID = "toolu_e2e_collapse_verify";
const ASK_FIXTURE_ID = "upstream-collapse-verify-side-question";
const FINAL_FIXTURE_ID = "upstream-collapse-verify-final";

const SIDE_PROMPT_MARKER = "E2E_COLLAPSE_VERIFY_SIDE_PROMPT";
const SIDE_TOOL_MARKER = "E2E_COLLAPSE_VERIFY_SIDE_TOOL";
const SIDE_QUESTION_MARKER = "E2E_COLLAPSE_VERIFY_SIDE_QUESTION";
const SIDE_ANSWER_MARKER = "E2E_COLLAPSE_VERIFY_SIDE_ANSWER";
const SIDE_COMMAND_MARKER = "E2E_COLLAPSE_VERIFY_SIDE_COMMAND";
const SIDE_TOOL_CALL_ID = "toolu_e2e_collapse_verify_side";
const SIDE_FIXTURE_ID = "upstream-collapse-verify-side-child";
const SIDE_FINAL_FIXTURE_ID = "upstream-collapse-verify-side-final";
const READ_ONLY_SIDE_TOOLS = [
  "Read",
  "Grep",
  "Glob",
  "Bash",
  "WebFetch",
  "WebSearch",
  "TodoRead",
] as const;
const WRITE_OR_ESCALATION_TOOLS = [
  "Write",
  "Edit",
  "ApplyPatch",
  "Agent",
  "Task",
  "CreateWorkflow",
  "AskUserQuestion",
  "TodoWrite",
] as const;

const OFF_PROMPT_MARKER = "E2E_COLLAPSE_VERIFY_OFF_PROMPT";
const OFF_TOOL_MARKER = "E2E_COLLAPSE_VERIFY_OFF_TOOL";
const OFF_QUESTION_MARKER = "E2E_COLLAPSE_VERIFY_OFF_QUESTION";
const OFF_DRAFT_MARKER = "E2E_COLLAPSE_VERIFY_OFF_DRAFT";
const OFF_TOOL_CALL_ID = "toolu_e2e_collapse_verify_off";
const OFF_FINAL_FIXTURE_ID = "upstream-collapse-verify-off-final";
const OFF_BLOCKED_VERIFY_QUESTION = "核对开关关闭时不应发送的核对问题";
const OFF_BLOCKED_SIDE_QUERY = "核对开关关闭时不应创建的只读辅助对话";
const READ_ONLY_VERIFY_STORAGE_KEY = "zcode-read-only-verify-enabled";

interface SelectionSidePane {
  childSessionId: string;
  paneTestId: string;
  tabId: string;
}

describe("折叠阻塞交互的只读核对旁路 E2E", () => {
  after(async () => {
    await browser.execute(
      (key: string) => localStorage.setItem(key, "true"),
      READ_ONLY_VERIFY_STORAGE_KEY,
    );
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("收起态无工具快问只回填结论，重新展开带入后主会话提交结论", async function () {
    this.timeout(180000);
    await prepareV4ConversationE2E();

    const runId = Date.now();
    const prompt = [
      `${PROMPT_MARKER}_${runId}: Trigger the AskUserQuestion tool exactly once.`,
      `${TOOL_MARKER}: wait for the user answer.`,
      `${QUESTION_MARKER}: include this marker in the question text.`,
      "After the answer is submitted, continue with a brief acknowledgement.",
    ].join(" ");
    const draftAnswer = `${DRAFT_ANSWER_MARKER}_${runId}`;
    const verifyQuestion = `${VERIFY_QUESTION_MARKER}_${runId} 这个挂起问题是什么？`;
    // 离线 fixture 静态返回固定结论，不带运行期 runId；UI 带入与主请求断言均用同一个常量。
    const conclusionMarker = VERIFY_CONCLUSION_MARKER;

    await sendV4Prompt(prompt);
    await waitForV4ComposerText("", "AskUserQuestion 首发后输入框没有清空");
    await waitForV4UserMessageContaining(`${PROMPT_MARKER}_${runId}`);
    await waitForToolCallBlockByToolName("AskUserQuestion", 60000);
    await waitForElicitationDialogContaining(QUESTION_MARKER);

    const waitingState = await getV4ConversationState();
    const sessionId = waitingState.sessionId;
    if (!sessionId)
      throw new Error(`AskUserQuestion 等待态缺少会话 ID: ${JSON.stringify(waitingState)}`);
    const eventsBeforeCollapse = await waitForAgentSessionEventCounts(
      sessionId,
      (counts) => (counts.permission_requested ?? 0) >= 1,
      "AskUserQuestion 等待态没有记录 permission_requested 运行事件",
    );
    expect(eventsBeforeCollapse.permission_resolved ?? 0).toBe(0);
    expect(eventsBeforeCollapse.turn_complete ?? 0).toBe(0);
    const mainRequestsBeforeCollapse = await countUpstreamRequests({ includes: [PROMPT_MARKER] });
    expect(mainRequestsBeforeCollapse).toBe(1);

    const input = await $('[data-elicitation-dialog-body="true"] textarea');
    await input.waitForDisplayed({
      timeout: 30000,
      timeoutMsg: "AskUserQuestion 自定义回答输入框没有出现",
    });
    await input.click();
    await input.setValue(draftAnswer);
    await browser.waitUntil(async () => (await input.getValue()) === draftAnswer, {
      timeout: 10000,
      timeoutMsg: "AskUserQuestion 自定义回答草稿没有写入输入框",
    });
    await (await $('[data-testid="elicitation-collapse-button"]')).click();
    await waitForCapsule("userInput", QUESTION_MARKER, true);
    await waitForVerifyModeBanner(false);
    expect(await input.isDisplayed()).toBe(false);

    // 收起只折叠本地视图：不解决挂起项，也不新增主模型请求。
    const afterCollapse = await readAgentSessionEventCounts(sessionId);
    expect(afterCollapse.permission_resolved ?? 0).toBe(0);
    expect(afterCollapse.turn_complete ?? 0).toBe(0);
    expect(await countUpstreamRequests({ includes: [PROMPT_MARKER] })).toBe(
      mainRequestsBeforeCollapse,
    );
    expect((await getV4ConversationState()).stopRequested).toBe(false);

    // 无工具快问：只走 askSideQuestion 旁路，不产生 tool_result，不写入主对话历史。
    await setV4ComposerText(verifyQuestion);
    await waitForV4ComposerText(verifyQuestion, "核对提问模式下 Composer 没有写入核对问题");
    await clickV4Send();
    await waitForUpstreamRequest(
      { includes: [verifyQuestion, "quick read-only verification side question"] },
      "收起态核对快问没有发往无工具旁路请求",
      60000,
    );
    await waitForV4ComposerText("", "核对快问发送成功后输入框没有清空");
    const askToolNames = await getUpstreamRequestToolNames({
      includes: [verifyQuestion, "quick read-only verification side question"],
    });
    expect(askToolNames).toEqual([]);
    const askEvidence = await waitForCompletedUpstreamFixtureEvidence(
      { includes: [verifyQuestion, "quick read-only verification side question"] },
      { fixtureId: ASK_FIXTURE_ID, timeoutMsg: "收起态核对快问的 fixture 响应未完成" },
    );
    expect(askEvidence.fixtureId).toBe(ASK_FIXTURE_ID);
    expect(askEvidence.status).toBe("complete");
    expect(askEvidence.statusCode).toBe(200);
    expect(askEvidence.responseTextPreview).toContain(conclusionMarker);
    expect(
      await countUpstreamRequests({
        includes: [PROMPT_MARKER],
        excludes: [ASK_SIDE_QUESTION_PROMPT_PREFIX],
      }),
    ).toBe(mainRequestsBeforeCollapse);
    expect(await getLatestUpstreamToolResultByToolCallId(TOOL_CALL_ID)).toBeNull();
    // 旁路提问与结论只存在于核对提示条/本地缓存，不写入主对话消息历史。
    const mainMessagesDuringVerify = await getV4Messages();
    expect(mainMessagesDuringVerify.length).toBeGreaterThan(0);
    expect(mainMessagesDuringVerify.some((message) => message.text.includes(verifyQuestion))).toBe(
      false,
    );
    expect(
      mainMessagesDuringVerify.some((message) => message.text.includes(conclusionMarker)),
    ).toBe(false);
    const answerNode = await $('[data-testid="v4-verify-mode-answer"]');
    await answerNode.waitForDisplayed({
      timeout: 15000,
      timeoutMsg: "核对结论没有显示在核对提示条",
    });
    expect(await answerNode.getText()).toContain(conclusionMarker);
    const duringVerify = await readAgentSessionEventCounts(sessionId);
    expect(duringVerify.permission_resolved ?? 0).toBe(0);
    expect(duringVerify.turn_complete ?? 0).toBe(0);
    expect(await capsuleVisible()).toBe(true);

    // 展开保留草稿；带入结论按钮只在结论存在时出现，并把结论写入自定义回答。
    await (await $('[data-testid="v4-collapsed-interaction-expand"]')).click();
    await waitForCapsuleGone();
    await input.waitForDisplayed({
      timeout: 30000,
      timeoutMsg: "AskUserQuestion 重新展开后弹窗没有恢复",
    });
    await browser.waitUntil(async () => (await input.getValue()) === draftAnswer, {
      timeout: 10000,
      timeoutMsg: "AskUserQuestion 重新展开后原草稿没有保留",
    });
    const importButton = await $('[data-testid="elicitation-import-verify-conclusion"]');
    await importButton.waitForDisplayed({
      timeout: 10000,
      timeoutMsg: "提问弹窗没有带入核对结论按钮",
    });
    expect(await importButton.getAttribute("title")).toContain(conclusionMarker);
    expect(await importButton.getText()).toMatch(/带入核对结论|Use verification conclusion/u);
    await importButton.click();
    await browser.waitUntil(async () => (await input.getValue()) === conclusionMarker, {
      timeout: 10000,
      timeoutMsg: "带入核对结论没有写入 AskUserQuestion 自定义回答",
    });

    // 提交带入后的结论：tool_result 只含带入结论，未带入旧草稿和旁路提问不污染主请求。
    await input.click();
    await browser.keys("Enter");
    await waitForUpstreamRequest(
      { includes: [conclusionMarker, TOOL_MARKER, TOOL_CALL_ID] },
      "AskUserQuestion 带入结论提交后没有进入主模型请求",
      60000,
    );
    const toolResult = await pollToolResult(
      TOOL_CALL_ID,
      "最终主模型请求中没有 AskUserQuestion tool_result",
    );
    expect(toolResult.isError).toBe(false);
    expect(toolResult.content).toContain(conclusionMarker);
    expect(toolResult.content).not.toContain(draftAnswer);
    expect(toolResult.content).not.toContain(verifyQuestion);
    await waitForV4AssistantMessageContaining("upstream-e2e-ok", 60000);
    await waitForV4ConversationState(
      (snapshot) => snapshot.sessionId === sessionId && snapshot.state === "idle",
      "AskUserQuestion 提交结论后会话没有收口",
      60000,
    );
    const finalEvidence = (
      await getUpstreamRequestEvidence({
        includes: [conclusionMarker, TOOL_MARKER, TOOL_CALL_ID],
      })
    ).find((evidence) => evidence.fixtureId === FINAL_FIXTURE_ID);
    expect(finalEvidence).toBeDefined();
    expect(finalEvidence?.status).toBe("complete");
    expect(finalEvidence?.statusCode).toBe(200);
    expect(finalEvidence?.responseTextPreview).toContain("upstream-e2e-ok");
    const finalRequestText = JSON.stringify(
      (await getUpstreamRequestEvidence({ includes: [conclusionMarker, TOOL_CALL_ID] }))[0]
        ?.requestJson,
    );
    expect(finalRequestText).not.toContain(verifyQuestion);
    expect(finalRequestText).not.toContain(draftAnswer);
    const finalEvents = await waitForAgentSessionEventCounts(
      sessionId,
      (counts) => (counts.permission_resolved ?? 0) === 1 && (counts.turn_complete ?? 0) >= 1,
      "AskUserQuestion 提交后运行记录没有唯一 permission_resolved 与 turn_complete",
    );
    expect(finalEvents.permission_resolved).toBe(1);
    expect(finalEvents.turn_complete ?? 0).toBeGreaterThanOrEqual(1);
    expect(finalEvents.tool_call_result ?? 0).toBeGreaterThanOrEqual(1);
    expect(
      await countUpstreamRequests({
        includes: [PROMPT_MARKER],
        excludes: [ASK_SIDE_QUESTION_PROMPT_PREFIX],
      }),
    ).toBe(mainRequestsBeforeCollapse + 1);
    await waitForBlockingUiCleared();
  });

  it("/side 收起态创建只读核对 child，工具面仅含只读白名单且不污染主会话", async function () {
    this.timeout(180000);
    await prepareV4ConversationE2E();
    await startNewV4Draft();
    await startSessionAndWaitPending({
      prompt: [
        `${SIDE_PROMPT_MARKER}_${Date.now()}: Trigger the AskUserQuestion tool exactly once.`,
        `${SIDE_TOOL_MARKER}: wait for the user answer.`,
        `${SIDE_QUESTION_MARKER}: include this marker in the question text.`,
      ].join(" "),
      questionMarker: SIDE_QUESTION_MARKER,
      draftAnswer: `${SIDE_ANSWER_MARKER}_${Date.now()}`,
    });
    const sessionId = (await getV4ConversationState()).sessionId!;
    const mainRequestsBefore = await countMainSidePromptRequests();
    expect(mainRequestsBefore).toBe(1);
    const sideCommand = `/side ${SIDE_COMMAND_MARKER} 只读核对挂起问题`;
    await setV4ComposerText(sideCommand);
    await waitForV4ComposerText(sideCommand, "收起态 Composer 没有写入 /side 查仓命令");
    await clickV4Send();
    await waitForV4ComposerText("", "/side 只读核对发送后输入框没有清空");

    const beforePanes: SelectionSidePane[] = [];
    const sidePane = await waitForNewSelectionSidePane(beforePanes);
    await waitForSelectionSidePaneContaining(sidePane.paneTestId, SIDE_COMMAND_MARKER);
    await waitForSelectionSidePaneContaining(sidePane.paneTestId, "upstream-e2e-ok");
    await waitForUpstreamRequest(
      { includes: [SIDE_COMMAND_MARKER] },
      "/side 只读核对 child 没有发出模型请求",
      60000,
    );
    const sideEvidence = await waitForCompletedUpstreamFixtureEvidence(
      { includes: [SIDE_COMMAND_MARKER] },
      { fixtureId: SIDE_FIXTURE_ID, timeoutMsg: "只读 /side child 的 fixture 响应未完成" },
    );
    expect(sideEvidence).toBeDefined();
    expect(sideEvidence?.status).toBe("complete");
    expect(sideEvidence?.statusCode).toBe(200);
    expect(sideEvidence?.responseTextPreview).toContain("upstream-e2e-ok");

    const toolNames = await getUpstreamRequestToolNames({ includes: [SIDE_COMMAND_MARKER] });
    expect(toolNames.length).toBeGreaterThan(0);
    const allowed = new Set<string>(READ_ONLY_SIDE_TOOLS);
    expect(toolNames.filter((name) => !allowed.has(name))).toEqual([]);
    // 只读查仓工具面必须至少提供一组核心读工具；按注册面存在与否断言，避免强绑条件工具。
    expect(toolNames.some((name) => ["Read", "Grep", "Glob", "Bash"].includes(name))).toBe(true);
    expect(
      toolNames.filter((name) => (WRITE_OR_ESCALATION_TOOLS as readonly string[]).includes(name)),
    ).toEqual([]);
    expect(toolNames).not.toContain("TodoWrite");
    expect(toolNames).not.toContain("AskUserQuestion");

    const mainSnapshot = await getV4PaneSnapshot();
    expect(mainSnapshot.timelineText).not.toContain(sideCommand);
    expect(mainSnapshot.timelineText).not.toContain(SIDE_COMMAND_MARKER);
    expect(
      await countUpstreamRequests({
        includes: [SIDE_PROMPT_MARKER],
        excludes: [SIDE_COMMAND_MARKER],
      }),
    ).toBe(mainRequestsBefore);
    expect(await getLatestUpstreamToolResultByToolCallId(SIDE_TOOL_CALL_ID)).toBeNull();
    const eventsDuringSide = await readAgentSessionEventCounts(sessionId);
    expect(eventsDuringSide.permission_resolved ?? 0).toBe(0);
    expect(eventsDuringSide.turn_complete ?? 0).toBe(0);
    expect((await getV4ConversationState()).stopRequested).toBe(false);

    // 回到主 pane 展开并提交草稿，验证只读 child 不抢占主交互收口。
    const capsule = await $('[data-testid="v4-collapsed-interaction-capsule"]');
    await capsule.waitForDisplayed({
      timeout: 10000,
      timeoutMsg: "只读侧问期间主胶囊没有保持显示",
    });
    await (await $('[data-testid="v4-collapsed-interaction-expand"]')).click();
    await waitForCapsuleGone();
    const input = await $('[data-elicitation-dialog-body="true"] textarea');
    await input.waitForDisplayed({
      timeout: 30000,
      timeoutMsg: "/side 核对后主 AskUserQuestion 弹窗没有恢复",
    });
    await input.click();
    await browser.keys("Enter");
    await waitForUpstreamRequest(
      { includes: [SIDE_ANSWER_MARKER, SIDE_TOOL_MARKER, SIDE_TOOL_CALL_ID] },
      "只读 /side 后主草稿提交没有进入主模型请求",
      60000,
    );
    await waitForV4AssistantMessageContaining("upstream-e2e-ok", 60000);
    await waitForV4ConversationState(
      (snapshot) => snapshot.sessionId === sessionId && snapshot.state === "idle",
      "只读 /side 后主会话没有收口",
      60000,
    );
    const finalEvidence = (
      await getUpstreamRequestEvidence({
        includes: [SIDE_ANSWER_MARKER, SIDE_TOOL_MARKER, SIDE_TOOL_CALL_ID],
      })
    ).find((item) => item.fixtureId === SIDE_FINAL_FIXTURE_ID);
    expect(finalEvidence?.status).toBe("complete");
    expect(finalEvidence?.statusCode).toBe(200);
    expect(finalEvidence?.responseTextPreview).toContain("upstream-e2e-ok");
    const finalRequestText = JSON.stringify(
      (await getUpstreamRequestEvidence({ includes: [SIDE_ANSWER_MARKER, SIDE_TOOL_CALL_ID] }))[0]
        ?.requestJson,
    );
    expect(finalRequestText).not.toContain(SIDE_COMMAND_MARKER);
    const finalEvents = await waitForAgentSessionEventCounts(
      sessionId,
      (counts) => (counts.permission_resolved ?? 0) === 1 && (counts.turn_complete ?? 0) >= 1,
      "只读 /side 后主 AskUserQuestion 没有唯一 permission_resolved 与 turn_complete",
    );
    expect(finalEvents.permission_resolved).toBe(1);
    expect(
      await countUpstreamRequests({
        includes: [SIDE_PROMPT_MARKER],
        excludes: [SIDE_COMMAND_MARKER],
      }),
    ).toBe(mainRequestsBefore + 1);
    await waitForBlockingUiCleared();
  });

  it("关闭核对开关后仍可收起、保留草稿、阻止核对发送并恢复审批", async function () {
    this.timeout(180000);
    await browser.execute(
      (key: string) => localStorage.setItem(key, "false"),
      READ_ONLY_VERIFY_STORAGE_KEY,
    );
    try {
      await browser.refresh();
      await prepareV4ConversationE2E();
      await startNewV4Draft();
      const runId = Date.now();
      const prompt = [
        `${OFF_PROMPT_MARKER}_${runId}: Trigger the AskUserQuestion tool exactly once.`,
        `${OFF_TOOL_MARKER}: wait for the user answer.`,
        `${OFF_QUESTION_MARKER}: include this marker in the question text.`,
      ].join(" ");
      const draftAnswer = `${OFF_DRAFT_MARKER}_${runId}`;
      await sendV4Prompt(prompt);
      await waitForV4ComposerText("", "关闭核对开关后 AskUserQuestion 首发没有清空输入框");
      await waitForToolCallBlockByToolName("AskUserQuestion", 60000);
      await waitForElicitationDialogContaining(OFF_QUESTION_MARKER);
      const sessionId = (await getV4ConversationState()).sessionId;
      if (!sessionId) throw new Error("关闭核对开关用例缺少会话 ID");
      const waitingEvents = await waitForAgentSessionEventCounts(
        sessionId,
        (counts) => (counts.permission_requested ?? 0) >= 1,
        "关闭核对开关用例没有记录 permission_requested",
      );
      expect(waitingEvents.permission_resolved ?? 0).toBe(0);
      const mainRequestsBefore = await countUpstreamRequests({ includes: [OFF_PROMPT_MARKER] });
      expect(mainRequestsBefore).toBe(1);

      const input = await $('[data-elicitation-dialog-body="true"] textarea');
      await input.waitForDisplayed({
        timeout: 30000,
        timeoutMsg: "关闭核对开关后提问弹窗没有显示",
      });
      await input.click();
      await input.setValue(draftAnswer);
      await (await $('[data-testid="elicitation-collapse-button"]')).click();
      await waitForCapsule("userInput", OFF_QUESTION_MARKER, true);
      const banner = await waitForVerifyModeBanner(true);
      expect(await banner?.getAttribute("data-verify-send-disabled")).toBe("true");
      const disabledHint = await $('[data-testid="v4-verify-mode-disabled"]');
      await disabledHint.waitForDisplayed({
        timeout: 10000,
        timeoutMsg: "关闭核对开关后没有显示禁用提示",
      });
      expect(await disabledHint.getText()).toMatch(
        /核对提问已关闭|Verification questions (are|is) off/u,
      );

      // 关闭后发送按钮禁用，输入保留在草稿且不会发出任何上游请求。
      await setV4ComposerText(OFF_BLOCKED_VERIFY_QUESTION);
      await waitForV4ComposerText(
        OFF_BLOCKED_VERIFY_QUESTION,
        "关闭核对开关后 Composer 没有写入文本",
      );
      await waitForComposerSendDisabled();
      await pressComposerEnter();
      await waitForComposerTextTrimmed(
        OFF_BLOCKED_VERIFY_QUESTION,
        "关闭核对开关后按 Enter 不应清空草稿",
      );
      await expectNoUpstreamRequestForTextWithin(OFF_BLOCKED_VERIFY_QUESTION, 800);
      expect(await countUpstreamRequests({ includes: [OFF_PROMPT_MARKER] })).toBe(
        mainRequestsBefore,
      );
      const afterBlockedVerify = await readAgentSessionEventCounts(sessionId);
      expect(afterBlockedVerify.permission_resolved ?? 0).toBe(0);
      expect(afterBlockedVerify.turn_complete ?? 0).toBe(0);

      // 关闭后 /side 同样被阻止，不创建辅助对话 pane。
      const sideCommand = `/side ${OFF_BLOCKED_SIDE_QUERY}`;
      await setV4ComposerText(sideCommand);
      await waitForV4ComposerText(sideCommand, "关闭核对开关后 Composer 没有写入被拦截的 /side");
      await waitForComposerSendDisabled();
      await pressComposerEnter();
      await waitForComposerTextTrimmed(sideCommand, "关闭核对开关后 /side 不应发送");
      await expectNoUpstreamRequestForTextWithin(OFF_BLOCKED_SIDE_QUERY, 800);
      expect(await readSelectionSidePanes()).toEqual([]);

      // 关闭开关不影响展开：原草稿保留、无带入结论按钮、恢复审批后提交成功收口。
      await (await $('[data-testid="v4-collapsed-interaction-expand"]')).click();
      await waitForCapsuleGone();
      await input.waitForDisplayed({
        timeout: 30000,
        timeoutMsg: "关闭核对开关后提问弹窗不能重新展开",
      });
      await browser.waitUntil(async () => (await input.getValue()) === draftAnswer, {
        timeout: 10000,
        timeoutMsg: "关闭核对开关后重新展开没有保留原草稿",
      });
      expect(await $('[data-testid="elicitation-import-verify-conclusion"]').isExisting()).toBe(
        false,
      );
      await input.click();
      await browser.keys("Enter");
      await waitForUpstreamRequest(
        { includes: [draftAnswer, OFF_TOOL_MARKER, OFF_TOOL_CALL_ID] },
        "关闭核对开关后恢复审批提交没有进入主模型请求",
        60000,
      );
      const toolResult = await pollToolResult(
        OFF_TOOL_CALL_ID,
        "关闭核对开关后主请求缺少 tool_result",
      );
      expect(toolResult.isError).toBe(false);
      expect(toolResult.content).toContain(draftAnswer);
      await waitForV4AssistantMessageContaining("upstream-e2e-ok", 60000);
      await waitForV4ConversationState(
        (snapshot) => snapshot.sessionId === sessionId && snapshot.state === "idle",
        "关闭核对开关后恢复审批没有收口",
        60000,
      );
      const finalEvidence = (
        await getUpstreamRequestEvidence({
          includes: [draftAnswer, OFF_TOOL_MARKER, OFF_TOOL_CALL_ID],
        })
      ).find((item) => item.fixtureId === OFF_FINAL_FIXTURE_ID);
      expect(finalEvidence?.status).toBe("complete");
      expect(finalEvidence?.statusCode).toBe(200);
      const finalEvents = await waitForAgentSessionEventCounts(
        sessionId,
        (counts) => (counts.permission_resolved ?? 0) === 1 && (counts.turn_complete ?? 0) >= 1,
        "关闭核对开关后恢复审批没有唯一 permission_resolved 与 turn_complete",
      );
      expect(finalEvents.permission_resolved).toBe(1);
      expect(await countUpstreamRequests({ includes: [OFF_BLOCKED_VERIFY_QUESTION] })).toBe(0);
      expect(await countUpstreamRequests({ includes: [OFF_BLOCKED_SIDE_QUERY] })).toBe(0);
      await waitForBlockingUiCleared();
    } finally {
      await browser.execute(
        (key: string) => localStorage.setItem(key, "true"),
        READ_ONLY_VERIFY_STORAGE_KEY,
      );
    }
  });
});

async function startSessionAndWaitPending(options: {
  prompt: string;
  questionMarker: string;
  draftAnswer: string;
}) {
  await sendV4Prompt(options.prompt);
  await waitForV4ComposerText("", "AskUserQuestion 首发后输入框没有清空");
  await waitForToolCallBlockByToolName("AskUserQuestion", 60000);
  await waitForElicitationDialogContaining(options.questionMarker);
  const input = await $('[data-elicitation-dialog-body="true"] textarea');
  await input.waitForDisplayed({
    timeout: 30000,
    timeoutMsg: "AskUserQuestion 自定义回答输入框没有出现",
  });
  await input.click();
  await input.setValue(options.draftAnswer);
  await browser.waitUntil(async () => (await input.getValue()) === options.draftAnswer, {
    timeout: 10000,
    timeoutMsg: "AskUserQuestion 自定义回答草稿没有写入输入框",
  });
  await (await $('[data-testid="elicitation-collapse-button"]')).click();
  await waitForCapsule("userInput", options.questionMarker, true);
  await waitForVerifyModeBanner(false);
}

async function waitForElicitationDialogContaining(text: string, timeout = 60000) {
  let latest = "";
  try {
    await browser.waitUntil(
      async () => {
        latest = await getElicitationDialogText();
        return latest.includes(text);
      },
      { timeout, timeoutMsg: `AskUserQuestion 问答卡片没有显示预期内容: ${text}` },
    );
  } catch (error) {
    latest = await getElicitationDialogText();
    throw new Error(`AskUserQuestion 问答卡片没有显示预期内容: ${text}; latest=${latest}`, {
      cause: error,
    });
  }
}

function getElicitationDialogText() {
  return browser.execute(() => {
    const normalizeText = (value: string | null | undefined) =>
      (value ?? "").replace(/\u00a0/g, " ").trim();
    return normalizeText(
      document.querySelector<HTMLElement>('[data-elicitation-dialog-body="true"]')?.innerText,
    );
  });
}

async function waitForCapsule(kind: string, expectedTitlePart: string, hasDraft: boolean) {
  const capsule = await $('[data-testid="v4-collapsed-interaction-capsule"]');
  await capsule.waitForDisplayed({ timeout: 10000, timeoutMsg: "收起后没有显示紧凑胶囊" });
  expect(await capsule.getAttribute("data-interaction-kind")).toBe(kind);
  expect(await $('[data-testid="v4-collapsed-interaction-title"]').getText()).toContain(
    expectedTitlePart,
  );
  const draftStateText = (
    await $('[data-testid="v4-collapsed-interaction-draft-state"]').getText()
  ).trim();
  if (hasDraft) {
    expect(["草稿已保留", "Draft saved"]).toContain(draftStateText);
  } else {
    expect(["等待回答", "Awaiting answer", "等待批准", "Awaiting approval"]).toContain(
      draftStateText,
    );
  }
}

async function capsuleVisible() {
  return browser.execute(() =>
    Boolean(document.querySelector('[data-testid="v4-collapsed-interaction-capsule"]')),
  );
}

async function waitForCapsuleGone() {
  await browser.waitUntil(
    async () =>
      browser.execute(
        () => !document.querySelector('[data-testid="v4-collapsed-interaction-capsule"]'),
      ),
    { timeout: 10000, timeoutMsg: "重新展开后紧凑胶囊没有收起" },
  );
}

async function waitForVerifyModeBanner(sendDisabled: boolean) {
  if (!sendDisabled) {
    // 默认收起态：核对提示只在输入框 placeholder 轻提示，不再常驻空提示横条。
    await browser.waitUntil(
      async () =>
        browser.execute(() => {
          const composer = document.querySelector<HTMLElement>('[data-testid="v4-composer"]');
          const input = document.querySelector<HTMLElement>('[data-testid="v4-composer-input"]');
          if (!composer || !input) return false;
          const style = getComputedStyle(composer);
          const placeholder = input.getAttribute("aria-placeholder") ?? "";
          const hasHint = /核对提问模式（不打断挂起项）|Verification question mode/u.test(
            placeholder,
          );
          const banner = document.querySelector('[data-testid="v4-verify-mode-banner"]');
          return (
            style.display !== "none" &&
            composer.getAttribute("aria-hidden") !== "true" &&
            hasHint &&
            !banner
          );
        }),
      {
        timeout: 10000,
        timeoutMsg: "收起后 Composer 没有解锁或 placeholder 未显示核对轻提示",
      },
    );
    return null;
  }
  const banner = await $('[data-testid="v4-verify-mode-banner"]');
  await banner.waitForDisplayed({ timeout: 10000, timeoutMsg: "关闭核对后没有显示紧凑禁用状态" });
  await browser.waitUntil(
    async () =>
      browser.execute(() => {
        const composer = document.querySelector<HTMLElement>('[data-testid="v4-composer"]');
        const target = document.querySelector<HTMLElement>('[data-testid="v4-verify-mode-banner"]');
        if (!composer || !target) return false;
        const style = getComputedStyle(composer);
        return (
          style.display !== "none" &&
          composer.getAttribute("aria-hidden") !== "true" &&
          target.getAttribute("data-verify-send-disabled") === "true"
        );
      }),
    {
      timeout: 10000,
      timeoutMsg: "收起后 Composer 与核对禁用状态没有解锁",
    },
  );
  return banner;
}

async function waitForComposerSendDisabled() {
  await browser.waitUntil(
    async () =>
      browser.execute(() => {
        const button = document.querySelector<HTMLButtonElement>(
          '[data-testid="v4-composer-send"]',
        );
        return Boolean(button?.disabled);
      }),
    { timeout: 10000, timeoutMsg: "关闭核对开关后发送按钮没有禁用" },
  );
}

async function pressComposerEnter() {
  await $('[data-testid="v4-composer-input"]').click();
  await browser.keys("Enter");
}

async function waitForComposerTextTrimmed(expected: string, timeoutMsg: string) {
  await browser.waitUntil(async () => (await getV4ComposerText())?.trim() === expected, {
    timeout: 10000,
    timeoutMsg,
  });
}

async function countMainSidePromptRequests() {
  return countUpstreamRequests({
    includes: [SIDE_PROMPT_MARKER],
    excludes: [SIDE_COMMAND_MARKER],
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

async function waitForBlockingUiCleared() {
  await browser.waitUntil(
    async () =>
      browser.execute(
        () =>
          !document.querySelector('[data-testid="v4-collapsed-interaction-capsule"]') &&
          !document.querySelector('[data-elicitation-dialog-body="true"]'),
      ),
    { timeout: 10000, timeoutMsg: "提交后胶囊与弹窗没有清除" },
  );
}

async function readSelectionSidePanes(): Promise<SelectionSidePane[]> {
  return browser.execute(
    (panePrefix) =>
      Array.from(
        document.querySelectorAll<HTMLElement>('[data-side-pane-tab-id^="selection-side-chat:"]'),
      ).flatMap((tab) => {
        const tabId = tab.dataset.sidePaneTabId;
        if (!tabId) return [];
        const paneTestId = `${panePrefix}-${tabId}`;
        const childSessionId = document.querySelector<HTMLElement>(`[data-testid="${paneTestId}"]`)
          ?.dataset.sessionId;
        return childSessionId ? [{ childSessionId, paneTestId, tabId }] : [];
      }),
    TID_V4_SESSION_PANE,
  );
}

async function waitForNewSelectionSidePane(before: SelectionSidePane[]) {
  const beforeIds = new Set(before.map((side) => side.childSessionId));
  let result: SelectionSidePane | undefined;
  await browser.waitUntil(
    async () => {
      result = (await readSelectionSidePanes()).find((side) => !beforeIds.has(side.childSessionId));
      return result !== undefined;
    },
    { timeout: 30000, timeoutMsg: "收起态 /side 只读核对没有创建新的 child pane" },
  );
  if (!result) throw new Error("selection side pane result missing");
  return result;
}

async function waitForSelectionSidePaneContaining(paneTestId: string, marker: string) {
  await browser.waitUntil(
    async () =>
      browser.execute(
        (nextPaneTestId, nextMarker) =>
          document
            .querySelector<HTMLElement>(`[data-testid="${nextPaneTestId}"]`)
            ?.innerText.includes(nextMarker) ?? false,
        paneTestId,
        marker,
      ),
    { timeout: 60000, timeoutMsg: `selection side pane 没有出现 ${marker}` },
  );
}
