import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import type { ExternalTurnExecutionRequest, Logger } from "@zcode/contracts";
import {
  ClaudeMemRuntimeClient,
  type ClaudeMemRuntimeClientOptions,
  type ClaudeMemRuntimeState,
} from "@zcode/contracts/claude-mem";
import {
  resolveManagedWorktreeSourcePath,
  type WorkspaceHookTrustIdentityFs,
} from "@zcode/shared/managed-worktree";
import { normalizeToolName } from "./child-work-launch.js";

const PLATFORM_SOURCE = "zcode";
const ZCODE_DATA_BASE_DIR_ENV_KEY = "ZCODE_DATA_BASE_DIR";
const MIN_MEANINGFUL_WORDS = 3;
const PRIVATE_TURN_PATTERN = /<private>[\s\S]*?(?:<\/private>|$)/iu;

/** Antigravity native read-only tools that must never pollute memory observations. */
const READ_ONLY_NATIVE_TOOL_NAMES = new Set([
  "codebase_search",
  "fetch_url",
  "find_by_name",
  "find_files",
  "glob",
  "grep",
  "grep_search",
  "list_dir",
  "list_directory",
  "list_files",
  "list_mcp_resources",
  "read_file",
  "read_mcp_resource",
  "read_url_content",
  "retrieve_code_information",
  "ripgrep",
  "search_codebase",
  "search_files",
  "search_web",
  "semantic_search",
  "view_code_item",
  "view_file",
  "view_file_outline",
  "web_search",
]);

const READ_ONLY_NORMALIZED_TOOL_NAMES = new Set([
  "Read",
  "Grep",
  "Glob",
  "List",
  "WebFetch",
  "WebSearch",
  "ListMcpResources",
  "ReadMcpResource",
]);

const SKIPPED_NORMALIZED_TOOL_NAMES = new Set([
  "Agent",
  "Task",
  "TodoWrite",
  "Skill",
  "AskUserQuestion",
  "EnterPlanMode",
  "ExitPlanMode",
]);

const FILE_MUTATION_TOOL_NAMES = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

const KNOWN_ANTIGRAVITY_NATIVE_TOOL_NAMES = new Set([
  "bash",
  "edit_file",
  "fetch_url",
  "find_by_name",
  "glob",
  "grep",
  "grep_search",
  "list_dir",
  "multi_replace_file_content",
  "read_file",
  "read_url_content",
  "replace_file_content",
  "ripgrep",
  "run_command",
  "search_web",
  "shell",
  "view_code_item",
  "view_file",
  "view_file_outline",
  "web_search",
  "write_file",
  "write_to_file",
  ...READ_ONLY_NATIVE_TOOL_NAMES,
]);

const FILE_PATH_INPUT_KEYS = new Set([
  "absolutepath",
  "absolute_path",
  "file",
  "file_name",
  "filename",
  "filepath",
  "file_path",
  "path",
  "targetfile",
  "target_file",
]);

const FILE_LIST_INPUT_KEYS = new Set(["files", "paths", "file_paths", "target_files"]);

export interface AntigravityClaudeMemTurnContext {
  readonly runtime: AntigravityClaudeMemRuntime;
  readonly enabled: boolean;
  readonly sessionId: string;
  readonly project: string;
  readonly cwd: string;
}

export interface AntigravityClaudeMemRuntimeOptions {
  readonly zcodeHome?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly logger?: Logger;
  readonly fetchImpl?: typeof fetch;
}

export interface AntigravityCapturedToolFile {
  readonly path: string;
}

export interface AntigravityCapturedToolExecution {
  readonly toolCallId: string;
  readonly nativeToolName: string;
  readonly kind?: string;
  readonly input: Record<string, unknown>;
  readonly output: string;
  readonly status?: "completed" | "failed";
  readonly files?: readonly AntigravityCapturedToolFile[];
  readonly isSubagent?: boolean;
  readonly isTodo?: boolean;
}

export interface AntigravityCapturedObservation {
  readonly toolName: string;
  readonly nativeToolName?: string;
  readonly input: Record<string, unknown>;
  readonly output: string;
}

export interface AntigravityClaudeMemTurnCaptureInput {
  readonly sessionId: string;
  readonly project: string;
  readonly cwd: string;
  readonly modelId: string;
  readonly userPrompt: string;
  readonly response: string;
  readonly tools: readonly AntigravityCapturedToolExecution[];
  readonly normalCompletion: boolean;
}

export function isPrivateAntigravityPrompt(prompt: string): boolean {
  return PRIVATE_TURN_PATTERN.test(prompt);
}

/** Counts whitespace-delimited tokens containing at least one letter/number; markup-only text yields zero. */
export function countMeaningfulWords(text: string): number {
  const stripped = text
    .replace(/```[\s\S]*?```/gu, " ")
    .replace(/<[^>]+>/gu, " ")
    .replace(/https?:\/\/\S+/gu, " ");
  const tokens = stripped
    .split(/\s+/u)
    .map((token) => token.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""))
    .filter((token) => token.length > 0);
  return tokens.length;
}

export function hasMeaningfulAntigravityText(text: string): boolean {
  return countMeaningfulWords(text) >= MIN_MEANINGFUL_WORDS;
}

export function inferAntigravityNativeToolName(input: {
  readonly nativeToolName: string;
  readonly kind?: string;
  readonly input?: Record<string, unknown>;
}): string {
  const raw = input.nativeToolName.trim();
  const kind = (input.kind ?? "").trim().toLowerCase();
  const lower = raw.toLowerCase();
  const title = lower;
  if (KNOWN_ANTIGRAVITY_NATIVE_TOOL_NAMES.has(lower)) return lower;
  if (title.startsWith("write ")) return "write_file";
  if (title.startsWith("edit ")) return "edit_file";
  if (title.startsWith("read ")) return "read_file";
  if (title.startsWith("run ")) return "run_command";
  if (title.startsWith("search ") || title.startsWith("grep ")) return "grep_search";
  if (title.startsWith("find ") || title.startsWith("list ")) return "find_by_name";
  if (input.input) {
    for (const key of ["toolName", "tool_name", "tool"]) {
      const value = input.input[key];
      if (typeof value === "string") {
        const candidate = value.trim().toLowerCase();
        if (KNOWN_ANTIGRAVITY_NATIVE_TOOL_NAMES.has(candidate)) return candidate;
      }
    }
  }
  if (kind === "edit" || kind === "delete" || kind === "move") return "edit_file";
  if (kind === "execute") return "run_command";
  if (kind === "read") return "read_file";
  if (kind === "search") return "grep_search";
  if (kind === "fetch") return "fetch_url";
  return raw || kind || "tool";
}

export function isAntigravityReadOnlyTool(input: {
  readonly nativeToolName: string;
  readonly normalizedToolName: string;
  readonly rawToolName?: string;
  readonly kind?: string;
}): boolean {
  const kind = (input.kind ?? "").trim().toLowerCase();
  if (kind === "read" || kind === "search" || kind === "think") return true;
  const native = input.nativeToolName.trim().toLowerCase();
  const raw = (input.rawToolName ?? input.nativeToolName).trim().toLowerCase();
  if (READ_ONLY_NATIVE_TOOL_NAMES.has(native) || READ_ONLY_NATIVE_TOOL_NAMES.has(raw)) {
    return true;
  }
  if (READ_ONLY_NORMALIZED_TOOL_NAMES.has(input.normalizedToolName)) return true;
  if (
    raw.startsWith("read_") ||
    raw.startsWith("view_") ||
    raw.startsWith("list_") ||
    raw.startsWith("grep") ||
    raw.startsWith("find_") ||
    raw.startsWith("search_") ||
    raw.includes("codebase_search") ||
    raw.includes("search_codebase")
  ) {
    return true;
  }
  return false;
}

export function normalizeAntigravityCapturedTool(
  tool: AntigravityCapturedToolExecution,
): AntigravityCapturedObservation | undefined {
  if (tool.isSubagent || tool.isTodo) return undefined;
  const rawName = tool.nativeToolName.trim();
  if (!rawName) return undefined;
  const nativeToolName = inferAntigravityNativeToolName({
    input: tool.input,
    ...(tool.kind ? { kind: tool.kind } : {}),
    nativeToolName: rawName,
  });
  const normalizedToolName = normalizeToolName(nativeToolName);
  if (isAntigravityReadOnlyTool({
    ...(tool.kind ? { kind: tool.kind } : {}),
    nativeToolName,
    normalizedToolName,
    rawToolName: rawName,
  })) {
    return undefined;
  }
  if (SKIPPED_NORMALIZED_TOOL_NAMES.has(normalizedToolName)) return undefined;
  const lowerNative = nativeToolName.toLowerCase();
  const lowerNormalized = normalizedToolName.toLowerCase();
  const lowerRaw = rawName.toLowerCase();
  if (
    lowerRaw === "invoke_subagent" ||
    lowerRaw === "start_subagent" ||
    lowerRaw === "swarm" ||
    lowerRaw === "agent" ||
    lowerRaw.includes("subagent") ||
    lowerNormalized === "agent"
  ) {
    return undefined;
  }
  // Memory tools are write/read backends surfaced through zcode-host; capturing them would recurse.
  if (
    lowerNative.includes("memory_") ||
    lowerNormalized.includes("memory_") ||
    lowerNative.includes("zcode-host") ||
    lowerNative.startsWith("zcode_")
  ) {
    return undefined;
  }
  const nativeField =
    nativeToolName !== normalizedToolName ? nativeToolName : undefined;
  return {
    ...(nativeField ? { nativeToolName: nativeField } : {}),
    input: tool.input ?? {},
    output: tool.output ?? "",
    toolName: normalizedToolName,
  };
}

function pushUniquePath(paths: string[], seen: Set<string>, value: unknown): void {
  if (typeof value !== "string") return;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2048) return;
  const key = process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
  if (seen.has(key)) return;
  seen.add(key);
  paths.push(trimmed);
}

function collectInputPaths(value: unknown, paths: string[], seen: Set<string>, depth = 0): void {
  if (depth > 6 || value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) collectInputPaths(item, paths, seen, depth + 1);
    return;
  }
  const record = value as Record<string, unknown>;
  for (const [key, child] of Object.entries(record)) {
    const normalizedKey = key.toLowerCase();
    if (FILE_PATH_INPUT_KEYS.has(normalizedKey)) {
      pushUniquePath(paths, seen, child);
      continue;
    }
    if (FILE_LIST_INPUT_KEYS.has(normalizedKey)) {
      if (Array.isArray(child)) {
        for (const item of child) pushUniquePath(paths, seen, item);
      } else {
        pushUniquePath(paths, seen, child);
      }
      continue;
    }
    if (typeof child === "object" && child !== null) {
      collectInputPaths(child, paths, seen, depth + 1);
    }
  }
}

/** File paths touched by edit/write tools in a turn, used for smart rules `files` matching. */
export function collectAntigravityTouchedFiles(
  tools: readonly AntigravityCapturedToolExecution[],
): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();
  for (const tool of tools) {
    if (tool.isSubagent || tool.isTodo) continue;
    const observation = normalizeAntigravityCapturedTool(tool);
    if (!observation || !FILE_MUTATION_TOOL_NAMES.has(observation.toolName)) continue;
    collectInputPaths(tool.input, paths, seen);
    for (const file of tool.files ?? []) {
      pushUniquePath(paths, seen, file.path);
    }
  }
  return paths;
}

export function formatAntigravitySmartRulesPrompt(rules: string, prompt: string): string {
  const trimmed = rules.trim();
  if (!trimmed) return prompt;
  return `<system-reminder>\n${trimmed}\n</system-reminder>\n\n${prompt}`;
}

export interface AntigravityToolCallFinalizedInput {
  readonly callId: string;
  readonly toolName: string;
  readonly kind: string;
  readonly input: Record<string, unknown>;
  readonly output: string;
  readonly status: "completed" | "failed";
  readonly files: readonly { readonly path: string }[];
  readonly isSubagent: boolean;
  readonly isTodo: boolean;
}

export function createAntigravityToolCaptureCollector(): {
  readonly tools: AntigravityCapturedToolExecution[];
  readonly onToolCallFinalized: (tool: AntigravityToolCallFinalizedInput) => void;
} {
  const tools: AntigravityCapturedToolExecution[] = [];
  return {
    onToolCallFinalized(tool) {
      tools.push({
        files: tool.files,
        input: tool.input,
        isSubagent: tool.isSubagent,
        isTodo: tool.isTodo,
        kind: tool.kind,
        nativeToolName: tool.toolName,
        output: tool.output,
        status: tool.status,
        toolCallId: tool.callId,
      });
    },
    tools,
  };
}

export async function resolveAntigravityClaudeMemTurnContext(
  runtime: AntigravityClaudeMemRuntime,
  request: Pick<ExternalTurnExecutionRequest, "sessionId" | "workingDirectory" | "workspaceRoot">,
): Promise<AntigravityClaudeMemTurnContext | undefined> {
  try {
    const state = await runtime.resolveState();
    if (!state.enabled) return undefined;
    const project = await runtime.resolveProjectName({
      workingDirectory: request.workingDirectory,
      workspaceRoot: request.workspaceRoot,
    });
    return {
      cwd: request.workingDirectory,
      enabled: true,
      project,
      runtime,
      sessionId: String(request.sessionId),
    };
  } catch {
    return undefined;
  }
}

export async function applyAntigravitySmartRulesToPrompt(
  runtime: AntigravityClaudeMemRuntime,
  context: AntigravityClaudeMemTurnContext | undefined,
  userPrompt: string,
  prompt: string,
): Promise<string> {
  if (!context) return prompt;
  try {
    const files = runtime.getLastTurnFiles(context.sessionId);
    const rules = await runtime.getSmartRules({
      cwd: context.cwd,
      ...(files && files.length > 0 ? { files } : {}),
      project: context.project,
      prompt: userPrompt,
      sessionId: context.sessionId,
    });
    return rules ? formatAntigravitySmartRulesPrompt(rules, prompt) : prompt;
  } catch {
    return prompt;
  }
}

export function completeAntigravityClaudeMemTurn(
  runtime: AntigravityClaudeMemRuntime,
  context: AntigravityClaudeMemTurnContext | undefined,
  tools: readonly AntigravityCapturedToolExecution[],
  input: {
    readonly userPrompt: string;
    readonly response: string;
    readonly stopReason: string;
    readonly modelId: string;
  },
): void {
  if (!context) return;
  runtime.setLastTurnFiles(
    context.sessionId,
    isPrivateAntigravityPrompt(input.userPrompt)
      ? []
      : collectAntigravityTouchedFiles(tools),
  );
  if (input.stopReason !== "end_turn") return;
  runtime.captureTurn({
    cwd: context.cwd,
    modelId: input.modelId,
    normalCompletion: true,
    project: context.project,
    response: input.response,
    sessionId: context.sessionId,
    tools,
    userPrompt: input.userPrompt,
  });
}

const nodeTrustIdentityFs: WorkspaceHookTrustIdentityFs = {
  readFile: (path) => readFile(path, "utf8"),
  realpath: (path) => realpath(path),
  stat: async (path) => {
    try {
      const info = await stat(path);
      return { isDirectory: info.isDirectory(), isFile: info.isFile() };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  },
};

function resolveZCodeDataBaseDir(env: Readonly<Record<string, string | undefined>>): string {
  return env[ZCODE_DATA_BASE_DIR_ENV_KEY]?.trim() || homedir();
}

export class AntigravityClaudeMemRuntime {
  readonly client: ClaudeMemRuntimeClient;
  readonly #env: Readonly<Record<string, string | undefined>>;
  readonly #projectByRoot = new Map<string, string>();
  readonly #lastTurnFiles = new Map<string, readonly string[]>();

  constructor(options: AntigravityClaudeMemRuntimeOptions = {}) {
    this.#env = options.env ?? process.env;
    const logger = options.logger;
    const clientOptions: ClaudeMemRuntimeClientOptions = {
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      env: this.#env,
      ...(logger
        ? {
            logger: {
              debug(message, context) {
                logger.debug(message, context);
              },
            },
          }
        : {}),
      ...(options.zcodeHome ? { zcodeHome: options.zcodeHome } : {}),
    };
    this.client = new ClaudeMemRuntimeClient(clientOptions);
  }

  resolveState(): Promise<ClaudeMemRuntimeState> {
    return this.client.resolveState();
  }

  async resolveProjectName(input: {
    readonly workspaceRoot: string;
    readonly workingDirectory: string;
  }): Promise<string> {
    const root = resolve(input.workspaceRoot || input.workingDirectory);
    const cached = this.#projectByRoot.get(root);
    if (cached) return cached;
    let repositoryPath = root;
    try {
      const mapped = await resolveManagedWorktreeSourcePath(
        root,
        resolveZCodeDataBaseDir(this.#env),
        nodeTrustIdentityFs,
      );
      if (mapped) repositoryPath = mapped;
    } catch {
      // Non-worktree or inaccessible managed root falls back to the workspace directory itself.
    }
    const name =
      basename(resolve(repositoryPath)) ||
      basename(resolve(input.workingDirectory)) ||
      "project";
    this.#projectByRoot.set(root, name);
    return name;
  }

  getContextInject(input: {
    readonly sessionId: string;
    readonly project: string;
    readonly cwd: string;
  }): Promise<string | null> {
    return this.client.getContextInject({
      cwd: input.cwd,
      platformSource: PLATFORM_SOURCE,
      project: input.project,
      sessionId: input.sessionId,
    });
  }

  getSmartRules(input: {
    readonly sessionId: string;
    readonly prompt: string;
    readonly project: string;
    readonly cwd: string;
    readonly files?: readonly string[];
  }): Promise<string | null> {
    return this.client.getSmartRules({
      cwd: input.cwd,
      ...(input.files && input.files.length > 0 ? { files: input.files } : {}),
      platformSource: PLATFORM_SOURCE,
      project: input.project,
      prompt: input.prompt,
      sessionId: input.sessionId,
    });
  }

  getLastTurnFiles(sessionId: string): readonly string[] | undefined {
    return this.#lastTurnFiles.get(sessionId);
  }

  setLastTurnFiles(sessionId: string, files: readonly string[]): void {
    if (files.length === 0) {
      this.#lastTurnFiles.delete(sessionId);
      return;
    }
    this.#lastTurnFiles.set(sessionId, [...files]);
  }

  resetSession(sessionId: string): void {
    this.client.resetSession(sessionId);
    this.#lastTurnFiles.delete(sessionId);
  }

  /**
   * Reports a completed Antigravity turn to the local worker asynchronously.
   * Cancelled/failed/private/short turns never emit a summary; observations are
   * only flushed for normal completions, and subagent/read-only tools are skipped.
   */
  captureTurn(input: AntigravityClaudeMemTurnCaptureInput): void {
    if (!input.normalCompletion) return;
    if (isPrivateAntigravityPrompt(input.userPrompt)) return;
    if (!hasMeaningfulAntigravityText(input.userPrompt)) return;
    this.client.captureSessionInit({
      contentSessionId: input.sessionId,
      cwd: input.cwd,
      platformSource: PLATFORM_SOURCE,
      project: input.project,
      prompt: input.userPrompt,
    });
    for (const tool of input.tools) {
      const observation = normalizeAntigravityCapturedTool(tool);
      if (!observation) continue;
      this.client.captureObservation({
        contentSessionId: input.sessionId,
        cwd: input.cwd,
        ...(observation.nativeToolName ? { nativeToolName: observation.nativeToolName } : {}),
        platformSource: PLATFORM_SOURCE,
        toolInput: observation.input,
        toolName: observation.toolName,
        toolResponse: observation.output,
        toolUseId: tool.toolCallId,
      });
    }
    if (!hasMeaningfulAntigravityText(input.response)) return;
    const trimmedResponse = input.response.trim();
    if (!trimmedResponse) return;
    this.client.captureSummarize({
      contentSessionId: input.sessionId,
      cwd: input.cwd,
      lastAssistantMessage: trimmedResponse,
      observedModel: input.modelId,
      platformSource: PLATFORM_SOURCE,
    });
  }

  flushPendingCaptures(): Promise<void> {
    return this.client.flushPendingCaptures();
  }
}
