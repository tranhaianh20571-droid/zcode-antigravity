import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createInMemorySessionEventStore, createSqliteSessionStore } from "@zcode/adapters/storage";
import { createSessionId, SessionEventType } from "@zcode/contracts";
import { createRegistryBackedTestApp } from "./helpers/registry-backed-test-app.js";

/**
 * 回归原因：Bootstrap 自建并注入 PermissionService 会替代 Core 默认构造器，必须像
 * `planAutoEnterEnabled` 一样投影 Host 下发的 `runtimeConfig.planArtifactDirectories`；
 * 否则会话偏好配置的白名单目录会被丢弃，Plan 态写规划产物被误拒。同时确认白名单
 * 不会放宽到源码文件。
 */
describe("Bootstrap 注入的 PermissionService 投影 Plan 白名单目录", () => {
  it("允许写 planArtifactDirectories 指定目录内的规划文档，仍拒绝源码写入", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "zcode-plan-artifact-dir-"));
    const store = await createSqliteSessionStore({ dbPath: ":memory:" });
    const events = createInMemorySessionEventStore();
    const sessionId = createSessionId("plan-artifact-dir-injected");
    mkdirSync(join(workspace, "custom-plans"), { recursive: true });
    mkdirSync(join(workspace, "src"), { recursive: true });
    const planPath = join(workspace, "custom-plans", "plan.md");
    const sourcePath = join(workspace, "src", "main.ts");
    let modelCalls = 0;
    try {
      const app = await createRegistryBackedTestApp({
        env: {},
        sessionId,
        sessionStore: store,
        eventStore: events,
        skipUserConfig: true,
        runtimeConfig: {
          workingDirectory: workspace,
          mode: "yolo",
          planEnabled: true,
          planArtifactDirectories: ["custom-plans"],
          mcp: { enabled: false },
        },
        modelExecutor: {
          async generateText() {
            modelCalls++;
            const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
            if (modelCalls === 1) {
              return {
                finishReason: "tool-calls" as const,
                text: "",
                usage,
                toolCalls: [
                  {
                    id: "plan-artifact-custom-1",
                    name: "Write",
                    input: { file_path: planPath, content: "# Plan artifact\n" },
                  },
                  {
                    id: "plan-artifact-source-1",
                    name: "Write",
                    input: { file_path: sourcePath, content: "export {};\n" },
                  },
                ],
              };
            }
            return { finishReason: "stop" as const, text: "done", usage };
          },
        },
      });

      await app.submitPrompt("write the plan artifact");

      expect(existsSync(planPath)).toBe(true);
      expect(readFileSync(planPath, "utf-8")).toBe("# Plan artifact\n");
      expect(existsSync(sourcePath)).toBe(false);
      const stored = await events.getEvents(sessionId);
      const denied = stored.filter((event) => event.type === SessionEventType.PermissionDenied);
      expect(denied).toEqual([
        expect.objectContaining({
          payload: expect.objectContaining({
            toolCallId: "plan-artifact-source-1",
            toolName: "Write",
            reason: expect.stringContaining("Plan mode"),
          }),
        }),
      ]);
    } finally {
      store.close();
      rmSync(workspace, { force: true, recursive: true });
    }
  });
});
