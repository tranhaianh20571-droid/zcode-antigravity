import { getPathLeaf, isAbsoluteFilePath, joinFilePath } from "@/lib/path.js";

export interface PlanToolCallSource {
  input?: unknown;
  inputText?: string;
  output?: unknown;
  raw?: unknown;
}

export interface PlanToolCallContent {
  markdown?: string;
  planFilePath?: string;
  /** 单一自由卡片标签：优先自由 label，其次兼容 stage 映射，缺省 "Plan"。 */
  label: string;
  /** 只读关联文件（已解析的绝对或工作区相对路径，去重保序）。 */
  artifacts: string[];
}

const DEFAULT_PLAN_LABEL = "Plan";
const STAGE_LABEL_BY_VALUE: Readonly<Record<string, string>> = {
  plan: "Plan",
  spec: "Spec",
  tickets: "Tickets",
};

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

interface ExtractedPlanFields {
  markdown?: string;
  planFilePath?: string;
  label?: string;
  artifacts: string[];
}

function extractPlanFields(source: unknown, workspacePath: string): ExtractedPlanFields | undefined {
  if (typeof source === "string") {
    const trimmed = source.trim();
    return trimmed.length > 0 ? { markdown: trimmed, artifacts: [] } : undefined;
  }
  if (!isRecord(source)) return undefined;

  const markdown = readStringField(source, ["plan", "text", "content"]);
  const planFilePath = resolvePlanFilePath(
    readStringField(source, ["planFilePath"]),
    workspacePath,
  );
  const label = readPlanLabel(source);
  const artifacts = readPlanArtifacts(source, workspacePath);
  if (
    !markdown &&
    !planFilePath &&
    !label &&
    artifacts.length === 0
  ) {
    return undefined;
  }
  return {
    ...(markdown ? { markdown } : {}),
    ...(planFilePath ? { planFilePath } : {}),
    ...(label ? { label } : {}),
    artifacts,
  };
}

function readPlanLabel(source: Record<string, unknown>): string | undefined {
  const label = readStringField(source, ["label"]);
  if (label) return label;
  const reviewGate = isRecord(source.reviewGate) ? source.reviewGate : undefined;
  if (reviewGate) {
    const gateLabel = readStringField(reviewGate, ["label"]);
    if (gateLabel) return gateLabel;
    const gateStage = readStringField(reviewGate, ["stage"]);
    if (gateStage && STAGE_LABEL_BY_VALUE[gateStage]) return STAGE_LABEL_BY_VALUE[gateStage];
  }
  const stage = readStringField(source, ["stage"]);
  return stage ? STAGE_LABEL_BY_VALUE[stage] : undefined;
}

function readPlanArtifacts(source: Record<string, unknown>, workspacePath: string): string[] {
  const reviewGate = isRecord(source.reviewGate) ? source.reviewGate : undefined;
  const gateArtifacts = reviewGate?.artifacts;
  if (Array.isArray(gateArtifacts)) {
    const paths = gateArtifacts
      .map((artifact) => (isRecord(artifact) ? readStringField(artifact, ["path"]) : undefined))
      .filter((path): path is string => path !== undefined);
    if (paths.length > 0) return dedupeResolvedPaths(paths, workspacePath);
  }
  const rawArtifacts = source.artifacts;
  if (Array.isArray(rawArtifacts)) {
    const paths = rawArtifacts.filter(
      (artifact): artifact is string => typeof artifact === "string" && artifact.trim().length > 0,
    );
    return dedupeResolvedPaths(paths, workspacePath);
  }
  return [];
}

function dedupeResolvedPaths(paths: readonly string[], workspacePath: string): string[] {
  const result: string[] = [];
  for (const rawPath of paths) {
    const resolved = resolvePlanFilePath(rawPath.trim(), workspacePath);
    if (resolved && !result.includes(resolved)) result.push(resolved);
  }
  return result;
}

function collectPlanToolCallSources(toolCall: PlanToolCallSource): unknown[] {
  const sources: unknown[] = [toolCall.input];
  if (toolCall.inputText?.trim()) {
    try {
      sources.push(JSON.parse(toolCall.inputText));
    } catch {
      // 流式 inputText 可能暂时不是完整 JSON；继续走 legacy raw fallback。
    }
  }
  sources.push(toolCall.output);
  if (isRecord(toolCall.raw)) {
    sources.push(toolCall.raw.rawInput, toolCall.raw.rawOutput);
    const rawContent = Array.isArray(toolCall.raw.content) ? toolCall.raw.content : [];
    for (const entry of rawContent) {
      if (!isRecord(entry)) continue;
      sources.push(isRecord(entry.content) ? entry.content : entry);
    }
  }
  return sources;
}

export function extractPlanToolCallContent(
  toolCall: PlanToolCallSource,
  workspacePath: string,
): PlanToolCallContent {
  const sources = collectPlanToolCallSources(toolCall);
  let markdown: string | undefined;
  let planFilePath: string | undefined;
  let label: string | undefined;
  let artifacts: string[] = [];

  for (const source of sources) {
    const fields = extractPlanFields(source, workspacePath);
    if (!fields) continue;
    if (!markdown && fields.markdown) {
      markdown = fields.markdown;
      planFilePath ??= fields.planFilePath;
    }
    if (!planFilePath && fields.planFilePath) planFilePath = fields.planFilePath;
    if (!label && fields.label) label = fields.label;
    if (artifacts.length === 0 && fields.artifacts.length > 0) artifacts = fields.artifacts;
  }
  return {
    ...(markdown ? { markdown } : {}),
    ...(planFilePath ? { planFilePath } : {}),
    label: label ?? DEFAULT_PLAN_LABEL,
    artifacts,
  };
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

/** 从计划审阅请求 schema 读取计划正文（兼容旧 pending interaction 载荷）。 */
export function readPlanApprovalPlanText(request: { schema?: unknown }): string | undefined {
  if (!isRecord(request.schema)) return undefined;
  const plan = request.schema.plan;
  return typeof plan === "string" && plan.trim().length > 0 ? plan.trim() : undefined;
}
