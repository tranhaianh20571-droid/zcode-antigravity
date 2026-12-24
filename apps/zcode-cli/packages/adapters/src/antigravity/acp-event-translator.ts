import {
  SessionEventType,
  type CollaborationMode,
  type ExternalTurnHost,
  type ModelUsage,
} from "@zcode/contracts";

import { createAntigravityAcpInteractionBridge } from "./acp-interaction-bridge.js";
import {
  asRecord,
  boundOutput,
  buildRunCommandToolInput,
  buildTodoWriteInput,
  extractChunkText,
  extractContentText,
  extractDiffFiles,
  extractExitCode,
  extractRawOutputText,
  extractTodos,
  failureMessageOf,
  isAntigravityRunCommandTool,
  isTerminalStatus,
  isUpdateStepsTool,
  mergeFiles,
  normalizeAntigravityMcpToolName,
  normalizeToolStatus,
  parseUsage,
  recordValue,
  stringValue,
  summarizeTodos,
  type ToolCallRecord,
} from "./acp-event-translator-utils.js";
import type { AntigravitySubagentToolProjectionResolver } from "./child-work-projector.js";

const TODO_TOOL_NAME = "TodoWrite";
const BASH_TOOL_NAME = "Bash";

export interface AntigravityAcpToolCallFinalized {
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

export interface AntigravityAcpEventTranslatorOptions {
  readonly host: ExternalTurnHost;
  readonly modelId: string;
  readonly modelProviderId?: string;
  readonly now?: () => number;
  /** 透传给权限桥的平台标识（默认 process.platform），用于测试跨平台 shell 声明。 */
  readonly platform?: string;
  readonly resolveChildAttribution?: (input: {
    readonly nativeChildId?: string;
    readonly roleHint?: string;
    readonly params?: unknown;
  }) => { readonly childSessionId?: string; readonly subagentRole?: string } | undefined;
  readonly subagentProjector?: AntigravitySubagentToolProjectionResolver;
  /** Enabled zcode-host MCP tool names for strict safe-call auto-approval. */
  readonly zcodeHostTools?: readonly string[];
  /** Receives each terminal tool call once for claude-mem observation capture. */
  readonly onToolCallFinalized?: (tool: AntigravityAcpToolCallFinalized) => void;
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

export function createAntigravityAcpEventTranslator(
  options: AntigravityAcpEventTranslatorOptions,
): {
  handleNotification(method: string, params: unknown): Promise<void>;
  handleServerRequest(method: string, params: unknown, mode: CollaborationMode): Promise<unknown>;
  beginSteeringSegment(): Promise<void>;
  finalize(): Promise<AntigravityAcpTranslationResult>;
} {
  const host = options.host;
  const now = options.now ?? (() => Date.now());
  // 同步保存每个 toolCallId 最近一次 tool_call / tool_call_update 的 rawInput（在首个 await 之前写入），
  // 供权限桥在 session/request_permission 的 rawInput 未带 toolSummary 时按 toolCallId 补齐。
  const toolCallRawInputs = new Map<string, Record<string, unknown>>();
  const interactionBridge = createAntigravityAcpInteractionBridge({
    host,
    resolveChildAttribution: options.resolveChildAttribution,
    ...(options.zcodeHostTools ? { zcodeHostTools: options.zcodeHostTools } : {}),
    ...(options.platform ? { platform: options.platform } : {}),
    resolveToolCallRawInput: (toolCallId) => toolCallRawInputs.get(toolCallId),
  });
  const modelId = options.modelId;
  let assistantMessageId: string | undefined;
  let nextBlockIndex = 0;
  let activeReasoning: ActiveReasoning | undefined;
  let activeText: ActiveText | undefined;
  const toolCalls = new Map<string, ToolCallRecord>();
  const textSegments: string[] = [];
  const segmentTexts: string[] = [""];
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
    segmentTexts[segmentTexts.length - 1] = `${segmentTexts[segmentTexts.length - 1] ?? ""}${text}`;
    await emitModelStreaming({
      delta: text,
      kind: "text_delta",
      partId: activeText.id,
    });
    await persistText(activeText);
  };

  const persistToolPart = async (record: ToolCallRecord) => {
    const end = now();
    const partMetadata =
      record.isSubagent || record.partMetadata
        ? {
            providerApiType: "antigravity-acp",
            modelId,
            nonReplayable: true,
            ...record.partMetadata,
          }
        : undefined;
    if (record.status === "pending") {
      await host.upsertPart({
        blockIndex: record.blockIndex,
        callId: record.callId,
        id: record.partId,
        ...(partMetadata ? { metadata: partMetadata } : {}),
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
        ...(partMetadata ? { metadata: partMetadata } : {}),
        state: {
          input: record.input,
          ...(partMetadata ? { metadata: partMetadata } : {}),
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
          ...partMetadata,
        },
        state: {
          input: record.input,
          metadata: partMetadata ?? {},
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
        ...partMetadata,
      },
      state: {
        error: failureMessageOf(record),
        input: record.input,
        metadata: partMetadata
          ? { exitCode: record.exitCode, ...partMetadata }
          : { exitCode: record.exitCode },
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
    // 必须在任何 await 之前同步写入缓存：agy 可能在 tool_call 事件处理尚未 resolve 时就发来 request_permission。
    const rawInput = recordValue(update.rawInput ?? update.raw_input ?? update.input);
    toolCallRawInputs.set(callId, { ...toolCallRawInputs.get(callId), ...rawInput });
    const existing = toolCalls.get(callId);
    if (existing) return existing;
    await ensureMessageId();
    await closeReasoning();
    await closeText();
    const title =
      stringValue(update.title) ??
      stringValue(update.toolName) ??
      stringValue(update.tool_name) ??
      "";
    const kind = stringValue(update.kind) ?? stringValue(update.toolKind) ?? "";
    const status = normalizeToolStatus(update.status, isUpdate);
    const subagentProjection = await options.subagentProjector?.resolveToolCall({
      kind: kind || undefined,
      rawInput,
      status: stringValue(update.status),
      title: title || undefined,
      toolCallId: callId,
    });
    // 根因：agy 直接调用 MCP 时 title 是 `Run mcp_zcode-host_<tool>`，原样当 toolName 会被 UI 判成 shell 命令卡。
    // 修复：优先把 update.name / title 中的 mcp_<server>_<tool> 规范化为标准 mcp__<server>__<tool>，title 仅作展示标题。
    const mcpToolName = normalizeAntigravityMcpToolName(update, rawInput, title);
    const requestedToolName =
      mcpToolName ||
      title ||
      stringValue(rawInput.toolName) ||
      stringValue(rawInput.name) ||
      stringValue(rawInput.tool) ||
      kind ||
      "tool";
    const isTodo = subagentProjection
      ? false
      : isUpdateStepsTool(requestedToolName, rawInput, update);
    // 根因：实机 agy.exe 的 run_command 把整条 shell 命令放在 title 与 rawInput.CommandLine（大写 C），
    // 原样把 title 存成 toolName 后 UI resolveToolCallIdentity 认不出命令工具，落入 FallbackToolCallBlock。
    // 修复：非子代理/非 Todo/非 MCP 且命中 run_command 特征时 toolName 归一化为 "Bash" 并让 input 带 command，
    // 使 UI 直接命中 ExecuteToolCallBlock；state.title 仍保留原始可读标题。
    const isRunCommand =
      !subagentProjection &&
      !isTodo &&
      !mcpToolName &&
      isAntigravityRunCommandTool(update, rawInput);
    const toolName = subagentProjection
      ? subagentProjection.toolName
      : isTodo
        ? TODO_TOOL_NAME
        : isRunCommand
          ? BASH_TOOL_NAME
          : requestedToolName;
    const input = subagentProjection
      ? subagentProjection.input
      : isTodo
        ? buildTodoWriteInput(rawInput, update)
        : isRunCommand
          ? buildRunCommandToolInput(rawInput)
          : rawInput;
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
      isSubagent: Boolean(subagentProjection),
      isTodo,
      kind,
      outputText: "",
      partId: `acp-tool-${callId}`,
      ...(subagentProjection ? { partMetadata: subagentProjection.metadata } : {}),
      rawInput,
      rawOutput: update.rawOutput ?? update.raw_output,
      startedAt: now(),
      startedEmitted: false,
      status,
      terminalEmitted: false,
      title: subagentProjection ? toolName : title || toolName,
      toolName,
    };
    toolCalls.set(callId, record);
    await host.emitEvent(SessionEventType.ToolCallScheduled, {
      assistantMessageId: assistantMessageId,
      input: record.input,
      ...(record.partMetadata ? { metadata: record.partMetadata } : {}),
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
      if (!record.isSubagent) record.title = stringValue(update.title) ?? record.title;
    }
    if (Array.isArray(update.content)) {
      record.contentItems = [...record.contentItems, ...update.content];
    }
    if (update.rawOutput !== undefined) record.rawOutput = update.rawOutput;
    if (update.raw_input !== undefined || update.rawInput !== undefined) {
      const merged = recordValue(update.rawInput ?? update.raw_input);
      record.rawInput = { ...record.rawInput, ...merged };
      toolCallRawInputs.set(record.callId, record.rawInput);
      if (record.isTodo) {
        record.input = buildTodoWriteInput(record.rawInput, update);
      } else if (record.toolName === BASH_TOOL_NAME && !record.isSubagent) {
        // 与 ensureToolRecord 同源：后续 update 补发/改写 CommandLine 时同步刷新 input.command。
        record.input = buildRunCommandToolInput(record.rawInput);
      }
    }
    if (record.isTodo && update.status !== undefined) {
      const todos = extractTodos(record.input.todos);
      if (todos.length > 0) await host.updateTodos(todos);
    }
    record.exitCode = extractExitCode(record.rawOutput, record.contentItems) ?? record.exitCode;
    record.files = mergeFiles(record.files, extractDiffFiles(record.contentItems));
    record.contentText = extractContentText(record.contentItems);
    record.status = normalizeToolStatus(update.status, true);
    if (record.isSubagent && update.status !== undefined) {
      const projection = await options.subagentProjector?.updateToolCall?.({
        status: stringValue(update.status),
        toolCallId: record.callId,
      });
      if (projection) {
        record.partMetadata = { ...record.partMetadata, ...projection.metadata };
      }
    }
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

  const notifyToolCallFinalized = (record: ToolCallRecord) => {
    if (!options.onToolCallFinalized) return;
    try {
      const captureInput =
        record.files.length > 0
          ? {
              ...record.input,
              file_diffs: record.files.map((file) => ({
                ...(file.afterContent !== null ? { afterContent: file.afterContent } : {}),
                ...(file.beforeContent !== null ? { beforeContent: file.beforeContent } : {}),
                path: file.path,
              })),
            }
          : record.input;
      options.onToolCallFinalized({
        callId: record.callId,
        files: record.files.map((file) => ({ path: file.path })),
        input: captureInput,
        isSubagent: record.isSubagent === true,
        isTodo: record.isTodo,
        kind: record.kind,
        output: record.outputText || record.contentText,
        status: record.status === "failed" ? "failed" : "completed",
        toolName: record.toolName,
      });
    } catch {
      // Observation callbacks must never disrupt the ACP turn.
    }
  };

  const finalizeToolRecord = async (record: ToolCallRecord) => {
    if (record.terminalEmitted) return;
    record.terminalEmitted = true;
    toolCallCount += 1;
    record.outputText =
      extractRawOutputText(record.rawOutput) || record.contentText || record.outputText;
    const exitCode = record.exitCode;
    const commandFailed = record.status === "failed" || (exitCode !== undefined && exitCode !== 0);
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
      notifyToolCallFinalized(record);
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
    notifyToolCallFinalized(record);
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

  const beginSteeringSegment = async () => {
    await closeReasoning();
    await closeText();
    if (host.beginAssistantMessageSegment) {
      assistantMessageId = String(await host.beginAssistantMessageSegment());
    }
    segmentTexts.push("");
  };

  const finalize = async (): Promise<AntigravityAcpTranslationResult> => {
    await closeReasoning();
    await closeText();
    for (const record of toolCalls.values()) {
      if (!record.terminalEmitted) await finalizeToolRecord(record);
    }
    const response =
      [...segmentTexts].reverse().find((text) => text.length > 0) ?? textSegments.join("");
    return {
      response,
      toolCallCount,
      ...(usage ? { usage } : {}),
    };
  };

  return { beginSteeringSegment, finalize, handleNotification, handleServerRequest };
}
