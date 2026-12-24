import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
import { resolveAntigravityProfileDir } from "@zcode/provider-node";
import { createSqliteSessionStore } from "@zcode/adapters/storage";
import {
  AntigravityChildWorkWatcher,
  extractAntigravitySubagentLaunch,
  supportsAntigravityPromptSteering,
} from "@zcode/adapters/antigravity";
import type {
  ExternalTurnPermissionDecision,
  ExternalTurnPermissionRequest,
  ModelSelection,
  PermissionBrokerPort,
  SessionEvent,
} from "@zcode/contracts";
import { CoreErrorType, createSessionId, isCoreError } from "@zcode/contracts";
import { createZCodeApp } from "../src/app/create-app.js";
import type { ZCodeApp, ZCodeAppOptions } from "../src/app/types.js";
import { ProductProjection } from "../src/zcode-protocol-v4/product-projection.js";
import { synthesizeEventsFromMessages } from "../src/zcode-protocol-v4/transcript-hydration.js";
import {
  createMockAcpAgent,
  type MockAcpAgent,
  type MockAcpAgentConfig,
  type MockAcpStep,
} from "./helpers/mock-acp-agent.js";

const MODEL_ID = "gemini-3-pro";
const PROFILE_ID = "acct-subagents-06";
const PROVIDER_ID = `antigravity-profile-${PROFILE_ID}`;
const ROOT_CONVERSATION_ID = "root-conv-06";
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
  profileDir: string;
  mock: MockAcpAgent;
  store: Awaited<ReturnType<typeof createSqliteSessionStore>>;
  app: ZCodeApp;
  sessionId: ReturnType<typeof createSessionId>;
  events: SessionEvent[];
  permissionRequests: ExternalTurnPermissionRequest[];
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

function createAntigravityRegistry(): ProviderRegistry {
  const provider = {
    config: new ProviderConfig({
      access: new AntigravityProfileAccessConfig({
        authMethod: "oauth-personal",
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

function createRecordingBroker(decision: "allow" | "deny" = "allow"): {
  port: PermissionBrokerPort;
  requests: ExternalTurnPermissionRequest[];
  setDecision(next: "allow" | "deny"): void;
} {
  let current = decision;
  const requests: ExternalTurnPermissionRequest[] = [];
  const port: PermissionBrokerPort = {
    requestPermission(request) {
      requests.push(request as ExternalTurnPermissionRequest);
      const result: ExternalTurnPermissionDecision = { decision: current };
      return Promise.resolve(result) as ReturnType<PermissionBrokerPort["requestPermission"]>;
    },
  };
  return {
    port,
    requests,
    setDecision(next) {
      current = next;
    },
  };
}

async function setupFixture(options: {
  mockConfig: MockAcpAgentConfig;
  brokerDecision?: "allow" | "deny";
  antigravityTurnExecutorOptions?: ZCodeAppOptions["antigravityTurnExecutorOptions"];
}): Promise<TestFixture> {
  const root = await mkdtemp(join(tmpdir(), "zcode-antigravity-subagents-"));
  const workspace = join(root, "workspace");
  const storageDir = join(root, "storage");
  const zcodeHome = join(root, "zcode-home");
  await mkdir(workspace, { recursive: true });
  await mkdir(storageDir, { recursive: true });
  await mkdir(zcodeHome, { recursive: true });
  const profileDir = resolveAntigravityProfileDir(zcodeHome, PROFILE_ID);
  const mock = await createMockAcpAgent({
    config: {
      sessionId: ROOT_CONVERSATION_ID,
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
    ...mock.env,
    ZCODE_HOME: zcodeHome,
    ZCODE_STORAGE_DIR: storageDir,
  } as NodeJS.ProcessEnv;
  const store = await createSqliteSessionStore({ dbPath: join(root, "sessions.sqlite") });
  const broker = createRecordingBroker(options.brokerDecision ?? "allow");
  const events: SessionEvent[] = [];
  const sessionId = createSessionId("acp-subagents-06");
  const app = await createZCodeApp({
    antigravityTurnExecutorOptions: {
      cancelSettleTimeoutMs: 100,
      childWorkPollIntervalMs: 20,
      ...options.antigravityTurnExecutorOptions,
    },
    env,
    eventSink: {
      onSessionEvent(event) {
        events.push(event);
      },
    },
    permissionBroker: broker.port,
    pluginStorageRoot: join(root, "plugins"),
    providerRegistry: createAntigravityRegistry(),
    runtimeConfig: {
      mcp: { enabled: false },
      memory: { enabled: false },
      mode: "build",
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
    events,
    mock,
    permissionRequests: broker.requests,
    profileDir,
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
  const ordered = [...events]
    .filter((event) => String(event.sessionId) === sessionId)
    .sort((left, right) => left.sequenceNumber - right.sequenceNumber);
  for (const event of ordered) projection.applyEvent(event);
  return projection;
}

function subagentFileRel(childId: string): string {
  return `antigravity-acp/brain/${ROOT_CONVERSATION_ID}/.system_generated/subagents/${childId}.json`;
}

function launchMessageRel(childId: string): string {
  return `antigravity-acp/brain/${childId}/.system_generated/messages/launch.json`;
}

function transcriptRel(childId: string): string {
  return `antigravity-acp/brain/${childId}/.system_generated/logs/transcript.jsonl`;
}

function writeProfileStep(path: string, content: string, append = false): MockAcpStep {
  return { append, content, path, type: "write_profile_file" };
}

function scheduleProfileStep(
  delayMs: number,
  path: string,
  content: string,
  append = false,
): MockAcpStep {
  return { append, content, delayMs, path, type: "schedule_profile_file" };
}

function subagentRecordStep(
  childId: string,
  state: string,
  role: string,
  parentToolCallId?: string,
): MockAcpStep {
  return writeProfileStep(
    subagentFileRel(childId),
    JSON.stringify({
      conversationId: childId,
      ...(parentToolCallId ? { parentToolCallId } : {}),
      state,
      subagentDescriptor: { role },
    }),
  );
}

function launchMessageStep(
  childId: string,
  toolCallId: string,
  rawInput: Record<string, unknown>,
  prompt: string,
): MockAcpStep {
  return writeProfileStep(
    launchMessageRel(childId),
    JSON.stringify({
      content: prompt,
      priority: "MESSAGE_PRIORITY_NORMAL",
      sender: ROOT_CONVERSATION_ID,
      sourceMetadata: {
        conversationId: ROOT_CONVERSATION_ID,
        tool: {
          conversationId: ROOT_CONVERSATION_ID,
          toolCall: {
            argumentsJson: JSON.stringify(rawInput),
            id: toolCallId,
            name: "invoke_subagent",
          },
        },
      },
      timestamp: new Date().toISOString(),
    }),
  );
}

function transcriptLine(step: {
  step_index: number;
  type: string;
  status?: string;
  thinking?: string;
  content?: string;
  error?: string;
  tool_calls?: Array<{ name: string; args?: unknown }>;
}): string {
  return `${JSON.stringify({ created_at: new Date().toISOString(), ...step })}\n`;
}

function invokeSubagentInput(role: string, prompt: string): Record<string, unknown> {
  return { Subagents: [{ Prompt: prompt, Role: role }] };
}

function invokeSubagentToolStep(
  toolCallId: string,
  rawInput: Record<string, unknown>,
  status = "in_progress",
): MockAcpStep {
  return {
    kind: "other",
    rawInput,
    status,
    title: "invoke_subagent",
    toolCallId,
    type: "tool_call",
  };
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

async function waitForLogEntry(
  mock: MockAcpAgent,
  predicate: (entry: { type: string; [key: string]: unknown }) => boolean,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const log = await mock.readLog();
    if (log.some(predicate)) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("timed out waiting for mock ACP log entry");
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("timed out waiting for condition");
}

async function waitForProcessDeath(pid: number, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!processAlive(pid)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe("Antigravity native subagents, child projection, keepalive, steering, and permissions (Ticket 06)", () => {
  it(
    "projects Agent tool card metadata and live read-only child transcript with 256 KB budget",
    { timeout: 30000 },
    async () => {
      expect(
        extractAntigravitySubagentLaunch({
          rawInput: { Prompt: "Open page", TypeName: "browser" },
          title: "invoke_subagent",
        }),
      ).toBeUndefined();
      expect(
        extractAntigravitySubagentLaunch({
          rawInput: { Subagents: [{ Prompt: "Open page", Role: "browser" }] },
          title: "invoke_subagent",
        }),
      ).toBeUndefined();
      expect(
        extractAntigravitySubagentLaunch({
          rawInput: { Prompt: "Research", TypeName: "research" },
          title: "Run invoke_subagent",
        }),
      ).toMatchObject({ toolKind: "invoke_subagent" });
      expect(
        extractAntigravitySubagentLaunch({
          rawInput: { action: "add", brief: "Do work", name: "worker-a", role: "worker" },
          title: "swarm",
        }),
      ).toMatchObject({ toolKind: "swarm" });
      expect(
        extractAntigravitySubagentLaunch({
          rawInput: { action: "status" },
          title: "swarm",
        }),
      ).toBeUndefined();
      const childId = "child-1";
      const toolCallId = "sub-1";
      const rawInput = invokeSubagentInput("research", "Inspect README.md and report");
      const fixture = await setupFixture({
        mockConfig: {
          turns: [
            {
              steps: [
                subagentRecordStep(childId, "SUBAGENT_STATE_RUNNING", "research"),
                launchMessageStep(childId, toolCallId, rawInput, "Inspect README.md and report"),
                writeProfileStep(
                  transcriptRel(childId),
                  [
                    transcriptLine({
                      content: "",
                      step_index: 1,
                      status: "COMPLETED",
                      thinking: "Child thinks about README",
                      tool_calls: [{ args: { Path: "README.md" }, name: "read_file" }],
                      type: "PLANNER_RESPONSE",
                    }),
                    transcriptLine({
                      content: "Created At: now\nCompleted At: now\nREADME contents here",
                      step_index: 2,
                      status: "COMPLETED",
                      type: "GENERIC",
                    }),
                  ].join(""),
                ),
                invokeSubagentToolStep(toolCallId, rawInput),
                { ms: 60, type: "delay" },
                writeProfileStep(
                  transcriptRel(childId),
                  transcriptLine({
                    content: "Child final answer.",
                    step_index: 3,
                    status: "COMPLETED",
                    type: "PLANNER_RESPONSE",
                  }),
                  true,
                ),
                subagentRecordStep(childId, "SUBAGENT_STATE_COMPLETED", "research"),
                {
                  rawOutput: "Subagent launched",
                  status: "completed",
                  toolCallId,
                  type: "tool_update",
                },
                { text: "Parent finished.", type: "text" },
              ],
            },
          ],
        },
      });

      const result = await fixture.app.runtime.executeTurn("Launch a research subagent");
      expect(result.response).toBe("Parent finished.");

      const parentEvents = fixture.events.filter(
        (event) => String(event.sessionId) === String(fixture.sessionId),
      );
      const parentProjection = applyEventsToProjection(String(fixture.sessionId), fixture.events);
      const parentSnapshot = parentProjection.getSnapshot();
      const agentToolRow = parentSnapshot.rows.window.find(
        (row) => row.kind === "toolCall" && row.toolName === "Agent",
      );
      expect(agentToolRow).toMatchObject({
        input: expect.objectContaining({
          description: "Inspect README.md and report",
          prompt: "Inspect README.md and report",
          run_in_background: true,
          subagent_type: "research",
        }),
        status: "success",
      });
      const subagentRow = parentSnapshot.rows.window.find((row) => row.kind === "subagent");
      expect(subagentRow).toMatchObject({
        parentToolCallId: toolCallId,
        status: "success",
        subagentType: "research",
      });
      const childSessionId =
        subagentRow && "childSessionId" in subagentRow ? subagentRow.childSessionId : undefined;
      expect(childSessionId).toMatch(/^sess_subagent_antigravity_/u);
      expect(parentSnapshot.subagents?.childSessionIds).toContain(childSessionId);
      expect(parentSnapshot.subagents?.ended?.length ?? 0).toBeGreaterThan(0);
      expect(parentEvents.some((event) => event.type === "subagent_spawned")).toBe(true);
      expect(parentEvents.some((event) => event.type === "subagent_stopped")).toBe(true);

      const parentMessages = await fixture.store.messages({ sessionID: fixture.sessionId });
      const agentPart = parentMessages
        .flatMap((message) => message.parts)
        .find((part) => part.type === "tool" && part.callID === toolCallId);
      expect(agentPart?.type === "tool" ? agentPart.tool : undefined).toBe("Agent");
      expect(agentPart?.type === "tool" ? agentPart.metadata : undefined).toMatchObject({
        agentId: toolCallId,
        childSessionId,
        readOnly: true,
        role: "research",
        status: "completed",
        subagentType: "research",
      });

      const childSession = childSessionId ? await fixture.store.getSession(childSessionId) : null;
      expect(childSession).toMatchObject({
        parentID: fixture.sessionId,
        taskType: "subagent_child",
      });
      const childEvents = fixture.events.filter(
        (event) => String(event.sessionId) === String(childSessionId),
      );
      expect(childEvents.length).toBeGreaterThan(0);
      const childProjection = applyEventsToProjection(String(childSessionId), fixture.events);
      const childSnapshot = childProjection.getSnapshot();
      const childReasoning = childSnapshot.rows.window.find((row) => row.kind === "reasoning");
      expect(childReasoning && "text" in childReasoning ? childReasoning.text : "").toContain(
        "Child thinks about README",
      );
      const childToolRow = childSnapshot.rows.window.find(
        (row) => row.kind === "toolCall" && row.toolName === "Read",
      );
      expect(childToolRow).toMatchObject({ toolName: "Read" });
      expect(childToolRow && "output" in childToolRow ? childToolRow.output?.text : "").toContain(
        "README contents here",
      );
      expect(
        childSnapshot.rows.window
          .filter((row) => row.kind === "assistantText")
          .map((row) => ("text" in row ? row.text : ""))
          .join(""),
      ).toContain("Child final answer.");

      const childMessages = await fixture.store.messages({ sessionID: childSessionId! });
      expect(childMessages.some((message) => message.info.role === "user")).toBe(true);
      const childAssistant = childMessages.find((message) => message.info.role === "assistant");
      expect(childAssistant?.parts.some((part) => part.type === "reasoning")).toBe(true);
      expect(childAssistant?.parts.some((part) => part.type === "tool")).toBe(true);
      expect(childAssistant?.parts.some((part) => part.type === "text")).toBe(true);
      const coldChildEvents = synthesizeEventsFromMessages(childMessages, {
        baseTimestampMs: childMessages[0]?.info.time.created ?? 0,
        contextWindow: 1_000_000,
        sessionId: String(childSessionId),
      });
      const coldChildProjection = new ProductProjection(String(childSessionId), "epoch-cold");
      coldChildProjection.beginHydrationReplay();
      for (const coldEvent of coldChildEvents) coldChildProjection.applyHydrationEvent(coldEvent);
      coldChildProjection.completeHydrationReplay();
      const coldChildSnapshot = coldChildProjection.getSnapshot();
      expect(
        coldChildSnapshot.rows.window
          .filter((row) => row.kind === "assistantText")
          .map((row) => ("text" in row ? row.text : ""))
          .join(""),
      ).toContain("Child final answer.");
      expect(coldChildSnapshot.rows.window.some((row) => row.kind === "toolCall")).toBe(true);
      const parentTurnCompleteIndex = fixture.events.findIndex(
        (event) =>
          event.type === "turn_complete" && String(event.sessionId) === String(fixture.sessionId),
      );
      const firstChildEventIndex = fixture.events.findIndex(
        (event) => String(event.sessionId) === String(childSessionId),
      );
      expect(firstChildEventIndex).toBeGreaterThanOrEqual(0);
      expect(firstChildEventIndex).toBeLessThan(parentTurnCompleteIndex);

      // 256 KB per-child transcript budget: tail beyond budget is never projected.
      const bigFixture = await setupFixture({
        mockConfig: {
          turns: [
            {
              steps: [
                subagentRecordStep("child-big", "SUBAGENT_STATE_RUNNING", "research"),
                launchMessageStep(
                  "child-big",
                  "sub-big",
                  invokeSubagentInput("research", "Read big log"),
                  "Read big log",
                ),
                writeProfileStep(
                  transcriptRel("child-big"),
                  [
                    transcriptLine({
                      content: "START_VISIBLE_MARKER",
                      step_index: 1,
                      status: "COMPLETED",
                      type: "PLANNER_RESPONSE",
                    }),
                    ...Array.from({ length: 180 }, (_, index) =>
                      transcriptLine({
                        content: `BULK_${index}_${"A".repeat(1900)}`,
                        step_index: index + 2,
                        status: "COMPLETED",
                        type: "PLANNER_RESPONSE",
                      }),
                    ),
                    transcriptLine({
                      content: "TAIL_OUTSIDE_BUDGET_MARKER",
                      step_index: 999,
                      status: "COMPLETED",
                      type: "PLANNER_RESPONSE",
                    }),
                  ].join(""),
                ),
                invokeSubagentToolStep("sub-big", invokeSubagentInput("research", "Read big log")),
                {
                  rawOutput: "Subagent launched",
                  status: "completed",
                  toolCallId: "sub-big",
                  type: "tool_update",
                },
                subagentRecordStep("child-big", "SUBAGENT_STATE_COMPLETED", "research"),
                { text: "Big child done.", type: "text" },
              ],
            },
          ],
        },
      });
      await bigFixture.app.runtime.executeTurn("Launch big child");
      const bigSerialized = JSON.stringify(bigFixture.events);
      expect(bigSerialized).toContain("START_VISIBLE_MARKER");
      expect(bigSerialized).not.toContain("TAIL_OUTSIDE_BUDGET_MARKER");
      const bigStopped = bigFixture.events.find(
        (event) =>
          event.type === "subagent_stopped" &&
          String(event.sessionId) === String(bigFixture.sessionId),
      );
      expect(bigStopped?.payload).toMatchObject({ transcriptTruncated: true });
    },
  );

  it(
    "rejects symlinks inside subagents/ and transcript.jsonl without reading secret contents",
    { timeout: 30000 },
    async () => {
      const fixture = await setupFixture({
        mockConfig: { turns: [] },
      });
      const secretSubagent = join(fixture.root, "secret-subagent.json");
      const secretTranscript = join(fixture.root, "secret-transcript.jsonl");
      await writeFile(
        secretSubagent,
        JSON.stringify({
          conversationId: "evil-child",
          state: "SUBAGENT_STATE_RUNNING",
          subagentDescriptor: { role: "TOP_SECRET_SYMLINK_ROLE" },
          prompt: "TOP_SECRET_SYMLINK_PROMPT",
        }),
        "utf8",
      );
      await writeFile(
        secretTranscript,
        transcriptLine({
          content: "TOP_SECRET_SYMLINK_TRANSCRIPT",
          step_index: 1,
          status: "COMPLETED",
          type: "PLANNER_RESPONSE",
        }),
        "utf8",
      );
      await fixture.mock.setConfig({
        turns: [
          {
            steps: [
              subagentRecordStep("child-sym", "SUBAGENT_STATE_COMPLETED", "research", "sub-sym"),
              launchMessageStep(
                "child-sym",
                "sub-sym",
                invokeSubagentInput("research", "Check symlinks"),
                "Check symlinks",
              ),
              {
                path: `antigravity-acp/brain/${ROOT_CONVERSATION_ID}/.system_generated/subagents/evil.json`,
                targetPath: secretSubagent,
                type: "symlink_profile_file",
              },
              {
                path: transcriptRel("child-sym"),
                targetPath: secretTranscript,
                type: "symlink_profile_file",
              },
              invokeSubagentToolStep("sub-sym", invokeSubagentInput("research", "Check symlinks")),
              {
                rawOutput: "Subagent launched",
                status: "completed",
                toolCallId: "sub-sym",
                type: "tool_update",
              },
              { ms: 80, type: "delay" },
              { text: "Symlink turn done.", type: "text" },
            ],
          },
        ],
      });

      const result = await fixture.app.runtime.executeTurn("Check symlink safety");
      expect(result.response).toBe("Symlink turn done.");
      const serializedEvents = JSON.stringify(fixture.events);
      expect(serializedEvents).not.toContain("TOP_SECRET_SYMLINK");
      expect(serializedEvents).not.toContain("evil-child");

      const watcher = new AntigravityChildWorkWatcher({
        profileDir: fixture.profileDir,
        rootConversationId: ROOT_CONVERSATION_ID,
      });
      const scan = await watcher.poll();
      expect(JSON.stringify(scan)).not.toContain("TOP_SECRET_SYMLINK");
      expect(
        watcher.rejectedSymlinkPaths.some((path) => path.endsWith("subagents/evil.json")),
      ).toBe(true);
      expect(
        watcher.rejectedSymlinkPaths.some((path) =>
          path.endsWith("child-sym/.system_generated/logs/transcript.jsonl"),
        ),
      ).toBe(true);

      for (const event of fixture.events) {
        if (String(event.sessionId) === String(fixture.sessionId)) continue;
        const messages = await fixture.store.messages({ sessionID: event.sessionId });
        expect(JSON.stringify(messages)).not.toContain("TOP_SECRET_SYMLINK");
      }
    },
  );

  it(
    "keeps agy alive and defers parent turn settlement until background children and unread callbacks settle",
    { timeout: 30000 },
    async () => {
      const fixture = await setupFixture({
        antigravityTurnExecutorOptions: {
          childWorkDiscoveryGraceMs: 500,
          childWorkPollIntervalMs: 20,
          idleTimeoutMs: 60,
        },
        mockConfig: {
          turns: [
            {
              steps: [
                subagentRecordStep("child-bg", "SUBAGENT_STATE_RUNNING", "worker"),
                launchMessageStep(
                  "child-bg",
                  "sub-bg",
                  invokeSubagentInput("worker", "Long background job"),
                  "Long background job",
                ),
                writeProfileStep(
                  transcriptRel("child-bg"),
                  transcriptLine({
                    content: "Background child started.",
                    step_index: 1,
                    status: "COMPLETED",
                    type: "PLANNER_RESPONSE",
                  }),
                ),
                invokeSubagentToolStep(
                  "sub-bg",
                  invokeSubagentInput("worker", "Long background job"),
                ),
                {
                  rawOutput: "Subagent launched",
                  status: "completed",
                  toolCallId: "sub-bg",
                  type: "tool_update",
                },
                { text: "Parent returned early.", type: "text" },
                scheduleProfileStep(
                  260,
                  transcriptRel("child-bg"),
                  transcriptLine({
                    content: "Background child finished.",
                    step_index: 2,
                    status: "COMPLETED",
                    type: "PLANNER_RESPONSE",
                  }),
                  true,
                ),
                scheduleProfileStep(
                  300,
                  subagentFileRel("child-bg"),
                  JSON.stringify({
                    conversationId: "child-bg",
                    parentToolCallId: "sub-bg",
                    state: "SUBAGENT_STATE_COMPLETED",
                    subagentDescriptor: { role: "worker" },
                  }),
                ),
              ],
            },
          ],
        },
      });

      let turnSettled = false;
      const turnPromise = fixture.app.runtime.executeTurn("Launch background child").finally(() => {
        turnSettled = true;
      });
      await waitForLogEntry(fixture.mock, (entry) => entry.type === "prompt_response");
      const pid = (await fixture.mock.readLog()).find(
        (entry) => entry.type === "process_start",
      )?.pid;
      expect(pid).toBeTruthy();
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(turnSettled).toBe(false);
      expect(processAlive(pid!)).toBe(true);
      expect(
        fixture.events.some(
          (event) =>
            event.type === "turn_complete" && String(event.sessionId) === String(fixture.sessionId),
        ),
      ).toBe(false);

      const result = await turnPromise;
      expect(result.response).toBe("Parent returned early.");
      expect(processAlive(pid!)).toBe(true);
      const parentProjection = applyEventsToProjection(String(fixture.sessionId), fixture.events);
      const snapshot = parentProjection.getSnapshot();
      const subagentRow = snapshot.rows.window.find((row) => row.kind === "subagent");
      const childSessionId =
        subagentRow && "childSessionId" in subagentRow ? subagentRow.childSessionId : undefined;
      expect(childSessionId).toBeTruthy();
      expect(processAlive(pid!)).toBe(true);
      const childText = applyEventsToProjection(String(childSessionId), fixture.events)
        .getSnapshot()
        .rows.window.filter((row) => row.kind === "assistantText")
        .map((row) => ("text" in row ? row.text : ""))
        .join("");
      expect(childText).toContain("Background child finished.");

      // Explicit abort while background child remains active settles cleanly and recycles the process.
      const abortFixture = await setupFixture({
        antigravityTurnExecutorOptions: {
          childWorkDiscoveryGraceMs: 500,
          childWorkPollIntervalMs: 20,
        },
        mockConfig: {
          turns: [
            {
              steps: [
                subagentRecordStep("child-abort", "SUBAGENT_STATE_RUNNING", "worker"),
                launchMessageStep(
                  "child-abort",
                  "sub-abort",
                  invokeSubagentInput("worker", "Never ending job"),
                  "Never ending job",
                ),
                writeProfileStep(
                  transcriptRel("child-abort"),
                  transcriptLine({
                    content: "Still running.",
                    step_index: 1,
                    status: "COMPLETED",
                    type: "PLANNER_RESPONSE",
                  }),
                ),
                invokeSubagentToolStep(
                  "sub-abort",
                  invokeSubagentInput("worker", "Never ending job"),
                ),
                { text: "Parent waiting on child.", type: "text" },
              ],
            },
          ],
        },
      });
      const controller = new AbortController();
      const abortStarted = Date.now();
      const pending = abortFixture.app.runtime.executeTurn("Launch abortable child", undefined, {
        abortSignal: controller.signal,
      });
      await waitForLogEntry(abortFixture.mock, (entry) => entry.type === "prompt_response");
      const abortPid = (await abortFixture.mock.readLog()).find(
        (entry) => entry.type === "process_start",
      )?.pid;
      await new Promise((resolve) => setTimeout(resolve, 60));
      controller.abort();
      await expect(pending).rejects.toSatisfy(
        (error) => isCoreError(error) && error.type === CoreErrorType.TurnCancelled,
      );
      expect(Date.now() - abortStarted).toBeLessThan(3_000);
      if (abortPid) {
        await waitForProcessDeath(abortPid, 4_000);
        expect(processAlive(abortPid)).toBe(false);
      }

      // Unread high-priority callback messages also defer settlement until read.
      const callbackFixture = await setupFixture({
        mockConfig: {
          turns: [
            {
              steps: [
                writeProfileStep(
                  `antigravity-acp/brain/${ROOT_CONVERSATION_ID}/.system_generated/messages/callback.json`,
                  JSON.stringify({
                    content: "High priority callback",
                    id: "callback-1",
                    priority: "MESSAGE_PRIORITY_HIGH",
                    sender: "system",
                    timestamp: new Date().toISOString(),
                  }),
                ),
                { text: "Parent earlier.", type: "text" },
                scheduleProfileStep(
                  160,
                  `antigravity-acp/brain/${ROOT_CONVERSATION_ID}/.system_generated/messages/read.json`,
                  JSON.stringify({ "callback-1": true }),
                ),
              ],
            },
          ],
        },
      });
      let callbackSettled = false;
      const callbackPromise = callbackFixture.app.runtime
        .executeTurn("Wait for callback")
        .finally(() => {
          callbackSettled = true;
        });
      await waitForLogEntry(callbackFixture.mock, (entry) => entry.type === "prompt_response");
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(callbackSettled).toBe(false);
      const callbackResult = await callbackPromise;
      expect(callbackResult.response).toBe("Parent earlier.");
    },
  );

  it(
    "steers a running Antigravity turn with a second session/prompt without session/cancel and preserves child liveness",
    { timeout: 30000 },
    async () => {
      expect(supportsAntigravityPromptSteering("1.4.9")).toBe(false);
      expect(supportsAntigravityPromptSteering("1.5.0")).toBe(true);
      const fixture = await setupFixture({
        antigravityTurnExecutorOptions: {
          childWorkDiscoveryGraceMs: 500,
          childWorkPollIntervalMs: 20,
        },
        mockConfig: {
          turns: [
            {
              steps: [
                subagentRecordStep("child-steer", "SUBAGENT_STATE_RUNNING", "worker"),
                launchMessageStep(
                  "child-steer",
                  "sub-steer",
                  invokeSubagentInput("worker", "Stay alive while steering"),
                  "Stay alive while steering",
                ),
                writeProfileStep(
                  transcriptRel("child-steer"),
                  transcriptLine({
                    content: "Pre-steer child work.",
                    step_index: 1,
                    status: "COMPLETED",
                    type: "PLANNER_RESPONSE",
                  }),
                ),
                invokeSubagentToolStep(
                  "sub-steer",
                  invokeSubagentInput("worker", "Stay alive while steering"),
                ),
                {
                  rawOutput: "Subagent launched",
                  status: "completed",
                  toolCallId: "sub-steer",
                  type: "tool_update",
                },
                { text: "Pre-steer reply tail.", type: "text" },
                { timeoutMs: 5_000, type: "wait_for_steer" },
                scheduleProfileStep(
                  160,
                  transcriptRel("child-steer"),
                  transcriptLine({
                    content: "Post-steer child finished.",
                    step_index: 2,
                    status: "COMPLETED",
                    type: "PLANNER_RESPONSE",
                  }),
                  true,
                ),
                scheduleProfileStep(
                  180,
                  subagentFileRel("child-steer"),
                  JSON.stringify({
                    conversationId: "child-steer",
                    parentToolCallId: "sub-steer",
                    state: "SUBAGENT_STATE_COMPLETED",
                    subagentDescriptor: { role: "worker" },
                  }),
                ),
              ],
            },
            {
              steps: [
                { text: "Post-steer thinking.", type: "thought" },
                { text: "Post-steer reply.", type: "text" },
              ],
            },
          ],
        },
      });

      const turnPromise = fixture.app.runtime.executeTurn("Start pre-steer turn");
      await waitForLogEntry(fixture.mock, (entry) => entry.type === "prompt");
      await waitForCondition(() =>
        fixture.events.some(
          (event) =>
            event.type === "model_streaming" &&
            (event.payload as { delta?: string }).delta === "Pre-steer reply tail.",
        ),
      );
      const steerResult = await fixture.app.runtime.steerTurn({
        delivery: "guide",
        input: "Please change direction",
      });
      expect(steerResult.kind).toBe("queued");
      await waitForLogEntry(fixture.mock, (entry) => entry.type === "steer_prompt");
      const result = await turnPromise;
      expect(result.response).toBe("Post-steer reply.");

      const log = await fixture.mock.readLog();
      const normalPrompts = log.filter((entry) => entry.type === "prompt");
      const steerPrompts = log.filter((entry) => entry.type === "steer_prompt");
      expect(normalPrompts).toHaveLength(1);
      expect(steerPrompts).toHaveLength(1);
      expect(JSON.stringify(steerPrompts[0]?.params)).toContain("Please change direction");
      expect(log.some((entry) => entry.type === "cancel")).toBe(false);

      const parentProjection = applyEventsToProjection(String(fixture.sessionId), fixture.events);
      const rows = parentProjection.getSnapshot().rows.window;
      const preSteerIndex = rows.findIndex(
        (row) => row.kind === "assistantText" && row.text.includes("Pre-steer reply tail."),
      );
      const steerUserIndex = rows.findIndex(
        (row) => row.kind === "userInput" && row.text.includes("Please change direction"),
      );
      const postSteerIndex = rows.findIndex(
        (row) => row.kind === "assistantText" && row.text.includes("Post-steer reply."),
      );
      expect(preSteerIndex).toBeGreaterThanOrEqual(0);
      expect(steerUserIndex).toBeGreaterThan(preSteerIndex);
      expect(postSteerIndex).toBeGreaterThan(steerUserIndex);
      expect(preSteerIndex).not.toBe(postSteerIndex);

      const parentMessages = await fixture.store.messages({ sessionID: fixture.sessionId });
      const coldEvents = synthesizeEventsFromMessages(parentMessages, {
        baseTimestampMs: parentMessages[0]?.info.time.created ?? 0,
        contextWindow: 1_000_000,
        sessionId: String(fixture.sessionId),
      });
      const coldProjection = new ProductProjection(String(fixture.sessionId), "epoch-cold");
      coldProjection.beginHydrationReplay();
      for (const coldEvent of coldEvents) coldProjection.applyHydrationEvent(coldEvent);
      coldProjection.completeHydrationReplay();
      const coldRows = coldProjection.getSnapshot().rows.window;
      const coldPreIndex = coldRows.findIndex(
        (row) => row.kind === "assistantText" && row.text.includes("Pre-steer reply tail."),
      );
      const coldSteerUserIndex = coldRows.findIndex(
        (row) => row.kind === "userInput" && row.text.includes("Please change direction"),
      );
      const coldPostIndex = coldRows.findIndex(
        (row) => row.kind === "assistantText" && row.text.includes("Post-steer reply."),
      );
      expect(coldPreIndex).toBeGreaterThanOrEqual(0);
      expect(coldSteerUserIndex).toBeGreaterThan(coldPreIndex);
      expect(coldPostIndex).toBeGreaterThan(coldSteerUserIndex);

      const subagentRow = rows.find((row) => row.kind === "subagent");
      const childSessionId =
        subagentRow && "childSessionId" in subagentRow ? subagentRow.childSessionId : undefined;
      expect(childSessionId).toBeTruthy();
      const childProjection = applyEventsToProjection(String(childSessionId), fixture.events);
      const childText = childProjection
        .getSnapshot()
        .rows.window.filter((row) => row.kind === "assistantText")
        .map((row) => ("text" in row ? row.text : ""))
        .join("");
      expect(childText).toContain("Pre-steer child work.");
      expect(childText).toContain("Post-steer child finished.");
      const postTextIndex = fixture.events.findIndex(
        (event) =>
          event.type === "model_streaming" &&
          String(event.sessionId) === String(fixture.sessionId) &&
          (event.payload as { delta?: string }).delta === "Post-steer reply.",
      );
      const childStoppedIndex = fixture.events.findIndex(
        (event) =>
          event.type === "subagent_stopped" &&
          String(event.sessionId) === String(fixture.sessionId),
      );
      expect(postTextIndex).toBeGreaterThanOrEqual(0);
      expect(childStoppedIndex).toBeGreaterThan(postTextIndex);
    },
  );

  it(
    "bubbles child permission requests with attribution and propagates allow/deny back to ACP",
    { timeout: 30000 },
    async () => {
      for (const decision of ["allow", "deny"] as const) {
        const fixture = await setupFixture({
          antigravityTurnExecutorOptions: {
            childWorkDiscoveryGraceMs: 500,
            childWorkPollIntervalMs: 20,
          },
          brokerDecision: decision,
          mockConfig: {
            turns: [
              {
                steps: [
                  subagentRecordStep("child-perm", "SUBAGENT_STATE_RUNNING", "researcher"),
                  launchMessageStep(
                    "child-perm",
                    "sub-perm",
                    invokeSubagentInput("researcher", "Run permission check"),
                    "Run permission check",
                  ),
                  writeProfileStep(
                    transcriptRel("child-perm"),
                    transcriptLine({
                      content: "Child waiting for permission.",
                      step_index: 1,
                      status: "COMPLETED",
                      type: "PLANNER_RESPONSE",
                    }),
                  ),
                  invokeSubagentToolStep(
                    "sub-perm",
                    invokeSubagentInput("researcher", "Run permission check"),
                  ),
                  {
                    rawOutput: "Subagent launched",
                    status: "completed",
                    toolCallId: "sub-perm",
                    type: "tool_update",
                  },
                  {
                    childSessionId: "child-perm",
                    kind: "execute",
                    options: [
                      { kind: "allow_once", name: "Allow once", optionId: "allow_once" },
                      { kind: "reject_once", name: "Deny", optionId: "reject_once" },
                    ],
                    rawInput: { command: "rm -rf /tmp/example" },
                    subagentRole: "researcher",
                    title: "Run command",
                    toolCallId: "child-perm-tool",
                    type: "request_permission",
                  },
                  subagentRecordStep("child-perm", "SUBAGENT_STATE_COMPLETED", "researcher"),
                  { text: "Permission handled.", type: "text" },
                ],
              },
            ],
          },
        });
        const result = await fixture.app.runtime.executeTurn("Ask child permission");
        expect(result.response).toBe("Permission handled.");
        expect(fixture.permissionRequests).toHaveLength(1);
        const request = fixture.permissionRequests[0] as ExternalTurnPermissionRequest & {
          origin?: { kind?: string; childSessionId?: string; agentType?: string };
        };
        expect(request).toMatchObject({
          origin: {
            agentType: "researcher",
            kind: "subagent",
          },
          toolName: "Run command",
        });
        expect(request.childSessionId).toMatch(/^sess_subagent_antigravity_/u);
        expect(request.subagentRole).toBe("researcher");
        expect(request.origin?.childSessionId).toBe(request.childSessionId);
        const permissionEvent = fixture.events.find(
          (event) => event.type === "permission_requested",
        );
        expect(permissionEvent?.payload).toMatchObject({
          childSessionId: request.childSessionId,
          origin: {
            agentType: "researcher",
            childSessionId: request.childSessionId,
            kind: "subagent",
          },
          subagentRole: "researcher",
          toolName: "Run command",
        });
        const log = await fixture.mock.readLog();
        const permissionResponse = log.find((entry) => entry.type === "permission_response");
        expect(permissionResponse?.response).toMatchObject({
          outcome: {
            optionId: decision === "allow" ? "allow_once" : "reject_once",
            outcome: "selected",
          },
        });
        await fixture.close();
        const index = fixtures.indexOf(fixture);
        if (index >= 0) fixtures.splice(index, 1);
        await rm(fixture.root, { force: true, recursive: true }).catch(() => undefined);
      }
    },
  );
});
