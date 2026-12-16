import type { TodoItem } from "@zcode/contracts";

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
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
