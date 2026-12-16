import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Logger } from "@zcode/contracts";

export type AntigravitySseMcpBridgeState = "connecting" | "ready" | "failed" | "closed";

export interface AntigravitySseMcpBridgeOptions {
  readonly name: string;
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly logger?: Logger;
  readonly requestTimeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const MAX_BODY_BYTES = 8 * 1024 * 1024;

interface PendingRequest {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface SseEvent {
  readonly event: string;
  readonly data: string;
}

/**
 * Ephemeral local Streamable HTTP MCP endpoint that translates JSON-RPC
 * requests to a legacy HTTP+SSE MCP server. It listens on 127.0.0.1:0 and is
 * disposed when its owning session closes or the server is disabled.
 */
export class AntigravitySseMcpBridge {
  readonly name: string;
  readonly upstreamUrl: string;
  readonly #headers: Record<string, string>;
  readonly #authToken: string;
  readonly #logger: Logger | undefined;
  readonly #requestTimeoutMs: number;
  readonly #fetch: typeof fetch;
  readonly #server: Server;
  readonly #pending = new Map<string, PendingRequest>();
  readonly #upstreamAbort = new AbortController();
  readonly #connected = Promise.withResolvers<string>();
  readonly #settled = Promise.withResolvers<void>();
  #state: AntigravitySseMcpBridgeState = "connecting";
  #localPort: number | undefined;
  #postUrl: string | undefined;
  #connectTask: Promise<void> | undefined;
  #closed = false;

  private constructor(options: AntigravitySseMcpBridgeOptions) {
    this.name = options.name;
    this.upstreamUrl = options.url;
    this.#headers = options.headers ? { ...options.headers } : {};
    this.#authToken = randomBytes(24).toString("hex");
    this.#logger = options.logger;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.#fetch = options.fetchImpl ?? globalThis.fetch;
    this.#server = createServer((request, response) => {
      void this.#handleLocalHttp(request, response).catch((error: unknown) => {
        this.#sendJsonError(response, 500, undefined, error);
      });
    });
    this.#connected.promise.catch(() => undefined);
  }

  static async create(options: AntigravitySseMcpBridgeOptions): Promise<AntigravitySseMcpBridge> {
    const bridge = new AntigravitySseMcpBridge(options);
    await bridge.#listen();
    bridge.#startUpstreamConnect();
    return bridge;
  }

  get state(): AntigravitySseMcpBridgeState {
    return this.#state;
  }

  get endpointUrl(): string {
    if (!this.#localPort) throw new Error("SSE MCP bridge is not listening yet");
    return `http://127.0.0.1:${this.#localPort}/mcp`;
  }

  get authHeader(): { readonly name: "Authorization"; readonly value: string } {
    return { name: "Authorization", value: `Bearer ${this.#authToken}` };
  }

  async waitForReady(signal?: AbortSignal): Promise<void> {
    if (this.#state === "ready" || this.#state === "failed" || this.#state === "closed") return;
    await waitForPromise(this.#settled.promise, signal);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#setState("closed");
    this.#upstreamAbort.abort();
    this.#rejectPending(new Error(`SSE MCP bridge "${this.name}" closed`));
    if (!this.#postUrl) {
      this.#connected.reject(new Error(`SSE MCP bridge "${this.name}" closed`));
    }
    // Avoid unhandled rejection when nobody awaits the connected promise.
    this.#connected.promise.catch(() => undefined);
    await new Promise<void>((resolve) => {
      this.#server.close(() => resolve());
      this.#server.closeAllConnections?.();
    }).catch(() => undefined);
  }

  async #listen(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.#server.once("error", reject);
      this.#server.listen(0, "127.0.0.1", () => {
        this.#server.off("error", reject);
        resolve();
      });
    });
    const address = this.#server.address() as AddressInfo | null;
    if (!address || typeof address === "string") {
      throw new Error(`SSE MCP bridge "${this.name}" failed to bind a local port`);
    }
    this.#localPort = address.port;
  }

  #setState(state: AntigravitySseMcpBridgeState): void {
    if (this.#state === state) return;
    this.#state = state;
    if (state === "ready" || state === "failed" || state === "closed") {
      this.#settled.resolve();
    }
  }

  #startUpstreamConnect(): void {
    if (this.#connectTask) return;
    this.#connectTask = this.#connectUpstream().catch(() => undefined);
  }

  async #connectUpstream(): Promise<void> {
    try {
      const response = await this.#fetch(this.upstreamUrl, {
        headers: {
          accept: "text/event-stream",
          "cache-control": "no-cache",
          ...this.#headers,
        },
        method: "GET",
        signal: this.#upstreamAbort.signal,
      });
      if (!response.ok || !response.body) {
        throw new Error(
          `Legacy SSE MCP server "${this.name}" responded with HTTP ${response.status}`,
        );
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (!this.#closed) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        buffer = this.#consumeSseBuffer(buffer);
      }
      if (!this.#closed && this.#state !== "ready") {
        throw new Error(`Legacy SSE MCP server "${this.name}" closed before sending an endpoint`);
      }
      if (!this.#closed) {
        throw new Error(`Legacy SSE MCP server "${this.name}" closed its event stream`);
      }
    } catch (error) {
      if (this.#closed) return;
      const normalized = error instanceof Error ? error : new Error(String(error));
      this.#logger?.warn("Antigravity legacy SSE MCP bridge connection failed", {
        errorMessage: normalized.message,
        module: "adapters.antigravity",
        serverName: this.name,
      });
      if (!this.#postUrl) {
        this.#connected.reject(normalized);
        this.#setState("failed");
      }
      this.#rejectPending(normalized);
    }
  }

  #consumeSseBuffer(initial: string): string {
    let buffer = initial;
    for (;;) {
      const match = /\r?\n\r?\n/u.exec(buffer);
      if (!match || match.index === undefined) return buffer;
      const block = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      const event = parseSseBlock(block);
      if (event) this.#handleUpstreamEvent(event);
    }
  }

  #handleUpstreamEvent(event: SseEvent): void {
    if (!this.#postUrl && (event.event === "endpoint" || looksLikeEndpoint(event))) {
      const rawEndpoint = event.data.trim();
      if (!rawEndpoint) return;
      try {
        this.#postUrl = new URL(rawEndpoint, this.upstreamUrl).toString();
      } catch {
        this.#logger?.warn("Antigravity legacy SSE MCP endpoint URL is invalid", {
          module: "adapters.antigravity",
          serverName: this.name,
        });
        this.#connected.reject(new Error("Invalid legacy SSE MCP endpoint URL"));
        this.#setState("failed");
        return;
      }
      this.#connected.resolve(this.#postUrl);
      this.#setState("ready");
      return;
    }
    if (!event.data.trim()) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(event.data);
    } catch {
      return;
    }
    this.#handleUpstreamPayload(parsed);
  }

  #handleUpstreamPayload(payload: unknown): void {
    if (Array.isArray(payload)) {
      for (const item of payload) this.#handleUpstreamPayload(item);
      return;
    }
    const record = asRecord(payload);
    if (!record || record.id === undefined) return;
    const key = String(record.id);
    const pending = this.#pending.get(key);
    if (!pending) return;
    this.#pending.delete(key);
    clearTimeout(pending.timer);
    if (record.error !== undefined) {
      pending.resolve({ error: record.error, id: record.id, jsonrpc: "2.0" });
      return;
    }
    pending.resolve({ id: record.id, jsonrpc: "2.0", result: record.result });
  }

  async #handleLocalHttp(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    if (pathname !== "/mcp") {
      response.writeHead(404, { "content-type": "text/plain" }).end("Not Found");
      return;
    }
    if (!this.#isAuthorized(request)) {
      response.writeHead(401, { "content-type": "text/plain" }).end("Unauthorized");
      return;
    }
    if (request.method === "DELETE") {
      response.writeHead(204).end();
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405, { allow: "POST, DELETE" }).end();
      return;
    }
    const rawBody = await readRequestBody(request);
    let payload: unknown;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      this.#sendJsonError(response, 400, null, new Error("Invalid JSON body"));
      return;
    }
    try {
      const result = await this.#forwardToLegacyServer(payload);
      if (result.kind === "accepted") {
        response.writeHead(202).end();
        return;
      }
      this.#sendJson(response, 200, result.payload);
    } catch (error) {
      this.#sendJsonError(response, 502, extractRequestIds(payload), error);
    }
  }

  #isAuthorized(request: IncomingMessage): boolean {
    const raw = request.headers.authorization;
    const header = Array.isArray(raw) ? raw[0] : raw;
    if (!header) return false;
    const expected = Buffer.from(`Bearer ${this.#authToken}`, "utf8");
    const actual = Buffer.from(header, "utf8");
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  }

  async #forwardToLegacyServer(
    payload: unknown,
  ): Promise<{ kind: "accepted" } | { kind: "response"; payload: unknown }> {
    if (Array.isArray(payload)) {
      const notifications: unknown[] = [];
      const requests: Record<string, unknown>[] = [];
      for (const item of payload) {
        if (isJsonRpcRequest(item)) requests.push(item);
        else notifications.push(item);
      }
      for (const item of notifications) await this.#postToUpstream(item);
      if (requests.length === 0) return { kind: "accepted" };
      const responses = await Promise.all(requests.map((item) => this.#sendUpstreamRequest(item)));
      return { kind: "response", payload: responses };
    }
    if (isJsonRpcRequest(payload)) {
      const response = await this.#sendUpstreamRequest(payload);
      return { kind: "response", payload: response };
    }
    await this.#postToUpstream(payload);
    return { kind: "accepted" };
  }

  async #sendUpstreamRequest(request: Record<string, unknown>): Promise<unknown> {
    const key = String(request.id);
    const pending = Promise.withResolvers<unknown>();
    const timer = setTimeout(() => {
      const existing = this.#pending.get(key);
      if (!existing) return;
      this.#pending.delete(key);
      existing.reject(new Error(`MCP request ${key} timed out`));
    }, this.#requestTimeoutMs);
    timer.unref?.();
    this.#pending.set(key, { resolve: pending.resolve, reject: pending.reject, timer });
    try {
      await this.#postToUpstream(request);
      return await pending.promise;
    } catch (error) {
      const existing = this.#pending.get(key);
      if (existing) {
        clearTimeout(existing.timer);
        this.#pending.delete(key);
      }
      throw error;
    }
  }

  async #postToUpstream(payload: unknown): Promise<void> {
    let postUrl: string;
    try {
      postUrl = this.#postUrl ?? (await waitForPromise(this.#connected.promise));
    } catch (error) {
      throw error instanceof Error ? error : new Error(String(error));
    }
    const response = await this.#fetch(postUrl, {
      body: JSON.stringify(payload),
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        ...this.#headers,
      },
      method: "POST",
      signal: this.#upstreamAbort.signal,
    });
    if (!response.ok) {
      throw new Error(`Legacy SSE MCP POST failed with HTTP ${response.status}`);
    }
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      const text = await response.text();
      if (text.trim()) {
        try {
          this.#handleUpstreamPayload(JSON.parse(text));
        } catch {
          // Ignore malformed direct response bodies; SSE remains authoritative.
        }
      }
    } else {
      await response.body?.cancel().catch(() => undefined);
    }
  }

  #rejectPending(error: Error): void {
    for (const [key, pending] of this.#pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.#pending.delete(key);
    }
  }

  #sendJson(response: ServerResponse, status: number, body: unknown): void {
    if (response.writableEnded) return;
    const text = JSON.stringify(body);
    response.writeHead(status, {
      "content-length": Buffer.byteLength(text),
      "content-type": "application/json",
    });
    response.end(text);
  }

  #sendJsonError(
    response: ServerResponse,
    status: number,
    id: unknown,
    error: unknown,
  ): void {
    const message = error instanceof Error ? error.message : String(error);
    this.#sendJson(response, status, {
      error: { code: -32603, message },
      id: id ?? null,
      jsonrpc: "2.0",
    });
  }
}

function looksLikeEndpoint(event: SseEvent): boolean {
  if (event.event !== "message") return false;
  const data = event.data.trim();
  return Boolean(data) && !data.startsWith("{") && !data.startsWith("[");
}

function parseSseBlock(block: string): SseEvent | undefined {
  let event = "message";
  const dataLines: string[] = [];
  for (const line of block.split(/\r?\n/u)) {
    if (!line || line.startsWith(":")) continue;
    const separator = line.indexOf(":");
    const field = separator === -1 ? line : line.slice(0, separator);
    const value =
      separator === -1
        ? ""
        : line.slice(separator + 1) + (line[separator + 1] === " " ? "" : "");
    const normalizedValue =
      separator !== -1 && line[separator + 1] === " " ? value.slice(1) : value;
    if (field === "event") event = normalizedValue.trim() || "message";
    else if (field === "data") dataLines.push(normalizedValue);
  }
  if (dataLines.length === 0) return undefined;
  return { event, data: dataLines.join("\n") };
}

async function readRequestBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.byteLength;
    if (total > MAX_BODY_BYTES) throw new Error("Request body too large");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function isJsonRpcRequest(value: unknown): value is Record<string, unknown> {
  const record = asRecord(value);
  return Boolean(
    record &&
      typeof record.method === "string" &&
      record.id !== undefined &&
      record.id !== null,
  );
}

function extractRequestIds(payload: unknown): unknown {
  if (Array.isArray(payload)) {
    const ids = payload.flatMap((item) => {
      const record = asRecord(item);
      return record && record.id !== undefined ? [record.id] : [];
    });
    return ids.length > 0 ? ids : null;
  }
  return asRecord(payload)?.id ?? null;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

async function waitForPromise<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return await promise;
  if (signal.aborted) throw abortError(signal);
  return await new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("Operation aborted");
}
