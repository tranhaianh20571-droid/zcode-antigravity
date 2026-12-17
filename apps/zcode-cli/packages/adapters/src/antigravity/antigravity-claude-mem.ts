import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { ExternalTurnExecutionRequest, Logger } from "@zcode/contracts";
import {
  CLAUDE_MEM_PLATFORM_SOURCE,
  ClaudeMemRuntimeBridge,
  createUnavailableClaudeMemRuntimePort,
  isClaudeMemMainMemoryTaskType,
  resolveClaudeMemProjectNameFromPaths,
  type ClaudeMemRuntimePort,
  type ClaudeMemRuntimeState,
} from "@zcode/contracts/claude-mem";
import {
  resolveManagedWorktreeSourcePath,
  type WorkspaceHookTrustIdentityFs,
} from "@zcode/shared/managed-worktree";
import { normalizeToolName } from "./child-work-launch.js";

const ZCODE_DATA_BASE_DIR_ENV_KEY = "ZCODE_DATA_BASE_DIR";

/** Antigravity native tool names normalized before the shared bridge sees them. */
const KNOWN_ANTIGRAVITY_NATIVE_TOOL_NAMES = new Set([
  "bash",
  "codebase_search",
  "edit_file",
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
  "multi_replace_file_content",
  "read_file",
  "read_mcp_resource",
  "read_url_content",
  "replace_file_content",
  "retrieve_code_information",
  "ripgrep",
  "run_command",
  "search_codebase",
  "search_files",
  "search_replace",
  "find_and_replace",
  "search_web",
  "semantic_search",
  "shell",
  "view_code_item",
  "view_file",
  "view_file_outline",
  "web_search",
  "write_file",
  "write_to_file",
]);

export interface AntigravityClaudeMemTurnContext {
  readonly runtime: AntigravityClaudeMemRuntime;
  readonly enabled: boolean;
  readonly sessionId: string;
  readonly project: string;
  readonly cwd: string;
}

export interface AntigravityClaudeMemRuntimeOptions {
  readonly client?: ClaudeMemRuntimePort;
  readonly bridge?: ClaudeMemRuntimeBridge;
  readonly zcodeHome?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly logger?: Logger;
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

/**
 * Antigravity-specific normalization only: ACP tool names map to the ZCode
 * normalized name (and keep `native_tool_name` when it differs). Read-only,
 * subagent and private filtering all live in the shared ClaudeMemRuntimeBridge.
 */
export function normalizeAntigravityCapturedTool(
  tool: AntigravityCapturedToolExecution,
): AntigravityCapturedObservation | undefined {
  if (tool.isSubagent || tool.isTodo) return undefined;
  // 修复原因：ACP 的 kind="think" 是思考事件，不是工具副作用；必须在归一化阶段跳过，
  // 否则共享桥按显式白名单无法识别它而产生噪声观察。
  if (tool.kind?.trim().toLowerCase() === "think") return undefined;
  const rawName = tool.nativeToolName.trim();
  if (!rawName) return undefined;
  const nativeToolName = inferAntigravityNativeToolName({
    input: tool.input,
    ...(tool.kind ? { kind: tool.kind } : {}),
    nativeToolName: rawName,
  });
  const normalizedToolName = normalizeToolName(nativeToolName);
  const nativeField = nativeToolName !== normalizedToolName ? nativeToolName : undefined;
  return {
    ...(nativeField ? { nativeToolName: nativeField } : {}),
    input: tool.input ?? {},
    output: tool.output ?? "",
    toolName: normalizedToolName,
  };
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
  request: Pick<
    ExternalTurnExecutionRequest,
    "sessionId" | "workingDirectory" | "workspaceRoot" | "taskType" | "memoryPromptMode"
  >,
): Promise<AntigravityClaudeMemTurnContext | undefined> {
  try {
    // 与原生一致的统一门控：主记忆任务类型 + 宿主切换到 claude-mem 模式 + 隔离设置已启用。
    // 子代理/工作流 runtime 即便选择 Antigravity 模型也不会挂载任何记忆面。
    if (request.memoryPromptMode !== "claude-mem") return undefined;
    if (!isClaudeMemMainMemoryTaskType(request.taskType)) return undefined;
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
    const files = runtime.bridge.getPreviousTurnFiles(context.sessionId);
    const rules = await runtime.getSmartRules({
      cwd: context.cwd,
      ...(files.length > 0 ? { files } : {}),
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
  if (input.stopReason !== "end_turn") return;
  const bridge = context.runtime.bridge;
  bridge.beginTurn({
    cwd: context.cwd,
    observedModel: input.modelId,
    project: context.project,
    prompt: input.userPrompt,
    sessionId: context.sessionId,
  });
  for (const tool of tools) {
    const observation = normalizeAntigravityCapturedTool(tool);
    if (!observation) continue;
    bridge.recordToolCompletion({
      cwd: context.cwd,
      ...(observation.nativeToolName ? { nativeToolName: observation.nativeToolName } : {}),
      project: context.project,
      sessionId: context.sessionId,
      succeeded: tool.status !== "failed",
      toolInput: observation.input,
      toolName: observation.toolName,
      toolResponse: observation.output,
      toolUseId: tool.toolCallId,
    });
  }
  bridge.endTurn({
    cwd: context.cwd,
    lastAssistantMessage: input.response,
    observedModel: input.modelId,
    sessionId: context.sessionId,
    status: "completed",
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
  readonly client: ClaudeMemRuntimePort;
  readonly bridge: ClaudeMemRuntimeBridge;
  readonly #env: Readonly<Record<string, string | undefined>>;
  readonly #projectByRoot = new Map<string, string>();

  constructor(options: AntigravityClaudeMemRuntimeOptions = {}) {
    this.#env = options.env ?? process.env;
    this.client = options.client ?? createUnavailableClaudeMemRuntimePort();
    this.bridge = options.bridge ?? new ClaudeMemRuntimeBridge({ client: this.client });
  }

  resolveState(): Promise<ClaudeMemRuntimeState> {
    return this.client.resolveSettings();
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
    const name = resolveClaudeMemProjectNameFromPaths({
      repositoryPath,
      workingDirectory: input.workingDirectory,
    });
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
      platformSource: CLAUDE_MEM_PLATFORM_SOURCE,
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
      platformSource: CLAUDE_MEM_PLATFORM_SOURCE,
      project: input.project,
      prompt: input.prompt,
      sessionId: input.sessionId,
    });
  }

  resetSession(sessionId: string): void {
    this.client.resetSession(sessionId);
    this.bridge.resetSession(sessionId);
  }

  endSession(sessionId: string, reason?: string): void {
    this.bridge.endSession({
      ...(reason ? { reason } : {}),
      sessionId,
    });
  }

  flushPendingCaptures(): Promise<void> {
    return this.bridge.flushPendingCaptures();
  }
}
