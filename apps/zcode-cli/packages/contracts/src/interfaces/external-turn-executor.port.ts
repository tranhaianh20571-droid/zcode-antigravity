// ============================================================
// External Turn Executor Port
// ============================================================
// 与原生 LLM Loop 平级的 Turn 级外部执行器（例如 Antigravity ACP）。
// Core 只认识这里的最小宿主回调；协议、进程与持久化细节留在 adapters。

import type { PermissionDecision } from "../events/session.events.js";
import type { ModelSelection, ModelUsage } from "../model/index.js";
import type { TodoItem } from "../tools/todo.js";
import type { PermissionUpdate } from "./permission.port.js";
import type { CollaborationMode, RiskLevel } from "./session.port.js";
import type { MessageWithParts, SessionEntryInfo } from "./session-store.port.js";
import type { TraceContext } from "../tracing/tracer.js";
import type { MessageId, SessionId, TurnId } from "./shared.js";

export interface ExternalTurnPartTime {
  start: number;
  end?: number;
}

export interface ExternalTurnPartBase {
  /** 稳定 part 身份；live 事件与冷恢复都用同一个 id。 */
  id: string;
  blockIndex?: number;
  metadata?: Record<string, unknown>;
}

export type ExternalTurnToolState =
  | {
      status: "pending";
      input: Record<string, unknown>;
      raw: string;
    }
  | {
      status: "running";
      input: Record<string, unknown>;
      title?: string;
      metadata?: Record<string, unknown>;
      time: { start: number };
    }
  | {
      status: "completed";
      input: Record<string, unknown>;
      output: string;
      title: string;
      metadata: Record<string, unknown>;
      time: { start: number; end: number };
    }
  | {
      status: "error";
      input: Record<string, unknown>;
      error: string;
      metadata?: Record<string, unknown>;
      time: { start: number; end: number };
    };

export type ExternalTurnPart =
  | (ExternalTurnPartBase & {
      type: "text";
      text: string;
      time?: ExternalTurnPartTime;
    })
  | (ExternalTurnPartBase & {
      type: "reasoning";
      text: string;
      time: ExternalTurnPartTime;
    })
  | (ExternalTurnPartBase & {
      type: "tool";
      callId: string;
      tool: string;
      state: ExternalTurnToolState;
    });

export interface ExternalTurnPermissionRequest {
  requestId?: string;
  toolCallId: string;
  toolName: string;
  input: unknown;
  reason: string;
  riskLevel?: RiskLevel;
  mode?: CollaborationMode;
  suggestedPermissionUpdates?: PermissionUpdate[];
  optionsPolicy?: import("./permission.port.js").PermissionOptionsPolicy;
}

export interface ExternalTurnPermissionDecision {
  decision: PermissionDecision;
  reason?: string;
  modifiedInput?: unknown;
  permissionUpdates?: PermissionUpdate[];
}

export interface ExternalTurnUserInputQuestion {
  header: string;
  question: string;
  options: Array<{
    value: string;
    label: string;
    description?: string;
    preview?: string;
  }>;
  multiSelect?: boolean;
}

export interface ExternalTurnUserInputRequest {
  interactionId?: string;
  toolCallId?: string;
  prompt: string;
  questions: ExternalTurnUserInputQuestion[];
  input?: unknown;
  mode?: CollaborationMode;
}

export interface ExternalTurnUserInputResult {
  action: "accept" | "decline" | "cancel";
  /** 用户答案按问题文本索引。 */
  answers?: Record<string, string>;
  reason?: string;
}

export interface ExternalTurnFileChange {
  path: string;
  beforeContent: string | null;
  afterContent: string | null;
  existedBefore?: boolean;
}

export interface ExternalTurnFileCheckpointRequest {
  toolCallId: string;
  toolName: string;
  files: ExternalTurnFileChange[];
  assistantMessageId?: string;
}

export interface ExternalTurnAssistantMessageCompletion {
  completed?: number;
  finish?: string;
  error?: { name: string; data?: Record<string, unknown> };
  usage?: ModelUsage;
}

/**
 * Core 实现给外部执行器的宿主端口：
 * 所有事件、消息、part、checkpoint 与交互都走 ZCode 规范通道，
 * 保证 Desktop/Web 投影与冷恢复不需要任何特判。
 */
export interface ExternalTurnHost {
  emitEvent(type: import("../events/session.events.js").SessionEventType, payload: unknown): Promise<void>;
  ensureAssistantMessage(): Promise<MessageId>;
  upsertPart(part: ExternalTurnPart): Promise<void>;
  updateTodos(todos: TodoItem[]): Promise<void>;
  requestPermission(request: ExternalTurnPermissionRequest): Promise<ExternalTurnPermissionDecision>;
  requestUserInput(request: ExternalTurnUserInputRequest): Promise<ExternalTurnUserInputResult>;
  recordFileCheckpoint(request: ExternalTurnFileCheckpointRequest): Promise<void>;
  completeAssistantMessage(update?: ExternalTurnAssistantMessageCompletion): Promise<void>;
  /** 读取当前会话规范活动分支消息，供外部执行器按受控预算构建 Handoff。 */
  readCanonicalMessages?(): Promise<MessageWithParts[]>;
  /** 读写会话级持久条目（例如 Antigravity 的 profileId 绑定与 Handoff 索引）。 */
  listSessionEntries?(input: { type?: string }): Promise<SessionEntryInfo[]>;
  saveSessionEntry?(input: SessionEntryInfo): Promise<void>;
}

export interface ExternalTurnExecutionRequest {
  sessionId: SessionId;
  turnId: TurnId;
  userMessageId?: MessageId;
  traceContext: TraceContext;
  selection: ModelSelection;
  input: string;
  workspaceRoot: string;
  workingDirectory: string;
  mode: CollaborationMode;
  planEnabled?: boolean;
  abortSignal: AbortSignal;
  host: ExternalTurnHost;
}

export interface ExternalTurnExecutionResult {
  response: string;
  toolCallCount: number;
  usage?: ModelUsage;
  stopReason?: string;
}

export interface ExternalTurnBindingInvalidationOptions {
  /** 触发作废的 rewind/CDP 分支锚点；绑定同步点早于该点时立即作废。 */
  rewindTargetMessageId?: MessageId;
}

export interface ExternalTurnExecutorPort {
  supportsSelection(selection: ModelSelection): boolean;
  executeTurn(request: ExternalTurnExecutionRequest): Promise<ExternalTurnExecutionResult>;
  /**
   * 编辑/重试、对话撤回、跨引擎压缩或签名损坏时立即作废该会话的外部引擎会话绑定，
   * 下一轮由执行器从 ZCode 规范历史干净重建。
   */
  invalidateSessionBindings?(
    sessionId: SessionId,
    reason: string,
    options?: ExternalTurnBindingInvalidationOptions,
  ): Promise<void>;
  close?(): Promise<void>;
  closeSession?(sessionId: SessionId): Promise<void>;
}
