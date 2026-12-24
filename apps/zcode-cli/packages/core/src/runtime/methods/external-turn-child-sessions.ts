import {
  createPartId,
  createSessionEvent,
  createTurnId,
  type ExternalTurnChildMessageRecord,
  type ExternalTurnChildPartRecord,
  type ExternalTurnChildSessionHost,
  type ExternalTurnPart,
  type ExternalTurnSubagentSessionDescriptor,
  type MessageId,
  type MessagePart,
  type PartId,
  type SessionId,
  type TraceContext,
  type TurnId,
} from "@zcode/contracts";
import type { AgentRuntimeInternal } from "../internal.js";
import { buildProjectionAnchor } from "./projection-anchor.js";
import { emptyTokenUsageInfo, projectIdFromDirectory, slugify } from "../helpers/index.js";

const ANTIGRAVITY_CHILD_AGENT_NAME = "zcode-agent";

/**
 * 外部执行器（Antigravity ACP）只读子会话投影的宿主实现：
 * 子会话必须是规范的 `subagent_child` 持久行，消息与 part 走与原生子代理相同的 session store，
 * 事件按子 sessionId 写入共享 event store 并扇出到 sinks，V4 才能按现有 detached child 语义展示。
 */
export function createExternalTurnChildSessionHost(
  runtime: AgentRuntimeInternal,
  traceContext: TraceContext,
): ExternalTurnChildSessionHost {
  const childTurnId = (sessionId: SessionId): TurnId =>
    createTurnId(`antigravity_child_${sessionId}`);

  const childTraceContext = (sessionId: SessionId): TraceContext => ({
    ...traceContext,
    sessionId,
    turnId: childTurnId(sessionId),
  });

  const ensureSubagentSession = async (
    input: ExternalTurnSubagentSessionDescriptor,
  ): Promise<void> => {
    const store = runtime.sessionStore;
    if (!store?.createSession) return;
    const existing = await store.getSession?.(input.childSessionId);
    if (
      existing &&
      existing.parentID === runtime.sessionId &&
      existing.taskType === "subagent_child"
    ) {
      return;
    }
    const parent = await store.getSession?.(runtime.sessionId);
    const now = Date.now();
    const title =
      input.description?.trim() ||
      input.role?.trim() ||
      input.agentType.trim() ||
      "Antigravity subagent";
    await store.createSession({
      id: input.childSessionId,
      projectID: parent?.projectID ?? projectIdFromDirectory(runtime.workingDirectory),
      ...(parent?.workspaceID ? { workspaceID: parent.workspaceID } : {}),
      parentID: runtime.sessionId,
      traceID: traceContext.traceId,
      taskType: "subagent_child",
      slug: slugify(input.childSessionId),
      directory: parent?.directory ?? runtime.workingDirectory,
      path: parent?.path ?? runtime.workingDirectory,
      title,
      titleSource: "custom",
      version: parent?.version ?? runtime.appVersion ?? "0.0.0",
      ...(parent?.permission ? { permission: parent.permission } : {}),
      time: { created: now, updated: now },
    });
  };

  const emitEvent: ExternalTurnChildSessionHost["emitEvent"] = async (
    sessionId,
    type,
    payload,
    options,
  ) => {
    const turnId = options?.turnId ?? childTurnId(sessionId);
    const event = createSessionEvent(type, sessionId, payload, {
      traceId: traceContext.traceId,
      turnId,
    });
    const stored = await runtime.eventStore.append(event);
    await runtime.notifyEventSinks(stored, { ...traceContext, sessionId, turnId });
  };

  const saveMessage = async (record: ExternalTurnChildMessageRecord): Promise<void> => {
    const store = runtime.sessionStore;
    if (!store) return;
    if (record.role === "user") {
      await store.saveMessage({
        id: record.messageId,
        sessionID: record.sessionId,
        role: "user",
        time: { created: record.createdAt },
        agent: runtime.config.agentName ?? ANTIGRAVITY_CHILD_AGENT_NAME,
        semantics: {
          origin: "real_user",
          kind: "user_prompt",
          uiVisibility: "visible",
          providerVisibility: "visible",
          transcriptVisibility: "visible",
        },
        anchor: buildProjectionAnchor(childTraceContext(record.sessionId), "realUser"),
        ...(record.metadata ? { metadata: record.metadata } : {}),
      });
      return;
    }
    const selection = runtime.getSessionModelSelection();
    const parentId = record.parentId ?? (`msg_${record.sessionId}_antigravity_parent` as MessageId);
    await store.saveMessage({
      id: record.messageId,
      sessionID: record.sessionId,
      role: "assistant",
      time: {
        created: record.createdAt,
        ...(record.completedAt !== undefined ? { completed: record.completedAt } : {}),
      },
      parentID: parentId,
      ...(selection
        ? {
            modelId: selection.modelId as import("@zcode/contracts").ModelId,
            providerId: selection.providerId as import("@zcode/contracts").ModelProviderId,
          }
        : {}),
      mode: runtime.config.mode ?? "build",
      planEnabled: runtime.getPlanEnabled?.() === true,
      agent: runtime.config.agentName ?? ANTIGRAVITY_CHILD_AGENT_NAME,
      path: {
        cwd: runtime.workingDirectory,
        root: runtime.workspaceRoot,
      },
      cost: 0,
      tokens: emptyTokenUsageInfo(),
      ...(record.finish ? { finish: record.finish } : {}),
      ...(record.error ? { error: record.error } : {}),
      semantics: {
        origin: "agent_runtime",
        kind: "assistant_response",
        uiVisibility: "visible",
        providerVisibility: "visible",
        transcriptVisibility: "visible",
      },
      anchor: buildProjectionAnchor(childTraceContext(record.sessionId)),
      ...(record.metadata ? { metadata: record.metadata } : {}),
    });
  };

  const upsertPart = async (input: ExternalTurnChildPartRecord): Promise<void> => {
    const store = runtime.sessionStore;
    if (!store?.savePart) return;
    await store.savePart(mapExternalPart(input.sessionId, input.messageId, input.part));
  };

  return {
    emitEvent,
    ensureSubagentSession,
    saveMessage,
    upsertPart,
  };
}

export function mapExternalPart(
  sessionID: SessionId,
  messageID: MessageId,
  part: ExternalTurnPart,
): MessagePart {
  const base = {
    id: (part.id || createPartId()) as PartId,
    messageID,
    sessionID,
    ...(part.blockIndex !== undefined ? { blockIndex: part.blockIndex } : {}),
    ...(part.metadata ? { metadata: part.metadata } : {}),
  };
  if (part.type === "text") {
    return {
      ...base,
      ...(part.time ? { time: part.time } : {}),
      text: part.text,
      type: "text",
    };
  }
  if (part.type === "reasoning") {
    return {
      ...base,
      text: part.text,
      time: part.time,
      type: "reasoning",
    };
  }
  return {
    ...base,
    callID: part.callId,
    state: part.state as never,
    tool: part.tool,
    type: "tool",
  };
}

export { ANTIGRAVITY_CHILD_AGENT_NAME };
