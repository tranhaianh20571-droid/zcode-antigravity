import { join } from "node:path";
import { resolveWorkspacePlansDir } from "@zcode/shared/managed-worktree";
import {
  CoreErrorType,
  PLAN_MODE_MAX_PLAN_CHARS,
  createCoreError,
  isFileSystemPortError,
  type FileSystemPort,
  type SessionId,
  type TraceContext,
} from "@zcode/contracts";
import {
  systemReminderAttachmentEntry,
  type RuntimeMessageEntry,
} from "../../agent/message-history.js";

const PLAN_FILE_REFERENCE_MAX_BYTES = PLAN_MODE_MAX_PLAN_CHARS * 4 + 1024;

/**
 * ExitPlanMode 临时计划文件落盘路径（docs/specs/intent-doc-edit-gate-and-remove-experiments.md §2.5）：
 * <dataBaseDir>/.zcode/plans/<workspace-key>/plan-<sessionId>.md，绝不写入 <workspaceRoot>/.zcode/plans/
 * 污染项目 Git 工作区。身份键遵循 workspaceIdentity?.trim() || workspacePath，缺省回退 workspaceRoot。
 */
export function resolveApprovedPlanFilePath(input: {
  sessionId: SessionId | string;
  workspaceRoot: string;
  dataBaseDir?: string;
  workspaceKey?: string;
  workspaceIdentity?: string;
  workspacePath?: string;
}): string {
  const workspaceKey =
    input.workspaceKey?.trim() ||
    input.workspaceIdentity?.trim() ||
    input.workspacePath?.trim() ||
    input.workspaceRoot;
  const plansDir = resolveWorkspacePlansDir({
    dataBaseDir: input.dataBaseDir,
    workspaceKey,
    workspacePath: input.workspacePath ?? input.workspaceRoot,
  });
  return join(plansDir, `plan-${sanitizePlanFileSessionId(input.sessionId)}.md`);
}

/**
 * 历史旧路径 <workspaceRoot>/.zcode/plans/plan-<sessionId>.md：仅用于只读向后兼容回退
 * （readApprovedPlanFileReferenceEntry 在新路径 not_found 时静默尝试），绝不向旧路径写入。
 */
export function resolveLegacyApprovedPlanFilePath(input: {
  sessionId: SessionId | string;
  workspaceRoot: string;
}): string {
  return join(
    input.workspaceRoot,
    ".zcode",
    "plans",
    `plan-${sanitizePlanFileSessionId(input.sessionId)}.md`,
  );
}

export async function writeApprovedPlanFile(input: {
  abortSignal?: AbortSignal;
  dataBaseDir?: string;
  fileSystemPort: FileSystemPort;
  plan: string;
  sessionId: SessionId | string;
  traceContext?: TraceContext;
  workspaceKey?: string;
  workspaceIdentity?: string;
  workspacePath?: string;
  workspaceRoot: string;
}): Promise<{ path: string }> {
  if (!input.plan.trim()) {
    throw createCoreError(CoreErrorType.InvalidInput, "ExitPlanMode plan cannot be empty", {
      recoverable: true,
    });
  }

  const path = resolveApprovedPlanFilePath(input);
  await input.fileSystemPort.writeTextFile(
    {
      atomic: true,
      content: input.plan,
      createParents: true,
      encoding: "utf8",
      path,
      trace: input.traceContext,
    },
    { signal: input.abortSignal },
  );
  return { path };
}

export async function readApprovedPlanFileReferenceEntry(input: {
  abortSignal?: AbortSignal;
  dataBaseDir?: string;
  fileSystemPort: FileSystemPort;
  sessionId: SessionId | string;
  traceContext?: TraceContext;
  workspaceKey?: string;
  workspaceIdentity?: string;
  workspacePath?: string;
  workspaceRoot: string;
}): Promise<RuntimeMessageEntry | undefined> {
  const readPath = async (path: string): Promise<string | undefined> => {
    try {
      const read = await input.fileSystemPort.readTextFile(
        {
          maxBytes: PLAN_FILE_REFERENCE_MAX_BYTES,
          path,
          trace: input.traceContext,
        },
        { signal: input.abortSignal },
      );
      return read.content;
    } catch (error) {
      if (isFileSystemPortError(error) && error.code === "not_found") return undefined;
      throw error;
    }
  };
  // 优先读新路径（<dataBaseDir>/.zcode/plans/<workspace-key>/）；仅 not_found 时静默只读回退历史旧路径。
  let path = resolveApprovedPlanFilePath(input);
  let content = await readPath(path);
  if (content === undefined) {
    const legacyPath = resolveLegacyApprovedPlanFilePath({
      sessionId: input.sessionId,
      workspaceRoot: input.workspaceRoot,
    });
    content = await readPath(legacyPath);
    path = legacyPath;
  }
  if (content === undefined || !content.trim()) return undefined;
  return systemReminderAttachmentEntry(
    "plan_file_reference",
    formatPlanFileReference({ planContent: content, planFilePath: path }),
  );
}

export function formatPlanFileReference(input: {
  planContent: string;
  planFilePath: string;
}): string {
  return [
    `A plan file exists from plan mode at: ${input.planFilePath}`,
    "",
    "Plan contents:",
    "",
    input.planContent,
    "",
    "If this plan is relevant to the current work and not already complete, continue working on it.",
  ].join("\n");
}

function sanitizePlanFileSessionId(sessionId: SessionId | string): string {
  const sanitized = String(sessionId)
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!sanitized) {
    throw createCoreError(
      CoreErrorType.InvalidInput,
      "Session id cannot produce a plan file name",
      {
        recoverable: false,
      },
    );
  }
  return sanitized;
}
