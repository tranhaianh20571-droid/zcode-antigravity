// ============================================================
// Intent 纯文档修改总卡执行器（原生 RequestDocEdit 与外部 zcode_request_doc_edit 唯一共享实现）
// ============================================================
//
// 规则来源：docs/specs/intent-doc-edit-gate-and-remove-experiments.md §2.3 / §3.2 / §4.1。
// - 预检任一失败直接返回可恢复结果，零弹窗零副作用；
// - 磁盘客观动作由 lstat/stat 计算（create / modify / delete），绝不轻信模型口述；
// - 弹唯一总卡（ruleId: mode.intent.docEdit, approvalMode: user-once, optionsPolicy: doc-edit-batch），
//   服务端对 approvedDocPaths 做严格子集二次校验；
// - 获批 delete 项由 Core 直接 fileSystemPort.removeFile 物理删除（不进白名单、不开 Shell 删白名单）；
// - 获批 create/modify 项累加写入主 runtime 纯内存 intentApprovedDocPaths。

import {
  REQUEST_DOC_EDIT_MAX_FILES,
  SessionEventType,
  REQUEST_DOC_EDIT_TOOL_NAME,
  isFileSystemPortError,
  type ExternalTurnDocEditHost,
  type PermissionBrokerRequest,
  type PermissionBrokerResult,
  type PermissionRuleset,
  type RequestDocEditFileOperation,
  type RequestDocEditInput,
  type RequestDocEditOutput,
  type ToolCallId,
  type TraceContext,
} from "@zcode/contracts";
import type {
  PermissionDocEditContext,
  PermissionDocEditItem,
} from "@zcode/shared/zcode-protocol-v4";
import {
  INTENT_DOC_EDIT_ALLOWED_EXTENSIONS,
  normalizeIntentApprovedDocPathKey,
  validateIntentDocEditTarget,
} from "../../permission/doc-edit-policy.js";
import { isIntentGovernanceContext } from "../../permission/plan-mode-policy.js";
import { loadExternalProjectRules } from "../helpers/external-permission.js";
import type { AgentRuntimeInternal } from "../internal.js";
import {
  addRuntimeIntentApprovedDocPaths,
  getRuntimeIntentApprovedDocPaths,
  readRuntimeExecutionState,
} from "../execution-state.js";

export const INTENT_DOC_EDIT_RULE_ID = "mode.intent.docEdit";
const DOC_EDIT_TOOL_NAME = REQUEST_DOC_EDIT_TOOL_NAME;

interface CandidateDocEditItem {
  /** 模型原始写法（相对或绝对），项目 deny 规则按它再匹配一次。 */
  rawPath: string;
  realPathKey: string;
  normalizedPath: string;
  displayPath: string;
  operation: RequestDocEditFileOperation;
  actualAction: PermissionDocEditItem["action"];
  summary: string;
  details?: string;
}

interface DocEditPrecheckResult {
  ok: true;
  reason: string;
  workspaceRoot: string;
  items: CandidateDocEditItem[];
  byKey: Map<string, CandidateDocEditItem>;
}

function readTrimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function rejected(message: string): RequestDocEditOutput {
  return { status: "rejected", message };
}

/**
 * 项目 deny 规则预检：任一申报路径命中项目显式 deny 规则即整卡拒绝（不弹窗）。
 * 规则按原始写法与规范化绝对路径各匹配一次，与 PermissionService 的项目规则匹配口径一致。
 */
function findDeniedDocPath(
  projectRules: PermissionRuleset | null | undefined,
  candidate: CandidateDocEditItem,
  rawPath: string,
): string | undefined {
  const denyRules = projectRules?.deny;
  if (!Array.isArray(denyRules) || denyRules.length === 0) return undefined;
  const subjects = [rawPath, candidate.normalizedPath, candidate.displayPath].filter(
    (value) => value.length > 0,
  );
  for (const rule of denyRules) {
    if (!rule || typeof rule.toolName !== "string") continue;
    const ruleToolName = rule.toolName;
    const appliesToWriteTools =
      ruleToolName === "Write" ||
      ruleToolName === "Edit" ||
      ruleToolName === "MultiEdit" ||
      ruleToolName === "ApplyPatch" ||
      ruleToolName === DOC_EDIT_TOOL_NAME ||
      ruleToolName === "*";
    if (!appliesToWriteTools) continue;
    if (!rule.ruleContent) return candidate.displayPath;
    if (matchesDocEditRuleContent(subjects, rule.ruleContent)) return candidate.displayPath;
  }
  return undefined;
}

function matchesDocEditRuleContent(subjects: readonly string[], ruleContent: string): boolean {
  for (const subject of subjects) {
    if (ruleContent === subject) return true;
    if (ruleContent.includes("*")) {
      const escaped = ruleContent
        .split("*")
        .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        .join(".*");
      if (new RegExp(`^${escaped}$`).test(subject)) return true;
    }
  }
  return false;
}

function parseDocEditInput(input: unknown): RequestDocEditInput | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const record = input as Record<string, unknown>;
  if (typeof record.reason !== "string" || record.reason.trim().length === 0) return undefined;
  if (!Array.isArray(record.files) || record.files.length === 0) return undefined;
  const files: RequestDocEditInput["files"] = [];
  for (const entry of record.files) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
    const item = entry as Record<string, unknown>;
    if (typeof item.path !== "string" || item.path.trim().length === 0) return undefined;
    if (typeof item.summary !== "string" || item.summary.trim().length === 0) return undefined;
    if (item.operation !== "upsert" && item.operation !== "delete") return undefined;
    if (item.details !== undefined && typeof item.details !== "string") return undefined;
    files.push({
      path: item.path,
      operation: item.operation,
      summary: item.summary,
      ...(typeof item.details === "string" ? { details: item.details } : {}),
    });
  }
  return { reason: record.reason, files };
}

function precheckDocEditRequest(
  input: RequestDocEditInput,
  context: { workingDirectory: string; workspaceRoot: string },
): DocEditPrecheckResult | { ok: false; output: RequestDocEditOutput } {
  const reason = readTrimmed(input.reason);
  if (reason.length === 0) {
    return { ok: false, output: rejected("RequestDocEdit requires a non-empty reason.") };
  }
  const files = Array.isArray(input.files) ? input.files : [];
  if (files.length === 0 || files.length > REQUEST_DOC_EDIT_MAX_FILES) {
    return {
      ok: false,
      output: rejected(
        `RequestDocEdit requires 1-${REQUEST_DOC_EDIT_MAX_FILES} files (got ${files.length}).`,
      ),
    };
  }
  const items: CandidateDocEditItem[] = [];
  const byKey = new Map<string, CandidateDocEditItem>();
  for (const file of files) {
    const rawPath = readTrimmed(file?.path);
    const summary = readTrimmed(file?.summary);
    if (rawPath.length === 0) {
      return { ok: false, output: rejected("Every file entry requires a non-empty path.") };
    }
    if (summary.length === 0) {
      return {
        ok: false,
        output: rejected(`File "${rawPath}" requires a non-empty summary.`),
      };
    }
    const operation: RequestDocEditFileOperation =
      file.operation === "delete" ? "delete" : "upsert";
    if (file.operation !== "upsert" && file.operation !== "delete") {
      return {
        ok: false,
        output: rejected(`File "${rawPath}" has an invalid operation.`),
      };
    }
    const validated = validateIntentDocEditTarget({
      rawPath,
      workingDirectory: context.workingDirectory,
      workspaceRoot: context.workspaceRoot,
      operation,
    });
    if (!validated.ok) {
      const hint = ` Only document files (${INTENT_DOC_EDIT_ALLOWED_EXTENSIONS.join(", ")}) inside the workspace can be changed through RequestDocEdit; delegate other changes to an execution Worker through Agent.`;
      return {
        ok: false,
        output: rejected(`Invalid RequestDocEdit target "${rawPath}": ${validated.reason}.${hint}`),
      };
    }
    if (byKey.has(validated.realPathKey)) {
      return {
        ok: false,
        output: rejected(`Duplicate RequestDocEdit target "${validated.displayPath}".`),
      };
    }
    const details = typeof file.details === "string" ? file.details.trim() : "";
    const candidate: CandidateDocEditItem = {
      rawPath,
      realPathKey: validated.realPathKey,
      normalizedPath: validated.normalizedPath,
      displayPath: validated.displayPath,
      operation,
      actualAction: validated.actualAction,
      summary,
      ...(details.length > 0 ? { details } : {}),
    };
    byKey.set(candidate.realPathKey, candidate);
    items.push(candidate);
  }
  return { ok: true, reason, workspaceRoot: context.workspaceRoot, items, byKey };
}

function buildDocEditContext(precheck: DocEditPrecheckResult): PermissionDocEditContext {
  return {
    reason: precheck.reason,
    workspaceRoot: precheck.workspaceRoot,
    items: precheck.items.map((item) => ({
      path: item.normalizedPath,
      displayPath: item.displayPath,
      action: item.actualAction,
      summary: item.summary,
      ...(item.details ? { details: item.details } : {}),
    })),
  };
}

function filterApprovedPaths(
  approvedDocPaths: readonly string[] | undefined,
  precheck: DocEditPrecheckResult,
): CandidateDocEditItem[] {
  // 缺省 approvedDocPaths（旧客户端/单文件直接点允许）视为批准本次全部候选；
  // 若提供则严格过滤为本次候选子集，伪造的集合外路径直接丢弃。
  if (approvedDocPaths === undefined) return [...precheck.items];
  const byNormalized = new Map<string, CandidateDocEditItem>();
  for (const item of precheck.items) {
    byNormalized.set(normalizeIntentApprovedDocPathKey(item.normalizedPath), item);
    byNormalized.set(normalizeIntentApprovedDocPathKey(item.realPathKey), item);
  }
  const selected: CandidateDocEditItem[] = [];
  const seen = new Set<string>();
  for (const raw of approvedDocPaths) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    const key = normalizeIntentApprovedDocPathKey(trimmed);
    const match = byNormalized.get(key) ?? precheck.byKey.get(key);
    if (!match || seen.has(match.realPathKey)) continue;
    seen.add(match.realPathKey);
    selected.push(match);
  }
  return selected;
}

async function deleteApprovedDocuments(
  runtime: AgentRuntimeInternal,
  workspaceRoot: string,
  workingDirectory: string,
  items: readonly CandidateDocEditItem[],
  traceContext: TraceContext,
  abortSignal?: AbortSignal,
): Promise<{
  deletedPaths: string[];
  failedDeletes: Array<{ path: string; message: string }>;
  rejectedPaths: string[];
}> {
  const deletedPaths: string[] = [];
  const failedDeletes: Array<{ path: string; message: string }> = [];
  const rejectedPaths: string[] = [];
  const fileSystemPort = runtime.fileSystemPort;
  for (const item of items) {
    // 二次复核：realpath 仍须在工作区内 + 扩展名白名单 + 非目录，防止批准后文件被替换成符号链接/目录。
    const revalidated = validateIntentDocEditTarget({
      rawPath: item.normalizedPath,
      workingDirectory,
      workspaceRoot,
      operation: "delete",
    });
    if (!revalidated.ok) {
      // 批准后已被外部删除：按幂等 already_absent 处理，不崩溃。
      if (revalidated.reason === "Delete target does not exist.") {
        deletedPaths.push(item.displayPath);
        continue;
      }
      rejectedPaths.push(item.displayPath);
      continue;
    }
    if (!fileSystemPort) {
      failedDeletes.push({
        path: item.displayPath,
        message: "File system port is not available to delete the document.",
      });
      continue;
    }
    try {
      await fileSystemPort.removeFile(
        { missingOk: true, path: revalidated.normalizedPath, trace: traceContext },
        abortSignal ? { signal: abortSignal } : undefined,
      );
      deletedPaths.push(item.displayPath);
    } catch (error) {
      if (isFileSystemPortError(error) && error.code === "not_found") {
        deletedPaths.push(item.displayPath);
        continue;
      }
      failedDeletes.push({
        path: item.displayPath,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { deletedPaths, failedDeletes, rejectedPaths };
}

function emitDocEditEvent(
  runtime: AgentRuntimeInternal,
  type: typeof SessionEventType.PermissionRequested | typeof SessionEventType.PermissionResolved,
  payload: Record<string, unknown>,
  traceContext: TraceContext,
): Promise<void> {
  const event = runtime.createEvent(type, payload, traceContext);
  return runtime.appendEvent(event, traceContext);
}

/**
 * 原生 RequestDocEdit 与 Antigravity zcode_request_doc_edit 的唯一 Core 执行实现。
 */
export async function requestDocEditForRuntime(
  runtime: AgentRuntimeInternal,
  input: RequestDocEditInput,
  options: {
    toolCallId?: string;
    traceContext: TraceContext;
    abortSignal?: AbortSignal;
    /** 外部执行器工具调用的展示名（缺省 RequestDocEdit）。 */
    toolName?: string;
  },
): Promise<RequestDocEditOutput> {
  const traceContext = options.traceContext;
  const state = readRuntimeExecutionState(runtime);
  if (
    !isIntentGovernanceContext({
      mode: runtime.getMode(),
      planEnabled: runtime.getPlanEnabled(),
      governanceMode: state.governanceMode,
    })
  ) {
    return {
      status: "unavailable",
      message:
        "RequestDocEdit is only available in Intent mode. In Native mode, edit documents directly with Write/Edit according to the session execution policy.",
    };
  }
  if (runtime.config.taskType === "subagent_child") {
    return {
      status: "unavailable",
      message: "RequestDocEdit is not available inside subagents.",
    };
  }
  const workingDirectory = runtime.workingDirectory;
  const workspaceRoot = runtime.workspaceRoot;
  const precheck = precheckDocEditRequest(input, { workingDirectory, workspaceRoot });
  if (!precheck.ok) return precheck.output;

  let projectRules: PermissionRuleset | null = null;
  try {
    projectRules = await loadExternalProjectRules(runtime);
  } catch {
    projectRules = null;
  }
  for (const item of precheck.items) {
    const rawPath = item.rawPath;
    const denied = findDeniedDocPath(projectRules, item, rawPath);
    if (denied) {
      return rejected(
        `RequestDocEdit target "${denied}" is denied by project permission rules; nothing was changed.`,
      );
    }
  }

  const toolCallId = (options.toolCallId ?? `req_doc_edit_${crypto.randomUUID()}`) as ToolCallId;
  const requestId = `perm_${crypto.randomUUID()}`;
  const toolName = options.toolName ?? DOC_EDIT_TOOL_NAME;
  const docEdit = buildDocEditContext(precheck);
  const request: PermissionBrokerRequest = {
    approvalMode: "user-once",
    docEdit,
    input,
    mode: runtime.getMode(),
    optionsPolicy: "doc-edit-batch",
    reason: `Intent mode requires batch approval before changing ${precheck.items.length} workspace document${precheck.items.length === 1 ? "" : "s"}`,
    requestedAt: new Date(),
    requestId,
    riskLevel: "medium",
    ruleId: INTENT_DOC_EDIT_RULE_ID,
    reasonCode: "intentDocEdit",
    sessionId: runtime.sessionId,
    sideEffectScope: "workspace",
    suggestedPermissionUpdates: [],
    toolCallId,
    toolName,
    traceId: traceContext.traceId,
    ...(traceContext.turnId ? { turnId: traceContext.turnId } : {}),
  };

  const controller = new AbortController();
  const abortSignal = options.abortSignal;
  const onAbort = () => controller.abort(abortSignal?.reason);
  if (abortSignal) {
    if (abortSignal.aborted) controller.abort(abortSignal.reason);
    else abortSignal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    const resultPromise = runtime.permissionBroker.requestPermission(request, {
      signal: controller.signal,
      ...(runtime.config.permissionTimeoutMs !== undefined
        ? { timeoutMs: runtime.config.permissionTimeoutMs }
        : {}),
    });
    if (resultPromise.registered) await resultPromise.registered;
    await emitDocEditEvent(
      runtime,
      SessionEventType.PermissionRequested,
      {
        requestId,
        toolCallId,
        toolName,
        riskLevel: request.riskLevel,
        reason: request.reason,
        input,
        approvalMode: request.approvalMode,
        optionsPolicy: request.optionsPolicy,
        ruleId: request.ruleId,
        reasonCode: request.reasonCode,
        docEdit,
        suggestedPermissionUpdates: [],
      },
      traceContext,
    );
    let result: PermissionBrokerResult;
    try {
      result = await resultPromise;
    } catch (error) {
      await emitDocEditEvent(
        runtime,
        SessionEventType.PermissionResolved,
        {
          requestId,
          toolCallId,
          decision: "deny",
          reason: error instanceof Error ? error.message : String(error),
        },
        traceContext,
      );
      throw error;
    }
    await emitDocEditEvent(
      runtime,
      SessionEventType.PermissionResolved,
      {
        requestId,
        toolCallId,
        decision: result.decision,
        ...(result.reason ? { reason: result.reason } : {}),
      },
      traceContext,
    );

    if (result.decision !== "allow" && result.decision !== "modify") {
      const feedback = readTrimmed(result.reason);
      return {
        status: "denied",
        message:
          "The user denied the document edit batch. Do not repeat the same RequestDocEdit in this turn without a new user message; adjust based on the feedback or continue in chat.",
        deletedPaths: [],
        approvedUpsertPaths: [],
        rejectedPaths: precheck.items.map((item) => item.displayPath),
        ...(feedback ? { feedback } : {}),
      };
    }

    const selected = filterApprovedPaths(result.approvedDocPaths, precheck);
    if (selected.length === 0) {
      const feedback = readTrimmed(result.reason);
      return {
        status: "denied",
        message:
          "No document was selected in the batch approval card; nothing was deleted or approved for editing.",
        deletedPaths: [],
        approvedUpsertPaths: [],
        rejectedPaths: precheck.items.map((item) => item.displayPath),
        ...(feedback ? { feedback } : {}),
      };
    }

    const deleteItems = selected.filter((item) => item.operation === "delete");
    const upsertItems = selected.filter((item) => item.operation === "upsert");
    const deletion = await deleteApprovedDocuments(
      runtime,
      workspaceRoot,
      workingDirectory,
      deleteItems,
      traceContext,
      abortSignal,
    );

    const approvedUpsertKeys = upsertItems.map((item) => item.realPathKey);
    if (approvedUpsertKeys.length > 0) {
      addRuntimeIntentApprovedDocPaths(runtime, approvedUpsertKeys);
    }
    const approvedKeys = new Set([...approvedUpsertKeys, ...deleteItems.map((item) => item.realPathKey)]);
    const rejectedPaths = [
      ...precheck.items
        .filter((item) => !approvedKeys.has(item.realPathKey))
        .map((item) => item.displayPath),
      ...deletion.rejectedPaths,
    ];
    const approvedUpsertPaths = upsertItems.map((item) => item.displayPath);
    const status =
      rejectedPaths.length > 0 || deletion.failedDeletes.length > 0
        ? "partially_approved"
        : "approved";
    const feedback = readTrimmed(result.reason);
    const messageParts = [
      `Document edit batch ${status}: ${deletion.deletedPaths.length} deleted, ${approvedUpsertPaths.length} approved for editing.`,
      approvedUpsertPaths.length > 0
        ? "You may now use Write/Edit on the approved upsert paths for the rest of this turn; other documents still require a new RequestDocEdit."
        : "",
      deletion.failedDeletes.length > 0
        ? `Some deletions failed: ${deletion.failedDeletes.map((item) => item.path).join(", ")}.`
        : "",
    ].filter(Boolean);
    return {
      status,
      message: messageParts.join(" "),
      deletedPaths: deletion.deletedPaths,
      ...(deletion.failedDeletes.length > 0 ? { failedDeletes: deletion.failedDeletes } : {}),
      approvedUpsertPaths,
      rejectedPaths,
      ...(feedback ? { feedback } : {}),
    };
  } finally {
    abortSignal?.removeEventListener("abort", onAbort);
  }
}

/**
 * 权限确认窗前的只读展示上下文（供 PermissionService 能力解析）：仅 Intent 主会话且
 * RequestDocEdit 入参合法时按磁盘状态算出客观动作；任一预检失败返回 undefined（由 handler 返回可恢复结果）。
 */
export function resolveRuntimeDocEditContext(
  runtime: AgentRuntimeInternal,
  input: unknown,
  toolName?: string,
): PermissionDocEditContext | undefined {
  if (toolName !== undefined && toolName !== DOC_EDIT_TOOL_NAME) return undefined;
  if (runtime.config.taskType === "subagent_child") return undefined;
  const state = readRuntimeExecutionState(runtime);
  if (
    !isIntentGovernanceContext({
      mode: runtime.getMode(),
      planEnabled: runtime.getPlanEnabled(),
      governanceMode: state.governanceMode,
    })
  ) {
    return undefined;
  }
  const parsed = parseDocEditInput(input);
  if (!parsed) return undefined;
  const precheck = precheckDocEditRequest(parsed, {
    workingDirectory: runtime.workingDirectory,
    workspaceRoot: runtime.workspaceRoot,
  });
  if (!precheck.ok) return undefined;
  return buildDocEditContext(precheck);
}

/** 供外部执行器（Antigravity zcode-host）经 ExternalTurnHost.docEdit 调用同一 Core 总卡实现。 */
export function createExternalTurnDocEditHost(
  runtime: AgentRuntimeInternal,
  options: { traceContext: TraceContext; abortSignal?: AbortSignal },
): ExternalTurnDocEditHost {
  return {
    requestDocEdit: (input) =>
      requestDocEditForRuntime(runtime, input, {
        traceContext: options.traceContext,
        abortSignal: options.abortSignal,
        toolName: "zcode_request_doc_edit",
      }),
  };
}

/** 只读快照：当前主 runtime 的已批准纯文档路径（供外部执行器透传评估）。 */
export function readRuntimeIntentApprovedDocPaths(runtime: AgentRuntimeInternal): readonly string[] {
  return getRuntimeIntentApprovedDocPaths(runtime);
}

