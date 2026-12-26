import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  SESSION_ENTRY_ANTIGRAVITY_HANDOFF_INDEX,
  type BrowserControlPort,
  type ExternalTurnDocEditHost,
  type ExternalTurnWorkerHost,
  type GenUiInspectPort,
  type Logger,
  type SessionId,
} from "@zcode/contracts";
import type { AntigravitySessionEntryStorage } from "./acp-session-bindings.js";
import { truncateToUtf8Bytes } from "@zcode/contracts/claude-mem";
import {
  defaultHandoffHistoryStore,
  type HandoffHistoryEntry,
  type HandoffHistoryStore,
} from "./handoff-builder.js";
import type { AntigravityAcpMcpServer } from "./plain-mcp-sync.js";
import { buildZcodeHostBrowserTools } from "./zcode-host-browser-tools.js";
import {
  buildZcodeHostGenUiInspectTool,
  buildZcodeHostHandoffTool,
} from "./zcode-host-handoff-tools.js";
import {
  MAX_TOOL_TEXT_BYTES,
  ZCODE_HOST_MCP_SERVER_NAME,
  ZCODE_HOST_MEMORY_MAX_RESPONSE_BYTES,
  asRecord,
  isHighSurrogate,
  readTrimmedString,
  utf8ByteLength,
  type ToolCallResult,
  type ToolDefinition,
  type ZcodeHostMemoryContext,
  type ZcodeHostRuntimeContext,
} from "./zcode-host-mcp-shared.js";
import { buildZcodeHostMemoryTools } from "./zcode-host-memory-tools.js";
import { buildZcodeHostWorkerTools } from "./zcode-host-worker-tools.js";
import { buildZcodeHostDocEditTools } from "./zcode-host-doc-edit-tools.js";

export {
  ZCODE_HOST_BROWSER_MUTATION_TOOL_NAMES,
  ZCODE_HOST_BROWSER_READ_TOOL_NAMES,
  ZCODE_HOST_BROWSER_TOOL_NAMES,
  ZCODE_HOST_HANDOFF_READ_TOOL,
  ZCODE_INSPECT_GEN_UI_TOOL,
  ZCODE_HOST_DOC_EDIT_PASSTHROUGH_TOOL_NAMES,
  ZCODE_HOST_MCP_MAX_RESPONSE_BYTES,
  ZCODE_HOST_MCP_SERVER_NAME,
  ZCODE_HOST_MEMORY_MAX_RESPONSE_BYTES,
  ZCODE_HOST_MEMORY_TOOL_NAMES,
  ZCODE_HOST_SAFE_TOOL_NAMES,
  ZCODE_HOST_WORKER_MODELS_MAX_BYTES,
  ZCODE_HOST_WORKER_PASSTHROUGH_TOOL_NAMES,
  ZCODE_HOST_WORKER_READ_TOOL_NAMES,
  ZCODE_HOST_WORKER_TOOL_NAMES,
  ZCODE_LIST_WORKER_MODELS_TOOL,
  ZCODE_REQUEST_DOC_EDIT_TOOL,
  ZCODE_WORKER_DISPATCH_TOOL,
  ZCODE_WORKER_MESSAGE_TOOL,
  ZCODE_WORKER_STATUS_TOOL,
  ZCODE_WORKER_WORKTREE_TOOL,
} from "./zcode-host-mcp-shared.js";

const ZCODE_HOST_MCP_VERSION = "1.0.0";
const DEFAULT_MCP_PROTOCOL_VERSION = "2025-06-18";
const MAX_HTTP_REQUEST_BYTES = 1024 * 1024;

export interface ZcodeHostMcpServerOptions {
  readonly sessionId: string;
  readonly browserPluginEnabled?: boolean;
  readonly browserControlPort?: BrowserControlPort;
  readonly genUiOutputDirectory?: string;
  readonly genUiInspectPort?: GenUiInspectPort;
  readonly handoffStore?: HandoffHistoryStore;
  readonly sessionEntryStorage?: AntigravitySessionEntryStorage;
  readonly logger?: Logger;
  /** In-process claude-mem runtime; presence mounts the five memory_* tools. */
  readonly claudeMem?: ZcodeHostMemoryContext;
  /** 固定 Worker 桥接宿主（测试/静态注入）；与 getWorkerHost 二选一或并存。 */
  readonly workerHost?: ExternalTurnWorkerHost;
  /** 惰性获取当前会话 Core 注入的 Worker 桥接宿主；5 个工具始终静态挂载。 */
  readonly getWorkerHost?: () => ExternalTurnWorkerHost | undefined;
  /** 固定纯文档修改总卡桥接宿主（测试/静态注入）；与 getDocEditHost 二选一或并存。 */
  readonly docEditHost?: ExternalTurnDocEditHost;
  /** 惰性获取当前会话 Core 注入的纯文档修改总卡宿主；工具始终静态挂载。 */
  readonly getDocEditHost?: () => ExternalTurnDocEditHost | undefined;
}

export interface ZcodeHostMcpServerHandle {
  readonly serverName: typeof ZCODE_HOST_MCP_SERVER_NAME;
  readonly url: string;
  readonly endpoint: string;
  readonly token: string;
  readonly headers: ReadonlyArray<{ readonly name: string; readonly value: string }>;
  readonly mcpServerEntry: AntigravityAcpMcpServer;
  readonly tools: readonly string[];
  readonly toolNames: readonly string[];
  readonly port: number;
  close(): Promise<void>;
}

/**
 * Starts an ephemeral loopback Streamable HTTP MCP server bound to 127.0.0.1:0
 * with a per-session random Bearer token. The server owns no persistent state;
 * all tools read from ZCode's in-process handoff store or BrowserControlPort.
 */
export async function startZcodeHostMcpServer(
  options: ZcodeHostMcpServerOptions,
): Promise<ZcodeHostMcpServerHandle> {
  const token = randomBytes(32).toString("hex");
  const handoffStore = options.handoffStore ?? defaultHandoffHistoryStore;
  let handoffIndexLoaded = false;
  const context: ZcodeHostRuntimeContext = {
    sessionId: options.sessionId,
    handoffStore,
    ...(options.sessionEntryStorage ? { sessionEntryStorage: options.sessionEntryStorage } : {}),
    ...(options.logger ? { logger: options.logger } : {}),
    ...(options.browserControlPort ? { browserControlPort: options.browserControlPort } : {}),
    ...(options.genUiOutputDirectory ? { genUiOutputDirectory: options.genUiOutputDirectory } : {}),
    ...(options.genUiInspectPort ? { genUiInspectPort: options.genUiInspectPort } : {}),
    ...(options.claudeMem ? { memory: options.claudeMem } : {}),
    ...(options.workerHost || options.getWorkerHost
      ? { getWorkerHost: () => options.getWorkerHost?.() ?? options.workerHost }
      : {}),
    ...(options.docEditHost || options.getDocEditHost
      ? { getDocEditHost: () => options.getDocEditHost?.() ?? options.docEditHost }
      : {}),
    async ensureHandoffIndexLoaded() {
      if (handoffIndexLoaded) return;
      handoffIndexLoaded = true;
      if (handoffStore.list(options.sessionId, { limit: 1 }).total > 0) return;
      if (!options.sessionEntryStorage) return;
      try {
        const entries = await options.sessionEntryStorage.sessionEntries({
          sessionID: options.sessionId as SessionId,
          type: SESSION_ENTRY_ANTIGRAVITY_HANDOFF_INDEX,
        });
        const latest = entries.at(-1);
        const data = asRecord(latest?.data);
        const storedEntries = Array.isArray(data?.entries) ? data.entries : [];
        const normalized = storedEntries.filter(isHandoffHistoryEntry);
        if (normalized.length > 0) {
          handoffStore.register(options.sessionId, normalized);
        }
      } catch (error) {
        options.logger?.warn("Antigravity zcode-host handoff index load failed", {
          errorMessage: error instanceof Error ? error.message : String(error),
          event: "antigravity.zcode_host.handoff_index.load_failed",
          module: "adapters.antigravity",
        });
      }
    },
  };

  const tools = buildZcodeHostTools({
    browserEnabled:
      options.browserPluginEnabled === true && options.browserControlPort !== undefined,
    context,
  });
  const toolMap = new Map(tools.map((tool) => [tool.name, tool]));

  const server = createServer((request, response) => {
    void handleHttpRequest({
      request,
      response,
      token,
      toolMap,
    }).catch((error: unknown) => {
      if (!response.headersSent) {
        writeJson(response, 500, {
          error: "internal_error",
          message: error instanceof Error ? error.message : String(error),
        });
      } else if (!response.writableEnded) {
        response.end();
      }
    });
  });
  server.unref();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${address.port}/mcp`;
  const headers = [{ name: "Authorization", value: `Bearer ${token}` }] as const;
  const mcpServerEntry: AntigravityAcpMcpServer = {
    headers: headers.map((header) => ({ ...header })),
    name: ZCODE_HOST_MCP_SERVER_NAME,
    type: "http",
    url,
  };
  const toolNames = tools.map((tool) => tool.name);
  let closed = false;
  return {
    endpoint: url,
    headers,
    mcpServerEntry,
    port: address.port,
    serverName: ZCODE_HOST_MCP_SERVER_NAME,
    token,
    toolNames,
    tools: toolNames,
    url,
    async close() {
      if (closed) return;
      closed = true;
      await closeHttpServer(server);
    },
  };
}

/** Alias with an explicit factory-style name for callers/tests. */
export const createZcodeHostMcpServer = startZcodeHostMcpServer;

function buildZcodeHostTools(input: {
  readonly browserEnabled: boolean;
  readonly context: ZcodeHostRuntimeContext;
}): ToolDefinition[] {
  const tools: ToolDefinition[] = [buildZcodeHostHandoffTool(input.context)];
  // 固定 5 个 Worker 桥接工具 + 1 个文档修改总卡工具无条件静态注册：切模式/刷新模型绝不增删 tools/list 条目（保 Prompt Cache）。
  tools.push(...buildZcodeHostWorkerTools(input.context));
  tools.push(...buildZcodeHostDocEditTools(input.context));
  tools.push(...buildZcodeHostMemoryTools(input.context));
  if (input.context.genUiOutputDirectory && input.context.genUiInspectPort) {
    tools.push(buildZcodeHostGenUiInspectTool(input.context));
  }
  if (!input.browserEnabled || !input.context.browserControlPort) return tools;
  tools.push(...buildZcodeHostBrowserTools(input.context, input.context.browserControlPort));
  return tools;
}

async function handleHttpRequest(input: {
  readonly request: IncomingMessage;
  readonly response: ServerResponse;
  readonly token: string;
  readonly toolMap: ReadonlyMap<string, ToolDefinition>;
}): Promise<void> {
  const { request, response } = input;
  if (request.method !== "POST") {
    response.setHeader("Allow", "POST");
    writeJson(response, 405, { error: "method_not_allowed" });
    return;
  }
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (url.pathname !== "/mcp") {
    writeJson(response, 404, { error: "not_found" });
    return;
  }
  if (!isAuthorized(request, input.token)) {
    writeJson(response, 401, { error: "unauthorized" });
    return;
  }
  let bodyText: string;
  try {
    bodyText = await readRequestBody(request);
  } catch (error) {
    writeJson(response, 413, {
      error: "request_too_large",
      message: error instanceof Error ? error.message : String(error),
    });
    return;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(bodyText);
  } catch {
    writeJson(response, 400, {
      error: { code: -32700, message: "Parse error" },
      id: null,
      jsonrpc: "2.0",
    });
    return;
  }
  if (Array.isArray(payload)) {
    const responses: unknown[] = [];
    for (const item of payload) {
      const handled = await handleJsonRpcMessage(item, input.toolMap);
      if (handled) responses.push(handled);
    }
    if (responses.length === 0) {
      response.writeHead(202).end();
      return;
    }
    writeJson(response, 200, responses);
    return;
  }
  const handled = await handleJsonRpcMessage(payload, input.toolMap);
  if (!handled) {
    response.writeHead(202).end();
    return;
  }
  writeJson(response, 200, handled);
}

async function handleJsonRpcMessage(
  message: unknown,
  toolMap: ReadonlyMap<string, ToolDefinition>,
): Promise<Record<string, unknown> | undefined> {
  const record = asRecord(message);
  if (!record) {
    return {
      error: { code: -32600, message: "Invalid Request" },
      id: null,
      jsonrpc: "2.0",
    };
  }
  const id = record.id;
  const hasId = typeof id === "number" || typeof id === "string" || id === null;
  const method = typeof record.method === "string" ? record.method : undefined;
  if (!method) {
    return hasId
      ? { error: { code: -32600, message: "Invalid Request" }, id: id ?? null, jsonrpc: "2.0" }
      : undefined;
  }
  if (!hasId) {
    // Notifications (for example notifications/initialized) need no response.
    return undefined;
  }
  const params = asRecord(record.params) ?? {};
  try {
    if (method === "initialize") {
      return {
        id,
        jsonrpc: "2.0",
        result: {
          capabilities: { tools: { listChanged: false } },
          instructions:
            "Zeno host tools. Inline host responses are capped at 8 KB (paginate handoff entries with offset/limit when hasMore is true); claude-mem memory_* tools return up to 32 KB.",
          protocolVersion:
            typeof params.protocolVersion === "string"
              ? params.protocolVersion
              : DEFAULT_MCP_PROTOCOL_VERSION,
          serverInfo: { name: ZCODE_HOST_MCP_SERVER_NAME, version: ZCODE_HOST_MCP_VERSION },
        },
      };
    }
    if (method === "ping") {
      return { id, jsonrpc: "2.0", result: {} };
    }
    if (method === "tools/list") {
      const tools = [...toolMap.values()].map((tool) => ({
        ...(tool.annotations ? { annotations: tool.annotations } : {}),
        description: tool.description,
        inputSchema: tool.inputSchema,
        name: tool.name,
      }));
      return { id, jsonrpc: "2.0", result: { tools } };
    }
    if (method === "tools/call") {
      const name = readTrimmedString(params.name);
      if (!name) {
        return {
          error: { code: -32602, message: "tools/call requires a tool name" },
          id,
          jsonrpc: "2.0",
        };
      }
      const tool = toolMap.get(name);
      if (!tool) {
        return {
          error: { code: -32602, message: `Unknown tool: ${name}` },
          id,
          jsonrpc: "2.0",
        };
      }
      const args = asRecord(params.arguments) ?? {};
      try {
        const outcome = await tool.execute(args);
        const text = serializeToolCallResult(outcome, tool);
        const content: Array<Record<string, unknown>> = [{ text, type: "text" }];
        if (outcome.images) {
          for (const img of outcome.images) {
            content.push({ data: img.base64, mimeType: img.mimeType, type: "image" });
          }
        }
        return {
          id,
          jsonrpc: "2.0",
          result: {
            content,
            ...(outcome.isError ? { isError: true } : {}),
          },
        };
      } catch (error) {
        const text = serializeBoundedToolPayload(
          {
            error: error instanceof Error ? error.message : String(error),
            hasMore: false,
            nextOffset: null,
            truncated: false,
          },
          MAX_TOOL_TEXT_BYTES,
        );
        return {
          id,
          jsonrpc: "2.0",
          result: {
            content: [{ text, type: "text" }],
            isError: true,
          },
        };
      }
    }
    return {
      error: { code: -32601, message: `Method not found: ${method}` },
      id,
      jsonrpc: "2.0",
    };
  } catch (error) {
    return {
      error: {
        code: -32603,
        message: error instanceof Error ? error.message : String(error),
      },
      id,
      jsonrpc: "2.0",
    };
  }
}

function serializeToolCallResult(outcome: ToolCallResult, tool: ToolDefinition): string {
  if (typeof outcome.text === "string") {
    const maxBytes =
      outcome.maxResponseBytes ?? tool.maxResponseBytes ?? ZCODE_HOST_MEMORY_MAX_RESPONSE_BYTES;
    return utf8ByteLength(outcome.text) <= maxBytes
      ? outcome.text
      : truncateToUtf8Bytes(outcome.text, maxBytes);
  }
  return serializeBoundedToolPayload(outcome.payload, MAX_TOOL_TEXT_BYTES);
}

function serializeBoundedToolPayload(payload: unknown, maxBytes: number): string {
  const serialized = JSON.stringify(payload);
  if (utf8ByteLength(serialized) <= maxBytes) return serialized;
  const originalBytes = utf8ByteLength(serialized);
  const build = (preview: string) =>
    JSON.stringify({
      hasMore: false,
      nextOffset: null,
      originalBytes,
      preview,
      truncated: true,
    });
  let low = 0;
  let high = serialized.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = build(serialized.slice(0, mid));
    if (utf8ByteLength(candidate) <= maxBytes) low = mid;
    else high = mid - 1;
  }
  if (low > 0 && low < serialized.length && isHighSurrogate(serialized.charCodeAt(low - 1))) {
    low -= 1;
  }
  return build(serialized.slice(0, low));
}

function isAuthorized(request: IncomingMessage, expectedToken: string): boolean {
  const header = request.headers.authorization;
  if (typeof header !== "string") return false;
  const match = /^Bearer\s+(.+)$/u.exec(header.trim());
  if (!match) return false;
  const actual = Buffer.from(match[1]!, "utf8");
  const expected = Buffer.from(expectedToken, "utf8");
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

async function readRequestBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.byteLength;
    if (total > MAX_HTTP_REQUEST_BYTES) {
      throw new Error("Request body exceeds 1 MiB");
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function writeJson(response: ServerResponse, status: number, payload: unknown): void {
  if (response.writableEnded) return;
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(body, "utf8")),
  });
  response.end(body);
}

async function closeHttpServer(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

function isHandoffHistoryEntry(value: unknown): value is HandoffHistoryEntry {
  const record = asRecord(value);
  return Boolean(
    record &&
    typeof record.id === "string" &&
    typeof record.kind === "string" &&
    typeof record.text === "string" &&
    typeof record.timestamp === "number" &&
    typeof record.sequence === "number",
  );
}
