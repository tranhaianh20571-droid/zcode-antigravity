import type { ExternalTurnFileChange, ModelUsage, TodoItem } from "@zcode/contracts";

const TOOL_OUTPUT_LIMIT = 8_000;

export interface ToolCallRecord {
  callId: string;
  toolName: string;
  kind: string;
  input: Record<string, unknown>;
  blockIndex: number;
  partId: string;
  startedAt: number;
  status: "pending" | "running" | "completed" | "failed";
  startedEmitted: boolean;
  terminalEmitted: boolean;
  rawInput: Record<string, unknown>;
  title: string;
  isTodo: boolean;
  outputText: string;
  contentText: string;
  rawOutput: unknown;
  contentItems: unknown[];
  exitCode: number | undefined;
  files: ExternalTurnFileChange[];
  checkpointRecorded: boolean;
  partMetadata?: Record<string, unknown>;
  isSubagent?: boolean;
}

export function extractChunkText(value: unknown): string {
  if (typeof value === "string") return value;
  const record = asRecord(value);
  if (!record) return "";
  if (typeof record.text === "string") return record.text;
  if (typeof record.delta === "string") return record.delta;
  if (record.content !== undefined && record.content !== value) {
    const contentText = extractChunkText(record.content);
    if (contentText) return contentText;
  }
  return "";
}

export function parseUsage(update: Record<string, unknown>): ModelUsage | undefined {
  const input = numberValue(update.inputTokens ?? update.input_tokens ?? update.promptTokens ?? update.input);
  const output = numberValue(update.outputTokens ?? update.output_tokens ?? update.completionTokens ?? update.output);
  const cacheRead = numberValue(update.cacheReadTokens ?? update.cache_read_tokens ?? update.cacheRead);
  const cacheWrite = numberValue(update.cacheWriteTokens ?? update.cache_write_tokens ?? update.cacheWrite);
  const reasoning = numberValue(update.reasoningTokens ?? update.reasoning_tokens ?? update.reasoning);
  if (input === undefined && output === undefined) {
    const used = numberValue(update.used);
    if (used === undefined) return undefined;
    return {
      inputTokens: used,
      outputTokens: 0,
      totalTokens: used,
    };
  }
  return {
    ...(input !== undefined ? { inputTokens: input } : {}),
    ...(output !== undefined ? { outputTokens: output } : {}),
    ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
    ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
    totalTokens: (input ?? 0) + (output ?? 0),
  };
}

export function extractDiffFiles(content: unknown[]): ExternalTurnFileChange[] {
  const files: ExternalTurnFileChange[] = [];
  for (const item of content) {
    const record = asRecord(item);
    if (!record) continue;
    if (record.type !== "diff") continue;
    const path = stringValue(record.path) ?? stringValue(record.filePath);
    if (!path) continue;
    const oldText = typeof record.oldText === "string" ? record.oldText : null;
    const newText = typeof record.newText === "string" ? record.newText : null;
    if (oldText === null && newText === null) continue;
    files.push({
      afterContent: newText,
      beforeContent: oldText,
      existedBefore: oldText !== null,
      path,
    });
  }
  return files;
}

export function mergeFiles(
  existing: ExternalTurnFileChange[],
  incoming: ExternalTurnFileChange[],
): ExternalTurnFileChange[] {
  if (incoming.length === 0) return existing;
  const byPath = new Map(existing.map((file) => [file.path, file]));
  for (const file of incoming) {
    byPath.set(file.path, file);
  }
  return [...byPath.values()];
}

export function extractContentText(content: unknown[]): string {
  const parts: string[] = [];
  for (const item of content) {
    const record = asRecord(item);
    if (!record) {
      if (typeof item === "string") parts.push(item);
      continue;
    }
    if (record.type === "content") {
      const text = extractChunkText(record.content);
      if (text) parts.push(text);
    } else if (typeof record.text === "string") {
      parts.push(record.text);
    }
  }
  return parts.join("\n");
}

export function extractRawOutputText(rawOutput: unknown): string {
  if (rawOutput === undefined || rawOutput === null) return "";
  if (typeof rawOutput === "string") return rawOutput;
  const record = asRecord(rawOutput);
  if (!record) return JSON.stringify(rawOutput);
  const candidates: unknown[] = [
    record.output,
    record.stdout,
    record.combinedOutput,
    record.combined_output,
    record.stderr,
    record.message,
    record.result,
  ];
  const texts = candidates.filter((value): value is string => typeof value === "string" && value.length > 0);
  if (texts.length > 0) return texts.join("\n");
  try {
    return JSON.stringify(rawOutput);
  } catch {
    return String(rawOutput);
  }
}

export function extractExitCode(rawOutput: unknown, content: unknown[]): number | undefined {
  const fromObject = findExitCode(rawOutput);
  if (fromObject !== undefined) return fromObject;
  const text = `${extractRawOutputText(rawOutput)}\n${extractContentText(content)}`;
  return findExitCodeInText(text);
}

export function findExitCode(value: unknown, depth = 0): number | undefined {
  if (depth > 4 || value === null || value === undefined) return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findExitCode(item, depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  const record = asRecord(value);
  if (!record) return undefined;
  for (const [key, entry] of Object.entries(record)) {
    const normalized = key.replace(/[_-]/g, "").toLowerCase();
    if (normalized === "exitcode" || normalized === "returncode") {
      const number = numberValue(entry);
      if (number !== undefined) return number;
      if (entry === null) return 0;
    }
  }
  for (const entry of Object.values(record)) {
    const found = findExitCode(entry, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

export function findExitCodeInText(text: string): number | undefined {
  const match = /\bexit[\s_-]*code[\s:=]+(-?\d+)\b/i.exec(text);
  if (!match?.[1]) return undefined;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : undefined;
}

export function normalizeToolStatus(
  value: unknown,
  isUpdate: boolean,
): ToolCallRecord["status"] {
  const status = stringValue(value)?.toLowerCase();
  if (status === "pending") return "pending";
  if (status === "in_progress" || status === "in-progress" || status === "running") {
    return "running";
  }
  if (status === "completed" || status === "complete" || status === "success") {
    return "completed";
  }
  if (status === "failed" || status === "error" || status === "cancelled" || status === "canceled") {
    return "failed";
  }
  return isUpdate ? "completed" : "pending";
}

export function isTerminalStatus(status: ToolCallRecord["status"]): boolean {
  return status === "completed" || status === "failed";
}

export function isUpdateStepsTool(
  toolName: string,
  rawInput: Record<string, unknown>,
  update: Record<string, unknown>,
): boolean {
  const candidates = [
    toolName,
    stringValue(rawInput.toolName),
    stringValue(rawInput.name),
    stringValue(rawInput.tool),
    stringValue(update.toolName),
    stringValue(update.name),
  ]
    .filter((value): value is string => Boolean(value))
    .map((value) => value.trim().toLowerCase());
  return candidates.some(
    (value) =>
      value === "update_steps" ||
      value === "update steps" ||
      value === "updatesteps" ||
      value.endsWith("/update_steps"),
  );
}

export function buildTodoWriteInput(
  rawInput: Record<string, unknown>,
  update: Record<string, unknown>,
): Record<string, unknown> {
  const source =
    rawInput.todos ?? rawInput.plan ?? rawInput.steps ?? rawInput.items ?? update.todos ?? update.steps;
  const todos = extractTodos(source);
  return { todos: todos.length > 0 ? todos : extractTodos([source]) };
}

export function extractTodos(value: unknown): TodoItem[] {
  let input = value;
  if (typeof input === "string") {
    try {
      input = JSON.parse(input) as unknown;
    } catch {
      return [];
    }
  }
  const record = asRecord(input);
  const collection = Array.isArray(input)
    ? input
    : Array.isArray(record?.todos)
      ? record.todos
      : Array.isArray(record?.steps)
        ? record.steps
        : Array.isArray(record?.plan)
          ? record.plan
          : Array.isArray(record?.items)
            ? record.items
            : [];
  const todos: TodoItem[] = [];
  for (const item of collection) {
    if (typeof item === "string") {
      const content = item.trim();
      if (content) todos.push({ content, priority: "medium", status: "pending" });
      continue;
    }
    const entry = asRecord(item);
    if (!entry) continue;
    const content =
      stringValue(entry.content) ??
      stringValue(entry.title) ??
      stringValue(entry.step) ??
      stringValue(entry.text) ??
      stringValue(entry.description);
    if (!content?.trim()) continue;
    const status = normalizeTodoStatus(entry.status);
    const priority = normalizeTodoPriority(entry.priority);
    todos.push({ content: content.trim(), priority, status });
  }
  return todos;
}

export function normalizeTodoStatus(value: unknown): TodoItem["status"] {
  const status = stringValue(value)?.toLowerCase().replace(/[-_\s]/g, "") ?? "";
  if (status === "completed" || status === "done" || status === "complete") return "completed";
  if (status === "inprogress" || status === "active" || status === "running") return "in_progress";
  return "pending";
}

export function normalizeTodoPriority(value: unknown): TodoItem["priority"] {
  const priority = stringValue(value)?.toLowerCase();
  if (priority === "high" || priority === "low") return priority;
  return "medium";
}

export function summarizeTodos(todos: TodoItem[]) {
  return {
    completed: todos.filter((todo) => todo.status === "completed").length,
    inProgress: todos.filter((todo) => todo.status === "in_progress").length,
    pending: todos.filter((todo) => todo.status === "pending").length,
    total: todos.length,
  };
}

export function failureMessageOf(record: ToolCallRecord): string {
  if (record.exitCode !== undefined && record.exitCode !== 0) {
    return `Command exited with code ${record.exitCode}${record.outputText ? `: ${record.outputText.slice(0, 500)}` : ""}`;
  }
  return record.outputText || record.contentText || "Tool call failed";
}

export function boundOutput(text: string): string {
  if (text.length <= TOOL_OUTPUT_LIMIT) return text;
  return `${text.slice(0, TOOL_OUTPUT_LIMIT)}…`;
}

export function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function recordValue(value: unknown): Record<string, unknown> {
  const record = asRecord(value);
  if (record) return { ...record };
  if (typeof value === "string") {
    try {
      const parsed = asRecord(JSON.parse(value));
      if (parsed) return parsed;
    } catch {
      // ignore
    }
    return { value };
  }
  return value === undefined ? {} : { value };
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
