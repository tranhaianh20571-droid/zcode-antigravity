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
import {
  defaultHandoffHistoryStore,
  ZCODE_HOST_MCP_SERVER_NAME,
} from "@zcode/adapters/antigravity";
import {
  createSessionId,
  type ModelSelection,
  type PermissionBrokerPort,
  type PermissionBrokerRequest,
  type SessionEvent,
  type SessionId,
} from "@zcode/contracts";
import { createZCodeApp } from "../src/app/create-app.js";
import type { ZCodeApp, ZCodeAppOptions } from "../src/app/types.js";
import { collectSubagentChildSessionIds } from "../src/zcode-protocol/subagent-session-query.js";
import {
  createMockAcpAgent,
  type MockAcpAgent,
  type MockAcpAgentConfig,
  type MockAcpLogEntry,
  type MockAcpStep,
} from "./helpers/mock-acp-agent.js";

const PROFILE_ID = "acct-intent-worker";
const ACP_PROVIDER_ID = `antigravity-profile-${PROFILE_ID}`;
const ACP_MODEL_ID = "gemini-3-pro";
const NATIVE_PROVIDER = "native-a";
const NATIVE_MODEL_A = "claude-a";
const NATIVE_MODEL_B = "claude-b";

const ACP_SELECTION: ModelSelection = {
  providerId: ACP_PROVIDER_ID,
  modelId: ACP_MODEL_ID,
  options: { reasoningLevel: "high" },
};

const ACP_PERMISSION_OPTIONS = [
  { kind: "allow_once", name: "Allow once", optionId: "allow_once" },
  { kind: "allow_always", name: "Always", optionId: "allow_always" },
  { kind: "reject_once", name: "Reject", optionId: "reject_once" },
];

type SessionStore = Awaited<ReturnType<typeof createSqliteSessionStore>>;

interface Fixture {
  root: string;
  workspace: string;
  dbPath: string;
  mock: MockAcpAgent;
  store: SessionStore;
  app: ZCodeApp;
  sessionId: SessionId;
  events: SessionEvent[];
  brokerRequests: PermissionBrokerRequest[];
  nativeRequests: Array<Record<string, unknown>>;
  close(): Promise<void>;
}

const fixtures: Fixture[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  for (const fixture of fixtures.splice(0).reverse()) {
    try {
      defaultHandoffHistoryStore.clear(fixture.sessionId);
      await fixture.close();
    } catch {
      // best-effort teardown
    }
    await rm(fixture.root, { force: true, recursive: true }).catch(() => undefined);
  }
});

function modelProperties() {
  return new ModelPropertiesConfig({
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
  });
}

function createRegistry(): ProviderRegistry {
  const agy = {
    config: new ProviderConfig({
      access: new AntigravityProfileAccessConfig({
        authMethod: "oauth-personal",
        profileId: PROFILE_ID,
      }),
      api: new ProviderApiConfig({
        baseUrl: "https://antigravity.google/acp",
        type: "antigravity-acp",
      }),
      builtinModelIds: [ACP_MODEL_ID],
      enabled: true,
      label: "Antigravity",
      personalModelIds: [],
      visibility: "visible",
    }),
    models: [
      {
        config: new ModelConfig({
          enabled: true,
          optionSpecs: new ModelOptionSpecsConfig({
            maxOutputTokens: { map: '{"max_tokens":maxOutputTokens}', max: 65_536 },
            reasoningLevel: {
              map: '{"output_config":{"effort":reasoningLevel}}',
              values: ["low", "medium", "high"],
            },
          }),
          properties: modelProperties(),
          visibility: "visible",
        }),
        modelId: ACP_MODEL_ID,
      },
    ],
    providerId: ACP_PROVIDER_ID,
    providerName: "Antigravity",
  };
  const native = {
    config: new ProviderConfig({
      access: new ApiKeyAccessConfig({ apiKey: "native-fixture-key" }),
      api: new ProviderApiConfig({
        baseUrl: "https://native.invalid/v1",
        type: "anthropic-messages",
      }),
      builtinModelIds: [NATIVE_MODEL_A, NATIVE_MODEL_B],
      enabled: true,
      label: "Native A",
      personalModelIds: [],
      visibility: "visible",
    }),
    models: [NATIVE_MODEL_A, NATIVE_MODEL_B].map((modelId) => ({
      config: new ModelConfig({
        enabled: true,
        optionSpecs: new ModelOptionSpecsConfig({
          maxOutputTokens: { map: '{"max_tokens":maxOutputTokens}', max: 32_768 },
          reasoningLevel: { map: "{}", values: ["disabled", "low", "high"] },
        }),
        properties: modelProperties(),
        visibility: "visible",
      }),
      modelId,
    })),
    providerId: NATIVE_PROVIDER,
    providerName: "Native A",
  };
  return new ProviderRegistry([agy, native] as never[]);
}

function anthropicResponse(text: string, modelId: string) {
  return new Response(
    JSON.stringify({
      id: `msg_${Math.random().toString(36).slice(2)}`,
      model: modelId,
      role: "assistant",
      type: "message",
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 5 },
      content: [{ type: "text", text }],
    }),
    { headers: { "content-type": "application/json" } },
  );
}

function mcpRequestPermissionStep(toolCallId: string, toolName: string): MockAcpStep {
  return {
    type: "request_permission",
    toolCallId,
    title: `Run mcp_${ZCODE_HOST_MCP_SERVER_NAME}_${toolName}?`,
    kind: "other",
    rawInput: {},
    options: ACP_PERMISSION_OPTIONS,
  };
}

function mcpToolCallStep(
  toolName: string,
  args: Record<string, unknown>,
  requestId: number,
): MockAcpStep {
  return {
    type: "mcp_tool_call",
    serverName: ZCODE_HOST_MCP_SERVER_NAME,
    toolName,
    arguments: args,
    requestId,
  };
}

async function setupFixture(options: {
  mockConfig: Partial<MockAcpAgentConfig>;
  governanceMode?: "native" | "intent";
  brokerDecision?: (
    request: PermissionBrokerRequest,
    index: number,
  ) => { decision: "allow" | "deny"; reason?: string };
  nativeReply?: (body: Record<string, unknown>, index: number) => string;
  sessionId?: SessionId;
  reuseRoot?: string;
}): Promise<Fixture> {
  const root = options.reuseRoot ?? (await mkdtemp(join(tmpdir(), "zcode-agy-intent-worker-")));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  const storageDir = join(root, "storage");
  const zcodeHome = join(root, "zcode-home");
  const dbPath = join(root, "sessions.sqlite");
  await mkdir(home, { recursive: true });
  await mkdir(workspace, { recursive: true });
  await mkdir(storageDir, { recursive: true });
  await mkdir(zcodeHome, { recursive: true });

  const mock = await createMockAcpAgent({
    config: {
      serverVersion: "1.5.30",
      turns: [{ steps: [{ text: "默认回复", type: "text" }], stopReason: "end_turn" }],
      ...options.mockConfig,
      workspaceDir: workspace,
    },
    rootDir: join(root, `mock-agent-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`),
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

  const store = await createSqliteSessionStore({ dbPath });
  const sessionId =
    options.sessionId ?? createSessionId(`acp-intent-${Math.random().toString(36).slice(2, 8)}`);
  const events: SessionEvent[] = [];
  const brokerRequests: PermissionBrokerRequest[] = [];
  const nativeRequests: Array<Record<string, unknown>> = [];
  const realFetch = globalThis.fetch.bind(globalThis);

  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.url.includes("native.invalid")) {
      const body = (await request.json()) as Record<string, unknown>;
      nativeRequests.push(body);
      const index = nativeRequests.length;
      const modelId = typeof body.model === "string" ? body.model : NATIVE_MODEL_A;
      const text = options.nativeReply?.(body, index) ?? `NATIVE_WORKER_DEFAULT_REPORT_${index}`;
      return anthropicResponse(text, modelId);
    }
    return realFetch(input, init);
  });

  const broker: PermissionBrokerPort = {
    requestPermission(request) {
      brokerRequests.push(request);
      const decision = options.brokerDecision?.(request, brokerRequests.length) ?? {
        decision: "allow" as const,
      };
      const result = {
        decision: decision.decision,
        ...(decision.reason ? { reason: decision.reason } : {}),
      };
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
    pluginStorageRoot: join(root, `plugins-${Math.random().toString(36).slice(2, 7)}`),
    providerRegistry: createRegistry(),
    runtimeConfig: {
      compact: { enabled: false },
      mcp: { enabled: false },
      memory: { enabled: false },
      mode: "yolo",
      governanceMode: options.governanceMode ?? "intent",
      modelSelection: ACP_SELECTION,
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
    dbPath,
    events,
    mock,
    nativeRequests,
    root,
    sessionId,
    store,
    workspace,
  };
  fixtures.push(fixture);
  return fixture;
}

function logEntries(log: readonly MockAcpLogEntry[], type: string) {
  return log.filter((entry) => entry.type === type);
}

function parseToolTextFromMcpLog(entry: MockAcpLogEntry | undefined): unknown {
  const response = entry?.response as
    | { result?: { content?: Array<{ text?: string }> } }
    | undefined;
  const text = response?.result?.content?.[0]?.text;
  return text ? JSON.parse(text) : undefined;
}

async function waitFor(
  condition: () => Promise<boolean> | boolean,
  label: string,
  timeoutMs = 25_000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await condition()) return;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

describe("Antigravity Intent worker dispatch via zcode-host (Ticket 02 integration)", () => {
  it(
    "dispatches a native worker with one Core confirmation card, ACP zero extra prompts, and event-driven bounded [Subagent hand-back] wake-up",
    { timeout: 60000 },
    async () => {
      const reportToken = "WORKER_REPORT_TOKEN_991";
      const fixture = await setupFixture({
        nativeReply: () => `${reportToken} 已完成登录卡片改造，单测通过。`,
        mockConfig: {
          turns: [
            {
              steps: [
                mcpRequestPermissionStep("perm-list-models", "zcode_list_worker_models"),
                mcpToolCallStep("zcode_list_worker_models", {}, 101),
                mcpRequestPermissionStep("perm-worker-status", "zcode_worker_status"),
                mcpToolCallStep("zcode_worker_status", {}, 102),
                mcpRequestPermissionStep("perm-mcp-dispatch", "zcode_worker_dispatch"),
                mcpToolCallStep(
                  "zcode_worker_dispatch",
                  {
                    role: "前端视觉精修专家",
                    role_prompt: "ROLE_PROMPT_MARK_你是资深设计系统与可访问性专家。",
                    description: "精修登录卡片",
                    prompt: "修改登录卡片样式并运行测试",
                    acceptance_criteria: "ACCEPT_MARK_对比度通过WCAG_AA",
                    model: "native-a/claude-a",
                  },
                  103,
                ),
                { type: "text", text: "已派发执行层 Worker，完成后自动唤醒。" },
              ],
              stopReason: "end_turn",
            },
            {
              steps: [{ text: "已收到执行层报告并完成总结。", type: "text" }],
              stopReason: "end_turn",
            },
          ],
        },
      });

      const first = await fixture.app.runtime.executeTurn("请派发一个 Worker 完成登录卡片改造");
      expect(first.response).toBe("已派发执行层 Worker，完成后自动唤醒。");

      // 等事件驱动唤醒自动完成（测试侧只断言条件，不向模型做轮询）。
      await waitFor(async () => {
        const log = await fixture.mock.readLog();
        return (
          logEntries(log, "prompt").length >= 2 && logEntries(log, "prompt_response").length >= 2
        );
      }, "background worker completion wakes Antigravity");
      // 等 Core 收口续轮持久化
      await waitFor(async () => {
        const messages = await fixture.store.messages({ sessionID: fixture.sessionId });
        return JSON.stringify(messages).includes("已收到执行层报告并完成总结。");
      }, "wake-up assistant message persisted");

      // 1) 整个流程 broker 只收到 1 次确认：Core 的 Intent Worker 派发确认卡。
      expect(fixture.brokerRequests).toHaveLength(1);
      const dispatchRequest = fixture.brokerRequests[0]!;
      expect(dispatchRequest).toMatchObject({
        toolName: "Agent",
        ruleId: "mode.intent.workerDispatch",
        reasonCode: "intentWorkerDispatch",
        approvalMode: "user-once",
        optionsPolicy: "worker-dispatch-turn-allow",
      });
      expect(dispatchRequest.workerDispatch).toMatchObject({
        action: "dispatch",
        agentType: "worker",
        role: "前端视觉精修专家",
        description: "精修登录卡片",
      });
      expect(dispatchRequest.workerDispatch?.resolvedModelLabel).toContain(NATIVE_MODEL_A);

      const log = await fixture.mock.readLog();
      // 2) ACP 侧 3 个权限请求（两个只读 + dispatch）全部直接 allow_once，不经过 UI broker。
      const permissionResponses = logEntries(log, "permission_response");
      expect(permissionResponses.map((e) => e.toolCallId)).toEqual([
        "perm-list-models",
        "perm-worker-status",
        "perm-mcp-dispatch",
      ]);
      for (const entry of permissionResponses) {
        expect((entry.response as { outcome?: { optionId?: string } })?.outcome?.optionId).toBe(
          "allow_once",
        );
      }

      // 3) zcode_list_worker_models 过滤 antigravity-acp、精简形状、<=2KB；dispatch 立即返回 launched。
      const mcpCalls = logEntries(log, "mcp_tool_call");
      const modelsPayload = parseToolTextFromMcpLog(
        mcpCalls.find((e) => e.toolName === "zcode_list_worker_models"),
      ) as Array<{ id: string; name: string; reasoningLevels: string[]; isDefaultWorker: boolean }>;
      expect(Array.isArray(modelsPayload)).toBe(true);
      expect(modelsPayload.map((m) => m.id)).toEqual(
        expect.arrayContaining([
          `${NATIVE_PROVIDER}/${NATIVE_MODEL_A}`,
          `${NATIVE_PROVIDER}/${NATIVE_MODEL_B}`,
        ]),
      );
      expect(modelsPayload.some((m) => m.id.includes("antigravity"))).toBe(false);
      expect(Buffer.byteLength(JSON.stringify(modelsPayload), "utf8")).toBeLessThanOrEqual(2048);

      const launched = parseToolTextFromMcpLog(
        mcpCalls.find((e) => e.toolName === "zcode_worker_dispatch"),
      ) as { status: string; agentId: string; role: string; model: string };
      expect(launched).toMatchObject({ status: "launched", role: "前端视觉精修专家" });
      expect(launched.agentId).toBeTruthy();

      // 4) 原生 worker 真正在 native-a/claude-a 上启动执行，收到 role_prompt 与 acceptance_criteria。
      await waitFor(() => fixture.nativeRequests.length >= 1, "native worker model request");
      const workerBody = fixture.nativeRequests[0]!;
      expect(workerBody.model).toBe(NATIVE_MODEL_A);
      const workerBodyJson = JSON.stringify(workerBody);
      expect(workerBodyJson).toContain("ROLE_PROMPT_MARK");
      expect(workerBodyJson).toContain("ACCEPT_MARK");
      expect(workerBodyJson).toContain("修改登录卡片样式");

      // 5) 侧边栏子代理目录无需特判即可索引该 Worker（tool:"Agent" part + 结构化 facts + 同 parentToolCallId 事件）。
      const messages = await fixture.store.messages({ sessionID: fixture.sessionId });
      const sessionInfo = (await fixture.store.getSession(fixture.sessionId))!;
      const childSessionIds = collectSubagentChildSessionIds(sessionInfo, messages, fixture.events);
      expect(childSessionIds.length).toBeGreaterThan(0);
      const toolPartFound = messages.some((m) =>
        m.parts.some(
          (p) =>
            p.type === "tool" &&
            p.tool === "Agent" &&
            (p.metadata as { agentId?: string } | undefined)?.agentId === launched.agentId,
        ),
      );
      expect(toolPartFound).toBe(true);

      // 6) 唤醒轮发给 Antigravity 的 prompt 是 [Subagent hand-back] 框架（<=8KB），不含 <task-notification> 包装，
      //    且落库规范 <task-notification> 历史保持原文不变；没有并发 steer_prompt。
      const prompts = logEntries(log, "prompt");
      expect(prompts).toHaveLength(2);
      expect(logEntries(log, "steer_prompt")).toHaveLength(0);
      const wakePromptBlocks =
        (prompts[1]!.params as { prompt?: Array<{ text?: string }> }).prompt ?? [];
      const wakePromptText = wakePromptBlocks.map((b) => b.text ?? "").join("\n");
      expect(wakePromptText).toContain("[Subagent hand-back]");
      expect(wakePromptText).toContain(reportToken);
      expect(wakePromptText).not.toContain("<task-notification>");
      expect(Buffer.byteLength(wakePromptText, "utf8")).toBeLessThanOrEqual(8192);

      const canonicalTexts = messages
        .flatMap((m) => m.parts)
        .filter((p) => p.type === "text")
        .map((p) => (p.type === "text" ? p.text : ""))
        .join("\n");
      expect(canonicalTexts).toContain("<task-notification>");
      expect(canonicalTexts).toContain(`<task-id>${launched.agentId}</task-id>`);

      // 唤醒本身没有触发额外权限弹窗（brokerRequests 仍为 1）。
      expect(fixture.brokerRequests).toHaveLength(1);
    },
  );

  it(
    "caps huge multi-megabyte worker report to <= 8 KB on external wake while keeping canonical notification intact",
    { timeout: 60000 },
    async () => {
      const longLine = "性能优化结论段落🚀含多字节字符\n";
      const hugeReport = `HUGE_REPORT_HEAD\n${longLine.repeat(5000)}HUGE_REPORT_TAIL`;
      const fixture = await setupFixture({
        nativeReply: () => hugeReport,
        mockConfig: {
          turns: [
            {
              steps: [
                mcpToolCallStep(
                  "zcode_worker_dispatch",
                  {
                    role: "后端性能专家",
                    description: "性能剖析",
                    prompt: "做性能剖析",
                    model: "native-a/claude-b",
                  },
                  201,
                ),
                { type: "text", text: "已派发性能 Worker。", type: "text" },
              ],
              stopReason: "end_turn",
            },
            { steps: [{ text: "已完成性能结论汇总。", type: "text" }], stopReason: "end_turn" },
          ],
        },
      });

      await fixture.app.runtime.executeTurn("用模型B派一个性能 Worker");
      await waitFor(async () => {
        const log = await fixture.mock.readLog();
        return logEntries(log, "prompt_response").length >= 2;
      }, "second ACP prompt response for huge worker report");
      // 等续轮 assistant 文本落库收口
      await waitFor(async () => {
        const msgs = await fixture.store.messages({ sessionID: fixture.sessionId });
        return JSON.stringify(msgs).includes("已完成性能结论汇总。");
      }, "huge report wake-up assistant persisted");

      expect(fixture.brokerRequests).toHaveLength(1);
      expect(fixture.brokerRequests[0]?.workerDispatch?.resolvedModelLabel).toContain(
        NATIVE_MODEL_B,
      );

      const log = await fixture.mock.readLog();
      const prompts = logEntries(log, "prompt");
      const wakeText = ((prompts[1]?.params as { prompt?: Array<{ text?: string }> }).prompt ?? [])
        .map((b) => b.text ?? "")
        .join("\n");
      expect(Buffer.byteLength(wakeText, "utf8")).toBeLessThanOrEqual(8192);
      expect(wakeText).toContain("[Subagent hand-back]");
      expect(wakeText).toContain("HUGE_REPORT_HEAD");
      expect(wakeText).not.toContain("HUGE_REPORT_TAIL");
      expect(wakeText).not.toContain("�");

      // 持久化规范通知未被按 8KB 截断（仍包含规范 XML 与完整内容尾部）。
      const messages = await fixture.store.messages({ sessionID: fixture.sessionId });
      const allText = messages
        .flatMap((m) => m.parts)
        .filter((p) => p.type === "text")
        .map((p) => (p.type === "text" ? p.text : ""))
        .join("\n");
      expect(allText).toContain("<task-notification>");
      expect(allText).toContain("HUGE_REPORT_TAIL");
    },
  );

  it(
    "Native mode returns explanation without prompting or launching; Intent denial also skips launch and wake-up",
    { timeout: 60000 },
    async () => {
      // A) Native 治理模式：直接返回说明，不弹窗、不启动。
      const nativeFixture = await setupFixture({
        governanceMode: "native",
        mockConfig: {
          turns: [
            {
              steps: [
                mcpToolCallStep(
                  "zcode_worker_dispatch",
                  {
                    role: "执行者",
                    description: "改代码",
                    prompt: "改代码",
                    model: "native-a/claude-a",
                  },
                  301,
                ),
                { type: "text", text: "Native 模式说明完成。", type: "text" },
              ],
              stopReason: "end_turn",
            },
          ],
        },
      });
      await nativeFixture.app.runtime.executeTurn("在 Native 下调 dispatch");
      const nativeLog = await nativeFixture.mock.readLog();
      const nativeResult = parseToolTextFromMcpLog(
        logEntries(nativeLog, "mcp_tool_call").find((e) => e.toolName === "zcode_worker_dispatch"),
      ) as { status: string; message: string };
      expect(nativeResult.status).toBe("unavailable");
      expect(nativeResult.message).toMatch(/Intent/i);
      expect(nativeFixture.brokerRequests).toHaveLength(0);
      expect(nativeFixture.nativeRequests).toHaveLength(0);

      await nativeFixture.close();
      vi.unstubAllGlobals();

      // B) Intent 下用户在确认卡点拒绝：不启动 worker、不触发自动唤醒。
      const deniedFixture = await setupFixture({
        governanceMode: "intent",
        brokerDecision: () => ({ decision: "deny", reason: "用户拒绝了该 Worker" }),
        mockConfig: {
          turns: [
            {
              steps: [
                mcpRequestPermissionStep("perm-deny-dispatch", "zcode_worker_dispatch"),
                mcpToolCallStep(
                  "zcode_worker_dispatch",
                  {
                    role: "执行者",
                    description: "改代码",
                    prompt: "改代码",
                    model: "native-a/claude-a",
                  },
                  302,
                ),
                { type: "text", text: "Worker 派发被拒绝。", type: "text" },
              ],
              stopReason: "end_turn",
            },
            { steps: [{ text: "不应出现的唤醒轮", type: "text" }], stopReason: "end_turn" },
          ],
        },
      });
      await deniedFixture.app.runtime.executeTurn("派发但拒绝");
      await new Promise((r) => setTimeout(r, 600));
      expect(deniedFixture.brokerRequests).toHaveLength(1);
      expect(deniedFixture.brokerRequests[0]).toMatchObject({
        ruleId: "mode.intent.workerDispatch",
        approvalMode: "user-once",
      });
      expect(deniedFixture.nativeRequests).toHaveLength(0);
      const deniedLog = await deniedFixture.mock.readLog();
      expect(logEntries(deniedLog, "prompt")).toHaveLength(1);
      const deniedResult = parseToolTextFromMcpLog(
        logEntries(deniedLog, "mcp_tool_call").find((e) => e.toolName === "zcode_worker_dispatch"),
      ) as { status: string };
      expect(deniedResult.status).toBe("denied");
    },
  );

  it(
    "session/resume after cold runtime reopen reuses persisted systemPrompt.append byte-for-byte in Intent",
    { timeout: 60000 },
    async () => {
      const sessionId = createSessionId("acp-intent-resume-append");
      const first = await setupFixture({
        sessionId,
        mockConfig: {
          serverVersion: "1.5.30",
          turns: [{ steps: [{ text: "first reply", type: "text" }], stopReason: "end_turn" }],
        },
      });
      const rootDir = first.root;
      await first.app.runtime.executeTurn("Intent 第一轮");
      const log1 = await first.mock.readLog();
      const sessionNew = logEntries(log1, "session_new").at(-1);
      const appendFirst = (
        ((sessionNew?.params as Record<string, unknown>)._meta as Record<string, unknown>)
          .antigravity as { systemPrompt?: { append?: string } }
      )?.systemPrompt?.append;
      expect(appendFirst).toBeTruthy();
      expect(appendFirst).toContain("zcode_worker_dispatch");
      expect(appendFirst).toContain("Do not modify project files directly");
      expect(appendFirst).not.toContain(`${NATIVE_PROVIDER}/${NATIVE_MODEL_A}`);

      // 关掉第一个 app 与 store，重新在相同 dbPath/sessionId 上冷启动新 runtime 触发 session/resume。
      await first.close();
      vi.unstubAllGlobals();
      const reopened = await setupFixture({
        reuseRoot: rootDir,
        sessionId,
        mockConfig: {
          serverVersion: "1.5.30",
          turns: [{ steps: [{ text: "second reply", type: "text" }], stopReason: "end_turn" }],
        },
      });
      const second = await reopened.app.runtime.executeTurn("Intent 冷恢复第二轮");
      expect(second.response).toBe("second reply");

      const log2 = await reopened.mock.readLog();
      const sessionResume = logEntries(log2, "session_resume").at(-1);
      expect(sessionResume).toBeTruthy();
      const resumeParams = sessionResume!.params as Record<string, unknown>;
      const appendResumed = (
        (resumeParams._meta as Record<string, unknown>).antigravity as {
          systemPrompt?: { append?: string };
        }
      )?.systemPrompt?.append;
      expect(appendResumed).toBe(appendFirst);
      expect(
        Buffer.compare(
          Buffer.from(appendResumed ?? "", "utf8"),
          Buffer.from(appendFirst ?? "", "utf8"),
        ),
      ).toBe(0);
      expect(resumeParams.sessionId).toBeTruthy();
    },
  );
});
