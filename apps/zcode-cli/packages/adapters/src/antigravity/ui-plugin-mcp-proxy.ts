import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type {
  Logger,
  McpToolCallResult,
  McpToolDescriptor,
  McpPort,
} from "@zcode/contracts";
import type {
  McpAppsContentBlock,
  McpAppsSamplingParams,
  McpAppsSamplingResult,
} from "@zcode/shared/mcp-apps";
import { isAppVisibleTool, isModelVisibleTool } from "./ui-plugin-classifier.js";
import {
  activeCallKey,
  asRecord,
  delay,
  formatAntigravityUiModelContextBlock,
  jsonRpcError,
  normalizeModelContextUpdate,
  ProxyJsonRpcError,
  raceAbort,
  readRequestBody,
  toWireTool,
  type JsonRecord,
} from "./ui-plugin-mcp-proxy-helpers.js";

export {
  ANTIGRAVITY_UI_PLUGIN_CONTEXT_BLOCK_TITLE,
  formatAntigravityUiModelContextBlock,
} from "./ui-plugin-mcp-proxy-helpers.js";

const DEFAULT_TOOL_PROBE_TIMEOUT_MS = 5_000;

export interface AntigravityUiPluginSamplingRequest {
  readonly sessionId: string;
  readonly serverName: string;
  readonly pluginId?: string;
  readonly params: McpAppsSamplingParams;
  readonly signal: AbortSignal;
}

export type AntigravityUiPluginSamplingHandler = (
  input: AntigravityUiPluginSamplingRequest,
) => Promise<McpAppsSamplingResult>;

export interface AntigravityUiPluginPanelEventBase {
  readonly sessionId: string;
  readonly serverName: string;
  readonly pluginId?: string;
  readonly toolName: string;
  readonly toolCallId: string;
  readonly requestId: string | number;
  readonly ui?: McpToolDescriptor["ui"];
  readonly description?: string;
}

export type AntigravityUiPluginPanelEvent =
  | (AntigravityUiPluginPanelEventBase & {
      readonly kind: "ontoolinput";
      readonly arguments: Record<string, unknown>;
    })
  | (AntigravityUiPluginPanelEventBase & {
      readonly kind: "ontoolresult";
      readonly result: McpToolCallResult;
      readonly durationMs: number;
    })
  | (AntigravityUiPluginPanelEventBase & {
      readonly kind: "cancelled";
      readonly reason?: string;
    });

export interface AntigravityUiCanvasModelContextUpdate {
  readonly content?: readonly McpAppsContentBlock[];
  readonly structuredContent?: unknown;
  readonly text?: string;
  readonly toolCallId?: string;
  readonly pluginId?: string;
}

export interface AntigravityUiPendingModelContext {
  readonly sessionId: string;
  readonly serverName: string;
  readonly pluginId?: string;
  readonly toolCallId?: string;
  readonly text: string;
  readonly structuredContent?: unknown;
}

export interface AntigravityUiPluginExposeResult {
  readonly url: string;
  readonly authorizationHeader: string;
}

export interface AntigravityUiPluginMcpProxyOptions {
  readonly mcpPort: McpPort;
  readonly logger?: Logger;
  readonly resolvePluginId?: (serverName: string) => string | undefined;
  readonly samplingHandler?: AntigravityUiPluginSamplingHandler;
  readonly onPanelEvent?: (event: AntigravityUiPluginPanelEvent) => void | Promise<void>;
  readonly toolProbeTimeoutMs?: number;
}

interface ProxySessionState {
  readonly sessionId: string;
  readonly token: string;
  readonly servers: Set<string>;
}

interface ActiveToolCall {
  readonly base: AntigravityUiPluginPanelEventBase;
  readonly controller: AbortController;
  readonly startedAt: number;
  cancelled: boolean;
  cancellationEmitted: boolean;
}

/**
 * ZCode 本机 UI 插件 MCP Proxy（Ticket 08）。
 *
 * Antigravity 通过 ACP `mcpServers` 拿到的是绑定到 ZCode 存活会话的临时
 * Streamable HTTP 端点；代理不启动第二份插件进程，所有 tools/list / tools/call /
 * resources 请求都转给 ZCode 自己的 `McpPort` 单连接，保证画布与模型共享同一份内存状态。
 */
export class AntigravityUiPluginMcpProxy {
  readonly #options: AntigravityUiPluginMcpProxyOptions;
  readonly #server: Server;
  readonly #sessionsById = new Map<string, ProxySessionState>();
  readonly #sessionsByToken = new Map<string, ProxySessionState>();
  readonly #panelListeners = new Set<
    (event: AntigravityUiPluginPanelEvent) => void | Promise<void>
  >();
  readonly #activeCalls = new Map<string, ActiveToolCall>();
  readonly #pendingModelContexts = new Map<
    string,
    Map<string, AntigravityUiPendingModelContext>
  >();
  #listenTask: Promise<void> | undefined;
  #localPort: number | undefined;
  #closed = false;

  constructor(options: AntigravityUiPluginMcpProxyOptions) {
    this.#options = options;
    if (options.onPanelEvent) this.#panelListeners.add(options.onPanelEvent);
    this.#server = createServer((request, response) => {
      void this.#handleHttpRequest(request, response).catch((error: unknown) => {
        this.#sendJsonError(response, 500, undefined, error);
      });
    });
  }

  subscribePanelEvents(
    listener: (event: AntigravityUiPluginPanelEvent) => void | Promise<void>,
  ): () => void {
    this.#panelListeners.add(listener);
    return () => {
      this.#panelListeners.delete(listener);
    };
  }

  get listening(): boolean {
    return this.#localPort !== undefined;
  }

  get port(): number | undefined {
    return this.#localPort;
  }

  async exposeServer(sessionId: string, serverName: string): Promise<AntigravityUiPluginExposeResult> {
    if (this.#closed) throw new Error("Antigravity UI plugin MCP proxy is closed");
    const sessionKey = sessionId.trim();
    const serverKey = serverName.trim();
    if (!sessionKey) throw new Error("UI plugin proxy requires a sessionId");
    if (!serverKey) throw new Error("UI plugin proxy requires a serverName");
    await this.#ensureListening();
    let session = this.#sessionsById.get(sessionKey);
    if (!session) {
      const token = randomBytes(32).toString("hex");
      session = { sessionId: sessionKey, servers: new Set(), token };
      this.#sessionsById.set(sessionKey, session);
      this.#sessionsByToken.set(token, session);
    }
    session.servers.add(serverKey);
    const port = this.#localPort;
    if (port === undefined) throw new Error("UI plugin proxy failed to bind a loopback port");
    return {
      authorizationHeader: `Bearer ${session.token}`,
      url: `http://127.0.0.1:${port}/mcp/${encodeURIComponent(serverKey)}`,
    };
  }

  async releaseSession(sessionId: string): Promise<void> {
    const sessionKey = sessionId.trim();
    const session = this.#sessionsById.get(sessionKey);
    if (!session) return;
    this.#sessionsById.delete(sessionKey);
    this.#sessionsByToken.delete(session.token);
    session.servers.clear();
    this.#pendingModelContexts.delete(sessionKey);
    const calls = [...this.#activeCalls.entries()].filter(
      ([, call]) => call.base.sessionId === sessionKey,
    );
    for (const [key] of calls) {
      await this.#cancelActiveCall(key, "session_closed");
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const [key] of this.#activeCalls.entries()) {
      await this.#cancelActiveCall(key, "proxy_closed");
    }
    this.#sessionsById.clear();
    this.#sessionsByToken.clear();
    this.#pendingModelContexts.clear();
    this.#panelListeners.clear();
    await new Promise<void>((resolve) => {
      this.#server.close(() => resolve());
      this.#server.closeAllConnections?.();
    }).catch(() => undefined);
    this.#localPort = undefined;
  }

  /** 读取 ZCode 存活 MCP 连接上的工具列表（等待首次连接，不新建第二连接）。 */
  async listLiveTools(
    serverName: string,
    options: { waitTimeoutMs?: number } = {},
  ): Promise<McpToolDescriptor[]> {
    const port = this.#options.mcpPort;
    const timeoutMs = options.waitTimeoutMs ?? DEFAULT_TOOL_PROBE_TIMEOUT_MS;
    let snapshot = this.#readToolSnapshot(serverName);
    const probeDeadline = Date.now() + Math.min(timeoutMs, 250);
    while (!snapshot && Date.now() < probeDeadline) {
      await delay(25);
      snapshot = this.#readToolSnapshot(serverName);
    }
    if (!snapshot || snapshot.status.status === "connecting") {
      try {
        await port.waitForServer?.(serverName, { timeoutMs });
      } catch {
        // Fall back to the current snapshot below.
      }
      snapshot = this.#readToolSnapshot(serverName);
    }
    if (snapshot?.tools) return [...snapshot.tools];
    try {
      const tools = await port.listTools();
      return tools.filter((tool) => tool.serverName === serverName);
    } catch {
      return [];
    }
  }

  recordCanvasModelContext(
    sessionId: string,
    serverName: string,
    contextUpdate: AntigravityUiCanvasModelContextUpdate,
  ): void {
    const sessionKey = sessionId.trim();
    const serverKey = serverName.trim();
    if (!sessionKey || !serverKey) return;
    const normalized = normalizeModelContextUpdate(contextUpdate);
    let servers = this.#pendingModelContexts.get(sessionKey);
    if (!normalized) {
      servers?.delete(serverKey);
      if (servers?.size === 0) this.#pendingModelContexts.delete(sessionKey);
      return;
    }
    if (!servers) {
      servers = new Map();
      this.#pendingModelContexts.set(sessionKey, servers);
    }
    const pluginId = contextUpdate.pluginId?.trim() || this.#resolvePluginId(serverKey);
    servers.set(serverKey, {
      ...(pluginId ? { pluginId } : {}),
      ...(contextUpdate.toolCallId?.trim() ? { toolCallId: contextUpdate.toolCallId.trim() } : {}),
      ...(normalized.structuredContent !== undefined
        ? { structuredContent: normalized.structuredContent }
        : {}),
      serverName: serverKey,
      sessionId: sessionKey,
      text: normalized.text,
    });
  }

  consumePendingModelContexts(sessionId: string): readonly AntigravityUiPendingModelContext[] {
    const sessionKey = sessionId.trim();
    const servers = this.#pendingModelContexts.get(sessionKey);
    if (!servers) return [];
    const updates = [...servers.values()];
    this.#pendingModelContexts.delete(sessionKey);
    return updates;
  }

  consumeModelContextBlock(sessionId: string): string | undefined {
    const updates = this.consumePendingModelContexts(sessionId);
    return updates.length > 0 ? formatAntigravityUiModelContextBlock(updates) : undefined;
  }

  async handleCanvasCallServerTool(
    serverName: string,
    toolName: string,
    args: Record<string, unknown> = {},
    options: { signal?: AbortSignal } = {},
  ): Promise<McpToolCallResult> {
    const descriptor = await this.#requireLiveTool(serverName, toolName);
    if (!isAppVisibleTool(descriptor)) {
      throw new Error(
        `MCP tool ${serverName}/${toolName} is not callable by the app surface`,
      );
    }
    return await this.#options.mcpPort.callTool(
      { arguments: args, serverName, toolName },
      {
        ...(descriptor.timeoutMs ? { timeoutMs: descriptor.timeoutMs } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      },
    );
  }

  async handleCanvasSampling(
    serverName: string,
    params: McpAppsSamplingParams,
    options: {
      sessionId?: string;
      signal?: AbortSignal;
      samplingHandler?: AntigravityUiPluginSamplingHandler;
    } = {},
  ): Promise<McpAppsSamplingResult> {
    const handler = options.samplingHandler ?? this.#options.samplingHandler;
    if (!handler) throw new Error("MCP sampling handler is not configured");
    const signal = options.signal ?? new AbortController().signal;
    signal.throwIfAborted();
    const pluginId = this.#resolvePluginId(serverName);
    return await handler({
      ...(pluginId ? { pluginId } : {}),
      params,
      serverName,
      sessionId: options.sessionId?.trim() ?? "",
      signal,
    });
  }

  async #ensureListening(): Promise<void> {
    if (this.#localPort !== undefined) return;
    this.#listenTask ??= new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        this.#server.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        this.#server.off("error", onError);
        const address = this.#server.address() as AddressInfo | null;
        if (!address || typeof address === "string") {
          reject(new Error("UI plugin proxy failed to bind a loopback port"));
          return;
        }
        this.#localPort = address.port;
        resolve();
      };
      this.#server.once("error", onError);
      this.#server.once("listening", onListening);
      this.#server.listen(0, "127.0.0.1");
    });
    try {
      await this.#listenTask;
    } catch (error) {
      this.#listenTask = undefined;
      throw error;
    }
  }

  #readToolSnapshot(serverName: string) {
    try {
      return this.#options.mcpPort.getToolSnapshot?.()?.[serverName];
    } catch {
      return undefined;
    }
  }

  #resolvePluginId(serverName: string): string | undefined {
    const resolved = this.#options.resolvePluginId?.(serverName)?.trim();
    return resolved || undefined;
  }

  async #requireLiveTool(serverName: string, toolName: string): Promise<McpToolDescriptor> {
    const tools = await this.listLiveTools(serverName);
    const descriptor = tools.find((tool) => tool.toolName === toolName);
    if (!descriptor) {
      throw new Error(`MCP tool not found on server ${serverName}: ${toolName}`);
    }
    return descriptor;
  }

  async #emitPanelEvent(event: AntigravityUiPluginPanelEvent): Promise<void> {
    const listeners = [...this.#panelListeners];
    for (const listener of listeners) {
      try {
        await listener(event);
      } catch (error) {
        this.#warn("Antigravity UI plugin panel event listener failed", {
          errorMessage: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  async #cancelActiveCall(key: string, reason: string): Promise<boolean> {
    const call = this.#activeCalls.get(key);
    if (!call) return false;
    if (!call.cancelled) {
      call.cancelled = true;
      call.controller.abort(new Error(reason));
      if (!call.cancellationEmitted) {
        call.cancellationEmitted = true;
        await this.#emitPanelEvent({
          ...call.base,
          kind: "cancelled",
          reason,
        });
      }
    }
    return true;
  }

  async #handleHttpRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const match = /^\/mcp\/([^/]+)$/u.exec(url.pathname);
    if (!match) {
      response.writeHead(404, { "content-type": "text/plain" }).end("Not Found");
      return;
    }
    let serverName: string;
    try {
      serverName = decodeURIComponent(match[1] ?? "");
    } catch {
      response.writeHead(400, { "content-type": "text/plain" }).end("Bad Request");
      return;
    }
    const session = this.#authenticate(request);
    if (!session) {
      response.writeHead(401, {
        "content-type": "application/json",
        "www-authenticate": "Bearer",
      }).end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    if (!session.servers.has(serverName)) {
      response.writeHead(404, { "content-type": "text/plain" }).end("Unknown MCP server");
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
    let payload: unknown;
    try {
      payload = JSON.parse(await readRequestBody(request));
    } catch (error) {
      this.#sendJsonError(response, 400, null, error);
      return;
    }
    if (Array.isArray(payload)) {
      const responses: unknown[] = [];
      for (const item of payload) {
        const result = await this.#handleMessage(session.sessionId, serverName, item, response);
        if (result !== undefined) responses.push(result);
      }
      if (responses.length === 0) {
        response.writeHead(202).end();
        return;
      }
      this.#sendJson(response, 200, responses);
      return;
    }
    const result = await this.#handleMessage(session.sessionId, serverName, payload, response);
    if (result === undefined) {
      response.writeHead(202).end();
      return;
    }
    this.#sendJson(response, 200, result);
  }

  #authenticate(request: IncomingMessage): ProxySessionState | undefined {
    const header = request.headers.authorization;
    if (typeof header !== "string") return undefined;
    const match = /^Bearer\s+(.+)$/iu.exec(header.trim());
    if (!match) return undefined;
    const token = match[1]?.trim();
    return token ? this.#sessionsByToken.get(token) : undefined;
  }

  async #handleMessage(
    sessionId: string,
    serverName: string,
    raw: unknown,
    response: ServerResponse,
  ): Promise<unknown | undefined> {
    const message = asRecord(raw);
    if (!message || typeof message.method !== "string") return undefined;
    const isNotification = message.id === undefined;
    if (isNotification) {
      if (message.method === "notifications/cancelled") {
        const params = asRecord(message.params);
        const requestId = params?.requestId;
        if (typeof requestId === "string" || typeof requestId === "number") {
          const reason =
            typeof params?.reason === "string" && params.reason.trim()
              ? params.reason.trim()
              : "cancelled";
          await this.#cancelActiveCall(
            activeCallKey(sessionId, serverName, requestId),
            reason,
          );
        }
      }
      return undefined;
    }
    const id = message.id as string | number;
    try {
      const result = await this.#dispatchRequest({
        id,
        message,
        response,
        serverName,
        sessionId,
      });
      return { id, jsonrpc: "2.0", result };
    } catch (error) {
      if (error instanceof ProxyJsonRpcError) {
        return jsonRpcError(id, error.rpcCode, error.message, error.data);
      }
      this.#warn("Antigravity UI plugin MCP proxy request failed", {
        errorMessage: error instanceof Error ? error.message : String(error),
        mcpServerName: serverName,
        method: String(message.method),
      });
      return jsonRpcError(id, -32603, error instanceof Error ? error.message : String(error));
    }
  }

  async #dispatchRequest(input: {
    readonly id: string | number;
    readonly message: JsonRecord;
    readonly response: ServerResponse;
    readonly serverName: string;
    readonly sessionId: string;
  }): Promise<unknown> {
    const { id, message, response, serverName, sessionId } = input;
    switch (message.method) {
      case "initialize": {
        const params = asRecord(message.params);
        const protocolVersion =
          typeof params?.protocolVersion === "string" && params.protocolVersion.trim()
            ? params.protocolVersion
            : "2025-06-18";
        return {
          capabilities: {
            resources: { listChanged: false, subscribe: false },
            tools: { listChanged: false },
          },
          protocolVersion,
          serverInfo: { name: serverName, version: "1.0.0" },
        };
      }
      case "ping":
        return {};
      case "tools/list": {
        const tools = await this.listLiveTools(serverName);
        return { tools: tools.filter((tool) => isModelVisibleTool(tool)).map(toWireTool) };
      }
      case "tools/call":
        return await this.#handleToolsCall({ id, message, response, serverName, sessionId });
      case "resources/list": {
        if (!this.#options.mcpPort.listResources) return { resources: [] };
        const listed = await this.#options.mcpPort.listResources({ serverName });
        return {
          resources: listed.resources,
          ...(listed.nextCursor ? { nextCursor: listed.nextCursor } : {}),
        };
      }
      case "resources/templates/list": {
        if (!this.#options.mcpPort.listResourceTemplates) return { resourceTemplates: [] };
        const listed = await this.#options.mcpPort.listResourceTemplates({ serverName });
        return {
          resourceTemplates: listed.resourceTemplates,
          ...(listed.nextCursor ? { nextCursor: listed.nextCursor } : {}),
        };
      }
      case "resources/read": {
        if (!this.#options.mcpPort.readResource) throw new Error("Resources are not supported");
        const params = asRecord(message.params);
        const uri = typeof params?.uri === "string" ? params.uri : "";
        if (!uri) throw new Error("resources/read requires uri");
        const result = await this.#options.mcpPort.readResource({ serverName, uri });
        return { contents: result.contents };
      }
      case "prompts/list":
        return { prompts: [] };
      default:
        throw new ProxyJsonRpcError(-32601, `Method not found: ${String(message.method)}`);
    }
  }

  async #handleToolsCall(input: {
    readonly id: string | number;
    readonly message: JsonRecord;
    readonly response: ServerResponse;
    readonly serverName: string;
    readonly sessionId: string;
  }): Promise<unknown> {
    const { id, message, response, serverName, sessionId } = input;
    const params = asRecord(message.params);
    const toolName = typeof params?.name === "string" ? params.name.trim() : "";
    if (!toolName) throw new ProxyJsonRpcError(-32602, "tools/call requires a tool name");
    const args = asRecord(params?.arguments) ?? {};
    const descriptor = await this.#findLiveTool(serverName, toolName);
    if (!descriptor) {
      throw new ProxyJsonRpcError(-32602, `Tool not found on server ${serverName}: ${toolName}`);
    }
    if (!isModelVisibleTool(descriptor)) {
      throw new ProxyJsonRpcError(
        -32602,
        `Tool ${toolName} on server ${serverName} is app-only and not exposed to the model`,
        { reason: "tool_not_model_visible", serverName, toolName },
      );
    }
    const key = activeCallKey(sessionId, serverName, id);
    const pluginId = this.#resolvePluginId(serverName);
    const base: AntigravityUiPluginPanelEventBase = {
      ...(descriptor.description ? { description: descriptor.description } : {}),
      ...(pluginId ? { pluginId } : {}),
      requestId: id,
      serverName,
      sessionId,
      toolCallId: randomUUID(),
      toolName,
      ...(descriptor.ui ? { ui: descriptor.ui } : {}),
    };
    const controller = new AbortController();
    const call: ActiveToolCall = {
      base,
      cancellationEmitted: false,
      cancelled: false,
      controller,
      startedAt: Date.now(),
    };
    this.#activeCalls.set(key, call);
    const onResponseClose = () => {
      if (!response.writableEnded) {
        void this.#cancelActiveCall(key, "client_disconnected");
      }
    };
    response.once("close", onResponseClose);
    try {
      await this.#emitPanelEvent({ ...base, arguments: args, kind: "ontoolinput" });
      if (call.cancelled) throw new ProxyJsonRpcError(-32800, "Request cancelled");
      const result = await raceAbort(
        this.#options.mcpPort.callTool(
          { arguments: args, serverName, toolName },
          {
            ...(descriptor.timeoutMs ? { timeoutMs: descriptor.timeoutMs } : {}),
            signal: controller.signal,
          },
        ),
        controller.signal,
      );
      if (call.cancelled || controller.signal.aborted) {
        throw new ProxyJsonRpcError(-32800, "Request cancelled");
      }
      await this.#emitPanelEvent({
        ...base,
        durationMs: Math.max(0, Date.now() - call.startedAt),
        kind: "ontoolresult",
        result,
      });
      return result;
    } catch (error) {
      if (call.cancelled || controller.signal.aborted) {
        throw new ProxyJsonRpcError(-32800, "Request cancelled");
      }
      throw error;
    } finally {
      response.off("close", onResponseClose);
      if (this.#activeCalls.get(key) === call) this.#activeCalls.delete(key);
    }
  }

  async #findLiveTool(serverName: string, toolName: string): Promise<McpToolDescriptor | undefined> {
    const tools = await this.listLiveTools(serverName, { waitTimeoutMs: 3_000 });
    return tools.find((tool) => tool.toolName === toolName);
  }

  #sendJson(response: ServerResponse, status: number, body: unknown): void {
    if (response.writableEnded) return;
    const text = JSON.stringify(body);
    response.writeHead(status, {
      "cache-control": "no-store",
      "content-length": Buffer.byteLength(text),
      "content-type": "application/json; charset=utf-8",
    });
    response.end(text);
  }

  #sendJsonError(
    response: ServerResponse,
    status: number,
    id: unknown,
    error: unknown,
  ): void {
    if (response.writableEnded) return;
    this.#sendJson(response, status, {
      error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
      id: id ?? null,
      jsonrpc: "2.0",
    });
  }

  #warn(message: string, fields: Record<string, unknown>): void {
    this.#options.logger?.warn(message, { module: "adapters.antigravity", ...fields });
  }
}
