import { structuredPatch } from "diff";
import {
  SessionEventType,
  type ExternalTurnAssistantMessageCompletion,
  type ExternalTurnExecutionResult,
  type ExternalTurnExecutorPort,
  type ExternalTurnFileCheckpointRequest,
  type ExternalTurnHost,
  type ExternalTurnPermissionDecision,
  type ExternalTurnPermissionRequest,
  type ExternalTurnUserInputRequest,
  type ExternalTurnUserInputResult,
  type MessageId,
  type MessageWithParts,
  type ModelSelection,
  type PermissionBrokerRequest,
  type PermissionBrokerResult,
  type SessionEntryInfo,
  type SessionEvent,
  type TodoItem,
  type ToolCallId,
} from "@zcode/contracts";
import {
  activeSessionMessages,
  createMessageId,
  hydrateMessageHistoryFromSession,
  traceContextToLogContext,
} from "../deps.js";
import type { HookRunResult, TraceContext, TurnState } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { recordTurnFileChange } from "../helpers/turn-file-changes.js";
import { buildTurnFileChangeSummary } from "../helpers/turn-file-changes.js";
import {
  evaluateExternalPermission,
  loadExternalProjectRules,
  normalizeExternalToolInput,
  resolveExternalZCodeToolName,
  runExternalPermissionRequestHooks,
  shouldGrantExternalIntentCommandRun,
} from "../helpers/external-permission.js";
import {
  isPathWithinGenUiOutputDirectory,
  normalizeGenUiExternalTurnPartForRuntime,
  normalizeGenUiReferencesForRuntime,
  normalizeLeadingWindowsDriveSlash,
  resolveGenUiOutputDirectory,
} from "../helpers/gen-ui-output.js";
import {
  clearRuntimeIntentTurnGrants,
  getRuntimeIntentApprovedDocPaths,
  grantRuntimeIntentCommandRun,
  isRuntimeIntentCommandRunAuthorized,
  readRuntimeExecutionState,
} from "../execution-state.js";
import { toTokenUsageInfo } from "../helpers/tool-result.js";
import type { ToolExecutionResult } from "../deps.js";
import {
  createExternalTurnChildSessionHost,
  mapExternalPart,
} from "./external-turn-child-sessions.js";
import {
  startExternalTurnSteeringPump,
  type ExternalTurnSteeringPump,
} from "./external-turn-steering.js";
import { createExternalTurnWorkerHost } from "./external-turn-workers.js";
import { createExternalTurnDocEditHost } from "./doc-edit.js";

interface ExternalTurnHostOptions {
  abortSignal?: AbortSignal;
  events: SessionEvent[];
  selection: ModelSelection;
  traceContext: TraceContext;
  userMessageId: MessageId;
}

export async function runExternalTurn(
  this: AgentRuntimeInternal,
  options: {
    abortSignal: AbortSignal;
    attachments?: TurnState["attachments"];
    events: SessionEvent[];
    executor: ExternalTurnExecutorPort;
    input: string;
    selection: ModelSelection;
    traceContext: TraceContext;
    turnId: string;
    userMessageId: MessageId;
  },
): Promise<ExternalTurnExecutionResult> {
  const hostState = createExternalTurnHost(this, {
    abortSignal: options.abortSignal,
    events: options.events,
    selection: options.selection,
    traceContext: options.traceContext,
    userMessageId: options.userMessageId,
  });
  // 每个外部 turn 都是新的用户任务：单轮 Intent 授权（运行命令 / Worker 派发）不跨轮保留。
  clearRuntimeIntentTurnGrants(this);
  const steeringPump: ExternalTurnSteeringPump = startExternalTurnSteeringPump(
    this,
    options.executor,
    {
      abortSignal: options.abortSignal,
      events: options.events,
      sessionId: this.sessionId,
      traceContext: options.traceContext,
      turnId: options.turnId,
    },
  );
  this.externalTurnSteering = steeringPump;
  const baseTurnRequest = {
    sessionId: this.sessionId,
    turnId: options.turnId as never,
    userMessageId: options.userMessageId,
    traceContext: options.traceContext,
    selection: options.selection,
    workspaceRoot: this.workspaceRoot,
    workingDirectory: this.workingDirectory,
    mode: this.getMode(),
    planEnabled: this.getPlanEnabled(),
    governanceMode: this.getGovernanceMode(),
    taskType: this.config.taskType,
    memoryPromptMode: this.config.memory?.memoryPromptMode,
    abortSignal: options.abortSignal,
    host: hostState.host,
  };
  let result: ExternalTurnExecutionResult;
  try {
    // Outer lifecycle hooks run directly in ZCode's native HookRunner (Workspace
    // Hook Trust + UI HookRun* events are enforced by the runner itself).
    const sessionStartHookResult = await this.runSessionStartHooks(
      "startup",
      options.traceContext,
      options.abortSignal,
    );
    const userPromptHookResult = await this.runUserPromptSubmitHooks(
      options.input,
      options.attachments,
      options.traceContext,
      options.abortSignal,
    );
    if (userPromptHookResult.preventContinuation) {
      const blockedResponse =
        userPromptHookResult.stopReason ?? "Prompt blocked by UserPromptSubmit hook.";
      result = {
        response: blockedResponse,
        stopReason: "end_turn",
        toolCallCount: 0,
      };
    } else {
      const initialPrompt = appendLifecycleHookContexts(options.input, [
        ...sessionStartHookResult.additionalContexts,
        ...userPromptHookResult.additionalContexts,
      ]);
      result = await options.executor.executeTurn({
        ...baseTurnRequest,
        input: initialPrompt,
      });
      let stopContinuationCount = 0;
      while (true) {
        const stopHookResult = await this.runStopHooks(
          result.response,
          result.toolCallCount,
          options.traceContext,
          options.abortSignal,
          stopContinuationCount > 0,
        );
        if (!shouldContinueExternalStopHooks(stopHookResult, stopContinuationCount)) break;
        stopContinuationCount += 1;
        const continuationInput = buildStopContinuationPrompt(stopHookResult);
        await hostState.host.beginAssistantMessageSegment?.();
        const continuationResult = await options.executor.executeTurn({
          ...baseTurnRequest,
          input: continuationInput,
        });
        result = {
          ...continuationResult,
          toolCallCount: result.toolCallCount + continuationResult.toolCallCount,
        };
      }
    }
  } catch (error) {
    await steeringPump.stop();
    if (this.externalTurnSteering === steeringPump) this.externalTurnSteering = undefined;
    clearRuntimeIntentTurnGrants(this);
    await hostState.completeAssistantMessage({
      completed: Date.now(),
      error: {
        data: options.abortSignal.aborted
          ? { message: "Antigravity turn was cancelled.", turnResult: "cancelled" }
          : { message: error instanceof Error ? error.message : String(error) },
        name: error instanceof Error ? error.name : "Error",
      },
    });
    throw error;
  }
  await steeringPump.stop();
  if (this.externalTurnSteering === steeringPump) this.externalTurnSteering = undefined;

  await hostState.completeAssistantMessage({
    completed: Date.now(),
    finish: result.stopReason === "cancelled" ? "cancelled" : "stop",
    ...(result.usage ? { usage: result.usage } : {}),
  });
  const response = await normalizeGenUiReferencesForRuntime(this, result.response);
  if (response !== result.response) result = { ...result, response };
  // 外部引擎回复同样要进入当前 runtime 的 provider-visible 历史：切回原生模型时
  // 规范历史里的 Antigravity reasoning 由统一投影层自动剥离，而正文继续参与续聊。
  if (this.sessionStore) {
    const persisted = await this.sessionStore.messages({ sessionID: this.sessionId });
    const assistantMessages = persisted.filter(
      (message) =>
        message.info.role === "assistant" &&
        message.info.parentID === options.userMessageId &&
        !message.info.error,
    );
    if (assistantMessages.length > 0) {
      await hydrateMessageHistoryFromSession({
        history: this.messageHistory,
        messages: assistantMessages,
        ...(this.artifactStore ? { artifactStore: this.artifactStore } : {}),
        ...(this.logger ? { logger: this.logger } : {}),
      });
    }
  }

  const fileChanges = buildTurnFileChangeSummary(
    this.currentTurnFileChanges,
    String(options.userMessageId),
  );
  const modelCompleteEvent = this.createEvent(
    SessionEventType.ModelComplete,
    {
      content: result.response,
      stopReason: result.stopReason ?? "end_turn",
      querySource: "main_turn",
      toolCallCount: result.toolCallCount,
      usage: result.usage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      ...(fileChanges ? { fileChanges } : {}),
    },
    options.traceContext,
  );
  await this.appendEvent(modelCompleteEvent, options.traceContext);
  options.events.push(modelCompleteEvent);
  this.lastAssistantCompletedAtMs = Date.now();
  // 外部 turn 结束即收回本轮运行命令授权与本轮 Worker 派发授权。
  clearRuntimeIntentTurnGrants(this);
  return result;
}

function createExternalTurnHost(
  runtime: AgentRuntimeInternal,
  options: ExternalTurnHostOptions,
): {
  host: ExternalTurnHost;
  completeAssistantMessage: (update?: ExternalTurnAssistantMessageCompletion) => Promise<void>;
} {
  const traceContext = options.traceContext;
  let assistantMessageId: MessageId | undefined;
  let assistantCreatedAt: number | undefined;
  const childSessions = createExternalTurnChildSessionHost(runtime, traceContext);

  const ensureAssistantMessage = async (): Promise<MessageId> => {
    if (assistantMessageId) return assistantMessageId;
    assistantMessageId = createMessageId();
    assistantCreatedAt = Date.now();
    await runtime.persistAssistantMessage(
      assistantMessageId,
      options.userMessageId,
      assistantCreatedAt,
      undefined,
      traceContext,
    );
    return assistantMessageId;
  };

  const completeAssistantMessage = async (
    update?: ExternalTurnAssistantMessageCompletion,
  ): Promise<void> => {
    if (!assistantMessageId) {
      if (!update?.error) return;
      await ensureAssistantMessage();
    }
    const messageId = assistantMessageId!;
    await runtime.persistAssistantMessage(
      messageId,
      options.userMessageId,
      assistantCreatedAt ?? Date.now(),
      {
        completed: update?.completed ?? Date.now(),
        ...(update?.finish ? { finish: update.finish } : {}),
        ...(update?.error ? { error: update.error } : {}),
        ...(update?.usage ? { tokens: toTokenUsageInfo(update.usage) } : {}),
      },
      traceContext,
    );
  };

  let activeStreamText = "";
  const emitEvent: ExternalTurnHost["emitEvent"] = async (type, payload) => {
    let nextPayload = payload;
    if (type === SessionEventType.ModelStreaming && payload && typeof payload === "object") {
      const stream = payload as { kind?: unknown; delta?: unknown; finalText?: unknown };
      if (stream.kind === "text_start") {
        activeStreamText = "";
      } else if (stream.kind === "text_delta" && typeof stream.delta === "string") {
        activeStreamText += stream.delta;
      } else if (stream.kind === "text_end") {
        // 修复原因：外部执行器（Antigravity）同样按 text_delta 流式推正文；在 text_end 附带
        // 规范化后的 finalText，确保 desktop-continuous 实时行与 upsertPart 持久化完全一致。
        if (activeStreamText.includes("::visualize")) {
          const normalized = await normalizeGenUiReferencesForRuntime(runtime, activeStreamText);
          if (normalized !== activeStreamText) {
            nextPayload = { ...payload, finalText: normalized };
          }
        }
        activeStreamText = "";
      }
    }
    const event = runtime.createEvent(type, nextPayload, traceContext);
    await runtime.appendEvent(event, traceContext);
    options.events.push(event);
  };

  const beginAssistantMessageSegment: NonNullable<
    ExternalTurnHost["beginAssistantMessageSegment"]
  > = async () => {
    const completedAt = Date.now();
    if (assistantMessageId) {
      await runtime.persistAssistantMessage(
        assistantMessageId,
        options.userMessageId,
        assistantCreatedAt ?? completedAt,
        { completed: completedAt, finish: "stop" },
        traceContext,
      );
    }
    const existingMessages = await runtime.sessionStore?.messages({
      sessionID: runtime.sessionId,
    });
    const latestCreated = existingMessages?.at(-1)?.info.time.created ?? 0;
    const nextId = createMessageId();
    const nextCreated = Math.max(Date.now(), latestCreated + 1);
    await runtime.persistAssistantMessage(
      nextId,
      options.userMessageId,
      nextCreated,
      undefined,
      traceContext,
    );
    assistantMessageId = nextId;
    assistantCreatedAt = nextCreated;
    return nextId;
  };

  const upsertPart: ExternalTurnHost["upsertPart"] = async (part) => {
    const messageID = await ensureAssistantMessage();
    const normalizedPart = await normalizeGenUiExternalTurnPartForRuntime(runtime, part);
    const mapped = mapExternalPart(runtime.sessionId, messageID, normalizedPart);
    await runtime.persistPart(mapped, traceContext);
  };

  const updateTodos: ExternalTurnHost["updateTodos"] = async (todos: TodoItem[]) => {
    if (!runtime.sessionStore?.updateTodos) return;
    await runtime.sessionStore.updateTodos({ sessionID: runtime.sessionId, todos });
  };

  const requestPermission = async (
    input: ExternalTurnPermissionRequest,
  ): Promise<ExternalTurnPermissionDecision> => {
    const requestId = input.requestId ?? `perm_${crypto.randomUUID()}`;
    const toolCallId = input.toolCallId as ToolCallId;
    const riskLevel = input.riskLevel ?? "medium";
    // 使用 runtime 当前执行策略（Settings 修改后实时生效），而不是 turn 开始时的快照。
    const mode = runtime.getMode();
    const governanceMode = readRuntimeExecutionState(runtime).governanceMode;
    const shellDialect = runtime.getSessionShellSelection?.()?.dialect;
    const zcodeToolName = resolveExternalZCodeToolName(input.toolName, input.kind);
    const normalizedInput = normalizeExternalToolInput(input.input, zcodeToolName);
    const projectRules = await loadExternalProjectRules(runtime);
    const alwaysAsk = runtime.registry.get(zcodeToolName)?.permission?.alwaysAsk === true;
    const ruleDecision = runtime.permissionService.checkExternalRulePolicy(
      {
        toolName: zcodeToolName,
        input: normalizedInput,
        riskLevel,
        mode,
        governanceMode,
        workingDirectory: runtime.workingDirectory,
        workspaceRoot: runtime.workspaceRoot,
      },
      projectRules,
      { alwaysAsk },
    );
    if (ruleDecision?.decision === "deny") {
      return { decision: "deny", reason: ruleDecision.reason };
    }
    // 统一权限仲裁：复用原生同一套规则（matchDangerousCommand / 实验目录 realpath / 严格 Intent / Guarded）。
    let evaluation = evaluateExternalPermission({
      mode,
      governanceMode,
      toolName: input.toolName,
      input: input.input,
      reason: input.reason,
      ...(input.kind ? { kind: input.kind } : {}),
      ...(shellDialect ? { bashDialect: shellDialect } : {}),
      // 执行器声明的 commandShell 优先于 Zeno 会话 shellDialect（agy Windows = PowerShell）。
      ...(input.commandShell ? { commandShell: input.commandShell } : {}),
      workingDirectory: runtime.workingDirectory,
      workspaceRoot: runtime.workspaceRoot,
      genUiOutputDirectory: resolveGenUiOutputDirectory(runtime),
      intentCommandRunAuthorized: isRuntimeIntentCommandRunAuthorized(runtime),
      intentApprovedDocPaths: getRuntimeIntentApprovedDocPaths(runtime),
      zcodeHostSafe: input.zcodeHostSafe === true,
      ...(input.childSessionId ? { runtimeScope: "subagent" as const } : {}),
    });
    if (ruleDecision?.decision === "ask") {
      // 项目 ask / alwaysAsk 优先于 Intent 免审或 YOLO，但危险命令 / 本轮命令确认语义保留。
      evaluation = {
        ...evaluation,
        outcome: "ask",
        ruleId: ruleDecision.ruleId,
        reasonCode: ruleDecision.reasonCode ?? evaluation.reasonCode,
        reason: ruleDecision.reason ?? evaluation.reason,
        ...(evaluation.approvalMode
          ? {
              approvalMode: evaluation.approvalMode,
              ...(evaluation.skipHooks ? { skipHooks: true } : {}),
              ...(evaluation.optionsPolicy ? { optionsPolicy: evaluation.optionsPolicy } : {}),
            }
          : {}),
      };
    }
    if (evaluation.outcome === "allow") {
      return { decision: "allow", reason: evaluation.reason };
    }
    if (evaluation.outcome === "deny") {
      return { decision: "deny", reason: evaluation.reason };
    }
    const origin = input.childSessionId
      ? {
          kind: "subagent" as const,
          agentId: String(input.childSessionId),
          agentType: input.subagentRole ?? "subagent",
          childSessionId: input.childSessionId,
          parentSessionId: runtime.sessionId,
          parentToolCallId: input.toolCallId,
          ...(traceContext.turnId ? { parentTurnId: traceContext.turnId } : {}),
        }
      : undefined;
    // 权限请求载荷：ZCode 侧统一用映射后的工具名与归一化入参，便于 UI 展示与规则匹配。
    const optionsPolicy = evaluation.optionsPolicy ?? input.optionsPolicy;
    const request: PermissionBrokerRequest = {
      ...(input.suggestedPermissionUpdates
        ? { suggestedPermissionUpdates: input.suggestedPermissionUpdates }
        : {}),
      ...(optionsPolicy ? { optionsPolicy } : {}),
      ...(evaluation.approvalMode ? { approvalMode: evaluation.approvalMode } : {}),
      ...(evaluation.reasonCode ? { reasonCode: evaluation.reasonCode } : {}),
      ...(evaluation.intentCommandRun ? { intentCommandRun: evaluation.intentCommandRun } : {}),
      ...(input.childSessionId ? { childSessionId: input.childSessionId } : {}),
      ...(input.subagentRole ? { subagentRole: input.subagentRole } : {}),
      ...(origin ? { origin } : {}),
      input: normalizedInput,
      mode,
      requestId,
      requestedAt: new Date(),
      reason: evaluation.reason || input.reason,
      riskLevel,
      ruleId: evaluation.ruleId || `acp:${input.toolName}:${input.toolCallId}`,
      sessionId: runtime.sessionId,
      toolCallId,
      // Bugfix：此处原先传未映射的 input.toolName（Antigravity 下可能是 "run_command" 或命令文本），
      // 导致 UI 工具身份与原生 Bash（"Bash"）不一致；统一用映射后的 zcodeToolName（见上方注释契约）。
      toolName: zcodeToolName,
      traceId: traceContext.traceId,
      ...(traceContext.turnId ? { turnId: traceContext.turnId } : {}),
    };
    const emitPermissionRequestedEvent = async () => {
      await emitEvent(SessionEventType.PermissionRequested, {
        requestId,
        toolCallId: input.toolCallId,
        // 与上方 PermissionBrokerRequest 同源：事件与 broker 的工具名保持一致（命令统一为 "Bash"）。
        toolName: zcodeToolName,
        riskLevel,
        reason: request.reason,
        input: normalizedInput,
        ...(input.childSessionId ? { childSessionId: input.childSessionId } : {}),
        ...(input.subagentRole ? { subagentRole: input.subagentRole } : {}),
        ...(origin ? { origin } : {}),
        ...(input.suggestedPermissionUpdates
          ? { suggestedPermissionUpdates: input.suggestedPermissionUpdates }
          : {}),
        ...(optionsPolicy ? { optionsPolicy } : {}),
        ...(evaluation.approvalMode ? { approvalMode: evaluation.approvalMode } : {}),
        ruleId: request.ruleId,
        ...(evaluation.reasonCode ? { reasonCode: evaluation.reasonCode } : {}),
        ...(evaluation.intentCommandRun ? { intentCommandRun: evaluation.intentCommandRun } : {}),
      });
    };
    // 危险命令（user-once）跳过 PermissionRequest Hook 自动代批，禁止 Hook 悄悄放行危险命令。
    const hookDecision =
      evaluation.skipHooks === true
        ? undefined
        : await runExternalPermissionRequestHooks({
            abortSignal: options.abortSignal,
            input,
            mode,
            requestId,
            riskLevel,
            runtime,
            traceContext,
          });
    if (hookDecision) {
      await emitPermissionRequestedEvent();
      await emitEvent(SessionEventType.PermissionResolved, {
        requestId,
        toolCallId: input.toolCallId,
        decision: hookDecision.decision,
        ...(hookDecision.reason ? { reason: hookDecision.reason } : {}),
        ...(hookDecision.modifiedInput !== undefined
          ? { modifiedInput: hookDecision.modifiedInput }
          : {}),
      });
      return hookDecision;
    }
    const resultPromise = callPermissionBroker(runtime, request, options.abortSignal);
    const registered = resultPromise.registered;
    if (registered) await registered;
    await emitPermissionRequestedEvent();
    let result: PermissionBrokerResult;
    try {
      result = await resultPromise;
    } catch (error) {
      await emitEvent(SessionEventType.PermissionResolved, {
        requestId,
        toolCallId: input.toolCallId,
        decision: "deny",
        reason: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
    await emitEvent(SessionEventType.PermissionResolved, {
      requestId,
      toolCallId: input.toolCallId,
      decision: result.decision,
      ...(result.reason ? { reason: result.reason } : {}),
      ...(result.modifiedInput !== undefined ? { modifiedInput: result.modifiedInput } : {}),
    });
    // 仅用户明确选「允许本轮运行命令」（allowTurn → grantTurnCommandRun）才授整轮；allowOnce 只放行本条。
    if (shouldGrantExternalIntentCommandRun(evaluation, result)) {
      grantRuntimeIntentCommandRun(runtime);
    }
    return {
      decision: result.decision,
      ...(result.reason ? { reason: result.reason } : {}),
      ...(result.modifiedInput !== undefined ? { modifiedInput: result.modifiedInput } : {}),
      ...(result.permissionUpdates ? { permissionUpdates: result.permissionUpdates } : {}),
    };
  };

  const requestUserInput = async (
    input: ExternalTurnUserInputRequest,
  ): Promise<ExternalTurnUserInputResult> => {
    const interactionId = input.interactionId ?? `ask_${crypto.randomUUID()}`;
    const rawToolCallId = input.toolCallId ?? interactionId;
    const toolCallId = rawToolCallId as ToolCallId;
    const questions = normalizeAskQuestions(input.questions);
    const askInput = normalizeUserInputPayload(input.input, questions);
    const prompt = input.prompt;
    const mode = input.mode ?? runtime.getMode();
    const request: PermissionBrokerRequest = {
      input: askInput,
      mode,
      requestId: interactionId,
      requestedAt: new Date(),
      reason: prompt,
      riskLevel: "low",
      ruleId: `user_input:${rawToolCallId}`,
      sessionId: runtime.sessionId,
      toolCallId,
      toolName: "AskUserQuestion",
      traceId: traceContext.traceId,
      ...(traceContext.turnId ? { turnId: traceContext.turnId } : {}),
    };
    const resultPromise = callPermissionBroker(runtime, request, options.abortSignal);
    const registered = resultPromise.registered;
    if (registered) await registered;
    await emitEvent(SessionEventType.PermissionRequested, {
      requestId: interactionId,
      toolCallId: rawToolCallId,
      toolName: "AskUserQuestion",
      riskLevel: "low",
      reason: prompt,
      input: askInput,
    });
    let result: PermissionBrokerResult;
    try {
      result = await resultPromise;
    } catch (error) {
      await emitEvent(SessionEventType.PermissionResolved, {
        requestId: interactionId,
        toolCallId: rawToolCallId,
        decision: "deny",
        reason: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
    await emitEvent(SessionEventType.PermissionResolved, {
      requestId: interactionId,
      toolCallId: rawToolCallId,
      decision: result.decision,
      ...(result.reason ? { reason: result.reason } : {}),
      ...(result.modifiedInput !== undefined ? { modifiedInput: result.modifiedInput } : {}),
    });
    if (result.decision === "deny") {
      const reason = result.reason ?? "";
      return {
        action: /cancel/i.test(reason) ? "cancel" : "decline",
        ...(reason ? { reason } : {}),
      };
    }
    const answers = extractUserInputAnswers(result.modifiedInput);
    return {
      action: "accept",
      ...(answers ? { answers } : {}),
      ...(result.reason ? { reason: result.reason } : {}),
    };
  };

  const recordFileCheckpoint = async (input: ExternalTurnFileCheckpointRequest) => {
    const messageId = options.userMessageId;
    const genUiDir = resolveGenUiOutputDirectory(runtime);
    const files = input.files
      .map((file) => ({ ...file, path: normalizeLeadingWindowsDriveSlash(file.path) }))
      // 会话私有 Gen UI 目录产物不记入工作区文件变更与撤销 checkpoint（避免误显“1 个文件变更”或撤销时删坏视图）。
      .filter((file) => !isPathWithinGenUiOutputDirectory(file.path, genUiDir))
      .map((file) => {
        const before = file.beforeContent ?? null;
        const after = file.afterContent ?? null;
        const existedBefore = file.existedBefore ?? before !== null;
        const patch = structuredPatch(file.path, file.path, before ?? "", after ?? "");
        const structured = patch.hunks.map((hunk) => ({
          oldStart: hunk.oldStart,
          oldLines: hunk.oldLines,
          newStart: hunk.newStart,
          newLines: hunk.newLines,
          lines: hunk.lines,
        }));
        recordTurnFileChange(runtime.currentTurnFileChanges, {
          afterContent: after,
          beforeContent: before,
          messageId: String(messageId),
          path: file.path,
          structuredPatch: structured,
          toolName: input.toolName,
        });
        return {
          afterContent: after,
          beforeContent: before,
          existedBefore,
          path: file.path,
          structuredPatch: structured,
        };
      });
    if (files.length === 0) return;
    const now = Date.now();
    const result: ToolExecutionResult = {
      completedAt: new Date(now),
      durationMs: 0,
      fileMutations: files,
      output: "",
      startedAt: new Date(now),
      success: true,
      toolCallId: input.toolCallId,
      toolName: input.toolName,
    };
    try {
      await runtime.emitFileMutationCheckpoint({
        abortSignal: options.abortSignal,
        events: options.events,
        messageId,
        result,
        ...(input.assistantMessageId
          ? { toolMessageId: input.assistantMessageId as MessageId }
          : {}),
        traceContext: traceContext,
      });
    } catch (error) {
      runtime.logger?.warn("External turn checkpoint failed", {
        ...traceContextToLogContext(traceContext),
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const readCanonicalMessages = async (): Promise<MessageWithParts[]> => {
    if (!runtime.sessionStore) return [];
    const session = await runtime.sessionStore.getSession(runtime.sessionId);
    const persisted = await runtime.sessionStore.messages({ sessionID: runtime.sessionId });
    return activeSessionMessages(persisted, {
      branchCutAfterMessageId: session?.revert?.branchCutAfterMessageID,
      rewindCreatedMessageId: session?.revert?.createdMessageID,
      rewindKeptMessageIds: session?.revert?.keptMessageIDs,
      rewindTargetMessageId: session?.revert?.targetMessageID,
    });
  };

  const listSessionEntries = async (input: { type?: string }): Promise<SessionEntryInfo[]> => {
    if (!runtime.sessionStore?.sessionEntries) return [];
    return await runtime.sessionStore.sessionEntries({
      sessionID: runtime.sessionId,
      ...(input.type ? { type: input.type } : {}),
    });
  };

  const saveSessionEntry = async (entry: SessionEntryInfo): Promise<void> => {
    if (!runtime.sessionStore?.saveSessionEntry) return;
    await runtime.sessionStore.saveSessionEntry({
      ...entry,
      sessionID: runtime.sessionId,
    });
  };

  const workers = createExternalTurnWorkerHost(runtime, {
    traceContext,
    ensureAssistantMessage,
    events: options.events,
    abortSignal: options.abortSignal,
  });
  const docEdit = createExternalTurnDocEditHost(runtime, {
    traceContext,
    ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
  });
  const host: ExternalTurnHost = {
    beginAssistantMessageSegment,
    childSessions,
    completeAssistantMessage,
    docEdit,
    emitEvent,
    ensureAssistantMessage,
    listSessionEntries,
    readCanonicalMessages,
    recordFileCheckpoint,
    requestPermission,
    requestUserInput,
    saveSessionEntry,
    updateTodos,
    upsertPart,
    workers,
  };
  return { completeAssistantMessage, host };
}

function callPermissionBroker(
  runtime: AgentRuntimeInternal,
  request: PermissionBrokerRequest,
  signal?: AbortSignal,
): Promise<PermissionBrokerResult> & { readonly registered?: Promise<void> } {
  const controller = new AbortController();
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener("abort", () => controller.abort(signal.reason), { once: true });
  }
  const timeoutMs = runtime.config.permissionTimeoutMs;
  return runtime.permissionBroker.requestPermission(request, {
    signal: controller.signal,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
}

const MAX_EXTERNAL_STOP_CONTINUATIONS = 3;

function appendLifecycleHookContexts(input: string, additionalContexts: readonly string[]): string {
  const usable = additionalContexts.map((context) => context.trim()).filter(Boolean);
  if (usable.length === 0) return input;
  return [input, ...usable.map((context) => `<hook_context>\n${context}\n</hook_context>`)].join(
    "\n\n",
  );
}

function shouldContinueExternalStopHooks(
  result: HookRunResult,
  continuationCount: number,
): boolean {
  if (continuationCount >= MAX_EXTERNAL_STOP_CONTINUATIONS) return false;
  if (result.stopShouldContinue !== true) return false;
  return result.additionalContexts.length > 0 || Boolean(result.stopReason);
}

function buildStopContinuationPrompt(result: HookRunResult): string {
  const contexts = result.additionalContexts.map((context) => context.trim()).filter(Boolean);
  const reason = result.stopReason?.trim() || contexts[0] || "Stop hook requested continuation.";
  const sections = [
    "Stop hook blocked stopping this turn and requested continuation.",
    `Block reason: ${reason}`,
  ];
  const extraContexts = contexts.filter((context) => context !== reason);
  if (extraContexts.length > 0) sections.push(...extraContexts);
  return sections.join("\n\n");
}

function normalizeAskQuestions(
  questions: ExternalTurnUserInputRequest["questions"],
): ExternalTurnUserInputRequest["questions"] {
  return questions.map((question) => {
    const seen = new Set<string>();
    const options: ExternalTurnUserInputRequest["questions"][number]["options"] = [];
    for (const option of question.options) {
      const label = option.label.trim() || option.value;
      if (!label || seen.has(label.toLowerCase())) continue;
      seen.add(label.toLowerCase());
      options.push({ ...option, label });
      if (options.length >= 4) break;
    }
    if (options.length < 2) {
      for (const fallback of ["Provide answer", "Cancel"]) {
        if (seen.has(fallback.toLowerCase())) continue;
        options.push({
          description: fallback === "Cancel" ? "Cancel this request" : "Enter a response",
          label: fallback,
          value: fallback === "Cancel" ? "__cancel__" : "__answer__",
        });
        if (options.length >= 2) break;
      }
    }
    return {
      ...question,
      header: (question.header.trim() || "Question").slice(0, 12),
      options,
      question: question.question.trim() || "Please choose",
    };
  });
}

function normalizeUserInputPayload(
  rawInput: unknown,
  questions: ExternalTurnUserInputRequest["questions"],
): unknown {
  if (
    rawInput &&
    typeof rawInput === "object" &&
    !Array.isArray(rawInput) &&
    Array.isArray((rawInput as { questions?: unknown }).questions)
  ) {
    return rawInput;
  }
  return {
    questions: questions.map((question) => ({
      header: question.header,
      multiSelect: question.multiSelect === true,
      options: question.options.map((option) => ({
        description: option.description ?? option.label,
        label: option.label,
        ...(option.preview ? { preview: option.preview } : {}),
      })),
      question: question.question,
    })),
  };
}

function extractUserInputAnswers(modifiedInput: unknown): Record<string, string> | undefined {
  if (!modifiedInput || typeof modifiedInput !== "object" || Array.isArray(modifiedInput)) {
    return undefined;
  }
  const answers = (modifiedInput as { answers?: unknown }).answers;
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) return undefined;
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(answers)) {
    if (typeof value === "string") result[key] = value;
  }
  return result;
}
