import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import nodePath from "node:path";
import {
  ENTER_PLAN_MODE_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
  type CollaborationMode,
} from "@zcode/contracts";
import { computeInteractionArtifactVersion } from "@zcode/shared/zcode-protocol-v4";
import { parseStructuredPatch } from "../tool/patch-parser.js";

interface PlanModeTransitionContext {
  toolName: string;
  mode: CollaborationMode;
  planEnabled?: boolean;
  prePlanMode?: Exclude<CollaborationMode, "plan">;
  /** 会话运行时偏好：false 时模型不能自动调用 EnterPlanMode（只能由用户手动开启）。 */
  planAutoEnterEnabled?: boolean;
}

export interface PlanModeTransitionPermission {
  behavior: "allow" | "deny";
  reason: string;
  ruleId: string;
}

export function resolvePlanModeTransitionPermission(
  context: PlanModeTransitionContext,
): PlanModeTransitionPermission | undefined {
  if (context.toolName === ENTER_PLAN_MODE_TOOL_NAME) {
    if (context.planAutoEnterEnabled === false) {
      return {
        behavior: "deny",
        reason:
          "Automatic plan mode entry is disabled for this session. Ask the user to switch to plan mode manually.",
        ruleId: "mode.plan.autoEnterDisabled",
      };
    }
    return {
      behavior: "allow",
      reason: "EnterPlanMode switches to plan mode without a permission prompt",
      ruleId: "tool.plan.enter",
    };
  }

  if (
    context.toolName === EXIT_PLAN_MODE_TOOL_NAME &&
    !(context.planEnabled ?? context.mode === "plan")
  ) {
    return {
      behavior: "deny",
      reason: "ExitPlanMode can only be used while plan mode is active",
      ruleId: "mode.plan.exitOnly",
    };
  }

  return undefined;
}
// ============================================================
// Plan 态规划产物白名单路径校验
// ============================================================
//
// 设计原因：
// - Plan 态原本一律拒绝所有非只读写入，但规划阶段需要落盘 Spec、Tickets、设计稿等
//   非源码产物；这里只对“文件写入类工具 + 明确白名单根 + 文档/数据扩展名”放行，其余
//   一律交回原有 mode.plan.nonReadOnly 拒绝。
// - 权限层必须防路径穿越与符号链接/Windows 联接点逃逸，所以不能只做字符串前缀比较：
//   先规范化目标路径，再对目标或最近已存在的祖先做 realpath，最后用白名单根的 realpath
//   做包含判定。任一步无法判定都按拒绝处理（fail closed）。
// - 白名单根包含工作区固定目录、会话运行时偏好配置的工作区相对目录（校验后不得指向
//   工作区外或工作区根本身），以及会话隔离的 Gen UI 输出目录（可能在工作区外）。
// - 子代理、Bash/Shell 与 MCP 不经过这里放宽：子代理由 runtimeScope 显式排除，Bash/MCP
//   不在文件写入工具集合内，仍走各自既有权限规则。

/** 工作区内固定的规划产物目录（相对工作区根）。 */
const FIXED_PLAN_ARTIFACT_DIRECTORIES = [".zcode/plans", "docs/issues", ".scratch"] as const;

/** 规划白名单内允许的文档/数据扩展名。 */
const PLAN_ARTIFACT_EXTENSIONS: ReadonlySet<string> = new Set([
  ".md",
  ".markdown",
  ".txt",
  ".json",
  ".yaml",
  ".yml",
]);

/** Gen UI 输出目录除文档/数据外额外允许的前端与图片产物扩展名。 */
const GEN_UI_EXTRA_EXTENSIONS: ReadonlySet<string> = new Set([
  ".html",
  ".css",
  ".svg",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
]);

/** 支持逐个目标路径提取的文件写入类工具。 */
const PLAN_ARTIFACT_WRITE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "Write",
  "Edit",
  "MultiEdit",
  "ApplyPatch",
]);

export type PlanArtifactRuntimeScope = "main" | "subagent";

export interface PlanArtifactWriteCheckInput {
  toolName: string;
  input: unknown;
  /** 相对路径的工具执行落点基准（与 Write/Edit 的 resolveWorkspacePath 一致）。 */
  workingDirectory: string;
  /** 工作区根；固定白名单目录与 planArtifactDirectories 均相对它解析。 */
  workspaceRoot: string;
  /** 会话运行时偏好：工作区相对的白名单目录（可包含用户自定义 tracker 目录）。 */
  planArtifactDirectories?: readonly string[];
  /** 会话隔离 Gen UI 输出目录（来自 resolveGenUiOutputDirectory）。 */
  genUiOutputDirectory?: string;
  /** 子代理 session 不放宽任何 Plan 写入。 */
  runtimeScope?: PlanArtifactRuntimeScope;
}

interface AllowedArtifactRoot {
  realPath: string;
  allowGenUiExtensions: boolean;
}

/** 是否是受白名单约束的文件写入类工具。 */
export function isPlanArtifactWriteToolName(toolName: string): boolean {
  return PLAN_ARTIFACT_WRITE_TOOL_NAMES.has(toolName);
}

/**
 * 判断一次 Plan 态文件写入是否全部落在允许的规划产物根内。
 * 返回 true 只表示可以继续交给底层权限模式判定，不代替底层审批。
 */
export function isPlanArtifactWriteAllowed(input: PlanArtifactWriteCheckInput): boolean {
  // 子代理派发的写入一律不因白名单放宽；它们仍由父会话 Plan 闸门拒绝。
  if (input.runtimeScope === "subagent") return false;
  if (!isPlanArtifactWriteToolName(input.toolName)) return false;

  const workingDirectory = normalizeAbsolutePath(input.workingDirectory);
  const workspaceRoot = normalizeAbsolutePath(input.workspaceRoot);
  if (!workingDirectory || !workspaceRoot) return false;

  const workspaceReal = resolveRealPathWithMissingTail(workspaceRoot);
  if (!workspaceReal) return false;

  const roots = buildAllowedRoots({
    workspaceRoot,
    workspaceReal,
    planArtifactDirectories: input.planArtifactDirectories,
    genUiOutputDirectory: input.genUiOutputDirectory,
  });
  if (roots.length === 0) return false;

  const targets = extractWriteTargets(input.toolName, input.input);
  if (!targets || targets.length === 0) return false;

  // 多文件工具（ApplyPatch）要求每个目标路径都独立通过校验，任一越界即整体拒绝。
  return targets.every((target) => isAllowedTarget(target, workingDirectory, roots));
}

function buildAllowedRoots(input: {
  workspaceRoot: string;
  workspaceReal: string;
  planArtifactDirectories?: readonly string[];
  genUiOutputDirectory?: string;
}): AllowedArtifactRoot[] {
  const roots: AllowedArtifactRoot[] = [];
  const addRoot = (path: string, allowGenUiExtensions: boolean) => {
    const realPath = resolveRealPathWithMissingTail(path);
    if (realPath) roots.push({ realPath, allowGenUiExtensions });
  };

  const addWorkspaceRoot = (path: string) => {
    const realRoot = resolveRealPathWithMissingTail(path);
    if (!realRoot) return;
    // 固定目录或配置目录若本身经符号链接/联接点指向工作区外（或根自身），不能作为白名单根。
    const realRelative = nodePath.relative(input.workspaceReal, realRoot);
    if (realRelative.length === 0 || isOutsideRelativePath(realRelative)) return;
    roots.push({ realPath: realRoot, allowGenUiExtensions: false });
  };

  for (const directory of FIXED_PLAN_ARTIFACT_DIRECTORIES) {
    addWorkspaceRoot(nodePath.resolve(input.workspaceRoot, directory));
  }

  for (const configured of input.planArtifactDirectories ?? []) {
    if (typeof configured !== "string") continue;
    const trimmed = configured.trim();
    if (trimmed.length === 0 || trimmed.includes("\0")) continue;
    // 会话偏好声明的是工作区相对路径；绝对路径、`..` 逃逸与工作区根自身都忽略（fail closed）。
    if (nodePath.isAbsolute(trimmed) || hasParentTraversalSegment(trimmed)) continue;
    const resolved = nodePath.resolve(input.workspaceRoot, trimmed);
    const relativeToWorkspace = nodePath.relative(input.workspaceRoot, resolved);
    if (relativeToWorkspace.length === 0 || isOutsideRelativePath(relativeToWorkspace)) continue;
    const realRoot = resolveRealPathWithMissingTail(resolved);
    if (!realRoot) continue;
    // 符号链接指向工作区外时，配置目录本身也不能进入白名单。
    const realRelative = nodePath.relative(input.workspaceReal, realRoot);
    if (realRelative.length === 0 || isOutsideRelativePath(realRelative)) continue;
    roots.push({ realPath: realRoot, allowGenUiExtensions: false });
  }

  const genUiDirectory = input.genUiOutputDirectory?.trim();
  if (genUiDirectory && !genUiDirectory.includes("\0")) {
    const resolvedGenUi = nodePath.isAbsolute(genUiDirectory)
      ? nodePath.normalize(genUiDirectory)
      : nodePath.resolve(input.workspaceRoot, genUiDirectory);
    addRoot(resolvedGenUi, true);
  }

  return roots;
}

function isAllowedTarget(
  rawTarget: string,
  workingDirectory: string,
  roots: readonly AllowedArtifactRoot[],
): boolean {
  return resolveAllowedTarget(rawTarget, workingDirectory, roots) !== undefined;
}

function resolveAllowedTarget(
  rawTarget: string,
  workingDirectory: string,
  roots: readonly AllowedArtifactRoot[],
): { absolutePath: string; realPath: string; extension: string } | undefined {
  if (rawTarget.includes("\0")) return undefined;
  const resolvedTarget = nodePath.isAbsolute(rawTarget)
    ? nodePath.normalize(rawTarget)
    : nodePath.resolve(workingDirectory, rawTarget);
  const realTarget = resolveRealPathWithMissingTail(resolvedTarget);
  if (!realTarget) return undefined;
  if (isExistingDirectory(realTarget)) return undefined;

  const extension = nodePath.extname(realTarget).toLowerCase();
  if (extension.length === 0) return undefined;

  const allowed = roots.some((root) => {
    if (!isContainedWithin(root.realPath, realTarget)) return false;
    if (PLAN_ARTIFACT_EXTENSIONS.has(extension)) return true;
    return root.allowGenUiExtensions && GEN_UI_EXTRA_EXTENSIONS.has(extension);
  });
  return allowed ? { absolutePath: resolvedTarget, realPath: realTarget, extension } : undefined;
}

export interface PlanReviewArtifactPathInput {
  rawPath: string;
  workingDirectory: string;
  workspaceRoot: string;
  planArtifactDirectories?: readonly string[];
  genUiOutputDirectory?: string;
  runtimeScope?: PlanArtifactRuntimeScope;
}

export type PlanReviewArtifactPathResult =
  | { ok: true; absolutePath: string; realPath: string; extension: string }
  | { ok: false; reason: string };

/**
 * ExitPlanMode artifacts 参数的白名单校验（与 Plan 写入白名单同一套根与扩展名规则）。
 * 只接受已存在且位于白名单目录内的具名文件；符号链接/联接点按真实落点判定，失败关闭。
 */
export function resolvePlanReviewArtifactPath(
  input: PlanReviewArtifactPathInput,
): PlanReviewArtifactPathResult {
  if (input.runtimeScope === "subagent") {
    return { ok: false, reason: "Subagents cannot submit plan review artifacts." };
  }
  const rawPath = typeof input.rawPath === "string" ? input.rawPath.trim() : "";
  if (rawPath.length === 0 || rawPath.includes("\0")) {
    return { ok: false, reason: "Plan artifact path must be a non-empty file path." };
  }
  const workingDirectory = normalizeAbsolutePath(input.workingDirectory);
  const workspaceRoot = normalizeAbsolutePath(input.workspaceRoot);
  if (!workingDirectory || !workspaceRoot) {
    return { ok: false, reason: "Plan artifact path cannot be resolved without a workspace." };
  }
  const workspaceReal = resolveRealPathWithMissingTail(workspaceRoot);
  if (!workspaceReal) {
    return { ok: false, reason: "Workspace root cannot be resolved for plan artifacts." };
  }
  const roots = buildAllowedRoots({
    workspaceRoot,
    workspaceReal,
    planArtifactDirectories: input.planArtifactDirectories,
    genUiOutputDirectory: input.genUiOutputDirectory,
  });
  const resolved = resolveAllowedTarget(rawPath, workingDirectory, roots);
  if (!resolved) {
    return {
      ok: false,
      reason:
        "Plan artifact must be an existing document/data file inside an allowed planning artifact directory.",
    };
  }
  if (isExistingDirectory(resolved.realPath)) {
    return { ok: false, reason: "Plan artifact path must point to a file, not a directory." };
  }
  return { ok: true, ...resolved };
}

export function hashPlanReviewArtifactContent(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

/**
 * 按当前磁盘内容重新计算 ExitPlanMode 审阅产物版本：计划正文 + reviewGate 各产物内容哈希 +
 * 摘要共同进入 artifactVersion（与 broker/projection 使用同一 computeInteractionArtifactVersion）。
 * 产物被修改或删除时返回不同版本（缺失文件用 "unreadable" 占位），供审批前复验拒绝旧批准。
 */
export function computeCurrentPlanReviewArtifactVersion(input: {
  toolName: string;
  input?: unknown;
  summary?: string;
  readContent?: (path: string) => string | undefined;
}): string {
  const readContent =
    input.readContent ??
    ((path: string) => {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return undefined;
      }
    });
  return computeInteractionArtifactVersion({
    toolName: input.toolName,
    input: refreshPlanReviewArtifactHashes(input.input, readContent),
    summary: input.summary,
  });
}

function refreshPlanReviewArtifactHashes(
  input: unknown,
  readContent: (path: string) => string | undefined,
): unknown {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const record = input as Record<string, unknown>;
  const reviewGate = record.reviewGate;
  if (!reviewGate || typeof reviewGate !== "object" || Array.isArray(reviewGate)) return input;
  const gateRecord = reviewGate as Record<string, unknown>;
  const artifacts = gateRecord.artifacts;
  if (!Array.isArray(artifacts) || artifacts.length === 0) return input;
  const refreshed = artifacts.map((artifact) => {
    if (!artifact || typeof artifact !== "object" || Array.isArray(artifact)) return artifact;
    const artifactRecord = artifact as Record<string, unknown>;
    if (typeof artifactRecord.path !== "string") return artifact;
    const content = readContent(artifactRecord.path);
    return {
      ...artifactRecord,
      contentHash:
        content === undefined ? "unreadable" : hashPlanReviewArtifactContent(content),
    };
  });
  return { ...record, reviewGate: { ...gateRecord, artifacts: refreshed } };
}

function extractWriteTargets(toolName: string, input: unknown): string[] | null {
  if (!input || typeof input !== "object") return null;
  const record = input as Record<string, unknown>;
  if (toolName === "Write" || toolName === "Edit" || toolName === "MultiEdit") {
    const filePath = record.file_path;
    if (typeof filePath !== "string" || filePath.length === 0) return null;
    return [filePath];
  }
  if (toolName === "ApplyPatch") {
    const patchText = record.patch_text;
    if (typeof patchText !== "string" || patchText.length === 0) return null;
    try {
      const sections = parseStructuredPatch(patchText);
      const targets: string[] = [];
      for (const section of sections) {
        targets.push(section.path);
        if (section.type === "update" && section.movePath) targets.push(section.movePath);
      }
      return targets.length > 0 ? targets : null;
    } catch {
      // 补丁无法解析时不放行；交给原模式或工具自身的 schema/解析错误处理。
      return null;
    }
  }
  return null;
}

function normalizeAbsolutePath(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.includes("\0")) return undefined;
  const normalized = nodePath.normalize(trimmed);
  return nodePath.isAbsolute(normalized) ? normalized : undefined;
}

function hasParentTraversalSegment(value: string): boolean {
  return value.split(/[\\/]/u).some((segment) => segment === "..");
}

function isOutsideRelativePath(relativePath: string): boolean {
  return (
    relativePath === ".." ||
    relativePath.startsWith(`..${nodePath.sep}`) ||
    nodePath.isAbsolute(relativePath)
  );
}

function isContainedWithin(root: string, target: string): boolean {
  const relativePath = nodePath.relative(root, target);
  return (
    relativePath.length > 0 &&
    !isOutsideRelativePath(relativePath) &&
    !nodePath.isAbsolute(relativePath)
  );
}

function isExistingDirectory(realPath: string): boolean {
  try {
    return statSync(realPath).isDirectory();
  } catch {
    // 目标通常尚未存在；其他错误也由后续写入/校验处理，这里只排除已知目录。
    return false;
  }
}

/**
 * 解析路径的真实路径；目标尚不存在时，对最近已存在的祖先做 realpath，再把不存在的尾部拼回。
 * 这样父目录或更上层是符号链接、Windows 联接点时，解析结果仍反映真实落点。
 * 悬空符号链接或无法判定的错误返回 undefined，由调用方拒绝。
 */
function resolveRealPathWithMissingTail(rawPath: string): string | undefined {
  let current = nodePath.resolve(rawPath);
  const missingSegments: string[] = [];

  for (;;) {
    let exists = false;
    try {
      lstatSync(current);
      exists = true;
    } catch (error) {
      if (!isNotFoundError(error)) return undefined;
    }

    if (exists) {
      try {
        const realAncestor = realpathSync.native(current);
        if (missingSegments.length === 0) return realAncestor;
        return nodePath.resolve(realAncestor, ...missingSegments.slice().reverse());
      } catch {
        // lstat 成功但 realpath 失败（如悬空符号链接）不能当成“路径尚不存在”继续向上走，
        // 否则写入可能沿符号链接落到白名单外。
        return undefined;
      }
    }

    const parent = nodePath.dirname(current);
    if (parent === current) return undefined;
    missingSegments.push(nodePath.basename(current));
    current = parent;
  }
}

function isNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}
