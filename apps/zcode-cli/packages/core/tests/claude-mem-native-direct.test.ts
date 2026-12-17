import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CompactTrigger,
  createRootTraceContext,
  createSessionId,
  type ModelRequest,
  type ModelResult,
  type ModelToolCall,
} from "@zcode/contracts";
import {
  CLAUDE_MEM_MEMORY_PROMPT,
  CLAUDE_MEM_OFFLINE_TOOL_MESSAGE,
  CLAUDE_MEM_TOOL_RESPONSE_MAX_BYTES,
  type ClaudeMemRuntimePort,
} from "@zcode/contracts/claude-mem";
import { ClaudeMemRuntimeClient } from "../../adapters/src/claude-mem/index.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createTestModelFactory } from "./test-runtime-model.js";
import type { AgentRuntimeConfig } from "../src/runtime/types.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import { createRecordingMessageStore } from "./runtime-output-token-continuation-test-helpers.js";

interface RecordedRequest {
  readonly method: string;
  readonly pathname: string;
  readonly searchParams: URLSearchParams;
  readonly body: Record<string, unknown> | undefined;
}

type MockHandler = (
  request: RecordedRequest,
  response: ServerResponse,
) => void | Promise<void>;

interface MockWorker {
  readonly port: number;
  readonly requests: RecordedRequest[];
  setHandler(handler: MockHandler): void;
  close(): Promise<void>;
}

const cleanupRoots: string[] = [];
const openWorkers: MockWorker[] = [];

afterEach(async () => {
  for (const worker of openWorkers.splice(0)) await worker.close();
  for (const root of cleanupRoots.splice(0)) {
    await rm(root, { force: true, recursive: true }).catch(() => undefined);
  }
});

async function createTempRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  cleanupRoots.push(root);
  return root;
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
  });
  response.end(text);
}

function sendText(response: ServerResponse, status: number, text: string): void {
  response.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "content-length": Buffer.byteLength(text),
  });
  response.end(text);
}

async function startMockWorker(handler: MockHandler): Promise<MockWorker> {
  const requests: RecordedRequest[] = [];
  let currentHandler = handler;
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });
    req.on("end", () => {
      const method = req.method ?? "GET";
      const url = req.url ?? "/";
      const parsed = new URL(url, "http://127.0.0.1");
      const bodyText = Buffer.concat(chunks).toString("utf8");
      let body: unknown;
      try {
        body = bodyText ? (JSON.parse(bodyText) as unknown) : undefined;
      } catch {
        body = undefined;
      }
      const record: RecordedRequest = {
        method,
        pathname: parsed.pathname,
        searchParams: parsed.searchParams,
        body:
          body && typeof body === "object" && !Array.isArray(body)
            ? (body as Record<string, unknown>)
            : undefined,
      };
      requests.push(record);
      void Promise.resolve(currentHandler(record, res)).catch(() => {
        if (!res.writableEnded) sendJson(res, 500, { error: "handler_failed" });
      });
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("mock worker failed to bind");
  let closed = false;
  const worker: MockWorker = {
    port: address.port,
    requests,
    setHandler(next) {
      currentHandler = next;
    },
    async close() {
      if (closed) return;
      closed = true;
      server.closeAllConnections?.();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
  openWorkers.push(worker);
  return worker;
}

async function createClaudeMemFixture(input: {
  readonly settingsPort: number | "closed";
  readonly rulesInjectMode?: "file" | "smart";
  readonly extraSettings?: Record<string, unknown>;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): Promise<{ root: string; client: ClaudeMemRuntimePort }> {
  const root = await createTempRoot("zcode-cm-native-");
  const dataDir = join(root, "claude-mem");
  await mkdir(dataDir, { recursive: true });
  await writeFile(
    join(dataDir, "settings.json"),
    JSON.stringify({
      enabled: true,
      workerPort: typeof input.settingsPort === "number" ? input.settingsPort : 1,
      ...(input.rulesInjectMode ? { rulesInjectMode: input.rulesInjectMode } : {}),
      ...(input.extraSettings ?? {}),
    }),
    "utf8",
  );
  const client = new ClaudeMemRuntimeClient({
    zcodeHome: root,
    env: input.env ?? {},
  });
  return { root, client };
}

function completedReply(text = "Implemented the memory fix."): ModelResult {
  return {
    finishReason: "stop",
    text,
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  };
}

function requestText(request: ModelRequest): string {
  return request.messages
    .map((message) => {
      if (typeof message.content === "string") return message.content;
      return JSON.stringify(message.content);
    })
    .join("\n\n");
}

function messageText(message: ModelRequest["messages"][number]): string {
  return typeof message.content === "string" ? message.content : JSON.stringify(message.content);
}

function toolNames(request: ModelRequest): string[] {
  return request.tools.map((tool) => tool.name);
}

function memoryToolCall(id: string, name: string, input: unknown): ModelToolCall {
  return { id, name, input };
}

async function waitForCaptures(client: ClaudeMemRuntimePort): Promise<void> {
  await client.flushPendingCaptures();
}

describe("ZCode native claude-mem runtime integration (Ticket 03)", () => {
  it("injects the shared # Memory prompt + startup timeline, registers 5 tools, and captures turns", async () => {
    const worker = await startMockWorker((request, response) => {
      if (request.method === "GET" && request.pathname === "/api/context/inject") {
        sendText(response, 200, "TIMELINE_V1: recent project memory");
        return;
      }
      sendJson(response, 200, { status: "ok" });
    });
    const { root, client } = await createClaudeMemFixture({ settingsPort: worker.port });
    const sourceRepo = join(root, "source-repo");
    const worktree = join(root, "worktree-checkout");
    const requests: ModelRequest[] = [];
    const sessionId = createSessionId("cm-native-main");
    const runtime = createTestAgentRuntime(
      sessionId,
      {
        mode: "yolo",
        memory: { memoryPromptMode: "claude-mem", enabled: false, use: false },
        workingDirectory: worktree,
        projectDirectory: sourceRepo,
        titleGeneration: { enabled: false },
        compact: { enabled: false },
      },
      {
        eventStore: createTestSessionEventStore(),
        claudeMemClient: client,
        modelFactory: createTestModelFactory({
          async generateText(request) {
            requests.push(request);
            return completedReply("I fixed the memory integration.");
          },
        } as never),
      },
    );

    await runtime.executeTurn("Please fix the memory integration bug");
    await waitForCaptures(client);

    expect(requests).toHaveLength(1);
    const first = requests[0]!;
    const fullText = requestText(first);
    expect(fullText).toContain(CLAUDE_MEM_MEMORY_PROMPT);
    expect(fullText).toContain("TIMELINE_V1: recent project memory");
    expect(fullText).not.toContain("# Memory, notes and feedback");
    expect(fullText).not.toContain("persistent file-based memory");
    const systemText = first.messages
      .filter((message) => message.role === "system")
      .map(messageText)
      .join("\n");
    const nonSystemText = first.messages
      .filter((message) => message.role !== "system")
      .map(messageText)
      .join("\n");
    expect(systemText).toContain(CLAUDE_MEM_MEMORY_PROMPT);
    expect(systemText).not.toContain("TIMELINE_V1");
    expect(nonSystemText).toContain("TIMELINE_V1: recent project memory");

    expect(toolNames(first)).toEqual(
      expect.arrayContaining([
        "memory_search",
        "memory_timeline",
        "memory_get_observations",
        "memory_transcript_segment",
        "memory_save",
      ]),
    );

    const inject = worker.requests.find(
      (request) => request.method === "GET" && request.pathname === "/api/context/inject",
    );
    expect(inject?.searchParams.get("project")).toBe("source-repo");
    expect(inject?.searchParams.get("cwd")).toBe(worktree);
    expect(inject?.searchParams.get("sessionId")).toBe(String(sessionId));
    expect(inject?.searchParams.get("platformSource")).toBe("zcode");

    const init = worker.requests.find((request) => request.pathname === "/api/sessions/init");
    expect(init?.body).toMatchObject({
      contentSessionId: String(sessionId),
      project: "source-repo",
      prompt: "Please fix the memory integration bug",
      cwd: worktree,
      platformSource: "zcode",
    });
    const summarize = worker.requests.find(
      (request) => request.pathname === "/api/sessions/summarize",
    );
    expect(summarize?.body).toMatchObject({
      contentSessionId: String(sessionId),
      last_assistant_message: "I fixed the memory integration.",
      observedModel: "default-runtime-model",
      cwd: worktree,
      platformSource: "zcode",
    });

    // Mid-session turn: no second timeline fetch, prefix remains stable.
    await runtime.executeTurn("Now update the related unit tests");
    await waitForCaptures(client);
    expect(
      worker.requests.filter((request) => request.pathname === "/api/context/inject"),
    ).toHaveLength(1);
    expect(
      worker.requests.filter((request) => request.pathname === "/api/context/rules"),
    ).toHaveLength(0);
    expect(requests).toHaveLength(2);
    const second = requests[1]!;
    const firstMessages = first.messages.map((message) => ({
      role: message.role,
      content: messageText(message),
    }));
    const secondPrefix = second.messages
      .slice(0, firstMessages.length)
      .map((message) => ({ role: message.role, content: messageText(message) }));
    expect(secondPrefix).toEqual(firstMessages);
    expect(
      second.messages
        .map(messageText)
        .join("\n")
        .match(/TIMELINE_V1: recent project memory/g) ?? [],
    ).toHaveLength(1);
  });

  it("refreshes the timeline after compaction, resets smart-rule dedup, and passes previous-turn files", async () => {
    let injectCount = 0;
    const worker = await startMockWorker((request, response) => {
      if (request.method === "GET" && request.pathname === "/api/context/inject") {
        injectCount += 1;
        sendText(response, 200, `TIMELINE_V${injectCount}: refreshed snapshot`);
        return;
      }
      if (request.method === "POST" && request.pathname === "/api/context/rules") {
        sendJson(response, 200, {
          rules: [
            { id: "r1", text: "Always use pnpm" },
            { id: "r2", text: "Run typecheck before commit" },
          ],
        });
        return;
      }
      sendJson(response, 200, { status: "ok" });
    });
    const { root, client } = await createClaudeMemFixture({
      settingsPort: worker.port,
      rulesInjectMode: "smart",
    });
    const workspace = join(root, "smart-repo");
    const requests: ModelRequest[] = [];
    const store = createRecordingMessageStore();
    let call = 0;
    const smartSessionId = createSessionId("cm-native-smart");
    const runtime = createTestAgentRuntime(
      smartSessionId,
      {
        mode: "yolo",
        memory: { memoryPromptMode: "claude-mem", enabled: false, use: false },
        workingDirectory: workspace,
        titleGeneration: { enabled: false },
        compact: { enabled: false },
      },
      {
        eventStore: createTestSessionEventStore(),
        sessionStore: store as never,
        claudeMemClient: client,
        modelFactory: createTestModelFactory({
          async generateText(request) {
            call += 1;
            requests.push(request);
            if (call === 1) {
              return {
                finishReason: "tool-calls",
                text: "",
                toolCalls: [
                  memoryToolCall("edit-1", "Edit", {
                    file_path: join(workspace, "src", "memory.ts"),
                    old_string: "a",
                    new_string: "b",
                  }),
                ],
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              } as ModelResult;
            }
            return completedReply("Updated the source file.");
          },
        } as never),
      },
    );

    await runtime.executeTurn("Please update the memory source file");
    await waitForCaptures(client);
    expect(requests[0]!.messages.map(messageText).join("\n")).toContain("Always use pnpm");
    expect(requests[0]!.messages.map(messageText).join("\n")).toContain(
      "Run typecheck before commit",
    );

    const firstRules = worker.requests.find((request) => request.pathname === "/api/context/rules");
    expect(firstRules?.body).toMatchObject({
      sessionId: String(smartSessionId),
      q: "Please update the memory source file",
      project: "smart-repo",
      platformSource: "zcode",
    });
    expect(firstRules?.body?.files).toBeUndefined();

    await runtime.executeTurn("Now run the typecheck and report results");
    await waitForCaptures(client);
    const rulesRequests = worker.requests.filter(
      (request) => request.pathname === "/api/context/rules",
    );
    expect(rulesRequests).toHaveLength(2);
    expect(rulesRequests[1]!.body).toMatchObject({
      sessionId: String(smartSessionId),
      q: "Now run the typecheck and report results",
      files: [join(workspace, "src", "memory.ts")],
    });
    // Same rules were already delivered this session: no duplicate injection.
    expect(
      requests[1]!.messages.map(messageText).join("\n").match(/Always use pnpm/g) ?? [],
    ).toHaveLength(1);

    // Compact: refresh timeline + reset per-session smart-rule dedup.
    await (runtime as unknown as AgentRuntimeInternal).compactActiveConversation(
      undefined,
      createRootTraceContext({ sessionId: smartSessionId }),
      [],
      { trigger: CompactTrigger.Manual },
    );
    expect(injectCount).toBe(2);

    await runtime.executeTurn("Please verify the compacted timeline snapshot");
    await waitForCaptures(client);
    const afterCompactText = requests.at(-1)!.messages.map(messageText).join("\n");
    expect(afterCompactText).toContain("TIMELINE_V2: refreshed snapshot");
    const rulesAfterCompact = worker.requests
      .filter((request) => request.pathname === "/api/context/rules")
      .at(-1);
    expect(rulesAfterCompact?.body).toMatchObject({ contextRestarted: true });
    expect(afterCompactText).toContain("Always use pnpm");
    expect(afterCompactText).toContain("Run typecheck before commit");
    expect(afterCompactText).toMatch(/<system-reminder>[\s\S]*Always use pnpm/);
  });

  it("has zero overhead when disabled, unconfigured, or excluded by task type", async () => {
    const worker = await startMockWorker((request, response) => {
      if (request.pathname === "/api/context/inject") {
        sendText(response, 200, "SHOULD_NOT_APPEAR");
        return;
      }
      sendJson(response, 200, { status: "ok" });
    });
    const requests: ModelRequest[] = [];
    let runtimeSequence = 0;
    const makeRuntime = async (options: {
      readonly config: Partial<AgentRuntimeConfig>;
      readonly settingsEnabled: boolean;
      readonly writeSettings: boolean;
    }) => {
      const root = await createTempRoot("zcode-cm-disabled-");
      const dataDir = join(root, "claude-mem");
      if (options.writeSettings) {
        await mkdir(dataDir, { recursive: true });
        await writeFile(
          join(dataDir, "settings.json"),
          JSON.stringify({ enabled: options.settingsEnabled, workerPort: worker.port }),
          "utf8",
        );
      }
      const client = new ClaudeMemRuntimeClient({ zcodeHome: root, env: {} });
      return createTestAgentRuntime(
        createSessionId(`cm-disabled-${runtimeSequence++}`),
        {
          mode: "yolo",
          workingDirectory: join(root, "workspace"),
          titleGeneration: { enabled: false },
          compact: { enabled: false },
          ...options.config,
        },
        {
          eventStore: createTestSessionEventStore(),
          claudeMemClient: client,
          modelFactory: createTestModelFactory({
            async generateText(request) {
              requests.push(request);
              return completedReply("done");
            },
          } as never),
        },
      );
    };

    const before = worker.requests.length;
    const disabledRuntime = await makeRuntime({
      config: { memory: { enabled: false, use: false } },
      settingsEnabled: true,
      writeSettings: true,
    });
    await disabledRuntime.executeTurn("This host disabled claude mem memory");
    expect(worker.requests.length).toBe(before);
    expect(toolNames(requests.at(-1)!)).not.toContain("memory_search");
    expect(requestText(requests.at(-1)!)).not.toContain(CLAUDE_MEM_MEMORY_PROMPT);
    expect(requestText(requests.at(-1)!)).not.toContain("claude-mem");
    expect(requestText(requests.at(-1)!)).not.toContain("# Memory");
    expect(requestText(requests.at(-1)!)).not.toContain("MEMORY.md");

    const unconfiguredRuntime = await makeRuntime({
      config: { memory: { memoryPromptMode: "claude-mem", enabled: false, use: false } },
      settingsEnabled: true,
      writeSettings: false,
    });
    await unconfiguredRuntime.executeTurn("This runtime has no claude mem settings");
    expect(worker.requests.length).toBe(before);
    expect(toolNames(requests.at(-1)!)).not.toContain("memory_search");
    expect(requestText(requests.at(-1)!)).not.toContain(CLAUDE_MEM_MEMORY_PROMPT);

    const subagentRuntime = await makeRuntime({
      config: {
        memory: { memoryPromptMode: "claude-mem", enabled: false, use: false },
        taskType: "subagent_child",
      },
      settingsEnabled: true,
      writeSettings: true,
    });
    await subagentRuntime.executeTurn("This subagent must not get project memory");
    expect(worker.requests.length).toBe(before);
    expect(toolNames(requests.at(-1)!)).not.toContain("memory_search");
    expect(requestText(requests.at(-1)!)).not.toContain(CLAUDE_MEM_MEMORY_PROMPT);
  });

  it("executes all 5 built-in tools with 32KB record-aware responses and offline fallback", async () => {
    const longChinese = "记".repeat(18_000);
    const worker = await startMockWorker((request, response) => {
      if (request.method === "GET" && request.pathname === "/api/context/inject") {
        sendText(response, 200, "TIMELINE_TOOL_TEST");
        return;
      }
      if (request.method === "GET" && request.pathname === "/api/search") {
        sendJson(response, 200, { observations: [{ id: 1, title: "Search result" }] });
        return;
      }
      if (request.method === "GET" && request.pathname === "/api/timeline") {
        sendJson(response, 200, { observations: [{ id: 2, title: "Timeline result" }] });
        return;
      }
      if (request.method === "POST" && request.pathname === "/api/observations/batch") {
        const records = Array.from({ length: 12 }, (_, index) => ({
          id: index + 1,
          text: longChinese,
        }));
        sendJson(response, 200, { observations: records });
        return;
      }
      if (request.method === "POST" && request.pathname === "/api/transcript/segment") {
        sendJson(response, 200, { segment: "original transcript" });
        return;
      }
      if (request.method === "POST" && request.pathname === "/api/memory/save") {
        sendJson(response, 200, { success: true, id: 99 });
        return;
      }
      sendJson(response, 200, { status: "ok" });
    });
    const { root, client } = await createClaudeMemFixture({ settingsPort: worker.port });
    const workspace = join(root, "tools-repo");
    const requests: ModelRequest[] = [];
    let call = 0;
    const runtime = createTestAgentRuntime(
      createSessionId("cm-native-tools"),
      {
        mode: "yolo",
        memory: { memoryPromptMode: "claude-mem", enabled: false, use: false },
        workingDirectory: workspace,
        titleGeneration: { enabled: false },
        compact: { enabled: false },
      },
      {
        eventStore: createTestSessionEventStore(),
        claudeMemClient: client,
        modelFactory: createTestModelFactory({
          async generateText(request) {
            call += 1;
            requests.push(request);
            if (call === 1) {
              const ids = Array.from({ length: 21 }, (_, index) => index + 1);
              return {
                finishReason: "tool-calls",
                text: "",
                toolCalls: [
                  memoryToolCall("t-search", "memory_search", { query: "memory" }),
                  memoryToolCall("t-timeline", "memory_timeline", {
                    anchor: 1,
                    depthBefore: 2,
                  }),
                  memoryToolCall("t-obs", "memory_get_observations", { ids }),
                  memoryToolCall("t-seg", "memory_transcript_segment", { observation_id: 1 }),
                  memoryToolCall("t-save", "memory_save", {
                    text: "Durable decision",
                    title: "Decision",
                  }),
                ],
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              } as ModelResult;
            }
            return completedReply("Memory tools completed.");
          },
        } as never),
      },
    );

    await runtime.executeTurn("Please query my saved project memories for context");
    await waitForCaptures(client);

    expect(toolNames(requests[0]!)).toEqual(
      expect.arrayContaining([
        "memory_search",
        "memory_timeline",
        "memory_get_observations",
        "memory_transcript_segment",
        "memory_save",
      ]),
    );

    const search = worker.requests.find((request) => request.pathname === "/api/search");
    expect(search?.method).toBe("GET");
    expect(search?.searchParams.get("query")).toBe("memory");
    expect(search?.searchParams.get("project")).toBe("tools-repo");

    const timeline = worker.requests.find((request) => request.pathname === "/api/timeline");
    expect(timeline?.method).toBe("GET");
    expect(timeline?.searchParams.get("anchor")).toBe("1");
    expect(timeline?.searchParams.get("depth_before")).toBe("2");
    expect(timeline?.searchParams.get("project")).toBe("tools-repo");

    const batch = worker.requests.find(
      (request) => request.pathname === "/api/observations/batch",
    );
    expect(batch?.method).toBe("POST");
    expect(Array.isArray(batch?.body?.ids)).toBe(true);
    expect((batch?.body?.ids as unknown[]).length).toBe(20);
    expect(batch?.body?.project).toBe("tools-repo");

    const segment = worker.requests.find(
      (request) => request.pathname === "/api/transcript/segment",
    );
    expect(segment?.method).toBe("POST");
    expect(segment?.body).toEqual({ observation_id: 1, project: "tools-repo" });
    expect(segment?.body).not.toHaveProperty("observationId");

    const save = worker.requests.find((request) => request.pathname === "/api/memory/save");
    expect(save?.method).toBe("POST");
    expect(save?.body).toMatchObject({
      text: "Durable decision",
      title: "Decision",
      project: "tools-repo",
      cwd: workspace,
    });

    const toolResults = requests[1]!.messages.filter((message) => message.role === "tool");
    const obsResult = toolResults.find((message) => message.toolCallId === "t-obs");
    const obsText = obsResult ? messageText(obsResult) : "";
    expect(Buffer.byteLength(obsText, "utf8")).toBeLessThanOrEqual(
      CLAUDE_MEM_TOOL_RESPONSE_MAX_BYTES,
    );
    expect(obsText).toContain("omitted");
    expect(obsText).toContain("paginate");
    expect(toolResults.find((message) => message.toolCallId === "t-search")).toBeTruthy();

    // Offline worker: short graceful message, not an exception.
    await worker.close();
    let offlineCall = false;
    const offlineRequests: ModelRequest[] = [];
    const offlineRoot = await createTempRoot("zcode-cm-offline-");
    const offlineClient = new ClaudeMemRuntimeClient({
      zcodeHome: offlineRoot,
      env: {},
      timeouts: { toolMs: 50, injectMs: 50 },
    });
    const dataDir = join(offlineRoot, "claude-mem");
    await mkdir(dataDir, { recursive: true });
    await writeFile(
      join(dataDir, "settings.json"),
      JSON.stringify({ enabled: true, workerPort: worker.port }),
      "utf8",
    );
    const offlineRuntime = createTestAgentRuntime(
      createSessionId("cm-native-offline"),
      {
        mode: "yolo",
        memory: { memoryPromptMode: "claude-mem", enabled: false, use: false },
        workingDirectory: workspace,
        titleGeneration: { enabled: false },
        compact: { enabled: false },
      },
      {
        eventStore: createTestSessionEventStore(),
        claudeMemClient: offlineClient,
        modelFactory: createTestModelFactory({
          async generateText(request) {
            offlineRequests.push(request);
            if (!offlineCall) {
              offlineCall = true;
              return {
                finishReason: "tool-calls",
                text: "",
                toolCalls: [memoryToolCall("t-offline", "memory_search", { query: "offline" })],
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              } as ModelResult;
            }
            return completedReply("Handled offline memory gracefully.");
          },
        } as never),
      },
    );
    const offlineTurn = await offlineRuntime.executeTurn(
      "Please search memory while the worker is offline",
    );
    const offlineToolResults = offlineRequests
      .at(-1)!
      .messages.filter((message) => message.role === "tool");
    expect(offlineToolResults.map(messageText).join("\n")).toContain(
      CLAUDE_MEM_OFFLINE_TOOL_MESSAGE,
    );
    expect(offlineTurn.response).toContain("Handled offline memory gracefully.");
  });

  it("captures trivial-turn edits, Chinese prompts, skips subagent tools, and sends session-end on runtime dispose", async () => {
    const worker = await startMockWorker((request, response) => {
      if (request.method === "GET" && request.pathname === "/api/context/inject") {
        sendText(response, 200, "TIMELINE_TRIVIAL_TEST");
        return;
      }
      sendJson(response, 200, { status: "ok" });
    });
    const { root, client } = await createClaudeMemFixture({ settingsPort: worker.port });
    const workspace = join(root, "trivial-repo");
    const sessionId = createSessionId("cm-native-trivial");
    const modelQueue: Array<(callIndex: number) => ModelResult> = [];
    let call = 0;
    const runtime = createTestAgentRuntime(
      sessionId,
      {
        mode: "yolo",
        memory: { memoryPromptMode: "claude-mem", enabled: false, use: false },
        workingDirectory: workspace,
        titleGeneration: { enabled: false },
        compact: { enabled: false },
      },
      {
        eventStore: createTestSessionEventStore(),
        claudeMemClient: client,
        modelFactory: createTestModelFactory({
          async generateText() {
            call += 1;
            const next = modelQueue.shift();
            return next ? next(call) : completedReply("done");
          },
        } as never),
      },
    );

    // Trivial Chinese prompt ("继续") with an Edit must still be remembered.
    modelQueue.push((index) => {
      if (index === 1) {
        return {
          finishReason: "tool-calls",
          text: "",
          toolCalls: [
            memoryToolCall("skip-agent", "Agent", { prompt: "subagent work" }),
            memoryToolCall("skip-webfetch", "WebFetch", { url: "https://example.com" }),
            memoryToolCall("edit-trivial", "Edit", {
              file_path: join(workspace, "src", "a.ts"),
              old_string: "a",
              new_string: "b",
            }),
          ],
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        } as ModelResult;
      }
      return completedReply("done");
    });
    modelQueue.push(() => completedReply("已完成修改。"));
    await runtime.executeTurn("继续");
    await waitForCaptures(client);
    const trivialInit = worker.requests.find(
      (request) => request.pathname === "/api/sessions/init" && request.body?.prompt === "继续",
    );
    expect(trivialInit?.body).toMatchObject({
      contentSessionId: String(sessionId),
      project: "trivial-repo",
      prompt: "继续",
      platformSource: "zcode",
    });
    const trivialObservations = worker.requests.filter(
      (request) => request.pathname === "/api/sessions/observations",
    );
    expect(trivialObservations).toHaveLength(1);
    expect(trivialObservations[0]!.body).toMatchObject({ tool_name: "Edit" });
    expect(
      worker.requests.some(
        (request) =>
          request.pathname === "/api/sessions/summarize" &&
          request.body?.last_assistant_message === "已完成修改。",
      ),
    ).toBe(true);

    // Chinese prompt "修复登录bug" is meaningful and captured normally.
    await runtime.executeTurn("修复登录bug");
    await waitForCaptures(client);
    expect(
      worker.requests.some(
        (request) =>
          request.pathname === "/api/sessions/init" &&
          request.body?.prompt === "修复登录bug",
      ),
    ).toBe(true);

    const beforeClose = worker.requests.length;
    // 多条收口路径重叠（beginShutdown/close）也必须只发送一次 session-end。
    runtime.beginShutdown();
    runtime.beginShutdown();
    await runtime.close();
    await waitForCaptures(client);
    const closeRequests = worker.requests.slice(beforeClose);
    const sessionEnds = closeRequests.filter(
      (request) => request.pathname === "/api/sessions/session-end",
    );
    expect(sessionEnds).toHaveLength(1);
    expect(sessionEnds[0]!.body).toMatchObject({
      contentSessionId: String(sessionId),
      platformSource: "zcode",
    });
  });

  it("sends nothing on dispose when the main-task-type gate is off (subagent runtime)", async () => {
    const worker = await startMockWorker((_request, response) => {
      sendJson(response, 200, { status: "ok" });
    });
    const { root, client } = await createClaudeMemFixture({ settingsPort: worker.port });
    const sessionId = createSessionId("cm-native-gated-off");
    const runtime = createTestAgentRuntime(
      sessionId,
      {
        mode: "yolo",
        taskType: "subagent_child",
        memory: { memoryPromptMode: "claude-mem", enabled: false, use: false },
        workingDirectory: join(root, "gated-off-repo"),
        titleGeneration: { enabled: false },
        compact: { enabled: false },
      },
      {
        eventStore: createTestSessionEventStore(),
        claudeMemClient: client,
        modelFactory: createTestModelFactory({
          async generateText() {
            return completedReply("Subagent reply without memory surfaces.");
          },
        } as never),
      },
    );
    await runtime.executeTurn("Run as a subagent child runtime");
    runtime.beginShutdown();
    await runtime.close();
    await waitForCaptures(client);
    expect(worker.requests).toEqual([]);
  });

  it("captures non-read-only tool completions and skips read-only, private, short, and failed turns", async () => {
    const worker = await startMockWorker((request, response) => {
      if (request.method === "GET" && request.pathname === "/api/context/inject") {
        sendText(response, 200, "TIMELINE_CAPTURE_TEST");
        return;
      }
      sendJson(response, 200, { status: "ok" });
    });
    const { root, client } = await createClaudeMemFixture({ settingsPort: worker.port });
    const workspace = join(root, "capture-repo");
    const modelQueue: Array<(callIndex: number) => ModelResult> = [];
    let call = 0;
    const captureSessionId = createSessionId("cm-native-capture");
    const runtime = createTestAgentRuntime(
      captureSessionId,
      {
        mode: "yolo",
        memory: { memoryPromptMode: "claude-mem", enabled: false, use: false },
        workingDirectory: workspace,
        titleGeneration: { enabled: false },
        compact: { enabled: false },
      },
      {
        eventStore: createTestSessionEventStore(),
        claudeMemClient: client,
        modelFactory: createTestModelFactory({
          async generateText() {
            call += 1;
            const next = modelQueue.shift();
            return next ? next(call) : completedReply("done");
          },
        } as never),
      },
    );

    // Normal turn: Read/Glob/Grep ignored, Edit captured.
    modelQueue.push((index) => {
      if (index === 1) {
        return {
          finishReason: "tool-calls",
          text: "",
          toolCalls: [
            memoryToolCall("r1", "Read", { file_path: join(workspace, "a.ts") }),
            memoryToolCall("r2", "Glob", { pattern: "**/*.ts" }),
            memoryToolCall("r3", "Grep", { pattern: "foo" }),
            memoryToolCall("e1", "Edit", {
              file_path: join(workspace, "a.ts"),
              old_string: "x",
              new_string: "y",
            }),
          ],
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        } as ModelResult;
      }
      return completedReply("Edited the file successfully.");
    });
    await runtime.executeTurn("Please edit the source file for me");
    await waitForCaptures(client);
    const observations = worker.requests.filter(
      (request) => request.pathname === "/api/sessions/observations",
    );
    expect(observations).toHaveLength(1);
    expect(observations[0]!.body).toMatchObject({
      contentSessionId: String(captureSessionId),
      tool_name: "Edit",
      tool_use_id: "e1",
      platformSource: "zcode",
    });
    expect(observations[0]!.body).not.toHaveProperty("native_tool_name");
    expect(
      worker.requests.filter((request) => request.pathname === "/api/sessions/summarize"),
    ).toHaveLength(1);

    // Short turn (<3 meaningful words): zero capture requests.
    const beforeShort = worker.requests.length;
    await runtime.executeTurn("hi there");
    await waitForCaptures(client);
    expect(worker.requests.length).toBe(beforeShort);

    // Private turn: zero capture requests.
    const beforePrivate = worker.requests.length;
    modelQueue.push((index) => {
      if (index % 2 === 1) {
        return {
          finishReason: "tool-calls",
          text: "",
          toolCalls: [
            memoryToolCall("p1", "Edit", {
              file_path: join(workspace, "secret.ts"),
              old_string: "a",
              new_string: "b",
            }),
          ],
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        } as ModelResult;
      }
      return completedReply("Private edit finished.");
    });
    await runtime.executeTurn("Please update <private>secret value</private> in the config file");
    await waitForCaptures(client);
    expect(worker.requests.length).toBe(beforePrivate);

    // Failed turn: init may be sent, but summarize and observations must not be.
    const beforeFailed = worker.requests.length;
    modelQueue.push(() => {
      throw new Error("model failed");
    });
    await expect(runtime.executeTurn("Please do a turn that fails midway")).rejects.toThrow();
    await waitForCaptures(client);
    const failedRequests = worker.requests.slice(beforeFailed);
    expect(failedRequests.some((request) => request.pathname === "/api/sessions/init")).toBe(true);
    expect(failedRequests.some((request) => request.pathname === "/api/sessions/summarize")).toBe(
      false,
    );

    // Cancelled turn: no summarize.
    const beforeCancelled = worker.requests.length;
    const abortController = new AbortController();
    modelQueue.push(() => {
      abortController.abort();
      throw new Error("aborted");
    });
    await expect(
      runtime.executeTurn("Please do a turn that gets cancelled", undefined, {
        abortSignal: abortController.signal,
      }),
    ).rejects.toThrow();
    await waitForCaptures(client);
    const cancelledRequests = worker.requests.slice(beforeCancelled);
    expect(
      cancelledRequests.some((request) => request.pathname === "/api/sessions/summarize"),
    ).toBe(false);
  });
});
