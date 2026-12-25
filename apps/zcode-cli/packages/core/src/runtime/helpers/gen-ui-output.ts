import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import vm from "node:vm";
import { GEN_UI_STATIC_DOMAINS } from "@zcode/shared/gen-ui";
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

// ============================================================
// Gen UI HTML 片段写入即静态体检（零代码执行，仅 V8 语法解析 + 静态契约/ID/CSP 核对）
// ============================================================

const GEN_UI_FRAGMENT_RECOMMENDED_MAX_BYTES = 1_000_000;
const GEN_UI_ALLOWED_STATIC_HOST_SET: ReadonlySet<string> = new Set(GEN_UI_STATIC_DOMAINS);
const GEN_UI_CLASSIC_SCRIPT_TYPES: ReadonlySet<string> = new Set([
  "",
  "text/javascript",
  "application/javascript",
  "text/ecmascript",
  "application/ecmascript",
]);
const GEN_UI_FORBIDDEN_DOCUMENT_TAG_RE = /<(?:!doctype|html|head|body)(?=[\s/>])/iu;

export interface GenUiStaticValidationResult {
  readonly ok: boolean;
  readonly issues: readonly string[];
}

/**
 * 剥离 Windows 盘符前多余的前导斜杠（如 Antigravity ACP diff 上报的 `/C:/Users/...` → `C:/Users/...`），
 * 不影响 POSIX 路径（如 `/tmp/a.html`）。
 */
export function normalizeLeadingWindowsDriveSlash(rawPath: string): string {
  return rawPath.trim().replace(/^\/+([A-Za-z]:[\\/])/u, "$1");
}

function resolveRealPathBestEffort(rawPath: string): string {
  const normalized = resolve(normalize(normalizeLeadingWindowsDriveSlash(rawPath)));
  try {
    return realpathSync.native(normalized);
  } catch {
    // 叶节点尚未创建或已删除时，向上找到最近存在的祖先目录做 realpath，
    // 确保父目录含符号链接/Windows 8.3 短路径时与 realDir 的包含判定保持一致。
    const trailing: string[] = [];
    let cursor = normalized;
    for (let depth = 0; depth < 32; depth += 1) {
      const parent = dirname(cursor);
      if (parent === cursor) break;
      trailing.push(basename(cursor));
      cursor = parent;
      try {
        return join(realpathSync.native(cursor), ...trailing.reverse());
      } catch {
        // 继续向上解析
      }
    }
    return normalized;
  }
}

/**
 * 判断目标路径是否严格位于当前会话私有 Gen UI 输出目录内（经 realpath 防符号链接逃逸，
 * 并兼容 Windows 盘符前导斜杠与大小写归一）。用于排除内置可视化产物进入工作区文件变更统计与撤销。
 */
export function isPathWithinGenUiOutputDirectory(
  filePath: string,
  genUiOutputDirectory: string | undefined,
): boolean {
  const dir = genUiOutputDirectory?.trim();
  const trimmed = filePath.trim();
  if (!dir || !trimmed || trimmed.includes("\0") || dir.includes("\0")) return false;
  const realDir = resolveRealPathBestEffort(dir);
  const realTarget = resolveRealPathBestEffort(trimmed);
  const cmpDir = process.platform === "win32" ? realDir.toLowerCase() : realDir;
  const cmpTarget = process.platform === "win32" ? realTarget.toLowerCase() : realTarget;
  const rel = relative(cmpDir, cmpTarget);
  return Boolean(rel) && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** 判断写入目标是否位于当前会话 Gen UI 输出目录内且为 .html 文件。 */
export function isGenUiHtmlFilePath(
  filePath: string,
  genUiOutputDirectory: string | undefined,
): boolean {
  const cleaned = normalizeLeadingWindowsDriveSlash(filePath);
  if (!cleaned || !cleaned.toLowerCase().endsWith(".html")) return false;
  try {
    // 若目标文件本身是符号链接则保守不视为普通 Gen UI 落盘文件。
    if (lstatSync(cleaned).isSymbolicLink()) return false;
  } catch {
    // 文件不存在或无权限时按规范化路径继续判定。
  }
  return isPathWithinGenUiOutputDirectory(cleaned, genUiOutputDirectory);
}

function countLineBreaks(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

function stripRangeWithNewlines(text: string): string {
  return text.replace(/[^\n]/gu, " ");
}

function readTagAttribute(attributes: string, name: string): string | undefined {
  const pattern = new RegExp(
    `(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + "`" + `]+))`,
    "iu",
  );
  const match = pattern.exec(attributes);
  if (!match) return undefined;
  return (match[1] ?? match[2] ?? match[3] ?? "").trim();
}

function hasBooleanTagAttribute(attributes: string, name: string): boolean {
  const pattern = new RegExp(`(?:^|\\s)${name}(?=$|\\s|=)`, "iu");
  return pattern.test(attributes);
}

/**
 * 纯静态校验 Gen UI HTML 片段（零代码执行）：
 * 1) 体积 ≤ 1 MB 与片段契约（排除注释/template/script/style 后不含 doctype/html/head/body）；
 * 2) 未闭合 <script> 标签检测；
 * 3) 经典内联 <script> 使用 V8 `new vm.Script` 做纯语法编译检查（绝不执行任何代码，跳过 type="module" 等）；
 * 4) 保守静态 DOM id 交叉核对（document.getElementById 字面量，对动态前缀拼接 id 豁免以防误报）；
 * 5) 外链 <script src>/<link href> 域名对照 GEN_UI_STATIC_DOMAINS CSP 白名单检查。
 */
export function validateGenUiHtmlFragment(html: string): GenUiStaticValidationResult {
  const issues: string[] = [];
  const bytes = Buffer.byteLength(html, "utf8");
  if (bytes > GEN_UI_FRAGMENT_RECOMMENDED_MAX_BYTES) {
    issues.push(
      `HTML fragment is ${bytes} bytes (exceeds the 1 MB limit; downsample or trim inline data).`,
    );
  }

  // 去除 HTML 注释和 <template>...</template>（保留换行以保持精确行号）。
  const withoutCommentsAndTemplates = html
    .replace(/<!--[\s\S]*?-->/gu, stripRangeWithNewlines)
    .replace(/<template\b[^>]*>[\s\S]*?<\/template>/giu, stripRangeWithNewlines);

  const inlineScripts: Array<{ body: string; lineOffset: number; index: number }> = [];
  let scriptIndex = 0;
  let lastScriptEnd = 0;

  // 提取完整 <script ...>...</script> 块；自闭合标签除外。
  const scriptBlockRe = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/giu;
  let scriptMatch: RegExpExecArray | null;
  while ((scriptMatch = scriptBlockRe.exec(withoutCommentsAndTemplates)) !== null) {
    const attrs = scriptMatch[1] ?? "";
    const body = scriptMatch[2] ?? "";
    lastScriptEnd = scriptMatch.index + scriptMatch[0].length;
    const src = readTagAttribute(attrs, "src");
    if (src) {
      checkExternalResourceUrl(src, "script", issues);
      continue;
    }
    if (hasBooleanTagAttribute(attrs, "src")) continue;
    const rawType = (readTagAttribute(attrs, "type") ?? "").toLowerCase().split(";")[0]!.trim();
    if (!GEN_UI_CLASSIC_SCRIPT_TYPES.has(rawType)) continue;
    scriptIndex += 1;
    const openTagEnd = scriptMatch.index + scriptMatch[0].indexOf(">") + 1;
    const lineOffset = countLineBreaks(withoutCommentsAndTemplates.slice(0, openTagEnd));
    inlineScripts.push({ body, lineOffset, index: scriptIndex });
  }

  // 检测未闭合的 <script> 标签（在清除已闭合块与 <style> 之后扫描剩余片段）。
  const strippedForStructure = withoutCommentsAndTemplates
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/giu, stripRangeWithNewlines)
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/giu, stripRangeWithNewlines);

  if (/<script\b(?![^>]*\/\s*>)[^>]*>/iu.test(strippedForStructure)) {
    issues.push("Unclosed <script> tag detected.");
  }

  if (GEN_UI_FORBIDDEN_DOCUMENT_TAG_RE.test(strippedForStructure)) {
    issues.push(
      "Fragment must not include <!doctype>, <html>, <head>, or <body> wrapper tags.",
    );
  }

  // 检查 <link href="..."> 外链域名是否命中 CSP 白名单。
  const linkTagRe = /<link\b([^>]*)>/giu;
  let linkMatch: RegExpExecArray | null;
  while ((linkMatch = linkTagRe.exec(strippedForStructure)) !== null) {
    const href = readTagAttribute(linkMatch[1] ?? "", "href");
    if (href) checkExternalResourceUrl(href, "link", issues);
  }

  // 纯 V8 语法编译检查（不运行任何脚本指令）。
  for (const script of inlineScripts) {
    if (!script.body.trim()) continue;
    try {
      new vm.Script(script.body, {
        filename: `gen-ui-inline-script-${script.index}.js`,
        lineOffset: script.lineOffset,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const stack = error instanceof Error && typeof error.stack === "string" ? error.stack : "";
      const lineMatch = /gen-ui-inline-script-\d+\.js:(\d+)/u.exec(stack);
      const lineNote = lineMatch ? ` (near line ${lineMatch[1]})` : "";
      issues.push(`Inline <script> #${script.index} syntax error${lineNote}: ${message}`);
    }
  }

  // 保守静态 DOM id 核对：收集全文件所有字面 id 与动态 id 前缀，仅对确无匹配的字面量 getElementById 告警。
  if (inlineScripts.length > 0 && lastScriptEnd > 0) {
    checkStaticDomIds(withoutCommentsAndTemplates, inlineScripts, issues);
  }

  // 静态未定义 CSS 自定义属性检测（仅拦截无回退值的 var(--xxx)，避免如 var(--qs-qs-idle) 导致透明不可见）。
  checkStaticCssCustomProperties(withoutCommentsAndTemplates, issues);

  return { ok: issues.length === 0, issues };
}

const GEN_UI_HOST_CSS_VARS: ReadonlySet<string> = new Set([
  "--background",
  "--foreground",
  "--card",
  "--card-border",
  "--card-foreground",
  "--popover",
  "--popover-foreground",
  "--primary",
  "--primary-foreground",
  "--content-accent",
  "--secondary",
  "--secondary-foreground",
  "--muted",
  "--muted-foreground",
  "--accent",
  "--accent-foreground",
  "--destructive",
  "--border",
  "--input",
  "--ring",
  "--font-size-base",
  "--font-sans",
  "--font-mono",
  "--font-size-normal",
  "--font-size-tooltip",
  "--font-size-small",
  "--font-size-h1",
  "--font-size-h2",
  "--font-size-h3",
  "--font-weight-normal",
  "--font-weight-medium",
  "--line-height-normal",
  "--radius-sm",
  "--radius-md",
  "--radius-lg",
  "--radius-xl",
  "--radius-2xl",
  "--control-radius",
  "--blue",
  "--orange",
  "--green",
  "--red",
  "--purple",
  "--yellow",
  "--viz-series-1",
  "--viz-series-2",
  "--viz-series-3",
  "--viz-series-4",
  "--viz-series-5",
  "--viz-series-6",
  "--viz-text",
  "--viz-accent",
  "--viz-accent-text",
  "--viz-accent-bg",
  "--viz-fg",
  "--visualize-paint-gutter",
  "--color-background-primary",
  "--color-background-secondary",
  "--color-text-primary",
  "--color-text-secondary",
  "--color-text-info",
  "--color-border-primary",
  "--color-border-secondary",
]);

function checkStaticCssCustomProperties(source: string, issues: string[]): void {
  const defined = new Set<string>(GEN_UI_HOST_CSS_VARS);
  const defRe = /(--[a-zA-Z0-9_-]+)\s*:/gu;
  let match: RegExpExecArray | null;
  while ((match = defRe.exec(source)) !== null) {
    defined.add(match[1]!);
  }
  const setPropRe = /setProperty\s*\(\s*["'](--[a-zA-Z0-9_-]+)["']/gu;
  while ((match = setPropRe.exec(source)) !== null) {
    defined.add(match[1]!);
  }
  // 扫描 <style> 与内联 style="..." 中不带回退值的 var(--name)。
  const styleSegments: string[] = [];
  const styleBlockRe = /<style\b[^>]*>([\s\S]*?)<\/style\s*>/giu;
  while ((match = styleBlockRe.exec(source)) !== null) {
    if (match[1]) styleSegments.push(match[1]);
  }
  const inlineStyleRe = /\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/giu;
  while ((match = inlineStyleRe.exec(source)) !== null) {
    const val = match[1] ?? match[2] ?? "";
    if (val) styleSegments.push(val);
  }
  const missing = new Set<string>();
  const varRefRe = /var\(\s*(--[a-zA-Z0-9_-]+)\s*\)/gu;
  for (const segment of styleSegments) {
    varRefRe.lastIndex = 0;
    while ((match = varRefRe.exec(segment)) !== null) {
      const name = match[1]!;
      if (!defined.has(name)) missing.add(name);
    }
  }
  for (const name of [...missing].slice(0, 6)) {
    issues.push(
      `Undefined CSS custom property var(${name}) with no fallback (define ${name} or use a host token).`,
    );
  }
}

function checkExternalResourceUrl(rawUrl: string, tagName: "script" | "link", issues: string[]): void {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith("data:") || trimmed.startsWith("blob:")) return;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    // 相对路径或其他非绝对 URL 不在此误判。
    return;
  }
  if (parsed.protocol === "http:") {
    issues.push(
      `External <${tagName}> URL "${trimmed}" uses http:// and will be blocked by Gen UI CSP (use approved HTTPS CDNs).`,
    );
    return;
  }
  if (parsed.protocol === "https:" && !GEN_UI_ALLOWED_STATIC_HOST_SET.has(parsed.hostname)) {
    issues.push(
      `External <${tagName}> host "${parsed.hostname}" is not in Gen UI CSP allowlist (${GEN_UI_STATIC_DOMAINS.join(", ")}).`,
    );
  }
}

function checkStaticDomIds(
  source: string,
  inlineScripts: ReadonlyArray<{ body: string }>,
  issues: string[],
): void {
  const definedIds = new Set<string>();
  const dynamicPrefixes: string[] = [];

  // 收集静态 id="..." / id='...'（包含 HTML 与 JS 模板里的字面量定义）以及动态前缀
  // （模板插值 `id="foo-${...}"` 与 JS 字符串拼接 `'<span id="foo-' + i` / `"<span id='foo-" + i`）。
  const concatIdRe =
    /\bid\s*=\s*(?:"([^"'<>]+)'\s*\+|'([^"'<>]+)"\s*\+|"([^"'<>]+)"\s*\+|'([^"'<>]+)'\s*\+)/gu;
  let match: RegExpExecArray | null;
  while ((match = concatIdRe.exec(source)) !== null) {
    const prefix = (match[1] ?? match[2] ?? match[3] ?? match[4] ?? "").trim();
    if (prefix) dynamicPrefixes.push(prefix);
  }

  const attrIdRe = /\bid\s*=\s*(?:"([^"<>]+)"|'([^'<>]+)')/gu;
  while ((match = attrIdRe.exec(source)) !== null) {
    const val = (match[1] ?? match[2] ?? "").trim();
    if (!val) continue;
    const interp = val.indexOf("${");
    if (interp >= 0) {
      const prefix = val.slice(0, interp);
      if (prefix) dynamicPrefixes.push(prefix);
      continue;
    }
    definedIds.add(val);
  }

  const propIdRe = /\.id\s*=\s*(?:"([^"]+)"|'([^']+)')/gu;
  while ((match = propIdRe.exec(source)) !== null) {
    const val = (match[1] ?? match[2] ?? "").trim();
    if (val && !val.includes("${")) definedIds.add(val);
  }

  const setAttrIdRe = /setAttribute\s*\(\s*["']id["']\s*,\s*(?:"([^"]+)"|'([^']+)')/gu;
  while ((match = setAttrIdRe.exec(source)) !== null) {
    const val = (match[1] ?? match[2] ?? "").trim();
    if (val && !val.includes("${")) definedIds.add(val);
  }

  const missingIds = new Set<string>();
  const getByIdRe = /\bdocument\.getElementById\s*\(\s*(?:"([^"]+)"|'([^']+)')\s*\)/gu;
  for (const script of inlineScripts) {
    getByIdRe.lastIndex = 0;
    let idMatch: RegExpExecArray | null;
    while ((idMatch = getByIdRe.exec(script.body)) !== null) {
      const id = (idMatch[1] ?? idMatch[2] ?? "").trim();
      if (!id || id.includes("${") || definedIds.has(id)) continue;
      if (dynamicPrefixes.some((prefix) => id.startsWith(prefix))) continue;
      missingIds.add(id);
    }
  }

  for (const id of [...missingIds].slice(0, 6)) {
    issues.push(`document.getElementById('${id}') has no matching id="${id}" in the HTML fragment.`);
  }
}

export function formatGenUiWriteValidationFeedback(
  result: GenUiStaticValidationResult,
  filePath: string,
  mode: "write" | "edit" = "write",
): string {
  const fileName = basename(filePath);
  if (result.ok) {
    // Edit 阶段只返回简短静态通过确认，避免每次小改都反复催促再跑 InspectGenUi 引发多轮微调循环。
    if (mode === "edit") {
      return `Gen UI static check passed for ${fileName}.`;
    }
    return (
      `Gen UI static check passed for ${fileName} (fragment contract, inline JS syntax, DOM IDs, CSS vars, CSP OK). ` +
      `Call InspectGenUi({"path":"${fileName}"}) to check the real Desktop sandbox render (JS errors, DOM/CSS audit, interaction smoke probe, and screenshot with zero prompts) before emitting ::visualize{"path":"${fileName}"}. ` +
      `If real defects are reported, keep fixing and re-inspecting, but batch ALL changes into ONE consolidated Edit or ONE full-file Write (never serial small edits); if the check is all green, emit ::visualize immediately without pixel polishing. ` +
      `Do not run Bash/PowerShell/node/python/Playwright (script interpreters are not read-only in Intent mode and prompt the user).`
    );
  }
  const bulletList = result.issues.slice(0, 8).map((issue) => `- ${issue}`).join("\n");
  return (
    `Gen UI static check found ${result.issues.length} issue(s) in ${fileName}:\n${bulletList}\n` +
    `Fix all reported issues in one consolidated Edit (or full Write); use InspectGenUi({"path":"${fileName}"}) for live render checks rather than Bash/PowerShell/node/python/Playwright.`
  );
}
