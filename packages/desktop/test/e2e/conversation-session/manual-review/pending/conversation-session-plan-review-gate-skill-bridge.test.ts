import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { clearAppData } from "#e2e/helpers/desktop-app";
import {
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

const SKILL_NAME = "e2e-plan-review-skill";
const PROMPT_MARKER = "E2E_PLAN_REVIEW_GATE_SKILL";
const SKILL_BODY_MARKER = "E2E_PLAN_REVIEW_GATE_SKILL_BODY";
const SPEC_MARKER = "E2E_PLAN_REVIEW_GATE_SKILL_SPEC";
const SPEC_BODY_MARKER = "E2E_PLAN_REVIEW_GATE_SKILL_SPEC_BODY";

describe("conversation session plan review gate skill bridge", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("Skill frontmatter review_gate 桥接：加载后经 ExitPlanMode stage=spec 弹出审阅卡片", async function () {
    this.timeout(150_000);
    const homeDir = process.env.ZCODE_E2E_HOME_DIR?.trim() || resolve(process.cwd(), ".e2e-home");
    const skillDir = join(homeDir, ".zcode", "skills", SKILL_NAME);
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, "SKILL.md"),
      [
        "---",
        `name: ${SKILL_NAME}`,
        "description: Planning skill that declares a spec review gate in frontmatter",
        "review_gate: spec",
        "---",
        "",
        `# Planning Skill`,
        "",
        `${SKILL_BODY_MARKER}: draft the spec, then request the review gate.`,
      ].join("\n"),
      "utf8",
    );

    await prepareV4ConversationE2E();

    const prompt = [
      `${PROMPT_MARKER}: call the Skill tool for ${SKILL_NAME} and follow its instructions.`,
      `${SPEC_MARKER}: after loading the skill, enter Plan mode and submit the stage="spec" review.`,
    ].join(" ");
    await sendV4Prompt(prompt);
    await waitForV4ComposerText("", "skill bridge prompt 发送后输入框没有清空");
    await waitForV4UserMessageContaining(PROMPT_MARKER);
    await waitForUpstreamRequest(
      {
        includes: [PROMPT_MARKER, SPEC_MARKER],
        excludes: ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
      },
      "plan review gate skill initial request",
      60_000,
    );
    await browser.waitUntil(
      async () =>
        (await getLatestUpstreamToolResultByToolCallId("toolu_e2e_plan_review_gate_skill_load"))
          ?.isError === false,
      { timeout: 60_000, timeoutMsg: "Skill 工具没有成功加载带 review_gate 的技能" },
    );
    // Skill 工具结果把 frontmatter review_gate 桥接为一段明确的 ExitPlanMode 提示，下一次模型请求必须看到它。
    await waitForUpstreamRequest(
      {
        includes: [
          "toolu_e2e_plan_review_gate_skill_load",
          `Plan review gate (stage="spec")`,
          SKILL_BODY_MARKER,
        ],
        excludes: ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
      },
      "plan review gate skill bridge notice request",
      60_000,
    );
    await browser.waitUntil(
      async () =>
        (
          await getLatestUpstreamToolResultByToolCallId(
            "toolu_e2e_plan_review_gate_skill_enter_plan",
          )
        )?.isError === false,
      { timeout: 60_000, timeoutMsg: "skill bridge 后 EnterPlanMode 没有成功执行" },
    );
    await waitForSkillReviewStage("spec", SPEC_BODY_MARKER, [
      "approveContinue",
      "approveImplement",
      "saveOnly",
      "refine",
    ]);
    expect((await getV4ConfigProjection()).planEnabled).toBe(true);

    await clickSkillReviewAction("approveContinue");
    await waitForSkillReviewActionGone("approveContinue");
    await waitForUpstreamRequest(
      {
        includes: [
          "toolu_e2e_plan_review_gate_skill_spec_exit",
          SPEC_BODY_MARKER,
          "User approved the spec review",
        ],
        excludes: ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
      },
      "plan review gate skill spec continue request",
      60_000,
    );
    expect((await getV4ConfigProjection()).planEnabled).toBe(true);
    await waitForV4AssistantMessageContaining(E2E_REPLY_TOKEN);
    await waitForV4ConversationState(
      (snapshot) => snapshot.state === "idle",
      "skill bridge 审阅继续后当前轮没有收口",
      30_000,
    );
  });
});

async function waitForSkillReviewStage(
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

async function clickSkillReviewAction(action: string) {
  const button = await $(`[data-testid="plan-review-action-${action}"]`);
  await button.waitForClickable({
    timeout: 10_000,
    timeoutMsg: `Plan review 动作按钮不可点击: ${action}`,
  });
  await button.click();
}

async function waitForSkillReviewActionGone(action: string) {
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
