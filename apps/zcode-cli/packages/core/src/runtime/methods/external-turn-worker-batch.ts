// 多 Worker 批量派发（zcode_worker_dispatch workers: [...]）Core 实现：
// 弹卡前全量预检 → 单张合并确认卡（workerDispatch.items）→ Promise.allSettled 真正并行启动。
// 规则与生命周期见 docs/specs/intent-worker-separation-and-antigravity-orchestration.md §2.3.3。
import type {
  ExternalTurnWorkerBatchDispatchInput,
  ExternalTurnWorkerBatchDispatchItemResult,
  ExternalTurnWorkerBatchDispatchResult,
  ExternalTurnWorkerDispatchInput,
  ModelSelection,
} from "@zcode/contracts";
import type { PermissionWorkerDispatchContext } from "@zcode/shared/zcode-protocol-v4";
import { isBuiltInWorkerAgentProfile } from "../../subagent/profile.js";
import type { AgentProfile } from "../../subagent/profile.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { resolveRuntimeSubagentAction } from "../helpers/runtime-tools.js";
import { previewSubagentWorkerModel } from "../helpers/subagent-selection.js";
import {
  AGENT_TOOL_NAME,
  WORKER_TYPE,
  createExternalWorkerToolCallId,
  extractWorkerModelRef,
  persistLaunchedWorkerToolPart,
  requestWorkerPermission,
  trackedWorkersFor,
  type EmitExternalWorkerEvent,
  type ExternalTurnWorkerHostOptions,
} from "./external-turn-worker-shared.js";

const MAX_BATCH_WORKERS = 16;

type WorkerDispatchItemContext = NonNullable<PermissionWorkerDispatchContext["items"]>[number];

interface PreparedBatchWorker {
  input: ExternalTurnWorkerDispatchInput;
  role: string;
  description: string;
  prompt: string;
  agentInput: Record<string, unknown>;
  modelLabel: string;
  contextItem: WorkerDispatchItemContext;
}

function findWorkerProfile(runtime: AgentRuntimeInternal): AgentProfile | undefined {
  const profiles = runtime.getAgentDefinitions?.().activeAgents ?? [];
  return (
    profiles.find((candidate) => isBuiltInWorkerAgentProfile(candidate)) ??
    profiles.find((candidate) => candidate.name === WORKER_TYPE)
  );
}

function formatPreflightMessage(message: string): string {
  // 与单条 dispatch 同源：Antigravity 意图层只有 zcode_list_worker_models，没有原生 ListModels。
  const normalized = message
    .replaceAll("retry Agent with", "retry zcode_worker_dispatch with")
    .replaceAll("call ListModels", "call zcode_list_worker_models");
  // 批量整体拒绝时统一附模型发现工具指引（专属 antigravity 拒绝模板本身不带 zcode_list_worker_models）。
  return normalized.includes("zcode_list_worker_models")
    ? normalized
    : `${normalized} Run zcode_list_worker_models to discover available native Worker models.`;
}

function buildAgentInput(
  item: ExternalTurnWorkerDispatchInput,
  role: string,
  description: string,
  prompt: string,
): Record<string, unknown> {
  return {
    subagent_type: WORKER_TYPE,
    description,
    prompt,
    role,
    ...(item.rolePrompt?.trim() ? { role_prompt: item.rolePrompt.trim() } : {}),
    ...(item.acceptanceCriteria?.trim()
      ? { acceptance_criteria: item.acceptanceCriteria.trim() }
      : {}),
    ...(item.model?.trim() ? { model: item.model.trim() } : {}),
    ...(item.reasoningEffort?.trim() ? { reasoning_effort: item.reasoningEffort.trim() } : {}),
  };
}

/**
 * 批量派发主入口（由 createExternalTurnWorkerHost 绑定到 runtime 与本轮 trace/events）：
 * - 任一条目预检失败（模型不存在 / antigravity-acp / 缺字段）都在弹卡前返回 invalid_request，零弹窗零启动；
 * - 批准一次后全部 Worker 并行启动，各自独立 parentToolCallId、tracked 记录与 Agent part。
 */
export function createExternalWorkerBatchDispatch(
  runtime: AgentRuntimeInternal,
  options: ExternalTurnWorkerHostOptions,
  emitEvent: EmitExternalWorkerEvent,
): (input: ExternalTurnWorkerBatchDispatchInput) => Promise<ExternalTurnWorkerBatchDispatchResult> {
  const traceContext = options.traceContext;
  const tracked = trackedWorkersFor(runtime);

  return async (
    input: ExternalTurnWorkerBatchDispatchInput,
  ): Promise<ExternalTurnWorkerBatchDispatchResult> => {
    if (runtime.getGovernanceMode() !== "intent") {
      return {
        status: "unavailable",
        message:
          "zcode_worker_dispatch is only available in Intent governance mode. The current session is in Native mode; switch to Intent mode or use native subagents directly.",
      };
    }
    const subagentPort = runtime.subagentPort;
    if (!subagentPort) {
      return {
        status: "unavailable",
        message:
          "Subagent port is not available for this session, so native Workers cannot be dispatched.",
      };
    }
    const list = Array.isArray(input.workers) ? input.workers : [];
    if (list.length === 0 || list.length > MAX_BATCH_WORKERS) {
      return {
        status: "invalid_request",
        message: `workers must contain between 1 and ${MAX_BATCH_WORKERS} items (got ${list.length}).`,
      };
    }

    const profile = findWorkerProfile(runtime);
    const parentSelection: ModelSelection | undefined = runtime.getSessionModelSelection();
    const prepared: PreparedBatchWorker[] = [];

    // 确认弹窗前全量预检：任一项非法即整体拒绝，绝不出现「弹了一半卡」或「启动了半个批次」。
    for (let index = 0; index < list.length; index++) {
      const item = list[index]!;
      const role = item.role?.trim() ?? "";
      const description = item.description?.trim() ?? "";
      const prompt = item.prompt?.trim() ?? "";
      const label = `Worker #${index + 1} (${role || "unnamed"})`;
      if (!role || !description || !prompt) {
        return {
          status: "invalid_request",
          message: `${label}: role, description and prompt must all be non-empty strings.`,
        };
      }

      const preview = previewSubagentWorkerModel({
        agentType: WORKER_TYPE,
        ...(profile ? { profile } : {}),
        ...(item.model?.trim() ? { explicitModel: item.model.trim() } : {}),
        ...(item.reasoningEffort?.trim()
          ? { explicitReasoningEffort: item.reasoningEffort.trim() }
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
          message: `${label}: ${formatPreflightMessage(preview.message)}`,
        };
      }

      const agentInput = buildAgentInput(item, role, description, prompt);
      const intentAction = resolveRuntimeSubagentAction(runtime, agentInput, AGENT_TOOL_NAME);
      const context = intentAction?.workerDispatch;
      const mode = runtime.getMode();
      const fallbackMode = mode === "guarded" || mode === "yolo" ? mode : "build";
      const resolvedModelLabel = context?.resolvedModelLabel ?? preview.modelLabel;
      const contextItem: WorkerDispatchItemContext = {
        agentType: context?.agentType ?? WORKER_TYPE,
        role: context?.role ?? role,
        ...(resolvedModelLabel ? { resolvedModelLabel } : {}),
        description: context?.description ?? description,
        prompt: context?.prompt ?? prompt,
        effectivePermissionMode: context?.effectivePermissionMode ?? fallbackMode,
        permissionSource: context?.permissionSource ?? "settings",
      };
      prepared.push({
        input: item,
        role,
        description,
        prompt,
        agentInput,
        modelLabel: preview.modelLabel,
        contextItem,
      });
    }

    const firstItem = prepared[0]!.contextItem;
    const mergedWorkerDispatch: PermissionWorkerDispatchContext = {
      action: "dispatch",
      agentType: WORKER_TYPE,
      effectivePermissionMode: firstItem.effectivePermissionMode,
      permissionSource: firstItem.permissionSource,
      items: prepared.map((entry) => entry.contextItem),
    };

    // 权限弹卡用独立 toolCallId；每个实际启动的 Worker 另有自己的 parentToolCallId（见 launchOne）。
    const approval = await requestWorkerPermission(runtime, {
      toolName: AGENT_TOOL_NAME,
      toolInput: {
        subagent_type: WORKER_TYPE,
        description: `Batch dispatch ${prepared.length} workers`,
        workers: prepared.map((entry) => entry.agentInput),
      },
      toolCallId: createExternalWorkerToolCallId(),
      intentSubagentAction: "worker_dispatch",
      workerDispatch: mergedWorkerDispatch,
      traceContext,
      events: options.events,
      ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
      emitEvent,
    });
    if (!approval.allowed) {
      return {
        status: "denied",
        message: approval.reason ?? "User denied the worker dispatch.",
      };
    }

    const launchOne = async (
      entry: PreparedBatchWorker,
    ): Promise<ExternalTurnWorkerBatchDispatchItemResult> => {
      const toolCallId = createExternalWorkerToolCallId();
      const startedAt = Date.now();
      const item = entry.input;
      // 与单条 dispatch 一致：不把外部 turn 的 abortSignal 绑给后台 Worker，ACP 主轮结束后 Worker 继续独立运行。
      const output = await subagentPort.launch({
        sessionId: runtime.sessionId,
        ...(traceContext.turnId ? { turnId: traceContext.turnId } : {}),
        parentToolCallId: toolCallId,
        agentType: WORKER_TYPE,
        description: entry.description,
        prompt: entry.prompt,
        role: entry.role,
        ...(item.rolePrompt?.trim() ? { rolePrompt: item.rolePrompt.trim() } : {}),
        ...(item.acceptanceCriteria?.trim()
          ? { acceptanceCriteria: item.acceptanceCriteria.trim() }
          : {}),
        ...(item.model?.trim() ? { requestedModel: item.model.trim() } : {}),
        ...(item.reasoningEffort?.trim()
          ? { requestedReasoningEffort: item.reasoningEffort.trim() }
          : {}),
        callerCanReadOutputFile: false,
        workingDirectory: runtime.workingDirectory,
        workspaceRoot: runtime.workspaceRoot,
        trace: traceContext,
        alwaysBackground: true,
      });

      if (output.status === "async_launched") {
        tracked.set(output.agentId, {
          agentId: output.agentId,
          description: output.description,
          role: entry.role,
          childSessionId: output.childSessionId,
        });
        await persistLaunchedWorkerToolPart(runtime, options, {
          toolCallId,
          agentInput: entry.agentInput,
          description: entry.description,
          agentType: WORKER_TYPE,
          output,
          startedAt,
          traceContext,
        });
        return {
          agentId: output.agentId,
          role: entry.role,
          model: extractWorkerModelRef(
            runtime,
            {
              ...(profile ? { profile } : {}),
              ...(parentSelection ? { parentSelection } : {}),
              ...(item.model ? { model: item.model } : {}),
              ...(item.reasoningEffort ? { reasoningEffort: item.reasoningEffort } : {}),
            },
            entry.modelLabel,
          ),
          status: "launched",
        };
      }

      // 防御：未走后台形态时同样返回 agentId。
      return {
        agentId: output.agentId,
        role: entry.role,
        model: entry.modelLabel,
        status: "launched",
      };
    };

    const settled = await Promise.allSettled(prepared.map((entry) => launchOne(entry)));
    const workers: ExternalTurnWorkerBatchDispatchItemResult[] = settled.map((outcome, index) =>
      outcome.status === "fulfilled"
        ? outcome.value
        : {
            role: prepared[index]!.role,
            status: "failed",
            message:
              outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason),
          },
    );
    return { status: "launched", workers };
  };
}
