export const TOOL_OUTPUT_LIMIT = 8_000;

export type AntigravitySubagentToolStatus = "pending" | "running" | "completed" | "failed";

export interface AntigravitySubagentToolProjection {
  readonly toolName: string;
  readonly input: Record<string, unknown>;
  readonly metadata: Record<string, unknown>;
}

export interface AntigravitySubagentToolProjectionResolver {
  resolveToolCall(input: {
    readonly toolCallId: string;
    readonly title?: string;
    readonly kind?: string;
    readonly rawInput?: Record<string, unknown>;
    readonly status?: string;
  }): Promise<AntigravitySubagentToolProjection | undefined>;
  updateToolCall?(input: {
    readonly toolCallId: string;
    readonly status?: string;
  }): Promise<AntigravitySubagentToolProjection | undefined>;
}

export interface AntigravityChildAttribution {
  readonly childSessionId?: string;
  readonly subagentRole?: string;
}

export interface AntigravitySubagentLaunch {
  readonly role: string;
  readonly prompt: string;
}

export interface ExtractedAntigravitySubagentLaunch {
  readonly toolKind: "invoke_subagent" | "start_subagent" | "swarm";
  readonly launches: readonly AntigravitySubagentLaunch[];
}

const TOOL_NAME_MAP: Record<string, string> = {
  bash: "Bash",
  codebase_search: "Grep",
  create_file: "Write",
  edit: "Edit",
  edit_file: "Edit",
  fetch_url: "WebFetch",
  find_by_name: "Glob",
  find_files: "Glob",
  findbyname: "Glob",
  glob: "Glob",
  grep: "Grep",
  grep_search: "Grep",
  list: "List",
  list_dir: "List",
  list_directory: "List",
  list_files: "List",
  list_mcp_resources: "ListMcpResources",
  listdir: "List",
  multi_replace_file_content: "Edit",
  open_file: "Read",
  read_file: "Read",
  read_file_content: "Read",
  read_many_files: "Read",
  read_mcp_resource: "ReadMcpResource",
  read_url_content: "WebFetch",
  replace_file_content: "Edit",
  retrieve_code_information: "Grep",
  ripgrep: "Grep",
  run_command: "Bash",
  search_codebase: "Grep",
  search_files: "Grep",
  search_web: "WebSearch",
  semantic_search: "Grep",
  shell: "Bash",
  terminal: "Bash",
  todo_read: "TodoRead",
  todo_write: "TodoWrite",
  todoread: "TodoRead",
  todowrite: "TodoWrite",
  view_code_item: "Read",
  view_file: "Read",
  view_file_outline: "Read",
  web_search: "WebSearch",
  write: "Write",
  write_file: "Write",
  write_to_file: "Write",
};

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

export function sanitizeId(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/gu, "_").slice(0, 80) || "subagent";
}

export function normalizeToolName(rawName: string): string {
  const trimmed = rawName.trim();
  return TOOL_NAME_MAP[trimmed.toLowerCase()] ?? trimmed;
}

function decodeJsonString(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[") && !trimmed.startsWith('"')) {
    return value;
  }
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return value;
  }
}

export function normalizeToolArgs(args: unknown): Record<string, unknown> {
  let parsed: unknown = args;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed) as unknown;
    } catch {
      return { value: parsed };
    }
  }
  const record = asRecord(parsed);
  if (!record) return parsed === undefined ? {} : { value: parsed };
  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => [
      key,
      typeof value === "string" ? decodeJsonString(value) : value,
    ]),
  );
}

export function parseStepTime(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? fallback : parsed;
}

export function cleanToolContent(value: string | undefined): string {
  if (value === undefined) return "";
  const lines = value.split(/\r?\n/u);
  let index = 0;
  while (index < lines.length && /^(?:Created At|Completed At):\s+/u.test(lines[index] ?? "")) {
    index += 1;
  }
  return lines.slice(index).join("\n").trim();
}

export function boundOutput(text: string): string {
  return text.length <= TOOL_OUTPUT_LIMIT ? text : `${text.slice(0, TOOL_OUTPUT_LIMIT)}…`;
}

function normalizeLaunchToolName(title: string | undefined, kind: string | undefined): string {
  const raw = (title ?? kind ?? "").trim().toLowerCase().replace(/[?]+$/u, "");
  return raw
    .replace(/^(?:running|run)\s+/u, "")
    .replace(/\s+/gu, "_")
    .trim();
}

function isBrowserRole(role: string): boolean {
  const normalized = role.trim().toLowerCase().replace(/^@/u, "");
  return (
    normalized === "browser" ||
    normalized.startsWith("browser-") ||
    normalized.startsWith("browser_") ||
    normalized.startsWith("browser ")
  );
}

function arrayEntries(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const record = asRecord(entry);
    return record ? [record] : [];
  });
}

/**
 * 识别 Antigravity 原生子代理派发工具调用（invoke_subagent / start_subagent / swarm(add)），
 * 并解析 launch 参数；被护栏封禁的 browser 子代理不会被映射为 Agent 卡。
 */
export function extractAntigravitySubagentLaunch(input: {
  readonly title?: string;
  readonly kind?: string;
  readonly rawInput?: Record<string, unknown>;
}): ExtractedAntigravitySubagentLaunch | undefined {
  const rawInput = input.rawInput ?? {};
  const normalized = normalizeLaunchToolName(
    input.title ?? stringValue(rawInput.toolName) ?? stringValue(rawInput.tool),
    input.kind,
  );
  const isSwarm = normalized === "swarm" || normalized.endsWith(" swarm");
  const toolKind = isSwarm
    ? rawInput.action?.toString().toLowerCase() === "add"
      ? "swarm"
      : undefined
    : normalized === "invoke_subagent" || normalized === "start_subagent"
      ? normalized
      : undefined;
  if (!toolKind) return undefined;

  if (toolKind === "swarm") {
    const role = stringValue(rawInput.role);
    const name = stringValue(rawInput.name)?.replace(/^@/u, "");
    const selectedRole = role ?? name ?? "Swarm worker";
    if (isBrowserRole(selectedRole) || isBrowserRole(name ?? "")) return undefined;
    const brief = stringValue(rawInput.brief) ?? "";
    const tasks = Array.isArray(rawInput.tasks)
      ? rawInput.tasks.filter((task): task is string => typeof task === "string")
      : [];
    const prompt = [brief, tasks[0]?.trim()].filter((part) => Boolean(part)).join("\n\n");
    return {
      launches: [{ prompt, role: selectedRole }],
      toolKind,
    };
  }

  const nested = rawInput.Subagents ?? rawInput.subagents;
  const entries = Array.isArray(nested)
    ? arrayEntries(nested)
    : rawInput.Role !== undefined ||
        rawInput.Prompt !== undefined ||
        rawInput.role !== undefined ||
        rawInput.prompt !== undefined
      ? [rawInput]
      : [];
  const launches: AntigravitySubagentLaunch[] = [];
  for (const entry of entries) {
    const role =
      stringValue(entry.Role) ??
      stringValue(entry.role) ??
      stringValue(entry.TypeName) ??
      stringValue(entry.typeName) ??
      stringValue(entry.subagent_type) ??
      stringValue(entry.subagentType) ??
      stringValue(entry.agentType) ??
      stringValue(entry.name) ??
      stringValue(entry.agent) ??
      stringValue(entry.type) ??
      "subagent";
    if (isBrowserRole(role)) continue;
    const prompt = stringValue(entry.Prompt) ?? stringValue(entry.prompt) ?? "";
    launches.push({ prompt, role });
  }
  if (launches.length === 0) return undefined;
  return { launches, toolKind };
}

export function normalizeStatus(value: string): AntigravitySubagentToolStatus {
  const normalized = value.trim().toLowerCase();
  if (normalized === "pending") return "pending";
  if (
    normalized === "failed" ||
    normalized === "error" ||
    normalized === "cancelled" ||
    normalized === "canceled"
  ) {
    return "failed";
  }
  if (normalized === "completed" || normalized === "complete" || normalized === "success") {
    return "completed";
  }
  return "running";
}
