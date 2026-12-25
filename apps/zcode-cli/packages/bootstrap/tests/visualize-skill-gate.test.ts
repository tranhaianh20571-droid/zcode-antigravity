import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConfig } from "@zcode/adapters/config";
import { createNodeSkillAdapter } from "@zcode/adapters/skills";
import { createSqliteSessionStore } from "@zcode/adapters/storage";
import {
  SessionEventType,
  createEventId,
  createMessageId,
  createSessionId,
  createTurnId,
  type Logger,
} from "@zcode/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProductProjection } from "../src/zcode-protocol-v4/product-projection.js";
import { createWorkflowChildSkillPort } from "../src/app/script-workflow-child-runtime.js";
import { resolveStartupPlugins } from "../src/app/startup-marks.js";
import type { ZCodeApp, ZCodeAppOptions } from "../src/app/types.js";
import { setZCodePluginEnabled } from "../src/plugins.js";
import { inspectZCodeSkill, listZCodeSkills } from "../src/skills.js";
import { StartupTimer } from "../src/startup-logging.js";
import { getSkillReferenceCatalog } from "../src/zcode-protocol/skill-reference-catalog.js";
import type { ZCodeProtocolAgentServerContext } from "../src/zcode-protocol/server-types.js";
import { createWorkspaceZCodeApp } from "../src/zcode-protocol/workspace-model-runtime.js";
import { createRegistryBackedTestApp } from "./helpers/registry-backed-test-app.js";

const VISUALIZE_PLUGIN_ID = "visualize@zcode-plugins-official";
const VISUALIZE_SKILL = "visualize:visualize";
const logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
} as unknown as Logger;

describe("visualize protocol-only skill discovery", () => {
  let root: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "zcode-visualize-gate-"));
    vi.stubEnv("HOME", root);
    vi.stubEnv("USERPROFILE", root);
    env = { ZCODE_STORAGE_DIR: join(root, "storage") };
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "loads skills with a read-only project config directory",
    async () => {
      const directory = join(root, ".zcode");
      const configPath = join(directory, "config.json");
      const original = JSON.stringify({
        plugins: { enabledPlugins: { [VISUALIZE_PLUGIN_ID]: true } },
      });
      await mkdir(directory);
      await writeFile(configPath, original);
      await chmod(directory, 0o555);
      try {
        const result = await listZCodeSkills({
          env,
          skipUserConfig: true,
          includeVisualize: true,
          workingDirectory: root,
        });
        expect(result.skills.some((skill) => skill.pluginId === VISUALIZE_PLUGIN_ID)).toBe(true);
        expect(result.skills.some((skill) => skill.name === "pdf")).toBe(true);
        expect(await readFile(configPath, "utf8")).toBe(original);
      } finally {
        await chmod(directory, 0o700);
      }
    },
  );

  it.each([undefined, false, true])(
    "list and inspect agree with includeVisualize=%s",
    async (includeVisualize) => {
      const options = { env, includeVisualize, skipUserConfig: true, workingDirectory: root };
      const outcome = await listZCodeSkills(options);
      expect(outcome.skills.some((skill) => skill.pluginId === VISUALIZE_PLUGIN_ID)).toBe(
        includeVisualize === true,
      );
      expect(outcome.skills.some((skill) => skill.name === "pdf")).toBe(true);
      for (const name of ["visualize", VISUALIZE_SKILL]) {
        if (includeVisualize) {
          const result = await inspectZCodeSkill({ ...options, name });
          expect(result.skill.metadata.pluginId).toBe(VISUALIZE_PLUGIN_ID);
          expect(result.skill.content).toContain("HTML fragment contract");
          expect(result.skill.content).toContain("code:not(pre code)");
        } else {
          await expect(inspectZCodeSkill({ ...options, name })).rejects.toThrow("Skill not found:");
        }
      }
    },
    30_000,
  );

  it.each([undefined, false, true])(
    "startup and workflow child agree with includeVisualize=%s",
    async (includeVisualize) => {
      const configResult = createConfig({
        env,
        skipUserConfig: true,
        workingDirectory: root,
      });
      const appOptions = { includeVisualize } as ZCodeAppOptions;
      const plugins = await resolveStartupPlugins({
        cliStorageRoot: join(root, "storage", "cli"),
        configResult,
        env,
        options: appOptions,
        startupTimer: new StartupTimer(logger, {}),
        workingDirectory: root,
      });
      const parentPort = createNodeSkillAdapter({ extraResolvedRoots: plugins.skillRoots });
      const childPort = createWorkflowChildSkillPort({
        appOptions,
        configResult,
        pluginSkillRoots: plugins.skillRoots,
      });
      for (const port of [parentPort, childPort!]) {
        const outcome = await port.discoverSkills({ workingDirectory: root });
        expect(outcome.skills.some((skill) => skill.pluginId === VISUALIZE_PLUGIN_ID)).toBe(
          includeVisualize === true,
        );
        expect(outcome.skills.some((skill) => skill.name === "pdf")).toBe(true);
      }
    },
    30_000,
  );

  it("keeps project skills with the same name available in CLI", async () => {
    const skillDir = join(root, ".agents", "skills", "visualize");
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, "SKILL.md"),
      "---\nname: visualize\ndescription: Project visualization.\n---\nProject skill.",
    );
    const result = await inspectZCodeSkill({
      env,
      skipUserConfig: true,
      workingDirectory: root,
      name: "visualize",
    });
    expect(result.skill.metadata.source).toBe("agents");
    expect(result.skill.content).toBe("Project skill.");
  }, 30_000);

  it("does not override explicit plugin disablement in protocol mode", async () => {
    const configPath = join(root, "config.json");
    await writeFile(
      configPath,
      JSON.stringify({ plugins: { enabledPlugins: { [VISUALIZE_PLUGIN_ID]: false } } }),
    );
    const options = {
      env,
      includeVisualize: true,
      userConfigPath: configPath,
      workingDirectory: root,
    };
    const outcome = await listZCodeSkills(options);
    expect(outcome.skills.some((skill) => skill.pluginId === VISUALIZE_PLUGIN_ID)).toBe(false);
    await expect(inspectZCodeSkill({ ...options, name: VISUALIZE_SKILL })).rejects.toThrow(
      "Skill not found:",
    );
  }, 30_000);

  it.each([
    { name: "default enabled", plugins: {}, expected: true },
    { name: "non-protocol desktop", plugins: {}, includeVisualize: false, expected: false },
    { name: "skills disabled", plugins: {}, skills: { enabled: false }, expected: true },
    { name: "no output directory", plugins: {}, hasDirectory: false, expected: false },
    {
      name: "legacy enabled",
      plugins: { enabledPlugins: { [VISUALIZE_PLUGIN_ID]: true } },
      expected: true,
    },
    {
      name: "explicitly enabled",
      plugins: {
        visualizeDefaultOffMigrated: true,
        enabledPlugins: { [VISUALIZE_PLUGIN_ID]: true },
      },
      expected: true,
    },
    {
      name: "disabled",
      plugins: { enabledPlugins: { [VISUALIZE_PLUGIN_ID]: false } },
      expected: true,
    },
    {
      name: "uninstalled",
      plugins: { suppressedBuiltins: [VISUALIZE_PLUGIN_ID] },
      expected: true,
    },
    { name: "all plugins disabled", plugins: { enabled: false }, expected: true },
    {
      name: "readOnlyVerify side chat",
      plugins: {},
      runtime: { readOnlyVerify: true },
      expected: false,
    },
    {
      name: "subagent child",
      plugins: {},
      runtime: { taskType: "subagent_child" },
      expected: false,
    },
    {
      name: "workflow child",
      plugins: {},
      runtime: { taskType: "workflow_child" },
      expected: false,
    },
    {
      name: "nested workflow child",
      plugins: {},
      runtime: { taskType: "nested_workflow_child" },
      expected: false,
    },
  ])(
    "gates native Gen UI context on presentation/media and ignores legacy plugin state: $name",
    async ({
      plugins,
      expected,
      includeVisualize = true,
      skills,
      hasDirectory = true,
      runtime = {},
    }) => {
      const configPath = join(root, "config.json");
      await writeFile(configPath, JSON.stringify({ plugins, skills }));
      const sessionStore = await createSqliteSessionStore({ dbPath: ":memory:" });
      const requests: string[] = [];
      let app: ZCodeApp | undefined;
      try {
        app = await createRegistryBackedTestApp({
          env: hasDirectory
            ? { ...env, ZCODE_GEN_UI_OUTPUT_ROOT: join(root, "visualizations") }
            : env,
          includeVisualize,
          userConfigPath: configPath,
          sessionStore,
          runtimeConfig: {
            workingDirectory: root,
            presentationSurface: "zcode_desktop",
            mcp: { enabled: false },
            ...runtime,
          },
          modelExecutor: {
            async generateText(request) {
              requests.push(JSON.stringify(request.messages));
              return { text: "ok", finishReason: "stop", usage: {} };
            },
          },
        });
        await app.submitPrompt("hello");
        expect(requests).toHaveLength(1);
        const text = requests[0]!;
        expect(text).toContain("fenced Mermaid");
        expect(text).toContain("Markdown tables");
        // 方案 X：原生能力免调 Skill，且不再输出旧版技能提示。
        expect(text.includes("load the visualize skill")).toBe(false);
        expect(text.includes("Do not call the Skill tool")).toBe(expected);
        expect(text.includes("::visualize")).toBe(expected);
        expect(text).not.toContain("Inline HTML output contract");
        expect(text.includes("### Interactive views")).toBe(expected);
        expect(text.includes("Visualization directory for this session:")).toBe(expected);
        expect(text.includes("This Desktop host supports Gen UI")).toBe(expected);
        expect(text.includes("code:not(pre code)")).toBe(expected);
        expect(text.includes("Widget modelContent may accompany")).toBe(expected);
        expect(text).not.toContain("inline Gen UI is unavailable");
        expect(text).toContain("### Files & URLs");
        expect(text).toContain("### Inline Code Comments");
      } finally {
        await app?.close?.();
        sessionStore.close();
      }
    },
    30_000,
  );

  it("respects opt-out and re-enable across discovery", async () => {
    const userConfigPath = join(root, "config.json");
    await writeFile(
      userConfigPath,
      JSON.stringify({
        plugins: {
          visualizeDefaultOffMigrated: true,
          enabledPlugins: { [VISUALIZE_PLUGIN_ID]: false },
        },
      }),
    );
    const options = { env, includeVisualize: true, userConfigPath, workingDirectory: root };
    expect(
      (await listZCodeSkills(options)).skills.some(
        (skill) => skill.pluginId === VISUALIZE_PLUGIN_ID,
      ),
    ).toBe(false);
    await setZCodePluginEnabled({
      ...options,
      plugin: VISUALIZE_PLUGIN_ID,
      enabled: true,
      scope: "user",
    });
    for (let restart = 0; restart < 2; restart++) {
      expect(
        (await listZCodeSkills(options)).skills.some(
          (skill) => skill.pluginId === VISUALIZE_PLUGIN_ID,
        ),
      ).toBe(true);
    }
    expect(JSON.parse(await readFile(userConfigPath, "utf8")).plugins).toMatchObject({
      visualizeDefaultOffMigrated: true,
      enabledPlugins: { [VISUALIZE_PLUGIN_ID]: true },
    });
  }, 30_000);

  it.each([false, true])(
    "keeps protocol draft discovery consistent with enabled=%s",
    async (enabled) => {
      if (!enabled) {
        await mkdir(join(root, ".zcode"));
        await writeFile(
          join(root, ".zcode", "config.json"),
          JSON.stringify({ plugins: { enabledPlugins: { [VISUALIZE_PLUGIN_ID]: false } } }),
        );
      }
      const createZCodeApp = vi.fn(() => ({}) as ZCodeApp);
      const context = {
        deps: { createZCodeApp, env },
        sessions: new Map(),
      } as unknown as ZCodeProtocolAgentServerContext;
      const workspace = { workspacePath: root, workspaceKey: root };
      await createWorkspaceZCodeApp(context, workspace, {
        providerRuntimeHeadersPort: {} as ZCodeAppOptions["providerRuntimeHeadersPort"],
      });
      expect(createZCodeApp).toHaveBeenCalledWith(
        expect.objectContaining({ includeVisualize: true }),
      );
      const catalog = await getSkillReferenceCatalog(context, { workspace });
      expect(catalog.skills.some((skill) => skill.pluginName === "visualize")).toBe(enabled);
    },
    30_000,
  );

  it("updates live assistantText row with text_end.finalText when streaming normalized ::visualize", () => {
    const sessionId = createSessionId("sess_live_gen_ui");
    const turnId = createTurnId("turn_live_gen_ui");
    const assistantMessageId = createMessageId("msg_live_gen_ui");
    const projection = new ProductProjection({
      sessionId: String(sessionId),
      workspacePath: root,
    });
    const base = {
      sessionId,
      turnId,
      traceId: "trace-live",
      timestamp: new Date(),
    };
    projection.applyEvent({
      ...base,
      id: createEventId("ev_1"),
      type: SessionEventType.TurnStarted,
      payload: { input: "show quicksort", messageId: createMessageId("msg_u1") },
    });
    projection.applyEvent({
      ...base,
      id: createEventId("ev_2"),
      type: SessionEventType.ModelStreaming,
      payload: { kind: "text_start", delta: "", done: false, assistantMessageId },
    });
    projection.applyEvent({
      ...base,
      id: createEventId("ev_3"),
      type: SessionEventType.ModelStreaming,
      payload: {
        kind: "text_delta",
        delta: 'Here:\n::visualize{"path":"demo.html"}',
        done: false,
        assistantMessageId,
      },
    });
    const canonical = join(root, "visualizations", "a".repeat(64), "demo.html");
    const finalText = `Here:\n::visualize${JSON.stringify({ path: canonical })}`;
    const deltas = projection.applyEvent({
      ...base,
      id: createEventId("ev_4"),
      type: SessionEventType.ModelStreaming,
      payload: {
        kind: "text_end",
        delta: "",
        done: false,
        assistantMessageId,
        finalText,
      },
    });
    const assistantRow = projection
      .getSnapshot()
      .rows.window.find((row) => row.kind === "assistantText");
    expect(assistantRow?.kind).toBe("assistantText");
    if (assistantRow?.kind === "assistantText") {
      expect(assistantRow.state).toBe("complete");
      expect(assistantRow.text).toBe(finalText);
    }
    expect(deltas.some((delta) => delta.op === "row.upserted")).toBe(true);
  });
});
