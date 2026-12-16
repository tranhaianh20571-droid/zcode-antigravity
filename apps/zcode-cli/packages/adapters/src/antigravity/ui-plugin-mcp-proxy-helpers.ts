import type { IncomingMessage } from "node:http";
import type { McpToolDescriptor } from "@zcode/contracts";
import {
  concatMcpAppsTextContent,
  type McpAppsContentBlock,
} from "@zcode/shared/mcp-apps";
import type {
  AntigravityUiCanvasModelContextUpdate,
  AntigravityUiPendingModelContext,
} from "./ui-plugin-mcp-proxy.js";

const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MODEL_CONTEXT_MAX_CHARS = 16 * 1024;
export const ANTIGRAVITY_UI_PLUGIN_CONTEXT_BLOCK_TITLE = "# Plugin context:";

export type JsonRecord = Record<string, unknown>;

export function formatAntigravityUiModelContextBlock(
  updates: readonly AntigravityUiPendingModelContext[],
): string {
  const items = updates.map((update) => {
    const header = `## Plugin ${update.pluginId ?? update.serverName} (${update.toolCallId ?? `surface:${update.serverName}`})`;
    const lines = [header, "", truncateText(update.text)];
    if (update.structuredContent !== undefined) {
      lines.push("", "```json", safeJsonStringify(update.structuredContent), "```");
    }
    return lines.join("\n");
  });
  return `${ANTIGRAVITY_UI_PLUGIN_CONTEXT_BLOCK_TITLE}\n\n${items.join("\n\n")}`;
}

export function normalizeModelContextUpdate(
  update: AntigravityUiCanvasModelContextUpdate | undefined,
): { readonly text: string; readonly structuredContent?: unknown } | undefined {
  if (!update || typeof update !== "object") return undefined;
  const fromContent =
    Array.isArray(update.content)
      ? concatMcpAppsTextContent(update.content as readonly McpAppsContentBlock[])
      : undefined;
  const text =
    typeof update.text === "string"
      ? update.text
      : typeof fromContent === "string"
        ? fromContent
        : "";
  if (!text.trim() && update.structuredContent === undefined) return undefined;
  return {
    ...(update.structuredContent !== undefined
      ? { structuredContent: update.structuredContent }
      : {}),
    text: text.trim(),
  };
}

function truncateText(text: string): string {
  return text.length > MODEL_CONTEXT_MAX_CHARS
    ? `${text.slice(0, MODEL_CONTEXT_MAX_CHARS)}…`
    : text;
}

export function toWireTool(descriptor: McpToolDescriptor): JsonRecord {
  const ui = descriptor.ui;
  const visibility = descriptor.visibility ?? ui?.visibility;
  return {
    name: descriptor.toolName,
    ...(descriptor.description ? { description: descriptor.description } : {}),
    inputSchema: descriptor.inputSchema,
    ...(descriptor.outputSchema ? { outputSchema: descriptor.outputSchema } : {}),
    ...(descriptor.annotations ? { annotations: descriptor.annotations } : {}),
    ...(ui
      ? {
          _meta: {
            ui: {
              resourceUri: ui.resourceUri,
              ...(visibility ? { visibility: [...visibility] } : {}),
              ...(ui.preferredDisplayMode
                ? { preferredDisplayMode: ui.preferredDisplayMode }
                : {}),
              ...(ui.prefersBorder !== undefined ? { prefersBorder: ui.prefersBorder } : {}),
              ...(ui.surface ? { surface: ui.surface } : {}),
              ...(ui.showInline === true ? { showInline: true } : {}),
            },
          },
        }
      : {}),
  };
}

export function activeCallKey(
  sessionId: string,
  serverName: string,
  requestId: string | number,
): string {
  return `${sessionId}\u0000${serverName}\u0000${String(requestId)}`;
}

export function jsonRpcError(
  id: string | number,
  code: number,
  message: string,
  data?: unknown,
): JsonRecord {
  return {
    error: { code, ...(data !== undefined ? { data } : {}), message },
    id,
    jsonrpc: "2.0",
  };
}

export class ProxyJsonRpcError extends Error {
  readonly rpcCode: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "ProxyJsonRpcError";
    this.rpcCode = code;
    if (data !== undefined) this.data = data;
  }
}

export async function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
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

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? "null";
  } catch {
    return "null";
  }
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function readRequestBody(request: IncomingMessage): Promise<string> {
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

export function asRecord(value: unknown): JsonRecord | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
}
