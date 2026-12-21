import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { clearAppData, DEFAULT_WORKSPACE } from "#e2e/helpers/desktop-app";
import {
  countUpstreamRequests,
  getLatestUpstreamToolResultByToolCallId,
  waitForUpstreamRequest,
} from "#e2e/helpers/conversation-session-network";
import {
  E2E_REPLY_TOKEN,
  getV4ConfigProjection,
  prepareV4ConversationE2E,
  sendV4Prompt,
  waitForV4AssistantMessageContaining,
  waitForV4ComposerText,
  waitForV4ConversationState,
  waitForV4UserMessageContaining,
} from "#e2e/helpers/v4-conversation";

const PROMPT_MARKER = "E2E_PLAN_REVIEW_GATE_ARTIFACT";
const ENTER_MARKER = "E2E_PLAN_REVIEW_GATE_ARTIFACT_ENTER";
const SPEC_MARKER = "E2E_PLAN_REVIEW_GATE_ARTIFACT_SPEC";
const PLAN_BODY_V1_MARKER = "E2E_PLAN_REVIEW_GATE_ARTIFACT_BODY_V1";
const PLAN_BODY_V2_MARKER = "E2E_PLAN_REVIEW_GATE_ARTIFACT_BODY_V2";
const ARTIFACT_RELATIVE_PATH = "docs/issues/e2e-plan-review-artifact.md";
const ARTIFACT_PATH = join(DEFAULT_WORKSPACE, ARTIFACT_RELATIVE_PATH);
const ENTER_TOOL_CALL_ID = "toolu_e2e_plan_review_gate_artifact_enter";
const EXIT_TOOL_CALL_ID_V1 = "toolu_e2e_plan_review_gate_artifact_spec_exit_v1";
const EXIT_TOOL_CALL_ID_V2 = "toolu_e2e_plan_review_gate_artifact_spec_exit_v2";

describe("conversation session plan review gate artifact version recovery", () => {
  after(async () => {
    await rm(ARTIFACT_PATH, { force: true });
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("待审阅产物变化后旧批准被拒并提示重新审阅，重新确认使用新版本促模型重提", async function () {
    this.timeout(180_000);
    await prepareV4ConversationE2E();
    await mkdir(dirname(ARTIFACT_PATH), { recursive: true });
    await writeFile(
      ARTIFACT_PATH,
      "# Plan artifact\n\nE2E_PLAN_REVIEW_ARTIFACT_CONTENT_V1\n",
      "utf8",
    );

    const prompt = [
      `${PROMPT_MARKER}: enter plan mode and submit the spec review with the artifact.`,
      `${ENTER_MARKER}: call EnterPlanMode before drafting.`,
      `${SPEC_MARKER}: call ExitPlanMode with stage="spec" and artifacts.`,
    ].join(" ");
    await sendV4Prompt(prompt);
    await waitForV4ComposerText("", "artifact version prompt 发送后输入框没有清空");
    await waitForV4UserMessageContaining(PROMPT_MARKER);
    await waitForUpstreamRequest(
      {
        includes: [PROMPT_MARKER, ENTER_MARKER, SPEC_MARKER],
        excludes: ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
      },
      "plan review gate artifact initial request",
      60_000,
    );
    await browser.waitUntil(
      async () =>
        (await getLatestUpstreamToolResultByToolCallId(ENTER_TOOL_CALL_ID))?.isError === false,
      { timeout: 60_000, timeoutMsg: "artifact EnterPlanMode 没有成功执行" },
    );
    await waitForArtifactReviewStage("spec", PLAN_BODY_V1_MARKER, [
      "approveContinue",
      "approveImplement",
      "saveOnly",
      "refine",
    ]);
    const artifactText = await browser.execute(() =>
      Array.from(document.querySelectorAll<HTMLElement>('[data-testid="plan-review-artifact"]'))
        .map((element) => element.innerText)
        .join("\n"),
    );
    expect(artifactText).toContain("e2e-plan-review-artifact.md");
    expect((await getV4ConfigProjection()).planEnabled).toBe(true);

    // 挂起期间磁盘上的待审阅产物内容发生变化（v1 -> v2）。
    await writeFile(
      ARTIFACT_PATH,
      "# Plan artifact\n\nE2E_PLAN_REVIEW_ARTIFACT_CONTENT_V2\n",
      "utf8",
    );
    const requestsBeforeFirstApprove = await countUpstreamRequests({
      includes: [PROMPT_MARKER],
    });

    // 第一次点击：登记表拒绝过期的 expectedArtifactVersion，UI 只显示重新审阅提示，不提交批准。
    await clickArtifactReviewAction("approveContinue");
    await waitForArtifactChangedNotice();
    expect((await getV4ConfigProjection()).planEnabled).toBe(true);
    expect(await countUpstreamRequests({ includes: [PROMPT_MARKER] })).toBe(
      requestsBeforeFirstApprove,
    );
    expect(
      await browser.execute(() =>
        Boolean(document.querySelector('[data-testid="plan-review-action-approveContinue"]')),
      ),
    ).toBe(true);

    // 第二次点击：ACK 带回的当前版本被用于重新确认；旧 reviewGate 被 handler 拒绝并促模型重提。
    await clickArtifactReviewAction("approveContinue");
    await waitForUpstreamRequest(
      {
        includes: [EXIT_TOOL_CALL_ID_V1, "Plan artifacts changed after review"],
        excludes: ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
      },
      "plan review gate artifact changed handler rejection request",
      60_000,
    );
    await waitForArtifactReviewStage("spec", PLAN_BODY_V2_MARKER, [
      "approveContinue",
      "approveImplement",
      "saveOnly",
      "refine",
    ]);
    expect((await getV4ConfigProjection()).planEnabled).toBe(true);

    // 新版审阅卡片批准继续：Plan 保持，主请求携带 v2 工具结果与阶段继续指示。
    await clickArtifactReviewAction("approveContinue");
    await waitForArtifactReviewActionGone("approveContinue");
    expect((await getV4ConfigProjection()).planEnabled).toBe(true);
    await waitForUpstreamRequest(
      {
        includes: [EXIT_TOOL_CALL_ID_V2, PLAN_BODY_V2_MARKER, "User approved the spec review"],
        excludes: ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
      },
      "plan review gate artifact reapproved continuation request",
      60_000,
    );
    await waitForV4AssistantMessageContaining(E2E_REPLY_TOKEN);
    await waitForV4ConversationState(
      (snapshot) => snapshot.state === "idle",
      "产物版本恢复审阅后当前轮没有收口",
      30_000,
    );
  });
});

async function waitForArtifactReviewStage(
  stage: string,
  planMarker: string,
  actions: readonly string[],
) {
  let latest = { stage: "", plan: "", actions: [] as string[] };
  await browser.waitUntil(
    async () => {
      latest = await browser.execute(() => {
        const stageElement = document.querySelector<HTMLElement>(
          '[data-testid="plan-review-stage"]',
        );
        const planBody = document.querySelector<HTMLElement>(
          '[data-testid="plan-review-plan-body"]',
        );
        return {
          stage: (stageElement?.innerText ?? "").trim().toLowerCase(),
          plan: planBody?.innerText ?? "",
          actions: Array.from(
            document.querySelectorAll<HTMLElement>('[data-testid^="plan-review-action-"]'),
          ).map((element) => element.getAttribute("data-testid") ?? ""),
        };
      });
      return (
        latest.stage.includes(stage) &&
        latest.plan.includes(planMarker) &&
        actions.every((action) => latest.actions.includes(`plan-review-action-${action}`))
      );
    },
    {
      timeout: 60_000,
      timeoutMsg: `Plan review ${stage} 卡片未显示预期阶段/正文/动作; latest=${JSON.stringify(latest)}`,
    },
  );
}

async function waitForArtifactChangedNotice() {
  await browser.waitUntil(
    async () =>
      browser.execute(() =>
        Array.from(document.querySelectorAll<HTMLElement>('[role="alert"]')).some((element) =>
          /待审阅内容已变化|content under review changed|Review it again/i.test(element.innerText),
        ),
      ),
    {
      timeout: 15_000,
      timeoutMsg: "产物变化后没有显示要求重新审阅的提示",
    },
  );
}

async function clickArtifactReviewAction(action: string) {
  const button = await $(`[data-testid="plan-review-action-${action}"]`);
  await button.waitForClickable({
    timeout: 10_000,
    timeoutMsg: `Plan review 动作按钮不可点击: ${action}`,
  });
  await button.click();
}

async function waitForArtifactReviewActionGone(action: string) {
  await browser.waitUntil(
    async () =>
      !(await browser.execute(
        (testId) => Boolean(document.querySelector(`[data-testid="${testId}"]`)),
        `plan-review-action-${action}`,
      )),
    {
      timeout: 30_000,
      timeoutMsg: `Plan review 动作按钮未消失: ${action}`,
    },
  );
}
