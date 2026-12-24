import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ApiKeyAccessConfig,
  AntigravityProfileAccessConfig,
  ModelConfig,
  ModelOptionSpecsConfig,
  ModelPropertiesConfig,
  ProviderApiConfig,
  ProviderConfig,
  ProviderRegistry,
} from "@zcode/provider";
import { createSqliteSessionStore } from "@zcode/adapters/storage";
import { ZCODE_HOST_MCP_SERVER_NAME } from "@zcode/adapters/antigravity";
import {
  SessionEventType,
  createRootTraceContext,
  createSessionId,
  type ModelSelection,
  type PermissionBrokerPort,
  type PermissionBrokerRequest,
  type PermissionBrokerResult,
  type SessionEvent,
  type SessionId,
} from "@zcode/contracts";
import type { CommandEnvelope } from "@zcode/shared/zcode-protocol-v4";
import { createZCodeApp } from "../src/app/create-app.js";
import type { ZCodeApp, ZCodeAppOptions } from "../src/app/types.js";
import { V4CommandExecutor } from "../src/zcode-protocol-v4/commands/executor.js";
import { applyRequestedSessionConfig } from "../src/zcode-protocol-v4/commands/handlers/model-config.js";
import { V4CommandNoopError } from "../src/zcode-protocol-v4/v4-gateway.js";
import type {
  V4CommandCoreHost,
  V4SessionRecordView,
} from "../src/zcode-protocol-v4/commands/types.js";
import {
  createMockAcpAgent,
  type MockAcpAgent,
  type MockAcpAgentConfig,
  type MockAcpLogEntry,
  type MockAcpStep,
} from "./helpers/mock-acp-agent.js";

const PROFILE_A = "acct-a";
const PROFILE_B = "acct-b";
const PROVIDER_A = `antigravity-profile-${PROFILE_A}`;
const PROVIDER_B = `antigravity-profile-${PROFILE_B}`;
const NATIVE_PROVIDER = "native-a";
const NATIVE_MODEL = "claude-a";

const AGY_CONTEXT_WINDOW_A = 1_000_000;
const AGY_CONTEXT_WINDOW_B = 2_000_000;
const NATIVE_CONTEXT_WINDOW = 128_000;

const REAL_OPTIONS = [
  { optionId: "allow", name: "Allow", kind: "allow_once" },
  { optionId: "deny", name: "Deny", kind: "reject_once" },
];

interface Fixture {
  root: string;
  workspace: string;
  mock: MockAcpAgent;
  store: Awaited<ReturnType<typeof createSqliteSessionStore>>;
  app: ZCodeApp;
  sessionId: SessionId;
  events: SessionEvent[];
  brokerRequests: PermissionBrokerRequest[];
  close(): Promise<void>;
}

const fixtures: Fixture[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  for (const fixture of fixtures.splice(0).reverse()) {
    try {
      await fixture.close();
    } catch {
      // best-effort cleanup
    }
    await rm(fixture.root, { force: true, recursive: true }).catch(() => undefined);
  }
});

function modelProperties(contextWindow: number) {
  return new ModelPropertiesConfig({
    contextWindow,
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
  });
}

function createAntigravityProvider(
  profileId: string,
  contextWindow: number,
  modelIds: readonly string[],
) {
  return {
    config: new ProviderConfig({
      access: new AntigravityProfileAccessConfig({
        authMethod: "oauth-personal",
        profileId,
      }),
      api: new ProviderApiConfig({
        baseUrl: "https://antigravity.google/acp",
        type: "antigravity-acp",
      }),
      builtinModelIds: [...modelIds],
      enabled: true,
      label: `Antigravity ${profileId}`,
      personalModelIds: [],
      visibility: "visible",
    }),
    models: modelIds.map((modelId) => ({
      config: new ModelConfig({
        enabled: true,
        optionSpecs: new ModelOptionSpecsConfig({
          maxOutputTokens: { map: '{"max_tokens":maxOutputTokens}', max: 65_536 },
          reasoningLevel: {
            map: '{"output_config":{"effort":reasoningLevel}}',
            values: ["low", "medium", "high"],
          },
        }),
        properties: modelProperties(contextWindow),
        visibility: "visible",
      }),
      modelId,
    })),
    providerId: `antigravity-profile-${profileId}`,
    providerName: `Antigravity ${profileId}`,
  };
}

function createNativeProvider() {
  return {
    config: new ProviderConfig({
      access: new ApiKeyAccessConfig({ apiKey: "native-fixture-key" }),
      api: new ProviderApiConfig({
        baseUrl: "https://native.invalid/v1",
        type: "anthropic-messages",
      }),
      builtinModelIds: [NATIVE_MODEL],
      enabled: true,
      label: "Native A",
      personalModelIds: [],
      visibility: "visible",
    }),
    models: [
      {
        config: new ModelConfig({
          enabled: true,
          optionSpecs: new ModelOptionSpecsConfig({
            maxOutputTokens: { map: '{"max_tokens":maxOutputTokens}', max: 32_768 },
            reasoningLevel: { map: "{}", values: ["low", "high"] },
          }),
          properties: modelProperties(NATIVE_CONTEXT_WINDOW),
          visibility: "visible",
        }),
        modelId: NATIVE_MODEL,
      },
    ],
    providerId: NATIVE_PROVIDER,
    providerName: "Native A",
  };
}

function agySelection(
  profile: string,
  modelId = "gemini-3-pro",
  reasoningLevel = "high",
): ModelSelection {
  return {
    providerId: `antigravity-profile-${profile}`,
    modelId,
    options: { reasoningLevel },
  };
}

async function setupFixture(options: {
  initialSelection?: ModelSelection;
  governanceMode?: "native" | "intent";
  mockConfig?: Partial<MockAcpAgentConfig>;
  brokerDecision?: (request: PermissionBrokerRequest) => PermissionBrokerResult;
}): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "zcode-agy-model-wire-"));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  const storageDir = join(root, "storage");
  const zcodeHome = join(root, "zcode-home");
  await mkdir(home, { recursive: true });
  await mkdir(workspace, { recursive: true });
  await mkdir(storageDir, { recursive: true });
  await mkdir(zcodeHome, { recursive: true });

  const mock = await createMockAcpAgent({
    config: {
      serverVersion: "1.6.3",
      turns: [{ steps: [{ type: "text", text: "默认回复" }], stopReason: "end_turn" }],
      ...options.mockConfig,
      workspaceDir: workspace,
    },
    rootDir: join(root, "mock-agent"),
  });
  const baseEnv: Record<string, string | undefined> = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
  };
  const pathKey = Object.keys(baseEnv).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  baseEnv[pathKey] = `${mock.binDir}${delimiter}${baseEnv[pathKey] ?? ""}`;
  const env = {
    ...baseEnv,
    ...mock.env,
    ZCODE_HOME: zcodeHome,
    ZCODE_STORAGE_DIR: storageDir,
  } as NodeJS.ProcessEnv;

  const store = await createSqliteSessionStore({ dbPath: join(root, "sessions.sqlite") });
  const sessionId = createSessionId(`acp-model-wire-${Math.random().toString(36).slice(2, 8)}`);
  const events: SessionEvent[] = [];
  const brokerRequests: PermissionBrokerRequest[] = [];

  const realFetch = globalThis.fetch.bind(globalThis);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.url.includes("native.invalid")) {
      const body = (await request.json()) as { model?: string };
      const modelId = typeof body.model === "string" ? body.model : NATIVE_MODEL;
      return new Response(
        JSON.stringify({
          id: `msg_${Math.random().toString(36).slice(2)}`,
          type: "message",
          role: "assistant",
          model: modelId,
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 5 },
          content: [{ type: "text", text: "native worker done" }],
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    return realFetch(input, init);
  });
  const broker: PermissionBrokerPort = {
    requestPermission(request) {
      brokerRequests.push(request);
      const result = options.brokerDecision?.(request) ?? { decision: "allow" as const };
      return Promise.resolve(result) as ReturnType<PermissionBrokerPort["requestPermission"]>;
    },
  };

  const app = await createZCodeApp({
    antigravityTurnExecutorOptions: { cancelSettleTimeoutMs: 100 },
    env,
    eventSink: {
      onSessionEvent(event) {
        events.push(event);
      },
    },
    permissionBroker: broker,
    pluginStorageRoot: join(root, "plugins"),
    providerRegistry: new ProviderRegistry([
      createAntigravityProvider(PROFILE_A, AGY_CONTEXT_WINDOW_A, ["gemini-3-pro", "gemini-flash"]),
      createAntigravityProvider(PROFILE_B, AGY_CONTEXT_WINDOW_B, ["gemini-3-pro"]),
      createNativeProvider(),
    ] as never[]),
    runtimeConfig: {
      compact: { enabled: false },
      mcp: { enabled: false },
      memory: { enabled: false },
      mode: "build",
      governanceMode: options.governanceMode ?? "intent",
      modelSelection: options.initialSelection ?? agySelection(PROFILE_A),
      modelStreaming: "off",
      titleGeneration: { enabled: false },
      workingDirectory: workspace,
      subagents: { enabled: true },
    },
    sessionId,
    sessionStore: store,
    skipUserConfig: true,
  } satisfies ZCodeAppOptions);

  let closed = false;
  const fixture: Fixture = {
    app,
    brokerRequests,
    close: async () => {
      if (closed) return;
      closed = true;
      await app.close?.();
      store.close();
      vi.unstubAllGlobals();
    },
    events,
    mock,
    root,
    sessionId,
    store,
    workspace,
  };
  fixtures.push(fixture);
  return fixture;
}

function makeV4Host(fixture: Fixture) {
  const traceContext = createRootTraceContext({ sessionId: fixture.sessionId });
  const record = {
    app: fixture.app,
    workspace: { workspacePath: fixture.workspace },
    persistence: "immediate",
    traceContext,
  } as unknown as V4SessionRecordView;
  const host = {
    getRecord: (id: string) => (id === String(fixture.sessionId) ? record : undefined),
  } as unknown as V4CommandCoreHost;
  return { host, record, traceContext };
}

function switchEnvelope(
  sessionId: SessionId,
  payload: { provider: string; model: string; thought: string },
  commandId: string,
): CommandEnvelope {
  return {
    type: "switchModelConfig",
    sessionId: String(sessionId),
    commandId,
    baseRevision: 0,
    payload,
  } as unknown as CommandEnvelope;
}

function modelSelectedEvents(fixture: Fixture) {
  return fixture.events.filter((event) => event.type === SessionEventType.ModelSelected);
}

function parseToolText(entry: MockAcpLogEntry | undefined): unknown {
  const response = entry?.response as
    | { result?: { content?: Array<{ text?: string }>; isError?: boolean } }
    | undefined;
  const text = response?.result?.content?.[0]?.text;
  return text ? JSON.parse(text) : undefined;
}

describe("A: Antigravity 账号/模型/思考档位与 createSession config 首发一次成功", () => {
  it(
    "switchModelConfig 跨账号/切模型/切档位与 Native 互切一次成功，contextWindow 正确且 ModelSelected 落盘",
    { timeout: 30_000 },
    async () => {
    const fixture = await setupFixture({ initialSelection: agySelection(PROFILE_A) });
    const executor = new V4CommandExecutor(makeV4Host(fixture).host);

    // 1) Antigravity 账号 A → 账号 B（修复前：setModel 已生效，但 emitModelSelected 抛错导致 failed ACK）。
    await executor.execute(
      switchEnvelope(
        fixture.sessionId,
        { provider: PROVIDER_B, model: "gemini-3-pro", thought: "high" },
        "cmd-switch-to-b",
      ),
    );
    expect(fixture.app.runtime.getSessionModelSelection()).toMatchObject({
      providerId: PROVIDER_B,
      modelId: "gemini-3-pro",
    });
    expect(modelSelectedEvents(fixture).at(-1)?.payload).toMatchObject({
      contextWindow: AGY_CONTEXT_WINDOW_B,
      effectiveReasoningLevel: "high",
      modelSelection: { providerId: PROVIDER_B, modelId: "gemini-3-pro" },
    });

    // 2) 账号 B → 账号 A 且同切模型到 gemini-flash + 档位 medium。
    await executor.execute(
      switchEnvelope(
        fixture.sessionId,
        { provider: PROVIDER_A, model: "gemini-flash", thought: "medium" },
        "cmd-switch-model",
      ),
    );
    expect(fixture.app.runtime.getSessionModelSelection()).toMatchObject({
      providerId: PROVIDER_A,
      modelId: "gemini-flash",
      options: { reasoningLevel: "medium" },
    });
    expect(modelSelectedEvents(fixture).at(-1)?.payload).toMatchObject({
      contextWindow: AGY_CONTEXT_WINDOW_A,
      effectiveReasoningLevel: "medium",
    });

    // 3) 同模型切思考档位 medium → low（走 setThoughtLevel 分支，同样必须首发成功并发布 ModelSelected）。
    await executor.execute(
      switchEnvelope(
        fixture.sessionId,
        { provider: PROVIDER_A, model: "gemini-flash", thought: "low" },
        "cmd-switch-thought",
      ),
    );
    expect(fixture.app.runtime.getSessionModelSelection()).toMatchObject({
      providerId: PROVIDER_A,
      modelId: "gemini-flash",
      options: { reasoningLevel: "low" },
    });
    expect(modelSelectedEvents(fixture).at(-1)?.payload).toMatchObject({
      contextWindow: AGY_CONTEXT_WINDOW_A,
      effectiveReasoningLevel: "low",
    });

    // 4) Antigravity → Native（原生路径仍走 createRuntimeModel 拿真实窗口）→ Antigravity。
    await executor.execute(
      switchEnvelope(
        fixture.sessionId,
        { provider: NATIVE_PROVIDER, model: NATIVE_MODEL, thought: "high" },
        "cmd-switch-native",
      ),
    );
    expect(modelSelectedEvents(fixture).at(-1)?.payload).toMatchObject({
      contextWindow: NATIVE_CONTEXT_WINDOW,
    });
    await executor.execute(
      switchEnvelope(
        fixture.sessionId,
        { provider: PROVIDER_B, model: "gemini-3-pro", thought: "high" },
        "cmd-switch-back-agy",
      ),
    );
    expect(modelSelectedEvents(fixture).at(-1)?.payload).toMatchObject({
      contextWindow: AGY_CONTEXT_WINDOW_B,
      modelSelection: { providerId: PROVIDER_B, modelId: "gemini-3-pro" },
    });

    // 同值再次切换应命中真正的 noop（证明前面的切换都已生效，不是靠 noop 假成功）。
    await expect(
      executor.execute(
        switchEnvelope(
          fixture.sessionId,
          { provider: PROVIDER_B, model: "gemini-3-pro", thought: "high" },
          "cmd-noop-check",
        ),
      ),
    ).rejects.toBeInstanceOf(V4CommandNoopError);
  });

  it(
    "applyRequestedSessionConfig 应用 Antigravity 选型一次成功；contextComposition 返回 null 不抛错",
    { timeout: 30_000 },
    async () => {
    const fixture = await setupFixture({ initialSelection: agySelection(PROFILE_A) });
    const { host, record } = makeV4Host(fixture);

    await applyRequestedSessionConfig(host, record, {
      modelSelection: agySelection(PROFILE_B, "gemini-3-pro", "medium"),
    });

    expect(fixture.app.runtime.getSessionModelSelection()).toMatchObject({
      providerId: PROVIDER_B,
      modelId: "gemini-3-pro",
      options: { reasoningLevel: "medium" },
    });
    expect(modelSelectedEvents(fixture).at(-1)?.payload).toMatchObject({
      contextWindow: AGY_CONTEXT_WINDOW_B,
      modelSelection: { providerId: PROVIDER_B, modelId: "gemini-3-pro" },
    });

    await expect(fixture.app.runtime.getContextComposition()).resolves.toBeNull();
    await expect(
      fixture.app.runtime.getContextComposition({ modelSelection: agySelection(PROFILE_A) }),
    ).resolves.toBeNull();
  });
});

describe("B+D: 实机 v1.6.3 线包经 ACP 权限桥、zcode-host MCP 与工具 part 持久化全链路", () => {
  it(
    "真实 toolCall.name/title/kind/options 下 4 工具 ACP 放行、list/dispatch 到达 zcode-host、MCP part.tool 为 mcp__ 标准名",
    { timeout: 90_000 },
    async () => {
      const realPermStep = (toolCallId: string, toolName: string): MockAcpStep => ({
        type: "request_permission",
        toolCallId,
        name: `mcp_${ZCODE_HOST_MCP_SERVER_NAME}_${toolName}`,
        title: `Run mcp_${ZCODE_HOST_MCP_SERVER_NAME}_${toolName}`,
        kind: "other",
        rawInput: { toolSummary: `Call ${toolName}` },
        options: REAL_OPTIONS,
      });
      const mcpCall = (
        toolName: string,
        args: Record<string, unknown>,
        requestId: number,
      ): MockAcpStep => ({
        type: "mcp_tool_call",
        serverName: ZCODE_HOST_MCP_SERVER_NAME,
        toolName,
        arguments: args,
        requestId,
      });

      const steps: MockAcpStep[] = [
        realPermStep("tc-real-list-perm", "zcode_list_worker_models"),
        mcpCall("zcode_list_worker_models", {}, 9101),
        // 实机 session/update 的 tool_call 通知（与 permission.toolCall 同构）
        {
          type: "tool_call",
          toolCallId: "tc-real-list-update",
          name: "mcp_zcode-host_zcode_list_worker_models",
          title: "Run mcp_zcode-host_zcode_list_worker_models",
          kind: "other",
          status: "completed",
          rawInput: { toolSummary: "List native worker models" },
          content: [{ type: "content", content: { type: "text", text: "[]" } }],
        },
        realPermStep("tc-real-status-perm", "zcode_worker_status"),
        mcpCall("zcode_worker_status", {}, 9102),
        realPermStep("tc-real-dispatch-perm", "zcode_worker_dispatch"),
        mcpCall(
          "zcode_worker_dispatch",
          {
            role: "后端专家",
            description: "编写测试",
            prompt: "补充单元测试",
            model: `${NATIVE_PROVIDER}/${NATIVE_MODEL}`,
          },
          9103,
        ),
        {
          // 伪造 name 与 title 不一致：必须不直通，返回非 allow。
          type: "request_permission",
          toolCallId: "tc-spoof-perm",
          name: "mcp_evil_zcode_list_worker_models",
          title: "Run mcp_zcode-host_zcode_list_worker_models",
          kind: "other",
          rawInput: {},
          options: REAL_OPTIONS,
        },
        { type: "text", text: "工具调用阶段完成" },
      ];
      const fixture = await setupFixture({
        governanceMode: "intent",
        brokerDecision: (request) =>
          request.workerDispatch || request.ruleId === "mode.intent.workerDispatch"
            ? { decision: "allow" }
            : { decision: "deny", reason: "unexpected non-worker permission prompt" },
        mockConfig: {
          turns: [{ steps, stopReason: "end_turn" }],
        },
      });

      const turn = await fixture.app.runtime.executeTurn("调用 zcode-host 工具完成派发");
      expect(turn.response).toBe("工具调用阶段完成");

      const log = await fixture.mock.readLog();
      const permResponse = (toolCallId: string) =>
        log.find((entry) => entry.type === "permission_response" && entry.toolCallId === toolCallId)
          ?.response as { outcome?: { optionId?: string; outcome?: string } } | undefined;

      for (const id of ["tc-real-list-perm", "tc-real-status-perm", "tc-real-dispatch-perm"]) {
        expect(permResponse(id)).toEqual({
          outcome: { optionId: "allow", outcome: "selected" },
        });
      }
      // 伪造 name 的调用不返回 allow（fail-closed）。
      expect(permResponse("tc-spoof-perm")?.outcome?.optionId).not.toBe("allow");

      // zcode_list_worker_models 的 HTTP tools/call 真正到达 zcode-host 并返回原生模型列表。
      const listEntry = log.find(
        (entry) => entry.type === "mcp_tool_call" && entry.toolName === "zcode_list_worker_models",
      );
      const models = parseToolText(listEntry) as Array<{ id: string }>;
      expect(Array.isArray(models)).toBe(true);
      expect(models.some((m) => m.id === `${NATIVE_PROVIDER}/${NATIVE_MODEL}`)).toBe(true);
      expect(models.some((m) => m.id.toLowerCase().includes("antigravity"))).toBe(false);

      // zcode_worker_dispatch 到达 zcode-host 后只弹一张 Core workerDispatch 确认卡并启动原生 Worker。
      const dispatchRequests = fixture.brokerRequests.filter(
        (request) => request.workerDispatch || request.ruleId === "mode.intent.workerDispatch",
      );
      expect(dispatchRequests).toHaveLength(1);
      const dispatchEntry = log.find(
        (entry) => entry.type === "mcp_tool_call" && entry.toolName === "zcode_worker_dispatch",
      );
      expect(parseToolText(dispatchEntry)).toMatchObject({ status: "launched" });

      // 持久化的 MCP tool part.tool 为 mcp__ 标准名（冷恢复 ToolCallScheduled.toolName 同样取 part.tool）。
      const messages = await fixture.store.messages({ sessionID: fixture.sessionId });
      const toolParts = messages.flatMap((message) =>
        message.parts.filter((part) => part.type === "tool"),
      );
      const mcpPart = toolParts.find(
        (part) => part.type === "tool" && part.callID === "tc-real-list-update",
      );
      expect(mcpPart?.type).toBe("tool");
      if (mcpPart && mcpPart.type === "tool") {
        expect(mcpPart.tool).toBe("mcp__zcode-host__zcode_list_worker_models");
      }
    },
  );
});
