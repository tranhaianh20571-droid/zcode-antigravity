import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CLAUDE_MEM_BATCH_MAX_IDS,
  CLAUDE_MEM_CAPTURE_STRING_MAX_CHARS,
  CLAUDE_MEM_CAPTURE_TIMEOUT_MS,
  CLAUDE_MEM_CONTEXT_INJECT_MAX_CHARS,
  CLAUDE_MEM_CONTEXT_INJECT_TIMEOUT_MS,
  CLAUDE_MEM_DISABLED_TOOL_MESSAGE,
  CLAUDE_MEM_RULES_MAX_CHARS,
  CLAUDE_MEM_RULES_TIMEOUT_MS,
  CLAUDE_MEM_TOOL_RESPONSE_MAX_BYTES,
  type ClaudeMemRuntimeClientOptions,
} from "@zcode/contracts/claude-mem";
import { ClaudeMemRuntimeClient } from "../../adapters/src/claude-mem/index.js";

interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly pathname: string;
  readonly searchParams: URLSearchParams;
  readonly headers: IncomingMessage["headers"];
  readonly bodyText: string;
  readonly body: unknown;
}

type MockHandler = (request: RecordedRequest, response: ServerResponse) => void | Promise<void>;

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

async function writeSettings(root: string, settings: Record<string, unknown>): Promise<void> {
  const dataDir = join(root, "claude-mem");
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(dataDir, "settings.json"), JSON.stringify(settings, null, 2), "utf8");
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

function delayed(ms: number, callback: () => void): void {
  const timer = setTimeout(callback, ms);
  timer.unref?.();
}

async function startMockWorker(
  initialHandler: MockHandler = (_request, response) => {
    sendJson(response, 404, { error: "not_found" });
  },
): Promise<MockWorker> {
  const requests: RecordedRequest[] = [];
  let handler = initialHandler;
  const server: Server = createServer((req, res) => {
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
        url,
        pathname: parsed.pathname,
        searchParams: parsed.searchParams,
        headers: req.headers,
        bodyText,
        body,
      };
      requests.push(record);
      void Promise.resolve(handler(record, res)).catch(() => {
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
      handler = next;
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

function clientFor(
  root: string,
  port: number,
  overrides: Partial<ClaudeMemRuntimeClientOptions> = {},
): ClaudeMemRuntimeClient {
  return new ClaudeMemRuntimeClient({
    zcodeHome: root,
    env: {},
    ...overrides,
    timeouts: { toolMs: 1_000, ...(overrides.timeouts ?? {}) },
  });
}

async function enabledClient(
  root: string,
  worker: MockWorker,
  extraSettings: Record<string, unknown> = {},
  overrides: Partial<ClaudeMemRuntimeClientOptions> = {},
): Promise<ClaudeMemRuntimeClient> {
  await writeSettings(root, {
    enabled: true,
    workerPort: worker.port,
    ...extraSettings,
  });
  return clientFor(root, worker.port, overrides);
}

function recordBody(request: RecordedRequest): Record<string, unknown> {
  expect(request.body && typeof request.body === "object").toBe(true);
  return request.body as Record<string, unknown>;
}

describe("ClaudeMemRuntimeClient settings and port resolution", () => {
  it("resolves isolated settings, enabled/rules state and default port 37877 without a settings file", async () => {
    const root = await createTempRoot("zcode-cm-client-settings-");
    const client = new ClaudeMemRuntimeClient({ zcodeHome: root, env: {} });
    const state = await client.resolveSettings();
    expect(state).toEqual({
      enabled: false,
      rulesInjectMode: "file",
      workerPort: 37877,
      dataDir: join(root, "claude-mem"),
      settingsPath: join(root, "claude-mem", "settings.json"),
    });
    expect(await client.isEnabled()).toBe(false);
    expect(await client.getRulesInjectMode()).toBe("file");
  });

  it("prefers worker.port/worker.pid files, then top-level env block, then workerPort", async () => {
    const root = await createTempRoot("zcode-cm-client-port-");
    const dataDir = join(root, "claude-mem");
    await writeSettings(root, {
      enabled: true,
      workerPort: 41111,
      CLAUDE_MEM_WORKER_PORT: "41234",
      env: { CLAUDE_MEM_WORKER_PORT: "41235" },
    });
    const client = new ClaudeMemRuntimeClient({ zcodeHome: root, env: {} });
    expect((await client.resolveSettings()).workerPort).toBe(41234);

    await writeSettings(root, {
      enabled: true,
      workerPort: 41111,
      env: { CLAUDE_MEM_WORKER_PORT: "41235" },
    });
    expect((await client.resolveSettings()).workerPort).toBe(41235);

    await writeSettings(root, { enabled: true, workerPort: 41111 });
    expect((await client.resolveSettings()).workerPort).toBe(41111);

    await writeFile(join(dataDir, "worker.port"), "41236\n", "utf8");
    expect((await client.resolveSettings()).workerPort).toBe(41236);

    await rm(join(dataDir, "worker.port"), { force: true });
    await writeFile(
      join(dataDir, "worker.pid"),
      `${JSON.stringify({ pid: 1234, port: 41237 })}\n`,
      "utf8",
    );
    expect((await client.resolveSettings()).workerPort).toBe(41237);

    await rm(join(dataDir, "worker.pid"), { force: true });
    expect((await client.resolveSettings()).workerPort).toBe(41111);
  });

  it("resolves rulesInjectMode from top-level, env block, rulesInjectMode and defaults to file", async () => {
    const root = await createTempRoot("zcode-cm-client-rules-mode-");
    const client = new ClaudeMemRuntimeClient({ zcodeHome: root, env: {} });
    await writeSettings(root, {
      enabled: true,
      CLAUDE_MEM_RULES_INJECT_MODE: "smart",
      env: { CLAUDE_MEM_RULES_INJECT_MODE: "file" },
    });
    expect(await client.getRulesInjectMode()).toBe("smart");

    await writeSettings(root, {
      enabled: true,
      env: { CLAUDE_MEM_RULES_INJECT_MODE: "smart" },
      rulesInjectMode: "file",
    });
    expect(await client.getRulesInjectMode()).toBe("smart");

    await writeSettings(root, { enabled: true, rulesInjectMode: "smart" });
    expect(await client.getRulesInjectMode()).toBe("smart");

    await writeSettings(root, { enabled: true });
    expect(await client.getRulesInjectMode()).toBe("file");

    await writeSettings(root, { enabled: false });
    expect((await client.resolveSettings()).enabled).toBe(false);
  });
});

describe("ClaudeMemRuntimeClient context injection and smart rules", () => {
  it("calls GET /api/context/inject with upstream project/cwd/branch params and returns text", async () => {
    const root = await createTempRoot("zcode-cm-client-inject-");
    const worker = await startMockWorker((_request, response) => {
      sendText(response, 200, "recent project timeline");
    });
    const client = await enabledClient(root, worker);
    const result = await client.getContextInject({
      project: "my-project",
      cwd: "/workspace/my-project",
      branch: "feat/memory",
      sessionId: "sess-1",
      platformSource: "zcode",
    });
    expect(result).toBe("recent project timeline");
    expect(worker.requests).toHaveLength(1);
    const request = worker.requests[0]!;
    expect(request.method).toBe("GET");
    expect(request.pathname).toBe("/api/context/inject");
    expect(request.searchParams.get("project")).toBe("my-project");
    expect(request.searchParams.get("cwd")).toBe("/workspace/my-project");
    expect(request.searchParams.get("branch")).toBe("feat/memory");
    expect(request.searchParams.get("sessionId")).toBe("sess-1");
    expect(request.searchParams.get("platformSource")).toBe("zcode");

    await client.getContextInject({ projects: ["a", "b"], cwd: "/workspace/shared" });
    expect(worker.requests[1]!.searchParams.getAll("projects")).toEqual(["a", "b"]);
  });

  it("caps injected context at 25,000 chars with a truncation notice", async () => {
    const root = await createTempRoot("zcode-cm-client-inject-cap-");
    const worker = await startMockWorker((_request, response) => {
      sendText(response, 200, "中".repeat(30_000));
    });
    const client = await enabledClient(root, worker);
    const result = await client.getContextInject({ cwd: "/workspace" });
    expect(result).not.toBeNull();
    expect(result!.length).toBeLessThanOrEqual(CLAUDE_MEM_CONTEXT_INJECT_MAX_CHARS);
    expect(result).toContain("truncated");
    expect(result).toContain("25,000");
    expect(result).not.toContain("\uFFFD");
    expect(result!.startsWith("中")).toBe(true);
  });

  it("returns null silently on context injection timeout and offline/error worker", async () => {
    const root = await createTempRoot("zcode-cm-client-inject-timeout-");
    const worker = await startMockWorker((_request, response) => {
      delayed(2_500, () => {
        if (!response.writableEnded) sendText(response, 200, "late");
      });
    });
    const client = await enabledClient(root, worker);
    expect(CLAUDE_MEM_CONTEXT_INJECT_TIMEOUT_MS).toBe(1_500);
    const startedAt = Date.now();
    expect(await client.getContextInject({ cwd: "/workspace" })).toBeNull();
    const elapsed = Date.now() - startedAt;
    expect(elapsed).toBeGreaterThanOrEqual(1_300);
    expect(elapsed).toBeLessThan(2_500);

    worker.setHandler((_request, response) => sendJson(response, 500, { error: "boom" }));
    expect(await client.getContextInject({ cwd: "/workspace" })).toBeNull();

    await worker.close();
    expect(await client.getContextInject({ cwd: "/workspace" })).toBeNull();
  });

  it("makes zero network calls for smart rules in file mode", async () => {
    const root = await createTempRoot("zcode-cm-client-rules-file-");
    const worker = await startMockWorker((_request, response) => {
      sendJson(response, 200, { rules: [{ id: "r1", text: "should not be called" }] });
    });
    const client = await enabledClient(root, worker, { CLAUDE_MEM_RULES_INJECT_MODE: "file" });
    expect(await client.getSmartRules({ sessionId: "sess-1", prompt: "hello" })).toBeNull();
    expect(worker.requests).toHaveLength(0);
  });

  it("deduplicates smart rules per session, returns only new rules, and resets on compaction", async () => {
    const root = await createTempRoot("zcode-cm-client-rules-smart-");
    const worker = await startMockWorker((_request, response) => {
      sendJson(response, 200, {
        rules: [
          { id: "r1", text: "Always use pnpm" },
          { id: "r2", text: "Prefer small commits" },
        ],
      });
    });
    const client = await enabledClient(root, worker, { CLAUDE_MEM_RULES_INJECT_MODE: "smart" });
    const first = await client.getSmartRules({ sessionId: "sess-1", prompt: "hello", cwd: "/w" });
    expect(first).toBe("Always use pnpm\nPrefer small commits");
    const request = worker.requests[0]!;
    expect(request.method).toBe("POST");
    expect(request.pathname).toBe("/api/context/rules");
    expect(recordBody(request)).toMatchObject({ sessionId: "sess-1", q: "hello", cwd: "/w" });
    expect(recordBody(request)).not.toHaveProperty("contextRestarted");

    expect(await client.getSmartRules({ sessionId: "sess-1", prompt: "again" })).toBeNull();

    worker.setHandler((_request, response) => {
      sendJson(response, 200, {
        rules: [
          { id: "r1", text: "Always use pnpm" },
          { id: "r3", text: "Run typecheck before commit" },
        ],
      });
    });
    expect(await client.getSmartRules({ sessionId: "sess-1", prompt: "more" })).toBe(
      "Run typecheck before commit",
    );

    client.resetSession("sess-1");
    worker.setHandler((_request, response) => {
      sendJson(response, 200, {
        rules: [
          { id: "r1", text: "Always use pnpm" },
          { id: "r2", text: "Prefer small commits" },
        ],
      });
    });
    expect(await client.getSmartRules({ sessionId: "sess-1", prompt: "after compact" })).toBe(
      "Always use pnpm\nPrefer small commits",
    );
    expect(recordBody(worker.requests.at(-1)!)).toMatchObject({ contextRestarted: true });
    await client.getSmartRules({ sessionId: "sess-1", prompt: "next turn" });
    expect(recordBody(worker.requests.at(-1)!)).not.toHaveProperty("contextRestarted");
    expect(await client.getSmartRules({ sessionId: "sess-2", prompt: "other" })).toBe(
      "Always use pnpm\nPrefer small commits",
    );
  });

  it("parses the real claude-mem 17.13 rules response and forwards files", async () => {
    const root = await createTempRoot("zcode-cm-client-rules-real-");
    const worker = await startMockWorker((_request, response) => {
      sendJson(response, 200, { context: "## Rules\n- Use pnpm", matchedRuleIds: ["r1"] });
    });
    const client = await enabledClient(root, worker, { CLAUDE_MEM_RULES_INJECT_MODE: "smart" });
    expect(
      await client.getSmartRules({ sessionId: "s", prompt: "db", files: ["src/a.ts", " "] }),
    ).toBe("## Rules\n- Use pnpm");
    expect(recordBody(worker.requests[0]!)).toMatchObject({ q: "db", files: ["src/a.ts"] });
  });

  it("caps smart rules at 10,000 chars and returns null on 500ms timeout", async () => {
    const root = await createTempRoot("zcode-cm-client-rules-cap-");
    const worker = await startMockWorker((_request, response) => {
      sendText(response, 200, "规".repeat(12_000));
    });
    const client = await enabledClient(root, worker, { CLAUDE_MEM_RULES_INJECT_MODE: "smart" });
    const result = await client.getSmartRules({ sessionId: "sess-cap" });
    expect(result).not.toBeNull();
    expect(result!.length).toBeLessThanOrEqual(CLAUDE_MEM_RULES_MAX_CHARS);
    expect(result).toContain("truncated");
    expect(result).not.toContain("\uFFFD");

    expect(CLAUDE_MEM_RULES_TIMEOUT_MS).toBe(500);
    worker.setHandler((_request, response) => {
      delayed(1_200, () => {
        if (!response.writableEnded) sendText(response, 200, "late rule");
      });
    });
    const startedAt = Date.now();
    expect(await client.getSmartRules({ sessionId: "sess-timeout" })).toBeNull();
    const elapsed = Date.now() - startedAt;
    expect(elapsed).toBeGreaterThanOrEqual(400);
    expect(elapsed).toBeLessThan(1_200);
  });
});

describe("ClaudeMemRuntimeClient background capture", () => {
  it("fires all four session endpoints asynchronously without blocking the caller", async () => {
    const root = await createTempRoot("zcode-cm-client-capture-");
    const worker = await startMockWorker((_request, response) => {
      delayed(80, () => sendJson(response, 200, { status: "queued" }));
    });
    const client = await enabledClient(root, worker);
    const startedAt = Date.now();
    expect(
      client.captureSessionInit({
        sessionId: "sess-1",
        project: "proj",
        prompt: "hello",
        cwd: "/workspace",
        platformSource: "zcode",
      }),
    ).toBeUndefined();
    expect(
      client.captureObservation({
        sessionId: "sess-1",
        toolName: "Edit",
        nativeToolName: "edit_file",
        toolInput: { path: "a.ts" },
        toolResponse: { ok: true },
        cwd: "/workspace",
        toolUseId: "tool-1",
      }),
    ).toBeUndefined();
    expect(
      client.captureSummarize({
        sessionId: "sess-1",
        lastAssistantMessage: "finished",
        cwd: "/workspace",
      }),
    ).toBeUndefined();
    expect(
      client.captureSessionEnd({
        sessionId: "sess-1",
        reason: "completed",
        cwd: "/workspace",
      }),
    ).toBeUndefined();
    expect(Date.now() - startedAt).toBeLessThan(50);
    expect(worker.requests).toHaveLength(0);

    await client.flushPendingCaptures();
    expect(worker.requests.map((item) => item.pathname).sort()).toEqual([
      "/api/sessions/init",
      "/api/sessions/observations",
      "/api/sessions/session-end",
      "/api/sessions/summarize",
    ]);
    const byPath = new Map(worker.requests.map((item) => [item.pathname, item]));
    expect(recordBody(byPath.get("/api/sessions/init")!)).toMatchObject({
      contentSessionId: "sess-1",
      project: "proj",
      prompt: "hello",
      cwd: "/workspace",
    });
    expect(recordBody(byPath.get("/api/sessions/observations")!)).toMatchObject({
      contentSessionId: "sess-1",
      tool_name: "Edit",
      native_tool_name: "edit_file",
      tool_input: { path: "a.ts" },
      tool_response: { ok: true },
      tool_use_id: "tool-1",
    });
    expect(recordBody(byPath.get("/api/sessions/summarize")!)).toMatchObject({
      contentSessionId: "sess-1",
      last_assistant_message: "finished",
    });
    expect(recordBody(byPath.get("/api/sessions/session-end")!)).toMatchObject({
      contentSessionId: "sess-1",
      reason: "completed",
    });
  });

  it("truncates individual tool input/response strings to 16,000 chars without splitting surrogates", async () => {
    const root = await createTempRoot("zcode-cm-client-capture-trunc-");
    const worker = await startMockWorker((_request, response) => {
      sendJson(response, 200, { status: "queued" });
    });
    const client = await enabledClient(root, worker);
    const longInput = "中".repeat(20_000);
    const emoji = "😀".repeat(10_000);
    client.captureObservation({
      sessionId: "sess-trunc",
      toolName: "Write",
      toolInput: longInput,
      toolResponse: { output: emoji, nested: ["x".repeat(17_000)] },
    });
    await client.flushPendingCaptures();
    expect(worker.requests).toHaveLength(1);
    const body = recordBody(worker.requests[0]!);
    const toolInput = body.tool_input as string;
    expect(toolInput.length).toBe(CLAUDE_MEM_CAPTURE_STRING_MAX_CHARS);
    expect(toolInput).toBe(longInput.slice(0, CLAUDE_MEM_CAPTURE_STRING_MAX_CHARS));
    const toolResponse = body.tool_response as { output: string; nested: string[] };
    expect(toolResponse.output.length).toBeLessThanOrEqual(CLAUDE_MEM_CAPTURE_STRING_MAX_CHARS);
    expect(toolResponse.output.length).toBe(CLAUDE_MEM_CAPTURE_STRING_MAX_CHARS);
    const lastCode = toolResponse.output.charCodeAt(toolResponse.output.length - 1);
    expect(lastCode >= 0xd800 && lastCode <= 0xdbff).toBe(false);
    expect(toolResponse.nested[0]!.length).toBe(CLAUDE_MEM_CAPTURE_STRING_MAX_CHARS);
  });

  it("swallows capture errors with debug logging only, enforces 3,000ms timeout, and skips when disabled", async () => {
    const root = await createTempRoot("zcode-cm-client-capture-errors-");
    const worker = await startMockWorker((_request, response) => {
      sendJson(response, 500, { error: "boom" });
    });
    const logger = { debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const client = await enabledClient(root, worker, {}, { logger });
    expect(() => client.captureSessionInit({ sessionId: "sess-err", prompt: "hi" })).not.toThrow();
    await client.flushPendingCaptures();
    expect(logger.debug).toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();

    expect(CLAUDE_MEM_CAPTURE_TIMEOUT_MS).toBe(3_000);
    worker.setHandler((_request, response) => {
      delayed(300, () => {
        if (!response.writableEnded) sendJson(response, 200, { status: "queued" });
      });
    });
    const fastClient = await enabledClient(
      root,
      worker,
      {},
      { logger, timeouts: { captureMs: 50 } },
    );
    const startedAt = Date.now();
    fastClient.captureObservation({ sessionId: "sess-timeout", toolName: "Edit" });
    await fastClient.flushPendingCaptures();
    const elapsed = Date.now() - startedAt;
    expect(elapsed).toBeGreaterThanOrEqual(40);
    expect(elapsed).toBeLessThan(300);
    expect(logger.debug).toHaveBeenCalled();

    await writeSettings(root, { enabled: false, workerPort: worker.port });
    const requestsBefore = worker.requests.length;
    client.captureSessionInit({ sessionId: "sess-disabled", prompt: "hi" });
    await client.flushPendingCaptures();
    expect(worker.requests.length).toBe(requestsBefore);
  });
});

describe("ClaudeMemRuntimeClient memory tool backends", () => {
  it("calls the five memory endpoints with expected methods, params and bodies", async () => {
    const root = await createTempRoot("zcode-cm-client-tools-");
    const worker = await startMockWorker((request, response) => {
      switch (request.pathname) {
        case "/api/search":
          sendJson(response, 200, { observations: [{ id: "1", text: "found" }], total: 1 });
          return;
        case "/api/timeline":
          sendJson(response, 200, { observations: [{ id: "2", text: "nearby" }] });
          return;
        case "/api/observations/batch":
          sendJson(response, 200, [{ id: "1", text: "batch" }]);
          return;
        case "/api/transcript/segment":
          sendJson(response, 200, { segment: "transcript text" });
          return;
        case "/api/memory/save":
          sendJson(response, 200, { success: true, id: 9 });
          return;
        default:
          sendJson(response, 404, { error: "not_found" });
      }
    });
    const client = await enabledClient(root, worker);

    const searchResult = await client.memorySearch({
      query: "中文 query",
      project: "proj",
      limit: 5,
      offset: 2,
    });
    expect(JSON.parse(searchResult)).toMatchObject({ observations: [{ id: "1" }] });
    const searchRequest = worker.requests[0]!;
    expect(searchRequest.method).toBe("GET");
    expect(searchRequest.pathname).toBe("/api/search");
    expect(searchRequest.searchParams.get("query")).toBe("中文 query");
    expect(searchRequest.searchParams.get("project")).toBe("proj");
    expect(searchRequest.searchParams.get("limit")).toBe("5");
    expect(searchRequest.searchParams.get("offset")).toBe("2");

    const timelineResult = await client.memoryTimeline({
      anchor: "42",
      depthBefore: 2,
      depthAfter: 3,
      project: "proj",
    });
    expect(JSON.parse(timelineResult)).toMatchObject({ observations: [{ id: "2" }] });
    const timelineRequest = worker.requests[1]!;
    expect(timelineRequest.method).toBe("GET");
    expect(timelineRequest.pathname).toBe("/api/timeline");
    expect(timelineRequest.searchParams.get("anchor")).toBe("42");
    expect(timelineRequest.searchParams.get("depth_before")).toBe("2");
    expect(timelineRequest.searchParams.get("depth_after")).toBe("3");

    const batchResult = await client.memoryGetObservations({ ids: ["1", 2, "3"] });
    expect(JSON.parse(batchResult)).toEqual([{ id: "1", text: "batch" }]);
    const batchRequest = worker.requests[2]!;
    expect(batchRequest.method).toBe("POST");
    expect(batchRequest.pathname).toBe("/api/observations/batch");
    expect(recordBody(batchRequest)).toEqual({ ids: [1, 2, 3] });

    const segmentInput = { observation_id: 12, query: "what changed", project: "proj" };
    const segmentResult = await client.memoryTranscriptSegment(segmentInput);
    expect(JSON.parse(segmentResult)).toEqual({ segment: "transcript text" });
    const segmentRequest = worker.requests[3]!;
    expect(segmentRequest.method).toBe("POST");
    expect(segmentRequest.pathname).toBe("/api/transcript/segment");
    expect(recordBody(segmentRequest)).toEqual(segmentInput);

    const saveResult = await client.memorySave({
      text: "remember this decision",
      title: "Decision",
      project: "proj",
      metadata: { kind: "decision" },
      cwd: "/workspace",
    });
    expect(JSON.parse(saveResult)).toMatchObject({ success: true, id: 9 });
    const saveRequest = worker.requests[4]!;
    expect(saveRequest.method).toBe("POST");
    expect(saveRequest.pathname).toBe("/api/memory/save");
    expect(recordBody(saveRequest)).toEqual({
      text: "remember this decision",
      title: "Decision",
      project: "proj",
      metadata: { kind: "decision" },
      cwd: "/workspace",
    });
  });

  it("maps transcript segment to the real 17.13 wire body and surfaces HTTP 400 as structured error", async () => {
    const root = await createTempRoot("zcode-cm-client-http-errors-");
    const worker = await startMockWorker((request, response) => {
      if (request.pathname === "/api/transcript/segment") {
        const body = recordBody(request);
        if (typeof body.observation_id !== "number" || body.observation_id <= 0) {
          sendJson(response, 400, { error: "observation_id: Expected positive integer" });
          return;
        }
        sendJson(response, 200, { segment: "ok" });
        return;
      }
      if (request.pathname === "/api/search") {
        sendJson(response, 500, { error: `worker exploded ${"x".repeat(2000)}` });
        return;
      }
      sendJson(response, 404, { error: "not_found" });
    });
    const client = await enabledClient(root, worker);
    const segment = await client.memoryTranscriptSegment({
      observation_id: 7,
      query: "why",
      project: "proj",
      // Extra invented fields must never be forwarded to the real schema.
      ...({ sessionId: "sess-1", observationId: 9, start: 0 } as object),
    });
    expect(JSON.parse(segment)).toEqual({ segment: "ok" });
    expect(recordBody(worker.requests[0]!)).toEqual({
      observation_id: 7,
      query: "why",
      project: "proj",
    });

    worker.setHandler((_request, response) => {
      sendJson(response, 400, { error: "observation_id: Expected number, received string" });
    });
    const rejected = await client.memoryTranscriptSegment({ observation_id: 7 });
    expect(rejected).not.toContain("worker is unavailable");
    expect(JSON.parse(rejected)).toMatchObject({
      status: 400,
      error: expect.stringContaining("HTTP 400"),
      message: "observation_id: Expected number, received string",
    });

    worker.setHandler((_request, response) => {
      sendJson(response, 500, { error: `worker exploded ${"x".repeat(2000)}` });
    });
    const serverError = await client.memorySearch({ query: "x" });
    const parsedServerError = JSON.parse(serverError) as {
      status: number;
      message: string;
    };
    expect(parsedServerError.status).toBe(500);
    expect(parsedServerError.message.length).toBeLessThanOrEqual(500);
    expect(parsedServerError.message).toContain("worker exploded");
  });

  it("caps observations batch at 20 IDs and returns a hint for omitted extras", async () => {
    const root = await createTempRoot("zcode-cm-client-batch-cap-");
    const worker = await startMockWorker((_request, response) => {
      sendJson(response, 200, [{ id: "1", text: "ok" }]);
    });
    const client = await enabledClient(root, worker);
    expect(CLAUDE_MEM_BATCH_MAX_IDS).toBe(20);
    const ids = Array.from({ length: 25 }, (_, index) => index + 1);
    const result = await client.memoryGetObservations({ ids });
    const request = worker.requests[0]!;
    const body = recordBody(request);
    expect(body.ids).toEqual(ids.slice(0, 20));
    expect((body.ids as unknown[]).length).toBe(20);
    expect(result).toContain("ok");
    expect(result).toContain("5 extra ID(s) omitted");
    expect(result).toContain("at most 20 IDs");
    expect(Buffer.byteLength(result, "utf8")).toBeLessThanOrEqual(
      CLAUDE_MEM_TOOL_RESPONSE_MAX_BYTES,
    );
  });

  it("applies 32 KB record-aware truncation to Chinese records without slicing records or multi-byte chars", async () => {
    const root = await createTempRoot("zcode-cm-client-32kb-");
    const records = Array.from({ length: 60 }, (_, index) => ({
      id: String(index + 1),
      title: `记录 ${index + 1}`,
      text: `中文内容-${index + 1}-${"汉".repeat(800)}`,
      facts: [`事实 ${index + 1}`],
    }));
    const worker = await startMockWorker((request, response) => {
      if (request.pathname === "/api/search") {
        sendJson(response, 200, {
          results: { observations: records, sessions: [], prompts: [] },
          total: records.length,
          usedChroma: false,
        });
        return;
      }
      sendJson(response, 404, { error: "not_found" });
    });
    const client = await enabledClient(root, worker);
    const result = await client.memorySearch({ query: "中文" });
    expect(CLAUDE_MEM_TOOL_RESPONSE_MAX_BYTES).toBe(32 * 1024);
    expect(Buffer.byteLength(result, "utf8")).toBeLessThanOrEqual(
      CLAUDE_MEM_TOOL_RESPONSE_MAX_BYTES,
    );
    expect(result).not.toContain("\uFFFD");
    const parsed = JSON.parse(result) as {
      results: { observations: Array<Record<string, unknown>> };
      truncated: boolean;
      omittedCount: number;
      hint: string;
      total: number;
    };
    expect(parsed.truncated).toBe(true);
    expect(parsed.omittedCount).toBeGreaterThan(0);
    expect(parsed.hint).toContain(`${parsed.omittedCount} more omitted, narrow query / paginate`);
    expect(parsed.results.observations.length).toBe(records.length - parsed.omittedCount);
    expect(parsed.results.observations).toEqual(
      records.slice(0, parsed.results.observations.length),
    );
    expect(parsed.total).toBe(records.length);
  });

  it("truncates root array batch responses at whole-record boundaries and drops oversized single records", async () => {
    const root = await createTempRoot("zcode-cm-client-32kb-array-");
    const records = Array.from({ length: 40 }, (_, index) => ({
      id: String(index + 1),
      text: `批量记录-${index + 1}-${"中".repeat(600)}`,
    }));
    const worker = await startMockWorker((request, response) => {
      if (request.pathname === "/api/observations/batch") {
        const body = request.body as { ids?: unknown[] } | undefined;
        if (Array.isArray(body?.ids) && body.ids.length === 1 && body.ids[0] === 999) {
          sendJson(response, 200, [{ id: "999", text: "汉".repeat(20_000) }]);
          return;
        }
        sendJson(response, 200, records);
        return;
      }
      sendJson(response, 404, { error: "not_found" });
    });
    const client = await enabledClient(root, worker);
    const result = await client.memoryGetObservations({ ids: [1, 2, 3] });
    expect(Buffer.byteLength(result, "utf8")).toBeLessThanOrEqual(
      CLAUDE_MEM_TOOL_RESPONSE_MAX_BYTES,
    );
    expect(result).not.toContain("\uFFFD");
    const splitAt = result.lastIndexOf("\n\n");
    expect(splitAt).toBeGreaterThan(0);
    const kept = JSON.parse(result.slice(0, splitAt)) as Array<Record<string, unknown>>;
    const hint = result.slice(splitAt + 2);
    expect(kept.length).toBeLessThan(records.length);
    expect(kept).toEqual(records.slice(0, kept.length));
    expect(hint).toContain(`${records.length - kept.length} more omitted, narrow query / paginate`);

    const oversized = await client.memoryGetObservations({ ids: [999] });
    expect(Buffer.byteLength(oversized, "utf8")).toBeLessThanOrEqual(
      CLAUDE_MEM_TOOL_RESPONSE_MAX_BYTES,
    );
    const oversizedSplitAt = oversized.lastIndexOf("\n\n");
    expect(JSON.parse(oversized.slice(0, oversizedSplitAt))).toEqual([]);
    expect(oversized.slice(oversizedSplitAt + 2)).toContain(
      "1 more omitted, narrow query / paginate",
    );
  });

  it("bounds non-JSON text responses to 32 KB without breaking multi-byte characters", async () => {
    const root = await createTempRoot("zcode-cm-client-32kb-text-");
    const worker = await startMockWorker((_request, response) => {
      sendText(response, 200, "中文文本".repeat(5_000));
    });
    const client = await enabledClient(root, worker);
    const result = await client.memoryTimeline({ anchor: "1" });
    expect(Buffer.byteLength(result, "utf8")).toBeLessThanOrEqual(
      CLAUDE_MEM_TOOL_RESPONSE_MAX_BYTES,
    );
    expect(result).not.toContain("\uFFFD");
    expect(result).toContain("narrow query / paginate");
  });

  it("bounds MCP content text payloads (timeline) to 32 KB with valid JSON and a truncation hint", async () => {
    const root = await createTempRoot("zcode-cm-client-32kb-content-");
    const worker = await startMockWorker((_request, response) => {
      sendJson(response, 200, {
        content: [{ type: "text", text: `# Timeline\n\n${"时间线内容".repeat(8_000)}` }],
      });
    });
    const client = await enabledClient(root, worker);
    const result = await client.memoryTimeline({ query: "时间线" });
    expect(Buffer.byteLength(result, "utf8")).toBeLessThanOrEqual(
      CLAUDE_MEM_TOOL_RESPONSE_MAX_BYTES,
    );
    expect(result).not.toContain("\uFFFD");
    const parsed = JSON.parse(result) as {
      content: Array<{ type: string; text: string; truncated?: boolean }>;
      hint?: string;
    };
    expect(parsed.content[0]?.truncated).toBe(true);
    expect(parsed.content[0]?.text).toContain("truncated; narrow query / paginate");
    expect(parsed.content[0]?.text.startsWith("# Timeline")).toBe(true);
  });

  it("degrades tool calls silently with a friendly message when disabled or offline", async () => {
    const root = await createTempRoot("zcode-cm-client-tools-offline-");
    const worker = await startMockWorker((_request, response) => {
      sendJson(response, 200, { ok: true });
    });
    const client = await enabledClient(root, worker);
    await worker.close();
    const offlineResults = await Promise.all([
      client.memorySearch({ query: "x" }),
      client.memoryTimeline({ anchor: "1" }),
      client.memoryGetObservations({ ids: [1] }),
      client.memoryTranscriptSegment({ sessionId: "s1" }),
      client.memorySave({ text: "hello" }),
    ]);
    for (const result of offlineResults) {
      expect(result).toContain("claude-mem worker is unavailable");
      expect(result).toContain("offline");
    }

    const disabledRoot = await createTempRoot("zcode-cm-client-tools-disabled-");
    const disabledWorker = await startMockWorker((_request, response) => {
      sendJson(response, 200, { ok: true });
    });
    await writeSettings(disabledRoot, { enabled: false, workerPort: disabledWorker.port });
    const disabledClient = clientFor(disabledRoot, disabledWorker.port);
    const disabledResult = await disabledClient.memorySearch({ query: "x" });
    expect(disabledResult).toBe(CLAUDE_MEM_DISABLED_TOOL_MESSAGE);
    expect(disabledResult).toContain("claude-mem is disabled");
    expect(disabledWorker.requests).toHaveLength(0);
  });
});
