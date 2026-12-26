// ============================================================
// Intent 纯文档修改白名单与路径防逃逸（单一事实源）
// ============================================================
//
// 规则来源：docs/specs/intent-doc-edit-gate-and-remove-experiments.md §2.2 / §2.3。
// - 纯文档精确白名单：.md / .mdx / .txt / .mmd / .mermaid（大小写不敏感，以 realpath 最终扩展名为准）。
// - 所有目标必须经 realpath（含不存在尾部祖先）证明严格落在 workspaceRoot 内且不等于 workspaceRoot。
// - 本模块被 PermissionService.checkIntentMode 与 evaluateExternalPermission 共用，保证原生与
//   Antigravity 双引擎判定完全同源；只做纯本地路径/磁盘判定，不持有状态。

import { lstatSync, statSync } from "node:fs";
import nodePath from "node:path";
import {
  extractFileMutationTargets,
  isContainedWithin,
  isIntentFileMutationToolName,
  resolveRealPathWithMissingTail,
  type PlanArtifactRuntimeScope,
} from "./plan-mode-policy.js";

export const INTENT_DOC_EDIT_ALLOWED_EXTENSIONS = [".md", ".mdx", ".txt", ".mmd", ".mermaid"] as const;
export const INTENT_DOC_EDIT_MAX_FILES = 20;
export const INTENT_DOC_EDIT_ALLOWED_EXTENSION_SET: ReadonlySet<string> = new Set(
  INTENT_DOC_EDIT_ALLOWED_EXTENSIONS,
);

export type IntentDocEditActualAction = "create" | "modify" | "delete";
export type IntentDocEditOperation = "upsert" | "delete";

export function isIntentDocEditAllowedExtension(filePath: string): boolean {
  const extension = nodePath.extname(filePath).toLowerCase();
  return extension.length > 0 && INTENT_DOC_EDIT_ALLOWED_EXTENSION_SET.has(extension);
}

/** 规范化已批准文档路径键：Windows 下统一小写，避免大小写差异绕过精确命中。 */
export function normalizeIntentApprovedDocPathKey(realPath: string): string {
  const normalized = nodePath.normalize(realPath);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export interface ValidateIntentDocEditTargetInput {
  rawPath: string;
  workingDirectory: string;
  workspaceRoot: string;
  operation: IntentDocEditOperation;
}

export type ValidateIntentDocEditTargetResult =
  | {
      ok: true;
      /** 规范化绝对路径（realpath 落点）。 */
      normalizedPath: string;
      realPathKey: string;
      /** 相对 workspaceRoot 的展示路径（正斜杠）。 */
      displayPath: string;
      /** 后端查磁盘算出的客观动作，不轻信模型口述。 */
      actualAction: IntentDocEditActualAction;
    }
  | { ok: false; reason: string };

function isNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function toPosixDisplayPath(workspaceReal: string, realTarget: string): string {
  const relative = nodePath.relative(workspaceReal, realTarget);
  return relative.split(nodePath.sep).join("/");
}

/**
 * 校验单个纯文档修改目标（预检与权限层共用）：
 * 1) 无空字节；相对路径按 workingDirectory 解析；
 * 2) realpath（含不存在尾部祖先）严格落在 workspaceRoot 内且不等于 workspaceRoot；
 * 3) 最终扩展名命中纯文档白名单；
 * 4) 目标存在时不得为目录；符号链接解析后仍须在工作区内且指向普通文件。
 */
export function validateIntentDocEditTarget(
  input: ValidateIntentDocEditTargetInput,
): ValidateIntentDocEditTargetResult {
  const rawPath = typeof input.rawPath === "string" ? input.rawPath.trim() : "";
  if (rawPath.length === 0) return { ok: false, reason: "File path must be a non-empty string." };
  if (rawPath.includes("\0")) return { ok: false, reason: "File path must not contain null bytes." };
  const workingDirectory = nodePath.normalize(input.workingDirectory);
  const workspaceRoot = nodePath.normalize(input.workspaceRoot);
  if (!nodePath.isAbsolute(workingDirectory) || !nodePath.isAbsolute(workspaceRoot)) {
    return { ok: false, reason: "Workspace root cannot be resolved for document edits." };
  }
  const workspaceReal = resolveRealPathWithMissingTail(workspaceRoot);
  if (!workspaceReal) return { ok: false, reason: "Workspace root cannot be resolved." };
  const resolvedTarget = nodePath.isAbsolute(rawPath)
    ? nodePath.normalize(rawPath)
    : nodePath.resolve(workingDirectory, rawPath);
  const realTarget = resolveRealPathWithMissingTail(resolvedTarget);
  if (!realTarget) {
    return { ok: false, reason: "Target path cannot be resolved safely." };
  }
  if (!isContainedWithin(workspaceReal, realTarget)) {
    return {
      ok: false,
      reason: "Target path must stay strictly inside the workspace root.",
    };
  }
  if (!isIntentDocEditAllowedExtension(realTarget)) {
    return {
      ok: false,
      reason: `Only document files (${INTENT_DOC_EDIT_ALLOWED_EXTENSIONS.join(", ")}) can be edited in Intent mode.`,
    };
  }

  // 磁盘客观事实：先看目标自身 lstat，区分不存在 / 目录 / 符号链接 / 普通文件。
  let exists = false;
  let isSymbolicLink = false;
  try {
    const targetStat = lstatSync(resolvedTarget);
    exists = true;
    if (targetStat.isDirectory()) {
      return { ok: false, reason: "Target path is a directory, not a document file." };
    }
    isSymbolicLink = targetStat.isSymbolicLink();
    if (!isSymbolicLink && !targetStat.isFile()) {
      return { ok: false, reason: "Target path is not a regular file." };
    }
  } catch (error) {
    if (!isNotFoundError(error)) {
      return { ok: false, reason: "Target path cannot be inspected." };
    }
  }

  if (exists) {
    if (isSymbolicLink) {
      // 符号链接必须解析到工作区内的普通文件；悬空或指向目录/工作区外一律拒绝。
      try {
        const realStat = statSync(realTarget);
        if (!realStat.isFile()) {
          return { ok: false, reason: "Target path is a directory, not a document file." };
        }
      } catch {
        return { ok: false, reason: "Target symbolic link cannot be resolved to a file." };
      }
      if (!isContainedWithin(workspaceReal, realTarget)) {
        return { ok: false, reason: "Target symbolic link points outside the workspace root." };
      }
    }
  }

  if (input.operation === "delete" && !exists) {
    return { ok: false, reason: "Delete target does not exist." };
  }

  const actualAction: IntentDocEditActualAction =
    input.operation === "delete" ? "delete" : exists ? "modify" : "create";

  return {
    ok: true,
    normalizedPath: realTarget,
    realPathKey: normalizeIntentApprovedDocPathKey(realTarget),
    displayPath: toPosixDisplayPath(workspaceReal, realTarget),
    actualAction,
  };
}

export type IntentDocMutationClassification = "approved" | "approval_required" | "not_doc";

export interface ClassifyIntentDocMutationInput {
  toolName: string;
  input: unknown;
  workingDirectory: string;
  workspaceRoot: string;
  /** 本轮已批准纯文档路径集合（规范化 realPathKey）。 */
  approvedDocPathKeys?: ReadonlySet<string> | readonly string[];
  runtimeScope?: PlanArtifactRuntimeScope;
}

/**
 * 写/改/删文件类工具在 Intent 模式下的纯文档分流（供 PermissionService 与 evaluateExternalPermission 共用）：
 * - "approved"：全部目标均为工作区内纯文档白名单且全部命中本轮已批准集合（主会话）；
 * - "approval_required"：全部目标均为工作区内纯文档白名单，但存在未获批路径；
 * - "not_doc"：任一目标非白名单扩展名/越出工作区/子代理/无法解析（继续走 directProjectMutationDenied）。
 */
export function classifyIntentDocMutation(
  input: ClassifyIntentDocMutationInput,
): IntentDocMutationClassification {
  if (!isIntentFileMutationToolName(input.toolName)) return "not_doc";
  if (input.runtimeScope === "subagent") return "not_doc";
  const targets = extractFileMutationTargets(
    input.toolName,
    input.input,
    input.workingDirectory,
  );
  if (targets.length === 0) return "not_doc";
  const approved =
    input.approvedDocPathKeys instanceof Set
      ? (input.approvedDocPathKeys as ReadonlySet<string>)
      : new Set(input.approvedDocPathKeys ?? []);
  let allApproved = true;
  for (const target of targets) {
    const validated = validateIntentDocEditTarget({
      rawPath: target,
      workingDirectory: input.workingDirectory,
      workspaceRoot: input.workspaceRoot,
      operation: "upsert",
    });
    if (!validated.ok) return "not_doc";
    if (!approved.has(validated.realPathKey)) allApproved = false;
  }
  return allApproved ? "approved" : "approval_required";
}
