import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import {
  HANDOFF_DEFAULT_LIST_LIMIT,
  HANDOFF_LIST_PREVIEW_CHARS,
  HANDOFF_MAX_LIST_LIMIT,
  MAX_TOOL_TEXT_BYTES,
  ZCODE_HOST_HANDOFF_READ_TOOL,
  ZCODE_INSPECT_GEN_UI_TOOL,
  clampInteger,
  positiveInteger,
  readTrimmedString,
  utf8ByteLength,
  type ToolCallResult,
  type ToolDefinition,
  type ZcodeHostRuntimeContext,
} from "./zcode-host-mcp-shared.js";
import type { HandoffHistoryEntry, HandoffHistoryEntryKind } from "./handoff-builder.js";

/** Read-only handoff history readback with pagination and a hard 8 KB cap. */
export function buildZcodeHostHandoffTool(context: ZcodeHostRuntimeContext): ToolDefinition {
  return {
    annotations: { readOnlyHint: true },
    description:
      "Read Zeno's read-only handoff history. Pass entryId to page through an omitted entry with offset/limit; responses are capped at 8 KB.",
    execute: async (args) => {
      await context.ensureHandoffIndexLoaded();
      return await readHandoffHistory(context, args);
    },
    inputSchema: {
      additionalProperties: false,
      properties: {
        cursor: { description: "List cursor from a previous listing.", type: "string" },
        entryId: { description: "Handoff entry ID from the omitted list.", type: "string" },
        kind: {
          description: "Optional entry kind filter for listings.",
          enum: ["dialogue", "summary", "command", "error", "file_change"],
          type: "string",
        },
        limit: {
          description: "Maximum UTF-8 bytes of entry text (or list rows) to return.",
          minimum: 1,
          type: "integer",
        },
        offset: {
          description: "Character offset within the entry text.",
          minimum: 0,
          type: "integer",
        },
      },
      type: "object",
    },
    name: ZCODE_HOST_HANDOFF_READ_TOOL,
  };
}

async function readHandoffHistory(
  context: ZcodeHostRuntimeContext,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  const sessionId = context.sessionId;
  const entryId = readTrimmedString(args.entryId);
  if (entryId) {
    const entry = context.handoffStore.get(sessionId, entryId);
    if (!entry) {
      return {
        isError: true,
        payload: {
          entryId,
          error: "handoff_entry_not_found",
          hasMore: false,
          nextOffset: null,
          sessionId,
          truncated: false,
        },
      };
    }
    return { payload: buildHandoffEntrySlice(entry, args, sessionId) };
  }
  return { payload: buildHandoffList(context, args) };
}

function buildHandoffEntrySlice(
  entry: HandoffHistoryEntry,
  args: Record<string, unknown>,
  sessionId: string,
): Record<string, unknown> {
  const text = entry.text;
  const offset = clampInteger(args.offset, 0, text.length, 0);
  const requestedLimitBytes = positiveInteger(args.limit);
  const totalBytes = utf8ByteLength(text);
  const baseFields: Record<string, unknown> = {
    ...(entry.kind ? { kind: entry.kind } : {}),
    ...(entry.messageId ? { messageId: entry.messageId } : {}),
    ...(entry.path ? { path: entry.path } : {}),
    ...(entry.role ? { role: entry.role } : {}),
    sequence: entry.sequence,
    sessionId,
    ...(entry.toolName ? { toolName: entry.toolName } : {}),
    ...(entry.timestamp !== undefined ? { timestamp: entry.timestamp } : {}),
    totalBytes,
  };
  const buildPayload = (end: number, hasMore: boolean) => {
    const slice = text.slice(offset, end);
    return {
      ...baseFields,
      entryId: entry.id,
      hasMore,
      nextOffset: hasMore ? end : null,
      offset,
      returnedBytes: utf8ByteLength(slice),
      text: slice,
      truncated: hasMore,
    };
  };
  const fits = (end: number): boolean => {
    const slice = text.slice(offset, end);
    if (requestedLimitBytes !== undefined && utf8ByteLength(slice) > requestedLimitBytes) {
      return false;
    }
    const hasMore = end < text.length;
    return utf8ByteLength(JSON.stringify(buildPayload(end, hasMore))) <= MAX_TOOL_TEXT_BYTES;
  };
  let low = offset;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(mid)) low = mid;
    else high = mid - 1;
  }
  // Do not split a UTF-16 surrogate pair at the slice boundary.
  if (low > offset && low < text.length && isHighSurrogateAt(text, low - 1)) {
    low -= 1;
  }
  const hasMore = low < text.length;
  return buildPayload(low, hasMore);
}

function isHighSurrogateAt(text: string, index: number): boolean {
  const codeUnit = text.charCodeAt(index);
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function buildHandoffList(
  context: ZcodeHostRuntimeContext,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const sessionId = context.sessionId;
  const kind = normalizeHandoffKind(args.kind);
  const cursorValue = readTrimmedString(args.cursor);
  const offsetValue = cursorValue ? Number.parseInt(cursorValue, 10) : Number(args.offset ?? 0);
  const start = Number.isFinite(offsetValue) && offsetValue > 0 ? Math.floor(offsetValue) : 0;
  const requestedLimit = positiveInteger(args.limit) ?? HANDOFF_DEFAULT_LIST_LIMIT;
  const pageLimit = Math.min(Math.max(1, requestedLimit), HANDOFF_MAX_LIST_LIMIT);
  const page = context.handoffStore.list(sessionId, {
    cursor: String(start),
    ...(kind ? { kind } : {}),
    limit: Math.max(pageLimit, 1),
  });
  const summaries: Array<Record<string, unknown>> = [];
  let consumed = 0;
  for (const entry of page.entries) {
    if (consumed >= pageLimit) break;
    const summary = summarizeHandoffEntry(entry);
    const nextIndex = start + consumed + 1;
    const hasMore = nextIndex < page.total;
    const candidate = {
      entries: [...summaries, summary],
      hasMore,
      nextCursor: hasMore ? String(nextIndex) : null,
      nextOffset: hasMore ? nextIndex : null,
      sessionId,
      total: page.total,
      truncated: false,
    };
    if (summaries.length > 0 && utf8ByteLength(JSON.stringify(candidate)) > MAX_TOOL_TEXT_BYTES) {
      break;
    }
    summaries.push(summary);
    consumed += 1;
  }
  const nextIndex = start + summaries.length;
  const hasMore = nextIndex < page.total;
  return {
    entries: summaries,
    hasMore,
    nextCursor: hasMore ? String(nextIndex) : null,
    nextOffset: hasMore ? nextIndex : null,
    sessionId,
    total: page.total,
    truncated: false,
  };
}

function summarizeHandoffEntry(entry: HandoffHistoryEntry): Record<string, unknown> {
  const text = entry.text;
  const preview =
    text.length > HANDOFF_LIST_PREVIEW_CHARS
      ? `${text.slice(0, HANDOFF_LIST_PREVIEW_CHARS)}…`
      : text;
  return {
    bytes: utf8ByteLength(text),
    ...(entry.kind ? { kind: entry.kind } : {}),
    ...(entry.path ? { path: entry.path } : {}),
    ...(entry.role ? { role: entry.role } : {}),
    sequence: entry.sequence,
    id: entry.id,
    preview,
    ...(entry.toolName ? { toolName: entry.toolName } : {}),
  };
}

function normalizeHandoffKind(value: unknown): HandoffHistoryEntryKind | undefined {
  return value === "dialogue" ||
    value === "summary" ||
    value === "command" ||
    value === "error" ||
    value === "file_change"
    ? value
    : undefined;
}

const GEN_UI_BASENAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*\.html$/u;
const GEN_UI_MAX_HTML_BYTES = 1_048_576;
// 按 [sessionId, realTarget] 记录预检次数：间隔 > 180s 自动归零（视为新一轮），
// 底层仅设防死循环安全熔断顶 5 次；有界 Map 防止长会话无限增长。
const GEN_UI_INSPECT_PASS_TTL_MS = 180_000;
const GEN_UI_INSPECT_SAFETY_PASSES = 5;
const GEN_UI_INSPECT_MAX_COUNTERS = 200;
const genUiInspectPassCounters = new Map<string, { count: number; lastAtMs: number }>();

function nextGenUiInspectPassCount(key: string, now = Date.now()): number {
  const existing = genUiInspectPassCounters.get(key);
  if (existing && now - existing.lastAtMs <= GEN_UI_INSPECT_PASS_TTL_MS) {
    existing.count += 1;
    existing.lastAtMs = now;
    return existing.count;
  }
  if (existing) {
    genUiInspectPassCounters.delete(key);
  } else if (genUiInspectPassCounters.size >= GEN_UI_INSPECT_MAX_COUNTERS) {
    const oldest = genUiInspectPassCounters.keys().next().value;
    if (oldest !== undefined) genUiInspectPassCounters.delete(oldest);
  }
  genUiInspectPassCounters.set(key, { count: 1, lastAtMs: now });
  return 1;
}

/**
 * Antigravity zcode-host 只读沙箱预检工具：
 * 仅允许读取当前会话 genUiOutputDirectory 内的普通 .html 文件（realpath 防逃逸、禁符号链接、≤ 1 MB），
 * 经 GenUiInspectPort 在 Desktop 离屏 Chromium 沙箱真实渲染，返回 DOM/CSS 体检 + 渲染截图。
 */
export function buildZcodeHostGenUiInspectTool(context: ZcodeHostRuntimeContext): ToolDefinition {
  return {
    annotations: { readOnlyHint: true },
    description:
      "Read-only real sandbox preview for an HTML fragment inside the session visualization directory. Renders in the Desktop Chromium sandbox with the live visualize.css theme and returns runtime JS errors, undefined CSS variables, invisible visual blocks, layout/wrapping/overflow issues, interaction smoke probe results, and a rendered screenshot. Call after writing an interactive view; if real defects are found, batch all fixes into one consolidated Edit or full-file Write and re-inspect; if all checks are green, emit ::visualize immediately.",
    inputSchema: {
      additionalProperties: false,
      properties: {
        include_screenshot: {
          description: "Include a rendered JPEG screenshot for visual inspection (default true).",
          type: "boolean",
        },
        path: {
          description:
            "Relative lowercase-hyphenated filename (e.g. 'quicksort-lab.html') or absolute path inside the session visualization directory.",
          type: "string",
        },
        width: {
          description: "Viewport width in CSS pixels (default 960; use 1024-1200 for mode='wide').",
          maximum: 1400,
          minimum: 320,
          type: "integer",
        },
      },
      required: ["path"],
      type: "object",
    },
    name: ZCODE_INSPECT_GEN_UI_TOOL,
    execute: async (args) => {
      const genUiDir = context.genUiOutputDirectory?.trim();
      const port = context.genUiInspectPort;
      if (!genUiDir || !port) {
        return {
          isError: true,
          text: "Gen UI sandbox inspector is not available for this session.",
        };
      }
      const rawPath = readTrimmedString(args.path);
      if (!rawPath || rawPath.includes("\0")) {
        return { isError: true, text: "Invalid Gen UI file path." };
      }
      const candidate =
        !isAbsolute(rawPath) && GEN_UI_BASENAME_RE.test(rawPath)
          ? join(genUiDir, rawPath)
          : rawPath;
      let realDir: string;
      let realTarget: string;
      try {
        realDir = realpathSync.native(resolve(normalize(genUiDir)));
        const stat = lstatSync(candidate);
        if (stat.isSymbolicLink() || !stat.isFile()) {
          return {
            isError: true,
            text: "Gen UI inspect target must be a regular non-symlink .html file inside the session visualization directory.",
          };
        }
        if (stat.size > GEN_UI_MAX_HTML_BYTES) {
          return { isError: true, text: "Gen UI HTML file exceeds the 1 MB inspection limit." };
        }
        realTarget = realpathSync.native(resolve(normalize(candidate)));
      } catch (error) {
        return {
          isError: true,
          text: `Unable to access Gen UI file ${candidate}: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      const rel = relative(realDir, realTarget);
      if (
        !rel ||
        rel === ".." ||
        rel.startsWith(`..${sep}`) ||
        isAbsolute(rel) ||
        !realTarget.toLowerCase().endsWith(".html")
      ) {
        return {
          isError: true,
          text: `Target file must be inside the session visualization directory (${genUiDir}).`,
        };
      }
      const html = readFileSync(realTarget, "utf8");
      const fileName = basename(realTarget);
      const width =
        typeof args.width === "number" && Number.isInteger(args.width)
          ? Math.max(320, Math.min(1400, args.width))
          : undefined;
      const includeScreenshot = args.include_screenshot !== false;
      const inspectionPass = nextGenUiInspectPassCount(`${context.sessionId}\0${realTarget}`);
      const result = await port.inspect({
        sessionId: context.sessionId,
        fileName,
        html,
        ...(width !== undefined ? { width } : {}),
        includeScreenshot,
      });
      const lines: string[] = [`Gen UI sandbox inspection for ${fileName}:`];
      if (!result.ok) {
        lines.push(`Sandbox render unavailable: ${result.error ?? "unknown error"}`);
        return { isError: true, text: lines.join("\n") };
      }
      lines.push(
        `Rendered (${result.theme} theme, viewport ${result.viewportWidth}px): content ${result.contentWidth}×${result.contentHeight}px` +
          (result.horizontalOverflowPx > 0 ? ` (overflow +${result.horizontalOverflowPx}px)` : ""),
      );
      if (result.runtimeErrors.length > 0) {
        lines.push(`Runtime errors (${result.runtimeErrors.length}):`);
        for (const err of result.runtimeErrors) lines.push(`- ${err}`);
      } else {
        lines.push("Runtime errors: none");
      }
      if (result.undefinedCssVars.length > 0) {
        lines.push(`Undefined CSS variables: ${result.undefinedCssVars.join(", ")}`);
      }
      if (result.layoutIssues.length > 0) {
        lines.push(`Layout/visual issues (${result.layoutIssues.length}):`);
        for (const issue of result.layoutIssues) lines.push(`- ${issue}`);
      } else {
        lines.push("Layout/visual audit: OK");
      }
      const probe = result.interactionProbe;
      if (probe) {
        if (probe.errors.length > 0) {
          lines.push(`Interaction smoke probe errors (${probe.errors.length}):`);
          for (const err of probe.errors) lines.push(`- ${err}`);
        } else if (probe.testedControls === 0) {
          lines.push(
            "Interaction smoke probe: tested 0 control(s) — OK (no interactive controls found)",
          );
        } else {
          lines.push(`Interaction smoke probe: tested ${probe.testedControls} control(s) — OK`);
        }
      }
      const hasProblems =
        result.runtimeErrors.length > 0 ||
        result.undefinedCssVars.length > 0 ||
        result.layoutIssues.length > 0 ||
        (probe?.errors.length ?? 0) > 0;
      if (hasProblems) {
        if (inspectionPass >= GEN_UI_INSPECT_SAFETY_PASSES) {
          lines.push(
            `Safety pass cap reached (${GEN_UI_INSPECT_SAFETY_PASSES} inspections in this turn). Apply one consolidated fix for only the blocking errors in ${fileName}, then emit ::visualize{"path":"${fileName}"} directly (do not run terminal verification scripts).`,
          );
        } else {
          lines.push(
            `Real defects were found. You may keep fixing and re-inspecting in ${fileName} (no fixed pass limit), but batch ALL current fixes into ONE consolidated Edit or ONE full-file Write — never many small serial edits — and do not run terminal verification scripts. For a follow-up check verifying pure JS/text/variable fixes without layout changes, you may pass include_screenshot: false to skip an extra image-read round-trip. Keep screenshots when layout or visual appearance changed.`,
          );
        }
      } else if (inspectionPass >= 2) {
        lines.push(
          `Re-check is all green. Deliver now: emit ::visualize{"path":"${fileName}"} on its own line in your final reply immediately; do not keep editing or re-inspecting.`,
        );
      } else {
        lines.push(
          `All automated checks passed. Inspect the screenshot: if you spot a clear layout or styling defect (e.g. large empty void, unbalanced columns, clipped/overlapping elements, or stray inline-code pill styling), fix everything in ONE consolidated Edit or Write and re-check; if the layout looks clean and balanced, emit ::visualize{"path":"${fileName}"} on its own line immediately without micro-polishing.`,
        );
      }
      return {
        text: lines.join("\n"),
        ...(result.screenshotBase64 && result.screenshotMimeType
          ? {
              images: [
                { base64: result.screenshotBase64, mimeType: result.screenshotMimeType },
              ],
            }
          : {}),
      };
    },
  };
}
