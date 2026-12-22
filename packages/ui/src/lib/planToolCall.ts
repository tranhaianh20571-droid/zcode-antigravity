import type { IPlatformService, OpenInEditorOptions } from "@zcode/shared";
import type { PlanReviewAction, PlanReviewStage } from "@zcode/shared/zcode-protocol-v4";
import { logger } from "@/logger.js";
import { getPathLeaf, isAbsoluteFilePath, joinFilePath } from "@/lib/path.js";
import { resolveWorkspaceEditorSelection } from "@/lib/workspaceEditorSelection.js";

export interface PlanToolCallSource {
  input?: unknown;
  inputText?: string;
  output?: unknown;
  raw?: unknown;
}

export interface PlanToolCallContent {
  markdown?: string;
  planFilePath?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readStringField(
  value: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const candidate = value[key];
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }

  return undefined;
}

function resolvePlanFilePath(path: string | undefined, workspacePath: string) {
  if (!path) return undefined;
  return isAbsoluteFilePath(path) ? path : joinFilePath(workspacePath, path);
}

function extractPlanMarkdown(source: unknown, workspacePath: string): PlanToolCallContent {
  if (typeof source === "string" && source.trim().length > 0) {
    return { markdown: source.trim() };
  }
  if (!isRecord(source)) return {};

  const markdown = readStringField(source, ["plan", "text", "content"]);
  const planFilePath = resolvePlanFilePath(
    readStringField(source, ["planFilePath"]),
    workspacePath,
  );
  return markdown ? { markdown, planFilePath } : {};
}

export function extractPlanToolCallContent(
  toolCall: PlanToolCallSource,
  workspacePath: string,
): PlanToolCallContent {
  const inputContent = extractPlanMarkdown(toolCall.input, workspacePath);
  if (inputContent.markdown) return inputContent;

  if (toolCall.inputText?.trim()) {
    try {
      const content = extractPlanMarkdown(JSON.parse(toolCall.inputText), workspacePath);
      if (content.markdown) return content;
    } catch {
      // 流式 inputText 可能暂时不是完整 JSON；继续走 legacy raw fallback。
    }
  }

  const outputContent = extractPlanMarkdown(toolCall.output, workspacePath);
  if (outputContent.markdown) return outputContent;

  if (!isRecord(toolCall.raw)) return {};
  for (const candidate of [toolCall.raw.rawInput, toolCall.raw.rawOutput]) {
    const content = extractPlanMarkdown(candidate, workspacePath);
    if (content.markdown) return content;
  }

  const rawContent = Array.isArray(toolCall.raw.content) ? toolCall.raw.content : [];
  for (const entry of rawContent) {
    if (!isRecord(entry)) continue;
    const nested = isRecord(entry.content) ? entry.content : entry;
    const content = extractPlanMarkdown(nested, workspacePath);
    if (content.markdown) return content;
  }
  return {};
}

const MARKDOWN_H1_PATTERN = /^\s{0,3}#(?!#)\s+(.+?)\s*#*\s*$/m;
const MARKDOWN_LEADING_DECORATION = /^\s{0,3}(?:#{1,6}\s+|>\s*|[-*+]\s+)/;

/** 计划目录标题取首个 H1，否则取首个非空文本行。 */
export function getPlanDirectoryTitle(markdown: string): string | undefined {
  const h1 = MARKDOWN_H1_PATTERN.exec(markdown)?.[1]?.trim();
  if (h1) return h1;
  for (const line of markdown.split(/\r?\n/u)) {
    const title = line.replace(MARKDOWN_LEADING_DECORATION, "").trim();
    if (title) return title;
  }
  return undefined;
}

export function getPlanFileLabel(planFilePath?: string): string | undefined {
  return planFilePath ? getPathLeaf(planFilePath) : undefined;
}

export interface PlanReviewTicket {
  title: string;
  blockedBy: string[];
}

const PLAN_TICKET_ID_PATTERN =
  /^(?:\[?\s*)?(?:(?:ticket|task|story|slice|step|票|任务)\s*[-:#]?\s*\d+\b|(?:ticket|task|story|slice|step)\s*[-:#]?\s*[a-z](?=$|[\s:：,，;；)）\]】\-—]))|^\bt\d+\b|^#\d+\b/iu;
const PLAN_ORDERED_ITEM_PATTERN = /^\s*\d+[.)]\s+/u;
const PLAN_DEPENDENCY_MARKER_PATTERN = /(?:blocked\s+by|depends\s+on|依赖|阻塞于)/iu;
const PLAN_DEPENDENCY_CLAUSE_PATTERN =
  /(?:\*\*|__)?\s*(?:blocked\s+by|depends\s+on|依赖|阻塞于)\s*(?:\*\*|__)?\s*(?:[:：]\s*)?([^\n]*)/iu;
const PLAN_HEADING_PATTERN = /^(#{1,6})\s+(.+?)\s*#*\s*$/u;
const PLAN_LIST_ITEM_PATTERN = /^(\s*)(?:[-*+]|\d+[.)])\s+(.+?)\s*$/u;
const PLAN_CHECKBOX_PREFIX_PATTERN = /^\[[ xX]\]\s*/u;

/** 从计划审批请求 schema 读取计划正文（V4 adapter 与 legacy 投影写入 schema.plan）。 */
export function readPlanApprovalPlanText(request: { schema?: unknown }): string | undefined {
  if (!isRecord(request.schema)) return undefined;
  const plan = request.schema.plan;
  return typeof plan === "string" && plan.trim().length > 0 ? plan.trim() : undefined;
}

function normalizePlanDependencies(raw: string): string[] {
  const cleaned = raw.replace(/[*_`]/gu, "").trim().replace(/[)\]】]+$/u, "").trim();
  if (!cleaned || /^(?:none|n\/a|na|无|没有|-)$/iu.test(cleaned)) return [];
  return cleaned
    .split(/[,，;；、]|\s+(?:and|和)\s+/iu)
    .map((dependency) => dependency.trim().replace(/^[-*+]\s+/u, ""))
    .filter(
      (dependency) =>
        dependency.length > 0 && !/^(?:none|n\/a|na|无|没有)$/iu.test(dependency),
    );
}

function readPlanDependenciesFromLine(line: string): { title: string; dependencies: string[] } {
  const match = PLAN_DEPENDENCY_CLAUSE_PATTERN.exec(line);
  if (!match) return { title: line, dependencies: [] };
  const dependencies = normalizePlanDependencies(match[1] ?? "");
  const title = line
    .slice(0, match.index)
    .concat(line.slice(match.index + match[0].length))
    .replace(/[*_`]/gu, "")
    .replace(/[\s\-–—:：]*[（([【]\s*$/u, "")
    .trim();
  return {
    title: title || line.replace(/[*_`]/gu, "").trim(),
    dependencies,
  };
}

function readPlanTicketTitle(title: string): string {
  return readPlanDependenciesFromLine(title).title.replace(/\s+/gu, " ").trim();
}

function readInlinePlanDependencies(lines: readonly string[]): string[] {
  const dependencies: string[] = [];
  for (const line of lines) {
    for (const dependency of readPlanDependenciesFromLine(line).dependencies) {
      if (!dependencies.includes(dependency)) dependencies.push(dependency);
    }
  }
  return dependencies;
}

function planLineIndent(line: string): number {
  const match = /^\s*/u.exec(line);
  return (match?.[0] ?? "").replace(/\t/gu, "  ").length;
}

function parsePlanListTickets(lines: readonly string[]): PlanReviewTicket[] {
  const listLines = lines
    .map((line) => ({ line, indent: planLineIndent(line) }))
    .filter(({ line }) => PLAN_LIST_ITEM_PATTERN.test(line));
  if (listLines.length === 0) return [];
  const minIndent = Math.min(...listLines.map(({ indent }) => indent));
  const tickets: PlanReviewTicket[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const match = PLAN_LIST_ITEM_PATTERN.exec(line);
    if (!match || planLineIndent(line) !== minIndent) continue;
    const indent = planLineIndent(line);
    const text = (match[2] ?? "").replace(PLAN_CHECKBOX_PREFIX_PATTERN, "").trim();
    if (!text) continue;
    const continuationLines: string[] = [];
    let nextIndex = index + 1;
    while (nextIndex < lines.length) {
      const nextLine = lines[nextIndex]!;
      if (!nextLine.trim() || PLAN_HEADING_PATTERN.test(nextLine)) break;
      if (planLineIndent(nextLine) <= indent) break;
      continuationLines.push(nextLine.trim().replace(/^[-*+]\s+/u, ""));
      nextIndex += 1;
    }
    const inlineDependencies = readPlanDependenciesFromLine(text);
    const dependencies = [...inlineDependencies.dependencies];
    for (const dependency of readInlinePlanDependencies(continuationLines)) {
      if (!dependencies.includes(dependency)) dependencies.push(dependency);
    }
    const hasDependencyMarker =
      PLAN_DEPENDENCY_MARKER_PATTERN.test(text) ||
      continuationLines.some((continuation) => PLAN_DEPENDENCY_MARKER_PATTERN.test(continuation));
    if (
      !PLAN_TICKET_ID_PATTERN.test(text) &&
      !PLAN_ORDERED_ITEM_PATTERN.test(line) &&
      !hasDependencyMarker &&
      dependencies.length === 0
    ) {
      continue;
    }
    tickets.push({
      title: readPlanTicketTitle(inlineDependencies.title || text),
      blockedBy: dependencies,
    });
    index = nextIndex - 1;
  }
  return tickets;
}

function parsePlanHeadingTickets(lines: readonly string[]): PlanReviewTicket[] {
  const headings = lines
    .map((line, index) => {
      const match = PLAN_HEADING_PATTERN.exec(line);
      if (!match) return null;
      const level = (match[1] ?? "").length;
      if (level < 2) return null;
      return { index, level, title: match[2] ?? "" };
    })
    .filter((heading): heading is { index: number; level: number; title: string } =>
      heading !== null,
    );
  if (headings.length === 0) return [];
  const blocks = headings.map((heading, headingIndex) => {
    const nextHeading = headings[headingIndex + 1];
    const directEnd = nextHeading?.index ?? lines.length;
    const directLines = lines.slice(heading.index + 1, directEnd);
    const hasChildHeading = Boolean(nextHeading && nextHeading.level > heading.level);
    const inline = readPlanDependenciesFromLine(heading.title);
    const dependencies = [...inline.dependencies];
    for (const dependency of readInlinePlanDependencies(directLines)) {
      if (!dependencies.includes(dependency)) dependencies.push(dependency);
    }
    return {
      title: readPlanTicketTitle(inline.title || heading.title),
      ticketLike:
        PLAN_TICKET_ID_PATTERN.test(heading.title) ||
        PLAN_DEPENDENCY_MARKER_PATTERN.test(heading.title) ||
        dependencies.length > 0,
      hasChildHeading,
      dependencies,
    };
  });
  const filtered = blocks.filter(
    (block) => !block.hasChildHeading || block.ticketLike || block.dependencies.length > 0,
  );
  const hasTicketSignal = filtered.some(
    (block) => block.ticketLike || block.dependencies.length > 0,
  );
  const selected = hasTicketSignal
    ? filtered.filter((block) => block.ticketLike || block.dependencies.length > 0)
    : filtered;
  return selected.map((block) => ({ title: block.title, blockedBy: block.dependencies }));
}

/**
 * 解析 Tickets 计划正文中的 Markdown 标题/列表与 Blocked by 依赖（不引入额外依赖）。
 * 无法识别出票时返回 null，审阅卡片退回 document 展示。
 */
export function parsePlanReviewTickets(markdown: string | undefined): PlanReviewTicket[] | null {
  if (!markdown?.trim()) return null;
  const lines = markdown.split(/\r?\n/u);
  const listTickets = parsePlanListTickets(lines);
  if (listTickets.length > 0) return listTickets;
  const headingTickets = parsePlanHeadingTickets(lines);
  return headingTickets.length > 0 ? headingTickets : null;
}

export interface PlanReviewActionLabelInput {
  stage?: PlanReviewStage;
  label?: string;
  hasNextStage?: boolean;
  hasIntentGrant?: boolean;
}

/** 审阅卡片动作文案：方法论中立，不按 Spec/Tickets 硬编码；Intent 租约申请使用明确意图文案。 */
export function getPlanReviewActionLabelId(
  action: PlanReviewAction,
  gate: PlanReviewActionLabelInput = {},
): string {
  switch (action) {
    case "approveContinue":
      return "chat.planReview.action.approveContinue";
    case "approveImplement":
      return gate.hasIntentGrant
        ? "chat.planReview.action.approveIntent"
        : "chat.planReview.action.approveImplement";
    case "saveOnly":
      return "chat.planReview.action.saveOnly";
    case "refine":
      return "chat.planReview.action.refine";
  }
}

export function getPlanReviewPrimaryAction(
  gate: PlanReviewActionLabelInput = {},
): PlanReviewAction {
  const hasNextStage = gate.hasNextStage ?? gate.stage === "spec";
  return hasNextStage ? "approveContinue" : "approveImplement";
}

/** 用当前平台可用的编辑器打开 Plan 审阅闸门 artifacts 文件（失败只记日志，不中断审批交互）。 */
export async function openPlanReviewArtifact(options: {
  platform: Pick<IPlatformService, "getInstalledEditors" | "openInEditor">;
  artifactPath: string;
  workspaceIdentity?: string;
  remoteTarget?: OpenInEditorOptions["remoteTarget"];
}): Promise<void> {
  const { platform, artifactPath, workspaceIdentity, remoteTarget } = options;
  try {
    const installedEditors = await platform.getInstalledEditors();
    const selection = resolveWorkspaceEditorSelection({
      installedEditors,
      selectedEditorId: null,
      remoteTarget,
    });
    const editor = selection.selectedEditor;
    if (!editor) {
      logger.warn("[v4-interaction] 没有可打开规划产物的编辑器", { artifactPath });
      return;
    }
    const result = await platform.openInEditor(editor.id, artifactPath, {
      pathKind: "file",
      ...(remoteTarget ? { remoteTarget } : {}),
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
    });
    if (!result.success) {
      logger.warn("[v4-interaction] 打开规划产物失败", {
        artifactPath,
        editorId: editor.id,
        error: result.error ?? "unknown-error",
      });
    }
  } catch (error) {
    logger.warn("[v4-interaction] 打开规划产物异常", {
      artifactPath,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
