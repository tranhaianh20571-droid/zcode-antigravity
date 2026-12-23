import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { readAgentSessionEventCounts } from "#e2e/helpers/agent-session-events";
import { clearAppData } from "#e2e/helpers/desktop-app";
import {
  waitForUpstreamRequest,
} from "#e2e/helpers/conversation-session-network";
import {
  assertNonBlockingPlanCard,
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

const SKILL_NAME = "e2e-plan-review-skill";
const PROMPT_MARKER = "E2E_PLAN_REVIEW_GATE_SKILL";
const SKILL_BODY_MARKER = "E2E_PLAN_REVIEW_GATE_SKILL_BODY";
const SPEC_MARKER = "E2E_PLAN_REVIEW_GATE_SKILL_SPEC";
const SPEC_BODY_MARKER = "E2E_PLAN_REVIEW_GATE_SKILL_SPEC_BODY";
const BRIDGE_NOTICE_FRAGMENT =
  'Review gate: this skill\'s reviewable output must be presented to the user through ExitPlanMode with stage="spec" and artifacts';

describe("conversation session plan presentation skill bridge", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("Skill frontmatter review_gate 桥接为非阻塞 ExitPlanMode 展示并等待自然回复，不要求 EnterPlanMode", async function () {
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
        `${SKILL_BODY_MARKER}: draft the spec, then present it to the user.`,
      ].join("\n"),
      "utf8",
    );

    await prepareV4ConversationE2E();

    const prompt = [
      `${PROMPT_MARKER}: call the Skill tool for ${SKILL_NAME} and follow its instructions.`,
      `${SPEC_MARKER}: present the deliverable through ExitPlanMode.`,
    ].join(" ");
    await sendV4Prompt(prompt);
    await waitForV4ComposerText("", "skill bridge prompt 发送后输入框没有清空");
    await waitForV4UserMessageContaining(PROMPT_MARKER);
    const state = await waitForV4ConversationState(
      (snapshot) => Boolean(snapshot.sessionId),
      "skill bridge 用例没有创建会话",
    );
    const sessionId = state.sessionId;
    await waitForUpstreamRequest(
      {
        includes: [PROMPT_MARKER, SPEC_MARKER],
        excludes: ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
      },
      "plan presentation skill initial request",
      60_000,
    );
    // 桥接提示追加在 <skill_content> 末尾，下一次模型请求必须看到新的非阻塞展示口径。
    await waitForUpstreamRequest(
      {
        includes: [
          "toolu_e2e_plan_review_gate_skill_load",
          BRIDGE_NOTICE_FRAGMENT,
          "end your turn",
          "natural reply",
          SKILL_BODY_MARKER,
        ],
        excludes: ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
      },
      "plan presentation skill bridge notice request",
      60_000,
    );

    const card = await waitForPlanCard({
      label: "Spec",
      bodyIncludes: SPEC_BODY_MARKER,
    });
    assertNonBlockingPlanCard(card);
    expect(card.collapsed).toBe(false);
    await waitForV4ConversationState(
      (snapshot) =>
        snapshot.sessionId === sessionId && snapshot.state === "idle" && snapshot.queueCount === 0,
      "skill 桥接方案展示后本轮没有收口",
      30_000,
    );

    await sendV4Prompt(`skill-bridge-followup-${Date.now()}: looked good, go on.`);
    await waitForUpstreamRequest(
      {
        includes: [
          "toolu_e2e_plan_review_gate_skill_spec_exit",
          SPEC_BODY_MARKER,
        ],
        excludes: ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
      },
      "plan presentation skill follow-up request",
      60_000,
    );
    await waitForV4AssistantMessageContaining(E2E_REPLY_TOKEN);
    await waitForV4ConversationState(
      (snapshot) =>
        snapshot.sessionId === sessionId && snapshot.state === "idle" && snapshot.queueCount === 0,
      "skill 桥接自然回复后没有收口",
      30_000,
    );
    const events = await readAgentSessionEventCounts(sessionId!);
    expect(events.permission_requested ?? 0).toBe(0);
    expect(events.permission_resolved ?? 0).toBe(0);
  });
});
