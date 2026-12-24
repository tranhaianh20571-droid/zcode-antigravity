import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import {
  SESSION_ENTRY_ANTIGRAVITY_SESSION_BINDINGS,
  type ExternalTurnExecutionRequest,
  type ExternalTurnHost,
  type ExternalTurnWorkerHost,
  type MessageWithParts,
  type ModelSelection,
  type SessionEntryInfo,
  type SessionId,
} from "@zcode/contracts";
import {
  AntigravityAcpTurnExecutor,
  AntigravityProcessPoolController,
  DEFAULT_ANTIGRAVITY_IDLE_TTL_MS,
  DEFAULT_ANTIGRAVITY_MAX_WARM_PROCESSES,
  readAntigravitySystemPromptAppend,
  resolveAntigravityProcessPoolOptions,
  selectIdleReclaimVictims,
  type AntigravityProcessPoolSession,
} from "../src/antigravity/index.js";
import type { AntigravityAcpProcessManager } from "../src/antigravity/acp-process-manager.js";

const MODEL_ID = "gemini-3-pro";
const PROFILE_ID = "acct-pool-lru";
const PROVIDER_ID = `antigravity-profile-${PROFILE_ID}`;
const SELECTION: ModelSelection = { providerId: PROVIDER_ID, modelId: MODEL_ID };

const CONFIG_OPTIONS = [
  {
    id: "model",
    name: "Model",
    type: "select",
    currentValue: MODEL_ID,
    options: [{ value: MODEL_ID, name: MODEL_ID }],
  },
  {
    id: "thought_level",
    name: "Thought",
    type: "select",
    currentValue: "medium",
    options: [
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
  },
];

const INITIALIZE_INFO = {
  raw: {
    protocolVersion: 1,
    agentInfo: { name: "mock-agy", version: "1.5.30" },
    agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
    _meta: { antigravity: { serverVersion: "1.5.30" } },
  },
  agentInfo: { name: "mock-agy", version: "1.5.30" },
  capabilities: { supportsEagerMcpServers: true, supportsPromptSteering: false },
  authMethods: [],
  clientInfo: { name: "zeno", version: "test" },
  clientCapabilities: { fs: { readTextFile: true, writeTextFile: false }, terminal: false },
};

interface FakeManager {
  readonly id: number;
  alive: boolean;
  terminatedCount: number;
  newSessionCalls: Array<Record<string, unknown>>;
  resumeSessionCalls: Array<Record<string, unknown>>;
  promptCalls: string[];
  handlers?: {
    onNotification(method: string, params: unknown): void;
    onServerRequest(method: string, params: unknown): Promise<unknown>;
  };
  initialized: unknown;
  initialize(): Promise<typeof INITIALIZE_INFO>;
  newSession(
    params: Record<string, unknown>,
  ): Promise<{ sessionId: string; configOptions: unknown[] }>;
  resumeSession(
    params: Record<string, unknown>,
  ): Promise<{ sessionId: string; configOptions: unknown[] }>;
  setConfigOption(): Promise<Record<string, never>>;
  setHandlersForTurn(handlers: FakeManager["handlers"]): void;
  clearHandlersForTurn(): void;
  prompt(params: { sessionId: string; prompt: Array<{ text: string }> }): Promise<unknown>;
  cancel(): Promise<void>;
  terminate(): Promise<void>;
}

type PromptImpl = (
  self: FakeManager,
  sessionId: string,
  text: string,
) => Promise<{ stopReason: string }>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const cleanupTasks: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const task of cleanupTasks.splice(0).reverse()) {
    await task().catch(() => undefined);
  }
});

function modelProperties() {
  return new ModelPropertiesConfig({
    contextWindow: 1_000_000,
    inputFormat: {
      supportsAudio: false,
      supportsImage: false,
      supportsPdf: false,
      supportsText: true,
      supportsVideo: false,
    },
    outputFormat: { supportsText: true },
    requiresMfjsToolSchema: false,
    supportsJsonSchemaOutput: true,
    supportsMidConversationSystem: true,
    supportsNativeWebSearch: false,
    supportsToolCall: true,
  });
}

function createProviderRegistry(): ProviderRegistry {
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
      builtinModelIds: [MODEL_ID],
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
            reasoningLevel: { values: ["low", "medium", "high"], map: "{}" },
          }),
          properties: modelProperties(),
          visibility: "visible",
        }),
        modelId: MODEL_ID,
      },
    ],
    providerId: PROVIDER_ID,
    providerName: "Antigravity",
  };
  const native = {
    config: new ProviderConfig({
      access: new ApiKeyAccessConfig({ apiKey: "k" }),
      api: new ProviderApiConfig({
        baseUrl: "https://native.invalid/v1",
        type: "anthropic-messages",
      }),
      builtinModelIds: ["model-a"],
      enabled: true,
      label: "Native",
      personalModelIds: [],
      visibility: "visible",
    }),
    models: [
      {
        config: new ModelConfig({
          enabled: true,
          optionSpecs: new ModelOptionSpecsConfig({
            reasoningLevel: { values: ["low", "high"], map: "{}" },
          }),
          properties: modelProperties(),
          visibility: "visible",
        }),
        modelId: "model-a",
      },
    ],
    providerId: "native-a",
    providerName: "Native A",
  };
  return new ProviderRegistry([agy, native] as never[]);
}

async function createExecutorFixture(
  options: {
    processPool?: Record<string, unknown>;
    hasRunningWorkersBySession?: Map<string, () => boolean>;
    promptImpl?: PromptImpl;
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "zcode-agy-pool-test-"));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  let virtualNow = 1_700_000_000_000;
  const managers: FakeManager[] = [];
  const bindings = new Map<string, SessionEntryInfo>();

  let nextManagerId = 1;
  const createProcessManager = (): AntigravityAcpProcessManager => {
    const id = nextManagerId++;
    const fake: FakeManager = {
      id,
      alive: true,
      terminatedCount: 0,
      newSessionCalls: [],
      resumeSessionCalls: [],
      promptCalls: [],
      initialized: INITIALIZE_INFO,
      async initialize() {
        return INITIALIZE_INFO;
      },
      async newSession(params: Record<string, unknown>) {
        fake.newSessionCalls.push(params);
        return { sessionId: `acp-sess-${id}`, configOptions: CONFIG_OPTIONS };
      },
      async resumeSession(params: Record<string, unknown>) {
        fake.resumeSessionCalls.push(params);
        return { sessionId: String(params.sessionId), configOptions: CONFIG_OPTIONS };
      },
      async setConfigOption() {
        return {};
      },
      setHandlersForTurn(handlers) {
        fake.handlers = handlers;
      },
      clearHandlersForTurn() {
        fake.handlers = undefined;
      },
      async prompt(params) {
        const text = params.prompt.map((p) => p.text).join("\n");
        fake.promptCalls.push(text);
        if (options.promptImpl) return options.promptImpl(fake, params.sessionId, text);
        fake.handlers?.onNotification("session/update", {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: `Reply from ${params.sessionId}` },
          },
        });
        await new Promise((r) => setTimeout(r, 5));
        return { stopReason: "end_turn" };
      },
      async cancel() {},
      async terminate() {
        fake.alive = false;
        fake.terminatedCount += 1;
      },
    };
    managers.push(fake);
    return fake as unknown as AntigravityAcpProcessManager;
  };

  const executor = new AntigravityAcpTurnExecutor({
    zcodeHome: join(root, "zcode-home"),
    providerRegistry: createProviderRegistry(),
    baseEnv: {
      PATH: process.env.PATH ?? "",
      HOME: home,
      USERPROFILE: home,
    },
    cancelSettleTimeoutMs: 100,
    childWorkDiscoveryGraceMs: 0,
    createProcessManager,
    sessionEntryStore: {
      async sessionEntries(input) {
        const key = `${String(input.sessionID)}:${input.type ?? ""}`;
        return bindings.has(key) ? [bindings.get(key)!] : [];
      },
      async saveSessionEntry(entry) {
        const key = `${String(entry.sessionID)}:${entry.type}`;
        bindings.set(key, entry);
      },
    },
    processPool: {
      ...options.processPool,
      now: () => virtualNow,
      // 拉长默认间隔避免真实后台 tick 干扰虚拟时钟断言；测试显式调 runProcessPoolMaintenance。
      checkIntervalMs: (options.processPool?.checkIntervalMs as number | undefined) ?? 3_600_000,
    },
  });
  let closed = false;
  const closeExecutor = async () => {
    if (closed) return;
    closed = true;
    await executor.close();
  };
  cleanupTasks.push(async () => {
    await closeExecutor();
    await rm(root, { force: true, recursive: true });
  });

  const hostsBySession = new Map<string, ExternalTurnHost>();
  function makeHost(sessionId: string): ExternalTurnHost {
    const existing = hostsBySession.get(sessionId);
    if (existing) return existing;
    const workerHost: ExternalTurnWorkerHost = {
      listModels: async () => [],
      dispatch: async () => ({ status: "unavailable", role: "", message: "not used" }),
      message: async () => ({ status: "failed", agentId: "" }),
      status: async () => ({ workers: [], total: 0, truncated: false }),
      hasRunningWorkers: () => options.hasRunningWorkersBySession?.get(sessionId)?.() ?? false,
    };
    let seq = 0;
    const host: ExternalTurnHost = {
      async ensureAssistantMessage() {
        seq += 1;
        return `msg_${sessionId}_${seq}` as never;
      },
      async completeAssistantMessage() {},
      async upsertPart() {},
      async emitEvent() {},
      async requestPermission() {
        return { decision: "allow" as const };
      },
      async requestUserInput() {
        return { answers: {} };
      },
      async updateTodos() {},
      async recordFileCheckpoint() {},
      async saveSessionEntry(entry) {
        const key = `${String(entry.sessionID)}:${entry.type}`;
        bindings.set(key, entry);
      },
      async listSessionEntries(input) {
        const key = `${sessionId}:${input.type ?? ""}`;
        return bindings.has(key) ? [bindings.get(key)!] : [];
      },
      async readCanonicalMessages(): Promise<readonly MessageWithParts[]> {
        return [];
      },
      workers: workerHost,
    } as unknown as ExternalTurnHost;
    hostsBySession.set(sessionId, host);
    return host;
  }

  async function runTurn(sessionId: string, input = "hello") {
    const typedSessionId = sessionId as SessionId;
    const request: ExternalTurnExecutionRequest = {
      sessionId: typedSessionId,
      turnId: `turn_${sessionId}_${virtualNow}` as never,
      userMessageId: `msg_user_${sessionId}_${virtualNow}` as never,
      traceContext: {
        traceId: `trace_${sessionId}`,
        spanId: `span_${sessionId}`,
        sessionId: typedSessionId,
      },
      selection: SELECTION,
      workspaceRoot: workspace,
      workingDirectory: workspace,
      mode: "build",
      governanceMode: "intent",
      abortSignal: new AbortController().signal,
      input,
      host: makeHost(sessionId),
    } as unknown as ExternalTurnExecutionRequest;
    return executor.executeTurn(request);
  }

  function aliveManagers(): FakeManager[] {
    return managers.filter((m) => m.alive);
  }

  return {
    advance(ms: number) {
      virtualNow += ms;
    },
    aliveManagers,
    bindings,
    closeExecutor,
    executor,
    managers,
    runTurn,
  };
}

describe("Antigravity process pool pure policy", () => {
  it("defaults to maxWarmProcesses=3 and idleTtlMs=30 minutes", () => {
    const resolved = resolveAntigravityProcessPoolOptions();
    expect(resolved.enabled).toBe(true);
    expect(resolved.maxWarmProcesses).toBe(DEFAULT_ANTIGRAVITY_MAX_WARM_PROCESSES);
    expect(resolved.maxWarmProcesses).toBe(3);
    expect(resolved.idleTtlMs).toBe(DEFAULT_ANTIGRAVITY_IDLE_TTL_MS);
    expect(resolved.idleTtlMs).toBe(30 * 60 * 1000);
  });

  it("selectIdleReclaimVictims evicts TTL first then LRU capacity, exempting pinned/focused/unreclaimable", () => {
    const now = 10_000_000;
    const victims = selectIdleReclaimVictims({
      now,
      maxWarmProcesses: 4,
      idleTtlMs: 1_800_000,
      candidates: [
        {
          sessionId: "focused",
          lastUsedAt: 0,
          alive: true,
          pinned: false,
          focused: true,
          reclaimable: true,
        },
        {
          sessionId: "pinned",
          lastUsedAt: 0,
          alive: true,
          pinned: true,
          focused: false,
          reclaimable: true,
        },
        {
          sessionId: "unpersisted",
          lastUsedAt: 0,
          alive: true,
          pinned: false,
          focused: false,
          reclaimable: false,
        },
        {
          sessionId: "ttl-old",
          lastUsedAt: now - 2 * 1_800_000,
          alive: true,
          pinned: false,
          focused: false,
          reclaimable: true,
        },
        {
          sessionId: "lru-1",
          lastUsedAt: now - 500_000,
          alive: true,
          pinned: false,
          focused: false,
          reclaimable: true,
        },
        {
          sessionId: "lru-2",
          lastUsedAt: now - 400_000,
          alive: true,
          pinned: false,
          focused: false,
          reclaimable: true,
        },
        {
          sessionId: "fresh",
          lastUsedAt: now - 10_000,
          alive: true,
          pinned: false,
          focused: false,
          reclaimable: true,
        },
      ],
    });
    // alive=7；TTL 先挑 ttl-old 剩 6；6 > maxWarm(4) 超出 2 个 → LRU 再挑 lru-1、lru-2（保留 fresh）。
    expect(victims).toEqual([
      { sessionId: "ttl-old", reason: "idle_ttl" },
      { sessionId: "lru-1", reason: "lru_capacity" },
      { sessionId: "lru-2", reason: "lru_capacity" },
    ]);
  });

  it("uses unref'd setInterval timer and clears it on close", async () => {
    const unref = vi.fn();
    const fakeTimer = { unref } as unknown as ReturnType<typeof setInterval>;
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval").mockReturnValue(fakeTimer);
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval").mockImplementation(() => {});
    try {
      const fixture = await createExecutorFixture();
      expect(setIntervalSpy).toHaveBeenCalled();
      expect(unref).toHaveBeenCalled();
      await fixture.executor.close();
      expect(clearIntervalSpy).toHaveBeenCalledWith(fakeTimer);
    } finally {
      setIntervalSpy.mockRestore();
      clearIntervalSpy.mockRestore();
    }
  });
});

describe("AntigravityAcpTurnExecutor idle LRU pool with virtual clock", () => {
  it("evicts the oldest idle process once warm processes exceed maxWarmProcesses=3", async () => {
    const fx = await createExecutorFixture();
    await fx.runTurn("s1");
    const m1 = fx.managers[0]!;
    fx.advance(1_000);
    await fx.runTurn("s2");
    fx.advance(1_000);
    await fx.runTurn("s3");
    fx.advance(1_000);
    expect(fx.aliveManagers()).toHaveLength(3);

    await fx.runTurn("s4");
    // 等待 turn finally 触发的异步 maintenance 落定
    await new Promise((r) => setTimeout(r, 50));
    await fx.executor.runProcessPoolMaintenance();

    expect(m1.alive).toBe(false);
    expect(m1.terminatedCount).toBe(1);
    expect(fx.aliveManagers()).toHaveLength(3);
    expect(fx.aliveManagers().map((m) => m.id)).toEqual([2, 3, 4]);
  });

  it("keeps at least the focused session alive past 30-min TTL", async () => {
    const fx = await createExecutorFixture();
    await fx.runTurn("focused-s");
    fx.executor.setFocusedSession("focused-s");
    const focusedManager = fx.managers[0]!;
    fx.advance(10_000);
    await fx.runTurn("s2");
    fx.advance(10_000);
    await fx.runTurn("s3");

    // 全部 3 个会话都空闲超过 31 分钟；非聚焦全被 TTL 回收，聚焦会话保活 1 个。
    fx.advance(31 * 60 * 1000);
    await fx.executor.runProcessPoolMaintenance();

    expect(focusedManager.alive).toBe(true);
    expect(fx.aliveManagers()).toHaveLength(1);
    expect(fx.aliveManagers()[0]).toBe(focusedManager);

    fx.executor.setFocusedSession(undefined);
    await fx.executor.runProcessPoolMaintenance();
    expect(focusedManager.alive).toBe(false);
  });

  it("reclaims idle process after 30-minute TTL and resumes via session/resume with byte-identical append", async () => {
    const fx = await createExecutorFixture();
    const first = await fx.runTurn("resume-s", "first message");
    expect(first.response).toContain("acp-sess-1");
    const m1 = fx.managers[0]!;
    expect(m1.newSessionCalls).toHaveLength(1);
    const originalAppend = readAntigravitySystemPromptAppend(m1.newSessionCalls[0]!);
    expect(originalAppend).toBeTruthy();
    expect(originalAppend).toContain("zcode_worker_dispatch");

    fx.advance(29 * 60 * 1000);
    await fx.executor.runProcessPoolMaintenance();
    expect(m1.alive).toBe(true);

    fx.advance(2 * 60 * 1000);
    await fx.executor.runProcessPoolMaintenance();
    expect(m1.alive).toBe(false);
    expect(m1.terminatedCount).toBe(1);

    // 持久化 sessionEntry 绑定记录未被删除，acpSessionId 仍保存。
    const bindingEntry = [...fx.bindings.values()].find(
      (e) => e.type === SESSION_ENTRY_ANTIGRAVITY_SESSION_BINDINGS,
    );
    expect(bindingEntry).toBeDefined();
    const storedBindings = (
      bindingEntry?.data as { bindings?: Record<string, { acpSessionId?: string }> }
    )?.bindings;
    expect(storedBindings?.[PROFILE_ID]?.acpSessionId).toBe("acp-sess-1");

    // 回收后再次发言：新建 agy.exe，走 session/resume（不重新 session/new），append 逐字节不变。
    await fx.runTurn("resume-s", "second message after reclaim");
    expect(fx.managers).toHaveLength(2);
    const m2 = fx.managers[1]!;
    expect(m2.newSessionCalls).toHaveLength(0);
    expect(m2.resumeSessionCalls).toHaveLength(1);
    const resumeParams = m2.resumeSessionCalls[0]!;
    expect(resumeParams.sessionId).toBe("acp-sess-1");
    expect(readAntigravitySystemPromptAppend(resumeParams)).toBe(originalAppend);
  });

  it("never reclaims sessions that have no persisted non-broken acpSessionId", async () => {
    const terminated = vi.fn(async () => undefined);
    const sessions = new Map<string, AntigravityProcessPoolSession>([
      [
        "no-binding",
        {
          profileId: PROFILE_ID,
          lastUsedAt: 0,
          manager: { alive: true, terminate: terminated },
          pendingInteractionCount: 0,
        },
      ],
      [
        "broken-binding",
        {
          profileId: PROFILE_ID,
          lastUsedAt: 0,
          manager: { alive: true, terminate: terminated },
          pendingInteractionCount: 0,
        },
      ],
    ]);
    const controller = new AntigravityProcessPoolController(
      {
        sessions,
        discardSessionProcess: (id) => {
          const s = sessions.get(id);
          if (s) s.manager = undefined;
        },
        getPersistedBinding: async (sessionId) =>
          sessionId === "broken-binding" ? { acpSessionId: "acp-x", broken: true } : undefined,
      },
      { now: () => 10 * 60 * 60 * 1000, checkIntervalMs: 3_600_000 },
    );
    try {
      await controller.runMaintenance();
      expect(terminated).not.toHaveBeenCalled();
    } finally {
      controller.dispose();
    }
  });

  it("pins pendingInteractionCount>0 or hasRunningWorkers()===true even when activeTurn is undefined", async () => {
    const termA = vi.fn(async () => {
      const m = sessions.get("pending-perm")?.manager as { alive: boolean } | undefined;
      if (m) m.alive = false;
    });
    const termB = vi.fn(async () => {
      const m = sessions.get("running-worker")?.manager as { alive: boolean } | undefined;
      if (m) m.alive = false;
    });
    let pendingCount = 1;
    let runningWorkers = true;
    const sessions = new Map<string, AntigravityProcessPoolSession>([
      [
        "pending-perm",
        {
          profileId: PROFILE_ID,
          lastUsedAt: 0,
          manager: { alive: true, terminate: termA },
          get pendingInteractionCount() {
            return pendingCount;
          },
        },
      ],
      [
        "running-worker",
        {
          profileId: PROFILE_ID,
          lastUsedAt: 0,
          manager: { alive: true, terminate: termB },
          pendingInteractionCount: 0,
          workerHost: { hasRunningWorkers: () => runningWorkers },
        },
      ],
    ]);
    const controller = new AntigravityProcessPoolController(
      {
        sessions,
        discardSessionProcess: (id) => {
          const s = sessions.get(id);
          if (s) s.manager = undefined;
        },
        getPersistedBinding: async () => ({ acpSessionId: "acp-persisted", broken: false }),
      },
      { now: () => 10 * 60 * 60 * 1000, idleTtlMs: 1000, checkIntervalMs: 3_600_000 },
    );
    try {
      await controller.runMaintenance();
      expect(termA).not.toHaveBeenCalled();
      expect(termB).not.toHaveBeenCalled();

      pendingCount = 0;
      await controller.runMaintenance();
      expect(termA).toHaveBeenCalledTimes(1);
      expect(termB).not.toHaveBeenCalled();

      runningWorkers = false;
      await controller.runMaintenance();
      expect(termB).toHaveBeenCalledTimes(1);
    } finally {
      controller.dispose();
    }
  });

  it("pins active turns on the real executor past TTL and keeps sessions with running workers alive after turn settles", async () => {
    const promptStarted = deferred<void>();
    const promptGate = deferred<void>();
    const runningWorkers = new Map<string, boolean>([["worker-s", true]]);
    const hasRunningWorkersBySession = new Map<string, () => boolean>([
      ["worker-s", () => runningWorkers.get("worker-s") === true],
    ]);

    const fx = await createExecutorFixture({
      hasRunningWorkersBySession,
      promptImpl: async (self, sessionId, text) => {
        if (text.includes("long task")) {
          promptStarted.resolve();
          await promptGate.promise;
        }
        self.handlers?.onNotification("session/update", {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "done" },
          },
        });
        return { stopReason: "end_turn" };
      },
    });

    // 会话 A：先正常完成一轮（持久化 acpSessionId），之后保留在跑 Worker 标记 → 超 TTL 也 pinned。
    await fx.runTurn("worker-s", "start worker task");
    const workerManager = fx.managers[0]!;
    fx.advance(31 * 60 * 1000);
    await fx.executor.runProcessPoolMaintenance();
    expect(workerManager.alive).toBe(true);

    // 会话 B：turn 正在执行中（activeTurn 存在）且超 TTL → pinned 不回收。
    const activeTurnPromise = fx.runTurn("active-turn-s", "long task");
    await promptStarted.promise;
    fx.advance(31 * 60 * 1000);
    await fx.executor.runProcessPoolMaintenance();
    const activeManager = fx.managers[1]!;
    expect(activeManager.alive).toBe(true);

    // 放开活跃 turn 收口后，若 Worker 仍在跑仍 pinned；Worker 结束且空闲超龄后两者都被回收。
    promptGate.resolve();
    await activeTurnPromise;
    await fx.executor.runProcessPoolMaintenance();
    expect(workerManager.alive).toBe(true);
    expect(activeManager.alive).toBe(true);

    runningWorkers.set("worker-s", false);
    fx.advance(31 * 60 * 1000);
    await fx.executor.runProcessPoolMaintenance();
    expect(workerManager.alive).toBe(false);
    expect(activeManager.alive).toBe(false);
  });
});
