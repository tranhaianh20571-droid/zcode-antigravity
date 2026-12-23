import { TID_V4_COMPOSER_INPUT, TID_V4_COMPOSER_VOICE_INPUT } from "@zcode/shared/test-ids";
import { clearAppData } from "#e2e/helpers/desktop-app";
import {
  readAgentSessionEventCounts,
  waitForAgentSessionEventCounts,
} from "#e2e/helpers/agent-session-events";
import type { AsrMockScenario, AsrMockSession } from "#e2e/helpers/asr-mock-server";
import {
  denyV4PermissionWithFeedback,
  getV4ConfigProjection,
  getV4ConversationState,
  prepareV4ConversationE2E,
  sendV4Prompt,
  switchV4Mode,
  waitForV4AssistantMessageContaining,
  waitForV4ComposerText,
  waitForV4ConversationState,
  waitForV4PermissionDialogInComposerDock,
} from "#e2e/helpers/v4-conversation";

// Ticket 02：权限确认窗展开时语音输入禁用且 Composer 隐藏；收起为胶囊后立即恢复语音输入，
// 录音识别完成写入 Composer 草稿；重新展开时取消录音、恢复禁用并保留临时文字。走真实
// Electron/Composer + wdio beforeSession 的 ASR 替身（运行时不依赖真实语音服务）。
const PROMPT_MARKER = "E2E_PERMISSION_VOICE_PROMPT";
const TOOL_MARKER = "E2E_PERMISSION_VOICE_TOOL";
const QUESTION_MARKER = "E2E_PERMISSION_VOICE_QUESTION";
const DENY_FEEDBACK_MARKER = "E2E_PERMISSION_VOICE_DENY";
const PREFIX = "前缀";

type LexicalInputE2EElement = HTMLElement & {
  __zcodeLexicalInputE2E?: {
    getText: () => string;
    focus: () => void;
    setText: (text: string) => void;
  };
};

const byId = (id: string) => $(`[data-testid="${id}"]`);

function mockOrigin(): string {
  const value = process.env.ZCODE_E2E_ASR_MOCK_URL;
  if (!value) throw new Error("缺少语音输入 ASR 替身");
  return value;
}

async function resetMock(scenario: AsrMockScenario) {
  await fetch(`${mockOrigin()}/__e2e/asr/reset`, {
    method: "POST",
    body: JSON.stringify(scenario),
  });
}

async function mockState(): Promise<{
  ticketRequests: Array<{ authorization?: string; body: string }>;
  sessions: AsrMockSession[];
}> {
  return (await (await fetch(`${mockOrigin()}/__e2e/asr/state`)).json()) as never;
}

async function voiceState(): Promise<string | null> {
  const button = await byId(TID_V4_COMPOSER_VOICE_INPUT);
  return (await button.isExisting()) ? button.getAttribute("data-voice-state") : null;
}

async function waitForVoiceState(state: string, timeoutMsg: string) {
  await browser.waitUntil(async () => (await voiceState()) === state, {
    timeout: 15_000,
    timeoutMsg: `${timeoutMsg}; latest=${await voiceState()}`,
  });
}

async function editorText(): Promise<string> {
  return browser.execute((id) => {
    const root = document.querySelector<LexicalInputE2EElement>(`[data-testid="${id}"]`);
    return root?.__zcodeLexicalInputE2E?.getText() ?? "";
  }, TID_V4_COMPOSER_INPUT);
}

async function resetEditor() {
  await browser.execute(
    (id, text) => {
      const bridge = document.querySelector<LexicalInputE2EElement>(
        `[data-testid="${id}"]`,
      )?.__zcodeLexicalInputE2E;
      bridge?.setText(text);
      bridge?.focus();
    },
    TID_V4_COMPOSER_INPUT,
    PREFIX,
  );
  await browser.waitUntil(async () => (await editorText()) === PREFIX, {
    timeout: 5_000,
    timeoutMsg: "没有重置输入框",
  });
}

async function waitForEditorText(expected: string, timeoutMsg: string) {
  await browser.waitUntil(async () => (await editorText()) === expected, {
    timeout: 10_000,
    timeoutMsg: `${timeoutMsg}; latest=${JSON.stringify(await editorText())}`,
  });
}

async function mockMicrophonePermission(status: "granted" | "denied") {
  const mock = await browser.electron.mock("systemPreferences", "getMediaAccessStatus");
  await mock.mockReturnValue(status);
}

async function startRecording() {
  await (await byId(TID_V4_COMPOSER_VOICE_INPUT)).click();
  await waitForVoiceState("recording", "点击麦克风后没有进入录音状态");
}

describe("折叠权限窗的语音输入恢复 E2E", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("展开态语音禁用且隐藏 Composer，收起后恢复录音并将结果写入草稿，重展再取消并禁用", async function () {
    this.timeout(180000);
    await resetMock({ kind: "normal", partial: "模拟临时", final: "你好世界" });
    await mockMicrophonePermission("granted");
    await prepareV4ConversationE2E();
    await switchV4Mode("guarded");
    expect((await getV4ConfigProjection()).mode).toBe("guarded");

    const runId = Date.now();
    const prompt = [
      `${PROMPT_MARKER}_${runId}: Execute the guarded recursive delete demo once.`,
      `${TOOL_MARKER}: require approval before running the command.`,
      `${QUESTION_MARKER}: include this marker in the prompt.`,
    ].join(" ");
    await sendV4Prompt(prompt);
    await waitForV4ComposerText("", "语音权限用例首发后输入框没有清空");
    const dockState = await waitForV4PermissionDialogInComposerDock(60000);
    expect(dockState.composerHidden).toBe(true);
    const sessionId = (await getV4ConversationState()).sessionId ?? "";
    if (!sessionId) throw new Error("语音权限等待态缺少会话 ID");
    const waitingEvents = await waitForAgentSessionEventCounts(
      sessionId,
      (counts) => (counts.permission_requested ?? 0) >= 1,
      "语音权限等待态没有记录 permission_requested",
    );
    expect(waitingEvents.permission_resolved ?? 0).toBe(0);

    const voiceButton = await byId(TID_V4_COMPOSER_VOICE_INPUT);
    expect(await voiceButton.getAttribute("disabled")).not.toBeNull();
    expect(await voiceButton.isDisplayed()).toBe(false);

    // 收起为胶囊后立即解锁 Composer 与语音按钮。
    await (await $('[data-testid="permission-collapse-button"]')).click();
    const capsule = await $('[data-testid="v4-collapsed-interaction-capsule"]');
    await capsule.waitForDisplayed({ timeout: 10000, timeoutMsg: "权限窗收起后没有显示胶囊" });
    expect(await capsule.getAttribute("data-interaction-kind")).toBe("permission");
    expect(await $('[data-testid="v4-collapsed-interaction-title"]').getText()).toContain("Bash");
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
      { timeout: 10000, timeoutMsg: "权限窗收起后 Composer 与核对提示条没有解锁" },
    );
    await voiceButton.waitForDisplayed({ timeout: 10000, timeoutMsg: "收起后麦克风按钮没有显示" });
    expect(await voiceButton.getAttribute("disabled")).toBeNull();

    // 收起态完整走一次录音 → 停止 → 最终文本替换临时结果。
    await resetEditor();
    await startRecording();
    await waitForEditorText(`${PREFIX}模拟临时`, "收起态录音中识别结果没有写入 Composer");
    await browser.pause(1_000);
    await voiceButton.click();
    await waitForVoiceState("idle", "收起态停止录音后没有回到空闲");
    await waitForEditorText(`${PREFIX}你好世界`, "收起态语音最终文本没有替换临时结果");
    const firstMockState = await mockState();
    expect(firstMockState.sessions).toHaveLength(1);
    expect(firstMockState.sessions[0]!.controls).toEqual(["finish"]);
    expect(await editorText()).toBe(`${PREFIX}你好世界`);

    // 第二次录音进行中重新展开权限窗：取消录音、禁用语音、隐藏 Composer，但临时文字保留。
    await resetEditor();
    await startRecording();
    await waitForEditorText(`${PREFIX}模拟临时`, "第二次收起态录音中识别结果没有写入");
    await browser.pause(1_000);
    await (await $('[data-testid="v4-collapsed-interaction-expand"]')).click();
    await waitForV4PermissionDialogInComposerDock(30000);
    await waitForVoiceState("idle", "重新展开权限窗后录音没有取消");
    await browser.waitUntil(async () => (await mockState()).sessions[1]?.closed === true, {
      timeout: 5_000,
      timeoutMsg: "重新展开权限窗取消后 ASR 连接没有关闭",
    });
    expect((await mockState()).sessions[1]!.controls).toEqual(["cancel"]);
    expect(await voiceButton.getAttribute("disabled")).not.toBeNull();
    expect(await voiceButton.isDisplayed()).toBe(false);
    expect(await editorText()).toBe(`${PREFIX}模拟临时`);
    const duringExpandEvents = await readAgentSessionEventCounts(sessionId);
    expect(duringExpandEvents.permission_resolved ?? 0).toBe(0);
    expect(duringExpandEvents.turn_complete ?? 0).toBe(0);

    // 拒绝审批收口：Composer 恢复显示，临时语音草稿仍保留。
    expect(
      await denyV4PermissionWithFeedback(`${DENY_FEEDBACK_MARKER}_${runId} 语音核对后拒绝`),
    ).toBe(true);
    await waitForV4AssistantMessageContaining("upstream-e2e-ok", 60000);
    await waitForV4ConversationState(
      (snapshot) => snapshot.sessionId === sessionId && snapshot.state === "idle",
      "语音权限拒绝后会话没有收口",
      60000,
    );
    await byId(TID_V4_COMPOSER_INPUT).waitForDisplayed({
      timeout: 10_000,
      timeoutMsg: "拒绝审批后 Composer 没有恢复显示",
    });
    expect(await editorText()).toBe(`${PREFIX}模拟临时`);
    const finalEvents = await waitForAgentSessionEventCounts(
      sessionId,
      (counts) => (counts.permission_resolved ?? 0) === 1 && (counts.turn_complete ?? 0) >= 1,
      "语音权限拒绝后运行记录没有唯一 permission_resolved 与 turn_complete",
    );
    expect(finalEvents.permission_resolved).toBe(1);
    expect(finalEvents.turn_complete ?? 0).toBeGreaterThanOrEqual(1);
    expect(await $('[data-testid="v4-collapsed-interaction-capsule"]').isExisting()).toBe(false);
  });
});
