import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { CollaborationMode } from "@zcode/contracts";
import { buildMemoryPromptContent, type MemoryPromptMode } from "@zcode/contracts/claude-mem";
import { formatGenUiPathForPrompt } from "@zcode/shared/gen-ui";

const HOST_PROMPT_HEADING = "# Zeno Host Environment";
const MAX_INSTRUCTION_FILE_BYTES = 32 * 1024;
const MAX_TOTAL_INSTRUCTION_BYTES = 64 * 1024;
const USER_INSTRUCTION_CANDIDATES = [
  [".zcode", "AGENTS.md"],
  [".zcode", "CLAUDE.md"],
  [".claude", "CLAUDE.md"],
] as const;
const WORKSPACE_INSTRUCTION_FILENAMES = ["AGENTS.md", "CLAUDE.md"] as const;

export interface AntigravityDiscoveredInstructionFile {
  readonly path: string;
  readonly fileName: string;
  readonly scope: "user" | "workspace";
  readonly content: string;
  readonly truncated: boolean;
}

export interface AntigravityInstructionDiscoveryInput {
  readonly workingDirectory: string;
  readonly workspaceRoot: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
}

export interface AntigravitySystemPromptAppendInput extends AntigravityInstructionDiscoveryInput {
  readonly collaborationMode?: CollaborationMode | string;
  /** 会话入口治理模式：native（默认）/ intent。 */
  readonly governanceMode?: "native" | "intent";
  readonly platform?: NodeJS.Platform | string;
  readonly genUiOutputDirectory?: string;
  readonly desktopVisualGuidance?: string;
  readonly instructionFiles?: readonly AntigravityDiscoveredInstructionFile[];
  /** `claude-mem` appends the shared `# Memory` section after the host prompt. */
  readonly memoryPromptMode?: MemoryPromptMode;
  /** Startup timeline from `/api/context/inject`; only supplied on `session/new`. */
  readonly memoryTimeline?: string | null;
}

export type AntigravitySystemPromptAppendCapability =
  | {
      readonly supported: true;
      readonly advertisedVia:
        | "agentCapabilities._meta.antigravity.systemPrompt.append"
        | "topLevel._meta.antigravity.systemPrompt.append"
        | "agentCapabilities._meta.antigravity.systemPromptAppend"
        | "topLevel._meta.antigravity.systemPromptAppend";
    }
  | { readonly supported: false };

export interface AntigravitySessionMetaOptions {
  /** Extension point reserved for Ticket 05 (`_meta.antigravity.eagerMcpServers`). */
  readonly eagerMcpServers?: readonly string[];
}

/**
 * Keeps Antigravity's native system prompt intact and inspects the ACP
 * initialize capabilities for the official system-prompt append extension.
 */
export function resolveAntigravitySystemPromptAppendCapability(
  initializeRaw: unknown,
): AntigravitySystemPromptAppendCapability {
  const record = asRecord(initializeRaw);
  const agentCapabilities = asRecord(record?.agentCapabilities);
  const agentMeta = asRecord(agentCapabilities?._meta);
  const agentAntigravity = asRecord(agentMeta?.antigravity);
  const agentSystemPrompt = asRecord(agentAntigravity?.systemPrompt);
  if (agentSystemPrompt?.append === true) {
    return {
      advertisedVia: "agentCapabilities._meta.antigravity.systemPrompt.append",
      supported: true,
    };
  }
  if (agentAntigravity?.systemPromptAppend === true) {
    return {
      advertisedVia: "agentCapabilities._meta.antigravity.systemPromptAppend",
      supported: true,
    };
  }
  const topMeta = asRecord(record?._meta);
  const topAntigravity = asRecord(topMeta?.antigravity);
  const topSystemPrompt = asRecord(topAntigravity?.systemPrompt);
  if (topSystemPrompt?.append === true) {
    return {
      advertisedVia: "topLevel._meta.antigravity.systemPrompt.append",
      supported: true,
    };
  }
  if (topAntigravity?.systemPromptAppend === true) {
    return {
      advertisedVia: "topLevel._meta.antigravity.systemPromptAppend",
      supported: true,
    };
  }
  return { supported: false };
}

export function buildAntigravitySessionMeta(
  initializeRaw: unknown,
  systemPromptAppend?: string,
  options: AntigravitySessionMetaOptions = {},
): { readonly antigravity: Record<string, unknown> } | undefined {
  const capability = resolveAntigravitySystemPromptAppendCapability(initializeRaw);
  const antigravity: Record<string, unknown> = {};
  const append = systemPromptAppend?.trim();
  if (capability.supported && append) {
    antigravity.systemPrompt = { append };
    if (capability.advertisedVia.endsWith("systemPromptAppend")) {
      // Graceful fallback metadata for runtimes that advertised a flat flag.
      antigravity.systemPromptAppend = append;
    }
  }
  const eagerMcpServers = options.eagerMcpServers?.filter((name) => name.trim().length > 0) ?? [];
  if (eagerMcpServers.length > 0) {
    antigravity.eagerMcpServers = [...eagerMcpServers];
  }
  return Object.keys(antigravity).length > 0 ? { antigravity } : undefined;
}

/**
 * Reads the exact `_meta.antigravity.systemPrompt.append` text sent on session params.
 */
export function readAntigravitySystemPromptAppend(
  params: Record<string, unknown>,
): string | undefined {
  const meta = asRecord(params._meta);
  const antigravity = asRecord(meta?.antigravity);
  const systemPrompt = asRecord(antigravity?.systemPrompt);
  const append = systemPrompt?.append;
  return typeof append === "string" && append.length > 0 ? append : undefined;
}

/**
 * Builds session/new or session/resume parameters carrying Zeno's host
 * instruction append through `_meta.antigravity.systemPrompt.append`.
 */
export function withAntigravitySessionMeta<T extends Record<string, unknown>>(
  params: T,
  initializeRaw: unknown,
  systemPromptAppend?: string,
  options: AntigravitySessionMetaOptions = {},
): T {
  const meta = buildAntigravitySessionMeta(initializeRaw, systemPromptAppend, options);
  if (!meta) return params;
  const existingMeta = asRecord(params._meta) ?? {};
  const existingAntigravity = asRecord(existingMeta.antigravity) ?? {};
  return {
    ...params,
    _meta: {
      ...existingMeta,
      antigravity: {
        ...existingAntigravity,
        ...meta.antigravity,
      },
    },
  };
}

export async function buildAntigravitySystemPromptAppend(
  input: AntigravitySystemPromptAppendInput,
): Promise<string> {
  const instructionFiles =
    input.instructionFiles ?? (await discoverAntigravityInstructionFiles(input));
  return renderAntigravitySystemPromptAppend({ ...input, instructionFiles });
}

export function renderAntigravitySystemPromptAppend(
  input: AntigravitySystemPromptAppendInput & {
    readonly instructionFiles?: readonly AntigravityDiscoveredInstructionFile[];
  },
): string {
  const workspaceRoot = resolve(input.workspaceRoot);
  const workingDirectory = resolve(input.workingDirectory);
  const platform = input.platform ?? process.platform;
  const collaborationMode = input.collaborationMode?.trim() || "unknown";
  const governanceMode =
    input.governanceMode ?? (collaborationMode === "plan" ? "intent" : "native");
  const executionMode = collaborationMode === "plan" ? "build" : collaborationMode;
  // 展示给模型前统一正斜杠，避免 Windows 路径在 JSON 引用里漏转义反斜杠。
  const genUiDirectory = input.genUiOutputDirectory?.trim()
    ? formatGenUiPathForPrompt(input.genUiOutputDirectory.trim())
    : undefined;
  const instructionFiles = input.instructionFiles ?? [];
  const lines = [
    HOST_PROMPT_HEADING,
    "",
    "## Host identity",
    "- You are running inside Zeno, the Zeno coding environment (desktop or CLI), not the standalone Antigravity App or Antigravity IDE. Never claim to be the Antigravity App/IDE.",
    "- Do not mention or use Antigravity-only slash commands (such as /config, /settings, /keybindings, /hooks, /mcp), sidecar:// links, or Antigravity built-in browser and computer-use (CUA) tools. Those surfaces do not exist inside Zeno.",
    "- Zeno environment capabilities (embedded browser, Zeno CUA, history lookup) are provided separately through Zeno-provided MCP tools when enabled; prefer Antigravity's native file, edit, and terminal tools for coding work.",
    "",
    "## Zeno host conventions",
    ...(input.desktopVisualGuidance ? [input.desktopVisualGuidance] : []),
    ...(genUiDirectory
      ? [
          // 普通文件链接不会触发内联渲染，交互视图必须使用技能约定的引用格式。
          `- Gen UI output directory for this session: ${genUiDirectory}. Save HTML fragments there and use ::visualize references for inline views.`,
        ]
      : ["- Gen UI output directory: not configured for this session."]),
    '- Inline code comments: use the ::code-comment{...} directive to attach feedback to specific code lines (for example ::code-comment{title="[P2] Off-by-one" body="Loop iterates past the end when length is 0." file="/path/to/foo.ts" start=10 end=11 priority=2}). Required attributes: title, body, file; optional: start, end, priority (0-3). Emit one directive per actionable comment with tight 1-based line ranges.',
    "- Other local files: return local file references as clickable Markdown links with absolute paths (e.g. [name.ts](/absolute/path/to/name.ts)); reference code locations as path:line.",
    "- Local ports: return localhost web URLs as clickable Markdown links (e.g. [app](http://127.0.0.1:8080) or [app](http://localhost:3000)).",
    "",
    "## Dynamic environment context",
    `- Workspace root: ${workspaceRoot}`,
    `- Working directory: ${workingDirectory}`,
    `- Platform: ${platform}`,
    `- Collaboration mode: ${collaborationMode}`,
    `- Governance mode: ${governanceMode}`,
    `- Execution policy: ${executionMode}`,
    "",
    ...renderPermissionRules(governanceMode, executionMode, genUiDirectory),
    "",
    "## Zeno user and workspace instructions (AGENTS.md / CLAUDE.md)",
    renderInstructionFiles(instructionFiles),
  ];
  let rendered = lines.join("\n");
  if (input.memoryPromptMode === "claude-mem") {
    const memoryPrompt = buildMemoryPromptContent({ mode: "claude-mem" });
    if (memoryPrompt) rendered = `${rendered}\n\n${memoryPrompt}`;
    const timeline = input.memoryTimeline?.trim();
    if (timeline) rendered = `${rendered}\n\n${timeline}`;
  }
  return rendered;
}

export async function discoverAntigravityInstructionFiles(
  input: AntigravityInstructionDiscoveryInput,
): Promise<AntigravityDiscoveredInstructionFile[]> {
  const home = resolveInstructionHomeDir(input);
  const candidates: Array<{ path: string; fileName: string; scope: "user" | "workspace" }> = [];
  for (const segments of USER_INSTRUCTION_CANDIDATES) {
    if (!home) continue;
    candidates.push({
      path: join(home, ...segments),
      fileName: segments[segments.length - 1]!,
      scope: "user",
    });
  }
  for (const directory of resolveWorkspaceInstructionDirectories(input)) {
    for (const fileName of WORKSPACE_INSTRUCTION_FILENAMES) {
      candidates.push({
        path: join(directory, fileName),
        fileName,
        scope: "workspace",
      });
    }
  }
  const seen = new Set<string>();
  const files: AntigravityDiscoveredInstructionFile[] = [];
  let totalBytes = 0;
  for (const candidate of candidates) {
    const key = process.platform === "win32" ? candidate.path.toLowerCase() : candidate.path;
    if (seen.has(key)) continue;
    seen.add(key);
    if (totalBytes >= MAX_TOTAL_INSTRUCTION_BYTES) break;
    const file = await readInstructionFile(candidate, MAX_TOTAL_INSTRUCTION_BYTES - totalBytes);
    if (!file || !file.content.trim()) continue;
    totalBytes += Buffer.byteLength(file.content, "utf8");
    files.push(file);
  }
  return files;
}

function resolveInstructionHomeDir(
  input: Pick<AntigravityInstructionDiscoveryInput, "env" | "homeDir">,
): string | undefined {
  if (input.homeDir?.trim()) return resolve(input.homeDir.trim());
  const env = input.env ?? process.env;
  const envHome = env.HOME?.trim() || env.USERPROFILE?.trim();
  return resolve(envHome && envHome.length > 0 ? envHome : homedir());
}

function resolveWorkspaceInstructionDirectories(
  input: Pick<AntigravityInstructionDiscoveryInput, "workingDirectory" | "workspaceRoot">,
): string[] {
  const workingDirectory = resolve(input.workingDirectory);
  const workspaceRoot = resolve(input.workspaceRoot);
  const directories: string[] = [];
  let current = workingDirectory;
  const rootIsAncestor = isPathInside(workspaceRoot, workingDirectory);
  while (true) {
    directories.push(current);
    if (rootIsAncestor && pathsEqual(current, workspaceRoot)) break;
    if (!rootIsAncestor && pathsEqual(current, dirname(current))) break;
    const parent = dirname(current);
    if (pathsEqual(parent, current)) break;
    if (!rootIsAncestor && directories.length > 64) break;
    current = parent;
    if (!rootIsAncestor && pathsEqual(current, dirname(current))) {
      directories.push(current);
      break;
    }
  }
  if (!rootIsAncestor && !directories.some((dir) => pathsEqual(dir, workspaceRoot))) {
    directories.push(workspaceRoot);
  }
  return directories.reverse();
}

async function readInstructionFile(
  candidate: { path: string; fileName: string; scope: "user" | "workspace" },
  remainingBudget: number,
): Promise<AntigravityDiscoveredInstructionFile | undefined> {
  let info;
  try {
    info = await stat(candidate.path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "EISDIR" || code === "ENOTDIR") return undefined;
    throw error;
  }
  if (!info.isFile()) return undefined;
  const maxBytes = Math.max(0, Math.min(MAX_INSTRUCTION_FILE_BYTES, remainingBudget));
  if (maxBytes === 0) return undefined;
  const bytes = await readFile(candidate.path);
  const truncated = bytes.byteLength > maxBytes;
  const content = bytes.subarray(0, maxBytes).toString("utf8");
  return {
    path: candidate.path,
    fileName: candidate.fileName,
    scope: candidate.scope,
    content,
    truncated,
  };
}

/**
 * 权限与治理规则（精简英文，与 ZCode 原生提示风格一致）：
 * - Native：Build / Guarded / YOLO 执行权限策略。
 * - Intent：只读与独立实验目录放行，越界走意图确认；危险命令永远单次确认。
 */
/**
 * 所有治理模式共享的 run_command 用途说明语言规则（纯静态，不注入 UI locale）：
 * 用用户本人消息的自然语言写，忽略系统提醒、命令文本与工具输出语言（防止英文 system-reminder 或命令误导模型写英文）。
 */
const ANTIGRAVITY_TOOL_SUMMARY_LANGUAGE_RULE =
  "- When calling run_command, always set toolSummary in the user's conversation language (Chinese when the user's own chat messages are in Chinese, English for English messages) to state plainly what the command does and whether it modifies any files; judge that language only from the user's own messages, ignoring system reminders, command text, and tool outputs.";

function renderPermissionRules(
  governanceMode: "native" | "intent",
  executionMode: string,
  genUiOutputDirectory: string | undefined,
): string[] {
  if (governanceMode === "intent") {
    const genUiLine = genUiOutputDirectory?.trim()
      ? `- Writes, edits, and deletes inside the session Gen UI output directory (${genUiOutputDirectory.trim()}) need no approval.`
      : "- Writes, edits, and deletes inside the session Gen UI output directory need no approval.";
    return [
      "## Permission rules (Intent mode)",
      "- You are in Intent mode: the main agent is the intent layer. Read-only exploration and Gen UI prototypes run without approval; workspace documents (.md, .mdx, .txt, .mmd, .mermaid) require one batch approval card before any change; direct edits to project source code, HTML, or configs outside the session Gen UI directory are denied. During discussion, write nothing silently to disk.",
      genUiLine,
      "- Workspace documents (.md, .mdx, .txt, .mmd, .mermaid): call zcode_request_doc_edit FIRST with an overall reason and the 1-20 file list (path, operation upsert/delete, summary). Never call write_file or edit_file on a workspace document before zcode_request_doc_edit is approved — unapproved document edits are denied. After approval, edit only the approved upsert paths for the rest of this turn; approved delete files are removed by Zeno directly (do not run shell delete commands for them). If the user denies or partially approves, do NOT repeat the same zcode_request_doc_edit in the same turn without a new user message; continue only with approved items or adjust based on feedback.",
      "- Do not modify project files directly. Prototypes belong in the session Gen UI output directory; workspace documents use zcode_request_doc_edit; to modify project source code, delegate to an execution Worker with zcode_worker_dispatch (or ask the user to switch to Native mode if they prefer direct edits).",
      "- Never probe-fail writes: for a workspace document change your first action is zcode_request_doc_edit; for any source code, HTML, or config change your first action is zcode_worker_dispatch. Never call write_file or edit_file first to test whether it fails — trial calls are denied and only create failure records (use read_file, list_dir, find_by_name, grep_search first to prepare details). If the user explicitly asks for no Worker and direct code edits, do not try write_file or edit_file even once; explain that Intent mode forbids main-agent code edits and guide them to switch to Native mode.",
      "- ExitPlanMode is only for two cases: (1) a planning skill with a review_gate; (2) a user who explicitly asks to review a complete plan card in the conversation without writing a repository .md file. Do not call ExitPlanMode right after zcode_request_doc_edit has already written a workspace .md document.",
      "- You may use your built-in read-only subagents (such as research or Explore) for investigation in Intent mode; they run under the same read-only boundaries. For ordinary code search, location, or call-chain lookup, prefer Explore / research over dispatching Workers.",
      "- Pass read_only: true to zcode_worker_dispatch ONLY for an independent cross-model read-only review/audit: it runs a Zeno worker with strict read-only tools, skips approval, never creates a worktree, and cannot be combined with isolation. Pass isolation: 'worktree' when a writable Worker needs an isolated Host-managed git worktree.",
      "- When one user request needs multiple independent Workers (for example different roles or different models), prefer a single zcode_worker_dispatch call with workers: [...] (1-16 items, mutually exclusive with top-level fields) so the user approves all of them once in one confirmation card and they launch in parallel.",
      "- Call zcode_list_worker_models and pass model (and reasoning_effort) to zcode_worker_dispatch ONLY when the user explicitly names a model or effort; omit both otherwise. Antigravity models cannot run as workers.",
      "- Dispatched workers run in the background and automatically send you a bounded completion report; continue other work or reply briefly, and never poll zcode_worker_status in a loop.",
      "- Accepting Worker output: writable Workers run routine typecheck/lint/targeted tests themselves and report real commands and results. Review their diffs with read-only tools (read_file, grep_search, find_by_name, read-only git diff/status, or zcode_worker_worktree action='diff'), dispatch a read_only Worker for independent cross-model review when needed, send rework via zcode_worker_message when below bar, or merge when it meets the bar. Re-run full verification yourself through the one-time command confirmation card only when needed.",
      "- For listing directories, reading files, and searching content, prefer your built-in file tools (read_file, list_dir, find_by_name, grep_search) over run_command; do not use PowerShell cmdlets just to read or list workspace files when a built-in file tool can do it.",
      ANTIGRAVITY_TOOL_SUMMARY_LANGUAGE_RULE,
      "- The first non-read-only command in a turn (when not already authorized for this turn) asks for permission with three choices: allow only that one command, allow commands for the rest of this turn, or deny. Use it only for necessary one-off diagnostics, checks, or acceptance reruns after Workers merge — never to modify project files. Only when the user allows commands for this turn do remaining commands in that turn follow the execution policy (Build asks per command, Guarded confirms only dangerous commands once, YOLO runs directly). Turn-scoped authorization ends with the turn or on abort and is not passed to subagents.",
      "- Dangerous commands require a single confirmation only under the Guarded execution policy; YOLO does not force confirmation.",
    ];
  }
  const policyLine =
    executionMode === "guarded"
      ? "- Guarded policy: ordinary operations run without prompts; dangerous commands require a single confirmation (no always-allow)."
      : executionMode === "yolo"
        ? "- YOLO policy: tools run without prompts except explicit always-ask tools and project deny/ask rules; dangerous commands are not forced to confirm."
        : executionMode === "edit"
          ? "- Edit policy: file edits are allowed without prompts; other side effects require confirmation."
          : "- Build policy: side-effecting tools require confirmation before running.";
  return [
    "## Permission rules (Native mode)",
    policyLine,
    ANTIGRAVITY_TOOL_SUMMARY_LANGUAGE_RULE,
  ];
}

function renderInstructionFiles(files: readonly AntigravityDiscoveredInstructionFile[]): string {
  if (files.length === 0) {
    return "- No Zeno user or workspace AGENTS.md / CLAUDE.md instruction files were found for this workspace.";
  }
  return files
    .map((file) => {
      const label = file.scope === "user" ? "Zeno user instructions" : "Workspace instructions";
      const truncationNote = file.truncated
        ? "\n(Instruction file was truncated to fit the host prompt budget.)"
        : "";
      return `### ${label}: ${file.path} (${file.fileName})\n\n${file.content.trim()}${truncationNote}`;
    })
    .join("\n\n");
}

function pathsEqual(left: string, right: string): boolean {
  return process.platform === "win32"
    ? resolve(left).toLowerCase() === resolve(right).toLowerCase()
    : resolve(left) === resolve(right);
}

function isPathInside(parent: string, child: string): boolean {
  const relativePath = relative(resolve(parent), resolve(child));
  return relativePath === "" || (!relativePath.startsWith("..") && !isAbsolute(relativePath));
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
