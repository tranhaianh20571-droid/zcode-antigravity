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
  estimateHandoffTokens,
  HANDOFF_DEFAULT_MAX_BYTES,
  HANDOFF_DEFAULT_MAX_TOKENS,
} from "@zcode/adapters/antigravity";
import {
  CoreErrorType,
  SESSION_ENTRY_ANTIGRAVITY_SESSION_BINDINGS,
  createPartId,
  createRootTraceContext,
  createSessionId,
  isCoreError,
  type ModelSelection,
  type SessionEvent,
} from "@zcode/contracts";
import { createZCodeApp } from "../src/app/create-app.js";
import type { ZCodeApp, ZCodeAppOptions } from "../src/app/types.js";
import {
  createMockAcpAgent,
  type MockAcpAgent,
  type MockAcpAgentConfig,
  type MockAcpStep,
} from "./helpers/mock-acp-agent.js";

const PROFILE_A = "acct-a";
const PROFILE_B = "acct-b";
const PROVIDER_A = `antigravity-profile-${PROFILE_A}`;
const PROVIDER_B = `antigravity-profile-${PROFILE_B}`;
const NATIVE_PROVIDER = "native-test";
const NATIVE_MODEL = "claude-test";

function agySelection(
  profileId = PROFILE_A,
  modelId = "gemini-3-pro",
  reasoningLevel = "high",
): ModelSelection {
  return {
    providerId: `antigravity-profile-${profileId}`,
    modelId,
    options: { reasoningLevel },
  };
}

const NATIVE_SELECTION: ModelSelection = {
  providerId: NATIVE_PROVIDER,
  modelId: NATIVE_MODEL,
  options: { reasoningLevel: "disabled" },
};

interface NativeRequestBody {
  messages: Array<{ role: string; content: unknown }>;
  [key: string]: unknown;
}

interface TestFixture {
  root: string;
  workspace: string;
  mock: MockAcpAgent;
  store: Awaited<ReturnType<typeof createSqliteSessionStore>>;
  app: ZCodeApp;
  sessionId: ReturnType<typeof createSessionId>;
  nativeRequests: NativeRequestBody[];
  events: SessionEvent[];
  close(): Promise<void>;
}

const fixtures: TestFixture[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  for (const fixture of fixtures.splice(0)) {
    try {
      defaultHandoffHistoryStore.clear(fixture.sessionId);
      fixture.events.length = 0;
      fixture.nativeRequests.length = 0;
      await fixture.close();
    } catch {
      // cleanup continues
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
    properties: modelProperties(),
    visibility: "visible",
  });
}

function createNativeModelConfig() {
  return new ModelConfig({
    enabled: true,
    optionSpecs: new ModelOptionSpecsConfig({
      maxOutputTokens: { map: '{"max_tokens":maxOutputTokens}', max: 32_768 },
      reasoningLevel: { map: "{}", values: ["disabled"] },
    }),
    properties: modelProperties(),
    visibility: "visible",
  });
}

function createAntigravityProvider(profileId: string, modelIds: readonly string[]) {
  const providerId = `antigravity-profile-${profileId}`;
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
      config: createAntigravityModelConfig(),
      modelId,
    })),
    providerId,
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
      label: "Native Test",
      personalModelIds: [],
      visibility: "visible",
    }),
    models: [{ config: createNativeModelConfig(), modelId: NATIVE_MODEL }],
    providerId: NATIVE_PROVIDER,
    providerName: "Native Test",
  };
}

function createRegistry(options?: { includeNative?: boolean; includeB?: boolean }): ProviderRegistry {
  const providers: unknown[] = [
    createAntigravityProvider(PROFILE_A, ["gemini-3-pro", "gemini-flash", "gemini-broken"]),
  ];
  if (options?.includeB !== false) {
    providers.push(
      createAntigravityProvider(PROFILE_B, ["gemini-3-pro", "gemini-flash", "gemini-broken"]),
    );
  }
  if (options?.includeNative !== false) {
    providers.push(createNativeProvider());
  }
  return new ProviderRegistry(providers as never[]);
}

function anthropicResponse(text: string, extraContent: Array<Record<string, unknown>> = []) {
  return new Response(
    JSON.stringify({
      id: `msg_native_${Math.random().toString(36).slice(2)}`,
      model: NATIVE_MODEL,
      role: "assistant",
      type: "message",
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 5 },
      content: [...extraContent, { type: "text", text }],
    }),
    { headers: { "content-type": "application/json" } },
  );
}

function textTurn(text: string, thought = "AGY_SECRET_THOUGHT"): { steps: MockAcpStep[] } {
  return {
    steps: [
      { text: thought, type: "thought" },
      { text, type: "text" },
    ],
  };
}

async function setupFixture(options: {
  mockConfig?: MockAcpAgentConfig;
  initialSelection?: ModelSelection;
  includeNative?: boolean;
  includeB?: boolean;
  nativeReply?: (body: NativeRequestBody, index: number) => string;
}): Promise<TestFixture> {
  const root = await mkdtemp(join(tmpdir(), "zcode-antigravity-switch-"));
  const workspace = join(root, "workspace");
  const storageDir = join(root, "storage");
  const zcodeHome = join(root, "zcode-home");
  const dbPath = join(root, "sessions.sqlite");
  await mkdir(workspace, { recursive: true });
  await mkdir(storageDir, { recursive: true });
  await mkdir(zcodeHome, { recursive: true });
  const mock = await createMockAcpAgent({
    config: {
      turns: [textTurn("AGY reply")],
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
  const store = await createSqliteSessionStore({ dbPath });
  const events: SessionEvent[] = [];
  const nativeRequests: NativeRequestBody[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (!request.url.includes("native.invalid")) {
      throw new Error(`Unexpected network request in offline fixture: ${request.url}`);
    }
    const body = (await request.json()) as NativeRequestBody;
    nativeRequests.push(body);
    const index = nativeRequests.length;
    const text = options.nativeReply?.(body, index) ?? `Native reply ${index}`;
    return anthropicResponse(text);
  });
  const sessionId = createSessionId("acp-switch-e2e");
  const app = await createZCodeApp({
    antigravityTurnExecutorOptions: { cancelSettleTimeoutMs: 100 },
    env,
    eventSink: { onSessionEvent(event) { events.push(event); } },
    pluginStorageRoot: join(root, "plugins"),
    providerRegistry: createRegistry({
      includeNative: options.includeNative,
      includeB: options.includeB,
    }),
    runtimeConfig: {
      compact: { enabled: true },
      mcp: { enabled: false },
      memory: { enabled: false },
      mode: "build",
      modelSelection: options.initialSelection ?? agySelection(),
      modelStreaming: "off",
      titleGeneration: { enabled: false },
      workingDirectory: workspace,
    },
    sessionId,
    sessionStore: store,
    skipUserConfig: true,
  } satisfies ZCodeAppOptions);
  let closed = false;
  const fixture: TestFixture = {
    app,
    close: async () => {
      if (closed) return;
      closed = true;
      await app.close?.();
      store.close();
    },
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

async function readPromptTexts(mock: MockAcpAgent): Promise<string[]> {
  const log = await mock.readLog();
  return log
    .filter((entry) => entry.type === "prompt")
    .map((entry) => {
      const params = entry.params as { prompt?: Array<{ text?: string }> } | undefined;
      return params?.prompt?.[0]?.text ?? "";
    });
}

async function readBindings(fixture: TestFixture): Promise<Record<string, unknown>> {
  const entries = await fixture.store.sessionEntries({
    sessionID: fixture.sessionId,
    type: SESSION_ENTRY_ANTIGRAVITY_SESSION_BINDINGS,
  });
  const latest = entries.at(-1)?.data as
    | { bindings?: Record<string, unknown> }
    | undefined;
  return latest?.bindings ?? {};
}

async function userMessageIdByText(fixture: TestFixture, text: string): Promise<string> {
  const messages = await fixture.store.messages({ sessionID: fixture.sessionId });
  for (const message of messages) {
    if (message.info.role !== "user") continue;
    const content = message.parts
      .filter((part) => part.type === "text")
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("\n");
    if (content.includes(text)) return String(message.info.id);
  }
  throw new Error(`user message containing ${text} not found`);
}

describe("Antigravity seamless model switch, handoff and anti-pollution (Ticket 03)", () => {
  it(
    "same-account model/thought_level switch stays in place; failed switch preserves live session",
    { timeout: 60000 },
    async () => {
      const fixture = await setupFixture({
        mockConfig: {
          failConfigOptionValue: "gemini-broken",
          setConfigOptionErrorMessage: "model switch rejected by server",
          turns: [textTurn("AGY reply")],
        },
      });
      await fixture.app.runtime.executeTurn("first");
      let log = await fixture.mock.readLog();
      const firstSessionNew = log.find((entry) => entry.type === "session_new");
      const firstSessionId = firstSessionNew?.sessionId as string;
      const firstPid = log.find((entry) => entry.type === "process_start")?.pid;
      expect(log.filter((entry) => entry.type === "session_new")).toHaveLength(1);
      expect(log.filter((entry) => entry.type === "process_start")).toHaveLength(1);
      expect(
        log
          .filter((entry) => entry.type === "set_config_option")
          .map((entry) => entry.params),
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ configId: "model", value: "gemini-3-pro" }),
          expect.objectContaining({ configId: "thought_level", value: "high" }),
        ]),
      );

      fixture.app.runtime.setSessionModelSelection(
        agySelection(PROFILE_A, "gemini-flash", "medium"),
      );
      const second = await fixture.app.runtime.executeTurn("second");
      expect(second.response).toBe("AGY reply");
      log = await fixture.mock.readLog();
      expect(log.filter((entry) => entry.type === "process_start")).toHaveLength(1);
      expect(log.filter((entry) => entry.type === "session_new")).toHaveLength(1);
      expect(log.find((entry) => entry.type === "process_start")?.pid).toBe(firstPid);
      expect(
        log
          .filter((entry) => entry.type === "set_config_option")
          .map((entry) => entry.params),
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            configId: "model",
            sessionId: firstSessionId,
            value: "gemini-flash",
          }),
          expect.objectContaining({
            configId: "thought_level",
            sessionId: firstSessionId,
            value: "medium",
          }),
        ]),
      );
      expect(log.filter((entry) => entry.type === "prompt").at(-1)?.params).toMatchObject({
        sessionId: firstSessionId,
      });

      fixture.app.runtime.setSessionModelSelection(
        agySelection(PROFILE_A, "gemini-broken", "medium"),
      );
      await expect(fixture.app.runtime.executeTurn("failed switch")).rejects.toThrow(
        /model switch rejected by server/,
      );
      const failedLog = await fixture.mock.readLog();
      expect(failedLog.filter((entry) => entry.type === "process_start")).toHaveLength(1);
      expect(failedLog.filter((entry) => entry.type === "session_new")).toHaveLength(1);
      expect(failedLog.some((entry) => entry.type === "set_config_option_error")).toBe(true);

      fixture.app.runtime.setSessionModelSelection(
        agySelection(PROFILE_A, "gemini-flash", "medium"),
      );
      const recovered = await fixture.app.runtime.executeTurn("after failed switch");
      expect(recovered.response).toBe("AGY reply");
      const recoveredLog = await fixture.mock.readLog();
      expect(recoveredLog.filter((entry) => entry.type === "process_start")).toHaveLength(1);
      expect(recoveredLog.filter((entry) => entry.type === "session_new")).toHaveLength(1);
      expect(recoveredLog.filter((entry) => entry.type === "prompt")).toHaveLength(3);
      expect(recoveredLog.filter((entry) => entry.type === "prompt").at(-1)?.params).toMatchObject({
        sessionId: firstSessionId,
      });
    },
  );

  it(
    "Native → AGY full budgeted handoff → Native clean reasoning strip → Original AGY resumes with delta only",
    { timeout: 120000 },
    async () => {
      const fixture = await setupFixture({
        initialSelection: NATIVE_SELECTION,
        mockConfig: {
          turns: [
            {
              steps: [
                { text: "AGY_SECRET_THOUGHT", type: "thought" },
                { text: "AGY first reply", type: "text" },
              ],
            },
          ],
        },
      });
      // 构建足够长的原生会话历史触发预算截断（16K tokens / 64KB），并携带斜杠命令文本。
      await fixture.app.runtime.executeTurn("Initial goal: keep the workspace healthy");
      for (let index = 1; index <= 16; index += 1) {
        await fixture.app.runtime.executeTurn(
          `Native detail ${index}: ${"x".repeat(4300)} /help /compact mention`,
        );
      }
      // 在规范历史中放入一条原生 reasoning，验证 Handoff 丢弃全部原始思维链。
      const nativeMessages = await fixture.store.messages({ sessionID: fixture.sessionId });
      const firstNativeAssistant = nativeMessages.find((message) => message.info.role === "assistant");
      expect(firstNativeAssistant).toBeTruthy();
      await fixture.store.savePart({
        id: createPartId("seeded-native-reasoning"),
        messageID: firstNativeAssistant!.info.id,
        metadata: { anthropic: { signature: "native-sig" } },
        sessionID: fixture.sessionId,
        text: "LEAKED_NATIVE_REASONING_SECRET",
        time: { end: 1, start: 1 },
        type: "reasoning",
      });

      // Native → AGY：首次切换构建完整预算 Handoff 注入新 ACP 会话。
      fixture.app.runtime.setSessionModelSelection(agySelection());
      const firstAgy = await fixture.app.runtime.executeTurn("Continue in Antigravity now");
      expect(firstAgy.response).toBe("AGY first reply");
      let log = await fixture.mock.readLog();
      const sessionNews = log.filter((entry) => entry.type === "session_new");
      expect(sessionNews).toHaveLength(1);
      const originalAcpSessionId = sessionNews[0]?.sessionId as string;
      let prompts = await readPromptTexts(fixture.mock);
      expect(prompts).toHaveLength(1);
      const fullPrompt = prompts[0]!;
      expect(fullPrompt).toContain("[Historical handoff context]");
      expect(fullPrompt).toContain("[Historical user]");
      expect(fullPrompt).toContain("[Historical assistant]");
      expect(fullPrompt).toContain("Initial goal: keep the workspace healthy");
      expect(fullPrompt).toContain("Omitted entry IDs (");
      expect(fullPrompt).toContain("Use the read-only handoff history lookup");
      expect(fullPrompt).toContain("/\u2060help");
      expect(fullPrompt).toContain("/\u2060compact");
      expect(fullPrompt).toContain("Continue in Antigravity now");
      expect(fullPrompt).not.toContain("LEAKED_NATIVE_REASONING_SECRET");
      expect(fullPrompt).not.toContain("NATIVE_RAW_THINKING_SECRET");
      expect(Buffer.byteLength(fullPrompt, "utf8")).toBeLessThanOrEqual(HANDOFF_DEFAULT_MAX_BYTES);
      expect(estimateHandoffTokens(fullPrompt)).toBeLessThanOrEqual(HANDOFF_DEFAULT_MAX_TOKENS);
      const omittedMatch = /Omitted entry IDs \(\d+(?:, showing \d+)?\): ([^\n]+)/.exec(fullPrompt);
      expect(omittedMatch?.[1]).toBeTruthy();
      const firstOmittedId = omittedMatch![1]!.split(",")[0]!.trim();
      expect(defaultHandoffHistoryStore.get(fixture.sessionId, firstOmittedId)).toBeTruthy();

      // Antigravity reasoning 持久化带明确来源与不可重放标记。
      const afterAgyMessages = await fixture.store.messages({ sessionID: fixture.sessionId });
      const agyAssistant = afterAgyMessages
        .filter((message) => message.info.role === "assistant")
        .at(-1)!;
      const agyReasoning = agyAssistant.parts.find((part) => part.type === "reasoning");
      expect(agyReasoning).toMatchObject({
        metadata: expect.objectContaining({
          modelId: "gemini-3-pro",
          nonReplayable: true,
          providerApiType: "antigravity-acp",
          providerId: PROVIDER_A,
        }),
      });
      expect(
        agyReasoning && "text" in agyReasoning ? agyReasoning.text : "",
      ).toContain("AGY_SECRET_THOUGHT");

      // AGY → Native：请求投影必须干净剥离 Antigravity reasoning，但保留正文续聊。
      fixture.app.runtime.setSessionModelSelection(NATIVE_SELECTION);
      await fixture.app.runtime.executeTurn("Back to native");
      const nativeRequestBody = JSON.stringify(fixture.nativeRequests.at(-1));
      expect(nativeRequestBody).not.toContain("AGY_SECRET_THOUGHT");
      const lastNativeBody = fixture.nativeRequests.at(-1)!;
      const agyAssistantWire = lastNativeBody.messages.find(
        (message) =>
          message.role === "assistant" && JSON.stringify(message.content).includes("AGY first reply"),
      );
      expect(agyAssistantWire).toBeTruthy();
      expect(JSON.stringify(agyAssistantWire)).not.toContain("thinking");
      expect(JSON.stringify(agyAssistantWire)).not.toContain("signature");

      // Native → Original AGY：session/resume + 仅 lastSynced 之后的 Delta Handoff，绝不 session/load。
      fixture.app.runtime.setSessionModelSelection(agySelection());
      const returned = await fixture.app.runtime.executeTurn("Continue with Antigravity again");
      expect(returned.response).toBe("AGY first reply");
      log = await fixture.mock.readLog();
      expect(log.filter((entry) => entry.type === "session_load")).toHaveLength(0);
      const resumes = log.filter((entry) => entry.type === "session_resume");
      expect(resumes).toHaveLength(1);
      expect(resumes[0]?.params).toMatchObject({ sessionId: originalAcpSessionId });
      expect(log.filter((entry) => entry.type === "session_new")).toHaveLength(1);
      prompts = await readPromptTexts(fixture.mock);
      expect(prompts).toHaveLength(2);
      const deltaPrompt = prompts[1]!;
      expect(deltaPrompt).toContain("[Historical handoff context]");
      expect(deltaPrompt).toContain("Back to native");
      expect(deltaPrompt).toContain("Native reply");
      expect(deltaPrompt).not.toContain("Initial goal: keep the workspace healthy");
      expect(deltaPrompt).not.toContain("LEAKED_NATIVE_REASONING_SECRET");
      expect(deltaPrompt).not.toContain("AGY_SECRET_THOUGHT");

      // 切换到另一 Antigravity 账号：独立绑定 + 全新 session/new，账号间不共享底层会话。
      fixture.app.runtime.setSessionModelSelection(agySelection(PROFILE_B));
      await fixture.app.runtime.executeTurn("#Account B independent");
      log = await fixture.mock.readLog();
      const multiSessionNews = log.filter((entry) => entry.type === "session_new");
      expect(multiSessionNews).toHaveLength(2);
      const sessionB = multiSessionNews[1]?.sessionId as string;
      expect(sessionB).not.toBe(originalAcpSessionId);
      expect(log.filter((entry) => entry.type === "session_load")).toHaveLength(0);
      // 切回原账号 A：再次 session/resume 自己的绑定，并注入 B 轮次的增量 Handoff。
      fixture.app.runtime.setSessionModelSelection(agySelection(PROFILE_A));
      await fixture.app.runtime.executeTurn("#Account A back again");
      log = await fixture.mock.readLog();
      expect(log.filter((entry) => entry.type === "session_load")).toHaveLength(0);
      const allResumes = log.filter((entry) => entry.type === "session_resume");
      expect(allResumes).toHaveLength(2);
      expect(allResumes.at(-1)?.params).toMatchObject({ sessionId: originalAcpSessionId });
      const multiPrompts = await readPromptTexts(fixture.mock);
      expect(multiPrompts.at(-1)).toContain("#Account B independent");
      const bindings = await readBindings(fixture);
      expect(bindings[PROFILE_A]).toMatchObject({
        acpSessionId: originalAcpSessionId,
        broken: false,
      });
      expect(bindings[PROFILE_B]).toMatchObject({ acpSessionId: sessionB, broken: false });
    },
  );

  it(
    "anti-pollution handoff strips raw thought/tool schema, escapes slash commands, defers slash prompt and resume failure falls back",
    { timeout: 90000 },
    async () => {
      const fixture = await setupFixture({
        initialSelection: NATIVE_SELECTION,
        mockConfig: {
          turns: [
            {
              steps: [
                { text: "AGY_SLASH_THOUGHT_SECRET", type: "thought" },
                {
                  kind: "read",
                  rawInput: { path: "src/a.ts", schemaSecret: "TOOL_SCHEMA_SECRET" },
                  status: "in_progress",
                  title: "Read file",
                  toolCallId: "tool-secret-1",
                  type: "tool_call",
                },
                {
                  rawOutput: "tool output ok",
                  status: "completed",
                  toolCallId: "tool-secret-1",
                  type: "tool_update",
                },
                { text: "AGY slash reply", type: "text" },
              ],
            },
            textTurn("AGY normal reply"),
          ],
        },
      });
      await fixture.app.runtime.executeTurn("Initial native goal");
      fixture.app.runtime.setSessionModelSelection(agySelection());
      await fixture.app.runtime.executeTurn("/help");
      let prompts = await readPromptTexts(fixture.mock);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toBe("/help");
      expect(prompts[0]).not.toContain("[Historical handoff context]");

      await fixture.app.runtime.executeTurn("Now start the real work");
      prompts = await readPromptTexts(fixture.mock);
      expect(prompts).toHaveLength(2);
      const deferredPrompt = prompts[1]!;
      expect(deferredPrompt).toContain("[Historical handoff context]");
      expect(deferredPrompt).toContain("[Historical user]");
      expect(deferredPrompt).toContain("[Historical assistant]");
      expect(deferredPrompt).toContain("Initial native goal");
      expect(deferredPrompt).toContain("AGY slash reply");
      expect(deferredPrompt).toContain("/\u2060help");
      expect(deferredPrompt).not.toContain("AGY_SLASH_THOUGHT_SECRET");
      expect(deferredPrompt).not.toContain("TOOL_SCHEMA_SECRET");
      expect(deferredPrompt).not.toContain("schemaSecret");
      expect(deferredPrompt).toContain("tool output ok");

      // session/resume 不支持：干净回退到全新 session/new + 完整 Handoff。
      await fixture.mock.setConfig({ resumeUnsupported: true });
      fixture.app.runtime.setSessionModelSelection(agySelection(PROFILE_B));
      await fixture.app.runtime.executeTurn("#B fallback");
      fixture.app.runtime.setSessionModelSelection(agySelection(PROFILE_A));
      await fixture.app.runtime.executeTurn("#A fallback");
      const fallbackLog = await fixture.mock.readLog();
      expect(fallbackLog.filter((entry) => entry.type === "session_load")).toHaveLength(0);
      expect(fallbackLog.filter((entry) => entry.type === "session_resume")).toHaveLength(1);
      expect(fallbackLog.some((entry) => entry.type === "session_resume_unsupported")).toBe(
        true,
      );
      expect(fallbackLog.filter((entry) => entry.type === "session_new")).toHaveLength(3);
      const fallbackPrompts = await readPromptTexts(fixture.mock);
      expect(fallbackPrompts.at(-1)).toContain("#B fallback");
      expect(fallbackPrompts.at(-1)).toContain("Initial native goal");
    },
  );

  it(
    "rewind and INVALID_THINKING_SIGNATURE invalidate bindings and self-heal with clean rebuilds",
    { timeout: 90000 },
    async () => {
      const fixture = await setupFixture({
        mockConfig: {
          turns: [
            { promptIncludes: "turn-one memory", ...textTurn("AGY reply") },
            { promptIncludes: "turn-two memory", ...textTurn("AGY reply") },
            { promptIncludes: "after-rewind", ...textTurn("AGY reply") },
            {
              promptIncludes: "broken signature turn",
              steps: [
                {
                  text: "Error 400: thinking.signature INVALID_THINKING_SIGNATURE",
                  type: "sqlite_error",
                },
              ],
              stopReason: "end_turn",
            },
            {
              promptIncludes: "third clean turn",
              steps: [
                { text: "AGY healed thought", type: "thought" },
                { text: "AGY healed reply", type: "text" },
              ],
            },
          ],
        },
      });
      await fixture.app.runtime.executeTurn("turn-one memory");
      await fixture.app.runtime.executeTurn("turn-two memory");
      const secondUserId = await userMessageIdByText(fixture, "turn-two memory");
      const rewind = await fixture.app.runtime.rewindConversationToMessage({
        events: [],
        targetMessageId: secondUserId as never,
        traceContext: createRootTraceContext({ sessionId: fixture.sessionId }),
      });
      expect(rewind.keptMessageCount).toBeGreaterThan(0);
      const bindingsAfterRewind = await readBindings(fixture);
      expect(bindingsAfterRewind[PROFILE_A]).toMatchObject({ broken: true });
      expect(bindingsAfterRewind[PROFILE_A]).not.toHaveProperty("acpSessionId");

      await fixture.app.runtime.executeTurn("after-rewind");
      let log = await fixture.mock.readLog();
      expect(log.filter((entry) => entry.type === "session_load")).toHaveLength(0);
      expect(log.filter((entry) => entry.type === "session_resume")).toHaveLength(0);
      expect(log.filter((entry) => entry.type === "session_new")).toHaveLength(2);
      let prompts = await readPromptTexts(fixture.mock);
      expect(prompts.at(-1)).toContain("turn-one memory");
      expect(prompts.at(-1)).not.toContain("turn-two memory");

      await expect(fixture.app.runtime.executeTurn("broken signature turn")).rejects.toSatisfy(
        (error) => isCoreError(error) && error.type === CoreErrorType.ModelError,
      );
      const bindingsAfterRisk = await readBindings(fixture);
      expect(bindingsAfterRisk[PROFILE_A]).toMatchObject({ broken: true });
      expect(bindingsAfterRisk[PROFILE_A]).not.toHaveProperty("acpSessionId");

      const healed = await fixture.app.runtime.executeTurn("third clean turn");
      expect(healed.response).toBe("AGY healed reply");
      log = await fixture.mock.readLog();
      expect(log.filter((entry) => entry.type === "session_load")).toHaveLength(0);
      expect(log.filter((entry) => entry.type === "session_resume")).toHaveLength(0);
      expect(log.filter((entry) => entry.type === "session_new")).toHaveLength(3);
      prompts = await readPromptTexts(fixture.mock);
      expect(prompts.at(-1)).toContain("after-rewind");
      expect(prompts.at(-1)).not.toContain("turn-two memory");
    },
  );

  it(
    "cross-engine /compact invalidates Antigravity binding and next turn rebuilds from compaction boundary",
    { timeout: 60000 },
    async () => {
      const fixture = await setupFixture({
        initialSelection: NATIVE_SELECTION,
        mockConfig: { turns: [textTurn("AGY reply")] },
      });
      await fixture.app.runtime.executeTurn("Early native detail that should be summarized");
      fixture.app.runtime.setSessionModelSelection(agySelection());
      await fixture.app.runtime.executeTurn("AGY precompact memory");
      fixture.app.runtime.setSessionModelSelection(NATIVE_SELECTION);
      const compact = await fixture.app.runtime.executeTurn("/compact");
      expect(compact.response).toContain("Compacted");
      const bindingsAfterCompact = await readBindings(fixture);
      expect(bindingsAfterCompact[PROFILE_A]).toMatchObject({ broken: true });
      expect(bindingsAfterCompact[PROFILE_A]).not.toHaveProperty("acpSessionId");

      fixture.app.runtime.setSessionModelSelection(agySelection());
      await fixture.app.runtime.executeTurn("after compact");
      const log = await fixture.mock.readLog();
      expect(log.filter((entry) => entry.type === "session_load")).toHaveLength(0);
      expect(log.filter((entry) => entry.type === "session_resume")).toHaveLength(0);
      expect(log.filter((entry) => entry.type === "session_new")).toHaveLength(2);
      const prompts = await readPromptTexts(fixture.mock);
      expect(prompts.at(-1)).toContain("[Historical handoff context]");
      expect(prompts.at(-1)).toContain(
        "This session is being continued from a previous conversation",
      );
    },
  );
});
