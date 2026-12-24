import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AntigravityProfileAccessConfig,
  ModelConfig,
  ModelOptionSpecsConfig,
  ModelPropertiesConfig,
  ProviderApiConfig,
  ProviderConfig,
  ProviderRegistry,
} from "@zcode/provider";
import { createSqliteSessionStore } from "@zcode/adapters/storage";
import type {
  ExternalTurnPermissionRequest,
  ModelSelection,
  PermissionBrokerPort,
  PermissionBrokerRequest,
  PermissionBrokerResult,
  SessionEvent,
} from "@zcode/contracts";
import { CoreErrorType, createSessionId, isCoreError } from "@zcode/contracts";
import { createZCodeApp } from "../src/app/create-app.js";
import type { ZCodeApp, ZCodeAppOptions } from "../src/app/types.js";
import { ProductProjection } from "../src/zcode-protocol-v4/product-projection.js";
import { synthesizeEventsFromMessages } from "../src/zcode-protocol-v4/transcript-hydration.js";
import { classifyAntigravityTurnFailure } from "@zcode/adapters/antigravity";
import {
  createMockAcpAgent,
  type MockAcpAgent,
  type MockAcpAgentConfig,
} from "./helpers/mock-acp-agent.js";

const MODEL_ID = "gemini-3-pro";
const PROFILE_ID = "acct-turn";
const PROVIDER_ID = `antigravity-profile-${PROFILE_ID}`;
const SELECTION: ModelSelection = {
  providerId: PROVIDER_ID,
  modelId: MODEL_ID,
  options: { reasoningLevel: "high" },
};

interface TestFixture {
  root: string;
  workspace: string;
  storageDir: string;
  zcodeHome: string;
  mock: MockAcpAgent;
  store: Awaited<ReturnType<typeof createSqliteSessionStore>>;
  app: ZCodeApp;
  sessionId: ReturnType<typeof createSessionId>;
  events: SessionEvent[];
  permissionRequests: ExternalTurnPermissionRequest[];
  dbPath: string;
  close(): Promise<void>;
}

const fixtures: TestFixture[] = [];

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) {
    try {
      await fixture.close();
    } catch {
      // cleanup continues
    }
    await rm(fixture.root, { force: true, recursive: true }).catch(() => undefined);
  }
});

function createAntigravityModelConfig() {
  return new ModelConfig({
    enabled: true,
    optionSpecs: new ModelOptionSpecsConfig({
      maxOutputTokens: { map: '{"max_tokens":maxOutputTokens}', max: 65_536 },
      reasoningLevel: {
        map: '{"output_config":{"effort":reasoningLevel}}',
        values: ["low", "medium", "high"],
      },
    }),
    properties: new ModelPropertiesConfig({
      contextWindow: 1_000_000,
      inputFormat: {
        supportsAudio: false,
        supportsImage: true,
        supportsPdf: true,
        supportsText: true,
        supportsVideo: false,
      },
      outputFormat: { supportsText: true },
      requiresMfjsToolSchema: false,
      supportsJsonSchemaOutput: true,
      supportsMidConversationSystem: true,
      supportsNativeWebSearch: true,
      supportsToolCall: true,
    }),
    visibility: "visible",
  });
}

function createAntigravityRegistry(authMethod = "oauth-personal"): ProviderRegistry {
  const provider = {
    config: new ProviderConfig({
      access: new AntigravityProfileAccessConfig({
        authMethod: authMethod as "oauth-personal",
        profileId: PROFILE_ID,
      }),
      api: new ProviderApiConfig({
        baseUrl: "https://antigravity.google/acp",
        type: "antigravity-acp",
      }),
      builtinModelIds: [MODEL_ID],
      enabled: true,
      label: "Antigravity",
      personalModelIds: [],
      visibility: "visible",
    }),
    models: [{ config: createAntigravityModelConfig(), modelId: MODEL_ID }],
    providerId: PROVIDER_ID,
    providerName: "Antigravity",
  } as never;
  return new ProviderRegistry([provider]);
}

type BrokerHandler = (
  request: PermissionBrokerRequest,
  requests: ExternalTurnPermissionRequest[],
) => Promise<PermissionBrokerResult> | PermissionBrokerResult;

function createRecordingBroker(handler?: BrokerHandler): {
  port: PermissionBrokerPort;
  requests: ExternalTurnPermissionRequest[];
} {
  const requests: ExternalTurnPermissionRequest[] = [];
  const port: PermissionBrokerPort = {
    requestPermission(request) {
      requests.push(request as ExternalTurnPermissionRequest);
      const result = handler ? handler(request, requests) : { decision: "allow" as const };
      return Promise.resolve(result) as ReturnType<PermissionBrokerPort["requestPermission"]>;
    },
  };
  return { port, requests };
}

async function setupFixture(options: {
  mockConfig: MockAcpAgentConfig;
  brokerHandler?: BrokerHandler;
  workspaceFiles?: Record<string, string>;
  mode?: "plan" | "build" | "edit" | "yolo" | "guarded" | "auto";
  governanceMode?: "native" | "intent";
  env?: Record<string, string>;
  onEvent?: (event: SessionEvent, events: SessionEvent[]) => void;
}): Promise<TestFixture> {
  const root = await mkdtemp(join(tmpdir(), "zcode-antigravity-turn-"));
  const workspace = join(root, "workspace");
  const storageDir = join(root, "storage");
  const zcodeHome = join(root, "zcode-home");
  const dbPath = join(root, "sessions.sqlite");
  await mkdir(workspace, { recursive: true });
  await mkdir(storageDir, { recursive: true });
  await mkdir(zcodeHome, { recursive: true });
  for (const [relativePath, content] of Object.entries(options.workspaceFiles ?? {})) {
    const path = join(workspace, relativePath);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, content, "utf8");
  }
  const mock = await createMockAcpAgent({
    config: {
      ...options.mockConfig,
      workspaceDir: workspace,
    },
    rootDir: join(root, "mock-agent"),
  });
  const baseEnv: Record<string, string | undefined> = { ...process.env };
  const pathKey = Object.keys(baseEnv).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  baseEnv[pathKey] = `${mock.binDir}${delimiter}${baseEnv[pathKey] ?? ""}`;
  const env = {
    ...baseEnv,
    ...options.env,
    ...mock.env,
    ZCODE_HOME: zcodeHome,
    ZCODE_STORAGE_DIR: storageDir,
  } as NodeJS.ProcessEnv;
  const store = await createSqliteSessionStore({ dbPath });
  const broker = createRecordingBroker(options.brokerHandler);
  const events: SessionEvent[] = [];
  const sessionId = createSessionId("acp-e2e");
  const antigravityTurnExecutorOptions = {
    cancelSettleTimeoutMs: 100,
  } satisfies NonNullable<ZCodeAppOptions["antigravityTurnExecutorOptions"]>;
  const app = await createZCodeApp({
    antigravityTurnExecutorOptions,
    env,
    eventSink: {
      onSessionEvent(event) {
        events.push(event);
        options.onEvent?.(event, events);
      },
    },
    permissionBroker: broker.port,
    pluginStorageRoot: join(root, "plugins"),
    providerRegistry: createAntigravityRegistry(),
    runtimeConfig: {
      mcp: { enabled: false },
      memory: { enabled: false },
      mode: options.mode ?? "build",
      ...(options.governanceMode ? { governanceMode: options.governanceMode } : {}),
      modelSelection: SELECTION,
      titleGeneration: { enabled: false },
      workingDirectory: workspace,
    },
    sessionId,
    sessionStore: store,
    skipUserConfig: true,
  });
  let closed = false;
  const fixture: TestFixture = {
    app,
    dbPath,
    events,
    mock,
    permissionRequests: broker.requests,
    root,
    sessionId,
    storageDir,
    store,
    workspace,
    zcodeHome,
    async close() {
      if (closed) return;
      closed = true;
      await app.close?.();
      store.close();
    },
  };
  fixtures.push(fixture);
  return fixture;
}

function applyEventsToProjection(
  sessionId: string,
  events: readonly SessionEvent[],
): ProductProjection {
  const projection = new ProductProjection(sessionId, "epoch-live");
  const ordered = [...events].sort((left, right) => left.sequenceNumber - right.sequenceNumber);
  for (const event of ordered) projection.applyEvent(event);
  return projection;
}

async function buildColdProjection(
  fixture: TestFixture,
  sessionId: string,
): Promise<ProductProjection> {
  const messages = await fixture.store.messages({ sessionID: fixture.sessionId });
  const coldEvents = synthesizeEventsFromMessages(messages, {
    baseTimestampMs: messages[0]?.info.time.created ?? 0,
    contextWindow: 1_000_000,
    sessionId,
  });
  const projection = new ProductProjection(sessionId, "epoch-cold");
  projection.beginHydrationReplay();
  for (const event of coldEvents) projection.applyHydrationEvent(event);
  projection.completeHydrationReplay();
  return projection;
}

function toolRows(snapshot: ReturnType<ProductProjection["getSnapshot"]>) {
  return snapshot.rows.window.filter((row) => row.kind === "toolCall");
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { code?: unknown }).code === "EPERM"
    );
  }
}

async function waitForChildPid(mock: MockAcpAgent, timeoutMs = 4_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pids = await mock.readChildPids();
    if (pids[0]) return pids[0];
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("mock ACP agent did not write child pid file");
}

describe("Antigravity ACP turn executor end-to-end (Ticket 02)", () => {
  it(
    "1+2+3: handshake, streaming, checkpoints, V4 projection, SQLite cold resume, plan checklist",
    { timeout: 30000 },
    async () => {
      const originalFile = "export const greeting = 'hello';\n";
      const updatedFile = "export const greeting = 'hello, antigravity';\n";
      const fixture = await setupFixture({
        mockConfig: {
          turns: [
            {
              steps: [
                { text: "I should inspect then update the greeting.", type: "thought" },
                {
                  kind: "read",
                  rawInput: { path: "src/greeting.ts" },
                  status: "completed",
                  title: "Read file",
                  toolCallId: "read-1",
                  type: "tool_call",
                },
                {
                  kind: "other",
                  rawInput: {
                    steps: [
                      { content: "Inspect greeting", status: "completed" },
                      { content: "Update greeting", status: "in_progress" },
                    ],
                  },
                  status: "in_progress",
                  title: "update_steps",
                  toolCallId: "steps-1",
                  type: "tool_call",
                },
                {
                  rawInput: {
                    steps: [
                      { content: "Inspect greeting", status: "completed" },
                      { content: "Update greeting", status: "completed" },
                    ],
                  },
                  status: "completed",
                  toolCallId: "steps-1",
                  type: "tool_update",
                },
                {
                  newText: updatedFile,
                  oldText: originalFile,
                  path: "src/greeting.ts",
                  title: "Edit src/greeting.ts",
                  toolCallId: "edit-1",
                  type: "edit_file",
                },
                { text: "Updated the greeting file.", type: "text" },
                { inputTokens: 123, outputTokens: 45, type: "usage" },
              ],
            },
          ],
        },
        workspaceFiles: { "src/greeting.ts": originalFile },
      });

      const result = await fixture.app.runtime.executeTurn("Update the greeting");
      expect(result.response).toBe("Updated the greeting file.");
      expect(await readFile(join(fixture.workspace, "src/greeting.ts"), "utf8")).toBe(updatedFile);

      // 1. Honest client identity + native diff/terminal capabilities + scrubbed env + config apply
      const log = await fixture.mock.readLog();
      const initialize = log.find((entry) => entry.type === "initialize");
      expect(initialize).toMatchObject({
        clientCapabilities: {
          fs: { readTextFile: true, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: "zeno" },
      });
      expect((initialize?.clientInfo as { version?: string })?.version).toBeTruthy();
      expect(log.find((entry) => entry.type === "process_start")).toMatchObject({
        args: expect.arrayContaining([
          "acp",
          "--gemini-dir",
          expect.any(String),
          "--app-data-dir",
          "antigravity-acp",
        ]),
        env: {
          AGY_ACP_FORCE_FILE_STORAGE: "1",
          AGY_CLI_DISABLE_AUTO_UPDATE: "true",
          SSH_CONNECTION: expect.any(String),
        },
      });
      const setConfig = log.filter((entry) => entry.type === "set_config_option");
      expect(setConfig.map((entry) => entry.params as { configId: string; value: string })).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ configId: "model", value: MODEL_ID }),
          expect.objectContaining({ configId: "thought_level", value: "high" }),
        ]),
      );
      expect(log.find((entry) => entry.type === "session_new")?.params).toMatchObject({
        cwd: fixture.workspace,
      });

      // Workspace checkpoint recorded at file mutation boundary and rewind works.
      const checkpoints = await fixture.app.runtime.listWorkspaceCheckpoints();
      expect(checkpoints.length).toBeGreaterThan(0);
      expect(checkpoints[0]).toMatchObject({ fileCount: 1 });
      const checkpointEvent = fixture.events.find((event) => event.type === "checkpoint_created");
      expect(checkpointEvent?.payload).toMatchObject({
        fileChanges: { additions: 1, deletions: 1, files: 1 },
        fileCount: 1,
      });
      const rewind = await fixture.app.runtime.applyWorkspaceFileRewind({
        targetCheckpointId: checkpoints[0]!.checkpointId,
      });
      expect(rewind.failedFiles ?? []).toEqual([]);
      expect(await readFile(join(fixture.workspace, "src/greeting.ts"), "utf8")).toBe(originalFile);

      // Persisted canonical assistant message + reasoning provenance metadata.
      const messages = await fixture.store.messages({ sessionID: fixture.sessionId });
      const assistant = messages.find((message) => message.info.role === "assistant");
      expect(assistant).toBeTruthy();
      const reasoningPart = assistant?.parts.find((part) => part.type === "reasoning");
      expect(reasoningPart).toMatchObject({
        metadata: {
          modelId: MODEL_ID,
          nonReplayable: true,
          providerApiType: "antigravity-acp",
        },
        type: "reasoning",
      });
      expect(reasoningPart && "text" in reasoningPart ? reasoningPart.text : "").toContain(
        "inspect then update",
      );
      expect(assistant?.parts.some((part) => part.type === "text")).toBe(true);
      const storedTodos = await fixture.store.readTodos({ sessionID: fixture.sessionId });
      expect(storedTodos).toEqual([
        expect.objectContaining({ content: "Inspect greeting", status: "completed" }),
        expect.objectContaining({ content: "Update greeting", status: "completed" }),
      ]);

      // Live V4 ProductProjection rows + plan checklist.
      const live = applyEventsToProjection(String(fixture.sessionId), fixture.events);
      const liveSnapshot = live.getSnapshot();
      const liveReasoning = liveSnapshot.rows.window.find((row) => row.kind === "reasoning");
      expect(liveReasoning && "text" in liveReasoning ? liveReasoning.text : "").toContain(
        "inspect then update",
      );
      expect(
        liveSnapshot.rows.window
          .filter((row) => row.kind === "assistantText")
          .map((row) => ("text" in row ? row.text : ""))
          .join(""),
      ).toContain("Updated the greeting file.");
      expect(toolRows(liveSnapshot).map((row) => row.toolName)).toEqual(
        expect.arrayContaining(["Read file", "TodoWrite", "Edit src/greeting.ts"]),
      );
      const editRow = toolRows(liveSnapshot).find((row) => row.toolName === "Edit src/greeting.ts");
      expect(editRow).toMatchObject({ status: "success" });
      expect(liveSnapshot.plan?.items).toEqual([
        expect.objectContaining({ content: "Inspect greeting", status: "completed" }),
        expect.objectContaining({ content: "Update greeting", status: "completed" }),
      ]);
      expect(liveSnapshot.usage.cumulative).toMatchObject({
        inputTokens: 123,
        outputTokens: 45,
      });

      // Cold resume from SQLite transcript (no special branches) matches core rows/plan.
      const cold = await buildColdProjection(fixture, String(fixture.sessionId));
      const coldSnapshot = cold.getSnapshot();
      expect(
        coldSnapshot.rows.window.find((row) => row.kind === "reasoning" && "text" in row)?.text ??
          "",
      ).toContain("inspect then update");
      expect(
        coldSnapshot.rows.window
          .filter((row) => row.kind === "assistantText")
          .map((row) => ("text" in row ? row.text : ""))
          .join(""),
      ).toContain("Updated the greeting file.");
      expect(toolRows(coldSnapshot).map((row) => row.toolName)).toEqual(
        expect.arrayContaining(["Read file", "TodoWrite", "Edit src/greeting.ts"]),
      );
      expect(coldSnapshot.plan?.items).toEqual([
        expect.objectContaining({ content: "Inspect greeting", status: "completed" }),
        expect.objectContaining({ content: "Update greeting", status: "completed" }),
      ]);

      // Reload SQLite from disk to prove persistence across a fresh store instance.
      fixture.store.close();
      fixture.store = await createSqliteSessionStore({ dbPath: fixture.dbPath });
      const coldReloaded = await buildColdProjection(fixture, String(fixture.sessionId));
      expect(coldReloaded.getSnapshot().plan?.items).toHaveLength(2);
    },
  );

  it(
    "3: permission bridging across modes with security warning copy, elicitation and interaction_* questions",
    { timeout: 30000 },
    async () => {
      const permissionOptions = [
        { kind: "allow_once", name: "Allow once", optionId: "allow_once" },
        {
          _meta: {
            "agy.security.warning": {
              message: "This command can access files outside the workspace.",
              title: "Security warning",
            },
          },
          kind: "allow_always",
          name: "Allow always",
          optionId: "allow_always",
        },
        { kind: "reject_once", name: "Deny", optionId: "reject_once" },
      ];
      // Native（build/edit/yolo/guarded）与 Intent（旧 mode=plan 兼容映射）统一由 ZCode Core 裁决：
      // 越界编辑在 build 走普通确认；edit/yolo 自动放行；Intent 下严格 deny 项目写改；绝不回传 allow_always。
      const modes = [
        { expectedOption: "allow_once", mode: "build" as const, promptBroker: true },
        { expectedOption: "allow_once", mode: "edit" as const, promptBroker: false },
        { expectedOption: "allow_once", mode: "yolo" as const, promptBroker: false },
        { expectedOption: "allow_once", mode: "guarded" as const, promptBroker: false },
        { expectedOption: "reject_once", mode: "plan" as const, promptBroker: false },
      ];
      for (const scenario of modes) {
        const fixture = await setupFixture({
          brokerHandler: (request) => {
            if (request.toolName === "AskUserQuestion") {
              return {
                decision: "modify",
                modifiedInput: {
                  answers: {
                    "Which color?": "Blue",
                    "Pick format": "yaml",
                  },
                },
              };
            }
            return { decision: "allow" };
          },
          mockConfig: {
            turns: [
              {
                steps: [
                  {
                    kind: "edit",
                    options: permissionOptions,
                    rawInput: { path: "src/a.ts" },
                    title: "Edit file",
                    toolCallId: "perm-edit",
                    type: "request_permission",
                  },
                ],
              },
            ],
          },
          mode: scenario.mode,
          workspaceFiles: { "src/a.ts": "export const a = 1;\n" },
        });
        await fixture.app.runtime.executeTurn("Request edit permission");
        const log = await fixture.mock.readLog();
        const permissionResponse = log.find((entry) => entry.type === "permission_response");
        expect(permissionResponse?.response).toMatchObject({
          outcome: { outcome: "selected", optionId: scenario.expectedOption },
        });
        if (scenario.promptBroker) {
          expect(fixture.permissionRequests).toHaveLength(1);
          expect(fixture.permissionRequests[0]).toMatchObject({
            input: {
              path: "src/a.ts",
              securityWarning: "This command can access files outside the workspace.",
            },
            toolName: "Edit",
          });
          if (scenario.mode === "build") {
            expect(fixture.permissionRequests[0]?.reason).toContain(
              "This command can access files outside the workspace.",
            );
          }
        } else {
          expect(fixture.permissionRequests).toHaveLength(0);
        }
        await fixture.close();
        await rm(fixture.root, { force: true, recursive: true }).catch(() => undefined);
        fixtures.splice(fixtures.indexOf(fixture), 1);
      }

      // Elicitation + interaction_* choice prompt bridging to ZCode question cards.
      let sawPendingUserInputCard = false;
      const fixture = await setupFixture({
        brokerHandler: async (request, requests) => {
          if (request.toolName === "AskUserQuestion" && requests.length === 1) {
            await new Promise((resolve) => setTimeout(resolve, 20));
            const projection = applyEventsToProjection(String(fixture.sessionId), fixture.events);
            const pending = projection
              .getSnapshot()
              .pendingInteractions.find((item) => item.kind === "userInput");
            sawPendingUserInputCard = Boolean(
              pending?.payload.kind === "userInput" && pending.payload.questions?.length,
            );
            return {
              decision: "modify",
              modifiedInput: {
                answers: {
                  "Pick format": "yaml",
                  "Which color?": "Blue",
                },
              },
            };
          }
          return {
            decision: "modify",
            modifiedInput: { answers: { "Which color?": "Blue" } },
          };
        },
        mockConfig: {
          turns: [
            {
              steps: [
                {
                  message: "Choose output format",
                  requestedSchema: {
                    properties: {
                      format: {
                        description: "Pick format",
                        enum: ["json", "yaml"],
                        title: "Format",
                        type: "string",
                      },
                    },
                    required: ["format"],
                    type: "object",
                  },
                  type: "request_elicitation",
                },
                {
                  options: [
                    { kind: "allow_once", name: "Red", optionId: "red" },
                    { kind: "allow_once", name: "Blue", optionId: "blue" },
                  ],
                  question: "Which color?",
                  toolCallId: "interaction_color",
                  type: "request_interaction",
                },
              ],
            },
          ],
        },
      });
      await fixture.app.runtime.executeTurn("Ask the user");
      const log = await fixture.mock.readLog();
      expect(log.find((entry) => entry.type === "elicitation_response")?.response).toEqual({
        action: "accept",
        content: { format: "yaml" },
      });
      expect(log.find((entry) => entry.type === "permission_response")?.response).toMatchObject({
        outcome: { optionId: "blue", outcome: "selected" },
      });
      expect(sawPendingUserInputCard).toBe(true);
      expect(
        fixture.events.some(
          (event) =>
            event.type === "permission_requested" &&
            (event.payload as { toolName?: string }).toolName === "AskUserQuestion",
        ),
      ).toBe(true);
    },
  );

  it(
    "4: non-zero exit quirk, cancel settle/hang recycle with zero orphans, crash isolation",
    { timeout: 30000 },
    async () => {
      const exitFixture = await setupFixture({
        mockConfig: {
          turns: [
            {
              steps: [
                {
                  kind: "execute",
                  rawInput: { command: "exit 2" },
                  status: "in_progress",
                  title: "Run command",
                  toolCallId: "cmd-1",
                  type: "tool_call",
                },
                {
                  rawOutput: { exitCode: 2, output: "boom" },
                  status: "completed",
                  toolCallId: "cmd-1",
                  type: "tool_update",
                },
                { text: "Command finished.", type: "text" },
              ],
            },
          ],
        },
      });
      await exitFixture.app.runtime.executeTurn("Run a failing command");
      const live = applyEventsToProjection(
        String(exitFixture.sessionId),
        exitFixture.events,
      ).getSnapshot();
      const failedRow = toolRows(live).find((row) => row.toolCallId === "cmd-1");
      expect(failedRow).toMatchObject({ status: "error" });
      expect(failedRow?.error?.message).toContain("exited with code 2");
      const cold = await buildColdProjection(exitFixture, String(exitFixture.sessionId));
      expect(toolRows(cold.getSnapshot()).find((row) => row.toolCallId === "cmd-1")).toMatchObject({
        status: "error",
      });
      const exitAssistant = (
        await exitFixture.store.messages({ sessionID: exitFixture.sessionId })
      ).find((message) => message.info.role === "assistant");
      const failedToolPart = exitAssistant?.parts.find(
        (part) => part.type === "tool" && part.callID === "cmd-1",
      );
      expect(failedToolPart?.type === "tool" ? failedToolPart.state.status : undefined).toBe(
        "error",
      );
      await exitFixture.close();

      const cancelFixture = await setupFixture({
        mockConfig: {
          cancelBehavior: "settle",
          turns: [
            { hang: true },
            { steps: [{ text: "Recovered.", type: "text" }], stopReason: "end_turn" },
          ],
        },
      });
      const controller = new AbortController();
      const pending = cancelFixture.app.runtime.executeTurn("Long task", undefined, {
        abortSignal: controller.signal,
      });
      await waitForLogEntry(cancelFixture.mock, (entry) => entry.type === "prompt");
      controller.abort();
      await expect(pending).rejects.toSatisfy(
        (error) => isCoreError(error) && error.type === CoreErrorType.TurnCancelled,
      );
      const cancelLog = await cancelFixture.mock.readLog();
      expect(cancelLog.some((entry) => entry.type === "cancel")).toBe(true);
      expect(cancelLog.some((entry) => entry.type === "cancel_settled")).toBe(true);
      const firstPid = cancelLog.find((entry) => entry.type === "process_start")?.pid;
      const secondResult = await cancelFixture.app.runtime.executeTurn("Continue");
      expect(secondResult.response).toBe("Recovered.");
      const afterLog = await cancelFixture.mock.readLog();
      const processStarts = afterLog.filter((entry) => entry.type === "process_start");
      expect(processStarts).toHaveLength(1);
      expect(processStarts[0]?.pid).toBe(firstPid);
      await cancelFixture.close();

      const hangFixture = await setupFixture({
        mockConfig: {
          cancelBehavior: "hang",
          spawnChild: true,
          turns: [
            { hang: true },
            { steps: [{ text: "Fresh session ok.", type: "text" }], stopReason: "end_turn" },
          ],
        },
      });
      const hangController = new AbortController();
      const hanging = hangFixture.app.runtime.executeTurn("Hang task", undefined, {
        abortSignal: hangController.signal,
      });
      await waitForLogEntry(hangFixture.mock, (entry) => entry.type === "prompt");
      const orphanPid = await waitForChildPid(hangFixture.mock);
      const hungProcessPid = (await hangFixture.mock.readLog()).find(
        (entry) => entry.type === "process_start",
      )?.pid;
      expect(hungProcessPid).toBeTruthy();
      expect(processAlive(orphanPid)).toBe(true);
      const abortStarted = Date.now();
      hangController.abort();
      await expect(hanging).rejects.toSatisfy(
        (error) => isCoreError(error) && error.type === CoreErrorType.TurnCancelled,
      );
      expect(Date.now() - abortStarted).toBeLessThan(2_000);
      await waitForProcessDeath(orphanPid, 4_000);
      if (hungProcessPid) await waitForProcessDeath(hungProcessPid, 4_000);
      expect(processAlive(orphanPid)).toBe(false);
      const recycleLog = await hangFixture.mock.readLog();
      expect(recycleLog.some((entry) => entry.type === "cancel")).toBe(true);
      // 新进程重新读取配置：下一次启动执行正常回合，不再挂起或派生滞留子进程。
      await hangFixture.mock.setConfig({
        cancelBehavior: "settle",
        spawnChild: false,
        turns: [{ steps: [{ text: "Fresh session ok.", type: "text" }], stopReason: "end_turn" }],
      });
      const nextResult = await hangFixture.app.runtime.executeTurn("Fresh start");
      expect(nextResult.response).toBe("Fresh session ok.");
      const freshStarts = (await hangFixture.mock.readLog()).filter(
        (entry) => entry.type === "process_start",
      );
      expect(freshStarts.length).toBeGreaterThanOrEqual(2);
      expect(freshStarts.at(-1)?.pid).not.toBe(hungProcessPid);
      const freshPid = freshStarts.at(-1)?.pid;
      await hangFixture.close();
      if (freshPid) await waitForProcessDeath(freshPid, 4_000);
      if (freshPid) expect(processAlive(freshPid)).toBe(false);
      await waitForProcessDeath(hungProcessPid!, 4_000);

      const crashFixture = await setupFixture({
        mockConfig: { turns: [{ crash: true }] },
      });
      const healthyFixture = await setupFixture({
        mockConfig: {
          turns: [
            {
              steps: [
                { type: "delay", ms: 150 },
                { text: "Healthy.", type: "text" },
              ],
            },
          ],
        },
      });
      const [crashed, healthy] = await Promise.allSettled([
        crashFixture.app.runtime.executeTurn("Crash agent"),
        healthyFixture.app.runtime.executeTurn("Stay healthy"),
      ]);
      expect(crashed.status).toBe("rejected");
      expect(healthy.status).toBe("fulfilled");
      if (healthy.status === "fulfilled") expect(healthy.value.response).toBe("Healthy.");
      const healthyLog = await healthyFixture.mock.readLog();
      expect(healthyLog.some((entry) => entry.type === "process_start")).toBe(true);
      const crashEvents = crashFixture.events.filter((event) => event.type === "turn_error");
      expect(crashEvents.length).toBeGreaterThan(0);
    },
  );

  it(
    "5: silent 403 VALIDATION_REQUIRED and 429 QUOTA_EXHAUSTED are surfaced without retries",
    { timeout: 30000 },
    async () => {
      const verificationUrl =
        "https://accounts.google.com/ServiceLogin?service=cloudcode-pa&continue=verify";
      const validationPayload = JSON.stringify({
        error: {
          code: 403,
          details: [
            {
              "@type": "type.googleapis.com/google.rpc.ErrorInfo",
              domain: "cloudcode-pa.googleapis.com",
              metadata: { validation_url: verificationUrl },
              reason: "VALIDATION_REQUIRED",
            },
          ],
          message: "VALIDATION_REQUIRED",
          status: "PERMISSION_DENIED",
        },
      });
      const validationFixture = await setupFixture({
        mockConfig: {
          turns: [
            {
              steps: [{ text: validationPayload, type: "sqlite_error" }],
              stopReason: "end_turn",
            },
          ],
        },
      });
      await expect(
        validationFixture.app.runtime.executeTurn("Trigger silent 403"),
      ).rejects.toSatisfy((error) => isCoreError(error) && error.type === CoreErrorType.ModelError);
      const validationLog = await validationFixture.mock.readLog();
      expect(validationLog.filter((entry) => entry.type === "prompt")).toHaveLength(1);
      const validationErrorEvent = validationFixture.events.find(
        (event) => event.type === "turn_error",
      );
      expect(validationErrorEvent?.payload).toMatchObject({
        error: {
          attribution: expect.objectContaining({
            providerErrorCode: "VALIDATION_REQUIRED",
            retryable: false,
            statusCode: 403,
          }),
          code: "VALIDATION_REQUIRED",
          message: expect.stringContaining(verificationUrl),
        },
      });
      await validationFixture.close();

      const quotaPayload = JSON.stringify({
        error: {
          code: 429,
          message: "QUOTA_EXHAUSTED: quotaResetTimeStamp: 2026-12-16T10:00:00Z Resets in 4m42s",
          status: "RESOURCE_EXHAUSTED",
        },
      });
      const quotaFixture = await setupFixture({
        mockConfig: {
          turns: [
            {
              steps: [{ text: quotaPayload, type: "sqlite_error" }],
              stopReason: "end_turn",
            },
          ],
        },
      });
      await expect(quotaFixture.app.runtime.executeTurn("Trigger silent 429")).rejects.toSatisfy(
        (error) => isCoreError(error) && error.type === CoreErrorType.ModelError,
      );
      const quotaLog = await quotaFixture.mock.readLog();
      expect(quotaLog.filter((entry) => entry.type === "prompt")).toHaveLength(1);
      const quotaErrorEvent = quotaFixture.events.find((event) => event.type === "turn_error");
      expect(quotaErrorEvent?.payload).toMatchObject({
        error: {
          attribution: expect.objectContaining({
            providerErrorCode: "QUOTA_EXHAUSTED",
            retryable: false,
            statusCode: 429,
          }),
          code: "QUOTA_EXHAUSTED",
          message: expect.stringContaining("2026-12-16T10:00:00Z"),
        },
      });
      expect(
        (
          quotaErrorEvent?.payload as { error?: { message?: string } }
        )?.error?.message?.toLowerCase(),
      ).toContain("switch to another antigravity account");
    },
  );

  it(
    "Intent ACP allowOnce only allows that single command and asks on every non-read-only command",
    { timeout: 30000 },
    async () => {
      const permissionOptions = [
        { kind: "allow_once", name: "Allow once", optionId: "allow_once" },
        { kind: "reject_once", name: "Deny", optionId: "reject_once" },
      ];
      const commandStep = (toolCallId: string, command: string) => ({
        type: "request_permission" as const,
        toolCallId,
        title: "Run command",
        kind: "execute",
        rawInput: { command },
        options: permissionOptions,
      });
      const fixture = await setupFixture({
        governanceMode: "intent",
        mode: "yolo",
        // 用户只点「只允许这一条」：broker 不返回 grantTurnCommandRun。
        brokerHandler: () => ({ decision: "allow" }),
        mockConfig: {
          turns: [
            {
              steps: [
                commandStep("cmd-1", "npm test"),
                commandStep("cmd-2", "npm run build"),
                { text: "turn one done", type: "text" },
              ],
              stopReason: "end_turn",
            },
          ],
        },
      });

      const first = await fixture.app.runtime.executeTurn("Run two experiment commands");
      expect(first.response).toBe("turn one done");
      expect(fixture.permissionRequests).toHaveLength(2);
      expect(fixture.permissionRequests[0]).toMatchObject({
        ruleId: "mode.intent.commandRun",
        reasonCode: "intentCommandRun",
        approvalMode: "user-once",
        optionsPolicy: "command-run-turn-allow",
        mode: "yolo",
        intentCommandRun: {
          command: "npm test",
          cwd: fixture.workspace,
          dangerous: false,
          executionMode: "yolo",
        },
      });
      expect(
        (fixture.permissionRequests[1] as PermissionBrokerRequest)?.intentCommandRun?.command,
      ).toBe("npm run build");
      expect(fixture.app.runtime.isIntentCommandRunAuthorized?.()).toBe(false);
    },
  );

  it(
    "Intent ACP allowTurn grants commands for the turn and re-asks next turn",
    { timeout: 30000 },
    async () => {
      const permissionOptions = [
        { kind: "allow_once", name: "Allow once", optionId: "allow_once" },
        { kind: "reject_once", name: "Deny", optionId: "reject_once" },
      ];
      const commandStep = (toolCallId: string, command: string) => ({
        type: "request_permission" as const,
        toolCallId,
        title: "Run command",
        kind: "execute",
        rawInput: { command },
        options: permissionOptions,
      });
      const fixture = await setupFixture({
        governanceMode: "intent",
        mode: "yolo",
        // 用户选「允许本轮运行命令」：broker 按 command-run-turn-allow 合成 grantTurnCommandRun。
        brokerHandler: (request) =>
          request.ruleId === "mode.intent.commandRun"
            ? { decision: "allow", grantTurnCommandRun: true }
            : { decision: "allow" },
        mockConfig: {
          turns: [
            {
              steps: [
                commandStep("cmd-1", "npm test"),
                commandStep("cmd-2", "npm run build"),
                { text: "turn one done", type: "text" },
              ],
              stopReason: "end_turn",
            },
            {
              steps: [
                commandStep("cmd-3", "npm run lint"),
                { text: "turn two done", type: "text" },
              ],
              stopReason: "end_turn",
            },
          ],
        },
      });

      const first = await fixture.app.runtime.executeTurn("Run two experiment commands");
      expect(first.response).toBe("turn one done");
      expect(fixture.permissionRequests).toHaveLength(1);
      expect(fixture.permissionRequests[0]).toMatchObject({
        ruleId: "mode.intent.commandRun",
        reasonCode: "intentCommandRun",
        approvalMode: "user-once",
        optionsPolicy: "command-run-turn-allow",
        mode: "yolo",
        intentCommandRun: {
          command: "npm test",
          cwd: fixture.workspace,
          dangerous: false,
          executionMode: "yolo",
        },
      });
      expect(
        (fixture.permissionRequests[0] as PermissionBrokerRequest)?.intentCommandRun?.confirmReason
          ?.kind,
      ).toBeTruthy();
      expect(fixture.app.runtime.isIntentCommandRunAuthorized?.()).toBe(false);
      const firstLog = await fixture.mock.readLog();
      const firstResponses = firstLog.filter((entry) => entry.type === "permission_response");
      expect(firstResponses).toHaveLength(2);
      expect(
        firstResponses.every(
          (entry) =>
            (entry.response as { outcome?: { optionId?: string } })?.outcome?.optionId ===
            "allow_once",
        ),
      ).toBe(true);

      const second = await fixture.app.runtime.executeTurn("Run another command next turn");
      expect(second.response).toBe("turn two done");
      expect(fixture.permissionRequests).toHaveLength(2);
      expect(fixture.permissionRequests[1]).toMatchObject({
        ruleId: "mode.intent.commandRun",
        reasonCode: "intentCommandRun",
        intentCommandRun: { command: "npm run lint", executionMode: "yolo" },
      });
    },
  );

  it(
    "Native ACP allows dangerous commands under YOLO and asks user-once only under Guarded",
    { timeout: 30000 },
    async () => {
      const permissionOptions = [
        { kind: "allow_once", name: "Allow once", optionId: "allow_once" },
        { kind: "allow_always", name: "Allow always", optionId: "allow_always" },
        { kind: "reject_once", name: "Deny", optionId: "reject_once" },
      ];
      const dangerousStep = {
        type: "request_permission" as const,
        toolCallId: "danger-1",
        title: "Run command",
        kind: "execute",
        rawInput: { command: "rm -rf /" },
        options: permissionOptions,
      };
      const turnConfig = {
        turns: [
          {
            steps: [dangerousStep, { text: "done", type: "text" }],
            stopReason: "end_turn",
          },
        ],
      };

      const yoloFixture = await setupFixture({
        mode: "yolo",
        brokerHandler: () => ({ decision: "allow" }),
        mockConfig: turnConfig,
      });
      await yoloFixture.app.runtime.executeTurn("Run dangerous command under YOLO");
      expect(yoloFixture.permissionRequests).toHaveLength(0);
      const yoloLog = await yoloFixture.mock.readLog();
      expect(yoloLog.find((entry) => entry.type === "permission_response")?.response).toMatchObject(
        { outcome: { optionId: "allow_once", outcome: "selected" } },
      );
      await yoloFixture.close();
      await rm(yoloFixture.root, { force: true, recursive: true }).catch(() => undefined);
      fixtures.splice(fixtures.indexOf(yoloFixture), 1);

      const guardedFixture = await setupFixture({
        mode: "guarded",
        brokerHandler: () => ({ decision: "allow" }),
        mockConfig: turnConfig,
      });
      await guardedFixture.app.runtime.executeTurn("Run dangerous command under Guarded");
      expect(guardedFixture.permissionRequests).toHaveLength(1);
      expect(guardedFixture.permissionRequests[0]).toMatchObject({
        approvalMode: "user-once",
        optionsPolicy: "no-always-allow",
        reasonCode: "dangerousCommand",
      });
      expect(guardedFixture.permissionRequests[0]?.ruleId).toMatch(/^safety\./);
      const guardedLog = await guardedFixture.mock.readLog();
      expect(
        guardedLog.find((entry) => entry.type === "permission_response")?.response,
      ).toMatchObject({ outcome: { optionId: "allow_once", outcome: "selected" } });
    },
  );

  it(
    "authenticates when ACP requires it and classifies signature/transient risks",
    { timeout: 30000 },
    async () => {
      const fixture = await setupFixture({
        mockConfig: {
          requireAuth: true,
          turns: [{ steps: [{ text: "Authenticated.", type: "text" }], stopReason: "end_turn" }],
        },
      });
      const result = await fixture.app.runtime.executeTurn("Hello after auth");
      expect(result.response).toBe("Authenticated.");
      const log = await fixture.mock.readLog();
      expect(log.some((entry) => entry.type === "session_new_auth_required")).toBe(true);
      expect(log.some((entry) => entry.type === "authenticate")).toBe(true);

      const signature = classifyAntigravityTurnFailure(
        "Error 400: messages.3.content.0.thinking.signature: Field required INVALID_THINKING_SIGNATURE",
      );
      expect(signature).toMatchObject({ kind: "invalid_thinking_signature", retryable: true });
      const transient = classifyAntigravityTurnFailure(
        "There was a network issue connecting to the server, please try again.",
      );
      expect(transient).toMatchObject({ kind: "transient_stream_drop", retryable: true });
    },
  );
});

async function waitForLogEntry(
  mock: MockAcpAgent,
  predicate: (entry: { type: string; [key: string]: unknown }) => boolean,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const log = await mock.readLog();
    if (log.some(predicate)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("timed out waiting for mock ACP log entry");
}

async function waitForProcessDeath(pid: number, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!processAlive(pid)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
