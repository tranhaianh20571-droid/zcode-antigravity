// zcode-host Eager MCP 的 4 个固定 Intent Worker 桥接工具（票 02）。
// 只做参数校验、静态 schema 与有界序列化；派发审批、Worker 生命周期与模型目录唯一所有者是 Zeno Core。
// schema 在模块加载时构造一次并冻结引用，绝不随治理模式或模型列表变化改写，保护 agy 云端 Prompt Cache。
import { isAntigravityAcpProvider } from "@zcode/shared";
import type { ExternalTurnWorkerModelInfo, ExternalTurnWorkerStatusResult } from "@zcode/contracts";
import {
  MAX_TOOL_TEXT_BYTES,
  ZCODE_HOST_WORKER_MODELS_MAX_BYTES,
  asRecord,
  readTrimmedString,
  requireString,
  utf8ByteLength,
  type ToolCallResult,
  type ToolDefinition,
  type ZcodeHostRuntimeContext,
} from "./zcode-host-mcp-shared.js";

const DISPATCH_INPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    role: {
      type: "string",
      minLength: 1,
      description:
        "Short role label in the user's conversation language (shown in the single Worker dispatch confirmation card).",
    },
    role_prompt: {
      type: "string",
      description:
        "Optional 2-5 sentence expert identity perspective, focus areas, and methodology for this worker.",
    },
    description: {
      type: "string",
      minLength: 1,
      description: "Short 3-5 word task summary shown to the user.",
    },
    prompt: {
      type: "string",
      minLength: 1,
      description: "Complete, self-contained task instructions for the worker.",
    },
    acceptance_criteria: {
      type: "string",
      description: "Optional definition of done and acceptance checks for the worker report.",
    },
    model: {
      type: "string",
      description:
        "Native model reference from zcode_list_worker_models (providerId/modelId). Pass ONLY when the user explicitly named a model; omit otherwise. Antigravity models are rejected.",
    },
    reasoning_effort: {
      type: "string",
      description:
        "Reasoning effort level. Pass ONLY when the user explicitly named one; omit otherwise.",
    },
  },
  required: ["role", "description", "prompt"],
  additionalProperties: false,
};

const MESSAGE_INPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    agentId: {
      type: "string",
      minLength: 1,
      description: "The agentId returned by zcode_worker_dispatch.",
    },
    message: {
      type: "string",
      minLength: 1,
      description: "Instruction or follow-up message delivered to the worker.",
    },
    summary: {
      type: "string",
      description: "Optional 5-10 word summary for UI preview.",
    },
  },
  required: ["agentId", "message"],
  additionalProperties: false,
};

const STATUS_INPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    agentId: {
      type: "string",
      description: "Worker agentId to inspect. Omit to list workers dispatched in this session.",
    },
  },
  additionalProperties: false,
};

const LIST_MODELS_INPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {},
  additionalProperties: false,
};

export function buildZcodeHostWorkerTools(context: ZcodeHostRuntimeContext): ToolDefinition[] {
  const resolveHost = () => context.getWorkerHost?.();

  const listModels: ToolDefinition = {
    name: "zcode_list_worker_models",
    description:
      "List native API models available to run Zeno execution workers (Antigravity ACP models are excluded). Read-only, no approval prompt. Call only when the user explicitly names or asks to choose a model; pass the chosen id as `model` to zcode_worker_dispatch.",
    inputSchema: LIST_MODELS_INPUT_SCHEMA,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    async execute(): Promise<ToolCallResult> {
      const host = resolveHost();
      const raw = host ? await host.listModels() : [];
      return { payload: boundWorkerModelsList(raw) };
    },
  };

  const dispatchWorker: ToolDefinition = {
    name: "zcode_worker_dispatch",
    description:
      "Dispatch a Zeno native execution worker in Intent mode to modify project source code. Requires one Zeno Worker dispatch confirmation from the user. Runs asynchronously in the background and notifies you automatically when it finishes — do not poll zcode_worker_status. Only usable in Intent mode.",
    inputSchema: DISPATCH_INPUT_SCHEMA,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    async execute(args): Promise<ToolCallResult> {
      const role = requireString(args.role, "role");
      const description = requireString(args.description, "description");
      const prompt = requireString(args.prompt, "prompt");
      const rolePrompt = readTrimmedString(args.role_prompt);
      const acceptanceCriteria = readTrimmedString(args.acceptance_criteria);
      const model = readTrimmedString(args.model);
      const reasoningEffort = readTrimmedString(args.reasoning_effort);
      const host = resolveHost();
      if (!host) {
        return {
          payload: {
            status: "unavailable",
            role,
            message: "Worker dispatch is not available in the current Zeno host session.",
          },
        };
      }
      const result = await host.dispatch({
        role,
        description,
        prompt,
        ...(rolePrompt ? { rolePrompt } : {}),
        ...(acceptanceCriteria ? { acceptanceCriteria } : {}),
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
      });
      return { payload: result };
    },
  };

  const messageWorker: ToolDefinition = {
    name: "zcode_worker_message",
    description:
      "Send a follow-up message to an existing Zeno worker by agentId (resumes a completed worker or steers/queues a running one through Zeno's SendMessage channel). Writable worker resume in Intent mode asks one Zeno confirmation.",
    inputSchema: MESSAGE_INPUT_SCHEMA,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    async execute(args): Promise<ToolCallResult> {
      const agentId = requireString(args.agentId, "agentId");
      const message = requireString(args.message, "message");
      const summary = readTrimmedString(args.summary);
      const host = resolveHost();
      if (!host) {
        return {
          payload: {
            status: "unavailable",
            agentId,
            message: "Worker messaging is not available in the current Zeno host session.",
          },
        };
      }
      const result = await host.message({
        agentId,
        message,
        ...(summary ? { summary } : {}),
      });
      return { payload: result };
    },
  };

  const workerStatus: ToolDefinition = {
    name: "zcode_worker_status",
    description:
      "Read-only bounded status and concise result preview of workers dispatched in this session (8 KB cap). Workers notify you automatically on completion, so do not call this in a polling loop.",
    inputSchema: STATUS_INPUT_SCHEMA,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    async execute(args): Promise<ToolCallResult> {
      const agentId = readTrimmedString(args.agentId);
      const host = resolveHost();
      const result: ExternalTurnWorkerStatusResult = host
        ? await host.status(agentId ? { agentId } : {})
        : { workers: [], total: 0, truncated: false };
      return { payload: boundWorkerStatusResult(result) };
    },
  };

  return [dispatchWorker, messageWorker, workerStatus, listModels];
}

/**
 * 防御性精简模型列表：逐字段挑选契约形状、剔除 antigravity-acp（providerId 或模型引用包含），
 * 并把序列化体积限制在 ~2 KB 内（始终返回合法 JSON 数组）。
 */
function boundWorkerModelsList(
  models: readonly ExternalTurnWorkerModelInfo[],
): ExternalTurnWorkerModelInfo[] {
  const out: ExternalTurnWorkerModelInfo[] = [];
  const seen = new Set<string>();
  for (const candidate of models) {
    const record = asRecord(candidate);
    if (!record) continue;
    const id = typeof record.id === "string" ? record.id.trim() : "";
    if (!id) continue;
    const providerId = id.includes("/") ? id.slice(0, id.indexOf("/")) : id;
    if (isAntigravityAcpProvider(providerId) || isAntigravityAcpProvider(id)) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    const name = typeof record.name === "string" && record.name.trim() ? record.name.trim() : id;
    const reasoningLevels = Array.isArray(record.reasoningLevels)
      ? record.reasoningLevels.filter(
          (level): level is string => typeof level === "string" && level.trim().length > 0,
        )
      : [];
    out.push({
      id,
      name,
      reasoningLevels,
      isDefaultWorker: record.isDefaultWorker === true,
    });
  }
  while (
    out.length > 1 &&
    utf8ByteLength(JSON.stringify(out)) > ZCODE_HOST_WORKER_MODELS_MAX_BYTES
  ) {
    out.pop();
  }
  return out;
}

/** 防御性有界状态负载：超预算时按字符预算收紧 report 文本，保证始终返回合法 workers 结构且 < 8 KB。 */
function boundWorkerStatusResult(
  result: ExternalTurnWorkerStatusResult,
): ExternalTurnWorkerStatusResult {
  const serialized = JSON.stringify(result);
  if (utf8ByteLength(serialized) <= MAX_TOOL_TEXT_BYTES) return result;
  const sourceWorkers = Array.isArray(result.workers) ? result.workers : [];
  let reportBudget = 1024;
  while (reportBudget >= 0) {
    const workers = sourceWorkers.map((worker) => {
      const report =
        typeof worker.report === "string" && reportBudget > 0
          ? worker.report.slice(0, reportBudget)
          : undefined;
      const { report: _report, ...rest } = worker;
      return { ...rest, ...(report ? { report } : {}) };
    });
    const candidate: ExternalTurnWorkerStatusResult = {
      workers,
      total: typeof result.total === "number" ? result.total : workers.length,
      truncated: true,
    };
    if (utf8ByteLength(JSON.stringify(candidate)) <= MAX_TOOL_TEXT_BYTES) return candidate;
    if (reportBudget === 0) {
      // 极端情况：worker 条目自身就超预算，只保留前若干条最精简记录。
      while (
        candidate.workers.length > 1 &&
        utf8ByteLength(JSON.stringify(candidate)) > MAX_TOOL_TEXT_BYTES
      ) {
        candidate.workers.pop();
      }
      return candidate;
    }
    reportBudget = reportBudget > 256 ? Math.floor(reportBudget / 2) : 0;
  }
  return { workers: [], total: result.total ?? 0, truncated: true };
}
