import { describe, expect, it } from "vitest";
import { createInMemorySessionEventStore, createSqliteSessionStore } from "@zcode/adapters/storage";
import { createSessionId, SessionEventType } from "@zcode/contracts";
import { createRegistryBackedTestApp } from "./helpers/registry-backed-test-app.js";

const ENTER_PLAN_MODE_TOOL_NAME = "EnterPlanMode";

/**
 * Native / Intent 双模式治理：模式切换只由用户在输入框控制，模型不再能通过 EnterPlanMode 切换。
 * 默认主会话 provider-visible 工具池不暴露 EnterPlanMode；历史/旧脚本调用会返回稳定退役提示，
 * 且不会改变会话治理模式。
 */
describe("Bootstrap 主会话退役 EnterPlanMode", () => {
  it("模型调用 EnterPlanMode 返回工具错误且不切换治理模式", async () => {
    const store = await createSqliteSessionStore({ dbPath: ":memory:" });
    const events = createInMemorySessionEventStore();
    const sessionId = createSessionId("plan-auto-enter-disabled");
    let modelCalls = 0;
    const toolMessages: string[] = [];
    try {
      const app = await createRegistryBackedTestApp({
        env: {},
        sessionId,
        sessionStore: store,
        eventStore: events,
        skipUserConfig: true,
        runtimeConfig: {
          workingDirectory: process.cwd(),
          mode: "build" as const,
          mcp: { enabled: false },
        },
        modelExecutor: {
          async generateText(request) {
            modelCalls++;
            const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
            if (modelCalls === 1) {
              return {
                finishReason: "tool-calls" as const,
                text: "",
                usage,
                toolCalls: [
                  { id: "plan-auto-enter-1", name: ENTER_PLAN_MODE_TOOL_NAME, input: {} },
                ],
              };
            }
            for (const message of request.messages) {
              if (message.role === "tool") toolMessages.push(String(message.content));
            }
            return { finishReason: "stop" as const, text: "done", usage };
          },
        },
      });
      await app.submitPrompt("design an approach");
      const stored = await events.getEvents(sessionId);
      expect(toolMessages.join("\n")).toContain("EnterPlanMode is retired");
      // 不存在旧的权限拒绝分支，也不得自动切换治理模式。
      expect(stored.filter((event) => event.type === SessionEventType.PermissionDenied)).toEqual(
        [],
      );
      expect(stored.filter((event) => event.type === SessionEventType.SessionModeChanged)).toEqual(
        [],
      );
    } finally {
      store.close();
    }
  });
});
