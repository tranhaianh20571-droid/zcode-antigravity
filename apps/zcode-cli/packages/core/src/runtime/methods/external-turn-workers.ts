// 外部意图层（Antigravity）经 zcode-host MCP 触达 Zeno 唯一 subagentPort 的宿主实现。
// 状态与权限唯一所有者都在 Core：模型目录只读现取、派发审批走 permissionService + permissionBroker
// （与原生 Agent/SendMessage 同一张 workerDispatch 确认卡），启动与续接走 runtime.subagentPort。
import {
  SessionEventType,
  createPartId,
  type ExternalTurnWorkerDispatchInput,
  type ExternalTurnWorkerDispatchResult,
  type ExternalTurnWorkerHost,
  type ExternalTurnWorkerMessageInput,
  type ExternalTurnWorkerMessageResult,
  type ExternalTurnWorkerModelInfo,
  type ExternalTurnWorkerStatusInput,
  type ExternalTurnWorkerStatusItem,
  type ExternalTurnWorkerStatusResult,
  type MessageId,
  type MessagePart,
  type ModelCatalogEntry,
  type ModelSelection,
  type SessionEvent,
  type ToolCallId,
  type TraceContext,
} from "@zcode/contracts";
import { isAntigravityAcpProvider } from "@zcode/shared";
import type { PermissionToolCapability } from "../../permission/service.js";
import type { AgentProfile } from "../../subagent/profile.js";
import { isBuiltInWorkerAgentProfile } from "../../subagent/profile.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { loadExternalProjectRules } from "../helpers/external-permission.js";
import { resolveGenUiOutputDirectory } from "../helpers/gen-ui-output.js";
import { resolveRuntimeSubagentAction } from "../helpers/runtime-tools.js";
import { truncateUtf8Text } from "../helpers/external-wake-prompt.js";
import {
  resolveSubagentChildModelSelection,
  previewSubagentWorkerModel,
} from "../helpers/subagent-selection.js";
import {
  grantRuntimeIntentWorkerDispatch,
  isRuntimeIntentWorkerDispatchAuthorized,
} from "../execution-state.js";

const WORKER_TYPE = "worker";
const AGENT_TOOL_NAME = "Agent";
const SEND_MESSAGE_TOOL_NAME = "SendMessage";

/** zcode_list_worker_models 返回数组的最大 UTF-8 字节预算（目标 1–2 KB，绝不污染 systemPrompt.append）。 */
export const WORKER_MODELS_LIST_MAX_BYTES = 2048;
/** zcode_worker_status 结构化 payload 的目标最大 UTF-8 字节数（外层另有 8 KB 硬顶保护）。 */
export const WORKER_STATUS_TARGET_MAX_BYTES = 6_500;
const MAX_STATUS_WORKERS = 16;
const MAX_STATUS_DESCRIPTION_CHARS = 120;
const MIN_STATUS_REPORT_BYTES = 96;
const STATUS_ID_PREFIX = "zcode_worker_tool_";
const MAX_MODEL_REASONING_LEVELS = 16;

interface TrackedExternalWorker {
  agentId: string;
  role?: string;
  description: string;
  childSessionId?: string;
}

interface ExternalTurnWorkerHostOptions {
  traceContext: TraceContext;
  abortSignal?: AbortSignal;
  events: SessionEvent[];
  ensureAssistantMessage: () => Promise<MessageId>;
}

// 会话级已派发 Worker 索引以 runtime 为弱键共享：外部执行器的 host 每轮重建，若放在闭包里会在下一轮丢失。
const trackedWorkersByRuntime = new WeakMap<
  AgentRuntimeInternal,
  Map<string, TrackedExternalWorker>
>();

function trackedWorkersFor(runtime: AgentRuntimeInternal): Map<string, TrackedExternalWorker> {
  let tracked = trackedWorkersByRuntime.get(runtime);
  if (!tracked) {
    tracked = new Map();
    trackedWorkersByRuntime.set(runtime, tracked);
  }
  return tracked;
}

export function createExternalTurnWorkerHost(
  runtime: AgentRuntimeInternal,
  options: ExternalTurnWorkerHostOptions,
): ExternalTurnWorkerHost {
  const traceContext = options.traceContext;
  const tracked = trackedWorkersFor(runtime);

  const emitEvent = async (
    type: typeof SessionEventType.PermissionRequested | typeof SessionEventType.PermissionResolved,
    payload: Record<string, unknown>,
  ): Promise<void> => {
    const event = runtime.createEvent(type, payload, traceContext);
    await runtime.appendEvent(event, traceContext);
    options.events.push(event);
  };

  const hasRunningWorkers = (): boolean => {
    try {
      const tasks = Object.values(runtime.runtimeTaskRegistry.all());
      return tasks.some(
        (task) =>
          task.type === "local_agent" &&
          task.status === "running" &&
          (tracked.has(task.agentId) ||
            task.agentType === WORKER_TYPE ||
            task.isBackgrounded === true),
      );
    } catch {
      // 读登记表异常时保守按「有在跑 Worker」处理，宁可不回收也不误杀。
      return true;
    }
  };

  const findWorkerProfile = (): AgentProfile | undefined => {
    const profiles = runtime.getAgentDefinitions?.().activeAgents ?? [];
    return (
      profiles.find((candidate) => isBuiltInWorkerAgentProfile(candidate)) ??
      profiles.find((candidate) => candidate.name === WORKER_TYPE)
    );
  };

  const isExternalWorkerModel = (entry: ModelCatalogEntry, selection?: ModelSelection): boolean => {
    if (isAntigravityAcpProvider(entry.providerId, entry.providerApiType)) return true;
    try {
      if (
        runtime.externalTurnExecutor?.supportsSelection(
          selection ?? { providerId: entry.providerId, modelId: entry.modelId },
        ) === true
      ) {
        return true;
      }
    } catch {
      // supportsSelection 探针异常不阻断其它判据。
    }
    return false;
  };

  const listModels = async (): Promise<ExternalTurnWorkerModelInfo[]> => {
    let entries: ModelCatalogEntry[] = [];
    try {
      entries = runtime.modelCatalogPort?.listModels() ?? [];
    } catch {
      entries = [];
    }
    const parentSelection = runtime.getSessionModelSelection();
    let defaultModelKey: string | undefined;
    try {
      const profile = findWorkerProfile() ?? {
        name: WORKER_TYPE,
        source: "built-in",
        description: "",
        systemPrompt: "",
      };
      const { selection } = resolveSubagentChildModelSelection({
        profile,
        ...(parentSelection ? { parentSelection } : {}),
        ...(runtime.modelCatalogPort ? { catalog: runtime.modelCatalogPort } : {}),
      });
      if (
        !isExternalWorkerModel(
          {
            providerId: selection.providerId,
            modelId: selection.modelId,
            reasoningLevels: [],
            current: false,
          },
          selection,
        )
      ) {
        defaultModelKey = `${selection.providerId}/${selection.modelId}`;
      }
    } catch {
      defaultModelKey = undefined;
    }

    const seen = new Set<string>();
    const models: ExternalTurnWorkerModelInfo[] = [];
    for (const entry of entries) {
      if (entry.disabledReason || isExternalWorkerModel(entry)) continue;
      const id = `${entry.providerId}/${entry.modelId}`;
      if (seen.has(id)) continue;
      seen.add(id);
      models.push({
        id,
        name: entry.modelId,
        reasoningLevels: entry.reasoningLevels.slice(0, MAX_MODEL_REASONING_LEVELS),
        isDefaultWorker: id === defaultModelKey,
      });
    }
    models.sort((left, right) => {
      if (left.isDefaultWorker !== right.isDefaultWorker) return left.isDefaultWorker ? -1 : 1;
      return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
    });
    while (
      models.length > 1 &&
      utf8ByteLength(JSON.stringify(models)) > WORKER_MODELS_LIST_MAX_BYTES
    ) {
      models.pop();
    }
    return models;
  };

  const dispatch = async (
    input: ExternalTurnWorkerDispatchInput,
  ): Promise<ExternalTurnWorkerDispatchResult> => {
    const role = input.role.trim();
    if (runtime.getGovernanceMode() !== "intent") {
      return {
        status: "unavailable",
        role,
        message:
          "zcode_worker_dispatch is only available in Intent governance mode. The current session is in Native mode; switch to Intent mode or use native subagents directly.",
      };
    }
    const subagentPort = runtime.subagentPort;
    if (!subagentPort) {
      return {
        status: "unavailable",
        role,
        message:
          "Subagent port is not available for this session, so native Workers cannot be dispatched.",
      };
    }
    const prompt = input.prompt.trim();
    const description = input.description.trim();
    if (!role || !prompt || !description) {
      return {
        status: "invalid_request",
        role,
        message: "role, description and prompt must all be non-empty strings.",
      };
    }

    const agentInput: Record<string, unknown> = {
      subagent_type: WORKER_TYPE,
      description,
      prompt,
      role,
      ...(input.rolePrompt?.trim() ? { role_prompt: input.rolePrompt.trim() } : {}),
      ...(input.acceptanceCriteria?.trim()
        ? { acceptance_criteria: input.acceptanceCriteria.trim() }
        : {}),
      ...(input.model?.trim() ? { model: input.model.trim() } : {}),
      ...(input.reasoningEffort?.trim() ? { reasoning_effort: input.reasoningEffort.trim() } : {}),
    };
    const parentSelection = runtime.getSessionModelSelection();
    const profile = findWorkerProfile();
    // 确认窗之前先用与启动期完全同源的解析链做模型 / antigravity-acp 校验，失败不弹确认卡。
    const preview = previewSubagentWorkerModel({
      agentType: WORKER_TYPE,
      ...(profile ? { profile } : {}),
      ...(input.model?.trim() ? { explicitModel: input.model.trim() } : {}),
      ...(input.reasoningEffort?.trim()
        ? { explicitReasoningEffort: input.reasoningEffort.trim() }
        : {}),
      ...(parentSelection ? { parentSelection } : {}),
      ...(runtime.modelCatalogPort ? { catalog: runtime.modelCatalogPort } : {}),
      ...(runtime.externalTurnExecutor
        ? { externalTurnExecutor: runtime.externalTurnExecutor }
        : {}),
    });
    if (!preview.ok) {
      return {
        status: "invalid_request",
        role,
        message: preview.message.replaceAll("retry Agent with", "retry zcode_worker_dispatch with"),
      };
    }

    const intentAction = resolveRuntimeSubagentAction(runtime, agentInput, AGENT_TOOL_NAME);
    const toolCallId = createExternalWorkerToolCallId();
    const approval = await requestWorkerPermission(runtime, {
      toolName: AGENT_TOOL_NAME,
      toolInput: agentInput,
      toolCallId,
      intentSubagentAction: intentAction?.action ?? "worker_dispatch",
      workerDispatch: intentAction?.workerDispatch,
      traceContext,
      events: options.events,
      ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
      emitEvent,
    });
    if (!approval.allowed) {
      return {
        status: "denied",
        role,
        ...(approval.reason
          ? { message: approval.reason }
          : { message: "User denied the worker dispatch." }),
      };
    }

    const startedAt = Date.now();
    let output: Awaited<ReturnType<SubagentPortLaunch>>;
    try {
      output = await subagentPort.launch(
        {
          sessionId: runtime.sessionId,
          ...(traceContext.turnId ? { turnId: traceContext.turnId } : {}),
          parentToolCallId: toolCallId,
          agentType: WORKER_TYPE,
          description,
          prompt,
          role,
          ...(input.rolePrompt?.trim() ? { rolePrompt: input.rolePrompt.trim() } : {}),
          ...(input.acceptanceCriteria?.trim()
            ? { acceptanceCriteria: input.acceptanceCriteria.trim() }
            : {}),
          ...(input.model?.trim() ? { requestedModel: input.model.trim() } : {}),
          ...(input.reasoningEffort?.trim()
            ? { requestedReasoningEffort: input.reasoningEffort.trim() }
            : {}),
          callerCanReadOutputFile: false,
          workingDirectory: runtime.workingDirectory,
          workspaceRoot: runtime.workspaceRoot,
          trace: traceContext,
          alwaysBackground: true,
        },
        // 不绑外部 turn 的 abortSignal：ACP 主轮结束后后台 Worker 继续独立运行直至完成通知。
      );
    } catch (error) {
      return {
        status: "invalid_request",
        role,
        message: error instanceof Error ? error.message : String(error),
      };
    }

    if (output.status === "async_launched") {
      const record: TrackedExternalWorker = {
        agentId: output.agentId,
        description: output.description,
        role,
        childSessionId: output.childSessionId,
      };
      tracked.set(output.agentId, record);
      await persistLaunchedWorkerToolPart(runtime, options, {
        toolCallId,
        agentInput,
        description,
        agentType: WORKER_TYPE,
        output,
        startedAt,
        traceContext,
      });
      return {
        status: "launched",
        agentId: output.agentId,
        role,
        model: extractWorkerModelRef(
          runtime,
          {
            ...(profile ? { profile } : {}),
            ...(parentSelection ? { parentSelection } : {}),
            ...(input.model ? { model: input.model } : {}),
            ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
          },
          preview.modelLabel,
        ),
      };
    }

    // 防御：未走后台形态时同样可返回 agentId。
    return {
      status: "launched",
      agentId: output.agentId,
      role,
      model: preview.modelLabel,
      message: "Worker finished synchronously.",
    };
  };

  const message = async (
    input: ExternalTurnWorkerMessageInput,
  ): Promise<ExternalTurnWorkerMessageResult> => {
    const agentId = input.agentId.trim();
    const text = input.message.trim();
    if (!agentId || !text) {
      return {
        status: "failed",
        agentId,
        message: "agentId and message must be non-empty strings.",
      };
    }
    const subagentPort = runtime.subagentPort;
    if (!subagentPort?.sendMessage) {
      return {
        status: "unavailable",
        agentId,
        message: "SendMessage channel is not available for this session.",
      };
    }
    const sendInput: Record<string, unknown> = {
      to: agentId,
      message: text,
      ...(input.summary?.trim() ? { summary: input.summary.trim() } : {}),
    };
    const governanceMode = runtime.getGovernanceMode();
    // 与原生 SendMessage 一致：Intent 下可写恢复走 workerDispatch(action:"resume")，只读恢复免确认；
    // Native 下 SendMessage 本身 readOnly/needsApproval=false 免确认，跨模式续接不被互斥拦截。
    const intentAction =
      governanceMode === "intent"
        ? resolveRuntimeSubagentAction(runtime, sendInput, SEND_MESSAGE_TOOL_NAME)
        : undefined;
    const toolCallId = createExternalWorkerToolCallId();
    const approval = await requestWorkerPermission(runtime, {
      toolName: SEND_MESSAGE_TOOL_NAME,
      toolInput: sendInput,
      toolCallId,
      ...(intentAction?.action ? { intentSubagentAction: intentAction.action } : {}),
      ...(intentAction?.workerDispatch ? { workerDispatch: intentAction.workerDispatch } : {}),
      traceContext,
      events: options.events,
      ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
      emitEvent,
    });
    if (!approval.allowed) {
      return {
        status: "denied",
        agentId,
        message: approval.reason ?? "User denied resuming the worker.",
      };
    }

    try {
      const result = await subagentPort.sendMessage({
        sessionId: runtime.sessionId,
        ...(traceContext.turnId ? { turnId: traceContext.turnId } : {}),
        parentToolCallId: toolCallId,
        to: agentId,
        message: text,
        ...(input.summary?.trim() ? { summary: input.summary.trim() } : {}),
        workingDirectory: runtime.workingDirectory,
        workspaceRoot: runtime.workspaceRoot,
        trace: traceContext,
      });
      if (result.status === "success") {
        tracked.set(
          agentId,
          tracked.get(agentId) ?? { agentId, description: input.summary ?? agentId },
        );
        return {
          status: "sent",
          agentId,
          ...(result.delivery ? { delivery: result.delivery } : {}),
          ...(result.message ? { message: result.message } : {}),
        };
      }
      return {
        status: "failed",
        agentId,
        message: result.error ?? result.message ?? "Failed to send message to worker.",
      };
    } catch (error) {
      return {
        status: "failed",
        agentId,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  };

  const status = async (
    input: ExternalTurnWorkerStatusInput,
  ): Promise<ExternalTurnWorkerStatusResult> => {
    const requestedAgentId = input.agentId?.trim();
    const allTasks = Object.values(runtime.runtimeTaskRegistry.all());
    const ids = new Set<string>();
    if (requestedAgentId) {
      ids.add(requestedAgentId);
    } else {
      for (const id of tracked.keys()) ids.add(id);
      for (const task of allTasks) {
        if (task.type === "local_agent" && task.agentType === WORKER_TYPE) ids.add(task.agentId);
      }
    }

    const items: ExternalTurnWorkerStatusItem[] = [];
    for (const agentId of ids) {
      const task =
        (await runtime.subagentPort?.getTask?.(agentId)) ??
        runtime.runtimeTaskRegistry.get(agentId);
      const meta = tracked.get(agentId);
      if (!task) {
        if (requestedAgentId) {
          items.push({
            agentId,
            description: meta?.description ?? "Unknown worker",
            status: "not_found",
          });
        }
        continue;
      }
      items.push(buildWorkerStatusItem(task, meta));
    }
    items.sort((left, right) => (right.startedAt ?? 0) - (left.startedAt ?? 0));

    const total = items.length;
    const limited = items.slice(0, MAX_STATUS_WORKERS);
    let truncated = total > limited.length;
    // 按 UTF-8 字节逐级收紧单条 report 预算，保证返回的始终是结构化 JSON 且总字节远低于 8 KB 硬顶。
    let perReportBudget = Math.max(
      MIN_STATUS_REPORT_BYTES,
      Math.floor(4_800 / Math.max(1, limited.length)),
    );
    while (true) {
      const projected = limited.map((item) => boundStatusItem(item, perReportBudget));
      if (
        utf8ByteLength(JSON.stringify({ workers: projected, total, truncated })) <=
          WORKER_STATUS_TARGET_MAX_BYTES ||
        perReportBudget <= MIN_STATUS_REPORT_BYTES
      ) {
        return { workers: projected, total, truncated };
      }
      perReportBudget = Math.max(MIN_STATUS_REPORT_BYTES, Math.floor(perReportBudget / 2));
    }
  };

  return { dispatch, hasRunningWorkers, listModels, message, status };
}

type SubagentPortLaunch = NonNullable<import("@zcode/contracts").SubagentPort["launch"]>;
type LaunchedBackgroundOutput = Extract<
  Awaited<ReturnType<SubagentPortLaunch>>,
  { status: "async_launched" }
>;

function extractWorkerModelRef(
  runtime: AgentRuntimeInternal,
  input: {
    profile?: AgentProfile;
    parentSelection?: ModelSelection;
    model?: string;
    reasoningEffort?: string;
  },
  fallbackLabel: string,
): string {
  try {
    const profile = input.profile ?? {
      name: WORKER_TYPE,
      source: "built-in" as const,
      description: "",
      systemPrompt: "",
    };
    const { selection } = resolveSubagentChildModelSelection({
      profile,
      ...(input.parentSelection ? { parentSelection: input.parentSelection } : {}),
      ...(input.model?.trim() ? { explicitModel: input.model.trim() } : {}),
      ...(input.reasoningEffort?.trim()
        ? { explicitReasoningEffort: input.reasoningEffort.trim() }
        : {}),
      ...(runtime.modelCatalogPort ? { catalog: runtime.modelCatalogPort } : {}),
    });
    return `${selection.providerId}/${selection.modelId}`;
  } catch {
    return fallbackLabel;
  }
}

async function persistLaunchedWorkerToolPart(
  runtime: AgentRuntimeInternal,
  options: ExternalTurnWorkerHostOptions,
  input: {
    toolCallId: string;
    agentInput: Record<string, unknown>;
    description: string;
    agentType: string;
    output: LaunchedBackgroundOutput;
    startedAt: number;
    traceContext: TraceContext;
  },
): Promise<void> {
  try {
    const messageID = await options.ensureAssistantMessage();
    const facts = {
      agentId: input.output.agentId,
      childSessionId: input.output.childSessionId,
      outputFile: input.output.outputFile,
      background: true as const,
      agentType: input.agentType,
      description: input.description,
    };
    // 与原生后台 Agent 工具结算后的 part 同形：subagent-session-query 据此把该 Worker 纳入侧边栏目录、
    // 1 跳纠偏与冷恢复索引（只收 tool:"Agent"/"Task" 且 part.metadata 带结构化事实的 part）。
    const part: MessagePart = {
      id: createPartId(),
      sessionID: runtime.sessionId,
      messageID,
      type: "tool",
      callID: input.toolCallId as ToolCallId,
      tool: AGENT_TOOL_NAME,
      metadata: facts,
      state: {
        status: "completed",
        input: input.agentInput,
        output: JSON.stringify(input.output),
        title: input.description,
        metadata: facts,
        time: { start: input.startedAt, end: Date.now() },
      },
    };
    await runtime.persistPart(part, input.traceContext);
  } catch (error) {
    runtime.logger?.warn("Failed to persist zcode-host worker dispatch part for side pane", {
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "external_turn.worker.part_persist_failed",
      module: "core.runtime",
      sessionId: String(runtime.sessionId),
    });
  }
}

function buildWorkerStatusItem(
  task: {
    agentId: string;
    agentType: string;
    description: string;
    status: string;
    parked?: boolean;
    startedAt?: Date;
    completedAt?: Date;
    error?: string;
    output?: unknown;
  },
  meta?: TrackedExternalWorker,
): ExternalTurnWorkerStatusItem {
  const report = readTaskReportText(task.output);
  return {
    agentId: task.agentId,
    description: task.description,
    agentType: task.agentType,
    status: task.parked ? "parked" : task.status,
    ...(meta?.role ? { role: meta.role } : {}),
    ...(task.startedAt instanceof Date ? { startedAt: task.startedAt.getTime() } : {}),
    ...(task.completedAt instanceof Date ? { completedAt: task.completedAt.getTime() } : {}),
    ...(report ? { report } : {}),
    ...(task.error ? { error: task.error } : {}),
  };
}

function readTaskReportText(output: unknown): string | undefined {
  if (!output || typeof output !== "object") return undefined;
  const content = (output as { content?: unknown }).content;
  if (Array.isArray(content)) {
    const text = content
      .map((block) =>
        block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string"
          ? (block as { text: string }).text
          : "",
      )
      .filter(Boolean)
      .join("\n");
    return text.trim() || undefined;
  }
  const result = (output as { result?: unknown }).result;
  return typeof result === "string" && result.trim() ? result : undefined;
}

function boundStatusItem(
  item: ExternalTurnWorkerStatusItem,
  maxReportBytes: number,
): ExternalTurnWorkerStatusItem {
  const { report: rawReport, ...rest } = item;
  const report = rawReport ? truncateUtf8Text(rawReport, maxReportBytes) : undefined;
  return {
    ...rest,
    description: item.description.slice(0, MAX_STATUS_DESCRIPTION_CHARS),
    ...(report ? { report } : {}),
  };
}

function createExternalWorkerToolCallId(): string {
  return `${STATUS_ID_PREFIX}${crypto.randomUUID()}`;
}

function utf8ByteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

async function requestWorkerPermission(
  runtime: AgentRuntimeInternal,
  input: {
    toolName: string;
    toolInput: Record<string, unknown>;
    toolCallId: string;
    intentSubagentAction?: "read_only_ok" | "worker_dispatch";
    workerDispatch?: import("@zcode/shared/zcode-protocol-v4").PermissionWorkerDispatchContext;
    traceContext: TraceContext;
    events: SessionEvent[];
    abortSignal?: AbortSignal;
    emitEvent: (
      type:
        | typeof SessionEventType.PermissionRequested
        | typeof SessionEventType.PermissionResolved,
      payload: Record<string, unknown>,
    ) => Promise<void>;
  },
): Promise<{ allowed: boolean; reason?: string }> {
  const mode = runtime.getMode();
  const governanceMode = runtime.getGovernanceMode();
  const permissionContext = {
    toolName: input.toolName,
    input: input.toolInput,
    riskLevel: "low" as const,
    mode,
    governanceMode,
    planEnabled: governanceMode === "intent" || runtime.getPlanEnabled(),
    workingDirectory: runtime.workingDirectory,
    workspaceRoot: runtime.workspaceRoot,
    experimentsDirectory: runtime.experimentsDirectory,
    genUiOutputDirectory: resolveGenUiOutputDirectory(runtime),
    intentWorkerDispatchAuthorized: isRuntimeIntentWorkerDispatchAuthorized(runtime),
    runtimeScope: "main" as const,
  };
  const entry = runtime.registry.get(input.toolName);
  const metadata = entry?.metadata;
  const capability: PermissionToolCapability = {
    readOnly: metadata?.readOnly ?? true,
    destructive: metadata?.destructive ?? false,
    sideEffectScope: metadata?.sideEffectScope ?? "session",
    riskLevel: metadata?.riskLevel ?? "low",
    needsApproval: metadata?.needsApproval ?? false,
    ...(entry?.permission ? { permission: entry.permission } : {}),
    ...(input.intentSubagentAction ? { intentSubagentAction: input.intentSubagentAction } : {}),
    ...(input.workerDispatch ? { workerDispatch: input.workerDispatch } : {}),
  };
  const projectRules = await loadExternalProjectRules(runtime);
  const decision = runtime.permissionService.checkPermission(
    permissionContext,
    capability,
    projectRules,
  );
  if (decision.decision === "deny") {
    return { allowed: false, reason: decision.reason ?? "Denied by permission rules." };
  }
  if (decision.decision === "allow") {
    return { allowed: true };
  }

  const requestId = `perm_${input.toolCallId}`;
  const toolCallId = input.toolCallId as ToolCallId;
  const approvalMode = decision.approvalMode ?? "user-once";
  const optionsPolicy = decision.optionsPolicy ?? "no-always-allow";
  const resolvedWorkerDispatch = decision.workerDispatch ?? input.workerDispatch;
  const brokerRequest = {
    approvalMode,
    ...(optionsPolicy ? { optionsPolicy } : {}),
    ...(decision.reasonCode ? { reasonCode: decision.reasonCode } : {}),
    ...(resolvedWorkerDispatch ? { workerDispatch: resolvedWorkerDispatch } : {}),
    input: input.toolInput,
    mode,
    requestId,
    requestedAt: new Date(),
    reason: decision.reason ?? "Worker action requires approval",
    riskLevel: decision.riskLevel,
    ruleId: decision.ruleId,
    sessionId: runtime.sessionId,
    toolCallId,
    toolName: input.toolName,
    traceId: input.traceContext.traceId,
    ...(input.traceContext.turnId ? { turnId: input.traceContext.turnId } : {}),
    ...(decision.sideEffectScope ? { sideEffectScope: decision.sideEffectScope } : {}),
    suggestedPermissionUpdates: [],
  };

  const controller = new AbortController();
  const abortSignal = input.abortSignal;
  const onAbort = () => controller.abort(abortSignal?.reason);
  if (abortSignal) {
    if (abortSignal.aborted) controller.abort(abortSignal.reason);
    else abortSignal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    const resultPromise = runtime.permissionBroker.requestPermission(brokerRequest, {
      signal: controller.signal,
      ...(runtime.config.permissionTimeoutMs !== undefined
        ? { timeoutMs: runtime.config.permissionTimeoutMs }
        : {}),
    });
    if (resultPromise.registered) await resultPromise.registered;
    await input.emitEvent(SessionEventType.PermissionRequested, {
      requestId,
      toolCallId,
      toolName: input.toolName,
      riskLevel: decision.riskLevel,
      reason: brokerRequest.reason,
      input: input.toolInput,
      suggestedPermissionUpdates: [],
      ...(brokerRequest.approvalMode ? { approvalMode: brokerRequest.approvalMode } : {}),
      ...(brokerRequest.optionsPolicy ? { optionsPolicy: brokerRequest.optionsPolicy } : {}),
      ruleId: brokerRequest.ruleId,
      ...(brokerRequest.reasonCode ? { reasonCode: brokerRequest.reasonCode } : {}),
      ...(brokerRequest.workerDispatch ? { workerDispatch: brokerRequest.workerDispatch } : {}),
    });
    const result = await resultPromise;
    await input.emitEvent(SessionEventType.PermissionResolved, {
      requestId,
      toolCallId,
      decision: result.decision,
      ...(result.reason ? { reason: result.reason } : {}),
    });
    const allowed = result.decision === "allow" || result.decision === "modify";
    // 用户点了「批准并允许本轮后续派发」（allowTurn）：broker 合成 grantTurnWorkerDispatch，
    // 只写 Core runtime 的单轮内存布尔（轮末/中止/切模式清零），绝不携带 permissionUpdates。
    if (allowed && result.grantTurnWorkerDispatch === true) {
      grantRuntimeIntentWorkerDispatch(runtime);
    }
    return {
      allowed,
      ...(result.reason ? { reason: result.reason } : {}),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await input
      .emitEvent(SessionEventType.PermissionResolved, {
        requestId,
        toolCallId,
        decision: "deny",
        reason: message,
      })
      .catch(() => undefined);
    return { allowed: false, reason: message };
  } finally {
    abortSignal?.removeEventListener("abort", onAbort);
  }
}
