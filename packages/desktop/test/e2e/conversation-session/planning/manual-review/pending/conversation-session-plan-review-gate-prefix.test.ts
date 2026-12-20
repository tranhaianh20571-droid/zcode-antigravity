import { DEFAULT_WORKSPACE, clearAppData, readSettings } from "#e2e/helpers/desktop-app";
import {
  getLatestUpstreamToolResultByToolCallId,
  getUpstreamRequestEvidence,
  waitForCompletedUpstreamFixtureEvidence,
} from "#e2e/helpers/conversation-session-network";
import { openAgentBehaviorSettings } from "#e2e/helpers/dynamic-workflow-gray";
import { startDraftFromProject } from "#e2e/helpers/project-sidebar";
import { selectUpstreamModel, selectUpstreamThoughtLevel } from "#e2e/helpers/upstream-provider";
import {
  getV4ConfigProjection,
  prepareV4ConversationE2E,
  sendV4Prompt,
  waitForV4AssistantMessageContaining,
  waitForV4ConversationState,
} from "#e2e/helpers/v4-conversation";

const PREFIX = "E2E_RG03_PREFIX";
const AUTO_OFF_CALL = "toolu_rg03_prefix_auto_off";
const ENTER_CALL = "toolu_rg03_prefix_enter";
const EXIT_CALL = "toolu_rg03_prefix_exit";
const query = {
  includes: [PREFIX],
  excludes: ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
};

const expectedRequests = [
  "auto-off-call",
  "auto-off-result",
  "manual-plan",
  "manual-build",
  "auto-enter-call",
  "auto-exit-call",
  "auto-exit-result",
].map((name) => `rg03-prefix-${name}`);

describe("conversation session Plan request prefix with fixed tool registry", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("关闭自动进入只拦模型；手动和模型 Plan 切换均不改主请求 system + tools", async function () {
    this.timeout(180_000);
    expect(process.env.E2E_PROVIDER_CAPTURE_MODE).toBe("replay");
    await prepareV4ConversationE2E();

    await setAutoEnter(false);
    // 偏好由 CLI 在会话 runtime 初始化时读取（票 03 第 28 行），本票不新增会话中途热更新合同：
    // prepareV4ConversationE2E 已物化 draft 会话与 runtime，改设置后必须另建会话再发问，
    // 否则新偏好不会进入权限服务，仍是默认 true。
    await startPlanSession();
    await sendV4Prompt(`${PREFIX}_AUTO_OFF`);
    await browser.waitUntil(
      async () => Boolean(await getLatestUpstreamToolResultByToolCallId(AUTO_OFF_CALL)),
      { timeout: 60_000, timeoutMsg: "自动进入 Plan 的真实工具结果未发送" },
    );
    const rejected = await getLatestUpstreamToolResultByToolCallId(AUTO_OFF_CALL);
    expect(rejected?.isError).toBe(true);
    expect(rejected?.content).toContain("Automatic plan mode entry is disabled");
    await waitForV4AssistantMessageContaining(`${PREFIX}_DONE_AUTO_OFF`);
    await waitForIdle();
    await waitForPlan(false);

    await togglePlan(true);
    await sendAndFinish("MANUAL_PLAN");
    await waitForPlan(true);
    await togglePlan(false);
    await sendAndFinish("MANUAL_BUILD");
    await waitForPlan(false);

    // 偏好在 runtime 初始化读取：开启后在相同工作区新建会话，再验证自动路径。
    await setAutoEnter(true);
    await startPlanSession();
    await sendV4Prompt(`${PREFIX}_AUTO_ON`);
    const approve = await $('[data-testid="plan-review-action-approveImplement"]');
    await approve.waitForClickable({ timeout: 60_000 });
    const entered = await getLatestUpstreamToolResultByToolCallId(ENTER_CALL);
    expect(entered?.isError).toBe(false);
    expect(entered?.content).toContain("Entered plan mode");
    await waitForPlan(true);
    await approve.click();
    await waitForV4AssistantMessageContaining(`${PREFIX}_DONE_AUTO_ON`);
    await waitForIdle();
    await waitForPlan(false);

    const completed = await Promise.all(
      expectedRequests.map((fixtureId) =>
        waitForCompletedUpstreamFixtureEvidence(query, {
          fixtureId,
          timeoutMsg: `缺少真实主请求 ${fixtureId}`,
        }),
      ),
    );
    const actual = await getUpstreamRequestEvidence(query);
    expect(actual.map((record) => record.fixtureId)).toEqual(expectedRequests);
    expect((await getLatestUpstreamToolResultByToolCallId(EXIT_CALL))?.content).toContain(
      "User has approved your plan",
    );
    const baseline = completed[0]?.requestModelPrefix;
    expect(baseline?.fields).toHaveLength(2);
    const original = completed[0]?.requestJson as { model?: string; tools?: unknown[] };
    expect(original.model).toBeTruthy();
    expect(original.tools?.length).toBeGreaterThan(0);
    for (const record of completed) {
      expect(record.statusCode).toBe(200);
      expect((record.requestJson as { model?: string }).model).toBe(original.model);
      expect(record.requestModelPrefix?.matchesFirst).toBe(true);
      expect(record.requestModelPrefix?.fields).toEqual(baseline?.fields);
    }
  });
});

async function sendAndFinish(suffix: string) {
  await sendV4Prompt(`${PREFIX}_${suffix}`);
  await waitForV4AssistantMessageContaining(`${PREFIX}_DONE_${suffix}`);
  await waitForIdle();
}

async function waitForIdle() {
  await waitForV4ConversationState(
    (state) => state.state === "idle" && state.queueCount === 0,
    "Plan 回放主轮未结束",
  );
}

async function waitForPlan(expected: boolean) {
  await browser.waitUntil(async () => (await getV4ConfigProjection()).planEnabled === expected, {
    timeout: 15_000,
    timeoutMsg: `Plan UI 投影未切换为 ${expected}`,
  });
}

async function togglePlan(expected: boolean) {
  await $('[data-testid="chat-mode-select-trigger"]').click();
  const item = await $('[data-testid="chat-mode-select-item-plan"]');
  await item.waitForClickable();
  await item.click();
  await waitForPlan(expected);
}

async function setAutoEnter(enabled: boolean) {
  await openAgentBehaviorSettings();
  const setting = await $('[data-testid="settings-plan-auto-enter-switch"]');
  await setting.waitForClickable();
  if ((await setting.getAttribute("aria-checked")) !== String(enabled)) await setting.click();
  // 只等 aria-checked 不足以证明偏好已落盘：写盘是异步的，随后新建的 runtime 会读到旧值。
  // 同时核对 setting.json 中的持久值，与 ask-user-question 开关用例保持同一范式。
  await browser.waitUntil(
    async () => {
      const checked = (await setting.getAttribute("aria-checked")) === String(enabled);
      const persisted = (await readSettings()).planAutoEnterEnabled === enabled;
      return checked && persisted;
    },
    { timeout: 15_000, timeoutMsg: `Plan 自动进入设置未落盘为 ${enabled}` },
  );
  await $('[data-testid="settings-back-button"]').click();
  await $('[data-testid="chat-mode-select-trigger"]').waitForClickable();
}

/**
 * 在固定工作区新建会话，让 CLI 按最新偏好重新物化 runtime。
 * 票 03 明确「偏好由 CLI 在会话 runtime 初始化时读取」，且不新增会话中途热更新合同，
 * 因此改设置后必须走真实新建入口，不能复用 prepareV4ConversationE2E 已物化的空 draft。
 */
async function startPlanSession() {
  await startDraftFromProject(DEFAULT_WORKSPACE);
  await selectUpstreamModel();
  await selectUpstreamThoughtLevel();
  await waitForV4ConversationState(
    (state) => state.queueCount === 0 && state.state === "idle",
    "新建 Plan 会话没有就绪",
  );
  await waitForPlan(false);
}
