// ============================================================
// ClaudeMemRuntimeBridge - engine-agnostic async capture bridge
// ============================================================

import { CLAUDE_MEM_PLATFORM_SOURCE } from "./contract.js";
import type { ClaudeMemRuntimePort } from "./port.js";

const MINIMUM_MEANINGFUL_UNITS = 3;

const CODE_FENCE_PATTERN = /```[\s\S]*?(?:```|$)/gu;
// 修复原因：旧 `<[^>]+>` 会把比较表达式（如 `a < b and c > d`）整段当成标签剥离；
// 只剥离真正的 `<tag ...>` / `</tag>` 形状。
const TAG_PATTERN = /<\/?[A-Za-z][A-Za-z0-9:_-]*(?:\s+[^<>]*?)?\/?>/gu;
const URL_PATTERN = /https?:\/\/\S+/gu;
const CJK_CHAR_PATTERN =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
const WORD_CHAR_PATTERN = /[\p{L}\p{N}]/u;

// 修复原因：未闭合的 `<private>` 之前无法匹配，导致私密轮次被当作普通轮次捕获；
// 统一按“未闭合即持续到文本末尾”处理，更安全且两个引擎共用同一定义。
const PRIVATE_TAG_PATTERN = /<private\b[^>]*>[\s\S]*?(?:<\/private>|$)/iu;

// 显式白名单：只按精确工具名判断，不再使用名称前缀/包含启发式
// （旧 `find_`/`search_`/`list_`/`grep*` 会误伤 `find_and_replace`/`search_replace`）。
const NATIVE_READ_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  "read",
  "glob",
  "grep",
  "ls",
  "list",
  "todoread",
  "listmcpresources",
  "readmcpresource",
]);

// Antigravity ACP 只读工具；adapter 会把它们归一化为上面的 ZCode 名称，这里同时保留原始名用于直接判定。
const ANTIGRAVITY_READ_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  "read_file",
  "read_file_content",
  "read_many_files",
  "view_file",
  "view_code_item",
  "view_file_outline",
  "open_file",
  "grep_search",
  "search_files",
  "ripgrep",
  "codebase_search",
  "search_codebase",
  "retrieve_code_information",
  "semantic_search",
  "find_by_name",
  "findbyname",
  "find_files",
  "list_dir",
  "listdir",
  "list_directory",
  "list_files",
  "todo_read",
  "todoread",
  "list_mcp_resources",
  "listmcpresources",
  "read_mcp_resource",
  "readmcpresource",
]);

const CLAUDE_MEM_MEMORY_TOOL_NAMES = [
  "memory_search",
  "memory_timeline",
  "memory_get_observations",
  "memory_transcript_segment",
  "memory_save",
] as const;

const INTERNAL_MEMORY_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...CLAUDE_MEM_MEMORY_TOOL_NAMES,
  ...CLAUDE_MEM_MEMORY_TOOL_NAMES.map((name) => `mcp__zcode-host__${name}`),
]);

const SKIPPED_TOOL_NAMES: ReadonlySet<string> = new Set([
  "agent",
  "task",
  "todowrite",
  "todo_write",
  "skill",
  "askuserquestion",
  "enterplanmode",
  "exitplanmode",
  "invoke_subagent",
  "start_subagent",
  "swarm",
  "webfetch",
  "websearch",
  "fetch_url",
  "web_search",
  "search_web",
  "read_url_content",
]);

export function isClaudeMemReadOnlyToolName(toolName: string): boolean {
  const raw = toolName.trim().toLowerCase();
  if (!raw) return false;
  return NATIVE_READ_ONLY_TOOL_NAMES.has(raw) || ANTIGRAVITY_READ_ONLY_TOOL_NAMES.has(raw);
}

export function isClaudeMemInternalMemoryToolName(toolName: string): boolean {
  const raw = toolName.trim().toLowerCase();
  return INTERNAL_MEMORY_TOOL_NAMES.has(raw);
}

/** Shared skip set for both engines: read-only tools, memory tools, subagents and web side tools. */
export function isClaudeMemSkippedToolName(toolName: string): boolean {
  const raw = toolName.trim().toLowerCase();
  if (!raw) return true;
  if (isClaudeMemReadOnlyToolName(raw)) return true;
  if (isClaudeMemInternalMemoryToolName(raw)) return true;
  return SKIPPED_TOOL_NAMES.has(raw);
}

/**
 * CJK-aware meaningful-unit counter shared by native and Antigravity capture.
 * Code fences, tags and URLs are stripped first; each Han/Kana/Hangul character
 * counts as one unit and Latin words are counted by whitespace.
 */
export function countClaudeMemMeaningfulUnits(text: string): number {
  const stripped = text
    .replace(CODE_FENCE_PATTERN, " ")
    .replace(TAG_PATTERN, " ")
    .replace(URL_PATTERN, " ");
  const cjkCount = stripped.match(CJK_CHAR_PATTERN)?.length ?? 0;
  const latinSource = stripped.replace(CJK_CHAR_PATTERN, " ");
  const latinCount = latinSource
    .split(/\s+/u)
    .filter((token) => WORD_CHAR_PATTERN.test(token)).length;
  return cjkCount + latinCount;
}

export function hasClaudeMemMeaningfulText(text: string): boolean {
  return countClaudeMemMeaningfulUnits(text) >= MINIMUM_MEANINGFUL_UNITS;
}

export function containsClaudeMemPrivateTag(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return PRIVATE_TAG_PATTERN.test(value);
  try {
    return PRIVATE_TAG_PATTERN.test(JSON.stringify(value) ?? "");
  } catch {
    return false;
  }
}

export interface ClaudeMemBridgeTarget {
  readonly sessionId: string;
  readonly project?: string;
  readonly cwd?: string;
  readonly platformSource?: string;
}

export interface ClaudeMemTurnStartInput extends ClaudeMemBridgeTarget {
  readonly prompt: string;
  readonly observedModel?: string;
  readonly customTitle?: string;
  readonly nativePromptId?: string;
}

export interface ClaudeMemToolCompletionInput extends ClaudeMemBridgeTarget {
  /** ZCode-normalized tool name; engine adapters normalize native names before capture. */
  readonly toolName: string;
  /** Engine-native tool name when it differs from the ZCode tool name. */
  readonly nativeToolName?: string;
  readonly toolInput?: unknown;
  readonly toolResponse?: unknown;
  readonly toolUseId?: string;
  readonly agentId?: string;
  readonly agentType?: string;
  readonly succeeded?: boolean;
}

export interface ClaudeMemTurnEndInput extends ClaudeMemBridgeTarget {
  readonly status: "completed" | "cancelled" | "failed";
  readonly lastAssistantMessage?: string;
  readonly observedModel?: string;
  readonly observedBilling?: string;
}

export interface ClaudeMemSessionEndInput {
  readonly sessionId: string;
  readonly cwd?: string;
  readonly reason?: string;
}

export interface ClaudeMemRuntimeBridgeOptions {
  readonly client: ClaudeMemRuntimePort;
}

interface ClaudeMemTurnState {
  privateTurn: boolean;
  readonly trivial: boolean;
  initSent: boolean;
  capturedObservationCount: number;
  readonly observedModel?: string;
  readonly cwd?: string;
  readonly startInput: ClaudeMemTurnStartInput;
  touchedFiles: Set<string>;
}

const FILE_PATH_FIELDS = [
  "file_path",
  "filePath",
  "path",
  "target_file",
  "notebook_path",
  "absolute_path",
] as const;
const FILE_LIST_FIELDS = ["files", "paths", "file_paths", "filePaths"] as const;

function extractTouchedFiles(input: unknown): string[] {
  if (!input || typeof input !== "object" || Array.isArray(input)) return [];
  const record = input as Record<string, unknown>;
  const paths = new Set<string>();
  for (const field of FILE_PATH_FIELDS) {
    const value = record[field];
    if (typeof value === "string" && value.trim()) paths.add(value.trim());
  }
  for (const field of FILE_LIST_FIELDS) {
    const value = record[field];
    if (!Array.isArray(value)) continue;
    for (const item of value) {
      if (typeof item === "string" && item.trim()) paths.add(item.trim());
    }
  }
  return [...paths];
}

/**
 * Unified async capture bridge shared by the native runtime and external turn executors.
 * Every method is synchronous and fire-and-forget: the client schedules loopback HTTP
 * requests without awaiting, so the main conversation never blocks on memory capture.
 */
export class ClaudeMemRuntimeBridge {
  readonly #client: ClaudeMemRuntimePort;
  readonly #turns = new Map<string, ClaudeMemTurnState>();
  readonly #previousFilesBySession = new Map<string, string[]>();

  constructor(options: ClaudeMemRuntimeBridgeOptions) {
    this.#client = options.client;
  }

  /** Capture the user prompt and open a turn state. Returns true when capture is active. */
  beginTurn(input: ClaudeMemTurnStartInput): boolean {
    const sessionId = input.sessionId?.trim();
    if (!sessionId) return false;
    const privateTurn = containsClaudeMemPrivateTag(input.prompt);
    const trivial = !privateTurn && !hasClaudeMemMeaningfulText(input.prompt);
    const state: ClaudeMemTurnState = {
      privateTurn,
      trivial,
      initSent: false,
      capturedObservationCount: 0,
      observedModel: input.observedModel,
      cwd: input.cwd,
      startInput: input,
      touchedFiles: new Set(),
    };
    this.#turns.set(sessionId, state);
    if (privateTurn) return false;
    // 修复原因：中文提示按字符计数后不再被误判为短轮次；真正琐碎的轮次（如“继续”）
    // 仅延迟 init，若本轮产生了非只读工具观察，则在首次观察前补发 init 并正常总结。
    if (!trivial) {
      this.#sendInit(sessionId, state);
    }
    return true;
  }

  /** Capture a non-read-only tool completion for the active turn. */
  recordToolCompletion(input: ClaudeMemToolCompletionInput): void {
    const sessionId = input.sessionId?.trim();
    if (!sessionId) return;
    const rawToolName = input.toolName?.trim() ?? "";
    if (!rawToolName) return;
    const toolName = rawToolName;
    const state = this.#turns.get(sessionId);
    if (state?.privateTurn) return;
    if (
      containsClaudeMemPrivateTag(input.toolInput) ||
      containsClaudeMemPrivateTag(input.toolResponse)
    ) {
      if (state) state.privateTurn = true;
      return;
    }
    if (isClaudeMemSkippedToolName(toolName)) return;
    if (isClaudeMemInternalMemoryToolName(toolName)) return;
    if (state) {
      for (const file of extractTouchedFiles(input.toolInput)) state.touchedFiles.add(file);
      if (state.trivial && !state.initSent) {
        this.#sendInit(sessionId, state);
      }
      state.capturedObservationCount += 1;
    }
    const engineNativeName = input.nativeToolName?.trim() || rawToolName;
    const nativeToolName = engineNativeName !== toolName ? engineNativeName : undefined;
    this.#safe(() =>
      this.#client.captureObservation({
        contentSessionId: sessionId,
        toolName,
        ...(nativeToolName ? { nativeToolName } : {}),
        toolInput: input.toolInput,
        toolResponse: input.toolResponse,
        cwd: input.cwd ?? state?.cwd,
        agentId: input.agentId,
        agentType: input.agentType,
        platformSource: CLAUDE_MEM_PLATFORM_SOURCE,
        toolUseId: input.toolUseId,
      }),
    );
  }

  /** Finish the turn and summarize only on normal, non-private, meaningful completion. */
  endTurn(input: ClaudeMemTurnEndInput): void {
    const sessionId = input.sessionId?.trim();
    if (!sessionId) return;
    const state = this.#turns.get(sessionId);
    this.#turns.delete(sessionId);
    if (!state) return;
    if (!state.privateTurn && state.touchedFiles.size > 0) {
      this.#previousFilesBySession.set(sessionId, [...state.touchedFiles]);
    }
    if (state.privateTurn) return;
    if (input.status !== "completed") return;
    // 琐碎轮次只有在没有捕获到任何工具观察时才跳过 summarize；有编辑等观察时必须记住。
    if (state.trivial && state.capturedObservationCount === 0) return;
    const lastAssistantMessage = input.lastAssistantMessage;
    if (!lastAssistantMessage || !lastAssistantMessage.trim()) return;
    if (containsClaudeMemPrivateTag(lastAssistantMessage)) return;
    this.#safe(() =>
      this.#client.captureSummarize({
        contentSessionId: sessionId,
        lastAssistantMessage,
        observedModel: input.observedModel ?? state.observedModel,
        observedBilling: input.observedBilling,
        cwd: input.cwd ?? state.cwd,
        platformSource: CLAUDE_MEM_PLATFORM_SOURCE,
      }),
    );
  }

  /** Notify the worker that the ZCode session ended (fire-and-forget). */
  endSession(input: ClaudeMemSessionEndInput): void {
    const sessionId = input.sessionId?.trim();
    if (!sessionId) return;
    this.#safe(() =>
      this.#client.captureSessionEnd({
        contentSessionId: sessionId,
        platformSource: CLAUDE_MEM_PLATFORM_SOURCE,
        reason: input.reason,
        cwd: input.cwd,
      }),
    );
  }

  /** Files touched in the previous turn (used as smart-rule `files` context). */
  getPreviousTurnFiles(sessionId: string): readonly string[] {
    return [...(this.#previousFilesBySession.get(sessionId) ?? [])];
  }

  /** Clear active turn and previous-file memory for a session (e.g. session reset). */
  resetSession(sessionId: string): void {
    this.#turns.delete(sessionId);
    this.#previousFilesBySession.delete(sessionId);
  }

  async flushPendingCaptures(): Promise<void> {
    await this.#client.flushPendingCaptures();
  }

  #sendInit(sessionId: string, state: ClaudeMemTurnState): void {
    if (state.initSent) return;
    state.initSent = true;
    const start = state.startInput;
    this.#safe(() =>
      this.#client.captureSessionInit({
        contentSessionId: sessionId,
        project: start.project,
        prompt: start.prompt,
        cwd: start.cwd,
        platformSource: CLAUDE_MEM_PLATFORM_SOURCE,
        customTitle: start.customTitle,
        nativePromptId: start.nativePromptId,
      }),
    );
  }

  #safe(run: () => void): void {
    try {
      run();
    } catch {
      // Capture is best-effort and must never disrupt the conversation.
    }
  }
}
