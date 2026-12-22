import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import nodePath from "node:path";
import type { IntentGrant } from "@zcode/contracts";
import { computeInteractionArtifactVersion } from "@zcode/shared/zcode-protocol-v4";
import { parseStructuredPatch } from "../tool/patch-parser.js";
import { isSelectionSideChatReadOnlyAllowedTool } from "../runtime/helpers/tool-allowlist.js";


// ============================================================
// Plan / Intent 路径边界校验（Intent 免审批写入 + ExitPlanMode 只读 artifacts）
// ============================================================
//
// 设计原因：
// - Intent 模式下只有独立固定实验目录与会话 Gen UI 目录内的写/改/删免审批；项目源码与其他
//   目录的写入统一交回意图授权浮层（ask），不再保留任何可配置的「规划文档目录」白名单。
// - 权限层必须防路径穿越与符号链接/Windows 联接点逃逸，所以不能只做字符串前缀比较：
//   先规范化目标路径，再对目标或最近已存在的祖先做 realpath，最后用白名单根的 realpath
//   做包含判定。任一步无法判定都按拒绝处理（fail closed）。
// - ExitPlanMode 的 artifacts 属于只读展示，允许引用工作区内任意已存在合法文件、独立实验
//   目录与会话 Gen UI 目录内的文件；仍保留 realpath 防逃逸、目录排除与拒绝子代理提交。
// - 子代理、Bash/Shell 与 MCP 不经过写入放行：子代理由 runtimeScope 显式排除，Bash/MCP
//   不在文件写入工具集合内，仍走各自既有权限规则。

/** 支持逐个目标路径提取的文件写入类工具。 */
const PLAN_ARTIFACT_WRITE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "Write",
  "Edit",
  "MultiEdit",
  "ApplyPatch",
]);

export type PlanArtifactRuntimeScope = "main" | "subagent";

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

export interface PlanReviewArtifactPathInput {
  rawPath: string;
  workingDirectory: string;
  workspaceRoot: string;
  genUiOutputDirectory?: string;
  experimentsDirectory?: string;
  runtimeScope?: PlanArtifactRuntimeScope;
}

export type PlanReviewArtifactPathResult =
  | { ok: true; absolutePath: string; realPath: string; extension: string }
  | { ok: false; reason: string };

/** ExitPlanMode artifacts 允许的只读文件根：工作区根 + 实验目录 + 会话 Gen UI 目录。 */
function buildReviewArtifactRoots(input: {
  workspaceRoot: string;
  workspaceReal: string;
  genUiOutputDirectory?: string;
  experimentsDirectory?: string;
}): string[] {
  const roots: string[] = [input.workspaceReal];
  const genUiDirectory = input.genUiOutputDirectory?.trim();
  if (genUiDirectory && !genUiDirectory.includes("\0")) {
    const resolvedGenUi = nodePath.isAbsolute(genUiDirectory)
      ? nodePath.normalize(genUiDirectory)
      : nodePath.resolve(input.workspaceRoot, genUiDirectory);
    const realGenUi = resolveRealPathWithMissingTail(resolvedGenUi);
    if (realGenUi) roots.push(realGenUi);
  }
  const experimentsDirectory = input.experimentsDirectory?.trim();
  if (experimentsDirectory && !experimentsDirectory.includes("\0")) {
    const resolvedExperiments = nodePath.isAbsolute(experimentsDirectory)
      ? nodePath.normalize(experimentsDirectory)
      : nodePath.resolve(input.workspaceRoot, experimentsDirectory);
    const realExperiments = resolveRealPathWithMissingTail(resolvedExperiments);
    // 实验目录根必须位于工作区之外；若经符号链接/联接点指向工作区内，不额外加入根
    // （其中的文件仍只能按工作区根规则被引用，不会扩大只读边界）。
    if (realExperiments && isPathOutsideRoot(input.workspaceReal, realExperiments)) {
      roots.push(realExperiments);
    }
  }
  return roots;
}

/** Intent 写入白名单根内允许的文档/数据扩展名（仅 allowAnyExtension=false 的根使用）。 */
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

function isExistingDirectory(realPath: string): boolean {
  try {
    return statSync(realPath).isDirectory();
  } catch {
    // 目标通常尚未存在；其他错误也由后续写入/校验处理，这里只排除已知目录。
    return false;
  }
}

function resolveExistingArtifactFile(
  rawTarget: string,
  workingDirectory: string,
  roots: readonly string[],
): { absolutePath: string; realPath: string; extension: string } | undefined {
  if (rawTarget.includes("\0")) return undefined;
  const resolvedTarget = nodePath.isAbsolute(rawTarget)
    ? nodePath.normalize(rawTarget)
    : nodePath.resolve(workingDirectory, rawTarget);
  const realTarget = resolveRealPathWithMissingTail(resolvedTarget);
  if (!realTarget) return undefined;
  try {
    if (!statSync(realTarget).isFile()) return undefined;
  } catch {
    // 目标不存在（含 `resolveRealPathWithMissingTail` 拼出的悬空尾部）一律拒绝。
    return undefined;
  }
  if (!roots.some((root) => isContainedWithin(root, realTarget))) return undefined;
  return {
    absolutePath: resolvedTarget,
    realPath: realTarget,
    extension: nodePath.extname(realTarget).toLowerCase(),
  };
}

/**
 * ExitPlanMode artifacts 参数的只读路径校验：允许引用工作区内任意已存在合法文件、
 * 独立实验目录内文件或会话 Gen UI 目录内文件；逐路径 realpath 防 `..`/符号链接/联接点逃逸、
 * 排除目录并拒绝子代理提交。失败关闭。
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
  const roots = buildReviewArtifactRoots({
    workspaceRoot,
    workspaceReal,
    genUiOutputDirectory: input.genUiOutputDirectory,
    experimentsDirectory: input.experimentsDirectory,
  });
  const resolved = resolveExistingArtifactFile(rawPath, workingDirectory, roots);
  if (!resolved) {
    return {
      ok: false,
      reason:
        "Review artifact must be an existing file inside the workspace, the experiments directory, or the session Gen UI directory.",
    };
  }
  return { ok: true, ...resolved };
}

export function hashPlanReviewArtifactContent(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

/**
 * 按当前磁盘内容重新计算 ExitPlanMode 历史审阅产物版本（兼容旧 pending interaction 的
 * 审批前复验）：计划正文 + reviewGate 各产物内容哈希 + 摘要共同进入 artifactVersion。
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
