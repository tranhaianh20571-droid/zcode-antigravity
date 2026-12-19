import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
  startMockProvider,
  writeMockPersonalProviderConfig,
  type MockReply,
} from "../browser-use-ab/mock-provider.ts";
import type { BenchmarkReport } from "../browser-use-ab/types.ts";

// 端到端接线自测：真实构建的 CLI 子进程 + 隔离 home + 本地确定性 mock provider（仅验证 --model、
// 会话用量/model-io 采集、判分与报告，不代表任何模型效果）。构建产物不存在时跳过。
const repoRoot = resolve(import.meta.dirname, "../..");
const cliPath = join(repoRoot, "apps/zcode-cli/packages/cli/dist/zcode.cjs");
const harnessCli = join(repoRoot, "scripts/browser-use-ab/cli.ts");

function runProcess(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    const timer = setTimeout(() => {
      child.kill();
      reject(
        new Error(`process timed out after ${options.timeoutMs}ms\nstderr: ${stderr.slice(-2000)}`),
      );
    }, options.timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ code, stdout, stderr });
    });
  });
}

test(
  "A/B harness CLI 端到端（mock provider）：--model 固定模型并生成真实用量指标与报告",
  { skip: existsSync(cliPath) ? false : `built CLI missing at ${cliPath}`, timeout: 180_000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "zcode-ab-mock-e2e-"));
    const provider = await startMockProvider({
      handler: () => ({
        text: '{"orderId":"ZC-2048","total":"$128.50"}',
        usage: { prompt_tokens: 1200, completion_tokens: 40, total_tokens: 1240 },
      }),
    });
    try {
      const providerConfig = join(root, "provider_config.json");
      await writeMockPersonalProviderConfig(providerConfig, {
        providerId: "mock-ab",
        modelId: "mock-model",
        baseUrl: provider.baseUrl,
      });
      const outDir = join(root, "report");
      const result = await runProcess(
        process.execPath,
        [
          "--import",
          "tsx",
          harnessCli,
          "--model",
          "mock-ab/mock-model",
          "--tasks",
          "t1",
          "--profiles",
          "baseline,compact",
          "--runs",
          "1",
          "--out",
          outDir,
          "--provider-config",
          providerConfig,
          "--preload-samples",
          "1",
          "--mock",
          "--timeout-ms",
          "120000",
        ],
        {
          cwd: repoRoot,
          env: process.env,
          timeoutMs: 180_000,
        },
      );
      assert.equal(
        result.code,
        0,
        `harness failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
      );
      const report = JSON.parse(
        await readFile(join(outDir, "report.json"), "utf8"),
      ) as BenchmarkReport;
      assert.equal(report.environment.realModel, false);
      assert.equal(report.environment.model, "mock-ab/mock-model");
      assert.equal(report.records.length, 2);
      assert.deepEqual(
        report.records.map((record) => record.profile),
        ["baseline", "compact"],
      );
      for (const record of report.records) {
        assert.equal(
          record.status,
          "passed",
          `${record.profile}: ${record.reason ?? record.error ?? ""}\n${record.stderrTail ?? ""}`,
        );
        assert.ok(record.sessionId, "CLI must return a real sessionId");
        assert.ok(record.metrics, "metrics must be collected from isolated session DB / model-io");
        assert.ok(record.metrics.modelMs > 0, "model-io durationMs should be recorded");
        assert.equal(record.metrics.rounds, 1);
        assert.ok(record.metrics.inputTokens > 0);
        assert.ok(record.metrics.outputTokens > 0);
        assert.ok(record.metrics.totalTokens > 0);
        assert.equal(record.metrics.browserCalls, 0);
      }
      const markdown = await readFile(join(outDir, "report.md"), "utf8");
      assert.match(markdown, /mock\/deterministic provider/);
      assert.match(markdown, /## 5\. Go\/No-Go Gates/);
      // 两个 profile 用同一 mock 没有速度/令牌差异，门槛应为 NO-GO/INCONCLUSIVE 而不是伪造 GO。
      assert.doesNotMatch(markdown, /GO \(all gates PASS\)/);
      assert.ok(provider.requests.length >= 2);
      for (const request of provider.requests) {
        assert.equal(request.body.model, "mock-model");
      }
    } finally {
      await provider.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "A/B harness CLI 真实浏览器链路（mock model 发出 mcp__node_repl__js 工具调用，compact）",
  { skip: existsSync(cliPath) ? false : `built CLI missing at ${cliPath}`, timeout: 240_000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "zcode-ab-browser-mock-e2e-"));
    let sawToolCall = false;
    let sawToolResultWithOrder = false;
    let toolResultSnippet = "";
    const provider = await startMockProvider({
      handler: ({ body }): MockReply => {
        const messages = Array.isArray(body.messages) ? body.messages : [];
        const hasToolResult = messages.some(
          (message) =>
            message &&
            typeof message === "object" &&
            (message as { role?: unknown }).role === "tool",
        );
        if (!hasToolResult) {
          const promptText = JSON.stringify(messages);
          const match = /http:\/\/127\.0\.0\.1:\d+\/t1\?r=[A-Za-z0-9_-]+/.exec(promptText);
          if (!match) return { text: "no task url found" };
          const tools = Array.isArray(body.tools) ? body.tools : [];
          const jsTool = tools.find(
            (tool) =>
              tool &&
              typeof tool === "object" &&
              (tool as { function?: { name?: unknown } }).function?.name === "mcp__node_repl__js",
          );
          if (!jsTool) return { text: "mcp__node_repl__js tool is not exposed" };
          sawToolCall = true;
          const code = [
            "const browser = await agent.browsers.get('cdp');",
            "const tab = await browser.tabs.new();",
            `await tab.goto(${JSON.stringify(match[0])});`,
            "const state = await tab.ax.state();",
            "state.text;",
          ].join("\n");
          return {
            toolCalls: [
              { name: "mcp__node_repl__js", arguments: { code, title: "Read T1 order page" } },
            ],
            usage: { prompt_tokens: 1500, completion_tokens: 80, total_tokens: 1580 },
          };
        }
        if (JSON.stringify(messages).includes("ZC-2048")) sawToolResultWithOrder = true;
        const toolMessage = messages.find(
          (message) =>
            message &&
            typeof message === "object" &&
            (message as { role?: unknown }).role === "tool",
        );
        toolResultSnippet = JSON.stringify(toolMessage).slice(0, 3000);
        return {
          text: '{"orderId":"ZC-2048","total":"$128.50"}',
          usage: { prompt_tokens: 2100, completion_tokens: 40, total_tokens: 2140 },
        };
      },
    });
    try {
      const providerConfig = join(root, "provider_config.json");
      await writeMockPersonalProviderConfig(providerConfig, {
        providerId: "mock-ab",
        modelId: "mock-model",
        baseUrl: provider.baseUrl,
      });
      const outDir = join(root, "report");
      const result = await runProcess(
        process.execPath,
        [
          "--import",
          "tsx",
          harnessCli,
          "--model",
          "mock-ab/mock-model",
          "--tasks",
          "t1",
          "--profiles",
          "compact",
          "--runs",
          "1",
          "--out",
          outDir,
          "--provider-config",
          providerConfig,
          "--preload-samples",
          "2",
          "--mock",
          "--timeout-ms",
          "180000",
        ],
        { cwd: repoRoot, env: process.env, timeoutMs: 240_000 },
      );
      assert.equal(
        result.code,
        0,
        `harness failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
      );
      const report = JSON.parse(
        await readFile(join(outDir, "report.json"), "utf8"),
      ) as BenchmarkReport;
      const record = report.records[0]!;
      assert.equal(
        record.status,
        "passed",
        `${record.reason ?? record.error ?? ""}\n${record.stderrTail ?? ""}`,
      );
      assert.equal(sawToolCall, true, "mock model did not receive mcp__node_repl__js tool");
      assert.equal(
        sawToolResultWithOrder,
        true,
        `AX state tool result did not contain the page order id; tool result: ${toolResultSnippet}\nresponse: ${record.response ?? ""}\nstderr: ${(record.stderrTail ?? "").slice(-1500)}`,
      );
      assert.ok(record.metrics, "metrics missing");
      assert.equal(record.metrics.rounds, 2, "one tool-call round + one final round");
      assert.equal(record.metrics.modelIoRequests, 2);
      assert.ok(
        record.metrics.browserCalls >= 1,
        `expected js tool calls, got ${record.metrics.browserCalls}`,
      );
      assert.ok(record.metrics.browserMs > 0);
      assert.equal(record.metrics.browserErrors, 0);
      assert.equal(report.preloadProbe.status, "ready");
      assert.ok(report.preloadProbe.medianMs !== undefined && report.preloadProbe.medianMs >= 0);
      // 宿主 preload 单独列示：browserCalls × 探针中位耗时，不混入模型耗时。
      assert.equal(
        record.metrics.hostPreloadMs,
        record.metrics.browserCalls * report.preloadProbe.medianMs!,
      );
      assert.ok(record.metrics.hostPreloadEstimated);
      assert.ok(record.metrics.totalTokens >= 1580 + 2140);
    } finally {
      await provider.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
