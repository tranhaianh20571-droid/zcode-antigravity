import assert from "node:assert/strict";
import test from "node:test";
import type { ZCodeAppOptions } from "@zcode/bootstrap";
import type { RunContext } from "@zcode/shared-types";
import { resolveCliModelSelection } from "../src/provider-runtime-env.js";
import { run, type RunDependencies } from "../src/run.js";

/**
 * `--model <provider/model>` 模型固定参数（docs/browser-use/2026-12-20-browser-use-ab-benchmark-spec.md §2）。
 * 只覆盖解析、校验顺序与作用域；真实模型执行由基准框架的 mock/真实 provider 验收覆盖。
 */

const MODEL_SCOPE_ERROR = "--model can only be used with --prompt or --target.";
const MODEL_EMPTY_ERROR = "--model requires a non-empty <provider/model> value.";

interface FakeModel {
  modelId: string;
  reasoningLevels: string[];
}

function createRegistry(models: Record<string, FakeModel[]>) {
  const providers = new Map(
    Object.entries(models).map(([providerId, entries]) => [
      providerId,
      entries.map((entry) => ({
        modelId: entry.modelId,
        config: {
          optionSpecs: {
            reasoningLevel: { values: entry.reasoningLevels },
          },
        },
      })),
    ]),
  );
  return {
    getProvider(providerId: string) {
      const entries = providers.get(providerId);
      return entries ? { models: entries } : undefined;
    },
    getModel(providerId: string, modelId: string) {
      return providers.get(providerId)?.find((entry) => entry.modelId === modelId);
    },
    validateSelection(selection: {
      providerId: string;
      modelId: string;
      options?: { reasoningLevel?: string };
    }) {
      const model = providers
        .get(selection.providerId)
        ?.find((entry) => entry.modelId === selection.modelId);
      if (!model) return { ok: false as const, code: "model-not-found" };
      const level = selection.options?.reasoningLevel;
      if (!level) return { ok: false as const, code: "reasoning-level-missing" };
      if (!model.config.optionSpecs.reasoningLevel.values.includes(level)) {
        return { ok: false as const, code: "reasoning-level-not-supported" };
      }
      return { ok: true as const };
    },
  };
}

const REGISTRY = createRegistry({
  p: [
    { modelId: "m", reasoningLevels: ["disabled", "low", "high"] },
    { modelId: "nested/model", reasoningLevels: ["only"] },
  ],
  other: [{ modelId: "x", reasoningLevels: [] }],
});

test("resolveCliModelSelection 在首个斜杠切分并取模型默认推理档位", () => {
  assert.deepEqual(resolveCliModelSelection(REGISTRY, "  p/m  "), {
    providerId: "p",
    modelId: "m",
    options: { reasoningLevel: "high" },
  });
  // model id 可包含 `/`：只在首个斜杠处切分。
  assert.deepEqual(resolveCliModelSelection(REGISTRY, "p/nested/model"), {
    providerId: "p",
    modelId: "nested/model",
    options: { reasoningLevel: "only" },
  });
});

test("resolveCliModelSelection 拒绝非法格式、未知 provider/model 与空档位模型", () => {
  assert.throws(() => resolveCliModelSelection(REGISTRY, "   "), /non-empty/);
  assert.throws(() => resolveCliModelSelection(REGISTRY, "p"), /<provider>\/<model>/);
  assert.throws(() => resolveCliModelSelection(REGISTRY, "/m"), /<provider>\/<model>/);
  assert.throws(() => resolveCliModelSelection(REGISTRY, "p/"), /<provider>\/<model>/);
  assert.throws(() => resolveCliModelSelection(REGISTRY, "missing/m"), /Unknown --model provider/);
  assert.throws(
    () => resolveCliModelSelection(REGISTRY, "p/missing"),
    /Unknown --model: p\/missing\. Available models: p\/m, p\/nested\/model\./,
  );
  assert.throws(
    () => resolveCliModelSelection(REGISTRY, "other/x"),
    /has no available reasoning level/,
  );
});

function harness(argv: string[], registry = REGISTRY) {
  let stdout = "";
  let stderr = "";
  const appOptions: ZCodeAppOptions[] = [];
  const ctx: RunContext = {
    argv,
    stdin: { isTTY: true } as NodeJS.ReadStream,
    stdout: {
      isTTY: true,
      write: (chunk: string) => {
        stdout += chunk;
        return true;
      },
    } as NodeJS.WriteStream,
    stderr: {
      write: (chunk: string) => {
        stderr += chunk;
        return true;
      },
    } as NodeJS.WriteStream,
  };
  const result = {
    response: "done",
    events: [],
    projection: { status: "idle", turnCount: 1, totalTokenCount: 0 },
    traceId: "trace-model-option",
    turnId: "turn-model-option",
  };
  const deps: RunDependencies = {
    skipUserConfig: true,
    env: {},
    loadDotenv: () => ({ keys: [], loaded: false }),
    resolveLatestSession: async () => ({ id: "sess_latest" }) as never,
    resolveWorkspaceGitBranch: async () => undefined,
    listCustomCommands: async () => ({ commands: [], diagnostics: [] }),
    startProcessProviderRegistryRuntime: async () =>
      ({ runtime: { registryService: registry }, dispose: () => {} }) as never,
    createZCodeApp: (options) => {
      appOptions.push(options!);
      return {
        sessionId: "sess_model_option",
        traceId: "trace-model-option",
        runtime: {},
        close: async () => {},
        getLocale: () => "en-US",
        getModel: () => "p/m",
        getThoughtLevel: () => "high",
        submitPrompt: async () => result,
      } as never;
    },
    runZCodeProtocolAgent: async () => {},
    runTui: async () => 0,
  };
  return { ctx, deps, appOptions, stdout: () => stdout, stderr: () => stderr };
}

for (const promptFlag of ["-p", "--prompt", "--target"]) {
  test(`${promptFlag} --model 写入 runtimeConfig.modelSelection`, async () => {
    const h = harness([promptFlag, "hello", "--model", "p/m"]);
    assert.equal(await run(h.ctx, h.deps), 0, h.stderr());
    assert.equal(h.appOptions.length, 1);
    assert.deepEqual(h.appOptions[0].runtimeConfig?.modelSelection, {
      providerId: "p",
      modelId: "m",
      options: { reasoningLevel: "high" },
    });
  });
}

test("未传 --model 时不写 runtimeConfig.modelSelection", async () => {
  const h = harness(["-p", "hello"]);
  assert.equal(await run(h.ctx, h.deps), 0, h.stderr());
  assert.equal(h.appOptions[0].runtimeConfig?.modelSelection, undefined);
});

test("--model 未知模型在创建 app 之前失败且退出码为 1", async () => {
  const h = harness(["-p", "hello", "--model", "p/missing"]);
  assert.equal(await run(h.ctx, h.deps), 1);
  assert.match(h.stderr(), /^Error: Unknown --model: p\/missing\./);
  assert.equal(h.appOptions.length, 0);
});

test("--model 空串在入口失败且不创建 app", async () => {
  const h = harness(["-p", "hello", "--model", "   "]);
  assert.equal(await run(h.ctx, h.deps), 1);
  assert.equal(h.stderr(), `${MODEL_EMPTY_ERROR}\n`);
  assert.equal(h.appOptions.length, 0);
});

test("--model 缺值被严格参数解析拒绝", async () => {
  const h = harness(["-p", "hello", "--model"]);
  assert.equal(await run(h.ctx, h.deps), 1);
  assert.match(h.stderr(), /--model/);
  assert.equal(h.appOptions.length, 0);
});

for (const argv of [
  ["tui"],
  ["app-server", "--stdio"],
  ["agent-server", "--stdio"],
  ["doctor"],
  ["skills"],
  ["plugins"],
  ["commands"],
  ["login"],
  ["logout"],
]) {
  test(`--model 拒绝非 prompt/target 子命令：${argv[0]}`, async () => {
    const h = harness([...argv, "--model", "p/m"]);
    assert.equal(await run(h.ctx, h.deps), 1);
    assert.equal(h.stderr(), `${MODEL_SCOPE_ERROR}\n`);
    assert.equal(h.appOptions.length, 0);
    assert.equal(h.stdout(), "");
  });
}
