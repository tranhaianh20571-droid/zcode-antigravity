// zcode-host Eager MCP 的 5 个固定 Intent Worker 桥接工具（票 02 / 票 06）。
// 只做参数校验、静态 schema 与有界序列化；派发审批、Worker 生命周期与模型目录唯一所有者是 Zeno Core。
// schema 在模块加载时构造一次并冻结引用，绝不随治理模式或模型列表变化改写，保护 agy 云端 Prompt Cache。
import { isAntigravityAcpProvider } from "@zcode/shared";
import type {
  ExternalTurnWorkerBatchDispatchResult,
  ExternalTurnWorkerDispatchInput,
  ExternalTurnWorkerDispatchResult,
  ExternalTurnWorkerModelInfo,
  ExternalTurnWorkerStatusResult,
} from "@zcode/contracts";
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

const MAX_BATCH_DISPATCH_WORKERS = 16;

const WORKER_DISPATCH_ITEM_PROPERTIES: Record<string, unknown> = {
  role: {
    type: "string",
    minLength: 1,
    description:
      "Short role label in the user's conversation language (shown in the Worker dispatch confirmation card).",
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
  read_only: {
    type: "boolean",
    description:
      "Optional. Set true for a strict read-only Worker used for independent cross-model review/audit: read-only tools only, no worktree, no approval prompt. Prefer your built-in read-only research subagent for ordinary code search.",
  },
  isolation: {
    type: "string",
    enum: ["worktree"],
    description:
      "Optional. Set 'worktree' to run a writable Worker in an isolated Host-managed git worktree. Mutually exclusive with read_only.",
  },
};

const SINGLE_DISPATCH_FIELD_NAMES = Object.keys(WORKER_DISPATCH_ITEM_PROPERTIES);

// 静态构造一次：仍只注册固定 4 个工具、schema 引用运行期不变，保护 agy 云端 Prompt Cache。
// 顶层不设 required，由 execute 严格校验「单条参数」与「workers 数组」二选一（MCP/JSON Schema 校验前给出可读 invalid_request）。
const DISPATCH_INPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    ...WORKER_DISPATCH_ITEM_PROPERTIES,
    workers: {
      type: "array",
      minItems: 1,
      maxItems: MAX_BATCH_DISPATCH_WORKERS,
      description:
        "Batch of 1-16 independent workers to approve together in ONE confirmation card and launch in parallel. Mutually exclusive with top-level worker fields.",
      items: {
        type: "object",
        properties: WORKER_DISPATCH_ITEM_PROPERTIES,
        required: ["role", "description", "prompt"],
        additionalProperties: false,
      },
    },
  },
  additionalProperties: false,
};

const WORKTREE_INPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    agentId: {
      type: "string",
      minLength: 1,
      description: "The isolated Worker agentId returned by zcode_worker_dispatch.",
    },
    action: {
      type: "string",
      enum: ["diff", "merge", "discard"],
      description:
        "diff: read-only net change summary/patch; merge: merge only that Worker's net changes into the main workspace (on conflict the main workspace stays untouched); discard: discard only that Worker's worktree.",
    },
    commitMode: {
      type: "string",
      enum: ["patch", "commit"],
      description: "Optional merge mode; default patch preserves the user's real index.",
    },
    commitMessage: {
      type: "string",
      description: "Optional commit message for commitMode 'commit'.",
    },
    operationId: {
      type: "string",
      minLength: 1,
      maxLength: 128,
      description:
        "Optional idempotency key for merge/discard when retrying the SAME operation after a timeout or disconnect. Omit for a new operation; never reuse for a different merge.",
    },
    userAuthorizedRework: {
      type: "boolean",
      description:
        "For merge after a conflict: pass true ONLY after the user explicitly authorized one extra rework round. Default auto-rework budget is 1 round per conflict event.",
    },
    includePatch: {
      type: "boolean",
      description: "For diff: include a bounded unified patch.",
    },
    maxBytes: {
      type: "number",
      description: "For diff: bound the returned patch size in bytes.",
    },
  },
  required: ["agentId", "action"],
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
      "Dispatch Zeno native execution worker(s) in Intent mode to modify project source code, or pass read_only: true for an independent cross-model read-only review/audit without approval. For ordinary codebase search, symbol lookup, or call-chain location always prefer Explore (or Antigravity built-in research); reserve read_only Worker for cross-model independent review or explicit role/acceptance criteria. Pass EITHER single-worker fields (role, description, prompt, ...) OR workers: [...] (1-16 items, same item fields). When one request needs multiple independent workers (e.g. different roles or models), prefer a single call with workers: [...] so the user approves once in one merged confirmation card and all workers launch in parallel. Runs asynchronously in the background and notifies you automatically when finished — do not poll zcode_worker_status. Only usable in Intent mode.",
    inputSchema: DISPATCH_INPUT_SCHEMA,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    async execute(args): Promise<ToolCallResult> {
      const parsed = parseDispatchArguments(args);
      if (!parsed.ok) {
        return { payload: { status: "invalid_request", message: parsed.message } };
      }
      const host = resolveHost();
      if (parsed.mode === "single") {
        if (!host) {
          return {
            payload: {
              status: "unavailable",
              role: parsed.input.role,
              message: "Worker dispatch is not available in the current Zeno host session.",
            },
          };
        }
        const result = await host.dispatch(parsed.input);
        return { payload: boundDispatchPayload(result) };
      }

      if (!host) {
        return {
          payload: {
            status: "unavailable",
            message: "Worker dispatch is not available in the current Zeno host session.",
          },
        };
      }
      if (parsed.inputs.length === 1) {
        const singleResult = await host.dispatch(parsed.inputs[0]!);
        return { payload: boundDispatchPayload(singleResult) };
      }
      const batchResult = host.dispatchBatch
        ? await host.dispatchBatch({ workers: parsed.inputs })
        : await fallbackDispatchBatch(host.dispatch.bind(host), parsed.inputs);
      return { payload: boundDispatchPayload(batchResult) };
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

  const workerWorktree: ToolDefinition = {
    name: "zcode_worker_worktree",
    description:
      "Inspect, merge, or discard an isolated Worker's Host-managed git worktree by agentId. action 'diff' is read-only net diff relative to that Worker's baseline. action 'merge' serially lands ONLY that Worker's net changes into the main workspace while preserving the real index; on conflict the main workspace is untouched: auto-rework via zcode_worker_message at most 1 round per conflict event. When merge returns requiresUserDecision=true (autoReworkAvailable=false), STOP auto-reworking and escalate to the user (worktree stays pinned); pass userAuthorizedRework=true only after the user explicitly grants an extra round. action 'discard' removes only that Worker's worktree without touching the main workspace. Only for isolated Workers dispatched in this session.",
    inputSchema: WORKTREE_INPUT_SCHEMA,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    async execute(args): Promise<ToolCallResult> {
      const host = resolveHost();
      const agentId = readTrimmedString(args.agentId);
      const action = readTrimmedString(args.action);
      if (!host?.worktree) {
        return {
          payload: {
            status: "unavailable",
            message: "Worker worktree management is not available in the current Zeno host session.",
          },
        };
      }
      if (!agentId || (action !== "diff" && action !== "merge" && action !== "discard")) {
        return {
          payload: {
            status: "invalid_request",
            message: "agentId is required and action must be one of: diff, merge, discard.",
          },
        };
      }
      const commitMode = readTrimmedString(args.commitMode);
      if (commitMode !== undefined && commitMode !== "patch" && commitMode !== "commit") {
        return {
          payload: { status: "invalid_request", message: "commitMode must be 'patch' or 'commit'." },
        };
      }
      const commitMessage = readTrimmedString(args.commitMessage);
      const operationId = readTrimmedString(args.operationId);
      const result = await host.worktree({
        agentId,
        action,
        ...(operationId ? { operationId } : {}),
        ...(commitMode ? { commitMode } : {}),
        ...(commitMessage ? { commitMessage } : {}),
        ...(args.userAuthorizedRework === true ? { userAuthorizedRework: true } : {}),
        ...(args.includePatch === true ? { includePatch: true } : {}),
        ...(typeof args.maxBytes === "number" && args.maxBytes > 0
          ? { maxBytes: Math.floor(args.maxBytes) }
          : {}),
      });
      return { payload: boundWorktreePayload(result) };
    },
  };

  return [dispatchWorker, messageWorker, workerStatus, listModels, workerWorktree];
}

type ParsedDispatchArguments =
  | { ok: true; mode: "single"; input: ExternalTurnWorkerDispatchInput }
  | { ok: true; mode: "batch"; inputs: ExternalTurnWorkerDispatchInput[] }
  | { ok: false; message: string };

function parseWorkerDispatchEntry(
  value: unknown,
  fieldPrefix: string,
): { ok: true; input: ExternalTurnWorkerDispatchInput } | { ok: false; message: string } {
  const record = fieldPrefix ? asRecord(value) : (value as Record<string, unknown>);
  if (!record) {
    return { ok: false, message: `"${fieldPrefix}" must be an object.` };
  }
  const prefix = fieldPrefix ? `${fieldPrefix}.` : "";
  const missing: string[] = [];
  const role = readTrimmedString(record.role);
  const description = readTrimmedString(record.description);
  const prompt = readTrimmedString(record.prompt);
  if (!role) missing.push(`${prefix}role`);
  if (!description) missing.push(`${prefix}description`);
  if (!prompt) missing.push(`${prefix}prompt`);
  if (!role || !description || !prompt) {
    return {
      ok: false,
      message: `Missing required non-empty string field(s): ${missing.join(", ")}.`,
    };
  }
  const rolePrompt = readTrimmedString(record.role_prompt);
  const acceptanceCriteria = readTrimmedString(record.acceptance_criteria);
  const model = readTrimmedString(record.model);
  const reasoningEffort = readTrimmedString(record.reasoning_effort);
  if (record.read_only !== undefined && typeof record.read_only !== "boolean") {
    return { ok: false, message: `"${prefix}read_only" must be a boolean.` };
  }
  if (record.isolation !== undefined && record.isolation !== "worktree") {
    return { ok: false, message: `"${prefix}isolation" only supports "worktree".` };
  }
  const readOnly = record.read_only === true;
  const isolation = record.isolation === "worktree" ? ("worktree" as const) : undefined;
  if (readOnly && isolation) {
    return {
      ok: false,
      message: `"${prefix}read_only" cannot be combined with "${prefix}isolation".`,
    };
  }
  return {
    ok: true,
    input: {
      role,
      description,
      prompt,
      ...(rolePrompt ? { rolePrompt } : {}),
      ...(acceptanceCriteria ? { acceptanceCriteria } : {}),
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(readOnly ? { readOnly: true } : {}),
      ...(isolation ? { isolation } : {}),
    },
  };
}

/** 单条与批量严格二选一：混传、均缺失、workers 空数组/超上限或任一条目非法都返回清晰 invalid_request。 */
function parseDispatchArguments(args: Record<string, unknown>): ParsedDispatchArguments {
  if (args.workers !== undefined) {
    const mixedFields = SINGLE_DISPATCH_FIELD_NAMES.filter((key) => args[key] !== undefined);
    if (mixedFields.length > 0) {
      return {
        ok: false,
        message: `Pass either single-worker top-level fields or "workers" array, not both. Remove conflicting top-level field(s): ${mixedFields.join(", ")}.`,
      };
    }
    if (!Array.isArray(args.workers) || args.workers.length === 0) {
      return { ok: false, message: '"workers" must be a non-empty array of 1-16 worker items.' };
    }
    if (args.workers.length > MAX_BATCH_DISPATCH_WORKERS) {
      return {
        ok: false,
        message: `"workers" supports at most ${MAX_BATCH_DISPATCH_WORKERS} items per batch (got ${args.workers.length}).`,
      };
    }
    const inputs: ExternalTurnWorkerDispatchInput[] = [];
    for (let i = 0; i < args.workers.length; i++) {
      const item = parseWorkerDispatchEntry(args.workers[i], `workers[${i}]`);
      if (!item.ok) return item;
      inputs.push(item.input);
    }
    return { ok: true, mode: "batch", inputs };
  }

  const single = parseWorkerDispatchEntry(args, "");
  if (!single.ok) {
    return {
      ok: false,
      message: `${single.message} Provide either single-worker fields (role, description, prompt) or a non-empty "workers" array.`,
    };
  }
  return { ok: true, mode: "single", input: single.input };
}

/** 旧宿主未实现 dispatchBatch 时的降级：逐项走单条 dispatch 并汇总为批量结果形状。 */
async function fallbackDispatchBatch(
  dispatch: (input: ExternalTurnWorkerDispatchInput) => Promise<ExternalTurnWorkerDispatchResult>,
  inputs: ExternalTurnWorkerDispatchInput[],
): Promise<ExternalTurnWorkerBatchDispatchResult> {
  const settled = await Promise.all(inputs.map((item) => dispatch(item)));
  const workers = settled.map((item) => ({
    role: item.role,
    ...(item.agentId ? { agentId: item.agentId } : {}),
    ...(item.model ? { model: item.model } : {}),
    status: (item.status === "launched" ? "launched" : "failed") as "launched" | "failed",
    ...(item.status !== "launched" && item.message ? { message: item.message } : {}),
  }));
  const anyLaunched = workers.some((item) => item.status === "launched");
  const allDenied = settled.every((item) => item.status === "denied");
  return {
    status: anyLaunched ? "launched" : allDenied ? "denied" : "invalid_request",
    workers,
  };
}

function clipUtf8Bytes(text: string, maxBytes: number): string {
  if (utf8ByteLength(text) <= maxBytes) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (utf8ByteLength(text.slice(0, mid)) <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  let end = lo;
  const lastCode = end > 0 ? text.charCodeAt(end - 1) : 0;
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}

const WORKTREE_PATCH_MAX_BYTES = 5_500;
const WORKTREE_TEXT_MAX_BYTES = 600;

/**
 * 把 zcode_worker_worktree 响应严格压进 8 KB 预算：先截短 patch/说明字段，再逐级缩减 files 与 conflicts 列表，
 * 极端情况只保留 status/summary 摘要，绝不把超大 diff 或文件清单塞回模型上下文。
 */
function boundWorktreePayload(
  result: Record<string, unknown>,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...result };
  if (typeof next.patch === "string") next.patch = clipUtf8Bytes(next.patch, WORKTREE_PATCH_MAX_BYTES);
  for (const key of ["summary", "message", "detail"] as const) {
    if (typeof next[key] === "string") next[key] = clipUtf8Bytes(next[key], WORKTREE_TEXT_MAX_BYTES);
  }
  const bytes = (value: unknown) => utf8ByteLength(JSON.stringify(value));
  if (bytes(next) <= MAX_TOOL_TEXT_BYTES) return next;

  const files = Array.isArray(next.files) ? next.files : undefined;
  const conflicts = Array.isArray(next.conflicts)
    ? (next.conflicts as Array<Record<string, unknown>>)
    : undefined;
  for (const maxFiles of [60, 25, 10, 0]) {
    const candidate: Record<string, unknown> = { ...next };
    if (files) {
      candidate.files = files.slice(0, maxFiles);
      candidate.truncated = true;
      candidate.totalFiles = files.length;
    }
    if (conflicts) {
      candidate.conflicts = conflicts.slice(0, 5).map((item) => ({
        ...item,
        ...(Array.isArray(item.hunks)
          ? {
              hunks: item.hunks
                .slice(0, 1)
                .map((hunk) => clipUtf8Bytes(String(hunk), WORKTREE_TEXT_MAX_BYTES)),
            }
          : {}),
      }));
    }
    if (bytes(candidate) <= MAX_TOOL_TEXT_BYTES) return candidate;
  }
  return {
    ...(typeof result.status === "string" ? { status: result.status } : {}),
    ...(typeof result.summary === "string" ? { summary: result.summary } : {}),
    ...(typeof result.code === "string" ? { code: result.code } : {}),
    truncated: true,
    ...(files ? { totalFiles: files.length } : {}),
  };
}

/** 防御性把派发响应压进 8 KB 预算内（优先截短 message，极端情况去掉 message 并裁剪尾部条目）。 */
function boundDispatchPayload<T extends object>(payload: T): T {
  if (utf8ByteLength(JSON.stringify(payload)) <= MAX_TOOL_TEXT_BYTES) return payload;
  const record = payload as Record<string, unknown>;
  const sourceWorkers = Array.isArray(record.workers)
    ? (record.workers as Array<Record<string, unknown>>)
    : undefined;
  const clip = (text: string, max: number): string =>
    text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;

  for (let budget = 512; budget >= 0; budget = budget > 32 ? Math.floor(budget / 2) : -1) {
    const candidate: Record<string, unknown> = {
      ...record,
      ...(typeof record.message === "string" ? { message: clip(record.message, budget * 2) } : {}),
      ...(sourceWorkers
        ? {
            workers: sourceWorkers.map((worker) => ({
              ...worker,
              ...(typeof worker.message === "string"
                ? { message: clip(worker.message, budget) }
                : {}),
            })),
          }
        : {}),
    };
    if (utf8ByteLength(JSON.stringify(candidate)) <= MAX_TOOL_TEXT_BYTES) {
      return candidate as T;
    }
    if (budget === 0) break;
  }

  const stripMessage = (entry: Record<string, unknown>) => {
    const { message: _message, ...rest } = entry;
    return rest;
  };
  const minimalBase = stripMessage(record);
  const minimalWorkers = sourceWorkers?.map(stripMessage);
  while (
    minimalWorkers &&
    minimalWorkers.length > 1 &&
    utf8ByteLength(JSON.stringify({ ...minimalBase, workers: minimalWorkers })) >
      MAX_TOOL_TEXT_BYTES
  ) {
    minimalWorkers.pop();
  }
  return {
    ...minimalBase,
    ...(minimalWorkers ? { workers: minimalWorkers } : {}),
  } as unknown as T;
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
