import { describe, expect, it } from "vitest";
import type { ConversationSnapshot } from "@zcode/shared/zcode-protocol-v4";
import {
  buildSideQuestionPrompt,
  extractSideQuestionContext,
} from "../src/zcode-protocol/v4-bridge.js";

function makeSnapshot(overrides: {
  rows?: unknown[];
  pendingInteractions?: unknown[];
  plan?: unknown;
}): ConversationSnapshot {
  return {
    rows: { window: overrides.rows ?? [], totalCount: 0, firstRowId: null },
    pendingInteractions: overrides.pendingInteractions ?? [],
    plan: overrides.plan ?? null,
  } as unknown as ConversationSnapshot;
}

describe("askSideQuestion 有界上下文提取与无工具旁路 prompt", () => {
  it("抽取最近用户/助手摘要、挂起交互标题与计划摘要并包裹进英文无工具指令", () => {
    const snapshot = makeSnapshot({
      rows: [
        { kind: "userInput", text: "帮我看看这个仓库" },
        { kind: "assistantText", text: "我先阅读主要入口文件。" },
        { kind: "userInput", text: "这里的 x 为什么能访问到？" },
        { kind: "reasoning", text: "不应进入上下文" },
      ],
      pendingInteractions: [
        {
          payload: {
            kind: "permission",
            toolName: "Bash",
            summary: "npm test",
          },
        },
      ],
      plan: {
        items: [
          { id: "1", content: "阅读入口文件", status: "completed" },
          { id: "2", content: "修复闭包捕获", status: "inProgress" },
        ],
      },
    });
    const context = extractSideQuestionContext(snapshot);
    expect(context).toContain("User: 帮我看看这个仓库");
    expect(context).toContain("Assistant: 我先阅读主要入口文件。");
    expect(context).toContain("User: 这里的 x 为什么能访问到？");
    expect(context).toContain("Pending interaction: Bash: npm test");
    expect(context).toContain("- [inProgress] 修复闭包捕获");
    expect(context).not.toContain("不应进入上下文");
    expect(context.length).toBeLessThanOrEqual(6_000);

    const prompt = buildSideQuestionPrompt("为什么这里能访问到 x？", "const f = () => x;", context);
    expect(prompt).toContain("Do not call any tools and do not propose tool calls.");
    expect(prompt).toContain("Do not promise to perform actions later");
    expect(prompt).toContain(`<recent_context>\n${context}\n</recent_context>`);
    expect(prompt).toContain('<selected_text>\n"""\nconst f = () => x;\n"""\n</selected_text>');
    expect(prompt).toContain("<question>\n为什么这里能访问到 x？\n</question>");
  });

  it("上下文字符数严格限制在 6000 以内且保留最近内容", () => {
    const snapshot = makeSnapshot({
      rows: Array.from({ length: 8 }, (_, index) => ({
        kind: index % 2 === 0 ? "userInput" : "assistantText",
        text: `row${index}-${"B".repeat(1_000)}`,
      })),
      pendingInteractions: [{ payload: { kind: "userInput", prompt: "latest pending question" } }],
    });
    const context = extractSideQuestionContext(snapshot);
    expect(context.length).toBeLessThanOrEqual(6_000);
    expect(context.startsWith("…")).toBe(true);
    expect(context).toContain("Pending interaction: latest pending question");
    expect(context).toContain("row7-BBBB");
  });

  it("无快照时返回空上下文且 prompt 不注入空标签", () => {
    expect(extractSideQuestionContext(null)).toBe("");
    const prompt = buildSideQuestionPrompt("Q");
    expect(prompt).not.toContain("<recent_context>");
    expect(prompt).not.toContain("<selected_text>");
    expect(prompt).toContain("<question>\nQ\n</question>");
  });
});
