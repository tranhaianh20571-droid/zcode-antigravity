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
  waitForUpstreamRequest,
} from "#e2e/helpers/conversation-session-network";
import { waitForToolCallBlockByToolName } from "#e2e/helpers/conversation-session-tool";
import {
  clickV4Send,
  getV4ConversationState,
  prepareV4ConversationE2E,
  sendV4Prompt,
  setV4ComposerText,
  waitForV4AssistantMessageContaining,
  waitForV4ComposerText,
  waitForV4ConversationState,
  waitForV4UserMessageContaining,
} from "#e2e/helpers/v4-conversation";

const PROMPT_MARKER = "E2E_ASK_COLLAPSE_CAPSULE";
const TOOL_MARKER = "E2E_ASK_COLLAPSE_CAPSULE_TOOL";
const QUESTION_MARKER = "E2E_ASK_COLLAPSE_CAPSULE_QUESTION";
const DRAFT_ANSWER_MARKER = "E2E_ASK_COLLAPSE_CAPSULE_ANSWER";
const VERIFY_DRAFT_MARKER = "E2E_ASK_COLLAPSE_CAPSULE_VERIFY_DRAFT";
const TOOL_CALL_ID = "toolu_e2e_ask_collapse_capsule";
const FINAL_FIXTURE_ID = "upstream-conversation-ask-user-question-collapse-capsule-final";

const VERIFY_PROMPT_MARKER = "E2E_ASK_VERIFY_IMPORT";
const VERIFY_TOOL_MARKER = "E2E_ASK_VERIFY_IMPORT_TOOL";
const VERIFY_QUESTION_MARKER = "E2E_ASK_VERIFY_IMPORT_QUESTION";
const VERIFY_FLOW_DRAFT_MARKER = "E2E_ASK_VERIFY_IMPORT_DRAFT";
const VERIFY_SIDE_QUESTION_MARKER = "E2E_ASK_VERIFY_IMPORT_SIDE_QUESTION";
const VERIFY_CONCLUSION_MARKER = "E2E_ASK_VERIFY_IMPORT_SIDE_CONCLUSION";
const VERIFY_CONCLUSION_TEXT = `${VERIFY_CONCLUSION_MARKER}: answer with the verified quick conclusion`;
const VERIFY_TOOL_CALL_ID = "toolu_e2e_ask_verify_import";
const VERIFY_SIDE_QUESTION_FIXTURE_ID =
  "upstream-conversation-ask-user-question-collapse-capsule-verify-import-side-question";
const VERIFY_FINAL_FIXTURE_ID =
  "upstream-conversation-ask-user-question-collapse-capsule-verify-import-final";

describe("会话区 AskUserQuestion 收起胶囊与草稿保留 E2E", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("收起为胶囊后解锁 Composer，重新展开保留草稿并提交答案", async function () {
    this.timeout(150000);

    await prepareV4ConversationE2E();

    const runId = Date.now();
    const prompt = [
      `${PROMPT_MARKER}_${runId}: Trigger the AskUserQuestion tool exactly once.`,
      `${TOOL_MARKER}: ask one question before continuing.`,
      `${QUESTION_MARKER}: include this marker in the question text.`,
      "The custom answer will be drafted first, kept across collapse and expand, then submitted.",
      "After the user answers, continue with a brief acknowledgement.",
    ].join(" ");
    const draftAnswer = `${DRAFT_ANSWER_MARKER}_${runId}`;

    await sendV4Prompt(prompt);
    await waitForV4ComposerText("", "AskUserQuestion 首发后输入框没有清空");
    await waitForV4UserMessageContaining(`${PROMPT_MARKER}_${runId}`);
    await waitForToolCallBlockByToolName("AskUserQuestion", 60000);

    await waitForElicitationDialogContaining(QUESTION_MARKER);

    const waitingState = await getV4ConversationState();
    const sessionId = waitingState.sessionId;
    if (!sessionId) {
      throw new Error(`AskUserQuestion 等待态缺少会话 ID: ${JSON.stringify(waitingState)}`);
    }
    // 真实运行记录：AskUserQuestion 进入等待态（permission_requested），尚未产生任何决议。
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

    const collapseButton = await $('[data-testid="elicitation-collapse-button"]');
    await collapseButton.waitForClickable({
      timeout: 10000,
      timeoutMsg: "AskUserQuestion 收起按钮没有出现或不可点击",
    });
    await collapseButton.click();

    const capsule = await $('[data-testid="v4-collapsed-interaction-capsule"]');
    await capsule.waitForDisplayed({
      timeout: 10000,
      timeoutMsg: "AskUserQuestion 收起后没有显示紧凑胶囊",
    });
    expect(await capsule.getAttribute("data-interaction-kind")).toBe("userInput");
    const capsuleTitle = await $('[data-testid="v4-collapsed-interaction-title"]');
    expect(await capsuleTitle.getText()).toContain(QUESTION_MARKER);
    const draftStateText = (
      await $('[data-testid="v4-collapsed-interaction-draft-state"]').getText()
    ).trim();
    expect(["草稿已保留", "Draft saved"]).toContain(draftStateText);
    expect(await input.isDisplayed()).toBe(false);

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
      {
        timeout: 10000,
        timeoutMsg: "交互收起为胶囊后 Composer 与核对提问提示没有解锁",
      },
    );

    // 收起只折叠本地视图：不拒绝/不停止挂起项，不新增主模型请求。
    const collapseEvents = await readAgentSessionEventCounts(sessionId);
    expect(collapseEvents.permission_resolved ?? 0).toBe(0);
    expect(collapseEvents.turn_complete ?? 0).toBe(0);
    expect(await countUpstreamRequests({ includes: [PROMPT_MARKER] })).toBe(
      mainRequestsBeforeCollapse,
    );
    expect((await getV4ConversationState()).stopRequested).toBe(false);

    // 收起态 Escape 只清空核对输入：不停止本轮、不拒绝挂起项，胶囊保持可见。
    await setV4ComposerText(`${VERIFY_DRAFT_MARKER}_${runId}`);
    await waitForV4ComposerText(
      `${VERIFY_DRAFT_MARKER}_${runId}`,
      "核对提问模式下 Composer 没有写入核对草稿",
    );
    expect(await countUpstreamRequests({ includes: [VERIFY_DRAFT_MARKER] })).toBe(0);
    await $('[data-testid="v4-composer-input"]').click();
    await browser.keys("Escape");
    await waitForV4ComposerText("", "核对提问模式下按 Escape 没有清空核对输入");
    expect(await capsule.isDisplayed()).toBe(true);
    expect(await input.isDisplayed()).toBe(false);

    // Esc 之后真实运行记录仍无决议/收口，核对草稿也从未进入主模型请求。
    const afterEscapeEvents = await readAgentSessionEventCounts(sessionId);
    expect(afterEscapeEvents.permission_resolved ?? 0).toBe(0);
    expect(afterEscapeEvents.turn_complete ?? 0).toBe(0);
    expect(await countUpstreamRequests({ includes: [VERIFY_DRAFT_MARKER] })).toBe(0);
    expect(await countUpstreamRequests({ includes: [PROMPT_MARKER] })).toBe(
      mainRequestsBeforeCollapse,
    );
    expect((await getV4ConversationState()).stopRequested).toBe(false);

    const expandButton = await $('[data-testid="v4-collapsed-interaction-expand"]');
    await expandButton.waitForClickable({
      timeout: 10000,
      timeoutMsg: "紧凑胶囊展开按钮没有出现或不可点击",
    });
    await expandButton.click();

    await browser.waitUntil(
      async () =>
        browser.execute(
          () => !document.querySelector('[data-testid="v4-collapsed-interaction-capsule"]'),
        ),
      {
        timeout: 10000,
        timeoutMsg: "重新展开后紧凑胶囊没有收起",
      },
    );
    await input.waitForDisplayed({
      timeout: 30000,
      timeoutMsg: "AskUserQuestion 重新展开后弹窗没有恢复显示",
    });
    await browser.waitUntil(async () => (await input.getValue()) === draftAnswer, {
      timeout: 10000,
      timeoutMsg: "AskUserQuestion 重新展开后草稿没有保留",
    });

    await input.click();
    await browser.keys("Enter");

    await waitForUpstreamRequest(
      {
        includes: [draftAnswer, TOOL_MARKER],
      },
      "AskUserQuestion 重新展开后的草稿答案没有进入下一次模型请求",
      60000,
    );

    // 真实上游回放证据：最终请求命中 case-local final fixture，携带 AskUserQuestion tool_result。
    await browser.waitUntil(
      async () => (await getLatestUpstreamToolResultByToolCallId(TOOL_CALL_ID)) !== null,
      {
        timeout: 15000,
        timeoutMsg: "最终模型请求中没有 AskUserQuestion tool_result",
      },
    );
    const toolResult = await getLatestUpstreamToolResultByToolCallId(TOOL_CALL_ID);
    if (!toolResult) throw new Error("最终模型请求中没有 AskUserQuestion tool_result");
    expect(toolResult.isError).toBe(false);
    expect(toolResult.content).toContain(draftAnswer);

    await waitForV4AssistantMessageContaining("upstream-e2e-ok", 60000);
    await waitForV4ConversationState(
      (snapshot) => snapshot.sessionId === sessionId && snapshot.state === "idle",
      "AskUserQuestion 提交后会话没有收口",
      60000,
    );

    const finalEvidence = await getUpstreamRequestEvidence({
      includes: [draftAnswer, TOOL_MARKER],
    });
    const matchedFinal = finalEvidence.find((evidence) => evidence.fixtureId === FINAL_FIXTURE_ID);
    expect(matchedFinal).toBeDefined();
    expect(matchedFinal?.status).toBe("complete");
    expect(matchedFinal?.statusCode).toBe(200);
    expect(matchedFinal?.responseTextPreview).toContain("upstream-e2e-ok");

    const finalEvents = await waitForAgentSessionEventCounts(
      sessionId,
      (counts) => (counts.permission_resolved ?? 0) === 1 && (counts.turn_complete ?? 0) >= 1,
      "AskUserQuestion 提交后运行记录没有唯一 permission_resolved 与 turn_complete",
    );
    expect(finalEvents.permission_requested ?? 0).toBeGreaterThanOrEqual(1);
    expect(finalEvents.permission_resolved).toBe(1);
    expect(finalEvents.turn_complete ?? 0).toBeGreaterThanOrEqual(1);
    expect(finalEvents.tool_call_result ?? 0).toBeGreaterThanOrEqual(1);
    expect(await countUpstreamRequests({ includes: [PROMPT_MARKER] })).toBe(
      mainRequestsBeforeCollapse + 1,
    );
    expect(await countUpstreamRequests({ includes: [VERIFY_DRAFT_MARKER] })).toBe(0);

    await browser.waitUntil(
      async () =>
        browser.execute(
          () =>
            !document.querySelector('[data-testid="v4-collapsed-interaction-capsule"]') &&
            !document.querySelector('[data-elicitation-dialog-body="true"]'),
        ),
      {
        timeout: 10000,
        timeoutMsg: "AskUserQuestion 提交后胶囊与弹窗没有清除",
      },
    );
  });

  it("收起态发送无工具核对快问，展开仍保留原草稿且显式带入才替换并提交", async function () {
    this.timeout(180000);

    await prepareV4ConversationE2E();

    const runId = Date.now();
    const prompt = [
      `${VERIFY_PROMPT_MARKER}_${runId}: Trigger the AskUserQuestion tool exactly once.`,
      `${VERIFY_TOOL_MARKER}: ask one question before continuing.`,
      `${VERIFY_QUESTION_MARKER}: include this marker in the question text.`,
      "Write a draft answer first, collapse the dialog, then send a tool-less verification question.",
      "After the user answers, continue with a brief acknowledgement.",
    ].join(" ");
    const draftAnswer = `${VERIFY_FLOW_DRAFT_MARKER}_${runId}`;
    const verifyQuestion = `${VERIFY_SIDE_QUESTION_MARKER}_${runId}: is the drafted answer ready to submit?`;
    const countMainRequests = () =>
      countUpstreamRequests({
        includes: [VERIFY_PROMPT_MARKER],
        lastUserMessageExcludes: [VERIFY_SIDE_QUESTION_MARKER],
      });

    await sendV4Prompt(prompt);
    await waitForV4ComposerText("", "核对快问用例首发后输入框没有清空");
    await waitForV4UserMessageContaining(`${VERIFY_PROMPT_MARKER}_${runId}`);
    await waitForToolCallBlockByToolName("AskUserQuestion", 60000);
    await waitForElicitationDialogContaining(VERIFY_QUESTION_MARKER);

    const waitingState = await getV4ConversationState();
    const sessionId = waitingState.sessionId;
    if (!sessionId) {
      throw new Error(`核对快问用例等待态缺少会话 ID: ${JSON.stringify(waitingState)}`);
    }
    const eventsWaiting = await waitForAgentSessionEventCounts(
      sessionId,
      (counts) => (counts.permission_requested ?? 0) >= 1,
      "AskUserQuestion 等待态没有记录 permission_requested 运行事件",
    );
    expect(eventsWaiting.permission_requested ?? 0).toBe(1);
    expect(eventsWaiting.permission_resolved ?? 0).toBe(0);
    expect(eventsWaiting.turn_complete ?? 0).toBe(0);
    expect(eventsWaiting.tool_call_result ?? 0).toBe(0);

    const mainRequestsBeforeCollapse = await countMainRequests();
    expect(mainRequestsBeforeCollapse).toBe(1);
    const mainToolNames = await getUpstreamRequestToolNames({
      includes: [VERIFY_PROMPT_MARKER],
      lastUserMessageExcludes: [VERIFY_SIDE_QUESTION_MARKER],
    });
    // 主请求正常暴露工具，作为核对请求 tools 为空的对照基线。
    expect(mainToolNames.length).toBeGreaterThan(0);
    expect(mainToolNames).toContain("AskUserQuestion");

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

    const collapseButton = await $('[data-testid="elicitation-collapse-button"]');
    await collapseButton.waitForClickable({
      timeout: 10000,
      timeoutMsg: "AskUserQuestion 收起按钮没有出现或不可点击",
    });
    await collapseButton.click();

    const capsule = await $('[data-testid="v4-collapsed-interaction-capsule"]');
    await capsule.waitForDisplayed({
      timeout: 10000,
      timeoutMsg: "AskUserQuestion 收起后没有显示紧凑胶囊",
    });
    expect(await capsule.getAttribute("data-interaction-kind")).toBe("userInput");
    const capsuleTitle = await $('[data-testid="v4-collapsed-interaction-title"]');
    expect(await capsuleTitle.getText()).toContain(VERIFY_QUESTION_MARKER);
    const draftStateText = (
      await $('[data-testid="v4-collapsed-interaction-draft-state"]').getText()
    ).trim();
    expect(["草稿已保留", "Draft saved"]).toContain(draftStateText);
    expect(await input.isDisplayed()).toBe(false);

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
      {
        timeout: 10000,
        timeoutMsg: "交互收起为胶囊后 Composer 与核对提问提示没有解锁",
      },
    );

    // 收起只折叠本地视图：不拒绝/不停止挂起项，不新增主模型请求。
    const eventsAfterCollapse = await readAgentSessionEventCounts(sessionId);
    expect(eventsAfterCollapse.permission_requested ?? 0).toBe(1);
    expect(eventsAfterCollapse.permission_resolved ?? 0).toBe(0);
    expect(eventsAfterCollapse.turn_complete ?? 0).toBe(0);
    expect(eventsAfterCollapse.tool_call_result ?? 0).toBe(0);
    expect(await countMainRequests()).toBe(mainRequestsBeforeCollapse);
    expect((await getV4ConversationState()).stopRequested).toBe(false);

    // 收起态在核对模式实际发送无工具快问：独立请求，不触碰主会话。
    expect(await countUpstreamRequests({ includes: [VERIFY_SIDE_QUESTION_MARKER] })).toBe(0);
    await setV4ComposerText(verifyQuestion);
    await waitForV4ComposerText(verifyQuestion, "核对模式下 Composer 没有写入核对快问");
    await clickV4Send();
    await browser.waitUntil(
      async () =>
        (await countUpstreamRequests({ includes: [VERIFY_SIDE_QUESTION_MARKER] })) > 0 ||
        (await $('[data-testid="v4-verify-mode-failed"]').isExisting()),
      {
        timeout: 20000,
        timeoutMsg: "核对快问发送后没有观察到独立上游请求或失败态",
      },
    );
    const verifyFailedBanner = await $('[data-testid="v4-verify-mode-failed"]');
    if (await verifyFailedBanner.isExisting()) {
      const failedText = (await verifyFailedBanner.getText()).trim();
      throw new Error(
        `核对快问发送失败：界面进入 v4-verify-mode-failed（${failedText}），独立无工具核对请求未发出`,
      );
    }
    await waitForV4ComposerText("", "核对快问发送后输入框没有清空", 30000);
    await waitForUpstreamRequest(
      {
        includes: [VERIFY_SIDE_QUESTION_MARKER, "quick read-only verification side question"],
        lastUserMessageIncludes: [VERIFY_SIDE_QUESTION_MARKER],
      },
      "收起态核对快问没有发出独立的无工具请求",
      60000,
    );
    await waitForVerifyAnswerContaining(VERIFY_CONCLUSION_MARKER, 60000);
    expect(await $('[data-testid="v4-verify-mode-pending"]').isExisting()).toBe(false);
    expect(await $('[data-testid="v4-verify-mode-failed"]').isExisting()).toBe(false);

    const sideQuestionQuery = {
      includes: [VERIFY_SIDE_QUESTION_MARKER],
      lastUserMessageIncludes: [VERIFY_SIDE_QUESTION_MARKER],
    };
    // 核对请求必须是无工具快问：tools 必须为空。
    expect(await getUpstreamRequestToolNames(sideQuestionQuery)).toEqual([]);
    const sideQuestionEvidence = await getUpstreamRequestEvidence(sideQuestionQuery);
    const matchedSideQuestion = sideQuestionEvidence.find(
      (evidence) => evidence.fixtureId === VERIFY_SIDE_QUESTION_FIXTURE_ID,
    );
    expect(matchedSideQuestion).toBeDefined();
    expect(matchedSideQuestion?.status).toBe("complete");
    expect(matchedSideQuestion?.statusCode).toBe(200);
    expect(matchedSideQuestion?.responseTextPreview).toContain(VERIFY_CONCLUSION_MARKER);

    // 核对结论已展示但尚未显式带入：任何模型请求都不含结论，主请求不含核对提问，挂起项仍未决议。
    expect(await countUpstreamRequests({ includes: [VERIFY_CONCLUSION_MARKER] })).toBe(0);
    expect(await countUpstreamRequests({ includes: [VERIFY_FLOW_DRAFT_MARKER] })).toBe(0);
    expect(
      await countUpstreamRequests({
        includes: [VERIFY_PROMPT_MARKER, VERIFY_SIDE_QUESTION_MARKER],
        lastUserMessageExcludes: [VERIFY_SIDE_QUESTION_MARKER],
      }),
    ).toBe(0);
    expect(await countMainRequests()).toBe(mainRequestsBeforeCollapse);
    expect(await countUpstreamRequests({ includes: [VERIFY_SIDE_QUESTION_MARKER] })).toBe(1);
    const eventsAfterVerify = await readAgentSessionEventCounts(sessionId);
    expect(eventsAfterVerify.permission_requested ?? 0).toBe(1);
    expect(eventsAfterVerify.permission_resolved ?? 0).toBe(0);
    expect(eventsAfterVerify.turn_complete ?? 0).toBe(0);
    expect(eventsAfterVerify.tool_call_result ?? 0).toBe(0);
    expect((await getV4ConversationState()).stopRequested).toBe(false);
    expect(await capsule.isDisplayed()).toBe(true);
    expect(await input.isDisplayed()).toBe(false);

    // 展开：仍保留原草稿，只显示带入按钮；未点击前不替换草稿。
    const expandButton = await $('[data-testid="v4-collapsed-interaction-expand"]');
    await expandButton.waitForClickable({
      timeout: 10000,
      timeoutMsg: "紧凑胶囊展开按钮没有出现或不可点击",
    });
    await expandButton.click();
    await browser.waitUntil(
      async () =>
        browser.execute(
          () => !document.querySelector('[data-testid="v4-collapsed-interaction-capsule"]'),
        ),
      {
        timeout: 10000,
        timeoutMsg: "核对快问后重新展开紧凑胶囊没有收起",
      },
    );
    await input.waitForDisplayed({
      timeout: 30000,
      timeoutMsg: "核对快问后重新展开 AskUserQuestion 弹窗没有恢复显示",
    });
    await browser.waitUntil(async () => (await input.getValue()) === draftAnswer, {
      timeout: 10000,
      timeoutMsg: "核对快问完成后展开没有保留原草稿（不应自动带入核对结论）",
    });
    const importButton = await $('[data-testid="elicitation-import-verify-conclusion"]');
    await importButton.waitForClickable({
      timeout: 10000,
      timeoutMsg: "重新展开后没有显示带入核对结论按钮",
    });
    expect(await importButton.getAttribute("title")).toContain(VERIFY_CONCLUSION_MARKER);
    expect(await countUpstreamRequests({ includes: [VERIFY_CONCLUSION_MARKER] })).toBe(0);
    expect(await countMainRequests()).toBe(mainRequestsBeforeCollapse);

    // 显式点击带入才替换草稿；带入本身不提交也不提前决议。
    await importButton.click();
    await browser.waitUntil(async () => (await input.getValue()) === VERIFY_CONCLUSION_TEXT, {
      timeout: 10000,
      timeoutMsg: "显式点击带入核对结论后草稿没有替换为核对结论",
    });
    expect(await input.getValue()).not.toBe(draftAnswer);
    expect(await countUpstreamRequests({ includes: [VERIFY_CONCLUSION_MARKER] })).toBe(0);
    expect(await countMainRequests()).toBe(mainRequestsBeforeCollapse);
    const eventsAfterImport = await readAgentSessionEventCounts(sessionId);
    expect(eventsAfterImport.permission_resolved ?? 0).toBe(0);
    expect(eventsAfterImport.turn_complete ?? 0).toBe(0);
    expect(eventsAfterImport.tool_call_result ?? 0).toBe(0);

    // 最终提交显式带入的核对结论。
    await input.click();
    await browser.keys("Enter");
    await waitForUpstreamRequest(
      {
        includes: [VERIFY_CONCLUSION_MARKER, VERIFY_TOOL_MARKER],
        lastUserMessageIncludes: [VERIFY_CONCLUSION_MARKER],
      },
      "带入核对结论后提交的内容没有进入下一次主模型请求",
      60000,
    );
    await browser.waitUntil(
      async () => (await getLatestUpstreamToolResultByToolCallId(VERIFY_TOOL_CALL_ID)) !== null,
      {
        timeout: 15000,
        timeoutMsg: "最终模型请求中没有 AskUserQuestion tool_result",
      },
    );
    const toolResult = await getLatestUpstreamToolResultByToolCallId(VERIFY_TOOL_CALL_ID);
    if (!toolResult) throw new Error("最终模型请求中没有 AskUserQuestion tool_result");
    expect(toolResult.isError).toBe(false);
    expect(toolResult.content).toContain(VERIFY_CONCLUSION_MARKER);
    expect(toolResult.content).toContain(VERIFY_CONCLUSION_TEXT);
    expect(toolResult.content).not.toContain(draftAnswer);
    expect(toolResult.content).not.toContain(VERIFY_FLOW_DRAFT_MARKER);

    await waitForV4AssistantMessageContaining("upstream-e2e-ok", 60000);
    await waitForV4ConversationState(
      (snapshot) => snapshot.sessionId === sessionId && snapshot.state === "idle",
      "带入核对结论提交后会话没有收口",
      60000,
    );

    const finalEvidence = await getUpstreamRequestEvidence({
      includes: [VERIFY_CONCLUSION_MARKER, VERIFY_TOOL_MARKER],
      lastUserMessageIncludes: [VERIFY_CONCLUSION_MARKER],
    });
    const matchedFinal = finalEvidence.find(
      (evidence) => evidence.fixtureId === VERIFY_FINAL_FIXTURE_ID,
    );
    expect(matchedFinal).toBeDefined();
    expect(matchedFinal?.status).toBe("complete");
    expect(matchedFinal?.statusCode).toBe(200);
    expect(matchedFinal?.responseTextPreview).toContain("upstream-e2e-ok");

    const finalEvents = await waitForAgentSessionEventCounts(
      sessionId,
      (counts) => (counts.permission_resolved ?? 0) === 1 && (counts.turn_complete ?? 0) >= 1,
      "带入核对结论提交后运行记录没有唯一 permission_resolved 与 turn_complete",
    );
    expect(finalEvents.permission_requested ?? 0).toBe(1);
    expect(finalEvents.permission_resolved).toBe(1);
    expect(finalEvents.turn_complete ?? 0).toBeGreaterThanOrEqual(1);
    expect(finalEvents.tool_call_result ?? 0).toBeGreaterThanOrEqual(1);
    expect(await countMainRequests()).toBe(mainRequestsBeforeCollapse + 1);
    expect(await countUpstreamRequests({ includes: [VERIFY_SIDE_QUESTION_MARKER] })).toBe(1);
    expect(await countUpstreamRequests({ includes: [VERIFY_CONCLUSION_MARKER] })).toBe(1);
    expect(await countUpstreamRequests({ includes: [VERIFY_FLOW_DRAFT_MARKER] })).toBe(0);
    expect(
      await countUpstreamRequests({
        includes: [VERIFY_PROMPT_MARKER, VERIFY_SIDE_QUESTION_MARKER],
        lastUserMessageExcludes: [VERIFY_SIDE_QUESTION_MARKER],
      }),
    ).toBe(0);
    expect(
      await countUpstreamRequests({
        includes: [VERIFY_SIDE_QUESTION_MARKER],
        lastUserMessageExcludes: [VERIFY_SIDE_QUESTION_MARKER],
      }),
    ).toBe(0);

    await browser.waitUntil(
      async () =>
        browser.execute(
          () =>
            !document.querySelector('[data-testid="v4-collapsed-interaction-capsule"]') &&
            !document.querySelector('[data-elicitation-dialog-body="true"]'),
        ),
      {
        timeout: 10000,
        timeoutMsg: "核对结论提交后胶囊与弹窗没有清除",
      },
    );
  });
});

async function waitForVerifyAnswerContaining(text: string, timeout = 60000) {
  let latest = "";
  const readAnswer = () =>
    browser.execute(() =>
      (
        document.querySelector<HTMLElement>('[data-testid="v4-verify-mode-answer"]')?.innerText ??
        ""
      ).trim(),
    );
  try {
    await browser.waitUntil(
      async () => {
        latest = await readAnswer();
        return latest.includes(text);
      },
      {
        timeout,
        timeoutMsg: `核对模式没有展示预期核对结论: ${text}`,
      },
    );
  } catch (error) {
    latest = await readAnswer().catch(() => latest);
    throw new Error(`核对模式没有展示预期核对结论: ${text}; latest=${latest}`, {
      cause: error,
    });
  }
}

async function waitForElicitationDialogContaining(text: string, timeout = 60000) {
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
