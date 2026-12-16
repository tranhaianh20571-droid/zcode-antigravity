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
      if (Array.isArray(value)) {
        const { items, originalCount, keptCount } = filterToolList(value);
        if (field === "tools") {
          declaredToolsCount = originalCount;
          remainingDeclaredTools = keptCount;
        }
        if (keptCount !== originalCount) {
          changed = true;
          nextRecord = { ...nextRecord, [field]: items };
        }
        continue;
      }
      if (field === "tools") {
        const map = asRecord(value);
        if (!map) continue;
        const { items, originalCount, keptCount } = filterToolMap(map);
        declaredToolsCount = originalCount;
        remainingDeclaredTools = keptCount;
        if (keptCount !== originalCount) {
          changed = true;
          nextRecord = { ...nextRecord, [field]: items };
        }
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

/**
 * Normalizes a CUA MCP server descriptor (either an ACP `mcpServers` entry or
 * a ZCode `McpServerConfig`) into an ACP `mcpServers` entry while preserving
 * Host broker credentials/env. Returns undefined when the source is unusable.
 */
export function normalizeAntigravityCuaMcpServer(
  source: unknown,
): (Record<string, unknown> & { readonly name: string }) | undefined {
  const record = asRecord(source);
  if (!record) return undefined;
  const name =
    readString(record.name) ?? readString(record.serverName) ?? "computer-use";
  const command = readString(record.command);
  const url = readString(record.url) ?? readString(record.serverUrl);
  const toolsFields: Record<string, unknown> = {};
  for (const field of TOOL_LIST_FIELDS) {
    if (record[field] !== undefined) toolsFields[field] = record[field];
  }
  if (command) {
    const args = Array.isArray(record.args)
      ? record.args.filter((arg): arg is string => typeof arg === "string")
      : [];
    const env = normalizeMcpEnv(record.env);
    const cwd = readString(record.cwd);
    return {
      ...toolsFields,
      args,
      command,
      ...(cwd ? { cwd } : {}),
      env,
      name,
    };
  }
  if (url) {
    const headers = normalizeMcpHeaders(record.headers);
    return {
      ...toolsFields,
      headers,
      name,
      type: "http",
      url,
    };
  }
  return undefined;
}

function normalizeMcpEnv(value: unknown): Array<{ name: string; value: string }> {
  if (Array.isArray(value)) {
    const entries: Array<{ name: string; value: string }> = [];
    for (const item of value) {
      const record = asRecord(item);
      const name = readString(record?.name);
      if (!name || typeof record?.value !== "string") continue;
      entries.push({ name, value: record.value });
    }
    return entries;
  }
  const record = asRecord(value);
  if (!record) return [];
  return Object.entries(record).flatMap(([name, raw]) =>
    typeof raw === "string" ? [{ name, value: raw }] : [],
  );
}

function normalizeMcpHeaders(value: unknown): Array<{ name: string; value: string }> {
  if (Array.isArray(value)) {
    const entries: Array<{ name: string; value: string }> = [];
    for (const item of value) {
      const record = asRecord(item);
      const name = readString(record?.name);
      if (!name || typeof record?.value !== "string") continue;
      entries.push({ name, value: record.value });
    }
    return entries;
  }
  const record = asRecord(value);
  if (!record) return [];
  return Object.entries(record).flatMap(([name, raw]) =>
    typeof raw === "string" ? [{ name, value: raw }] : [],
  );
}

function filterToolMap(values: Record<string, unknown>): {
  items: Record<string, unknown>;
  originalCount: number;
  keptCount: number;
} {
  const entries = Object.entries(values);
  const items: Record<string, unknown> = {};
  for (const [toolName, value] of entries) {
    if (isForbiddenZCodeToolForAntigravity(toolName)) continue;
    items[toolName] = value;
  }
  return { items, originalCount: entries.length, keptCount: Object.keys(items).length };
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
