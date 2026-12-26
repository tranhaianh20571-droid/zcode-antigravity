import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createInMemorySessionEventStore, createSqliteSessionStore } from "@zcode/adapters/storage";
import { createSessionId } from "@zcode/contracts";
import { createRegistryBackedTestApp } from "./helpers/registry-backed-test-app.js";

/**
 * Intent 轮内提醒由 Core 统一生成：经 runtimeConfig 的入口治理模式与 Gen UI 目录投影到请求消息，
 * 外部实验目录已移除，不再有 planReviewRhythm / Spec → Tickets 节奏分支。
 */
describe("Bootstrap 投影 Intent 模式提醒", () => {
  it("Intent 提醒包含 Gen UI 目录路径且不包含已移除的实验目录与旧规划节奏方法论", async () => {
    const dataBaseDir = mkdtempSync(join(tmpdir(), "zcode-intent-reminder-"));
    const genUiOutputRoot = join(dataBaseDir, "gen-ui-root");
    const store = await createSqliteSessionStore({ dbPath: ":memory:" });
    const events = createInMemorySessionEventStore();
    const sessionId = createSessionId("intent-reminder-bootstrap");
    let capturedMessages = "";
    try {
      const app = await createRegistryBackedTestApp({
        env: { ZCODE_GEN_UI_OUTPUT_ROOT: genUiOutputRoot },
        includeVisualize: true,
        sessionId,
        sessionStore: store,
        eventStore: events,
        skipUserConfig: true,
        runtimeConfig: {
          workingDirectory: process.cwd(),
          mode: "build",
          governanceMode: "intent",
          dataBaseDir,
          presentationSurface: "zcode_desktop",
          genUiOutputRoot,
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
      expect(capturedMessages).toContain("## Intent mode (intent layer)");
      expect(capturedMessages).toContain("Session Gen UI output directory");
      expect(capturedMessages).not.toContain("Experiments directory");
      expect(capturedMessages).not.toContain(".zcode/experiments");
      expect(capturedMessages).not.toContain("planReviewRhythm");
      expect(capturedMessages).not.toContain("Two-step review");
      expect(capturedMessages).not.toContain("Single-stage review");
    } finally {
      store.close();
      rmSync(dataBaseDir, { force: true, recursive: true });
    }
  });
});
