import {
  HANDOFF_DEFAULT_LIST_LIMIT,
  HANDOFF_LIST_PREVIEW_CHARS,
  HANDOFF_MAX_LIST_LIMIT,
  MAX_TOOL_TEXT_BYTES,
  ZCODE_HOST_HANDOFF_READ_TOOL,
  clampInteger,
  positiveInteger,
  readTrimmedString,
  utf8ByteLength,
  type ToolCallResult,
  type ToolDefinition,
  type ZcodeHostRuntimeContext,
} from "./zcode-host-mcp-shared.js";
import type {
  HandoffHistoryEntry,
  HandoffHistoryEntryKind,
} from "./handoff-builder.js";

/** Read-only handoff history readback with pagination and a hard 8 KB cap. */
export function buildZcodeHostHandoffTool(context: ZcodeHostRuntimeContext): ToolDefinition {
  return {
    annotations: { readOnlyHint: true },
    description:
      "Read ZCode's read-only handoff history. Pass entryId to page through an omitted entry with offset/limit; responses are capped at 8 KB.",
    execute: async (args) => {
      await context.ensureHandoffIndexLoaded();
      return await readHandoffHistory(context, args);
    },
    inputSchema: {
      additionalProperties: false,
      properties: {
        cursor: { description: "List cursor from a previous listing.", type: "string" },
        entryId: { description: "Handoff entry ID from the omitted list.", type: "string" },
        kind: {
          description: "Optional entry kind filter for listings.",
          enum: ["dialogue", "summary", "command", "error", "file_change"],
          type: "string",
        },
        limit: {
          description: "Maximum UTF-8 bytes of entry text (or list rows) to return.",
          minimum: 1,
          type: "integer",
        },
        offset: {
          description: "Character offset within the entry text.",
          minimum: 0,
          type: "integer",
        },
      },
      type: "object",
    },
    name: ZCODE_HOST_HANDOFF_READ_TOOL,
  };
}

async function readHandoffHistory(
  context: ZcodeHostRuntimeContext,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  const sessionId = context.sessionId;
  const entryId = readTrimmedString(args.entryId);
  if (entryId) {
    const entry = context.handoffStore.get(sessionId, entryId);
    if (!entry) {
      return {
        isError: true,
        payload: {
          entryId,
          error: "handoff_entry_not_found",
          hasMore: false,
          nextOffset: null,
          sessionId,
          truncated: false,
        },
      };
    }
    return { payload: buildHandoffEntrySlice(entry, args, sessionId) };
  }
  return { payload: buildHandoffList(context, args) };
}

function buildHandoffEntrySlice(
  entry: HandoffHistoryEntry,
  args: Record<string, unknown>,
  sessionId: string,
): Record<string, unknown> {
  const text = entry.text;
  const offset = clampInteger(args.offset, 0, text.length, 0);
  const requestedLimitBytes = positiveInteger(args.limit);
  const totalBytes = utf8ByteLength(text);
  const baseFields: Record<string, unknown> = {
    ...(entry.kind ? { kind: entry.kind } : {}),
    ...(entry.messageId ? { messageId: entry.messageId } : {}),
    ...(entry.path ? { path: entry.path } : {}),
    ...(entry.role ? { role: entry.role } : {}),
    sequence: entry.sequence,
    sessionId,
    ...(entry.toolName ? { toolName: entry.toolName } : {}),
    ...(entry.timestamp !== undefined ? { timestamp: entry.timestamp } : {}),
    totalBytes,
  };
  const buildPayload = (end: number, hasMore: boolean) => {
    const slice = text.slice(offset, end);
    return {
      ...baseFields,
      entryId: entry.id,
      hasMore,
      nextOffset: hasMore ? end : null,
      offset,
      returnedBytes: utf8ByteLength(slice),
      text: slice,
      truncated: hasMore,
    };
  };
  const fits = (end: number): boolean => {
    const slice = text.slice(offset, end);
    if (
      requestedLimitBytes !== undefined &&
      utf8ByteLength(slice) > requestedLimitBytes
    ) {
      return false;
    }
    const hasMore = end < text.length;
    return utf8ByteLength(JSON.stringify(buildPayload(end, hasMore))) <= MAX_TOOL_TEXT_BYTES;
  };
  let low = offset;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(mid)) low = mid;
    else high = mid - 1;
  }
  // Do not split a UTF-16 surrogate pair at the slice boundary.
  if (low > offset && low < text.length && isHighSurrogateAt(text, low - 1)) {
    low -= 1;
  }
  const hasMore = low < text.length;
  return buildPayload(low, hasMore);
}

function isHighSurrogateAt(text: string, index: number): boolean {
  const codeUnit = text.charCodeAt(index);
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function buildHandoffList(
  context: ZcodeHostRuntimeContext,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const sessionId = context.sessionId;
  const kind = normalizeHandoffKind(args.kind);
  const cursorValue = readTrimmedString(args.cursor);
  const offsetValue = cursorValue ? Number.parseInt(cursorValue, 10) : Number(args.offset ?? 0);
  const start = Number.isFinite(offsetValue) && offsetValue > 0 ? Math.floor(offsetValue) : 0;
  const requestedLimit = positiveInteger(args.limit) ?? HANDOFF_DEFAULT_LIST_LIMIT;
  const pageLimit = Math.min(Math.max(1, requestedLimit), HANDOFF_MAX_LIST_LIMIT);
  const page = context.handoffStore.list(sessionId, {
    cursor: String(start),
    ...(kind ? { kind } : {}),
    limit: Math.max(pageLimit, 1),
  });
  const summaries: Array<Record<string, unknown>> = [];
  let consumed = 0;
  for (const entry of page.entries) {
    if (consumed >= pageLimit) break;
    const summary = summarizeHandoffEntry(entry);
    const nextIndex = start + consumed + 1;
    const hasMore = nextIndex < page.total;
    const candidate = {
      entries: [...summaries, summary],
      hasMore,
      nextCursor: hasMore ? String(nextIndex) : null,
      nextOffset: hasMore ? nextIndex : null,
      sessionId,
      total: page.total,
      truncated: false,
    };
    if (
      summaries.length > 0 &&
      utf8ByteLength(JSON.stringify(candidate)) > MAX_TOOL_TEXT_BYTES
    ) {
      break;
    }
    summaries.push(summary);
    consumed += 1;
  }
  const nextIndex = start + summaries.length;
  const hasMore = nextIndex < page.total;
  return {
    entries: summaries,
    hasMore,
    nextCursor: hasMore ? String(nextIndex) : null,
    nextOffset: hasMore ? nextIndex : null,
    sessionId,
    total: page.total,
    truncated: false,
  };
}

function summarizeHandoffEntry(entry: HandoffHistoryEntry): Record<string, unknown> {
  const text = entry.text;
  const preview =
    text.length > HANDOFF_LIST_PREVIEW_CHARS
      ? `${text.slice(0, HANDOFF_LIST_PREVIEW_CHARS)}…`
      : text;
  return {
    bytes: utf8ByteLength(text),
    ...(entry.kind ? { kind: entry.kind } : {}),
    ...(entry.path ? { path: entry.path } : {}),
    ...(entry.role ? { role: entry.role } : {}),
    sequence: entry.sequence,
    id: entry.id,
    preview,
    ...(entry.toolName ? { toolName: entry.toolName } : {}),
  };
}

function normalizeHandoffKind(value: unknown): HandoffHistoryEntryKind | undefined {
  return value === "dialogue" ||
    value === "summary" ||
    value === "command" ||
    value === "error" ||
    value === "file_change"
    ? value
    : undefined;
}
