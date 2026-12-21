import { describe, expect, it } from "vitest";
import { createInMemorySessionEventStore, createSqliteSessionStore } from "@zcode/adapters/storage";
import { createSessionId } from "@zcode/contracts";
import { createRegistryBackedTestApp } from "./helpers/registry-backed-test-app.js";

/**
 * Ticket 03：Settings 规划节奏经 runtimeConfig 进入 Plan 轮内提醒。
 * 验证 single-stage / two-stage 分别改变提醒里的审阅阶段指导，且不改工具列表。
 */
describe("Bootstrap 投影 Plan 规划节奏到轮内提醒", () => {
  it("planReviewRhythm=single-stage 时 Plan 提醒要求单段 stage=plan", async () => {
    const store = await createSqliteSessionStore({ dbPath: ":memory:" });
    const events = createInMemorySessionEventStore();
    const sessionId = createSessionId("plan-review-rhythm-single");
    let capturedMessages = "";
    try {
      const app = await createRegistryBackedTestApp({
        env: {},
        sessionId,
        sessionStore: store,
        eventStore: events,
        skipUserConfig: true,
        runtimeConfig: {
          workingDirectory: process.cwd(),
          mode: "build",
          planEnabled: true,
          planReviewRhythm: "single-stage",
          mcp: { enabled: false },
        },
        modelExecutor: {
          async generateText(request) {
            capturedMessages = JSON.stringify(request.messages);
            return {
              finishReason: "stop" as const,
              text: "done",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          },
        },
      });
      await app.submitPrompt("design a plan");
      expect(capturedMessages).toContain("Single-stage review (session planning rhythm)");
      expect(capturedMessages).not.toContain("Two-step review (large tasks)");
    } finally {
      store.close();
    }
  });

  it("planReviewRhythm=two-stage 时 Plan 提醒要求严格 Spec → Tickets 两段", async () => {
    const store = await createSqliteSessionStore({ dbPath: ":memory:" });
    const events = createInMemorySessionEventStore();
    const sessionId = createSessionId("plan-review-rhythm-two");
    let capturedMessages = "";
    try {
      const app = await createRegistryBackedTestApp({
        env: {},
        sessionId,
        sessionStore: store,
        eventStore: events,
        skipUserConfig: true,
        runtimeConfig: {
          workingDirectory: process.cwd(),
          mode: "build",
          planEnabled: true,
          planReviewRhythm: "two-stage",
          mcp: { enabled: false },
        },
        modelExecutor: {
          async generateText(request) {
            capturedMessages = JSON.stringify(request.messages);
            return {
              finishReason: "stop" as const,
              text: "done",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          },
        },
      });
      await app.submitPrompt("design a plan");
      expect(capturedMessages).toContain("Two-step review (session planning rhythm)");
      expect(capturedMessages).toContain('stage=\\"spec\\"');
      expect(capturedMessages).toContain('stage=\\"tickets\\"');
    } finally {
      store.close();
    }
  });
});
