// zcode-host Eager MCP 的静态纯文档修改总卡桥接工具 zcode_request_doc_edit。
// 只做参数解析、静态 schema 与 8 KB UTF-8 预算；预检、磁盘 stat、弹唯一总卡、获批物理删除与
// 本轮内存白名单的唯一所有者都是 Zeno Core（经 ExternalTurnHost.docEdit 契约调用）。
// schema 在模块加载时构造一次并冻结引用，绝不随治理模式切换增删或改写，保护 agy 云端 Prompt Cache。
import type { ExternalTurnDocEditHost } from "@zcode/contracts";
import {
  MAX_TOOL_TEXT_BYTES,
  ZCODE_REQUEST_DOC_EDIT_TOOL,
  asRecord,
  readTrimmedString,
  utf8ByteLength,
  type ToolCallResult,
  type ToolDefinition,
  type ZcodeHostRuntimeContext,
} from "./zcode-host-mcp-shared.js";

const MAX_DOC_EDIT_FILES = 20;
const MAX_PATH_CHARS = 1024;
const MAX_SUMMARY_CHARS = 2_000;
const MAX_DETAILS_CHARS = 20_000;
const MAX_REASON_CHARS = 2_000;

const DOC_EDIT_FILE_SCHEMA: Record<string, unknown> = Object.freeze({
  type: "object",
  properties: {
    path: {
      type: "string",
      minLength: 1,
      maxLength: MAX_PATH_CHARS,
      description: "Target file path (workspace-relative or absolute).",
    },
    operation: {
      type: "string",
      enum: ["upsert", "delete"],
      description: '"upsert" creates or modifies the file; "delete" removes an existing file.',
    },
    summary: {
      type: "string",
      minLength: 1,
      maxLength: MAX_SUMMARY_CHARS,
      description: "1-3 sentence summary of the change or deletion reason in the user's language.",
    },
    details: {
      type: "string",
      maxLength: MAX_DETAILS_CHARS,
      description: "Optional longer outline of the planned change (collapsed by default in the card).",
    },
  },
  required: ["path", "operation", "summary"],
  additionalProperties: false,
});

/** 静态冻结的输入 schema：与原生 RequestDocEdit 的 RequestDocEditInputSchema 100% 一致。 */
export const ZCODE_REQUEST_DOC_EDIT_INPUT_SCHEMA: Record<string, unknown> = Object.freeze({
  type: "object",
  properties: {
    reason: {
      type: "string",
      minLength: 1,
      maxLength: MAX_REASON_CHARS,
      description:
        "1-2 sentence overall reason why these documents need to change, in the user's language.",
    },
    files: {
      type: "array",
      minItems: 1,
      maxItems: MAX_DOC_EDIT_FILES,
      description: "1-20 workspace documents to create, modify, or delete after one batch approval.",
      items: DOC_EDIT_FILE_SCHEMA,
    },
  },
  required: ["reason", "files"],
  additionalProperties: false,
});

const ZCODE_REQUEST_DOC_EDIT_DESCRIPTION =
  "Request one batch approval card from the user before creating, modifying, or deleting workspace documents in Intent mode. Call this FIRST before Write/Edit on any .md/.mdx/.txt/.mmd/.mermaid workspace document; unapproved document edits are denied. Do NOT use for source code, HTML prototypes (use the session Gen UI directory), configs, or files outside the workspace. Pass a 1-2 sentence overall reason and 1-20 files with path, operation (upsert/delete), summary, and optional details. After approval, edit only the approved upsert paths for the rest of this turn; approved delete files are removed by Zeno directly.";

function clipUtf8Bytes(text: string, maxBytes: number): string {
  if (utf8ByteLength(text) <= maxBytes) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (utf8ByteLength(text.slice(0, mid)) <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  let end = lo;
  const lastCode = end > 0 ? text.charCodeAt(end - 1) : 0;
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}

/** 防御性把总卡响应压进 8 KB 预算内（优先裁剪列表与 message 文本）。 */
function boundDocEditPayload(payload: Record<string, unknown>): Record<string, unknown> {
  if (utf8ByteLength(JSON.stringify(payload)) <= MAX_TOOL_TEXT_BYTES) return payload;
  const clip = (value: unknown, maxBytes: number): unknown =>
    typeof value === "string" ? clipUtf8Bytes(value, maxBytes) : value;
  const bounded: Record<string, unknown> = { ...payload };
  for (const key of ["message", "feedback"] as const) {
    if (typeof bounded[key] === "string") bounded[key] = clip(bounded[key], 1024);
  }
  for (const key of ["deletedPaths", "approvedUpsertPaths", "rejectedPaths"] as const) {
    if (Array.isArray(bounded[key])) {
      bounded[key] = (bounded[key] as unknown[]).map((item) => clip(item, 256));
    }
  }
  if (Array.isArray(bounded.failedDeletes)) {
    bounded.failedDeletes = (bounded.failedDeletes as Array<Record<string, unknown>>).map(
      (item) => ({
        path: clip(item.path, 256),
        message: clip(item.message, 256),
      }),
    );
  }
  if (utf8ByteLength(JSON.stringify(bounded)) <= MAX_TOOL_TEXT_BYTES) return bounded;
  // 极端情况：列表超预算时逐级缩减，保留 status 与核心计数。
  for (const maxItems of [10, 4, 1, 0]) {
    const candidate: Record<string, unknown> = { ...bounded, truncated: true };
    for (const key of ["deletedPaths", "approvedUpsertPaths", "rejectedPaths"] as const) {
      if (Array.isArray(bounded[key])) {
        candidate[key] = (bounded[key] as unknown[]).slice(0, maxItems);
      }
    }
    if (Array.isArray(bounded.failedDeletes)) {
      candidate.failedDeletes = (bounded.failedDeletes as unknown[]).slice(0, maxItems);
    }
    if (utf8ByteLength(JSON.stringify(candidate)) <= MAX_TOOL_TEXT_BYTES) return candidate;
  }
  return {
    status: typeof bounded.status === "string" ? bounded.status : "partially_approved",
    message: clip(bounded.message ?? "Document edit batch result truncated.", 512),
    truncated: true,
  };
}

interface ParsedDocEditFile {
  path: string;
  operation: "upsert" | "delete";
  summary: string;
  details?: string;
}

function parseDocEditArguments(args: Record<string, unknown>):
  | { ok: true; input: { reason: string; files: ParsedDocEditFile[] } }
  | { ok: false; message: string } {
  const reason = readTrimmedString(args.reason);
  if (!reason) return { ok: false, message: '"reason" must be a non-empty string.' };
  if (reason.length > MAX_REASON_CHARS) {
    return { ok: false, message: `"reason" must be at most ${MAX_REASON_CHARS} characters.` };
  }
  if (!Array.isArray(args.files) || args.files.length === 0) {
    return { ok: false, message: '"files" must be a non-empty array of 1-20 document entries.' };
  }
  if (args.files.length > MAX_DOC_EDIT_FILES) {
    return {
      ok: false,
      message: `"files" supports at most ${MAX_DOC_EDIT_FILES} items (got ${args.files.length}).`,
    };
  }
  const files: ParsedDocEditFile[] = [];
  for (let index = 0; index < args.files.length; index += 1) {
    const record = asRecord(args.files[index]);
    if (!record) return { ok: false, message: `files[${index}] must be an object.` };
    const path = readTrimmedString(record.path);
    const summary = readTrimmedString(record.summary);
    const operation = record.operation;
    if (!path) return { ok: false, message: `files[${index}].path must be a non-empty string.` };
    if (path.length > MAX_PATH_CHARS) {
      return { ok: false, message: `files[${index}].path must be at most ${MAX_PATH_CHARS} characters.` };
    }
    if (operation !== "upsert" && operation !== "delete") {
      return { ok: false, message: `files[${index}].operation must be "upsert" or "delete".` };
    }
    if (!summary) return { ok: false, message: `files[${index}].summary must be a non-empty string.` };
    if (summary.length > MAX_SUMMARY_CHARS) {
      return {
        ok: false,
        message: `files[${index}].summary must be at most ${MAX_SUMMARY_CHARS} characters.`,
      };
    }
    if (record.details !== undefined && typeof record.details !== "string") {
      return { ok: false, message: `files[${index}].details must be a string when provided.` };
    }
    if (typeof record.details === "string" && record.details.length > MAX_DETAILS_CHARS) {
      return {
        ok: false,
        message: `files[${index}].details must be at most ${MAX_DETAILS_CHARS} characters.`,
      };
    }
    files.push({
      path,
      operation,
      summary,
      ...(typeof record.details === "string" ? { details: record.details } : {}),
    });
  }
  return { ok: true, input: { reason, files } };
}

export function buildZcodeHostDocEditTools(context: ZcodeHostRuntimeContext): ToolDefinition[] {
  const resolveHost = (): ExternalTurnDocEditHost | undefined => context.getDocEditHost?.();
  const requestDocEdit: ToolDefinition = {
    name: ZCODE_REQUEST_DOC_EDIT_TOOL,
    description: ZCODE_REQUEST_DOC_EDIT_DESCRIPTION,
    inputSchema: ZCODE_REQUEST_DOC_EDIT_INPUT_SCHEMA,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    async execute(args): Promise<ToolCallResult> {
      const parsed = parseDocEditArguments(args);
      if (!parsed.ok) {
        return {
          payload: { status: "rejected", message: parsed.message },
        };
      }
      const host = resolveHost();
      if (!host) {
        return {
          payload: {
            status: "unavailable",
            message: "Document edit approval is not available in the current Zeno host session.",
          },
        };
      }
      const result = await host.requestDocEdit(parsed.input);
      return { payload: boundDocEditPayload(result as unknown as Record<string, unknown>) };
    },
  };
  return [requestDocEdit];
}
