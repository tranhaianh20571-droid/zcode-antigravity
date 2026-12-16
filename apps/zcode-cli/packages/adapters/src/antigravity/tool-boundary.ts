export const ANTIGRAVITY_FORBIDDEN_ZCODE_TOOL_NAMES = [
  // ZCode native subagent dispatch tools.
  "Agent",
  "Task",
  // ZCode dynamic workflow tools.
  "CreateWorkflow",
  "AmendWorkflow",
  "SaveWorkflow",
  "ListSavedWorkflows",
  "EvalWorkflowSnippet",
  "ListWorkflowRuns",
  "GetWorkflowRun",
  "ResumeWorkflowRun",
  "ResolveWorkflowQuestion",
  "FillWorkflowHole",
  "Workflow",
  // ZCode basic file / terminal / search tools that duplicate Antigravity natives.
  "Read",
  "Edit",
  "Write",
  "Bash",
  "Glob",
  "Grep",
  "ApplyPatch",
  "WebFetch",
  "WebSearch",
  // Defensive snake_case aliases for the same duplicate surfaces.
  "read_file",
  "edit_file",
  "write_file",
  "run_command",
  "grep_search",
  "find_by_name",
  "apply_patch",
  "web_fetch",
  "web_search",
  // ZCode internal orchestration helpers.
  "SendMessage",
  "TaskOutput",
  "TaskStop",
  "EnterPlanMode",
  "ExitPlanMode",
  "ToolSearch",
] as const;

const FORBIDDEN_ZCODE_TOOL_NAMES_LOWER = new Set<string>(
  ANTIGRAVITY_FORBIDDEN_ZCODE_TOOL_NAMES.map((name) => name.toLowerCase()),
);

const FORBIDDEN_ZCODE_SERVER_NAMES_LOWER = new Set<string>([
  "zcode-native-tools",
  "zcode-subagents",
  "zcode-workflows",
  "zcode-dynamic-workflow",
]);

const TOOL_LIST_FIELDS = ["tools", "allowedTools", "enabledTools", "toolAllowlist"] as const;

export function isForbiddenZCodeToolForAntigravity(toolName: string): boolean {
  const trimmed = toolName.trim();
  if (!trimmed) return false;
  return FORBIDDEN_ZCODE_TOOL_NAMES_LOWER.has(trimmed.toLowerCase());
}

export function isForbiddenZCodeServerNameForAntigravity(serverName: string): boolean {
  const trimmed = serverName.trim().toLowerCase();
  if (!trimmed) return false;
  return (
    FORBIDDEN_ZCODE_SERVER_NAMES_LOWER.has(trimmed) || isForbiddenZCodeToolForAntigravity(trimmed)
  );
}

/**
 * Hard tool boundary for Antigravity ACP sessions: removes forbidden ZCode
 * servers and strips ZCode native subagent, dynamic workflow, and duplicate
 * basic file/terminal/search tools from MCP server descriptors or manifests.
 */
export function filterAntigravityMcpServers<T>(servers: readonly T[] | undefined): T[] {
  if (!Array.isArray(servers)) return [];
  const filtered: T[] = [];
  for (const server of servers) {
    const record = asRecord(server);
    if (!record) continue;
    const serverName = readString(record.name) ?? readString(record.serverName);
    if (
      serverName &&
      (isForbiddenZCodeServerNameForAntigravity(serverName) ||
        isForbiddenZCodeToolForAntigravity(serverName))
    ) {
      continue;
    }
    let nextRecord: Record<string, unknown> = record;
    let changed = false;
    let declaredToolsCount = 0;
    let remainingDeclaredTools = 0;
    for (const field of TOOL_LIST_FIELDS) {
      const value = record[field];
      if (!Array.isArray(value)) continue;
      const { items, originalCount, keptCount } = filterToolList(value);
      if (field === "tools") {
        declaredToolsCount = originalCount;
        remainingDeclaredTools = keptCount;
      }
      if (keptCount !== originalCount) {
        changed = true;
        nextRecord = { ...nextRecord, [field]: items };
      }
    }
    if (declaredToolsCount > 0 && remainingDeclaredTools === 0) {
      continue;
    }
    filtered.push(changed ? (nextRecord as T) : server);
  }
  return filtered;
}

export function filterAntigravityToolManifest<T>(tools: readonly T[] | undefined): T[] {
  if (!Array.isArray(tools)) return [];
  return filterToolList(tools).items as T[];
}

function filterToolList(values: readonly unknown[]): {
  items: unknown[];
  originalCount: number;
  keptCount: number;
} {
  const items: unknown[] = [];
  for (const value of values) {
    const toolName =
      typeof value === "string"
        ? value
        : (readString(asRecord(value)?.name) ??
          readString(asRecord(value)?.toolName) ??
          readString(asRecord(value)?.tool_name));
    if (toolName && isForbiddenZCodeToolForAntigravity(toolName)) continue;
    items.push(value);
  }
  return { items, originalCount: values.length, keptCount: items.length };
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
