import { describe, expect, it } from "vitest";
import { createInMemorySessionEventStore, createSqliteSessionStore } from "@zcode/adapters/storage";
import { createSessionId, SessionEventType } from "@zcode/contracts";
import { createRegistryBackedTestApp } from "./helpers/registry-backed-test-app.js";

const ENTER_PLAN_MODE_TOOL_NAME = "EnterPlanMode";

/**
 * 回归原因：Bootstrap 自己 `new PermissionService(...)` 注入给 Core，会替代 Core 默认构造器；
 * 该注入点若不投影 `runtimeConfig.planAutoEnterEnabled`，Host 已下传的「关闭自动进入 Plan」
 * 偏好就会被丢弃，模型发出的 EnterPlanMode 仍会成功。此处用真实 App + 内存存储锁定
 * 「偏好 false → 权限层拒绝（PermissionDenied 事件 + 模型可见工具错误）且不切 Plan」，
 * 以及「偏好缺省 true → 仍可自动进入」的端到端行为。
 */
async function fixture(planAutoEnterEnabled: boolean | undefined) {
  const store = await createSqliteSessionStore({ dbPath: ":memory:" });
  const events = createInMemorySessionEventStore();
  const sessionId = createSessionId("plan-auto-enter-disabled");
  let modelCalls = 0;
  const toolMessages: string[] = [];
  const app = await createRegistryBackedTestApp({
    env: {},
    sessionId,
    sessionStore: store,
    eventStore: events,
    skipUserConfig: true,
    // 此夹具只验证权限判定与事件投影；隔离目录 MCP 自动连接，真实工具链由 Electron E2E 验证。
    runtimeConfig: {
      workingDirectory: process.cwd(),
      mode: "build" as const,
      mcp: { enabled: false },
      ...(planAutoEnterEnabled === undefined ? {} : { planAutoEnterEnabled }),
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
            toolCalls: [{ id: "plan-auto-enter-1", name: ENTER_PLAN_MODE_TOOL_NAME, input: {} }],
          };
        }
        // 第二轮拿到的是工具结果回灌，记录模型实际看到的拒绝原因。
        for (const message of request.messages) {
          if (message.role === "tool") toolMessages.push(String(message.content));
        }
        return { finishReason: "stop" as const, text: "done", usage };
      },
    },
  });
  return {
    app,
    events,
    store,
    sessionId,
    toolMessages,
    async close() {
      await app.close();
      store.close();
    },
  };
}

describe("Bootstrap 注入的 PermissionService 投影 Plan 自动进入偏好", () => {
  it("planAutoEnterEnabled=false 时拒绝模型自动 EnterPlanMode", async () => {
    const f = await fixture(false);
    try {
      await f.app.submitPrompt("design an approach");
      const stored = await f.events.getEvents(f.sessionId);
      expect(
        stored.filter((event) => event.type === SessionEventType.PermissionDenied),
      ).toEqual([
        expect.objectContaining({
          payload: expect.objectContaining({
            toolCallId: "plan-auto-enter-1",
            toolName: ENTER_PLAN_MODE_TOOL_NAME,
            reason: expect.stringContaining("Automatic plan mode entry is disabled"),
          }),
        }),
      ]);
      // 拒绝必须回灌到模型可见的工具结果，而不只是留一条事件。
      expect(f.toolMessages).toContain(
        "Automatic plan mode entry is disabled for this session. Ask the user to switch to plan mode manually.",
      );
      // 被拒绝的切换不得改变 Plan 态。
      expect(
        stored.filter((event) => event.type === SessionEventType.SessionModeChanged),
      ).toEqual([]);
    } finally {
      await f.close();
    }
  });

  it("planAutoEnterEnabled 缺省（true）时保留原有自动进入行为", async () => {
    const f = await fixture(undefined);
    try {
      await f.app.submitPrompt("design an approach");
      const stored = await f.events.getEvents(f.sessionId);
      expect(
        stored.filter((event) => event.type === SessionEventType.PermissionDenied),
      ).toEqual([]);
      expect(
        stored.filter((event) => event.type === SessionEventType.SessionModeChanged),
      ).toEqual([
        expect.objectContaining({
          payload: expect.objectContaining({
            planEnabled: true,
            source: "tool",
            toolCallId: "plan-auto-enter-1",
          }),
        }),
      ]);
    } finally {
      await f.close();
    }
  });
});
