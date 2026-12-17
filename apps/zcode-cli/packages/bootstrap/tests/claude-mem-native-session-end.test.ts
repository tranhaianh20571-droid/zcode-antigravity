import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSessionId, type SessionId } from "@zcode/contracts";
import { createSqliteSessionStore } from "@zcode/adapters/storage";
import { closeSessionRuntime } from "../src/zcode-protocol/session-residency.js";
import type {
  ZCodeProtocolAgentServerContext,
  ZCodeProtocolSessionRecord,
} from "../src/zcode-protocol/server-types.js";
import {
  createRegistryBackedTestApp,
  createTestProviderRegistry,
} from "./helpers/registry-backed-test-app.js";

interface RecordedRequest {
  readonly method: string;
  readonly pathname: string;
  readonly body: Record<string, unknown> | undefined;
}

interface MockWorker {
  readonly port: number;
  readonly requests: RecordedRequest[];
  close(): Promise<void>;
}

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) {
    try {
      await run();
    } catch {
      // cleanup continues
    }
  }
});

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
  });
  response.end(text);
}

async function startMockWorker(): Promise<MockWorker> {
  const requests: RecordedRequest[] = [];
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });
    req.on("end", () => {
      const bodyText = Buffer.concat(chunks).toString("utf8");
      let body: unknown;
      try {
        body = bodyText ? JSON.parse(bodyText) : undefined;
      } catch {
        body = undefined;
      }
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      requests.push({
        body:
          body && typeof body === "object" && !Array.isArray(body)
            ? (body as Record<string, unknown>)
            : undefined,
        method: req.method ?? "GET",
        pathname: url.pathname,
      });
      if (url.pathname === "/api/context/inject") {
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        res.end("NATIVE_SESSION_END_TIMELINE");
        return;
      }
      sendJson(res, 200, { ok: true });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("mock worker failed to bind");
  const worker: MockWorker = {
    port: address.port,
    requests,
    async close() {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
  cleanup.push(() => worker.close());
  return worker;
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function createNativeFixture(worker: MockWorker) {
  const root = await mkdtemp(join(tmpdir(), "zcode-cm-native-session-end-"));
  cleanup.push(() => rm(root, { force: true, recursive: true }).catch(() => undefined));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  const zcodeHome = join(root, "zcode-home");
  const storageDir = join(root, "storage");
  for (const dir of [home, workspace, zcodeHome, storageDir]) {
    await mkdir(dir, { recursive: true });
  }
  await mkdir(join(zcodeHome, "claude-mem"), { recursive: true });
  await writeFile(
    join(zcodeHome, "claude-mem", "settings.json"),
    JSON.stringify({ enabled: true, rulesInjectMode: "file", workerPort: worker.port }),
    "utf8",
  );
  const sessionId = createSessionId("cm-native-session-end");
  const store = await createSqliteSessionStore({ dbPath: join(root, "sessions.sqlite") });
  cleanup.push(async () => store.close());
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    ZCODE_HOME: zcodeHome,
    ZCODE_STORAGE_DIR: storageDir,
  };
  const app = await createRegistryBackedTestApp({
    claudeMemEnabled: true,
    env,
    modelExecutor: {
      async generateText() {
        return {
          finishReason: "stop" as const,
          text: "Native memory turn completed.",
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        };
      },
    },
    providerRegistry: createTestProviderRegistry(),
    runtimeConfig: {
      compact: { enabled: false },
      mcp: { enabled: false },
      memory: { enabled: false },
      mode: "build",
      modelSelection: {
        modelId: "glm-4.6",
        options: { reasoningLevel: "low" },
        providerId: "zai",
      },
      titleGeneration: { enabled: false },
      workingDirectory: workspace,
    },
    sessionId,
    sessionStore: store,
    skipUserConfig: true,
  });
  cleanup.push(async () => app.close?.());
  return { app, sessionId, store, workspace };
}

function createSessionReleaseContext(
  app: Awaited<ReturnType<typeof createNativeFixture>>["app"],
  sessionId: SessionId,
  workspace: string,
): ZCodeProtocolAgentServerContext {
  const record = {
    app,
    eventStore: { deleteSession: async () => {} },
    persistence: "immediate",
    unsubscribe: () => {},
    updatedAt: 0,
    workspace: { workspaceKey: workspace, workspacePath: workspace },
  } as unknown as ZCodeProtocolSessionRecord;
  return {
    deps: {},
    logger: { info() {}, warn() {} },
    notify: () => {},
    sessions: new Map([[String(sessionId), record]]),
    v4Gateway: {
      disposeSession: () => {},
      finishSessionRelease: async () => {},
      releaseSessionProjection: async () => {},
    },
  } as unknown as ZCodeProtocolAgentServerContext;
}

describe("native ZCode session-end coverage", () => {
  it.each([
    { deleted: true, label: "delete/archive" },
    { deleted: false, label: "close" },
  ])(
    "$label sends exactly one session-end per session",
    async ({ deleted }) => {
      const worker = await startMockWorker();
      const { app, sessionId, store, workspace } = await createNativeFixture(worker);
      await app.runtime.executeTurn("Please update the native session before closing");
      await waitFor(
        () => worker.requests.some((request) => request.pathname === "/api/sessions/summarize"),
        5_000,
        "native summarize capture",
      );
      const context = createSessionReleaseContext(app, sessionId, workspace);
      await closeSessionRuntime(context, String(sessionId), deleted);
      // 同一会话重复关闭不得重复发送 session-end。
      await closeSessionRuntime(context, String(sessionId), deleted);
      await waitFor(
        () => worker.requests.some((request) => request.pathname === "/api/sessions/session-end"),
        5_000,
        "native session-end",
      );
      await new Promise((resolve) => setTimeout(resolve, 80));
      const ends = worker.requests.filter(
        (request) => request.pathname === "/api/sessions/session-end",
      );
      expect(ends).toHaveLength(1);
      expect(ends[0]?.body).toMatchObject({
        contentSessionId: String(sessionId),
        platformSource: "zcode",
      });
    },
  );
});
