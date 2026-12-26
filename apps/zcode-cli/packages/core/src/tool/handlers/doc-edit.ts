// ============================================================
// Intent Document Edit Batch Tool Handler — RequestDocEdit
// ============================================================
//
// 唯一入口：Intent 模式下先报总卡（why + 1-20 项纯文档清单），获批后才允许修改或由 Core 物理删除。
// 工具列表静态注册（Native ↔ Intent 切换 tools schema 字节不变），运行期按模式返回可恢复提示。

import {
  REQUEST_DOC_EDIT_TOOL_NAME,
  RequestDocEditInputJsonSchema,
  RequestDocEditInputSchema,
  RequestDocEditOutputJsonSchema,
  RequestDocEditOutputSchema,
  createCoreError,
  CoreErrorType,
  type RequestDocEditOutput,
} from "@zcode/contracts";
import type { ToolEntry, ToolExecutionContext } from "../types.js";

const MAX_REQUEST_DOC_EDIT_MODEL_BYTES = 100_000;

export const REQUEST_DOC_EDIT_DESCRIPTION = [
  "Request one batch approval card from the user before creating, modifying, or deleting workspace documents in Intent mode.",
  "",
  "When to use:",
  "- ONLY in Intent mode, for workspace document files with extensions .md, .mdx, .txt, .mmd, or .mermaid.",
  "- You MUST call this tool FIRST before Write, Edit, MultiEdit, or ApplyPatch on any workspace document; direct unapproved document edits are denied.",
  "- Do NOT use this tool for source code, HTML prototypes (use the session Gen UI directory), JSON/YAML/TOML configs, or files outside the workspace: delegate those to an execution Worker with Agent.",
  "",
  "How it works:",
  "- Pass an overall reason (1-2 sentences in the user's language) and 1-20 files, each with path, operation (upsert/delete), summary, and optional details.",
  "- The host verifies every path (workspace-internal, document extension, duplicate check, disk state, project deny rules) before showing ONE confirmation card with checkboxes.",
  "- After approval, you may use Write/Edit on the approved upsert files for the rest of this turn. Approved delete files are removed directly by the host; do not run shell delete commands for them.",
  "- If the user denies or partially approves, do NOT repeat the same RequestDocEdit in the same turn without a new user message; work only on approved items or adjust based on feedback.",
].join("\n");

export const requestDocEditToolHandler = async (
  input: unknown,
  context: ToolExecutionContext,
): Promise<RequestDocEditOutput> => {
  const parsed = RequestDocEditInputSchema.safeParse(input);
  if (!parsed.success) {
    return {
      status: "rejected",
      message: `Invalid RequestDocEdit input: ${
        parsed.error.issues[0]?.message ?? "schema validation failed"
      }`,
    };
  }
  if (!context.requestDocEdit) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      "RequestDocEdit is not configured for this runtime",
      { context: { toolCallId: context.toolCallId }, recoverable: true },
    );
  }
  // 修复依据（docs/specs/intent-doc-edit-gate-and-remove-experiments.md §2.6）：
  // 必须把执行器的取消信号与真实 toolCallId 透传给总卡执行器，否则用户取消/超时后挂在
  // permissionBroker 上的旧总卡收不到 abort、不发 PermissionResolved 而僵留 UI，事件里的
  // toolCallId 也会退化成随机 req_doc_edit_* 与对话流真实工具行脱节。
  return await context.requestDocEdit(parsed.data, {
    abortSignal: context.abortSignal,
    toolCallId: context.toolCallId,
    traceContext: context.traceContext,
  });
};

export function formatRequestDocEditModelContent(output: unknown): string {
  const result = output as RequestDocEditOutput;
  const lines = [result.message];
  if (result.approvedUpsertPaths?.length) {
    lines.push(`Approved upsert paths: ${result.approvedUpsertPaths.join(", ")}`);
  }
  if (result.deletedPaths?.length) {
    lines.push(`Deleted paths: ${result.deletedPaths.join(", ")}`);
  }
  if (result.rejectedPaths?.length) {
    lines.push(`Not approved paths: ${result.rejectedPaths.join(", ")}`);
  }
  if (result.feedback) lines.push(`User feedback: ${result.feedback}`);
  return lines.join("\n");
}

export const requestDocEditToolEntry: ToolEntry = {
  capability:
    "Request batch approval before creating, modifying, or deleting workspace documents in Intent mode",
  metadata: {
    alwaysLoad: true,
    name: REQUEST_DOC_EDIT_TOOL_NAME,
    searchHint: "request batch approval for workspace document edits in Intent mode",
    description: REQUEST_DOC_EDIT_DESCRIPTION,
    readOnly: false,
    destructive: false,
    concurrentSafe: false,
    allowedInPlanMode: true,
    maxOutputBytes: MAX_REQUEST_DOC_EDIT_MODEL_BYTES,
    sideEffectScope: "workspace",
    riskLevel: "medium",
    needsApproval: false,
  },
  handler: requestDocEditToolHandler,
  formatModelContent: formatRequestDocEditModelContent,
  inputSchema: RequestDocEditInputJsonSchema,
  outputSchema: RequestDocEditOutputJsonSchema,
  runtimeInputSchema: RequestDocEditInputSchema,
  runtimeOutputSchema: RequestDocEditOutputSchema,
  permission: {
    permission: "intent.docEdit",
    reason: "RequestDocEdit shows a batch approval card before any document change is applied",
    riskLevel: "medium",
    sideEffectScope: "workspace",
    needsApproval: false,
    patternSources: ["toolName", "input"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: MAX_REQUEST_DOC_EDIT_MODEL_BYTES,
    maxModelBytes: MAX_REQUEST_DOC_EDIT_MODEL_BYTES,
    strategy: "truncate",
    preview: { maxBytes: MAX_REQUEST_DOC_EDIT_MODEL_BYTES, direction: "head" },
  },
  // 修复根因（docs/specs/intent-doc-edit-gate-and-remove-experiments.md §2.6）：
  // PermissionService.checkIntentMode 对 RequestDocEdit 直接 allow（mode.intent.docEditRequest），
  // 人工阅读总卡发生在 handler 内部。原 30_000ms 写死超时会让用户多看 30 秒就抛可恢复的 TOOL_TIMEOUT，
  // 模型随即重试并重复弹出多张总卡。与 agent.ts / escalate.ts / plugin-discovery.ts 对齐为无墙钟超时，
  // 等待时长完全由 permissionTimeoutMs 与取消信号控制，绝不触发 30 秒 TOOL_TIMEOUT。
  timeout: { kind: "none" },
  cancellation: {
    supported: true,
    cleanup: "none",
    userVisibleMessage: "RequestDocEdit was cancelled before the approval card was resolved",
  },
  trace: {
    required: true,
    propagateToAdapters: false,
    recordInput: "summary",
    recordOutput: "summary",
  },
};
