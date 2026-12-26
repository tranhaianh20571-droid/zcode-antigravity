import { CLAUDE_MEM_MEMORY_TOOL_NAMES } from "@zcode/contracts";
import type {
  BrowserControlPort,
  ExternalTurnDocEditHost,
  ExternalTurnWorkerHost,
  GenUiInspectPort,
  Logger,
} from "@zcode/contracts";
import {
  CLAUDE_MEM_TOOL_RESPONSE_MAX_BYTES,
  type ClaudeMemRuntimePort,
} from "@zcode/contracts/claude-mem";
import type { AntigravitySessionEntryStorage } from "./acp-session-bindings.js";
import type { HandoffHistoryStore } from "./handoff-builder.js";

/** ACP `mcpServers` name for the slim ZCode host MCP server. */
export const ZCODE_HOST_MCP_SERVER_NAME = "zcode-host";
/** Hard UTF-8 byte cap for every inline zcode-host tool response. */
export const ZCODE_HOST_MCP_MAX_RESPONSE_BYTES = 8192;

export const ZCODE_HOST_HANDOFF_READ_TOOL = "zcode_handoff_read_history";
export const ZCODE_INSPECT_GEN_UI_TOOL = "zcode_inspect_gen_ui";

export const ZCODE_HOST_MEMORY_TOOL_NAMES = CLAUDE_MEM_MEMORY_TOOL_NAMES;

/** Calibrated 32 KB record-aware response cap shared with the in-process claude-mem client. */
export const ZCODE_HOST_MEMORY_MAX_RESPONSE_BYTES = CLAUDE_MEM_TOOL_RESPONSE_MAX_BYTES;

export const ZCODE_HOST_BROWSER_READ_TOOL_NAMES = [
  "zcode_browser_list",
  "zcode_browser_get_state",
  "zcode_browser_snapshot",
  "zcode_browser_tabs",
  "zcode_browser_screenshot",
] as const;

export const ZCODE_HOST_BROWSER_MUTATION_TOOL_NAMES = [
  "zcode_browser_navigate",
  "zcode_browser_click",
  "zcode_browser_fill",
  "zcode_browser_type",
  "zcode_browser_press",
  "zcode_browser_scroll",
  "zcode_browser_evaluate",
] as const;

export const ZCODE_HOST_BROWSER_TOOL_NAMES = [
  ...ZCODE_HOST_BROWSER_READ_TOOL_NAMES,
  ...ZCODE_HOST_BROWSER_MUTATION_TOOL_NAMES,
] as const;

/** 固定 5 个 Intent Worker 桥接工具：session/new 一次性静态注册，不随模式或模型刷新增删。 */
export const ZCODE_WORKER_DISPATCH_TOOL = "zcode_worker_dispatch";
export const ZCODE_WORKER_MESSAGE_TOOL = "zcode_worker_message";
export const ZCODE_WORKER_STATUS_TOOL = "zcode_worker_status";
export const ZCODE_LIST_WORKER_MODELS_TOOL = "zcode_list_worker_models";
export const ZCODE_WORKER_WORKTREE_TOOL = "zcode_worker_worktree";

export const ZCODE_HOST_WORKER_TOOL_NAMES = [
  ZCODE_WORKER_DISPATCH_TOOL,
  ZCODE_WORKER_MESSAGE_TOOL,
  ZCODE_WORKER_STATUS_TOOL,
  ZCODE_LIST_WORKER_MODELS_TOOL,
  ZCODE_WORKER_WORKTREE_TOOL,
] as const;

/** Intent 纯文档修改总卡桥接工具：session/new 无条件静态注册，不随模式增删（保护 Prompt Cache）。 */
export const ZCODE_REQUEST_DOC_EDIT_TOOL = "zcode_request_doc_edit";

/** 受控直通（provenance 严格验证后 ACP 侧直通 allow_once，由 Core 弹唯一总卡）的 doc-edit 工具集合。 */
export const ZCODE_HOST_DOC_EDIT_PASSTHROUGH_TOOL_NAMES = [ZCODE_REQUEST_DOC_EDIT_TOOL] as const;

export const ZCODE_HOST_WORKER_READ_TOOL_NAMES = [
  ZCODE_LIST_WORKER_MODELS_TOOL,
  ZCODE_WORKER_STATUS_TOOL,
] as const;

export const ZCODE_HOST_WORKER_PASSTHROUGH_TOOL_NAMES = [
  ZCODE_WORKER_DISPATCH_TOOL,
  ZCODE_WORKER_MESSAGE_TOOL,
  ZCODE_WORKER_WORKTREE_TOOL,
] as const;

/** zcode_list_worker_models 精简列表的最大 UTF-8 字节预算（控制在 1–2 KB）。 */
export const ZCODE_HOST_WORKER_MODELS_MAX_BYTES = 2048;

export const ZCODE_HOST_SAFE_TOOL_NAMES: readonly string[] = [
  ZCODE_HOST_HANDOFF_READ_TOOL,
  ZCODE_INSPECT_GEN_UI_TOOL,
  ...ZCODE_HOST_BROWSER_READ_TOOL_NAMES,
  ...ZCODE_HOST_MEMORY_TOOL_NAMES,
  ...ZCODE_HOST_WORKER_READ_TOOL_NAMES,
];

// Leave enough room for the JSON-RPC + MCP result envelope so the complete HTTP
// response body also stays under ZCODE_HOST_MCP_MAX_RESPONSE_BYTES.
export const RESPONSE_ENVELOPE_RESERVE_BYTES = 512;
export const MAX_TOOL_TEXT_BYTES =
  ZCODE_HOST_MCP_MAX_RESPONSE_BYTES - RESPONSE_ENVELOPE_RESERVE_BYTES;
export const MAX_BROWSER_IMAGE_INLINE_BYTES = 3072;
export const HANDOFF_LIST_PREVIEW_CHARS = 120;
export const HANDOFF_DEFAULT_LIST_LIMIT = 20;
export const HANDOFF_MAX_LIST_LIMIT = 100;

export interface ToolCallResult {
  readonly payload?: unknown;
  /** Pre-serialized tool text (for example an already bounded claude-mem response). */
  readonly text?: string;
  /** Optional MCP ImageContent blocks returned alongside text (for example Gen UI sandbox screenshots). */
  readonly images?: ReadonlyArray<{ readonly base64: string; readonly mimeType: string }>;
  readonly isError?: boolean;
  readonly maxResponseBytes?: number;
}

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly annotations?: Record<string, unknown>;
  readonly maxResponseBytes?: number;
  readonly execute: (args: Record<string, unknown>) => Promise<ToolCallResult> | ToolCallResult;
}

export interface ZcodeHostMemoryContext {
  readonly client: ClaudeMemRuntimePort;
  readonly project?: string;
  readonly cwd?: string;
}

export interface ZcodeHostRuntimeContext {
  readonly sessionId: string;
  readonly handoffStore: HandoffHistoryStore;
  readonly sessionEntryStorage?: AntigravitySessionEntryStorage;
  readonly logger?: Logger;
  readonly browserControlPort?: BrowserControlPort;
  readonly genUiOutputDirectory?: string;
  readonly genUiInspectPort?: GenUiInspectPort;
  readonly memory?: ZcodeHostMemoryContext;
  /** 惰性读取当前会话的 Core Worker 桥接宿主（避免 host 每轮重建导致旧闭包）。 */
  readonly getWorkerHost?: () => ExternalTurnWorkerHost | undefined;
  /** 惰性读取当前会话的 Core 纯文档修改总卡宿主。 */
  readonly getDocEditHost?: () => ExternalTurnDocEditHost | undefined;
  ensureHandoffIndexLoaded(): Promise<void>;
}

export function readTrimmedString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

export function requireString(value: unknown, name: string, allowEmpty = false): string {
  if (typeof value !== "string" || (!allowEmpty && value.trim().length === 0)) {
    throw new Error(`Argument "${name}" must be a ${allowEmpty ? "" : "non-empty "}string`);
  }
  return value;
}

export function positiveInteger(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const integer = Math.floor(value);
  return integer > 0 ? integer : undefined;
}

export function clampInteger(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

export function utf8ByteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

export function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
