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
import { createSessionId } from "@zcode/contracts";
import { createZCodeApp } from "../src/app/create-app.js";
import type { ZCodeApp, ZCodeAppOptions } from "../src/app/types.js";
import { createMockAcpAgent, type MockAcpAgent, type MockAcpAgentConfig } from "./helpers/mock-acp-agent.js";

const MODEL_ID = "gemini-3-pro";
const PROFILE_ID = "acct-doc-edit";
const PROVIDER_ID = `antigravity-profile-${PROFILE_ID}`;
const SELECTION: ModelSelection = {
  providerId: PROVIDER_ID,
  modelId: MODEL_ID,
  options: { reasoningLevel: "high" },
};
const PERMISSION_OPTIONS = [
  { kind: "allow_once", name: "Allow once", optionId: "allow_once" },
  { kind: "allow_always", name: "Allow always", optionId: "allow_always" },
  { kind: "reject_once", name: "Reject", optionId: "reject_once" },
];

interface Fixture {
  root: string;
  workspace: string;
  mock: MockAcpAgent;
  app: ZCodeApp;
  sessionId: ReturnType<typeof createSessionId>;
  events: SessionEvent[];
  permissionRequests: ExternalTurnPermissionRequest[];
  close(): Promise<void>;
}

const fixtures: Fixture[] = [];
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

async function setupFixture(options: {
  mockConfig: MockAcpAgentConfig;
  brokerHandler?: (
    request: PermissionBrokerRequest,
  ) => Promise<PermissionBrokerResult> | PermissionBrokerResult;
  workspaceFiles?: Record<string, string>;
  mode?: "plan" | "build" | "edit" | "yolo" | "guarded" | "auto";
  governanceMode?: "native" | "intent";
}): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "zcode-antigravity-doc-edit-"));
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
    config: { ...options.mockConfig, workspaceDir: workspace },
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
  const store = await createSqliteSessionStore({ dbPath });
  const permissionRequests: ExternalTurnPermissionRequest[] = [];
  const port: PermissionBrokerPort = {
    requestPermission(request) {
      permissionRequests.push(request as ExternalTurnPermissionRequest);
      const result = options.brokerHandler
        ? options.brokerHandler(request)
        : { decision: "allow" as const };
      return Promise.resolve(result) as ReturnType<PermissionBrokerPort["requestPermission"]>;
    },
  };
  const events: SessionEvent[] = [];
  const sessionId = createSessionId("acp-doc-edit");
  const antigravityTurnExecutorOptions = {
    cancelSettleTimeoutMs: 100,
  } satisfies NonNullable<ZCodeAppOptions["antigravityTurnExecutorOptions"]>;
  const app = await createZCodeApp({
    antigravityTurnExecutorOptions,
    env,
    eventSink: {
      onSessionEvent(event) {
        events.push(event);
      },
    },
    permissionBroker: port,
    pluginStorageRoot: join(root, "plugins"),
    providerRegistry: createAntigravityRegistry(),
    runtimeConfig: {
      mcp: { enabled: false },
      memory: { enabled: false },
      mode: options.mode ?? "yolo",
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
  const fixture: Fixture = {
    app,
    close: async () => {
      if (closed) return;
      closed = true;
      await app.close?.();
      store.close();
    },
    events,
    mock,
    permissionRequests,
    root,
    sessionId,
    workspace,
  };
  fixtures.push(fixture);
  return fixture;
}

describe("Antigravity Intent doc-edit bridge end-to-end", () => {
  it("routes zcode_request_doc_edit through one Core card, lets approved write_file/edit_file through, deletes approved delete items and never returns allow_always", async () => {
    const brokerRequests: PermissionBrokerRequest[] = [];
    const fixture = await setupFixture({
      governanceMode: "intent",
      mode: "yolo",
      workspaceFiles: {
        "docs/existing.md": "# Existing\n",
        "docs/old.md": "# Old\n",
        "docs/keep.md": "# Keep\n",
      },
      brokerHandler: (request) => {
        brokerRequests.push(request);
        if (request.ruleId === "mode.intent.docEdit") {
          return {
            decision: "allow",
            approvedDocPaths: [
              join(fixture.workspace, "docs", "new.md"),
              join(fixture.workspace, "docs", "existing.md"),
              join(fixture.workspace, "docs", "old.md"),
              "/outside/forged.md",
            ],
          };
        }
        return { decision: "allow" };
      },
      mockConfig: {
        turns: [
          {
            steps: [
              {
                type: "request_permission",
                toolCallId: "doc-edit-perm",
                title: "Run mcp_zcode-host_zcode_request_doc_edit?",
                kind: "other",
                rawInput: {},
                name: "mcp_zcode-host_zcode_request_doc_edit",
                options: PERMISSION_OPTIONS,
              },
              {
                type: "mcp_tool_call",
                serverName: "zcode-host",
                toolName: "zcode_request_doc_edit",
                arguments: {
                  reason: "整理文档",
                  files: [
                    { path: "docs/new.md", operation: "upsert", summary: "新增文档" },
                    { path: "docs/existing.md", operation: "upsert", summary: "修改文档" },
                    { path: "docs/old.md", operation: "delete", summary: "删除过期文档" },
                    { path: "docs/keep.md", operation: "upsert", summary: "未勾选文档" },
                  ],
                },
              },
              // Approved upsert file: write + edit must pass through Core allow and ACP allow_once.
              {
                type: "request_permission",
                toolCallId: "doc-write-approved",
                title: "Edit file",
                kind: "edit",
                rawInput: { path: "docs/new.md" },
                name: "write_file",
                options: PERMISSION_OPTIONS,
              },
              {
                type: "request_permission",
                toolCallId: "doc-edit-approved",
                title: "Edit file",
                kind: "edit",
                rawInput: { path: "docs/existing.md" },
                name: "edit_file",
                options: PERMISSION_OPTIONS,
              },
              // Unapproved document must be denied by Core (docEditApprovalRequired).
              {
                type: "request_permission",
                toolCallId: "doc-write-unapproved",
                title: "Edit file",
                kind: "edit",
                rawInput: { path: "docs/keep.md" },
                name: "write_file",
                options: PERMISSION_OPTIONS,
              },
              // Source code still directProjectMutationDenied.
              {
                type: "request_permission",
                toolCallId: "doc-write-code",
                title: "Edit file",
                kind: "edit",
                rawInput: { path: "src/main.ts" },
                name: "write_file",
                options: PERMISSION_OPTIONS,
              },
              { text: "doc edit turn done", type: "text" },
            ],
            stopReason: "end_turn",
          },
        ],
      },
    });

    const result = await fixture.app.runtime.executeTurn("整理文档");
    expect(result.response).toBe("doc edit turn done");

    // 1) Core card is the ONLY broker request for the doc edit flow; zcode_request_doc_edit itself
    // was passed straight through by the ACP bridge (no second MCP permission prompt).
    const docEditRequests = brokerRequests.filter((request) => request.ruleId === "mode.intent.docEdit");
    expect(docEditRequests).toHaveLength(1);
    expect(docEditRequests[0]).toMatchObject({
      approvalMode: "user-once",
      optionsPolicy: "doc-edit-batch",
      reasonCode: "intentDocEdit",
      toolName: "zcode_request_doc_edit",
    });
    expect(docEditRequests[0]?.docEdit?.reason).toBe("整理文档");
    expect(docEditRequests[0]?.docEdit?.items.map((item) => item.action)).toEqual([
      "create",
      "modify",
      "delete",
      "modify",
    ]);
    expect(docEditRequests[0]?.docEdit?.items.map((item) => item.displayPath)).toEqual([
      "docs/new.md",
      "docs/existing.md",
      "docs/old.md",
      "docs/keep.md",
    ]);
    expect(brokerRequests.some((request) => request.toolName === "zcode_request_doc_edit" && request.ruleId !== "mode.intent.docEdit")).toBe(false);

    const log = await fixture.mock.readLog();
    // 2) zcode_request_doc_edit permission request was auto-allowed with allow_once (never allow_always).
    const docEditPermResponse = log.find(
      (entry) => entry.type === "permission_response" && entry.toolCallId === "doc-edit-perm",
    );
    expect(docEditPermResponse?.response).toMatchObject({
      outcome: { outcome: "selected", optionId: "allow_once" },
    });
    // 3) Approved write_file / edit_file pass with allow_once (never allow_always).
    for (const toolCallId of ["doc-write-approved", "doc-edit-approved"]) {
      const response = log.find(
        (entry) => entry.type === "permission_response" && entry.toolCallId === toolCallId,
      );
      expect(response?.response, toolCallId).toMatchObject({
        outcome: { outcome: "selected", optionId: "allow_once" },
      });
    }
    // 4) Unapproved document and source code are rejected at the ACP level.
    for (const toolCallId of ["doc-write-unapproved", "doc-write-code"]) {
      const response = log.find(
        (entry) => entry.type === "permission_response" && entry.toolCallId === toolCallId,
      );
      expect(response?.response, toolCallId).toMatchObject({
        outcome: { outcome: "selected", optionId: "reject_once" },
      });
    }
    // 5) No permission_response ever carries allow_always.
    const allResponses = log.filter((entry) => entry.type === "permission_response");
    expect(
      allResponses.some(
        (entry) => (entry.response as { outcome?: { optionId?: string } })?.outcome?.optionId === "allow_always",
      ),
    ).toBe(false);
    // 6) The mcp_tool_call result reports the approved batch outcome and Core physically deleted old.md.
    const mcpLog = log.find((entry) => entry.type === "mcp_tool_call" && entry.toolName === "zcode_request_doc_edit");
    expect(mcpLog).toBeDefined();
    const mcpText = JSON.stringify(mcpLog?.response ?? {});
    expect(mcpText).toContain("docs/old.md");
    expect(mcpText).toContain("docs/new.md");
    expect(mcpText).toContain("docs/keep.md");
    await expect(readFile(join(fixture.workspace, "docs", "old.md"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(fixture.workspace, "docs", "keep.md"), "utf8")).toBe("# Keep\n");
    // Turn end clears the in-memory doc whitelist.
    expect(fixture.app.runtime.getIntentApprovedDocPaths?.()).toEqual([]);
  });

  it("keeps the stored session/new systemPrompt.append byte-identical on session/resume", async () => {
    const fixture = await setupFixture({
      governanceMode: "intent",
      mode: "yolo",
      mockConfig: {
        turns: [
          { steps: [{ text: "first", type: "text" }], stopReason: "end_turn" },
          { steps: [{ text: "second", type: "text" }], stopReason: "end_turn" },
        ],
      },
    });
    await fixture.app.runtime.executeTurn("first turn");
    await fixture.app.runtime.executeTurn("second turn");
    const log = await fixture.mock.readLog();
    const sessionNew = log.find((entry) => entry.type === "session_new");
    const resumes = log.filter((entry) => entry.type === "session_resume");
    const firstAppend = (sessionNew?.params as { _meta?: { antigravity?: { systemPrompt?: { append?: string } } } } | undefined)?._meta?.antigravity?.systemPrompt?.append;
    expect(typeof firstAppend).toBe("string");
    expect(firstAppend).toContain("zcode_request_doc_edit");
    for (const resume of resumes) {
      const append = (resume.params as { _meta?: { antigravity?: { systemPrompt?: { append?: string } } } } | undefined)?._meta?.antigravity?.systemPrompt?.append;
      expect(append).toBe(firstAppend);
    }
  });
});
