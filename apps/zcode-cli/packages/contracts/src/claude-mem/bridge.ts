// ============================================================
// ClaudeMemRuntimeBridge - engine-agnostic async capture bridge
// ============================================================

import { CLAUDE_MEM_PLATFORM_SOURCE } from "./contract.js";
import type { ClaudeMemRuntimeClient } from "./client.js";

const MINIMUM_USER_WORDS = 3;

function countWords(text: string): number {
  return text.split(/\s+/u).filter(Boolean).length;
}

const PRIVATE_TAG_PATTERN = /<private\b[^>]*>[\s\S]*?<\/private>/iu;

const READ_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  "read",
  "glob",
  "grep",
  "ls",
  "listdir",
  "findbyname",
  "read_file",
  "read_file_content",
  "read_many_files",
  "grep_search",
  "find_by_name",
  "find_files",
  "list_files",
  "list_dir",
  "list_directory",
  "search_files",
  "view_file",
  "todo_read",
  "todoread",
]);

const MEMORY_TOOL_PREFIX = "memory_";

const TOOL_NAME_ALIASES: Readonly<Record<string, string>> = {
  read: "Read",
  read_file: "Read",
  read_file_content: "Read",
  read_many_files: "Read",
  view_file: "Read",
  open_file: "Read",
  glob: "Glob",
  find_files: "Glob",
  find_by_name: "Glob",
  findbyname: "Glob",
  grep: "Grep",
  grep_search: "Grep",
  search_files: "Grep",
  ls: "LS",
  list_files: "LS",
  list_dir: "LS",
  listdir: "LS",
  list_directory: "LS",
  todo_read: "TodoRead",
  todoread: "TodoRead",
  edit: "Edit",
  edit_file: "Edit",
  replace_file_content: "Edit",
  multi_replace_file_content: "Edit",
  write: "Write",
  write_file: "Write",
  write_to_file: "Write",
  create_file: "Write",
  bash: "Bash",
  run_command: "Bash",
  shell: "Bash",
  terminal: "Bash",
  "memory-search": "memory_search",
  "memory_search": "memory_search",
  "memory-timeline": "memory_timeline",
  "memory_timeline": "memory_timeline",
  "memory-get-observations": "memory_get_observations",
  "memory_get_observations": "memory_get_observations",
  "memory-transcript-segment": "memory_transcript_segment",
  "memory_transcript_segment": "memory_transcript_segment",
  "memory-save": "memory_save",
  "memory_save": "memory_save",
};

export function normalizeClaudeMemToolName(toolName: string): string {
  const trimmed = toolName.trim();
  if (!trimmed) return "";
  return TOOL_NAME_ALIASES[trimmed.toLowerCase()] ?? trimmed;
}

export function isClaudeMemReadOnlyToolName(toolName: string): boolean {
  const normalized = normalizeClaudeMemToolName(toolName).toLowerCase();
  return READ_ONLY_TOOL_NAMES.has(normalized);
}

export function isClaudeMemInternalMemoryToolName(toolName: string): boolean {
  return normalizeClaudeMemToolName(toolName).toLowerCase().startsWith(MEMORY_TOOL_PREFIX);
}

export function containsClaudeMemPrivateTag(value: unknown): boolean {
  if (typeof value === "string") return PRIVATE_TAG_PATTERN.test(value);
  if (value === undefined || value === null) return false;
  try {
    return PRIVATE_TAG_PATTERN.test(
      typeof value === "string" ? value : JSON.stringify(value) ?? "",
    );
  } catch {
    return false;
  }
}

function isEligibleUserPrompt(prompt: string): boolean {
  return countWords(prompt) >= MINIMUM_USER_WORDS && !containsClaudeMemPrivateTag(prompt);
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
  /** ZCode-normalized tool name; engine-native aliases are normalized again defensively. */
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

export interface ClaudeMemRuntimeBridgeOptions {
  readonly client: ClaudeMemRuntimeClient;
}

interface ClaudeMemTurnState {
  readonly skipped: boolean;
  privateTurn: boolean;
  observedModel?: string;
  readonly cwd?: string;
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

function resolvePlatformSource(): string {
  return CLAUDE_MEM_PLATFORM_SOURCE;
}

/**
 * Unified async capture bridge shared by the native runtime and external turn executors.
 * Every method is synchronous and fire-and-forget: the client schedules loopback HTTP
 * requests without awaiting, so the main conversation never blocks on memory capture.
 */
export class ClaudeMemRuntimeBridge {
  readonly #client: ClaudeMemRuntimeClient;
  readonly #turns = new Map<string, ClaudeMemTurnState>();
  readonly #previousFilesBySession = new Map<string, string[]>();

  constructor(options: ClaudeMemRuntimeBridgeOptions) {
    this.#client = options.client;
  }

  /** Capture the user prompt and open a turn state. Returns true when capture is active. */
  beginTurn(input: ClaudeMemTurnStartInput): boolean {
    const sessionId = input.sessionId?.trim();
    if (!sessionId) return false;
    const skipped = !isEligibleUserPrompt(input.prompt);
    const privateTurn = containsClaudeMemPrivateTag(input.prompt);
    const state: ClaudeMemTurnState = {
      skipped,
      privateTurn,
      observedModel: input.observedModel,
      cwd: input.cwd,
      touchedFiles: new Set(),
    };
    this.#turns.set(sessionId, state);
    if (skipped || privateTurn) return false;
    this.#safe(() =>
      this.#client.captureSessionInit({
        contentSessionId: sessionId,
        project: input.project,
        prompt: input.prompt,
        cwd: input.cwd,
        platformSource: resolvePlatformSource(),
        customTitle: input.customTitle,
        nativePromptId: input.nativePromptId,
      }),
    );
    return true;
  }

  /** Capture a non-read-only tool completion for the active turn. */
  recordToolCompletion(input: ClaudeMemToolCompletionInput): void {
    const sessionId = input.sessionId?.trim();
    if (!sessionId) return;
    const rawToolName = input.toolName?.trim() ?? "";
    const toolName = normalizeClaudeMemToolName(rawToolName);
    if (!toolName) return;
    const state = this.#turns.get(sessionId);
    const touchedFiles = extractTouchedFiles(input.toolInput);
    if (state) {
      for (const file of touchedFiles) state.touchedFiles.add(file);
    }
    if (state?.skipped || state?.privateTurn) return;
    if (
      containsClaudeMemPrivateTag(input.toolInput) ||
      containsClaudeMemPrivateTag(input.toolResponse)
    ) {
      if (state) state.privateTurn = true;
      return;
    }
    if (isClaudeMemReadOnlyToolName(toolName)) return;
    if (isClaudeMemInternalMemoryToolName(toolName)) return;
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
        platformSource: resolvePlatformSource(),
        toolUseId: input.toolUseId,
      }),
    );
  }

  /** Finish the turn and summarize only on normal, non-private, non-trivial completion. */
  endTurn(input: ClaudeMemTurnEndInput): void {
    const sessionId = input.sessionId?.trim();
    if (!sessionId) return;
    const state = this.#turns.get(sessionId);
    this.#turns.delete(sessionId);
    if (state) {
      if (state.touchedFiles.size > 0) {
        this.#previousFilesBySession.set(sessionId, [...state.touchedFiles]);
      }
    }
    if (!state || state.skipped || state.privateTurn) return;
    if (input.status !== "completed") return;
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
        platformSource: resolvePlatformSource(),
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

  #safe(run: () => void): void {
    try {
      run();
    } catch {
      // Capture is best-effort and must never disrupt the conversation.
    }
  }
}
