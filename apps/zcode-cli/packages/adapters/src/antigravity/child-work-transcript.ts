import {
  SessionEventType,
  createToolCallId,
  type ExternalTurnHost,
  type ExternalTurnPart,
  type MessageId,
  type SessionId,
  type ToolCallId,
  type TurnId,
} from "@zcode/contracts";
import type { AntigravityChildTranscriptStep } from "./child-work-watcher.js";
import {
  boundOutput,
  cleanToolContent,
  normalizeToolArgs,
  normalizeToolName,
  parseStepTime,
} from "./child-work-launch.js";

const NON_TOOL_RESULT_STEP_TYPES = new Set([
  "PLANNER_RESPONSE",
  "SYSTEM_MESSAGE",
  "USER_INPUT",
  "CHECKPOINT",
  "ERROR_MESSAGE",
]);

export interface PendingChildTool {
  readonly callId: ToolCallId;
  readonly partId: string;
  readonly toolName: string;
  readonly originalName: string;
  readonly input: Record<string, unknown>;
  readonly blockIndex: number;
  readonly startedAt: number;
}

export interface AntigravityChildTranscriptProjection {
  readonly childSessionId: SessionId;
  readonly assistantMessageId: MessageId;
  readonly childTurnId: TurnId;
  nextBlockIndex: number;
  readonly pendingToolCalls: PendingChildTool[];
  readonly textSegments: string[];
  toolCallCount: number;
}

export async function projectAntigravityChildTranscriptSteps(input: {
  readonly host: ExternalTurnHost;
  readonly modelId: string;
  readonly childId: string;
  readonly projection: AntigravityChildTranscriptProjection;
  readonly steps: readonly AntigravityChildTranscriptStep[];
  readonly now: () => number;
}): Promise<void> {
  const childSessions = input.host.childSessions;
  if (!childSessions) return;
  const { projection, modelId, childId } = input;
  const fallbackNow = input.now();
  const emitChild = (type: SessionEventType, payload: unknown) =>
    childSessions.emitEvent(projection.childSessionId, type, payload, {
      turnId: projection.childTurnId,
    });
  const upsertPart = (part: ExternalTurnPart) =>
    childSessions.upsertPart({
      messageId: projection.assistantMessageId,
      part,
      sessionId: projection.childSessionId,
    });

  for (const step of input.steps) {
    const at = parseStepTime(step.createdAt, fallbackNow);
    const type = step.type.toUpperCase();
    if (type === "PLANNER_RESPONSE") {
      const thinking = step.thinking?.trim();
      if (thinking) {
        const blockIndex = projection.nextBlockIndex++;
        const partId = `acp-child-reasoning-${childId}-${blockIndex}`;
        await emitChild(SessionEventType.ModelStreaming, {
          assistantMessageId: projection.assistantMessageId,
          delta: "",
          done: false,
          kind: "reasoning_start",
          partId,
        });
        await emitChild(SessionEventType.ModelStreaming, {
          assistantMessageId: projection.assistantMessageId,
          delta: thinking,
          done: false,
          kind: "reasoning_delta",
          partId,
        });
        await emitChild(SessionEventType.ModelStreaming, {
          delta: "",
          done: false,
          kind: "reasoning_end",
          partId,
        });
        await upsertPart({
          blockIndex,
          id: partId,
          metadata: {
            modelId: step.model ?? modelId,
            nonReplayable: true,
            providerApiType: "antigravity-acp",
          },
          text: thinking,
          time: { end: at, start: at },
          type: "reasoning",
        });
      }
      const content = step.content?.trim();
      if (content) {
        const blockIndex = projection.nextBlockIndex++;
        const partId = `acp-child-text-${childId}-${blockIndex}`;
        await emitChild(SessionEventType.ModelStreaming, {
          assistantMessageId: projection.assistantMessageId,
          delta: "",
          done: false,
          kind: "text_start",
          partId,
        });
        await emitChild(SessionEventType.ModelStreaming, {
          assistantMessageId: projection.assistantMessageId,
          delta: content,
          done: false,
          kind: "text_delta",
          partId,
        });
        await emitChild(SessionEventType.ModelStreaming, {
          delta: "",
          done: false,
          kind: "text_end",
          partId,
        });
        await upsertPart({
          blockIndex,
          id: partId,
          text: content,
          time: { end: at, start: at },
          type: "text",
        });
        projection.textSegments.push(content);
      }
      const calls = step.toolCalls ?? [];
      for (let callIndex = 0; callIndex < calls.length; callIndex += 1) {
        const call = calls[callIndex]!;
        const toolCallId = createToolCallId(
          `ag_child_${projection.childSessionId}_${step.stepIndex}_${callIndex}`,
        );
        const blockIndex = projection.nextBlockIndex++;
        const toolName = normalizeToolName(call.name);
        const toolInput = normalizeToolArgs(call.args);
        await emitChild(SessionEventType.ToolCallScheduled, {
          assistantMessageId: projection.assistantMessageId,
          input: toolInput,
          schedule: {
            executionOrder: [toolCallId],
            parallelGroups: [[toolCallId]],
          },
          toolCallId,
          toolName,
        });
        await emitChild(SessionEventType.ToolCallStarted, {
          startedAt: new Date(at),
          toolCallId,
          toolName,
        });
        await upsertPart({
          blockIndex,
          callId: toolCallId,
          id: `acp-child-tool-${toolCallId}`,
          metadata: {
            antigravityToolName: call.name,
            modelId,
            nonReplayable: true,
            providerApiType: "antigravity-acp",
          },
          state: {
            input: toolInput,
            status: "running",
            time: { start: at },
            title: toolName,
          },
          tool: toolName,
          type: "tool",
        });
        projection.pendingToolCalls.push({
          blockIndex,
          callId: toolCallId,
          input: toolInput,
          originalName: call.name,
          partId: `acp-child-tool-${toolCallId}`,
          startedAt: at,
          toolName,
        });
        projection.toolCallCount += 1;
      }
      continue;
    }
    if (NON_TOOL_RESULT_STEP_TYPES.has(type)) continue;
    const stepStatus = step.status?.toUpperCase() ?? "";
    if (stepStatus === "RUNNING" || stepStatus === "PENDING" || stepStatus === "IN_PROGRESS") {
      continue;
    }
    const pending = projection.pendingToolCalls.shift();
    if (!pending) continue;
    const failed =
      stepStatus === "ERROR" ||
      stepStatus === "FAILED" ||
      stepStatus === "CANCELED" ||
      stepStatus === "CANCELLED" ||
      Boolean(step.error?.trim());
    const content = cleanToolContent(step.content);
    const output = boundOutput(
      failed ? step.error?.trim() || content : content || step.error?.trim() || "",
    );
    await emitChild(SessionEventType.ToolCallResult, {
      duration: Math.max(0, at - pending.startedAt),
      result: failed
        ? {
            content: output,
            error: {
              message: output || "Tool call failed",
              type: "fault.runtime.toolFailed",
            },
            success: false,
          }
        : { content: output, success: true },
      toolCallId: pending.callId,
    });
    const metadata = {
      antigravityToolName: pending.originalName,
      modelId,
      nonReplayable: true,
      providerApiType: "antigravity-acp",
    };
    await upsertPart(
      failed
        ? {
            blockIndex: pending.blockIndex,
            callId: pending.callId,
            id: pending.partId,
            metadata,
            state: {
              error: output || "Tool call failed",
              input: pending.input,
              metadata: {},
              status: "error",
              time: { end: at, start: pending.startedAt },
            },
            tool: pending.toolName,
            type: "tool",
          }
        : {
            blockIndex: pending.blockIndex,
            callId: pending.callId,
            id: pending.partId,
            metadata,
            state: {
              input: pending.input,
              metadata: {},
              output,
              status: "completed",
              time: { end: at, start: pending.startedAt },
              title: pending.toolName,
            },
            tool: pending.toolName,
            type: "tool",
          },
    );
  }
}
