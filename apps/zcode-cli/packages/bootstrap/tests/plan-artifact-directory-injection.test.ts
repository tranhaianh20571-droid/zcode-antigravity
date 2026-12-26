import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createInMemorySessionEventStore, createSqliteSessionStore } from "@zcode/adapters/storage";
import { createSessionId, type PermissionBrokerRequest } from "@zcode/contracts";
import { appSettingsSchema } from "@zcode/shared";
import { getGenUiOutputDirectory } from "@zcode/shared/node";
import { createRegistryBackedTestApp } from "./helpers/registry-backed-test-app.js";

/**
 * Intent 模式的免审批写入边界只有会话 Gen UI 目录（外部实验目录已移除）：
 * 已移除可配置的规划文档目录白名单（旧 setting.json 残留字段被静默忽略），
 * 项目目录写入在 Intent 下直接 deny，不弹确认、不自动落盘。
 */
describe("Bootstrap Intent 模式 Gen UI 写入边界", () => {
  it("允许 Gen UI 目录写入，项目目录与源码目录在 Intent 下直接 deny（历史实验目录不再免审）", async () => {
    const root = mkdtempSync(join(tmpdir(), "zcode-plan-artifact-dir-"));
    const workspace = join(root, "workspace");
    const genUiOutputRoot = join(root, "gen-ui-root");
    const legacyExperiments = join(root, ".zcode", "experiments", "workspace-0123456789ab");
    const store = await createSqliteSessionStore({ dbPath: ":memory:" });
    const events = createInMemorySessionEventStore();
    const sessionId = createSessionId("plan-artifact-dir-injected");
    mkdirSync(join(workspace, "custom-plans"), { recursive: true });
    mkdirSync(join(workspace, "src"), { recursive: true });
    mkdirSync(legacyExperiments, { recursive: true });
    const planPath = join(workspace, "custom-plans", "plan.md");
    const sourcePath = join(workspace, "src", "main.ts");
    const legacyExperimentPath = join(legacyExperiments, "prototype.html");
    const genUiDir = getGenUiOutputDirectory(genUiOutputRoot, {
      sessionId,
      workspacePath: workspace,
    });
    const genUiPath = join(genUiDir, "demo.html");
    const brokerRequests: PermissionBrokerRequest[] = [];
    let modelCalls = 0;
    try {
      const app = await createRegistryBackedTestApp({
        env: { ZCODE_GEN_UI_OUTPUT_ROOT: genUiOutputRoot },
        includeVisualize: true,
        sessionId,
        sessionStore: store,
        eventStore: events,
        skipUserConfig: true,
        runtimeConfig: {
          workingDirectory: workspace,
          mode: "build",
          governanceMode: "intent",
          presentationSurface: "zcode_desktop",
          genUiOutputRoot,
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
                    input: { file_path: legacyExperimentPath, content: "<html>ok</html>\n" },
                  },
                  {
                    id: "plan-artifact-genui-1",
                    name: "Write",
                    input: { file_path: genUiPath, content: "<div>gen</div>\n" },
                  },
                ],
              };
            }
            return { finishReason: "stop" as const, text: "done", usage };
          },
        },
      });

      await app.submitPrompt("write the plan artifact");

      // Gen UI 目录内免审批直接落盘；项目目录、源码与已移除的实验目录在 Intent 下直接 deny（不询问）。
      expect(existsSync(genUiPath)).toBe(true);
      expect(readFileSync(genUiPath, "utf-8")).toBe("<div>gen</div>\n");
      expect(existsSync(legacyExperimentPath)).toBe(false);
      expect(existsSync(planPath)).toBe(false);
      expect(existsSync(sourcePath)).toBe(false);
      expect(brokerRequests).toEqual([]);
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
