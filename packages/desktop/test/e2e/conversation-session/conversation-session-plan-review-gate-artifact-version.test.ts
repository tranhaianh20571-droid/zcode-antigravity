import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { clearAppData, DEFAULT_WORKSPACE } from "#e2e/helpers/desktop-app";
import { waitForUpstreamRequest } from "#e2e/helpers/conversation-session-network";
import {
  assertNonBlockingPlanCard,
  getPlanCards,
  waitForArtifactPreview,
  waitForPlanCard,
} from "#e2e/helpers/plan-presentation";
import {
  E2E_REPLY_TOKEN,
  prepareV4ConversationE2E,
  sendV4Prompt,
  waitForV4AssistantMessageContaining,
  waitForV4ComposerText,
  waitForV4ConversationState,
  waitForV4UserMessageContaining,
} from "#e2e/helpers/v4-conversation";

const PROMPT_MARKER = "E2E_PLAN_REVIEW_GATE_ARTIFACT";
const SPEC_MARKER = "E2E_PLAN_REVIEW_GATE_ARTIFACT_SPEC";
const PLAN_BODY_V1_MARKER = "E2E_PLAN_REVIEW_GATE_ARTIFACT_BODY_V1";
const ARTIFACT_RELATIVE_PATH = "docs/issues/e2e-plan-review-artifact.md";
const ARTIFACT_PATH = join(DEFAULT_WORKSPACE, ARTIFACT_RELATIVE_PATH);
const EXIT_TOOL_CALL_ID_V1 = "toolu_e2e_plan_review_gate_artifact_spec_exit_v1";

describe("conversation session plan presentation card read-only artifact", () => {
  after(async () => {
    await rm(ARTIFACT_PATH, { force: true });
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("方案卡片只读关联工作区任意已有文件，点击打开预览，后续文件变化不再阻塞，自然回复续轮", async function () {
    this.timeout(180_000);
    await prepareV4ConversationE2E();
    await mkdir(dirname(ARTIFACT_PATH), { recursive: true });
    await writeFile(
      ARTIFACT_PATH,
      "# Plan artifact\n\nE2E_PLAN_REVIEW_ARTIFACT_CONTENT_V1\n",
      "utf8",
    );

    const prompt = [
      `${PROMPT_MARKER}: present the spec card with the artifact.`,
      `${SPEC_MARKER}: call ExitPlanMode with stage="spec" and artifacts.`,
    ].join(" ");
    await sendV4Prompt(prompt);
    await waitForV4ComposerText("", "artifact prompt 发送后输入框没有清空");
    await waitForV4UserMessageContaining(PROMPT_MARKER);
    const state = await waitForV4ConversationState(
      (snapshot) => Boolean(snapshot.sessionId),
      "artifact 方案展示用例没有创建会话",
    );
    const sessionId = state.sessionId;
    await waitForUpstreamRequest(
      {
        includes: [PROMPT_MARKER, SPEC_MARKER],
        excludes: ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
      },
      "plan presentation artifact initial request",
      60_000,
    );

    const card = await waitForPlanCard({
      label: "Spec",
      bodyIncludes: PLAN_BODY_V1_MARKER,
    });
    assertNonBlockingPlanCard(card);
    expect(card.collapsed).toBe(false);
    expect(
      card.artifacts.some((artifact) => artifact.includes("e2e-plan-review-artifact.md")),
    ).toBe(true);
    await waitForV4ConversationState(
      (snapshot) =>
        snapshot.sessionId === sessionId && snapshot.state === "idle" && snapshot.queueCount === 0,
      "方案展示后本轮没有结束为空闲",
      30_000,
    );

    // 点击只读 artifacts 行打开文件预览。
    const artifactButton = await $('[data-testid="plan-card-artifact"]');
    await artifactButton.waitForClickable({
      timeout: 10_000,
      timeoutMsg: "方案卡片 artifacts 行不可点击",
    });
    await artifactButton.click();
    await waitForArtifactPreview("E2E_PLAN_REVIEW_ARTIFACT_CONTENT_V1");

    // 展示此后磁盘文件发生变化不再影响非阻塞展示（无审批哈希门禁），卡片保持可读。
    await writeFile(
      ARTIFACT_PATH,
      "# Plan artifact\n\nE2E_PLAN_REVIEW_ARTIFACT_CONTENT_V2\n",
      "utf8",
    );
    expect(await getPlanCards()).toHaveLength(1);
    assertNonBlockingPlanCard((await getPlanCards())[0]!);

    // 下一轮自然回复续轮。
    await sendV4Prompt(`artifact-followup-${Date.now()}: review the artifact and continue.`);
    await waitForUpstreamRequest(
      {
        includes: [EXIT_TOOL_CALL_ID_V1, PLAN_BODY_V1_MARKER],
        excludes: ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
      },
      "plan presentation artifact follow-up request",
      60_000,
    );
    await waitForV4AssistantMessageContaining(E2E_REPLY_TOKEN);
    await waitForV4ConversationState(
      (snapshot) =>
        snapshot.sessionId === sessionId && snapshot.state === "idle" && snapshot.queueCount === 0,
      "产物展示后自然回复轮次没有收口",
      30_000,
    );
  });
});
