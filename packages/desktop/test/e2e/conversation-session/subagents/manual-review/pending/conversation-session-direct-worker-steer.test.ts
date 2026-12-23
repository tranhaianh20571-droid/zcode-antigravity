import { access } from "node:fs/promises";
import { join } from "node:path";
import {
  TID_SETTINGS_BACK_BUTTON,
  TID_SETTINGS_MODEL_COLLABORATION_TOOL_CANCELLATION_SWITCH,
  TID_SETTINGS_PAGE,
  TID_SETTINGS_SECTION_NAV,
  TID_TASK_SETTINGS_BUTTON,
  TID_V4_COMPOSER,
  TID_V4_ROW,
  TID_V4_RUNNING_SUBAGENT_STEER,
  testId,
} from "@zcode/shared/test-ids";
import { releaseControlledReplay, waitForControlledReplay } from "#e2e/helpers/controlled-replay";
import { getToastMessages, waitForToastContaining } from "#e2e/helpers/conversation-session-toast";
import { ensureToolCrossProductFullAccessMode } from "#e2e/helpers/conversation-session-tool-cross-product";
import {
  clickSelectionAction,
  dragSelectMainTimelineText,
  readMainComposerSelectionChip,
  typeSelectionComment,
} from "#e2e/helpers/conversation-selection-comment";
import {
  clearAppData,
  clickTestIdByDom,
  DEFAULT_WORKSPACE,
  pinE2ELocale,
  readSettings,
  waitForTestIdByDom,
} from "#e2e/helpers/desktop-app";
import { openStatusCapsule } from "#e2e/helpers/status-capsule";
import {
  clickRunningSubagentStop,
  openRunningSubagentCapsule,
} from "#e2e/helpers/subagent-capsule-stop";
import {
  clickDirectSteerStopWholeRow,
  clickDirectSteerSubagent,
  clickDirectWorkerSteerClear,
  clickDirectWorkerSteerQuery,
  clearCommandFaultPlan,
  countDirectSteerCommandAcks,
  countStopSubagentCommandAcks,
  readCommandFaultPlan,
  readCommandFaultRecords,
  readDirectSteerSubagentControls,
  readDirectWorkerSteerBanner,
  readLatestDirectSteerAck,
  readLatestStopSubagentAck,
  releaseCommandFaultAckThrow,
  releaseCommandFaultSend,
  setCommandFaultPlan,
  waitForDirectSteerComposerIdle,
  waitForDirectSteerSubagent,
  waitForDirectWorkerSteerBanner,
} from "#e2e/helpers/subagent-direct-steer";
import {
  countUpstreamRequestsContaining,
  getUpstreamRequestEvidence,
  getUpstreamRequestRecordCount,
  waitForUpstreamRequest,
} from "#e2e/helpers/conversation-session-network";
import { removeV4ComposerAttachmentAt } from "#e2e/helpers/v4-composer-edit";
import {
  clickV4Send,
  getV4ComposerText,
  pasteV4ComposerImageAttachment,
  prepareV4ConversationE2E,
  sendV4PromptAndWaitAccepted,
  setV4ComposerText,
  waitForV4AssistantMessageContaining,
  waitForV4ComposerText,
  waitForV4ConversationState,
} from "#e2e/helpers/v4-conversation";

// 用例定义与覆盖分层见 docs/testing/direct-worker-steer-e2e-coverage-matrix.md（DWS01–DWS08）。
// pending manual-review 候选：离线回放 + 隔离 HOME，保持 pending 人工评审，不转正、不关闭 Ticket 05。
const LAUNCH_AB = "E2E_DWS_LAUNCH_AB";
const LAUNCH_C = "E2E_DWS_LAUNCH_C";
const LAUNCH_D = "E2E_DWS_LAUNCH_D";
const LAUNCH_E = "E2E_DWS_LAUNCH_E";
const LAUNCH_F = "E2E_DWS_LAUNCH_F";
const LAUNCH_G = "E2E_DWS_LAUNCH_G";
const LAUNCH_H = "E2E_DWS_LAUNCH_H";
const LAUNCH_I = "E2E_DWS_LAUNCH_I";
const CORRECTION_A = "E2E_DWS_DIRECT_CORRECTION_A adjust the running worker";
const CORRECTION_B_OLD = "E2E_DWS_DIRECT_CORRECTION_B_OLD must not reach main or new generation";
const CORRECTION_C = "E2E_DWS_DIRECT_CORRECTION_C switch after stopping the long tool";
const CORRECTION_E1 = "E2E_DWS_FAULT_CORRECTION_E1 adjust the running worker";
const CORRECTION_E2 = "E2E_DWS_FAULT_CORRECTION_E2 second correction";
const CORRECTION_E3 = "E2E_DWS_FAULT_CORRECTION_E3 no-result ack reconciliation";
const CORRECTION_E4 = "E2E_DWS_FAULT_CORRECTION_E4 early accepted late failure";
const CORRECTION_E5 = "E2E_DWS_FAULT_CORRECTION_E5 early accepted edited draft";
const REWRITE_E1 = "E2E_DWS_FAULT_REWRITE_E1 user edited draft";
const REWRITE_E5 = "E2E_DWS_FAULT_REWRITE_E5 user edited before late failure";
const CORRECTION_F_ATTACH = "E2E_DWS_BOUNDARY_F_ATTACH keep draft with attachment";
const CORRECTION_F_QUOTE = "E2E_DWS_BOUNDARY_F_QUOTE keep draft with selection reference";
const CORRECTION_G = "E2E_DWS_UNCONFIRMED_CORRECTION_G must stay withheld";
const CORRECTION_H_DUP = "E2E_DWS_FAULT_CORRECTION_H_DUP duplicate replay";
const CORRECTION_H_NORECEIVER = "E2E_DWS_FAULT_CORRECTION_H_NORECEIVER no receiver";
const CORRECTION_H_REJECTED = "E2E_DWS_FAULT_CORRECTION_H_REJECTED rejected";
const CORRECTION_I = "E2E_DWS_DIRECT_CORRECTION_I preserved after pending interaction";
const UNCONFIRMED_TOOL_CALL_ID = "toolu_e2e_dws_g_unconfirmed";
const BOUNDARY_ATTACHMENT_F = "e2e-dws-f-boundary.png";
const INTERACTION_I_ANSWER = "E2E_DWS_I_ANSWER";
const BASH_STARTED_FILE = "E2E_DWS_BASH_STARTED.txt";
const MAIN_FIXTURE_IDS = new Set([
  "dws-launch-ab",
  "dws-launch-ab-continue",
  "dws-launch-c",
  "dws-launch-c-continue",
  "dws-launch-d",
  "dws-launch-d-continue",
  "dws-launch-f",
  "dws-launch-f-continue",
  "dws-launch-g",
  "dws-launch-g-continue",
  "dws-launch-h",
  "dws-launch-h-continue",
  "dws-launch-i",
  "dws-launch-i-continue",
  "dws-notification",
]);

async function waitForFixtureRequests(ids: string[], timeout = 90000) {
  await browser.waitUntil(
    async () => {
      const records = await getUpstreamRequestEvidence({});
      return ids.every((id) => records.some((record) => record.fixtureId === id));
    },
    { timeout, timeoutMsg: `没有捕获全部预期上游请求: ${ids.join(", ")}` },
  );
}

// Timeline 行文本不包含 Composer 草稿，避免把“保留未投递草稿”误判为主会话已收到纠偏。
function readV4TimelineRowsText(): Promise<string> {
  return browser.execute((rowPrefix) => {
    const rows = [
      ...document.querySelectorAll<HTMLElement>(`[data-testid^="${rowPrefix}-"]`),
    ];
    return rows.map((row) => row.innerText ?? "").join("\n");
  }, TID_V4_ROW);
}

async function mainRequestsContain(text: string): Promise<boolean> {
  const records = await getUpstreamRequestEvidence({});
  return records.some(
    (record) =>
      record.fixtureId !== null &&
      MAIN_FIXTURE_IDS.has(record.fixtureId) &&
      JSON.stringify(record.requestJson).includes(text),
  );
}

async function waitForParentIdle(timeoutMsg: string, timeout = 60000): Promise<void> {
  await waitForV4ConversationState((snapshot) => snapshot.state !== "streaming", timeoutMsg, timeout);
}

function readComposerAttachmentCount(): Promise<number> {
  return browser.execute((composerTestId) => {
    const composer = document.querySelector<HTMLElement>(`[data-testid="${composerTestId}"]`);
    return composer?.querySelectorAll("[data-composer-attachment-kind]").length ?? 0;
  }, TID_V4_COMPOSER);
}

async function waitForToastCleared(text: string, timeout = 15000): Promise<void> {
  await browser.waitUntil(
    async () => !(await getToastMessages()).some((message) => message.includes(text)),
    { timeout, timeoutMsg: `toast 未在预期时间内消失: ${text}` },
  );
}

function readAskUserQuestionDock(): Promise<{
  exists: boolean;
  visible: boolean;
  text: string;
}> {
  return browser.execute(() => {
    const body = document.querySelector<HTMLElement>('[data-elicitation-dialog-body="true"]');
    return {
      exists: Boolean(body),
      visible: Boolean(body?.checkVisibility()),
      text: (body?.innerText ?? "").replace(/\s+/g, " ").trim(),
    };
  });
}

async function waitForAskUserQuestionDock(
  expectedText: string,
  timeout = 30000,
): Promise<void> {
  let latest: Awaited<ReturnType<typeof readAskUserQuestionDock>> | null = null;
  try {
    await browser.waitUntil(
      async () => {
        latest = await readAskUserQuestionDock();
        return latest.visible && latest.text.includes(expectedText);
      },
      { timeout, timeoutMsg: "子代理 AskUserQuestion 交互没有代理到父会话 dock" },
    );
  } catch (error) {
    throw new Error(`子代理 AskUserQuestion 交互未出现; latest=${JSON.stringify(latest)}`, {
      cause: error,
    });
  }
}

async function waitForAskUserQuestionClosed(timeout = 30000): Promise<void> {
  await browser.waitUntil(async () => !(await readAskUserQuestionDock()).exists, {
    timeout,
    timeoutMsg: "AskUserQuestion 回答后交互没有从父会话清除",
  });
}

async function submitAskUserQuestionAnswer(answer: string): Promise<void> {
  const input = await $('[data-elicitation-dialog-body="true"] textarea');
  await input.waitForDisplayed({
    timeout: 30000,
    timeoutMsg: "AskUserQuestion 自定义回答输入框没有出现",
  });
  await input.setValue(answer);
  await browser.waitUntil(async () => (await input.getValue()) === answer, {
    timeout: 10000,
    timeoutMsg: "AskUserQuestion 自定义回答没有写入输入框",
  });
  const submitButton = await $("//button[contains(., 'Submit') or contains(., '提交')]");
  await submitButton.waitForEnabled({
    timeout: 30000,
    timeoutMsg: "AskUserQuestion 提交按钮没有启用",
  });
  await submitButton.click();
}

function countVisibleSteerSelectButtons(): Promise<number> {
  return browser.execute((steerId) => {
    return Array.from(document.querySelectorAll<HTMLElement>(`[data-testid="${steerId}"]`)).filter(
      (element) => element.checkVisibility(),
    ).length;
  }, TID_V4_RUNNING_SUBAGENT_STEER);
}

async function readComposerHiddenState(): Promise<{
  exists: boolean;
  hidden: boolean;
  text: string | null;
}> {
  return browser.execute((composerTestId) => {
    const composer = document.querySelector<HTMLElement>(`[data-testid="${composerTestId}"]`);
    if (!composer) return { exists: false, hidden: false, text: null };
    return {
      exists: true,
      hidden:
        composer.getAttribute("aria-hidden") === "true" ||
        getComputedStyle(composer).display === "none",
      text: null,
    };
  }, TID_V4_COMPOSER).then(async (state) => ({ ...state, text: await getV4ComposerText() }));
}

describe("DWS 运行中 Worker 直达纠偏、停止状态与端到端首测", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("直达纠偏送达 Worker、旧代次不误投主模型、精准取消确认后转向并可显式整体停止", async function () {
    this.timeout(600_000);
    await prepareV4ConversationE2E();
    await pinE2ELocale("zh-CN");
    await ensureToolCrossProductFullAccessMode();

    // ── DWS01：父会话启动两个后台 Worker，明确选中 A 直达纠偏 ─────────────────────────
    await sendV4PromptAndWaitAccepted(
      `${LAUNCH_AB}: launch two background Agent workers.`,
      LAUNCH_AB,
      "DWS 首发用户消息没有进入 timeline",
      90000,
    );
    await waitForV4AssistantMessageContaining("E2E_DWS_AB_LAUNCHED", 90000);
    await openRunningSubagentCapsule(90000);
    const workerA = await waitForDirectSteerSubagent(
      (row) => row.title.includes("DWS worker A") && row.steerVisible,
      90000,
      "没有出现可直达纠偏的 DWS worker A",
    );
    const workerB = await waitForDirectSteerSubagent(
      (row) => row.title.includes("DWS worker B") && row.steerVisible,
      90000,
      "没有出现可直达纠偏的 DWS worker B",
    );
    expect(workerA.taskId).not.toBe(workerB.taskId);
    expect(workerA.executionId).not.toBe(workerB.executionId);
    await waitForFixtureRequests(["dws-a-first", "dws-b-first"]);

    await clickDirectSteerSubagent(workerA);
    await waitForDirectWorkerSteerBanner(
      (banner) =>
        banner.exists &&
        banner.targetTitle.includes("DWS worker A") &&
        banner.targetAgentId === workerA.taskId &&
        banner.targetExecutionId === workerA.executionId,
      30000,
      "选中 Worker A 后 Composer 目标横幅未绑定父会话/Worker/代次",
    );

    const beforeSteerCount = await getUpstreamRequestRecordCount();
    await setV4ComposerText(CORRECTION_A);
    await clickV4Send();
    await waitForV4ComposerText("", "直达纠偏 accepted 后 Composer 没有清空", 30000);
    await browser.waitUntil(
      async () => {
        const ack = await readLatestDirectSteerAck();
        return (
          ack?.result?.type === "steerWorker" &&
          ack.result.status === "accepted" &&
          ack.result.agentId === workerA.taskId &&
          ack.result.executionId === workerA.executionId
        );
      },
      { timeout: 30000, timeoutMsg: "SteerWorker 未返回绑定目标 A 的 accepted 结果" },
    );
    const acceptedAck = await readLatestDirectSteerAck();
    expect(acceptedAck?.result?.delivery).toBe("steered");
    // 直达纠偏本身不额外唤醒主模型：A 仍处于受控流，没有新增主模型请求。
    expect(await getUpstreamRequestRecordCount()).toBe(beforeSteerCount);
    expect(await mainRequestsContain(CORRECTION_A)).toBe(false);

    // 放行 A 的首轮流，安全边界后下一请求必须带 user_direct_steer 正文并保留上下文。
    await releaseControlledReplay("dws-a-first");
    await waitForUpstreamRequest(
      { includes: ["E2E_DWS_DIRECT_CORRECTION_A"] },
      "Worker A 安全边界后没有收到 user_direct_steer 正文",
      90000,
    );
    await waitForFixtureRequests(["dws-a-steered"]);
    expect(await mainRequestsContain(CORRECTION_A)).toBe(false);

    // ── DWS03：选中时绑定的 B 随后完成，旧代次纠偏返回 completed/staleGeneration 且不误投 ──
    await openStatusCapsule("activity");
    const workerBSelected = await waitForDirectSteerSubagent(
      (row) => row.title.includes("DWS worker B") && row.steerVisible,
      60000,
      "Agent A 完成后 Worker B 行不再可见",
    );
    await clickDirectSteerSubagent(workerBSelected);
    await waitForDirectWorkerSteerBanner(
      (banner) =>
        banner.exists &&
        banner.targetAgentId === workerBSelected.taskId &&
        banner.targetExecutionId === workerBSelected.executionId,
      30000,
      "选中 Worker B 后目标横幅未绑定其 executionId",
    );
    await releaseControlledReplay("dws-b-first");
    await browser.waitUntil(
      async () => {
        const controls = await readDirectSteerSubagentControls();
        return !controls.some((row) => row.executionId === workerBSelected.executionId);
      },
      { timeout: 90000, timeoutMsg: "Worker B 完成后没有从运行中列表收口" },
    );
    await waitForDirectWorkerSteerBanner(
      (banner) => banner.exists && banner.targetStale,
      30000,
      "目标 Worker B 已结束后横幅没有标记旧代次",
    );

    await setV4ComposerText(CORRECTION_B_OLD);
    await clickV4Send();
    await browser.waitUntil(
      async () => {
        const ack = await readLatestDirectSteerAck();
        return (
          ack?.result?.type === "steerWorker" &&
          (ack.result.status === "completed" || ack.result.status === "staleGeneration") &&
          ack.result.agentId === workerBSelected.taskId &&
          ack.result.executionId === workerBSelected.executionId
        );
      },
      { timeout: 30000, timeoutMsg: "旧代次 steerWorker 没有返回 completed/staleGeneration" },
    );
    // 不误回主模型、不复活：草稿保留且主会话不产生该纠偏请求/气泡。
    await waitForV4ComposerText(
      CORRECTION_B_OLD,
      "旧代次纠偏未投递后草稿没有保留",
      15000,
    );
    await waitForDirectWorkerSteerBanner(
      (banner) =>
        banner.exists &&
        (banner.status.includes("已结束") || banner.status.includes("代次")) &&
        banner.clearVisible,
      15000,
      "旧代次纠偏后 Composer 没有展示结束/代次提示",
    );
    expect(await mainRequestsContain(CORRECTION_B_OLD)).toBe(false);
    expect(await readV4TimelineRowsText()).not.toContain(CORRECTION_B_OLD);
    await waitForV4ConversationState(
      (snapshot) => snapshot.state !== "streaming",
      "旧代次纠偏误启动了主模型 turn",
      15000,
    );
    await clickDirectWorkerSteerClear();
    await waitForDirectWorkerSteerBanner((banner) => !banner.exists, 15000, "清除直达纠偏目标失败");

    // ── DWS02：开启精准取消（独立于入口 Decider），长 Bash 确认停止后才转向 ─────────────
    await clickTestIdByDom(TID_TASK_SETTINGS_BUTTON, { timeout: 15000 });
    await $(`[data-testid="${TID_SETTINGS_PAGE}"]`).waitForDisplayed({ timeout: 15000 });
    const nav = testId(TID_SETTINGS_SECTION_NAV, "modelCollaboration");
    await clickTestIdByDom(nav, {
      timeout: 15000,
      timeoutMsg: "设置页没有模型与协作入口",
    });
    await waitForTestIdByDom(TID_SETTINGS_MODEL_COLLABORATION_TOOL_CANCELLATION_SWITCH, {
      timeout: 30000,
    });
    if (
      (await $(
        `[data-testid="${TID_SETTINGS_MODEL_COLLABORATION_TOOL_CANCELLATION_SWITCH}"]`,
      ).getAttribute("aria-checked")) !== "true"
    ) {
      await clickTestIdByDom(TID_SETTINGS_MODEL_COLLABORATION_TOOL_CANCELLATION_SWITCH, {
        timeout: 15000,
      });
    }
    await browser.waitUntil(async () => (await readSettings()).workerToolCancellationEnabled === true, {
      timeout: 15000,
      timeoutMsg: "精准取消开关没有写入 setting.json",
    });
    expect((await readSettings()).entryDecider?.enabled).not.toBe(true);
    await clickTestIdByDom(TID_SETTINGS_BACK_BUTTON, { timeout: 15000 });

    await sendV4PromptAndWaitAccepted(
      `${LAUNCH_C}: launch one background worker that runs a long Bash.`,
      LAUNCH_C,
      "DWS 取消场景用户消息没有进入 timeline",
      90000,
    );
    await waitForV4AssistantMessageContaining("E2E_DWS_C_LAUNCHED", 90000);
    await openRunningSubagentCapsule(90000);
    const workerC = await waitForDirectSteerSubagent(
      (row) => row.title.includes("DWS worker C cancel") && row.steerVisible,
      90000,
      "没有出现可直达纠偏的 DWS worker C",
    );
    await waitForFixtureRequests(["dws-c-bash"]);
    const bashStartedPath = join(DEFAULT_WORKSPACE, BASH_STARTED_FILE);
    await browser.waitUntil(
      async () => {
        try {
          await access(bashStartedPath);
          return true;
        } catch {
          return false;
        }
      },
      { timeout: 60000, timeoutMsg: "Worker C 的长 Bash 没有启动（缺少标记文件）" },
    );

    await clickDirectSteerSubagent(workerC);
    await waitForDirectWorkerSteerBanner(
      (banner) =>
        banner.exists &&
        banner.targetAgentId === workerC.taskId &&
        banner.targetExecutionId === workerC.executionId,
      30000,
      "选中 Worker C 后目标横幅未绑定其执行代次",
    );
    await setV4ComposerText(CORRECTION_C);
    await clickV4Send();
    await browser.waitUntil(
      async () => {
        const ack = await readLatestDirectSteerAck();
        return (
          ack?.result?.type === "steerWorker" &&
          ack.result.status === "accepted" &&
          ack.result.agentId === workerC.taskId &&
          ack.result.executionId === workerC.executionId &&
          ack.result.cancellation?.status === "cancelled"
        );
      },
      { timeout: 30000, timeoutMsg: "精准取消没有确认后转向 accepted 结果" },
    );
    const cancelAck = await readLatestDirectSteerAck();
    expect(cancelAck?.result?.cancellation?.toolName).toBe("Bash");
    expect(cancelAck?.result?.delivery).toBe("steered");
    await waitForUpstreamRequest(
      { includes: ["E2E_DWS_DIRECT_CORRECTION_C", "toolu_e2e_dws_c_long_bash"] },
      "精准取消后 Worker C 没有收到直达纠偏并保留上下文",
      90000,
    );
    await waitForFixtureRequests(["dws-c-steered"]);
    await waitForV4ComposerText("", "精准取消转向 accepted 后 Composer 没有清空", 30000);
    // 入口 Decider 与精准取消开关保持独立。
    expect((await readSettings()).entryDecider?.enabled).not.toBe(true);
    await clickDirectWorkerSteerClear();
    await waitForDirectWorkerSteerBanner((banner) => !banner.exists, 15000);

    // ── DWS08：Worker D 运行且已选中时验证宽窄屏、深浅主题、中英文可读性 ────────────────
    await sendV4PromptAndWaitAccepted(
      `${LAUNCH_D}: launch one background worker to hold for stop verification.`,
      LAUNCH_D,
      "DWS 停止场景用户消息没有进入 timeline",
      90000,
    );
    await waitForV4AssistantMessageContaining("E2E_DWS_D_LAUNCHED", 90000);
    await openRunningSubagentCapsule(90000);
    const workerD = await waitForDirectSteerSubagent(
      (row) => row.title.includes("DWS worker D stop") && row.steerVisible,
      90000,
      "没有出现可直达纠偏的 DWS worker D",
    );
    await clickDirectSteerSubagent(workerD);
    await waitForDirectWorkerSteerBanner(
      (banner) =>
        banner.exists &&
        banner.targetAgentId === workerD.taskId &&
        banner.targetExecutionId === workerD.executionId,
      30000,
      "选中 Worker D 后目标横幅未绑定其执行代次",
    );
    await waitForFixtureRequests(["dws-d-held"]);

    const htmlClasses = await browser.execute(() =>
      [...document.documentElement.classList].filter((value) => value.startsWith("platform-")),
    );
    const originalInnerWidth = await browser.execute(() => window.innerWidth);
    try {
      for (const width of [1200, 390]) {
        await browser.electron.execute(async (electron, targetWidth) => {
          const window = electron.BrowserWindow.getAllWindows().find((candidate) =>
            candidate.isVisible(),
          );
          if (!window) throw new Error("No visible renderer");
          if (!window.webContents.debugger.isAttached()) window.webContents.debugger.attach("1.3");
          await window.webContents.debugger.sendCommand("Emulation.setDeviceMetricsOverride", {
            width: targetWidth,
            height: 844,
            deviceScaleFactor: 1,
            mobile: false,
          });
        }, width);
        await browser.execute(
          (targetWidth, classes) => {
            for (const value of classes) {
              document.documentElement.classList.toggle(value, targetWidth !== 390);
            }
          },
          width,
          htmlClasses,
        );
        await browser.waitUntil(
          () => browser.execute((expectedWidth) => window.innerWidth === expectedWidth, width),
          { timeout: 10000, timeoutMsg: `设备宽度模拟没有生效: ${width}` },
        );
        if (width === 390) {
          // 窄屏窗口 resize 后，桌面 shell 的自动收起侧栏有 300ms 防抖与宽度过渡；
          // 等布局收敛到横幅完整落在视口内再检查，避免把过渡中间态当成溢出。
          await browser.waitUntil(
            () =>
              browser.execute((bannerId) => {
                const banner = document.querySelector<HTMLElement>(`[data-testid="${bannerId}"]`);
                if (!banner) return false;
                const rect = banner.getBoundingClientRect();
                return (
                  rect.left >= 0 &&
                  rect.right <= window.innerWidth + 1 &&
                  document.documentElement.scrollWidth <= window.innerWidth + 1
                );
              }, "v4-direct-worker-steer-banner"),
            { timeout: 10000, timeoutMsg: "390 窄屏下侧栏没有自动收起或横幅未回到视口内" },
          );
        }
        for (const theme of ["zai-light", "zai-dark"]) {
          for (const locale of ["zh-CN", "en-US"]) {
            await browser.execute(
              (nextTheme, nextLocale) => {
                const actions = (
                  window as typeof window & {
                    __testActions?: { setTheme(value: string): void; setLocale(value: string): void };
                  }
                ).__testActions;
                if (!actions) throw new Error("Missing UI test actions");
                actions.setTheme(nextTheme);
                actions.setLocale(nextLocale);
              },
              theme,
              locale,
            );
            await browser.waitUntil(() =>
              browser.execute(
                (nextTheme, nextLocale) =>
                  document.documentElement.classList.contains(`theme-${nextTheme}`) &&
                  document.documentElement.lang === nextLocale,
                theme,
                locale,
              ),
            );
            const banner = await readDirectWorkerSteerBanner();
            expect(banner.exists).toBe(true);
            expect(banner.text).toContain(locale === "zh-CN" ? "直达纠偏" : "Direct steer");
            expect(banner.text).toContain("DWS worker D stop");
            if (locale === "zh-CN") {
              expect(banner.text).toContain("纠偏目标");
            } else {
              expect(banner.text).toContain("Correction target");
            }
            const overflow = await browser.execute((bannerId) => {
              const element = document.querySelector<HTMLElement>(`[data-testid="${bannerId}"]`);
              if (!element) return null;
              const rect = element.getBoundingClientRect();
              return {
                left: rect.left,
                right: rect.right,
                width: window.innerWidth,
                scrollWidth: document.documentElement.scrollWidth,
              };
            }, "v4-direct-worker-steer-banner");
            if (!overflow) throw new Error("Missing direct steer banner");
            expect(overflow.left).toBeGreaterThanOrEqual(0);
            expect(overflow.right).toBeLessThanOrEqual(overflow.width + 1);
            expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.width + 1);
            await browser.saveScreenshot(
              join(
                process.env.ZCODE_E2E_ARTIFACT_DIR!,
                `direct-worker-steer-${width}-${theme}-${locale}.png`,
              ),
            );
          }
        }
      }
    } finally {
      await browser.electron.execute(async (electron) => {
        const window = electron.BrowserWindow.getAllWindows().find((candidate) =>
          candidate.isVisible(),
        );
        if (window?.webContents.debugger.isAttached())
          await window.webContents.debugger.sendCommand("Emulation.clearDeviceMetricsOverride");
      });
      await browser.waitUntil(
        () =>
          browser.execute(
            (expectedWidth) => window.innerWidth === expectedWidth,
            originalInnerWidth,
          ),
        { timeout: 10000, timeoutMsg: "清除设备视口模拟后窗口宽度没有恢复" },
      );
      await browser.execute(
        (classes) => document.documentElement.classList.add(...classes),
        htmlClasses,
      );
      await browser.execute(() => {
        (window as typeof window & { __testActions?: { setLocale(value: string): void } })
          .__testActions?.setLocale("zh-CN");
      });
      // 根因：390px 窄屏触发桌面 shell 自动收起侧栏，窗口放大后按产品策略不会自动展开。
      // 不恢复会把收起态泄漏给下一条用例，使 prepareV4ConversationE2E 的 startDraftFromProject
      // 等待项目行可见超时。这里像真实用户一样点击侧栏开关并等宽度过渡结束，不改产品策略。
      const sidebarExpanded = () =>
        browser.execute(() => {
          const shell = document.querySelector('[data-workspace-shell="true"]');
          return shell
            ? Number.parseFloat(
                getComputedStyle(shell).getPropertyValue("--workspace-sidebar-panel-width"),
              ) > 200
            : false;
        });
      if (!(await sidebarExpanded())) {
        const sidebarToggle = $(
          'button[aria-label="Toggle sidebar"], button[aria-label="切换侧边栏"]',
        );
        await sidebarToggle.waitForClickable({ timeout: 10000 });
        await sidebarToggle.click();
      }
      await browser.waitUntil(sidebarExpanded, {
        timeout: 10000,
        timeoutMsg: "窄屏视口验收后侧栏没有恢复展开",
      });
      await browser.waitUntil(
        () =>
          browser.execute(() => {
            const panel = document.querySelector('[data-workspace-sidebar-panel="true"]');
            return !panel || panel.getAnimations().length === 0;
          }),
        { timeout: 10000, timeoutMsg: "恢复侧栏展开后宽度过渡没有结束" },
      );
    }

    // ── 显式整体停止：复用既有 strict stopSubagent(taskId, executionId) ────────────────
    await openStatusCapsule("activity");
    const stopControl = await waitForDirectSteerSubagent(
      (row) =>
        row.executionId === workerD.executionId &&
        row.stopVisible &&
        row.stopVisible,
      30000,
      "Worker D 停止入口不可见",
    );
    const stopAck = await clickRunningSubagentStop({
      childSessionId: stopControl.childSessionId,
      taskId: stopControl.taskId,
      executionId: stopControl.executionId,
      title: stopControl.title,
      stopVisible: stopControl.stopVisible,
      stopDisabled: stopControl.steerDisabled,
    });
    expect(stopAck.status).toBe("accepted");
    await browser.waitUntil(
      async () => {
        const controls = await readDirectSteerSubagentControls();
        return !controls.some((row) => row.executionId === workerD.executionId);
      },
      { timeout: 90000, timeoutMsg: "显式整体停止后 Worker D 没有退出运行中列表" },
    );

    // ── DWS04/06：命令层 ACK 丢失 → 原 commandId 查询对账、防重发、草稿结算与 Worker 结束后的手动查询入口 ──
    // 停止 Worker D 后目标选择仍在（stale 横幅），先清除以免普通提示被当成直达纠偏。
    await clickDirectWorkerSteerClear();
    await waitForDirectWorkerSteerBanner(
      (banner) => !banner.exists,
      15000,
      "停止 Worker D 后清除直达纠偏目标失败",
    );
    await clearCommandFaultPlan();
    await sendV4PromptAndWaitAccepted(
      `${LAUNCH_E}: launch one background worker for fault reconciliation.`,
      LAUNCH_E,
      "DWS 故障对账场景用户消息没有进入 timeline",
      90000,
    );
    await waitForV4AssistantMessageContaining("E2E_DWS_E_LAUNCHED", 90000);
    await openRunningSubagentCapsule(90000);
    const workerE = await waitForDirectSteerSubagent(
      (row) => row.title.includes("DWS worker E fault") && row.steerVisible,
      90000,
      "没有出现可直达纠偏的 DWS worker E",
    );
    await waitForFixtureRequests(["dws-e-held"]);
    await clickDirectSteerSubagent(workerE);
    await waitForDirectWorkerSteerBanner(
      (banner) =>
        banner.exists &&
        banner.targetAgentId === workerE.taskId &&
        banner.targetExecutionId === workerE.executionId,
      30000,
      "选中 Worker E 后目标横幅未绑定其执行代次",
    );

    // 故障①：真实发送（CLI 已执行）后丢弃 ACK；前 1 次原命令查询返回 unknown。
    await setCommandFaultPlan({ type: "steerWorker", dropAck: true, queryMissCount: 1 });
    await setV4ComposerText(CORRECTION_E1);
    await clickV4Send();
    await waitForV4ComposerText(CORRECTION_E1, "ACK 丢失后草稿没有保留", 30000);
    await waitForDirectWorkerSteerBanner(
      (banner) =>
        banner.exists &&
        banner.stateKind === "unknown" &&
        banner.queryVisible &&
        !banner.queryDisabled,
      30000,
      "ACK 丢失且查询未命中后横幅没有展示未知状态与查询入口",
    );
    const faultPlan = await readCommandFaultPlan();
    expect(faultPlan?.consumed).toBe(true);
    expect(faultPlan?.faultedCommandId).toBeTruthy();
    // DWS04：unknown 阻塞重复提交，不产生第二个 steerWorker 命令/ACK。
    const beforeDuplicateAck = await readLatestDirectSteerAck();
    await clickV4Send();
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(await readLatestDirectSteerAck()).toEqual(beforeDuplicateAck);
    await waitForV4ComposerText(CORRECTION_E1, "重复提交被阻塞后草稿应保持", 15000);

    // 用户改写草稿后，点击横幅「查询结果」按原 commandId 恢复 accepted：新草稿保留、不重发。
    await setV4ComposerText(REWRITE_E1);
    await clickDirectWorkerSteerQuery();
    await waitForDirectWorkerSteerBanner(
      (banner) => banner.exists && banner.stateKind === "accepted",
      30000,
      "按原 commandId 查询恢复后横幅没有展示已送达",
    );
    await waitForV4ComposerText(REWRITE_E1, "查询恢复送达后不应清掉用户改写的新草稿", 15000);
    expect(await mainRequestsContain(CORRECTION_E1)).toBe(false);
    expect(await mainRequestsContain(REWRITE_E1)).toBe(false);

    // 故障②（退修 B2）：无结果 ACK（传输 accepted 但无 steerWorker 业务结果）作为弱信号进入
    // unknown，随后自动按原 commandId 查询恢复 accepted；原文草稿必须被结算清空且不产生第二条命令。
    await setV4ComposerText(CORRECTION_E3);
    const acksBeforeE3 = await countDirectSteerCommandAcks();
    await setCommandFaultPlan({ type: "steerWorker", stripAckResult: true });
    await clickV4Send();
    await waitForV4ComposerText(
      "",
      "无结果 ACK 经原命令查询恢复 accepted 后原文草稿没有清空",
      30000,
    );
    await waitForDirectWorkerSteerBanner(
      (banner) => banner.exists && banner.stateKind === "accepted",
      30000,
      "无结果 ACK 查询恢复后横幅没有展示已送达",
    );
    const stripPlan = await readCommandFaultPlan();
    expect(stripPlan?.consumed).toBe(true);
    expect(stripPlan?.faultedCommandId).toBeTruthy();
    expect(await countDirectSteerCommandAcks()).toBe(acksBeforeE3 + 1);

    // 故障③（退修 B2）：真实发送已执行但 ACK 丢失暂不抛错，先点横幅查询得到 accepted，
    // 再放行迟到失败；账本已收敛为 accepted 时仍须在草稿恢复后结算清空原文，且不产生第二条命令。
    await setV4ComposerText(CORRECTION_E4);
    const acksBeforeE4 = await countDirectSteerCommandAcks();
    await setCommandFaultPlan({ type: "steerWorker", dropAck: true, holdAckThrow: true });
    await clickV4Send();
    await browser.waitUntil(async () => (await readCommandFaultPlan())?.consumed === true, {
      timeout: 30000,
      timeoutMsg: "迟到失败场景真实发送没有完成并进入 ACK 丢失等待",
    });
    await waitForDirectWorkerSteerBanner(
      (banner) =>
        banner.exists &&
        banner.stateKind === "sending" &&
        banner.queryVisible &&
        !banner.queryDisabled,
      30000,
      "迟到失败场景横幅没有展示发送中查询入口",
    );
    await clickDirectWorkerSteerQuery();
    await waitForDirectWorkerSteerBanner(
      (banner) => banner.exists && banner.stateKind === "accepted",
      30000,
      "原命令查询先到 accepted 后横幅没有展示已送达",
    );
    await releaseCommandFaultAckThrow();
    await waitForV4ComposerText(
      "",
      "查询先到 accepted 后迟到传输失败未结算原文草稿",
      30000,
    );
    expect(await countDirectSteerCommandAcks()).toBe(acksBeforeE4 + 1);
    expect((await readLatestDirectSteerAck())?.status).toBe("transport-error");

    // 故障④（退修 B2）：先到 accepted 后用户改写草稿，再放行迟到失败；结算只能按冻结原文校验，
    // 不得清掉用户改写的新草稿，也不得因此重发命令。
    await setV4ComposerText(CORRECTION_E5);
    const acksBeforeE5 = await countDirectSteerCommandAcks();
    await setCommandFaultPlan({ type: "steerWorker", dropAck: true, holdAckThrow: true });
    await clickV4Send();
    await browser.waitUntil(async () => (await readCommandFaultPlan())?.consumed === true, {
      timeout: 30000,
      timeoutMsg: "改写保护场景真实发送没有完成并进入 ACK 丢失等待",
    });
    await waitForDirectWorkerSteerBanner(
      (banner) =>
        banner.exists &&
        banner.stateKind === "sending" &&
        banner.queryVisible &&
        !banner.queryDisabled,
      30000,
      "改写保护场景横幅没有展示发送中查询入口",
    );
    await clickDirectWorkerSteerQuery();
    await waitForDirectWorkerSteerBanner(
      (banner) => banner.exists && banner.stateKind === "accepted",
      30000,
      "改写保护场景查询先到 accepted 后横幅没有展示已送达",
    );
    await setV4ComposerText(REWRITE_E5);
    await releaseCommandFaultAckThrow();
    await waitForDirectSteerComposerIdle();
    await waitForV4ComposerText(
      REWRITE_E5,
      "先到 accepted 后迟到失败清掉了用户改写的新草稿",
      15000,
    );
    expect(await countDirectSteerCommandAcks()).toBe(acksBeforeE5 + 1);
    expect((await readLatestDirectSteerAck())?.status).toBe("transport-error");

    // 故障⑤：同目标再次纠偏（原文未改写），查询未命中后放行 Worker E 完成 → 运行行消失，
    // 横幅仍需提供可达的手动查询入口；查询恢复 accepted 后清掉未改写的原文草稿。
    await setV4ComposerText(CORRECTION_E2);
    await setCommandFaultPlan({ type: "steerWorker", dropAck: true, queryMissCount: 1 });
    await clickV4Send();
    await waitForV4ComposerText(CORRECTION_E2, "第二次 ACK 丢失后草稿没有保留", 30000);
    await waitForDirectWorkerSteerBanner(
      (banner) => banner.exists && banner.stateKind === "unknown" && banner.queryVisible,
      30000,
      "第二次 ACK 丢失后横幅没有展示未知状态与查询入口",
    );
    await releaseControlledReplay("dws-e-held");
    await waitForFixtureRequests(["dws-e-steered"]);
    // 提交后活动浮层已被外部点击关闭，重新打开才能真实观察到运行行退出而非空列表假通过。
    // Worker 可能已收口到无 Stop 控件，这里只开 Activity 浮层，不要求仍有运行中行。
    await openStatusCapsule("activity", 30000);
    await browser.waitUntil(
      async () => {
        const controls = await readDirectSteerSubagentControls();
        return !controls.some((row) => row.executionId === workerE.executionId);
      },
      { timeout: 90000, timeoutMsg: "Worker E 完成后没有从运行中列表收口" },
    );
    await waitForDirectWorkerSteerBanner(
      (banner) =>
        banner.exists &&
        banner.targetStale &&
        banner.stateKind === "unknown" &&
        banner.queryVisible,
      30000,
      "Worker 已结束不在运行列表时横幅没有可达的手动查询入口",
    );
    // Worker E 的下一请求只收到一次纠偏正文（E1–E5 各一次），证明查询对账没有盲重发；
    // 用户改写草稿从未投递给 Worker 或主模型。
    const steeredRequests = await getUpstreamRequestEvidence({
      includes: [CORRECTION_E1],
    });
    expect(steeredRequests.length).toBe(1);
    const steeredJson = JSON.stringify(steeredRequests[0]?.requestJson);
    expect(steeredJson).toContain(CORRECTION_E2);
    expect(steeredJson).toContain(CORRECTION_E3);
    expect(steeredJson).toContain(CORRECTION_E4);
    expect(steeredJson).toContain(CORRECTION_E5);
    expect(steeredJson).not.toContain(REWRITE_E1);
    expect(steeredJson).not.toContain(REWRITE_E5);
    expect(await countUpstreamRequestsContaining(CORRECTION_E1)).toBe(1);
    expect(await countUpstreamRequestsContaining(CORRECTION_E2)).toBe(1);
    expect(await countUpstreamRequestsContaining(CORRECTION_E3)).toBe(1);
    expect(await countUpstreamRequestsContaining(CORRECTION_E4)).toBe(1);
    expect(await countUpstreamRequestsContaining(CORRECTION_E5)).toBe(1);
    expect(await countUpstreamRequestsContaining(REWRITE_E1)).toBe(0);
    expect(await countUpstreamRequestsContaining(REWRITE_E5)).toBe(0);
    expect(await mainRequestsContain(CORRECTION_E2)).toBe(false);
    expect(await mainRequestsContain(CORRECTION_E3)).toBe(false);
    expect(await mainRequestsContain(CORRECTION_E4)).toBe(false);
    expect(await mainRequestsContain(CORRECTION_E5)).toBe(false);
    expect(await mainRequestsContain(REWRITE_E5)).toBe(false);

    await clickDirectWorkerSteerQuery();
    await waitForDirectWorkerSteerBanner(
      (banner) => banner.exists && banner.stateKind === "accepted",
      30000,
      "Worker 结束后手动查询没有恢复 accepted",
    );
    await waitForV4ComposerText("", "查询恢复送达后未改写的原文草稿没有清空", 15000);
    await clearCommandFaultPlan();
    await clickDirectWorkerSteerClear();
    await waitForDirectWorkerSteerBanner((banner) => !banner.exists, 15000);
  });

  it("C 批：取消未确认显式停止、受控状态回执与输入边界不误投主模型", async function () {
    this.timeout(600_000);
    await prepareV4ConversationE2E();
    await pinE2ELocale("zh-CN");
    await ensureToolCrossProductFullAccessMode();

    // ── DWS07：附件与会话引用阻止直达提交，保留正文与上下文且不回落主模型 ─────────────
    await sendV4PromptAndWaitAccepted(
      `${LAUNCH_F}: launch one background worker for input boundary checks.`,
      LAUNCH_F,
      "DWS 输入边界场景用户消息没有进入 timeline",
      90000,
    );
    await waitForV4AssistantMessageContaining("E2E_DWS_F_LAUNCHED", 90000);
    await openRunningSubagentCapsule(90000);
    const workerF = await waitForDirectSteerSubagent(
      (row) => row.title.includes("DWS worker F") && row.steerVisible,
      90000,
      "没有出现可直达纠偏的 DWS worker F",
    );
    await waitForFixtureRequests(["dws-f-held"]);
    await clickDirectSteerSubagent(workerF);
    await waitForDirectWorkerSteerBanner(
      (banner) =>
        banner.exists &&
        banner.targetAgentId === workerF.taskId &&
        banner.targetExecutionId === workerF.executionId,
      30000,
      "选中 Worker F 后目标横幅未绑定其执行代次",
    );

    // 附件边界：阻止提交、本地化提示、正文与附件都保留，不产生 steerWorker 或主模型请求。
    const acksBeforeF = await countDirectSteerCommandAcks();
    await pasteV4ComposerImageAttachment(BOUNDARY_ATTACHMENT_F);
    await setV4ComposerText(CORRECTION_F_ATTACH);
    await clickV4Send();
    await waitForToastContaining(
      "直达纠偏仅支持纯文本",
      "带附件提交直达纠偏没有本地化阻止提示",
    );
    await waitForV4ComposerText(
      CORRECTION_F_ATTACH,
      "附件边界阻止提交后正文草稿没有保留",
      15000,
    );
    await browser.waitUntil(async () => (await readComposerAttachmentCount()) === 1, {
      timeout: 15000,
      timeoutMsg: "附件边界阻止提交后附件被静默丢弃",
    });
    expect(await countDirectSteerCommandAcks()).toBe(acksBeforeF);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(await countDirectSteerCommandAcks()).toBe(acksBeforeF);
    expect(await mainRequestsContain(CORRECTION_F_ATTACH)).toBe(false);
    expect(await readV4TimelineRowsText()).not.toContain(CORRECTION_F_ATTACH);

    await removeV4ComposerAttachmentAt(0);
    await browser.waitUntil(async () => (await readComposerAttachmentCount()) === 0, {
      timeout: 15000,
      timeoutMsg: "移除测试附件后 composer 仍有残留附件",
    });
    await setV4ComposerText("");
    await waitForToastCleared("直达纠偏仅支持纯文本");

    // 会话引用/上下文边界：真实划词加入引用后提交仍被阻止，正文与引用保留且不回落主模型。
    // 支持选区注释的会话里会话引用由 comment（选区注释）动作承载。
    await dragSelectMainTimelineText("E2E_DWS_F_LAUNCHED");
    await clickSelectionAction("comment");
    await $("[data-conversation-selection-comment-input]").waitForDisplayed({ timeout: 5000 });
    await typeSelectionComment("E2E_DWS_BOUNDARY_F_QUOTE_COMMENT");
    await browser.keys("Enter");
    await $("[data-conversation-selection-comment-editor]").waitForDisplayed({ reverse: true });
    await browser.waitUntil(async () => (await readMainComposerSelectionChip()).count === 1, {
      timeout: 15000,
      timeoutMsg: "划词加入任务后 composer 引用 chip 没有出现",
    });
    await setV4ComposerText(CORRECTION_F_QUOTE);
    await clickV4Send();
    await waitForToastContaining(
      "直达纠偏仅支持纯文本",
      "带会话引用提交直达纠偏没有本地化阻止提示",
    );
    await waitForV4ComposerText(
      CORRECTION_F_QUOTE,
      "会话引用边界阻止提交后正文草稿没有保留",
      15000,
    );
    expect((await readMainComposerSelectionChip()).count).toBe(1);
    expect(await countDirectSteerCommandAcks()).toBe(acksBeforeF);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(await countDirectSteerCommandAcks()).toBe(acksBeforeF);
    expect(await mainRequestsContain(CORRECTION_F_QUOTE)).toBe(false);
    expect(await readV4TimelineRowsText()).not.toContain(CORRECTION_F_QUOTE);

    await browser.execute(() => {
      const chip = document.querySelector<HTMLElement>(
        "[data-conversation-selection-reference-count]",
      );
      chip?.querySelector<HTMLButtonElement>("button")?.click();
    });
    await browser.waitUntil(async () => (await readMainComposerSelectionChip()).count === null, {
      timeout: 15000,
      timeoutMsg: "移除测试引用后 composer 引用 chip 仍在",
    });
    await setV4ComposerText("");
    await waitForV4ComposerText("", "清理输入边界测试草稿失败", 15000);
    await clickDirectWorkerSteerClear();
    await waitForDirectWorkerSteerBanner(
      (banner) => !banner.exists,
      15000,
      "清除 Worker F 目标失败",
    );

    // ── DWS05：受控合成 ACK 在真实上行前截断触发 cancellationUnconfirmed；仅显式点击停止整个 Worker ──
    await sendV4PromptAndWaitAccepted(
      `${LAUNCH_G}: launch one background worker for unconfirmed cancellation checks.`,
      LAUNCH_G,
      "DWS 取消未确认场景用户消息没有进入 timeline",
      90000,
    );
    await waitForV4AssistantMessageContaining("E2E_DWS_G_LAUNCHED", 90000);
    await openRunningSubagentCapsule(90000);
    const workerG = await waitForDirectSteerSubagent(
      (row) => row.title.includes("DWS worker G") && row.steerVisible,
      90000,
      "没有出现可直达纠偏的 DWS worker G",
    );
    await waitForFixtureRequests(["dws-g-held"]);
    await clickDirectSteerSubagent(workerG);
    await waitForDirectWorkerSteerBanner(
      (banner) =>
        banner.exists &&
        banner.targetAgentId === workerG.taskId &&
        banner.targetExecutionId === workerG.executionId,
      30000,
      "选中 Worker G 后目标横幅未绑定其执行代次",
    );
    const acksBeforeG = await countDirectSteerCommandAcks();
    // 首条用例的 Worker D 已产生一次 stopSubagent ACK，这里按本段基线做相对计数。
    const stopsBeforeG = await countStopSubagentCommandAcks();
    await setCommandFaultPlan({
      type: "steerWorker",
      recordCommands: true,
      synthesizeAck: {
        ackStatus: "accepted",
        resultStatus: "cancellationUnconfirmed",
        cancellation: {
          toolCallId: UNCONFIRMED_TOOL_CALL_ID,
          status: "unconfirmed",
          toolName: "Bash",
        },
      },
    });
    await setV4ComposerText(CORRECTION_G);
    await clickV4Send();
    await waitForV4ComposerText(
      CORRECTION_G,
      "cancellationUnconfirmed 后纠偏草稿没有保留",
      30000,
    );
    await waitForDirectWorkerSteerBanner(
      (banner) => banner.exists && banner.stateKind === "cancellationUnconfirmed",
      30000,
      "受控 cancellationUnconfirmed 后横幅没有展示正在停止（未确认）",
    );
    // 发送点击会关闭活动浮层，重新打开后核对运行行也同步展示未确认状态与显式停止入口。
    await openRunningSubagentCapsule(30000);
    const rowG = await waitForDirectSteerSubagent(
      (row) =>
        row.executionId === workerG.executionId &&
        row.steerStateKind === "cancellationUnconfirmed",
      30000,
      "受控 cancellationUnconfirmed 后 Worker G 行没有展示未确认状态",
    );
    expect(rowG.steerDisabled).toBe(true);
    expect(rowG.steerState).toContain("正在停止（未确认）");
    expect(rowG.steerState).toContain("Bash");
    expect(rowG.steerState).toContain(UNCONFIRMED_TOOL_CALL_ID);
    expect(rowG.steerState).toContain("可能已产生副作用");
    expect(rowG.stopWholeVisible).toBe(true);
    expect(rowG.stopWholeText).toContain("停止整个 Worker");
    const bannerG = await readDirectWorkerSteerBanner();
    expect(bannerG.status).toContain("正在停止（未确认）");
    expect(bannerG.status).toContain("Bash");
    expect(bannerG.status).toContain(UNCONFIRMED_TOOL_CALL_ID);
    expect(bannerG.status).toContain("可能已产生副作用");
    expect(bannerG.stopWholeVisible).toBe(true);
    expect(bannerG.stopWholeText).toContain("停止整个 Worker");

    const gAck = await readLatestDirectSteerAck();
    expect(gAck?.status).toBe("accepted");
    expect(gAck?.result?.status).toBe("cancellationUnconfirmed");
    expect(gAck?.result?.cancellation?.toolCallId).toBe(UNCONFIRMED_TOOL_CALL_ID);
    expect(gAck?.result?.cancellation?.status).toBe("unconfirmed");
    expect(gAck?.result?.cancellation?.toolName).toBe("Bash");
    expect(await countDirectSteerCommandAcks()).toBe(acksBeforeG + 1);
    const gRecords = await readCommandFaultRecords();
    expect(gRecords).toHaveLength(1);
    expect(gRecords[0]?.type).toBe("steerWorker");
    expect(gRecords[0]?.intercepted).toBe(true);
    expect(gRecords[0]?.payload.agentId).toBe(workerG.taskId);
    expect(gRecords[0]?.payload.executionId).toBe(workerG.executionId);
    expect(gRecords[0]?.payload.message).toBe(CORRECTION_G);
    // 未确认前不自动整体停止、不投递、不回落主模型；被截断正文没有进入 CLI/Worker/父模型。
    expect(await countStopSubagentCommandAcks()).toBe(stopsBeforeG);
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(await countStopSubagentCommandAcks()).toBe(stopsBeforeG);
    expect(await countDirectSteerCommandAcks()).toBe(acksBeforeG + 1);
    expect(
      (await readDirectSteerSubagentControls()).some(
        (row) => row.executionId === workerG.executionId,
      ),
    ).toBe(true);
    expect(await mainRequestsContain(CORRECTION_G)).toBe(false);
    expect(await readV4TimelineRowsText()).not.toContain(CORRECTION_G);
    expect(await countUpstreamRequestsContaining(CORRECTION_G)).toBe(0);

    // 未确认态阻止重复发送：不产生第二个 steerWorker，也不启动替代动作。
    await clickV4Send();
    await waitForToastContaining(
      "精准取消尚未确认",
      "cancellationUnconfirmed 重复提交没有展示阻止提示",
    );
    await waitForV4ComposerText(CORRECTION_G, "未确认态重复提交被阻止后草稿应保持", 15000);
    expect(await countDirectSteerCommandAcks()).toBe(acksBeforeG + 1);
    expect(await readCommandFaultRecords()).toHaveLength(1);
    expect(await countStopSubagentCommandAcks()).toBe(stopsBeforeG);

    // 仅用户显式点击「停止整个 Worker」才发送一次 strict stopSubagent；先保持发送观察「正在停止…」。
    await setCommandFaultPlan({ type: "stopSubagent", holdSend: true, recordCommands: true });
    await openRunningSubagentCapsule(30000);
    await clickDirectSteerStopWholeRow(workerG.taskId, workerG.executionId);
    await browser.waitUntil(async () => (await readCommandFaultPlan())?.consumed === true, {
      timeout: 15000,
      timeoutMsg: "显式整体停止没有进入真实发送前保持",
    });
    const stopRecordsDuring = await readCommandFaultRecords();
    expect(stopRecordsDuring).toHaveLength(1);
    expect(stopRecordsDuring[0]?.type).toBe("stopSubagent");
    expect(stopRecordsDuring[0]?.payload.taskId).toBe(workerG.taskId);
    expect(stopRecordsDuring[0]?.payload.executionId).toBe(workerG.executionId);
    expect(await countStopSubagentCommandAcks()).toBe(stopsBeforeG);
    const pendingRowG = await waitForDirectSteerSubagent(
      (row) => row.executionId === workerG.executionId && row.stopWholeDisabled,
      15000,
      "停止整个 Worker 等待期间行内按钮没有进入禁用/正在停止状态",
    );
    expect(pendingRowG.steerState).toContain("正在停止…");
    expect(pendingRowG.stopWholeText).toContain("正在停止…");
    const pendingBannerG = await waitForDirectWorkerSteerBanner(
      (banner) =>
        banner.exists &&
        banner.stopWholeVisible &&
        banner.stopWholeDisabled &&
        banner.stopWholeText.includes("正在停止…"),
      15000,
      "停止整个 Worker 等待期间横幅没有展示正在停止…",
    );
    expect(pendingBannerG.stopWholeText).toContain("正在停止…");
    // 其他执行代次的运行中 Worker 不受显式停止影响。
    expect(
      (await readDirectSteerSubagentControls()).some(
        (row) => row.executionId === workerF.executionId,
      ),
    ).toBe(true);

    await releaseCommandFaultSend();
    await browser.waitUntil(
      async () => (await countStopSubagentCommandAcks()) === stopsBeforeG + 1,
      {
        timeout: 30000,
        timeoutMsg: "放行后 stopSubagent 没有返回 ACK",
      },
    );
    const stopAck = await readLatestStopSubagentAck();
    expect(stopAck?.status).toBe("accepted");
    await browser.waitUntil(
      async () =>
        !(await readDirectSteerSubagentControls()).some(
          (row) => row.executionId === workerG.executionId,
        ),
      { timeout: 90000, timeoutMsg: "显式整体停止后 Worker G 没有退出运行中列表" },
    );
    const afterStopBanner = await waitForDirectWorkerSteerBanner(
      (banner) =>
        banner.exists &&
        banner.targetStale &&
        banner.stateKind === "cancellationUnconfirmed",
      30000,
      "Worker G 停止后横幅没有收敛为 stale 未确认状态",
    );
    expect(afterStopBanner.stopWholeVisible).toBe(false);
    expect(await readCommandFaultRecords()).toHaveLength(1);
    expect(await countStopSubagentCommandAcks()).toBe(stopsBeforeG + 1);
    expect(
      (await readDirectSteerSubagentControls()).some(
        (row) => row.executionId === workerF.executionId,
      ),
    ).toBe(true);
    await clearCommandFaultPlan();
    await clickDirectWorkerSteerClear();
    await waitForDirectWorkerSteerBanner(
      (banner) => !banner.exists,
      15000,
      "清除 Worker G 目标失败",
    );

    // 释放 Worker F 收尾，再进入受控状态回执场景。
    await releaseControlledReplay("dws-f-held");
    await browser.waitUntil(
      async () =>
        !(await readDirectSteerSubagentControls()).some(
          (row) => row.executionId === workerF.executionId,
        ),
      { timeout: 90000, timeoutMsg: "Worker F 完成后没有退出运行中列表" },
    );
    await waitForParentIdle("Worker F 完成后父会话没有回到空闲", 60000);

    // ── DWS04/06：受控合成 duplicate/noReceiver/rejected ACK 展示、草稿行为与无自动重发 ──
    await sendV4PromptAndWaitAccepted(
      `${LAUNCH_H}: launch one background worker for synthetic ack status checks.`,
      LAUNCH_H,
      "DWS 受控状态回执场景用户消息没有进入 timeline",
      90000,
    );
    await waitForV4AssistantMessageContaining("E2E_DWS_H_LAUNCHED", 90000);
    await openRunningSubagentCapsule(90000);
    const workerH = await waitForDirectSteerSubagent(
      (row) => row.title.includes("DWS worker H") && row.steerVisible,
      90000,
      "没有出现可直达纠偏的 DWS worker H",
    );
    await waitForFixtureRequests(["dws-h-held"]);
    await clickDirectSteerSubagent(workerH);
    await waitForDirectWorkerSteerBanner(
      (banner) =>
        banner.exists &&
        banner.targetAgentId === workerH.taskId &&
        banner.targetExecutionId === workerH.executionId,
      30000,
      "选中 Worker H 后目标横幅未绑定其执行代次",
    );

    // duplicate：ACK.status=duplicate 回放首次 accepted/queued 结果，按首次结果显示并清空本次草稿。
    const acksBeforeDup = await countDirectSteerCommandAcks();
    await setCommandFaultPlan({
      type: "steerWorker",
      recordCommands: true,
      synthesizeAck: { ackStatus: "duplicate", resultStatus: "accepted", delivery: "queued" },
    });
    await setV4ComposerText(CORRECTION_H_DUP);
    await clickV4Send();
    await waitForV4ComposerText("", "duplicate 回放 accepted 后草稿没有清空", 30000);
    await waitForDirectWorkerSteerBanner(
      (banner) => banner.exists && banner.stateKind === "accepted",
      30000,
      "duplicate 回放后横幅没有按首次结果显示已排队",
    );
    expect((await readDirectWorkerSteerBanner()).status).toContain("已加入 Worker 队列");
    const dupAck = await readLatestDirectSteerAck();
    expect(dupAck?.status).toBe("duplicate");
    expect(dupAck?.result?.status).toBe("accepted");
    expect(dupAck?.result?.delivery).toBe("queued");
    expect(await countDirectSteerCommandAcks()).toBe(acksBeforeDup + 1);
    const dupRecords = await readCommandFaultRecords();
    expect(dupRecords).toHaveLength(1);
    expect(dupRecords[0]?.intercepted).toBe(true);
    expect(dupRecords[0]?.payload.message).toBe(CORRECTION_H_DUP);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(await countDirectSteerCommandAcks()).toBe(acksBeforeDup + 1);

    // noReceiver：展示暂不可接收，保留草稿，不自动重试也不回落主模型。
    const acksBeforeNoReceiver = await countDirectSteerCommandAcks();
    await setCommandFaultPlan({
      type: "steerWorker",
      recordCommands: true,
      synthesizeAck: {
        ackStatus: "accepted",
        resultStatus: "noReceiver",
        reasonCode: "no_message_sink",
      },
    });
    await setV4ComposerText(CORRECTION_H_NORECEIVER);
    await clickV4Send();
    await waitForV4ComposerText(
      CORRECTION_H_NORECEIVER,
      "noReceiver 后纠偏草稿没有保留",
      30000,
    );
    await waitForDirectWorkerSteerBanner(
      (banner) => banner.exists && banner.stateKind === "noReceiver",
      30000,
      "noReceiver 后横幅没有展示暂不可接收",
    );
    expect((await readDirectWorkerSteerBanner()).status).toContain("暂不可接收");
    const noReceiverAck = await readLatestDirectSteerAck();
    expect(noReceiverAck?.status).toBe("accepted");
    expect(noReceiverAck?.result?.status).toBe("noReceiver");
    expect(noReceiverAck?.result?.agentId).toBe(workerH.taskId);
    expect(noReceiverAck?.result?.executionId).toBe(workerH.executionId);
    expect(await countDirectSteerCommandAcks()).toBe(acksBeforeNoReceiver + 1);
    const noReceiverRecords = await readCommandFaultRecords();
    expect(noReceiverRecords).toHaveLength(1);
    expect(noReceiverRecords[0]?.intercepted).toBe(true);
    expect(noReceiverRecords[0]?.payload.message).toBe(CORRECTION_H_NORECEIVER);
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(await countDirectSteerCommandAcks()).toBe(acksBeforeNoReceiver + 1);
    expect(await mainRequestsContain(CORRECTION_H_NORECEIVER)).toBe(false);
    expect(await readV4TimelineRowsText()).not.toContain(CORRECTION_H_NORECEIVER);

    // 领域 rejected：展示被拒绝与 reasonCode，保留草稿，不自动重试也不回落主模型。
    const acksBeforeRejected = await countDirectSteerCommandAcks();
    await setCommandFaultPlan({
      type: "steerWorker",
      recordCommands: true,
      synthesizeAck: { ackStatus: "failed", reasonCode: "fault.command.capabilityUnsupported" },
    });
    await setV4ComposerText(CORRECTION_H_REJECTED);
    await clickV4Send();
    await waitForV4ComposerText(
      CORRECTION_H_REJECTED,
      "rejected 后纠偏草稿没有保留",
      30000,
    );
    await waitForDirectWorkerSteerBanner(
      (banner) => banner.exists && banner.stateKind === "rejected",
      30000,
      "rejected 后横幅没有展示被拒绝状态",
    );
    const rejectedBanner = await readDirectWorkerSteerBanner();
    expect(rejectedBanner.status).toContain("纠偏被拒绝");
    expect(rejectedBanner.status).toContain("fault.command.capabilityUnsupported");
    const rejectedAck = await readLatestDirectSteerAck();
    expect(rejectedAck?.status).toBe("failed");
    expect(rejectedAck?.reasonCode).toBe("fault.command.capabilityUnsupported");
    expect(await countDirectSteerCommandAcks()).toBe(acksBeforeRejected + 1);
    const rejectedRecords = await readCommandFaultRecords();
    expect(rejectedRecords).toHaveLength(1);
    expect(rejectedRecords[0]?.intercepted).toBe(true);
    expect(rejectedRecords[0]?.payload.message).toBe(CORRECTION_H_REJECTED);
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(await countDirectSteerCommandAcks()).toBe(acksBeforeRejected + 1);
    expect(await mainRequestsContain(CORRECTION_H_REJECTED)).toBe(false);
    expect(await readV4TimelineRowsText()).not.toContain(CORRECTION_H_REJECTED);

    // 三条受控回执均在真实上行前被截断：Worker 下一请求与父模型请求均不含被截断正文。
    await clearCommandFaultPlan();
    await releaseControlledReplay("dws-h-held");
    // 放行后 Worker H 可能已完成，仅打开 Activity 浮层读取真实列表（空列表也需来自打开的浮层）。
    await openStatusCapsule("activity", 30000);
    await browser.waitUntil(
      async () =>
        !(await readDirectSteerSubagentControls()).some(
          (row) => row.executionId === workerH.executionId,
        ),
      { timeout: 90000, timeoutMsg: "Worker H 完成后没有退出运行中列表" },
    );
    await waitForParentIdle("Worker H 完成后父会话没有回到空闲", 60000);
    expect(await countUpstreamRequestsContaining(CORRECTION_H_DUP)).toBe(0);
    expect(await countUpstreamRequestsContaining(CORRECTION_H_NORECEIVER)).toBe(0);
    expect(await countUpstreamRequestsContaining(CORRECTION_H_REJECTED)).toBe(0);
    expect(await mainRequestsContain(CORRECTION_H_DUP)).toBe(false);
    expect(await mainRequestsContain(CORRECTION_H_NORECEIVER)).toBe(false);
    expect(await mainRequestsContain(CORRECTION_H_REJECTED)).toBe(false);
    await clickDirectWorkerSteerClear();
    await waitForDirectWorkerSteerBanner(
      (banner) => !banner.exists,
      15000,
      "清除 Worker H 目标失败",
    );

    // ── DWS07：挂起阻塞交互期间不可直达、Composer 隐藏但保留草稿与目标，解答后可继续直达 ──
    await sendV4PromptAndWaitAccepted(
      `${LAUNCH_I}: launch one background worker for pending interaction boundary checks.`,
      LAUNCH_I,
      "DWS 挂起交互场景用户消息没有进入 timeline",
      90000,
    );
    await waitForV4AssistantMessageContaining("E2E_DWS_I_LAUNCHED", 90000);
    await openRunningSubagentCapsule(90000);
    const workerI = await waitForDirectSteerSubagent(
      (row) => row.title.includes("DWS worker I") && row.steerVisible,
      90000,
      "没有出现可直达纠偏的 DWS worker I",
    );
    await waitForFixtureRequests(["dws-i-ask"]);
    await clickDirectSteerSubagent(workerI);
    await waitForDirectWorkerSteerBanner(
      (banner) =>
        banner.exists &&
        banner.targetAgentId === workerI.taskId &&
        banner.targetExecutionId === workerI.executionId,
      30000,
      "选中 Worker I 后目标横幅未绑定其执行代次",
    );
    await setV4ComposerText(CORRECTION_I);
    const acksBeforeI = await countDirectSteerCommandAcks();
    await waitForControlledReplay("dws-i-ask");
    await releaseControlledReplay("dws-i-ask");
    await waitForAskUserQuestionDock("E2E_DWS_I_QUESTION", 30000);
    const hiddenComposer = await readComposerHiddenState();
    expect(hiddenComposer.exists).toBe(true);
    expect(hiddenComposer.hidden).toBe(true);
    expect(hiddenComposer.text).toBe(CORRECTION_I);
    expect(await countVisibleSteerSelectButtons()).toBe(0);
    expect(await countDirectSteerCommandAcks()).toBe(acksBeforeI);
    expect(await mainRequestsContain(CORRECTION_I)).toBe(false);
    expect(await readV4TimelineRowsText()).not.toContain(CORRECTION_I);

    await submitAskUserQuestionAnswer(INTERACTION_I_ANSWER);
    await waitForAskUserQuestionClosed(30000);
    await waitForFixtureRequests(["dws-i-after-answer"]);
    await browser.waitUntil(
      async () => {
        const state = await readComposerHiddenState();
        return state.exists && !state.hidden;
      },
      { timeout: 30000, timeoutMsg: "挂起交互解答后 Composer 没有恢复可见" },
    );
    await waitForV4ComposerText(CORRECTION_I, "挂起交互解答后草稿没有保留", 15000);
    await waitForDirectWorkerSteerBanner(
      (banner) =>
        banner.exists &&
        banner.targetAgentId === workerI.taskId &&
        banner.targetExecutionId === workerI.executionId,
      15000,
      "挂起交互解答后直达纠偏目标选择没有保留",
    );
    await openRunningSubagentCapsule(30000);
    const rowI = await waitForDirectSteerSubagent(
      (row) => row.executionId === workerI.executionId && row.steerVisible,
      30000,
      "挂起交互解答后 Worker I 行没有恢复直达纠偏选择",
    );
    expect(rowI.steerSelected).toBe(true);

    // 解答后保留的草稿提交直达纠偏：真实 CLI 链路投递给 Worker I，父模型不收到正文。
    await clickV4Send();
    await waitForV4ComposerText(
      "",
      "挂起交互解答后保留的草稿提交直达纠偏后没有清空",
      30000,
    );
    await browser.waitUntil(
      async () => {
        const ack = await readLatestDirectSteerAck();
        return (
          ack?.result?.type === "steerWorker" &&
          ack.result.status === "accepted" &&
          ack.result.agentId === workerI.taskId &&
          ack.result.executionId === workerI.executionId
        );
      },
      { timeout: 30000, timeoutMsg: "挂起交互解答后的直达纠偏没有返回 accepted" },
    );
    expect(await countDirectSteerCommandAcks()).toBe(acksBeforeI + 1);
    await releaseControlledReplay("dws-i-after-answer");
    await waitForUpstreamRequest(
      { includes: ["E2E_DWS_DIRECT_CORRECTION_I"] },
      "挂起交互解答后 Worker I 安全边界没有收到直达纠偏正文",
      90000,
    );
    await waitForFixtureRequests(["dws-i-steered"]);
    expect(await mainRequestsContain(CORRECTION_I)).toBe(false);
    expect(await readV4TimelineRowsText()).not.toContain(CORRECTION_I);
    await clickDirectWorkerSteerClear();
    await waitForDirectWorkerSteerBanner(
      (banner) => !banner.exists,
      15000,
      "清除 Worker I 目标失败",
    );
  });
});
