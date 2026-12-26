// 外部意图层（Antigravity）经 zcode-host MCP 触达 Zeno 唯一 subagentPort 的宿主实现。
// 状态与权限唯一所有者都在 Core：模型目录只读现取、派发审批走 permissionService + permissionBroker
// （与原生 Agent/SendMessage 同一张 workerDispatch 确认卡），启动与续接走 runtime.subagentPort。
import {
  SessionEventType,
  type ExternalTurnWorkerDispatchInput,
  type ExternalTurnWorkerDispatchResult,
  type ExternalTurnWorkerHost,
  type ExternalTurnWorkerMessageInput,
  type ExternalTurnWorkerMessageResult,
  type ExternalTurnWorkerModelInfo,
  type ExternalTurnWorkerStatusInput,
  type ExternalTurnWorkerStatusItem,
  type ExternalTurnWorkerStatusResult,
  type ExternalTurnWorkerWorktreeInput,
  type ModelCatalogEntry,
  type ModelSelection,
  type SubagentPort,
} from "@zcode/contracts";
import { isAntigravityAcpProvider } from "@zcode/shared";
import type { AgentProfile } from "../../subagent/profile.js";
import { isBuiltInWorkerAgentProfile } from "../../subagent/profile.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { resolveRuntimeSubagentAction } from "../helpers/runtime-tools.js";
import { truncateUtf8Text } from "../helpers/external-wake-prompt.js";
import {
  resolveSubagentChildModelSelection,
  previewSubagentWorkerModel,
} from "../helpers/subagent-selection.js";
import {
  AGENT_TOOL_NAME,
  SEND_MESSAGE_TOOL_NAME,
  WORKER_TYPE,
  createExternalWorkerToolCallId,
  extractWorkerModelRef,
  persistLaunchedWorkerToolPart,
  requestWorkerPermission,
  trackedWorkersFor,
  type ExternalTurnWorkerHostOptions,
  type TrackedExternalWorker,
} from "./external-turn-worker-shared.js";
import { createExternalWorkerBatchDispatch } from "./external-turn-worker-batch.js";

export type { ExternalTurnWorkerHostOptions } from "./external-turn-worker-shared.js";

/** zcode_list_worker_models 返回数组的最大 UTF-8 字节预算（目标 1–2 KB，绝不污染 systemPrompt.append）。 */
export const WORKER_MODELS_LIST_MAX_BYTES = 2048;
/** zcode_worker_status 结构化 payload 的目标最大 UTF-8 字节数（外层另有 8 KB 硬顶保护）。 */
export const WORKER_STATUS_TARGET_MAX_BYTES = 6_500;
const MAX_STATUS_WORKERS = 16;
const MAX_STATUS_DESCRIPTION_CHARS = 120;
const MIN_STATUS_REPORT_BYTES = 96;
const MAX_MODEL_REASONING_LEVELS = 16;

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
    if (input.readOnly === true && input.isolation !== undefined) {
      return {
        status: "invalid_request",
        role,
        message: "read_only cannot be combined with isolation: 'worktree'.",
      };
    }
    if (input.isolation === "worktree" && !runtime.workerWorktreePort) {
      return {
        status: "invalid_request",
        role,
        message:
          "isolation: 'worktree' is not supported because the current Host does not provide managed Worker worktrees (unsupported-host). Nothing was dispatched to the shared directory.",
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
      ...(input.readOnly === true ? { read_only: true } : {}),
      ...(input.isolation === "worktree" ? { isolation: "worktree" } : {}),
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
        // Antigravity 意图层只有 zcode-host 的 zcode_list_worker_models，没有原生 ListModels 工具；
        // 预检失败文案必须把模型发现指引指向真实可调用的工具，避免模型去调不存在的 ListModels。
        message: preview.message
          .replaceAll("retry Agent with", "retry zcode_worker_dispatch with")
          .replaceAll("call ListModels", "call zcode_list_worker_models"),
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
    let output: Awaited<ReturnType<NonNullable<SubagentPort["launch"]>>>;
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
          ...(input.readOnly === true ? { readOnly: true } : {}),
          ...(input.isolation === "worktree" ? { isolation: "worktree" as const } : {}),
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

  const dispatchBatch = createExternalWorkerBatchDispatch(runtime, options, emitEvent);

  const worktree = async (
    input: ExternalTurnWorkerWorktreeInput,
  ): Promise<Record<string, unknown>> => {
    const port = runtime.workerWorktreePort;
    if (!port) {
      return {
        status: "unavailable",
        message: "Worker worktree management is not available on this Host.",
      };
    }
    const task = runtime.runtimeTaskRegistry.get(input.agentId);
    const bindingExecutionId = task?.worktreeExecutionId ?? task?.executionId;
    if (
      !task ||
      task.type !== "local_agent" ||
      task.isolation !== "worktree" ||
      !bindingExecutionId ||
      (task.parentSessionId !== undefined &&
        String(task.parentSessionId) !== String(runtime.sessionId))
    ) {
      return {
        status: "invalid_request",
        message: `Worker ${input.agentId} is not an isolated Worker registered in this session.`,
      };
    }
    const base = { agentId: input.agentId, executionId: bindingExecutionId };
    const markDisposed = () => {
      runtime.runtimeTaskRegistry.update(input.agentId, (current) =>
        current.isolation === "worktree" ? { ...current, worktreeDisposed: true } : current,
      );
    };
    try {
      if (input.action === "diff") {
        const result = await port.inspect({
          ...base,
          ...(input.includePatch !== undefined ? { includePatch: input.includePatch } : {}),
          ...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {}),
        });
        return { ...result };
      }
      if (input.action === "merge") {
        const result = await port.merge({
          ...base,
          // 调用方在超时/断线重试时可传同一 operationId；未传时按本次调用生成新操作。
          operationId:
            input.operationId?.trim() || `zcode_worker_worktree_${crypto.randomUUID()}`,
          ...(input.commitMode ? { commitMode: input.commitMode } : {}),
          ...(input.commitMessage ? { commitMessage: input.commitMessage } : {}),
          ...(input.userAuthorizedRework !== undefined
            ? { userAuthorizedRework: input.userAuthorizedRework }
            : {}),
        });
        if (result.status === "merged") markDisposed();
        return { ...result };
      }
      const result = await port.discard({
        ...base,
        operationId:
          input.operationId?.trim() || `zcode_worker_worktree_${crypto.randomUUID()}`,
      });
      if (result.status !== "busy") markDisposed();
      return { ...result };
    } catch (error) {
      return {
        status: "failed",
        message: error instanceof Error ? error.message : String(error),
      };
    }
  };

  return { dispatch, dispatchBatch, hasRunningWorkers, listModels, message, status, worktree };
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

function utf8ByteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}
