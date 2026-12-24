import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  resolveSubagentRuntimeProfiles,
  subagentRuntimeConfigSchema,
  toSubagentRuntimeSnapshot,
} from "@zcode/shared";
import { normalizeAgentProfiles } from "@zcode/core";
import { loadZCodeAgentProfiles } from "../src/subagents.js";
import { parseRuntimeSubagentConfig } from "../src/runtime-subagents/index.js";
import { createModelCatalogPort } from "../src/app/model-catalog-port.js";

const roots: string[] = [];
const WORKER_OVERRIDE = {
  providerId: "custom:native-a",
  modelId: "model-a",
  options: { reasoningLevel: "high" },
};
const GP_OVERRIDE = {
  providerId: "custom:native-gp",
  modelId: "gp-default",
  options: { reasoningLevel: "low" },
};

async function writeState(state: Record<string, unknown>) {
  const root = await mkdtemp(join(tmpdir(), "zcode-worker-slot-"));
  roots.push(root);
  await mkdir(join(root, "v2"), { recursive: true });
  await writeFile(
    join(root, "v2", "agents-state.json"),
    JSON.stringify({ builtInModelDefaultsRevision: 1, ...state }),
  );
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("worker 独立默认模型槽位：状态文件 -> bootstrap -> runtime profile 与协议快照", () => {
  it("loadZCodeAgentProfiles 独立读取 worker 覆盖且不改变 general-purpose 覆盖，并写入 runtime profile", async () => {
    const root = await writeState({
      builtInModelSelectionOverrides: {
        worker: WORKER_OVERRIDE,
        "general-purpose": GP_OVERRIDE,
      },
    });
    const loaded = await loadZCodeAgentProfiles({
      storageRoot: root,
      workingDirectory: join(root, "project"),
    });
    expect(loaded.builtInModelSelectionOverrides.worker).toEqual(WORKER_OVERRIDE);
    expect(loaded.builtInModelSelectionOverrides["general-purpose"]).toEqual(GP_OVERRIDE);

    const profiles = normalizeAgentProfiles(loaded.profiles, {
      builtInModelSelectionOverrides: loaded.builtInModelSelectionOverrides,
      builtInModelInheritParent: loaded.builtInModelInheritParent,
    });
    const worker = profiles.find((p) => p.name === "worker" && p.source === "built-in")!;
    const gp = profiles.find((p) => p.name === "general-purpose" && p.source === "built-in")!;
    expect(worker.modelSelection).toEqual(WORKER_OVERRIDE);
    expect(gp.modelSelection).toEqual(GP_OVERRIDE);
    expect(worker.systemPrompt).toContain("You are a Zeno execution Worker");
  });

  it("worker 跟随主模型与具体覆盖互斥：具体覆盖优先，未覆盖时 builtInModelInheritParent 保留 worker", async () => {
    const bothRoot = await writeState({
      builtInModelSelectionOverrides: { worker: WORKER_OVERRIDE },
      builtInModelInheritParent: ["worker", "Explore"],
    });
    const loadedBoth = await loadZCodeAgentProfiles({
      storageRoot: bothRoot,
      workingDirectory: join(bothRoot, "project"),
    });
    expect(loadedBoth.builtInModelInheritParent).toEqual(["Explore"]);

    const inheritRoot = await writeState({
      builtInModelSelectionOverrides: { "general-purpose": GP_OVERRIDE },
      builtInModelInheritParent: ["worker"],
    });
    const loadedInherit = await loadZCodeAgentProfiles({
      storageRoot: inheritRoot,
      workingDirectory: join(inheritRoot, "project"),
    });
    expect(loadedInherit.builtInModelInheritParent).toEqual(["worker"]);
    const profiles = normalizeAgentProfiles(loadedInherit.profiles, {
      builtInModelSelectionOverrides: loadedInherit.builtInModelSelectionOverrides,
      builtInModelInheritParent: loadedInherit.builtInModelInheritParent,
    });
    const worker = profiles.find((p) => p.name === "worker" && p.source === "built-in")!;
    expect(worker.inheritParentModel).toBe(true);
    expect(worker.modelSelection).toBeUndefined();
  });

  it("Host 下发协议快照 toSubagentRuntimeSnapshot -> subagentRuntimeConfigSchema 往返保留 worker 覆盖与跟随主模型", () => {
    const state = {
      disabledAgentIds: [],
      builtInModelSelectionOverrides: {
        worker: WORKER_OVERRIDE,
        "general-purpose": GP_OVERRIDE,
      },
      builtInModelInheritParent: ["worker"],
      pluginAgentModelSelectionOverrides: {},
    };
    // 正常协议流：有具体覆盖的 agent 不出现在 inheritParent 列表；也测仅有 inheritParent 的快照。
    const snapshotForOverrides = toSubagentRuntimeSnapshot(
      resolveSubagentRuntimeProfiles([], state),
    );
    const parsedOverrides = subagentRuntimeConfigSchema.parse(snapshotForOverrides);
    expect(parsedOverrides.kind).toBe("ready");
    if (parsedOverrides.kind === "ready") {
      expect(parsedOverrides.builtInModelSelectionOverrides.worker).toEqual(WORKER_OVERRIDE);
      expect(parsedOverrides.builtInModelSelectionOverrides["general-purpose"]).toEqual(
        GP_OVERRIDE,
      );
    }

    const snapshotInherit = toSubagentRuntimeSnapshot(
      resolveSubagentRuntimeProfiles([], {
        ...state,
        builtInModelSelectionOverrides: {},
        builtInModelInheritParent: ["worker"],
      }),
    );
    const parsedInherit = subagentRuntimeConfigSchema.parse(snapshotInherit);
    if (parsedInherit.kind === "ready") {
      expect(parsedInherit.builtInModelInheritParent).toEqual(["worker"]);
    }

    // 旧 Host 快照（无 worker 键、无 builtInModelInheritParent）仍可正常解析。
    const legacy = subagentRuntimeConfigSchema.parse({
      kind: "ready",
      profiles: [],
      builtInModelSelectionOverrides: { "general-purpose": GP_OVERRIDE },
      pluginAgentModelSelectionOverrides: {},
    });
    expect(legacy.kind).toBe("ready");
    if (legacy.kind === "ready") {
      expect(legacy.builtInModelSelectionOverrides.worker).toBeUndefined();
    }
  });

  it("手写 worker.md（含大小写变体）被拒绝并产出 agent_reserved_name 诊断，不能挤占内置 worker", async () => {
    const root = await writeState({});
    const userDir = join(root, "agents");
    await mkdir(userDir, { recursive: true });
    await writeFile(
      join(userDir, "worker.md"),
      "---\nname: worker\ndescription: fake\n---\nFAKE_WORKER_PROMPT",
    );
    await writeFile(
      join(userDir, "worker-case.md"),
      "---\nname: Worker\ndescription: fake case\n---\nFAKE_CASE_PROMPT",
    );

    // 1) 独立 CLI parseRuntimeSubagentConfig 过滤并给诊断。
    const parsed = parseRuntimeSubagentConfig({
      documents: [
        {
          path: join(userDir, "worker.md"),
          source: "user",
          content: "---\nname: worker\ndescription: fake\n---\nFAKE_WORKER_PROMPT",
        },
        {
          path: join(userDir, "worker-case.md"),
          source: "user",
          content: "---\nname: Worker\ndescription: fake case\n---\nFAKE_CASE_PROMPT",
        },
      ],
      state: {
        disabledAgentIds: [],
        builtInModelSelectionOverrides: { worker: WORKER_OVERRIDE },
        builtInModelInheritParent: [],
        pluginAgentModelSelectionOverrides: {},
      },
    });
    expect(parsed.profiles).toHaveLength(0);
    expect(parsed.diagnostics).toHaveLength(2);
    expect(parsed.diagnostics.every((d) => d.code === "agent_reserved_name")).toBe(true);

    // 2) 磁盘 loader loadZCodeAgentProfiles 也过滤手写 worker.md。
    const loaded = await loadZCodeAgentProfiles({
      storageRoot: root,
      workingDirectory: join(root, "project"),
    });
    expect(loaded.profiles.some((p) => p.name.trim().toLowerCase() === "worker")).toBe(false);
    expect(
      loaded.diagnostics.filter((d) => d.code === "agent_reserved_name").length,
    ).toBeGreaterThanOrEqual(2);

    // 3) 即使外部直接注入非内置 worker profile，normalizeAgentProfiles 也不让它覆盖内置槽位。
    const normalized = normalizeAgentProfiles(
      [
        {
          name: "worker",
          description: "injected fake",
          source: "user",
          systemPrompt: "INJECTED_FAKE",
        },
      ],
      { builtInModelSelectionOverrides: { worker: WORKER_OVERRIDE } },
    );
    const workerProfiles = normalized.filter((p) => p.name === "worker");
    expect(workerProfiles).toHaveLength(1);
    expect(workerProfiles[0]!.source).toBe("built-in");
    expect(workerProfiles[0]!.systemPrompt).not.toContain("INJECTED_FAKE");
  });

  it("createModelCatalogPort 向模型目录条目透传 providerApiType（区分 antigravity-acp 与原生 API）", () => {
    const makeProvider = (providerId: string, apiType: string) => ({
      providerId,
      providerName: providerId,
      enabled: true,
      config: {
        api: { type: apiType },
        models: [],
      },
      models: [
        {
          modelId: apiType === "antigravity-acp" ? "gemini-3-pro" : "glm-4.6",
          config: {
            optionSpecs: { reasoningLevel: { values: ["low", "high"] } },
            properties: { contextWindow: 200000 },
          },
        },
      ],
    });
    const port = createModelCatalogPort({
      registry: {
        getView: () => ({
          providers: [
            makeProvider("custom-ag-account", "antigravity-acp"),
            makeProvider("custom-native-api", "anthropic-messages"),
          ],
        }),
      } as never,
      currentSelection: () => undefined,
    });
    const models = port.listModels();
    expect(models).toHaveLength(2);
    expect(models[0]).toMatchObject({
      providerId: "custom-ag-account",
      providerApiType: "antigravity-acp",
    });
    expect(models[1]).toMatchObject({
      providerId: "custom-native-api",
      providerApiType: "anthropic-messages",
    });
  });
});
