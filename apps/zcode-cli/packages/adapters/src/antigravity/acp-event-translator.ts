import {
  SessionEventType,
  type CollaborationMode,
  type ExternalTurnFileChange,
  type ExternalTurnHost,
  type ModelUsage,
  type TodoItem,
} from "@zcode/contracts";

const TOOL_OUTPUT_LIMIT = 8_000;
const TODO_TOOL_NAME = "TodoWrite";

export interface AntigravityAcpEventTranslatorOptions {
  readonly host: ExternalTurnHost;
  readonly modelId: string;
  readonly modelProviderId?: string;
  readonly planEnabled?: boolean;
  readonly now?: () => number;
}

export interface AntigravityAcpTranslationResult {
  readonly response: string;
  readonly toolCallCount: number;
  readonly usage?: ModelUsage;
}

interface ActiveReasoning {
  id: string;
  text: string;
  start: number;
  blockIndex: number;
}

interface ActiveText {
  id: string;
  text: string;
  start: number;
  blockIndex: number;
}

interface ToolCallRecord {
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
}

import { createAntigravityAcpInteractionBridge } from "./acp-interaction-bridge.js";

export function createAntigravityAcpEventTranslator(
  options: AntigravityAcpEventTranslatorOptions,
): {
  handleNotification(method: string, params: unknown): Promise<void>;
  handleServerRequest(
    method: string,
    params: unknown,
    mode: CollaborationMode,
  ): Promise<unknown>;
  finalize(): Promise<AntigravityAcpTranslationResult>;
} {
  const host = options.host;
  const now = options.now ?? (() => Date.now());
  const interactionBridge = createAntigravityAcpInteractionBridge({
    host,
    planEnabled: options.planEnabled === true,
  });
  const modelId = options.modelId;
  let assistantMessageId: string | undefined;
  let nextBlockIndex = 0;
  let activeReasoning: ActiveReasoning | undefined;
  let activeText: ActiveText | undefined;
  const toolCalls = new Map<string, ToolCallRecord>();
  const textSegments: string[] = [];
  let toolCallCount = 0;
  let usage: ModelUsage | undefined;

  const ensureMessageId = async (): Promise<string> => {
    if (!assistantMessageId) {
      assistantMessageId = String(await host.ensureAssistantMessage());
    }
    return assistantMessageId;
  };

  const emitModelStreaming = async (payload: Record<string, unknown>) => {
    await host.emitEvent(SessionEventType.ModelStreaming, {
      delta: "",
      done: false,
      ...payload,
      assistantMessageId: assistantMessageId!,
    });
  };

  const persistReasoning = async (part: ActiveReasoning, end?: number) => {
    await host.upsertPart({
      blockIndex: part.blockIndex,
      id: part.id,
      metadata: {
        modelId,
        ...(options.modelProviderId ? { providerId: options.modelProviderId } : {}),
        nonReplayable: true,
        providerApiType: "antigravity-acp",
      },
      text: part.text,
      time: { end: end ?? now(), start: part.start },
      type: "reasoning",
    });
  };

  const persistText = async (part: ActiveText, end?: number) => {
    await host.upsertPart({
      blockIndex: part.blockIndex,
      id: part.id,
      text: part.text,
      time: { end: end ?? now(), start: part.start },
      type: "text",
    });
  };

  const closeReasoning = async () => {
    if (!activeReasoning) return;
    const part = activeReasoning;
    activeReasoning = undefined;
    const end = now();
    await emitModelStreaming({
      delta: "",
      kind: "reasoning_end",
      partId: part.id,
    });
    await persistReasoning(part, end);
  };

  const closeText = async () => {
    if (!activeText) return;
    const part = activeText;
    activeText = undefined;
    const end = now();
    await emitModelStreaming({
      delta: "",
      kind: "text_end",
      partId: part.id,
    });
    await persistText(part, end);
  };

  const handleThoughtChunk = async (text: string) => {
    if (!text) return;
    await ensureMessageId();
    await closeText();
    if (!activeReasoning) {
      const blockIndex = nextBlockIndex++;
      activeReasoning = {
        blockIndex,
        id: `acp-reasoning-${blockIndex}`,
        start: now(),
        text: "",
      };
      await emitModelStreaming({
        delta: "",
        kind: "reasoning_start",
        partId: activeReasoning.id,
      });
    }
    activeReasoning.text += text;
    await emitModelStreaming({
      delta: text,
      kind: "reasoning_delta",
      partId: activeReasoning.id,
    });
    await persistReasoning(activeReasoning);
  };

  const handleMessageChunk = async (text: string) => {
    if (!text) return;
    await ensureMessageId();
    await closeReasoning();
    if (!activeText) {
      const blockIndex = nextBlockIndex++;
      activeText = {
        blockIndex,
        id: `acp-text-${blockIndex}`,
        start: now(),
        text: "",
      };
      await emitModelStreaming({
        delta: "",
        kind: "text_start",
        partId: activeText.id,
      });
    }
    activeText.text += text;
    textSegments.push(text);
    await emitModelStreaming({
      delta: text,
      kind: "text_delta",
      partId: activeText.id,
    });
    await persistText(activeText);
  };

  const persistToolPart = async (record: ToolCallRecord) => {
    const end = now();
    if (record.status === "pending") {
      await host.upsertPart({
        blockIndex: record.blockIndex,
        callId: record.callId,
        id: record.partId,
        state: {
          input: record.input,
          raw: JSON.stringify({ input: record.input, tool: record.toolName }),
          status: "pending",
        },
        tool: record.toolName,
        type: "tool",
      });
      return;
    }
    if (record.status === "running") {
      await host.upsertPart({
        blockIndex: record.blockIndex,
        callId: record.callId,
        id: record.partId,
        state: {
          input: record.input,
          status: "running",
          time: { start: record.startedAt },
          title: record.title,
        },
        tool: record.toolName,
        type: "tool",
      });
      return;
    }
    if (record.status === "completed") {
      const output = boundOutput(record.outputText || record.contentText);
      await host.upsertPart({
        blockIndex: record.blockIndex,
        callId: record.callId,
        id: record.partId,
        metadata: {
          providerApiType: "antigravity-acp",
          modelId,
          ...(options.modelProviderId ? { providerId: options.modelProviderId } : {}),
          nonReplayable: true,
        },
        state: {
          input: record.input,
          metadata: {},
          output,
          status: "completed",
          time: { end, start: record.startedAt },
          title: record.title,
        },
        tool: record.toolName,
        type: "tool",
      });
      return;
    }
    await host.upsertPart({
      blockIndex: record.blockIndex,
      callId: record.callId,
      id: record.partId,
      metadata: {
        providerApiType: "antigravity-acp",
        modelId,
        ...(options.modelProviderId ? { providerId: options.modelProviderId } : {}),
        nonReplayable: true,
      },
      state: {
        error: failureMessageOf(record),
        input: record.input,
        metadata: { exitCode: record.exitCode },
        status: "error",
        time: { end, start: record.startedAt },
      },
      tool: record.toolName,
      type: "tool",
    });
  };

  const ensureToolRecord = async (
    update: Record<string, unknown>,
    isUpdate: boolean,
  ): Promise<ToolCallRecord | undefined> => {
    const callId = stringValue(update.toolCallId) ?? stringValue(update.tool_call_id);
    if (!callId) return undefined;
    const existing = toolCalls.get(callId);
    if (existing) return existing;
    await ensureMessageId();
    await closeReasoning();
    await closeText();
    const rawInput = recordValue(update.rawInput ?? update.raw_input ?? update.input);
    const title =
      stringValue(update.title) ??
      stringValue(update.toolName) ??
      stringValue(update.tool_name) ??
      "";
    const kind = stringValue(update.kind) ?? stringValue(update.toolKind) ?? "";
    const requestedToolName =
      title || stringValue(rawInput.toolName) || stringValue(rawInput.name) || stringValue(rawInput.tool) || kind || "tool";
    const isTodo = isUpdateStepsTool(requestedToolName, rawInput, update);
    const toolName = isTodo ? TODO_TOOL_NAME : requestedToolName;
    const input = isTodo ? buildTodoWriteInput(rawInput, update) : rawInput;
    const status = normalizeToolStatus(update.status, isUpdate);
    const blockIndex = nextBlockIndex++;
    const record: ToolCallRecord = {
      blockIndex,
      callId,
      checkpointRecorded: false,
      contentItems: Array.isArray(update.content) ? update.content : [],
      contentText: "",
      exitCode: undefined,
      files: [],
      input,
      isTodo,
      kind,
      outputText: "",
      partId: `acp-tool-${callId}`,
      rawInput,
      rawOutput: update.rawOutput ?? update.raw_output,
      startedAt: now(),
      startedEmitted: false,
      status,
      terminalEmitted: false,
      title: title || toolName,
      toolName,
    };
    toolCalls.set(callId, record);
    await host.emitEvent(SessionEventType.ToolCallScheduled, {
      assistantMessageId: assistantMessageId,
      input: record.input,
      schedule: {
        executionOrder: [callId],
        parallelGroups: [[callId]],
      },
      toolCallId: callId,
      toolName: record.toolName,
    });
    record.exitCode = extractExitCode(record.rawOutput, record.contentItems);
    record.files = extractDiffFiles(record.contentItems);
    record.contentText = extractContentText(record.contentItems);
    if (record.isTodo) {
      const todos = extractTodos(record.input.todos);
      if (todos.length > 0) await host.updateTodos(todos);
    }
    if (record.status !== "pending" && !record.startedEmitted) {
      record.startedEmitted = true;
      await host.emitEvent(SessionEventType.ToolCallStarted, {
        startedAt: new Date(record.startedAt),
        toolCallId: callId,
        toolName: record.toolName,
      });
    }
    if (isTerminalStatus(record.status)) {
      await finalizeToolRecord(record);
    } else {
      await persistToolPart(record);
    }
    return record;
  };

  const updateToolRecord = async (record: ToolCallRecord, update: Record<string, unknown>) => {
    if (update.title !== undefined && stringValue(update.title)) {
      // 保留首次标题作为稳定工具名；后续标题只作展示信息。
      record.title = stringValue(update.title) ?? record.title;
    }
    if (Array.isArray(update.content)) {
      record.contentItems = [...record.contentItems, ...update.content];
    }
    if (update.rawOutput !== undefined) record.rawOutput = update.rawOutput;
    if (update.raw_input !== undefined || update.rawInput !== undefined) {
      const merged = recordValue(update.rawInput ?? update.raw_input);
      record.rawInput = { ...record.rawInput, ...merged };
      if (record.isTodo) {
        record.input = buildTodoWriteInput(record.rawInput, update);
      }
    }
    if (record.isTodo && update.status !== undefined) {
      const todos = extractTodos(record.input.todos);
      if (todos.length > 0) await host.updateTodos(todos);
    }
    record.exitCode =
      extractExitCode(record.rawOutput, record.contentItems) ?? record.exitCode;
    record.files = mergeFiles(record.files, extractDiffFiles(record.contentItems));
    record.contentText = extractContentText(record.contentItems);
    record.status = normalizeToolStatus(update.status, true);
    if (record.status !== "pending" && !record.startedEmitted) {
      record.startedEmitted = true;
      await host.emitEvent(SessionEventType.ToolCallStarted, {
        startedAt: new Date(record.startedAt),
        toolCallId: record.callId,
        toolName: record.toolName,
      });
    }
    if (isTerminalStatus(record.status)) {
      await finalizeToolRecord(record);
    } else {
      await persistToolPart(record);
    }
  };

  const finalizeToolRecord = async (record: ToolCallRecord) => {
    if (record.terminalEmitted) return;
    record.terminalEmitted = true;
    toolCallCount += 1;
    record.outputText = extractRawOutputText(record.rawOutput) || record.contentText || record.outputText;
    const exitCode = record.exitCode;
    const commandFailed =
      record.status === "failed" || (exitCode !== undefined && exitCode !== 0);
    if (record.isTodo) {
      const todos = extractTodos(record.input.todos);
      record.outputText =
        record.outputText || JSON.stringify({ summary: summarizeTodos(todos), todos });
      await host.emitEvent(SessionEventType.ToolCallResult, {
        duration: Math.max(0, now() - record.startedAt),
        result: { content: record.outputText, success: true },
        toolCallId: record.callId,
      });
      record.status = "completed";
      await persistToolPart(record);
      return;
    }
    if (commandFailed) {
      const message = failureMessageOf(record);
      record.status = "failed";
      await host.emitEvent(SessionEventType.ToolCallResult, {
        duration: Math.max(0, now() - record.startedAt),
        result: {
          content: record.outputText || message,
          error: { message, type: "fault.runtime.toolFailed" },
          success: false,
        },
        toolCallId: record.callId,
      });
    } else {
      record.status = "completed";
      await host.emitEvent(SessionEventType.ToolCallResult, {
        duration: Math.max(0, now() - record.startedAt),
        result: {
          content: boundOutput(record.outputText || record.contentText),
          success: true,
        },
        toolCallId: record.callId,
      });
    }
    if (!record.checkpointRecorded && record.files.length > 0) {
      record.checkpointRecorded = true;
      try {
        await host.recordFileCheckpoint({
          assistantMessageId,
          files: record.files,
          toolCallId: record.callId,
          toolName: record.toolName,
        });
      } catch {
        // checkpoint failure is handled by host; keep tool lifecycle moving.
      }
    }
    await persistToolPart(record);
  };

  const handleSessionUpdate = async (update: Record<string, unknown>) => {
    const sessionUpdate = stringValue(update.sessionUpdate) ?? stringValue(update.kind);
    switch (sessionUpdate) {
      case "agent_thought_chunk": {
        await handleThoughtChunk(extractChunkText(update.content ?? update));
        return;
      }
      case "agent_message_chunk": {
        await handleMessageChunk(extractChunkText(update.content ?? update));
        return;
      }
      case "tool_call": {
        await ensureToolRecord(update, false);
        return;
      }
      case "tool_call_update": {
        const record = await ensureToolRecord(update, true);
        if (record && record.blockIndex >= 0) await updateToolRecord(record, update);
        return;
      }
      case "usage_update": {
        const parsed = parseUsage(update);
        if (parsed) usage = parsed;
        return;
      }
      case "plan": {
        const todos = extractTodos(update.entries ?? update.plan ?? update.todos);
        if (todos.length > 0) await host.updateTodos(todos);
        return;
      }
      default: {
        return;
      }
    }
  };

  const handleNotification = async (method: string, params: unknown) => {
    if (method !== "session/update") return;
    const record = asRecord(params);
    const update = asRecord(record?.update);
    if (!update) return;
    await handleSessionUpdate(update);
  };

  const handleServerRequest = async (
    method: string,
    params: unknown,
    mode: CollaborationMode,
  ): Promise<unknown> => {
    return await interactionBridge.handleServerRequest(method, params, mode);
  };

  const finalize = async (): Promise<AntigravityAcpTranslationResult> => {
    await closeReasoning();
    await closeText();
    for (const record of toolCalls.values()) {
      if (!record.terminalEmitted) await finalizeToolRecord(record);
    }
    return {
      response: textSegments.join(""),
      toolCallCount,
      ...(usage ? { usage } : {}),
    };
  };

  return { finalize, handleNotification, handleServerRequest };
}

function extractChunkText(value: unknown): string {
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

function parseUsage(update: Record<string, unknown>): ModelUsage | undefined {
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

function extractDiffFiles(content: unknown[]): ExternalTurnFileChange[] {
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

function mergeFiles(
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

function extractContentText(content: unknown[]): string {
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

function extractRawOutputText(rawOutput: unknown): string {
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

function extractExitCode(rawOutput: unknown, content: unknown[]): number | undefined {
  const fromObject = findExitCode(rawOutput);
  if (fromObject !== undefined) return fromObject;
  const text = `${extractRawOutputText(rawOutput)}\n${extractContentText(content)}`;
  return findExitCodeInText(text);
}

function findExitCode(value: unknown, depth = 0): number | undefined {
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

function findExitCodeInText(text: string): number | undefined {
  const match = /\bexit[\s_-]*code[\s:=]+(-?\d+)\b/i.exec(text);
  if (!match?.[1]) return undefined;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : undefined;
}

function normalizeToolStatus(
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

function isTerminalStatus(status: ToolCallRecord["status"]): boolean {
  return status === "completed" || status === "failed";
}

function isUpdateStepsTool(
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

function buildTodoWriteInput(
  rawInput: Record<string, unknown>,
  update: Record<string, unknown>,
): Record<string, unknown> {
  const source =
    rawInput.todos ?? rawInput.plan ?? rawInput.steps ?? rawInput.items ?? update.todos ?? update.steps;
  const todos = extractTodos(source);
  return { todos: todos.length > 0 ? todos : extractTodos([source]) };
}

function extractTodos(value: unknown): TodoItem[] {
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

function normalizeTodoStatus(value: unknown): TodoItem["status"] {
  const status = stringValue(value)?.toLowerCase().replace(/[-_\s]/g, "") ?? "";
  if (status === "completed" || status === "done" || status === "complete") return "completed";
  if (status === "inprogress" || status === "active" || status === "running") return "in_progress";
  return "pending";
}

function normalizeTodoPriority(value: unknown): TodoItem["priority"] {
  const priority = stringValue(value)?.toLowerCase();
  if (priority === "high" || priority === "low") return priority;
  return "medium";
}

function summarizeTodos(todos: TodoItem[]) {
  return {
    completed: todos.filter((todo) => todo.status === "completed").length,
    inProgress: todos.filter((todo) => todo.status === "in_progress").length,
    pending: todos.filter((todo) => todo.status === "pending").length,
    total: todos.length,
  };
}

function failureMessageOf(record: ToolCallRecord): string {
  if (record.exitCode !== undefined && record.exitCode !== 0) {
    return `Command exited with code ${record.exitCode}${record.outputText ? `: ${record.outputText.slice(0, 500)}` : ""}`;
  }
  return record.outputText || record.contentText || "Tool call failed";
}

function boundOutput(text: string): string {
  if (text.length <= TOOL_OUTPUT_LIMIT) return text;
  return `${text.slice(0, TOOL_OUTPUT_LIMIT)}…`;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function recordValue(value: unknown): Record<string, unknown> {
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

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
