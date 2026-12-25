import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { getGenUiOutputDirectory } from "@zcode/shared/node";
import type { AgentRuntimeInternal } from "../internal.js";
import type { AgentRuntimeConfig } from "../types.js";

/**
 * 判断当前 runtime 配置是否禁止注入/解析交互视图输出目录：
 * 只读核对侧边会话（readOnlyVerify）与运行时派生子会话（subagent / workflow child）
 * 即使继承了父桌面配置，也不得获得 Gen UI 目录与主动绘图契约。
 */
export function isGenUiBlockedRuntimeConfig(
  config: Pick<AgentRuntimeConfig, "readOnlyVerify" | "taskType">,
): boolean {
  return (
    config.readOnlyVerify === true ||
    config.taskType === "subagent_child" ||
    config.taskType === "workflow_child" ||
    config.taskType === "nested_workflow_child"
  );
}

/**
 * 会话的 Gen UI 输出目录；fork 时传子会话 id，取子会话自己的目录。
 * fork 到另一个 cwd（受管 worktree）时再传子会话的 workspace 路径：worktree 子会话的 workspace 路径
 * 就是它的 cwd，目录按 [workspace, sessionId] 计算，必须与子会话 runtime 自己算出的一致。
 */
export function resolveGenUiOutputDirectory(
  runtime: AgentRuntimeInternal,
  sessionId: string = runtime.sessionId,
  workspacePath: string = runtime.config.workspacePath ?? runtime.workspaceRoot,
): string | undefined {
  if (
    runtime.config.presentationSurface !== "zcode_desktop" ||
    !runtime.config.genUiOutputRoot ||
    isGenUiBlockedRuntimeConfig(runtime.config)
  )
    return undefined;
  return getGenUiOutputDirectory(runtime.config.genUiOutputRoot, {
    workspacePath,
    workspaceIdentity: runtime.config.workspaceIdentity,
    sessionId,
  });
}

export async function ensureGenUiOutputDirectory(runtime: AgentRuntimeInternal): Promise<void> {
  const path = resolveGenUiOutputDirectory(runtime);
  if (!path) return;
  if (!runtime.fileSystemPort) throw new Error("Gen UI output requires FileSystemPort");
  // 只有成功创建后才向模型声明可写目录；失败不能静默落到 Git 工作区。
  await runtime.fileSystemPort.createDirectory({ path, trace: runtime.rootTraceContext });
}

const GEN_UI_RELATIVE_FILE_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*\.html$/u;
const VISUALIZE_DIRECTIVE_PREFIX = "::visualize";
const VISUALIZE_DIRECTIVE_OPEN = `${VISUALIZE_DIRECTIVE_PREFIX}{`;

export interface NormalizeGenUiReferencesOptions {
  outputDirectory: string;
  /** 仅用于注入测试/复用；返回值必须来自执行端真实文件 stat。 */
  isRegularFile(path: string): Promise<boolean>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function findJsonObjectEnd(text: string, openBrace: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = openBrace; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function isInsideDirectory(root: string, candidate: string): boolean {
  const child = relative(resolve(root), resolve(candidate));
  return Boolean(child) && child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

async function canonicalizeReferencePath(
  rawPath: string,
  options: NormalizeGenUiReferencesOptions,
): Promise<{ path: string; insideOutputDirectory: boolean } | null> {
  const normalized = rawPath.trim();
  if (!normalized) return null;
  const segments = normalized.split(/[\\/]/u);
  const name = segments.at(-1) ?? "";
  if (!GEN_UI_RELATIVE_FILE_PATTERN.test(name)) return null;
  const absolute = isAbsolute(normalized);
  if (!absolute && normalized !== name) {
    // 允许相对文件名（仅合法 basename）；其余相对路径不猜测工作区文件。
    return null;
  }
  const candidate = join(options.outputDirectory, name);
  if (!(await options.isRegularFile(candidate))) return null;
  return {
    path: candidate,
    insideOutputDirectory: absolute && isInsideDirectory(options.outputDirectory, normalized),
  };
}

async function normalizeDirectiveBody(
  rawBody: string,
  options: NormalizeGenUiReferencesOptions,
): Promise<string | null> {
  let parsed: Record<string, unknown> | null = null;
  try {
    const value: unknown = JSON.parse(rawBody);
    if (isPlainRecord(value)) parsed = value;
  } catch {
    parsed = null;
  }
  const pathToken = /("path"\s*:\s*)"((?:[^"\\]|\\.)*)"/u.exec(rawBody);
  const rawPathValue = pathToken?.[2];
  // Windows 单反斜杠可能被 JSON 解析成合法转义或直接解析失败；统一取斜杠化候选复核。
  const slashPath =
    rawPathValue === undefined
      ? undefined
      : rawPathValue.replaceAll("\\", "/").replaceAll(/\/{2,}/gu, "/");
  const candidates: string[] = [];
  if (parsed && typeof parsed.path === "string") candidates.push(parsed.path);
  if (slashPath && !candidates.includes(slashPath)) candidates.push(slashPath);
  for (const candidatePath of candidates) {
    const canonical = await canonicalizeReferencePath(candidatePath, options);
    if (!canonical) continue;
    // 合法 JSON 且路径已在会话输出目录内：保持原文，交给 Host 正常校验。
    if (parsed && canonical.insideOutputDirectory && parsed.path === canonical.path) return null;
    if (parsed) return JSON.stringify({ ...parsed, path: canonical.path });
    if (pathToken) {
      const repaired =
        rawBody.slice(0, pathToken.index) +
        pathToken[1] +
        JSON.stringify(canonical.path) +
        rawBody.slice(pathToken.index + pathToken[0].length);
      try {
        const value: unknown = JSON.parse(repaired);
        if (isPlainRecord(value)) return JSON.stringify(value);
      } catch {
        return null;
      }
    }
  }
  return null;
}

function findClosingInlineCode(line: string, from: number, ticks: number): number {
  let index = line.indexOf("`".repeat(ticks), from);
  while (index >= 0) {
    const before = line[index - 1] === "`";
    const after = line[index + ticks] === "`";
    if (!before && !after) return index;
    index = line.indexOf("`".repeat(ticks), index + 1);
  }
  return -1;
}

async function normalizeInlineLine(
  line: string,
  options: NormalizeGenUiReferencesOptions,
): Promise<string> {
  if (!line.includes(VISUALIZE_DIRECTIVE_PREFIX)) return line;
  let output = "";
  let index = 0;
  while (index < line.length) {
    if (line[index] === "`") {
      let ticks = 0;
      while (line[index + ticks] === "`") ticks += 1;
      const closing = findClosingInlineCode(line, index + ticks, ticks);
      if (closing >= 0) {
        const end = closing + ticks;
        output += line.slice(index, end);
        index = end;
        continue;
      }
      output += line.slice(index, index + ticks);
      index += ticks;
      continue;
    }
    if (line.startsWith(VISUALIZE_DIRECTIVE_OPEN, index)) {
      const openBrace = index + VISUALIZE_DIRECTIVE_PREFIX.length;
      const end = findJsonObjectEnd(line, openBrace);
      if (end > openBrace) {
        const rawBody = line.slice(openBrace, end + 1);
        const normalized = await normalizeDirectiveBody(rawBody, options);
        if (normalized !== null) {
          output += `${VISUALIZE_DIRECTIVE_PREFIX}${normalized}`;
          index = end + 1;
          continue;
        }
      }
    }
    output += line[index];
    index += 1;
  }
  return output;
}

/**
 * 修复原因：模型可能把 100+ 字符的 Windows 会话目录手抄错（漏点/分隔符/JSON 反斜杠转义），
 * 或只写相对文件名。落盘与最终事件收敛前，在非代码区内把命中本会话目录的
 * `::visualize{...}` 引用原地规范成执行端绝对路径；未命中会话目录的引用保持原文。
 */
export async function normalizeGenUiReferencesInText(
  text: string,
  options: NormalizeGenUiReferencesOptions,
): Promise<string> {
  if (!text.includes(VISUALIZE_DIRECTIVE_PREFIX)) return text;
  const lines = text.split(/(\r?\n)/u);
  let fenceChar: string | null = null;
  let fenceLength = 0;
  let changed = false;
  for (let index = 0; index < lines.length; index += 2) {
    const line = lines[index] ?? "";
    const fence = /^\s{0,3}(`{3,}|~{3,})/u.exec(line);
    if (fenceChar) {
      if (
        fence &&
        fence[1]![0] === fenceChar &&
        fence[1]!.length >= fenceLength &&
        line.slice(fence[0].length).trim().length === 0
      ) {
        fenceChar = null;
        fenceLength = 0;
      }
      continue;
    }
    if (fence) {
      fenceChar = fence[1]![0]!;
      fenceLength = fence[1]!.length;
      continue;
    }
    if (!line.includes(VISUALIZE_DIRECTIVE_PREFIX)) continue;
    const normalized = await normalizeInlineLine(line, options);
    if (normalized !== line) {
      lines[index] = normalized;
      changed = true;
    }
  }
  return changed ? lines.join("") : text;
}

export async function normalizeGenUiExternalTurnPartForRuntime<
  T extends { type: string; text?: string },
>(runtime: AgentRuntimeInternal, part: T): Promise<T> {
  if (part.type !== "text" || typeof part.text !== "string") return part;
  const text = await normalizeGenUiReferencesForRuntime(runtime, part.text);
  return text === part.text ? part : { ...part, text };
}

export async function normalizeGenUiReferencesForRuntime(
  runtime: AgentRuntimeInternal,
  text: string,
): Promise<string> {
  const outputDirectory = resolveGenUiOutputDirectory(runtime);
  if (!outputDirectory || !text.includes(VISUALIZE_DIRECTIVE_PREFIX)) return text;
  const fileSystemPort = runtime.fileSystemPort;
  if (!fileSystemPort) return text;
  return normalizeGenUiReferencesInText(text, {
    outputDirectory,
    async isRegularFile(path) {
      try {
        const info = await fileSystemPort.stat({
          path,
          trace: runtime.rootTraceContext,
        });
        return info.kind === "file";
      } catch {
        return false;
      }
    },
  });
}

export interface GenUiTextBlocksInput<T extends { text: string }> {
  text: string;
  textBlocks?: T[];
}

/** 同时规范化当前文本与逐文字块，保证落盘、live history 与最终事件一致。 */
export async function normalizeGenUiTextBlocksForRuntime<T extends { text: string }>(
  runtime: AgentRuntimeInternal,
  input: GenUiTextBlocksInput<T>,
): Promise<GenUiTextBlocksInput<T>> {
  const needsText = input.text.includes(VISUALIZE_DIRECTIVE_PREFIX);
  const needsBlocks = input.textBlocks?.some((block) =>
    block.text.includes(VISUALIZE_DIRECTIVE_PREFIX),
  );
  if (!needsText && !needsBlocks) return input;
  const outputDirectory = resolveGenUiOutputDirectory(runtime);
  if (!outputDirectory) return input;
  const fileSystemPort = runtime.fileSystemPort;
  if (!fileSystemPort) return input;
  const options: NormalizeGenUiReferencesOptions = {
    outputDirectory,
    async isRegularFile(path) {
      try {
        const info = await fileSystemPort.stat({
          path,
          trace: runtime.rootTraceContext,
        });
        return info.kind === "file";
      } catch {
        return false;
      }
    },
  };
  const text = needsText
    ? await normalizeGenUiReferencesInText(input.text, options)
    : input.text;
  const textBlocks = input.textBlocks
    ? await Promise.all(
        input.textBlocks.map(async (block) =>
          block.text.includes(VISUALIZE_DIRECTIVE_PREFIX)
            ? { ...block, text: await normalizeGenUiReferencesInText(block.text, options) }
            : block,
        ),
      )
    : undefined;
  return { text, ...(textBlocks ? { textBlocks } : {}) };
}
