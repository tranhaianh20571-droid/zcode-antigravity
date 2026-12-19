import { clearAppData } from "#e2e/helpers/desktop-app";
import { waitForUpstreamRequest } from "#e2e/helpers/conversation-session-network";
import { waitForToolCallBlockByToolName } from "#e2e/helpers/conversation-session-tool";
import {
  prepareV4ConversationE2E,
  sendV4Prompt,
  setV4ComposerText,
  waitForV4ComposerText,
  waitForV4UserMessageContaining,
} from "#e2e/helpers/v4-conversation";

const PROMPT_MARKER = "E2E_ASK_COLLAPSE_CAPSULE";
const TOOL_MARKER = "E2E_ASK_COLLAPSE_CAPSULE_TOOL";
const QUESTION_MARKER = "E2E_ASK_COLLAPSE_CAPSULE_QUESTION";
const DRAFT_ANSWER_MARKER = "E2E_ASK_COLLAPSE_CAPSULE_ANSWER";
const VERIFY_DRAFT_MARKER = "E2E_ASK_COLLAPSE_CAPSULE_VERIFY_DRAFT";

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

    await browser.waitUntil(
      async () =>
        browser.execute(() => {
          const composer = document.querySelector<HTMLElement>('[data-testid="v4-composer"]');
          const banner = document.querySelector<HTMLElement>('[data-testid="v4-verify-mode-banner"]');
          if (!composer || !banner) return false;
          const style = getComputedStyle(composer);
          return (
            style.display !== "none" &&
            composer.getAttribute("aria-hidden") !== "true" &&
            banner.getAttribute("data-verify-send-disabled") === "false"
          );
        }),
      {
        timeout: 10000,
        timeoutMsg: "交互收起为胶囊后 Composer 与核对提问提示没有解锁",
      },
    );

    // 收起态 Escape 只清空核对输入：不停止本轮、不拒绝挂起项，胶囊保持可见。
    await setV4ComposerText(`${VERIFY_DRAFT_MARKER}_${runId}`);
    await waitForV4ComposerText(
      `${VERIFY_DRAFT_MARKER}_${runId}`,
      "核对提问模式下 Composer 没有写入核对草稿",
    );
    await $('[data-testid="v4-composer-input"]').click();
    await browser.keys("Escape");
    await waitForV4ComposerText("", "核对提问模式下按 Escape 没有清空核对输入");
    expect(await capsule.isDisplayed()).toBe(true);

    const expandButton = await $('[data-testid="v4-collapsed-interaction-expand"]');
    await expandButton.waitForClickable({
      timeout: 10000,
      timeoutMsg: "紧凑胶囊展开按钮没有出现或不可点击",
    });
    await expandButton.click();

    await browser.waitUntil(
      async () =>
        browser.execute(() => !document.querySelector('[data-testid="v4-collapsed-interaction-capsule"]')),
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
  });
});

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
