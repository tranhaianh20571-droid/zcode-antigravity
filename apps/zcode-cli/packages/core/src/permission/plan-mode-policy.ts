import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import nodePath from "node:path";
import type { IntentGrant } from "@zcode/contracts";
import { computeInteractionArtifactVersion } from "@zcode/shared/zcode-protocol-v4";
import { parseStructuredPatch } from "../tool/patch-parser.js";
import { isSelectionSideChatReadOnlyAllowedTool } from "../runtime/helpers/tool-allowlist.js";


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
  /** 独立固定实验目录（<dataBaseDir>/.zcode/experiments/<workspace-slug>-<hash12>/）。 */
  experimentsDirectory?: string;
  /** 子代理 session 不放宽任何 Plan 写入。 */
  runtimeScope?: PlanArtifactRuntimeScope;
}

interface AllowedArtifactRoot {
  realPath: string;
  allowGenUiExtensions: boolean;
  /** 独立实验目录：允许任意扩展名（含无扩展名）的写/改/删。 */
  allowAnyExtension?: boolean;
}

/**
 * 判断一次写/改/删文件类工具调用是否全部落在独立实验目录（或会话 Gen UI 目录）内。
 * 返回命中分类：experiments（实验目录任意扩展名）或 gen_ui（会话 Gen UI 目录）；
 * 不在两者内返回 undefined。供 Intent 模式意图层免审批边界使用。
 */
export type IntentAllowedWriteScope = "experiments" | "gen_ui";

export interface IntentAllowedWriteCheckInput {
  toolName: string;
  input: unknown;
  workingDirectory: string;
  workspaceRoot: string;
  genUiOutputDirectory?: string;
  experimentsDirectory?: string;
  runtimeScope?: PlanArtifactRuntimeScope;
}

/** 写/改/删文件类工具集合（与 PLAN_ARTIFACT_WRITE_TOOL_NAMES 同口径；Intent 模式下越界走 ask）。 */
export function isIntentFileMutationToolName(toolName: string): boolean {
  return PLAN_ARTIFACT_WRITE_TOOL_NAMES.has(toolName);
}

/** 归一 IntentGrant 目标路径：解析真实路径（含符号链接/联接点）并统一斜杠；无法解析 fail closed。 */
function resolveIntentGrantPathKey(value: string): string | undefined {
  if (value.includes("\0")) return undefined;
  const real = resolveRealPathWithMissingTail(nodePath.resolve(value));
  if (!real) return undefined;
  const normalized = nodePath.normalize(real).replace(/\\/gu, "/").replace(/\/+$/u, "");
  return /^[a-zA-Z]:\//u.test(normalized) ? normalized.toLowerCase() : normalized;
}

/** target 是否位于任一已批准路径（文件或目录前缀）内。 */
export function isTargetWithinGrant(target: string, allowedPaths: readonly string[]): boolean {
  const targetKey = resolveIntentGrantPathKey(target);
  if (!targetKey) return false;
  return allowedPaths.some((allowed) => {
    const allowedKey = resolveIntentGrantPathKey(allowed);
    return Boolean(allowedKey) && (targetKey === allowedKey || targetKey.startsWith(`${allowedKey}/`));
  });
}

/**
 * 当前 turn 是否持有覆盖给定 scope（及可选目标路径）的 IntentGrant。
 * 带 targetPaths 的窄租约要求目标和已知；未知/无目标（例如无法解析的补丁）不能借用窄租约。
 */
export function hasIntentGrantMatch(
  grants: readonly IntentGrant[] | undefined,
  scopes: readonly IntentGrant["scope"][],
  targets: readonly string[],
): boolean {
  if (!grants || grants.length === 0) return false;
  for (const grant of grants) {
    if (!scopes.includes(grant.scope)) continue;
    if (!grant.targetPaths?.length) return true;
    if (targets.length > 0 && targets.every((target) => isTargetWithinGrant(target, grant.targetPaths!)))
      return true;
  }
  return false;
}

/** 提取文件写入工具（含 ApplyPatch 补丁内全部目标）的规范化绝对目标路径；无法解析返回空。 */
export function extractFileMutationTargets(
  toolName: string,
  input: unknown,
  workingDirectory: string,
): string[] {
  const rawTargets = extractWriteTargets(toolName, input);
  if (!rawTargets) return [];
  return rawTargets.map((target) => {
    if (target.includes("\0")) return target;
    return nodePath.normalize(
      nodePath.isAbsolute(target) ? target : nodePath.resolve(workingDirectory, target),
    );
  });
}

export function classifyIntentAllowedWrite(input: IntentAllowedWriteCheckInput): IntentAllowedWriteScope | undefined {
  if (input.runtimeScope === "subagent") return undefined;
  if (!isIntentFileMutationToolName(input.toolName)) return undefined;
  const workingDirectory = normalizeAbsolutePath(input.workingDirectory);
  const workspaceRoot = normalizeAbsolutePath(input.workspaceRoot);
  if (!workingDirectory || !workspaceRoot) return undefined;
  const workspaceReal = resolveRealPathWithMissingTail(workspaceRoot);
  if (!workspaceReal) return undefined;
  const experimentsDirectory = input.experimentsDirectory?.trim();
  const genUiDirectory = input.genUiOutputDirectory?.trim();
  const roots: Array<AllowedArtifactRoot & { scope: IntentAllowedWriteScope }> = [];
  if (experimentsDirectory && !experimentsDirectory.includes("\0")) {
    const resolved = nodePath.isAbsolute(experimentsDirectory)
      ? nodePath.normalize(experimentsDirectory)
      : nodePath.resolve(workspaceRoot, experimentsDirectory);
    const realPath = resolveRealPathWithMissingTail(resolved);
    // 实验目录必须位于工作区之外；根路径经符号链接/联接点指向工作区时 fail closed。
    if (realPath && isPathOutsideRoot(workspaceReal, realPath)) {
      roots.push({ realPath, allowGenUiExtensions: false, allowAnyExtension: true, scope: "experiments" });
    }
  }
  if (genUiDirectory && !genUiDirectory.includes("\0")) {
    const resolved = nodePath.isAbsolute(genUiDirectory)
      ? nodePath.normalize(genUiDirectory)
      : nodePath.resolve(workspaceRoot, genUiDirectory);
    const realPath = resolveRealPathWithMissingTail(resolved);
    if (realPath) roots.push({ realPath, allowGenUiExtensions: true, allowAnyExtension: true, scope: "gen_ui" });
  }
  if (roots.length === 0) return undefined;
  const targets = extractWriteTargets(input.toolName, input.input);
  if (!targets || targets.length === 0) return undefined;
  let matched: IntentAllowedWriteScope | undefined;
  for (const target of targets) {
    const hit = resolveAllowedTarget(target, workingDirectory, roots);
    if (!hit) return undefined;
    const scope = roots.find((root) => isContainedWithin(root.realPath, hit.realPath))?.scope;
    if (!scope) return undefined;
    if (matched && matched !== scope) matched = "experiments";
    else matched = scope;
  }
  return matched;
}

function buildAllowedRoots(input: {
  workspaceRoot: string;
  workspaceReal: string;
  planArtifactDirectories?: readonly string[];
  genUiOutputDirectory?: string;
  experimentsDirectory?: string;
}): AllowedArtifactRoot[] {
  const roots: AllowedArtifactRoot[] = [];
  const addRoot = (path: string, allowGenUiExtensions: boolean, allowAnyExtension = false) => {
    const realPath = resolveRealPathWithMissingTail(path);
    if (realPath) roots.push({ realPath, allowGenUiExtensions, allowAnyExtension });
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

  // 独立固定实验目录：完全隔离在源码树外，允许任意扩展名（支持 .ts/.py/.html/.svg 等小实验与原型）。
  const experimentsDirectory = input.experimentsDirectory?.trim();
  if (experimentsDirectory && !experimentsDirectory.includes("\0")) {
    const resolvedExperiments = nodePath.isAbsolute(experimentsDirectory)
      ? nodePath.normalize(experimentsDirectory)
      : nodePath.resolve(input.workspaceRoot, experimentsDirectory);
    const realExperiments = resolveRealPathWithMissingTail(resolvedExperiments);
    // 实验目录根若经符号链接/联接点指向工作区（或位于工作区内），不能作为免审根。
    if (realExperiments && isPathOutsideRoot(input.workspaceReal, realExperiments)) {
      roots.push({ realPath: realExperiments, allowGenUiExtensions: false, allowAnyExtension: true });
    }
  }

  return roots;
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

  const allowed = roots.some((root) => {
    if (!isContainedWithin(root.realPath, realTarget)) return false;
    if (root.allowAnyExtension) return true;
    if (extension.length === 0) return false;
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
  experimentsDirectory?: string;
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
    experimentsDirectory: input.experimentsDirectory,
  });
  const resolved = resolveAllowedTarget(rawPath, workingDirectory, roots);
  if (!resolved) {
    return {
      ok: false,
      reason:
        "Review artifact must be an existing file inside the experiments directory, the session Gen UI directory, or an allowed planning artifact directory.",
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

function isPathOutsideRoot(root: string, candidate: string): boolean {
  return isOutsideRelativePath(nodePath.relative(root, candidate));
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

/** Intent 模式判定：显式 governanceMode 优先；旧调用方仅传 planEnabled 时按派生镜像兼容。 */
export function isIntentGovernanceContext(context: {
  mode: string;
  planEnabled?: boolean;
  governanceMode?: "native" | "intent";
}): boolean {
  if (context.governanceMode !== undefined) return context.governanceMode === "intent";
  if (context.planEnabled !== undefined) return context.planEnabled;
  return context.mode === "plan";
}

/** selection_side_chat 只读核对旁路：白名单工具且能力层确为只读。 */
export function resolveReadOnlyVerifyDenial(input: {
  toolName: string;
  readOnly: boolean;
  destructive: boolean;
}): string | undefined {
  if (!isSelectionSideChatReadOnlyAllowedTool(input.toolName)) {
    return `Tool ${input.toolName} is not allowed in read-only verification mode`;
  }
  if (!input.readOnly || input.destructive) {
    return `Tool ${input.toolName} is not read-only and cannot run in read-only verification mode`;
  }
  return undefined;
}
