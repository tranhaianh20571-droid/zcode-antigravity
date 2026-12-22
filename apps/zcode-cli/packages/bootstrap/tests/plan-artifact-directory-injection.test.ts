import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createInMemorySessionEventStore, createSqliteSessionStore } from "@zcode/adapters/storage";
import { createSessionId, type PermissionBrokerRequest } from "@zcode/contracts";
import { appSettingsSchema } from "@zcode/shared";
import { createRegistryBackedTestApp } from "./helpers/registry-backed-test-app.js";

/**
 * Intent 模式的免审批写入边界只有独立实验目录与会话 Gen UI 目录：
 * 已移除可配置的规划文档目录白名单（旧 setting.json 残留字段被静默忽略），
 * 项目目录写入必须走意图确认（ask），不得自动落盘。
 */
describe("Bootstrap Intent 模式实验目录写入边界", () => {
  it("允许实验目录内任意扩展名写入，项目目录写入需意图确认", async () => {
    const root = mkdtempSync(join(tmpdir(), "zcode-plan-artifact-dir-"));
    const workspace = join(root, "workspace");
    const experiments = join(root, "experiments");
    const store = await createSqliteSessionStore({ dbPath: ":memory:" });
    const events = createInMemorySessionEventStore();
    const sessionId = createSessionId("plan-artifact-dir-injected");
    mkdirSync(join(workspace, "custom-plans"), { recursive: true });
    mkdirSync(join(workspace, "src"), { recursive: true });
    mkdirSync(experiments, { recursive: true });
    const planPath = join(workspace, "custom-plans", "plan.md");
    const sourcePath = join(workspace, "src", "main.ts");
    const experimentPath = join(experiments, "prototype.html");
    const brokerRequests: PermissionBrokerRequest[] = [];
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
          mode: "build",
          governanceMode: "intent",
          experimentsDirectory: experiments,
          mcp: { enabled: false },
        },
        permissionBroker: {
          async requestPermission(request) {
            brokerRequests.push(request);
            return { decision: "deny", reason: "denied in test" };
          },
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
                  {
                    id: "plan-artifact-experiment-1",
                    name: "Write",
                    input: { file_path: experimentPath, content: "<html>ok</html>\n" },
                  },
                ],
              };
            }
            return { finishReason: "stop" as const, text: "done", usage };
          },
        },
      });

      await app.submitPrompt("write the plan artifact");

      // 实验目录内免审批直接落盘。
      expect(existsSync(experimentPath)).toBe(true);
      expect(readFileSync(experimentPath, "utf-8")).toBe("<html>ok</html>\n");
      // 规划文档目录设置已移除：项目目录与源码目录在 Intent 下都走意图确认并被拒绝。
      expect(existsSync(planPath)).toBe(false);
      expect(existsSync(sourcePath)).toBe(false);
      expect(brokerRequests.map((request) => request.ruleId)).toEqual([
        "mode.intent.sourceWrite",
        "mode.intent.sourceWrite",
      ]);
      expect(brokerRequests.every((request) => request.intentGrantScopes?.[0] === "source_files")).toBe(
        true,
      );
    } finally {
      store.close();
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("旧 setting.json 残留 planArtifactDirectories 字段时静默兼容忽略", () => {
    const parsed = appSettingsSchema.parse({
      planArtifactDirectories: ["docs/plans"],
      defaultGovernanceMode: "intent",
    });
    expect(parsed).not.toHaveProperty("planArtifactDirectories");
    expect(parsed.defaultGovernanceMode).toBe("intent");
  });
});
