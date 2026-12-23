import { clearAppData } from "#e2e/helpers/desktop-app";
import {
  getUpstreamRequestEvidence,
  waitForCompletedUpstreamFixtureEvidence,
} from "#e2e/helpers/conversation-session-network";
import {
  getV4ConfigProjection,
  prepareV4ConversationE2E,
  sendV4Prompt,
  waitForV4AssistantMessageContaining,
  waitForV4ConversationState,
} from "#e2e/helpers/v4-conversation";

const PREFIX = "E2E_RG03_PREFIX";
const query = {
  includes: [PREFIX],
  excludes: ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
};
const expectedRequests = ["rg03-prefix-manual-build", "rg03-prefix-manual-plan"];

// 05b T5 / 16-plan-mode「缓存安全」：Native ↔ Intent 切换只改尾部 system-reminder / MCS，
// 主请求冻结的 system + tools 前缀必须逐字节不变（工具列表固定、不因治理模式增删工具）。
describe("conversation session Native/Intent request prefix with fixed tool registry", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("在 Native 与 Intent 间切换不改主请求 system + tools 前缀", async function () {
    this.timeout(120_000);
    await prepareV4ConversationE2E();

    await waitForPlan(false);
    await sendAndFinish("MANUAL_BUILD");

    await toggleGovernance("intent");
    await waitForPlan(true);
    await sendAndFinish("MANUAL_PLAN");

    await toggleGovernance("native");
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
    const baseline = completed[0]?.requestModelPrefix;
    const original = completed[0]?.requestJson as { model?: string; tools?: unknown[] };
    expect(baseline?.fields).toHaveLength(2);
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
    "对话主轮未结束",
  );
}

async function waitForPlan(expected: boolean) {
  await browser.waitUntil(async () => (await getV4ConfigProjection()).planEnabled === expected, {
    timeout: 15_000,
    timeoutMsg: `治理模式 UI 投影未切换为 ${expected ? "Intent" : "Native"}`,
  });
}

async function toggleGovernance(target: "native" | "intent") {
  await $('[data-testid="chat-mode-select-trigger"]').click();
  const item = await $(`[data-testid="chat-mode-select-item-${target}"]`);
  await item.waitForClickable();
  await item.click();
}
