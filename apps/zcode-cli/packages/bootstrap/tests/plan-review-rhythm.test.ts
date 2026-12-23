import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createInMemorySessionEventStore, createSqliteSessionStore } from "@zcode/adapters/storage";
import { createSessionId } from "@zcode/contracts";
import { resolveWorkspaceExperimentsDir } from "@zcode/shared/managed-worktree";
import { createRegistryBackedTestApp } from "./helpers/registry-backed-test-app.js";

/**
 * Intent 轮内提醒由 Core 统一生成：经 runtimeConfig 的入口治理模式与独立实验目录投影到请求消息，
 * 不再有 planReviewRhythm / Spec → Tickets 节奏分支。
 */
describe("Bootstrap 投影 Intent 模式提醒与实验目录", () => {
  it("Intent 提醒包含独立实验目录路径且不包含旧规划节奏方法论", async () => {
    const dataBaseDir = mkdtempSync(join(tmpdir(), "zcode-intent-reminder-"));
    const store = await createSqliteSessionStore({ dbPath: ":memory:" });
    const events = createInMemorySessionEventStore();
    const sessionId = createSessionId("intent-reminder-bootstrap");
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
          governanceMode: "intent",
          dataBaseDir,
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
      const expectedExperiments = resolveWorkspaceExperimentsDir({
        dataBaseDir,
        workspacePath: process.cwd(),
      });
      expect(capturedMessages).toContain("## Intent mode (intent layer)");
      expect(capturedMessages).toContain(JSON.stringify(expectedExperiments).slice(1, -1));
      expect(capturedMessages).not.toContain("planReviewRhythm");
      expect(capturedMessages).not.toContain("Two-step review");
      expect(capturedMessages).not.toContain("Single-stage review");
    } finally {
      store.close();
      rmSync(dataBaseDir, { force: true, recursive: true });
    }
  });
});
