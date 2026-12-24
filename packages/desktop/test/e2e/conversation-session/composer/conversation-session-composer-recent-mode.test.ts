// 05b T1：新建任务草稿严格采用 Settings 最新 defaultGovernanceMode / defaultPermissionMode，
// 不再被同项目历史 Recent.mode 覆盖；Recent 只恢复模型选择。修改执行策略后活跃会话实时生效。
import { clearAppData } from "#e2e/helpers/desktop-app";
import { UPSTREAM_MODEL, UPSTREAM_PROVIDER_ID } from "#e2e/helpers/upstream-provider";
import {
  getV4ConfigProjection,
  getV4ModelConfig,
  getV4PaneSnapshot,
  prepareV4ConversationE2E,
  sendV4PromptAndWaitAccepted,
  setDefaultExecutionPolicyViaSettings,
  setDefaultGovernanceModeViaSettings,
  startNewV4Draft,
  waitForV4TimelineContaining,
} from "#e2e/helpers/v4-conversation";

const SEED_PROMPT = "E2E_COMPOSER_RECENT_MODE_SEED 请回复测试标记。";

async function waitForDraftConfig(mode: string, intent: boolean) {
  await browser.waitUntil(
    async () => {
      const projection = await getV4ConfigProjection();
      return projection.mode === mode && projection.planEnabled === intent;
    },
    {
      timeout: 15_000,
      timeoutMsg: `新任务草稿没有采用最新 Settings：mode=${mode}, intent=${intent}`,
    },
  );
}

describe("Settings 默认策略优先于项目 Recent（T1）", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("新建任务草稿使用最新 Settings 默认策略与入口模式，不被 Recent.mode 覆盖，模型仍取 Recent", async function () {
    this.timeout(120_000);
    await prepareV4ConversationE2E();

    await setDefaultExecutionPolicyViaSettings("yolo");
    await setDefaultGovernanceModeViaSettings("intent");
    await startNewV4Draft();
    await waitForDraftConfig("yolo", true);

    // 接纳一轮输入写入 Recent（含 yolo / Intent 对应的模型选择）。
    await sendV4PromptAndWaitAccepted(
      SEED_PROMPT,
      "E2E_COMPOSER_RECENT_MODE_SEED",
      "任务首发未接纳",
    );
    await waitForV4TimelineContaining("RECENT_MODE_STREAMING");

    // Settings 改成最新默认：新任务草稿必须严格采用 build + Native，不得被 Recent 的 yolo 顶掉。
    await setDefaultExecutionPolicyViaSettings("build");
    await setDefaultGovernanceModeViaSettings("native");
    await startNewV4Draft();
    await waitForDraftConfig("build", false);
    expect(await getV4ModelConfig()).toMatchObject({
      provider: UPSTREAM_PROVIDER_ID,
      model: UPSTREAM_MODEL,
    });
  });

  it("修改 Settings 执行权限策略后活跃会话实时生效", async function () {
    this.timeout(120_000);
    await startNewV4Draft();
    await waitForDraftConfig("build", false);
    await sendV4PromptAndWaitAccepted(
      SEED_PROMPT,
      "E2E_COMPOSER_RECENT_MODE_SEED",
      "任务首发未接纳",
    );
    await waitForV4TimelineContaining("RECENT_MODE_STREAMING");
    const sessionId = (await getV4PaneSnapshot()).sessionId;
    expect(sessionId).toBeTruthy();
    expect(sessionId).not.toBe("draft");

    await setDefaultExecutionPolicyViaSettings("guarded");
    await browser.waitUntil(async () => (await getV4ConfigProjection()).mode === "guarded", {
      timeout: 15_000,
      timeoutMsg: "Settings 执行策略 guarded 未实时同步到活跃会话",
    });
    await setDefaultExecutionPolicyViaSettings("build");
    await browser.waitUntil(async () => (await getV4ConfigProjection()).mode === "build", {
      timeout: 15_000,
      timeoutMsg: "Settings 执行策略 build 未实时同步到活跃会话",
    });
  });
});
