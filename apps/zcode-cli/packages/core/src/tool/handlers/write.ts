import { basename, isAbsolute, join } from "node:path";
import { z } from "zod";
import { GEN_UI_INSPECT_DEFAULT_WIDTH } from "@zcode/shared/gen-ui";
import { performFileMutation } from "../executor/timeout.js";
// ============================================================
// Write Tool Handler
// ============================================================

import type { ToolHandler, ToolEntry } from "../types.js";
import {
  CoreErrorType,
  WriteErrorCode,
  WriteInputJsonSchema,
  WriteInputSchema,
  WriteOutputJsonSchema,
  WriteOutputSchema,
  createCoreError,
  isFileSystemPortError,
  toToolJsonSchema,
  type FileSystemReadTextResult,
  type FileSystemTextEncoding,
  type GenUiInspectResponse,
  type ModelMessageContent,
  type WriteInput,
  type TraceContext,
} from "@zcode/contracts";
import { createStructuredPatch } from "../diff.js";
import { isWorkflowDraftPath } from "../../permission/workflow-draft-path.js";
import {
  formatGenUiWriteValidationFeedback,
  isGenUiHtmlFilePath,
  validateGenUiHtmlFragment,
} from "../../runtime/helpers/gen-ui-output.js";
import { resolveWorkspacePath } from "../path-policy.js";
import {
  findLatestReadFileState,
  normalizeReadFileStateMtimeMs,
  readFileStateContentMatches,
  requestedPathField,
  setReadFileStateEntry,
} from "../read-file-state.js";
import { createReadFileStateMetadataFromEntry } from "../read-file-state-metadata.js";
import type {
  ReadFileStateEntry,
  ReadFileStateMap,
  ToolExecutionContext,
  ToolHandlerFailure,
} from "../types.js";
import {
  attachToolExecutionTelemetry,
  elapsedMsSince,
  fileByteCount,
  workspaceKind,
} from "./tool-perf.js";

const WRITE_PROVIDER_DESCRIPTION = [
  "Writes a file to the local filesystem, overwriting if one exists.",
  "",
  "When to use: creating a new file, or fully replacing one you've already Read. Overwriting an existing file you haven't Read will fail. For partial changes, use Edit instead.",
].join("\n");

const WRITE_STORAGE_SUFFIX =
  " (file state is current in your context \u2014 no need to Read it back)";
const WRITE_USER_MODIFIED_NOTE = " The user modified your proposed content before accepting it.";
const WRITE_NOT_READ_MESSAGE = "File has not been read yet. Read it first before writing to it.";
const WRITE_STALE_MESSAGE =
  "File has been modified since read, either by the user or by a linter. Read it again before attempting to write it.";

function formatWriteModelContent(output: unknown): string {
  if (!isRecord(output)) {
    return "The file has been written successfully.";
  }

  const filePath = typeof output.filePath === "string" ? output.filePath : "the file";
  const userModified = output.userModified === true;
  const userModifiedNote = userModified ? WRITE_USER_MODIFIED_NOTE : "";
  const storageSuffixNote = userModified ? "" : WRITE_STORAGE_SUFFIX;
  const genUiValidationNote =
    typeof output.genUiValidation === "string" && output.genUiValidation.length > 0
      ? `\n${output.genUiValidation}`
      : "";

  if (output.type === "create") {
    return `File created successfully at: ${filePath}${userModifiedNote}${storageSuffixNote}${genUiValidationNote}`;
  }

  return `The file ${filePath} has been updated successfully.${userModifiedNote}${storageSuffixNote}${genUiValidationNote}`;
}

export const writeHandler: ToolHandler = async (input, context) => {
  const { file_path, content } = WriteInputSchema.parse(input) as WriteInput;
  const fileSystemPort = context.fileSystemPort;

  if (!fileSystemPort) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      "FileSystemPort is not configured for Write tool",
      {
        context: {
          toolCallId: context.toolCallId,
          toolName: "Write",
        },
        recoverable: false,
      },
    );
  }

  const filePath = resolveWorkspacePath({
    inputPath: file_path,
    operation: "write",
    workingDirectory: context.workingDirectory,
    workspaceRoot: context.workspaceRoot,
  });

  let originalFile: string | null = null;
  let originalEncoding: FileSystemTextEncoding | undefined;
  let originalLineEndings: "LF" | "CRLF" | undefined;
  let originalRevision: FileSystemReadTextResult["revision"] | undefined;
  const readStartedAt = Date.now();
  let fsReadMs = 0;
  try {
    const read = await fileSystemPort.readTextFile(
      {
        path: filePath,
        trace: createWriteTrace(context),
      },
      { signal: context.abortSignal },
    );
    const readStateFailure = getWritableReadStateFailure(filePath, read, context.readFileState);
    if (readStateFailure) return readStateFailure;
    originalFile = read.content;
    originalEncoding = read.encoding;
    originalLineEndings = read.lineEndings;
    originalRevision = read.revision;
    fsReadMs = elapsedMsSince(readStartedAt);
  } catch (error) {
    fsReadMs = elapsedMsSince(readStartedAt);
    const targetFailure = getWriteTargetFailure(error, file_path);
    if (targetFailure) return targetFailure;
    if (!isFileSystemPortError(error) || error.code !== "not_found") {
      throw error;
    }
  }

  const contentToWrite = content;
  const writeStartedAt = Date.now();
  // 草稿免确认只看字符串（permission/workflow-draft-path.ts）；字符串在草稿目录内时，真实落点
  // 由适配器在写入执行点逐级核验，防止 `.zcode/workflow-drafts` 被链接到项目外（ZP-20261110-04）。
  const symlinkFreeBase = isWorkflowDraftPath({
    filePath,
    workingDirectory: context.workingDirectory,
  })
    ? context.workingDirectory
    : undefined;
  const writeResult = await performFileMutation(
    context,
    {
      path: filePath,
      beforeContent: originalFile,
      beforeEncoding: originalEncoding,
      beforeLineEndings: originalLineEndings,
      afterContent: contentToWrite,
      existedBefore: originalFile !== null,
      structuredPatch: createStructuredPatch({
        filePath,
        oldContent: originalFile ?? "",
        newContent: contentToWrite,
      }),
    },
    () =>
      fileSystemPort.writeTextFile(
        {
          path: filePath,
          content: contentToWrite,
          encoding: originalEncoding,
          lineEndings: originalLineEndings,
          createParents: true,
          atomic: true,
          expectedRevision: originalRevision,
          ...(symlinkFreeBase === undefined ? {} : { symlinkFreeBase }),
          trace: createWriteTrace(context),
        },
        { signal: context.abortSignal },
      ),
  );
  const fsWriteMs = elapsedMsSince(writeStartedAt);

  const readFileStateEntry = updateReadFileStateAfterWrite(
    context.readFileState,
    filePath,
    file_path,
    contentToWrite,
    writeResult.revision,
  );
  recordReadFileStateMetadata(context, readFileStateEntry);
  const genUiValidation = isGenUiHtmlFilePath(filePath, context.genUiOutputDirectory)
    ? formatGenUiWriteValidationFeedback(validateGenUiHtmlFragment(contentToWrite), filePath)
    : undefined;

  if (originalFile) {
    return attachToolExecutionTelemetry(
      {
        type: "update",
        filePath: file_path,
        content: contentToWrite,
        structuredPatch: createStructuredPatch({
          filePath: file_path,
          oldContent: originalFile,
          newContent: contentToWrite,
        }),
        originalFile,
        userModified: false,
        ...(genUiValidation ? { genUiValidation } : {}),
      },
      createWritePerformanceTelemetry({
        content: contentToWrite,
        fsReadMs,
        fsWriteMs,
        context,
      }),
    );
  }

  return attachToolExecutionTelemetry(
    {
      type: "create",
      filePath: file_path,
      content: contentToWrite,
      structuredPatch: [],
      originalFile: null,
      userModified: false,
      ...(genUiValidation ? { genUiValidation } : {}),
    },
    createWritePerformanceTelemetry({
      content: contentToWrite,
      fsReadMs,
      fsWriteMs,
      context,
    }),
  );
};

function createWritePerformanceTelemetry(input: {
  content: string;
  context: ToolExecutionContext;
  fsReadMs: number;
  fsWriteMs: number;
}) {
  const totalBytes = fileByteCount(input.content);
  return {
    detail: {
      kind: "filesystem" as const,
      filesystem: {
        readMs: input.fsReadMs,
        writeMs: input.fsWriteMs,
        fileCount: 1,
        totalBytes,
        maxFileBytes: totalBytes,
        workspaceKind: workspaceKind(input.context),
      },
    },
  };
}

export const writeToolEntry: ToolEntry = {
  capability: "Create or overwrite a file through the file-system adapter",
  metadata: {
    name: "Write",
    description: WRITE_PROVIDER_DESCRIPTION,
    readOnly: false,
    destructive: false,
    concurrentSafe: false,
    timeoutMs: 30000,
    maxOutputBytes: 1_000_000,
    sideEffectScope: "workspace",
    riskLevel: "medium",
    needsApproval: true,
  },
  handler: writeHandler,
  formatModelContent: formatWriteModelContent,
  inputSchema: WriteInputJsonSchema,
  outputSchema: WriteOutputJsonSchema,
  runtimeInputSchema: WriteInputSchema,
  runtimeOutputSchema: WriteOutputSchema,
  permission: {
    permission: "edit",
    reason: "Write creates or overwrites files through the file-system adapter",
    riskLevel: "medium",
    sideEffectScope: "workspace",
    needsApproval: true,
    patternSources: ["path"],
    alwaysAllowPatternSources: ["path"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: 1_000_000,
    maxModelBytes: 100_000,
    strategy: "truncate",
    preview: {
      maxBytes: 100_000,
      direction: "head",
    },
  },
  timeout: {
    defaultMs: 30000,
    maxMs: 30000,
    allowCallOverride: false,
  },
  cancellation: {
    supported: true,
    cleanup: "bestEffort",
    userVisibleMessage: "Write was cancelled before the file operation completed",
  },
  trace: {
    required: true,
    propagateToAdapters: true,
    recordInput: "summary",
    recordOutput: "summary",
  },
};

function createWriteTrace(context: ToolExecutionContext): TraceContext {
  return {
    traceId: context.traceId,
    spanId: context.spanId,
    parentSpanId: context.parentSpanId,
    sessionId: context.sessionId,
    turnId: context.turnId,
  } as unknown as TraceContext;
}

// 修复原因：这些失败原来都是抛出的异常，模型收到不带 <tool_use_error> 的原文；Edit 的同类失败一直返回
// ToolHandlerFailure 由 executor 包装，两个工具不一致。现在同样返回失败（02-write.md「模型看到的文字」）。
function getWritableReadStateFailure(
  filePath: string,
  currentRead: FileSystemReadTextResult,
  readFileState: ReadFileStateMap | undefined,
): ToolHandlerFailure | undefined {
  const lastRead = findLatestReadFileState(readFileState, filePath);
  // 截断注入的上下文文件也算部分视图，用同一句“先 Read”：Edit 同样要求先完整读过，
  // 不能提示“改用 Edit”（02-write.md「模型看到的文字」）。
  if (!lastRead || lastRead.isPartialView) {
    return writeFailure(WriteErrorCode.FILE_NOT_READ, WRITE_NOT_READ_MESSAGE);
  }

  if (!hasReadStateChanged(lastRead, currentRead)) return undefined;
  if (isStrictFullRead(lastRead) && readFileStateContentMatches(lastRead, currentRead.content)) {
    return undefined;
  }

  return writeFailure(WriteErrorCode.STALE_FILE, WRITE_STALE_MESSAGE);
}

// 修复原因：目标是目录或非普通文件时，原来返回文件系统层的“不能按文本读取”，模型看不出是 file_path 写错了。
function getWriteTargetFailure(error: unknown, inputPath: string): ToolHandlerFailure | undefined {
  if (!isFileSystemPortError(error)) return undefined;
  if (error.code === "is_directory") {
    return writeFailure(
      WriteErrorCode.IS_DIRECTORY,
      `${inputPath} is a directory, not a file. To create a file inside it, include the file name in file_path.`,
    );
  }
  if (error.code === "not_file") {
    return writeFailure(
      WriteErrorCode.NOT_REGULAR_FILE,
      `${inputPath} exists but is not a regular file (a device, FIFO or socket). Write only creates or overwrites regular files.`,
    );
  }
  return undefined;
}

function writeFailure(errorCode: WriteErrorCode, message: string): ToolHandlerFailure {
  return { result: false, errorCode, message };
}

function hasReadStateChanged(
  lastRead: ReadFileStateEntry,
  currentRead: FileSystemReadTextResult,
): boolean {
  const currentRevisionId = currentRead.revision?.id;
  if (lastRead.revisionId && currentRevisionId && lastRead.revisionId !== currentRevisionId) {
    return true;
  }

  const currentMtimeMs = currentRead.revision?.mtimeMs;
  if (lastRead.mtimeMs !== undefined && currentMtimeMs !== undefined) {
    // 让已确认内容未变的 Write 被误判为 stale。
    const normalizedCurrentMtimeMs = normalizeReadFileStateMtimeMs(currentMtimeMs);
    const normalizedLastReadMtimeMs = normalizeReadFileStateMtimeMs(lastRead.mtimeMs);
    const mtimeAdvanced =
      normalizedCurrentMtimeMs !== undefined &&
      normalizedLastReadMtimeMs !== undefined &&
      normalizedCurrentMtimeMs > normalizedLastReadMtimeMs;
    return mtimeAdvanced || lastRead.sizeBytes !== currentRead.sizeBytes;
  }

  if (lastRead.sizeBytes !== undefined && lastRead.sizeBytes !== currentRead.sizeBytes) {
    return true;
  }

  return isStrictFullRead(lastRead) && !readFileStateContentMatches(lastRead, currentRead.content);
}

function isStrictFullRead(entry: ReadFileStateEntry): boolean {
  if (entry.isPartialView) return false;
  return (entry.offset ?? 1) <= 1 && entry.limit === undefined;
}

function updateReadFileStateAfterWrite(
  readFileState: ReadFileStateMap | undefined,
  filePath: string,
  requestedPath: string,
  content: string,
  revision: FileSystemReadTextResult["revision"] | undefined,
): ReadFileStateEntry | undefined {
  if (!readFileState) return undefined;
  const entry: ReadFileStateEntry = {
    path: filePath,
    ...requestedPathField(requestedPath, filePath),
    content,
    offset: undefined,
    limit: undefined,
    isPartialView: false,
    readAt: new Date(),
    sourceTool: "Write",
    revisionId: revision?.id,
    mtimeMs: normalizeReadFileStateMtimeMs(revision?.mtimeMs),
    sizeBytes: revision?.sizeBytes ?? Buffer.byteLength(content, "utf8"),
  };
  setReadFileStateEntry(readFileState, entry);
  return entry;
}

function recordReadFileStateMetadata(
  context: ToolExecutionContext,
  entry: ReadFileStateEntry | undefined,
): void {
  if (!context.recordReadFileStateMetadata) return;
  const metadata = createReadFileStateMetadataFromEntry({
    completedAt: entry?.readAt ?? new Date(),
    entry,
    toolName: "Write",
  });
  if (metadata) context.recordReadFileStateMetadata(metadata);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ============================================================
// InspectGenUi Built-in Read-Only Tool (Real Sandbox Preview)
// ============================================================

export const INSPECT_GEN_UI_TOOL_NAME = "InspectGenUi";
const INSPECT_GEN_UI_MAX_HTML_BYTES = 1_048_576;
const INSPECT_GEN_UI_BASENAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*\.html$/u;
// 按 [sessionId, turnId, resolvedPath] 记录当前轮预检次数：底层只设防死循环安全熔断顶，
// 正常修错绝不硬卡次数；有界 Map 防止长会话无限增长。
const INSPECT_GEN_UI_SAFETY_PASSES = 5;
const INSPECT_GEN_UI_MAX_COUNTERS = 200;
const inspectGenUiPassCounts = new Map<string, number>();

function nextInspectGenUiPassCount(key: string): number {
  const existing = inspectGenUiPassCounts.get(key);
  if (existing !== undefined) {
    inspectGenUiPassCounts.delete(key);
    const next = existing + 1;
    inspectGenUiPassCounts.set(key, next);
    return next;
  }
  if (inspectGenUiPassCounts.size >= INSPECT_GEN_UI_MAX_COUNTERS) {
    const oldest = inspectGenUiPassCounts.keys().next().value;
    if (oldest !== undefined) inspectGenUiPassCounts.delete(oldest);
  }
  inspectGenUiPassCounts.set(key, 1);
  return 1;
}

const InspectGenUiInputSchema = z.object({
  path: z
    .string()
    .min(1)
    .describe(
      "Relative lowercase-hyphenated filename (e.g. 'quicksort-lab.html') or absolute path inside the session visualization directory.",
    ),
  width: z
    .number()
    .int()
    .min(320)
    .max(1400)
    .optional()
    .describe("Viewport width in CSS pixels (default 960; use 1024-1200 for mode='wide')."),
  include_screenshot: z
    .boolean()
    .optional()
    .describe(
      "Whether to include a rendered JPEG screenshot for visual inspection (defaults to true when the model supports image input).",
    ),
});

interface InspectGenUiToolOutput {
  fileName: string;
  filePath: string;
  staticIssues: string[];
  inspect: GenUiInspectResponse;
  inspectionPass: number;
}

function formatInspectGenUiReportText(output: InspectGenUiToolOutput): string {
  const { fileName, staticIssues, inspect, inspectionPass } = output;
  const lines: string[] = [`Gen UI sandbox inspection for ${fileName}:`];
  if (staticIssues.length > 0) {
    lines.push(`Static check issues (${staticIssues.length}):`);
    for (const issue of staticIssues.slice(0, 8)) lines.push(`- ${issue}`);
  } else {
    lines.push("Static check: OK");
  }
  if (!inspect.ok) {
    lines.push(`Sandbox render unavailable: ${inspect.error ?? "unknown error"}`);
    return lines.join("\n");
  }
  lines.push(
    `Rendered (${inspect.theme} theme, viewport ${inspect.viewportWidth}px): content ${inspect.contentWidth}×${inspect.contentHeight}px` +
      (inspect.horizontalOverflowPx > 0 ? ` (overflow +${inspect.horizontalOverflowPx}px)` : ""),
  );
  if (inspect.runtimeErrors.length > 0) {
    lines.push(`Runtime errors (${inspect.runtimeErrors.length}):`);
    for (const err of inspect.runtimeErrors) lines.push(`- ${err}`);
  } else {
    lines.push("Runtime errors: none");
  }
  if (inspect.undefinedCssVars.length > 0) {
    lines.push(`Undefined CSS variables: ${inspect.undefinedCssVars.join(", ")}`);
  }
  if (inspect.layoutIssues.length > 0) {
    lines.push(`Layout/visual issues (${inspect.layoutIssues.length}):`);
    for (const issue of inspect.layoutIssues) lines.push(`- ${issue}`);
  } else {
    lines.push("Layout/visual audit: OK");
  }
  const probe = inspect.interactionProbe;
  if (probe) {
    if (probe.errors.length > 0) {
      lines.push(`Interaction smoke probe errors (${probe.errors.length}):`);
      for (const err of probe.errors) lines.push(`- ${err}`);
    } else if (probe.testedControls === 0) {
      lines.push("Interaction smoke probe: tested 0 control(s) — OK (no interactive controls found)");
    } else {
      lines.push(`Interaction smoke probe: tested ${probe.testedControls} control(s) — OK`);
    }
  }
  const hasProblems =
    staticIssues.length > 0 ||
    inspect.runtimeErrors.length > 0 ||
    inspect.undefinedCssVars.length > 0 ||
    inspect.layoutIssues.length > 0 ||
    (probe?.errors.length ?? 0) > 0;
  if (hasProblems) {
    if (inspectionPass >= INSPECT_GEN_UI_SAFETY_PASSES) {
      lines.push(
        `Safety pass cap reached (${INSPECT_GEN_UI_SAFETY_PASSES} inspections in this turn). Apply one consolidated fix for only the blocking errors in ${fileName}, then emit ::visualize{"path":"${fileName}"} directly (do not run Bash/node/python/Playwright).`,
      );
    } else {
      lines.push(
        `Real defects were found. You may keep fixing and re-inspecting in ${fileName} (no fixed pass limit), but batch ALL current fixes into ONE consolidated Edit or ONE full-file Write — never many small serial edits — and do not run Bash/node/python/Playwright.`,
      );
    }
  } else if (inspectionPass >= 2) {
    lines.push(
      `Re-check is all green (static, runtime, layout and interaction smoke probe passed). Deliver now: emit ::visualize{"path":"${fileName}"} on its own line in your final reply immediately; do not keep editing or re-inspecting.`,
    );
  } else {
    lines.push(
      `All automated checks passed. Inspect the screenshot: if you spot a clear layout or styling defect (e.g. large empty void, unbalanced columns, clipped/overlapping elements, or stray inline-code pill styling), fix everything in ONE consolidated Edit or Write and re-check; if the layout looks clean and balanced, emit ::visualize{"path":"${fileName}"} on its own line immediately without micro-polishing.`,
    );
  }
  return lines.join("\n");
}

function formatInspectGenUiModelContent(rawOutput: unknown): ModelMessageContent {
  if (!isRecord(rawOutput) || typeof rawOutput.fileName !== "string" || !isRecord(rawOutput.inspect)) {
    return typeof rawOutput === "string" ? rawOutput : JSON.stringify(rawOutput);
  }
  const output = rawOutput as unknown as InspectGenUiToolOutput;
  const text = formatInspectGenUiReportText(output);
  const base64 = output.inspect.screenshotBase64;
  const mimeType = output.inspect.screenshotMimeType;
  if (!base64 || !mimeType) return text;
  return [
    { type: "text", text },
    {
      type: "image",
      mediaType: mimeType,
      dataUrl: `data:${mimeType};base64,${base64}`,
      source: {
        id: "gen-ui-inspect",
        kind: "inline",
        mimeType,
        placeholder: `Gen UI sandbox screenshot (${output.fileName})`,
        sizeBytes: Math.floor((base64.length * 3) / 4),
      },
    },
  ];
}

const inspectGenUiHandler: ToolHandler = async (rawInput, context) => {
  const input = InspectGenUiInputSchema.parse(rawInput);
  const genUiDir = context.genUiOutputDirectory?.trim();
  if (!genUiDir) {
    return {
      isError: true,
      code: 1,
      message: "Gen UI visualization directory is not configured for this session.",
    };
  }
  if (!context.fileSystemPort) {
    return { isError: true, code: 1, message: "FileSystemPort is not available." };
  }
  const rawPath = input.path.trim();
  const resolvedPath =
    !isAbsolute(rawPath) && INSPECT_GEN_UI_BASENAME_RE.test(rawPath)
      ? join(genUiDir, rawPath)
      : rawPath;
  if (!isGenUiHtmlFilePath(resolvedPath, genUiDir)) {
    return {
      isError: true,
      code: 1,
      message: `InspectGenUi only inspects regular .html files inside the session visualization directory (${genUiDir}).`,
    };
  }
  let html: string;
  try {
    const read = await context.fileSystemPort.readTextFile(
      { path: resolvedPath, trace: createWriteTrace(context) },
      { signal: context.abortSignal },
    );
    html = read.content;
  } catch (error) {
    return {
      isError: true,
      code: 1,
      message: `Unable to read Gen UI file ${resolvedPath}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (Buffer.byteLength(html, "utf8") > INSPECT_GEN_UI_MAX_HTML_BYTES) {
    return {
      isError: true,
      code: 1,
      message: "Gen UI HTML file exceeds the 1 MB inspection limit.",
    };
  }

  const staticResult = validateGenUiHtmlFragment(html);
  const fileName = basename(resolvedPath);
  const modelSupportsImage = context.model?.properties?.inputFormat?.supportsImage !== false;
  const includeScreenshot =
    input.include_screenshot !== undefined
      ? input.include_screenshot && modelSupportsImage
      : modelSupportsImage;

  const inspectionPass = nextInspectGenUiPassCount(
    `${context.sessionId}\0${context.turnId ?? ""}\0${resolvedPath}`,
  );
  const inspect: GenUiInspectResponse = context.genUiInspectPort
    ? await context.genUiInspectPort.inspect(
        {
          sessionId: context.sessionId,
          fileName,
          html,
          ...(input.width !== undefined ? { width: input.width } : {}),
          includeScreenshot,
        },
        { signal: context.abortSignal },
      )
    : {
        ok: false,
        viewportWidth: input.width ?? GEN_UI_INSPECT_DEFAULT_WIDTH,
        contentWidth: 0,
        contentHeight: 0,
        horizontalOverflowPx: 0,
        theme: "dark",
        runtimeErrors: [],
        layoutIssues: [],
        undefinedCssVars: [],
        invisibleVisualElements: 0,
        zeroSizeMediaCount: 0,
        error: "Desktop Gen UI sandbox inspector is not available in this environment",
      };

  return {
    fileName,
    filePath: resolvedPath,
    staticIssues: [...staticResult.issues],
    inspect,
    inspectionPass,
  } satisfies InspectGenUiToolOutput;
};

export const inspectGenUiToolEntry: ToolEntry = {
  capability:
    "Render and inspect a Gen UI HTML fragment inside the isolated Desktop sandbox (DOM/CSS audit + screenshot)",
  metadata: {
    name: INSPECT_GEN_UI_TOOL_NAME,
    description:
      "Read-only real sandbox preview for an HTML fragment in the session visualization directory. Renders in the Desktop Chromium sandbox with the live visualize.css theme and returns runtime JS errors, undefined CSS variables, invisible visual blocks, layout/wrapping/overflow issues, interaction smoke probe results, and (for vision-capable models) a rendered screenshot. Call after writing an interactive view; if real defects are found, batch all fixes into one consolidated Edit or full Write and re-inspect; if all checks are green, emit ::visualize immediately.",
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    timeoutMs: 25000,
    maxOutputBytes: 1_500_000,
    sideEffectScope: "none",
    riskLevel: "low",
    needsApproval: false,
  },
  handler: inspectGenUiHandler,
  formatModelContent: formatInspectGenUiModelContent,
  inputSchema: toToolJsonSchema(InspectGenUiInputSchema),
  outputSchema: toToolJsonSchema(z.record(z.string(), z.unknown())),
  runtimeInputSchema: InspectGenUiInputSchema,
  permission: {
    permission: "read",
    reason: "InspectGenUi only renders a session visualization fragment in an isolated read-only sandbox",
    riskLevel: "low",
    sideEffectScope: "none",
    needsApproval: false,
    patternSources: ["path"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: 1_500_000,
    maxModelBytes: 1_500_000,
    strategy: "truncate",
  },
  timeout: {
    defaultMs: 25_000,
    maxMs: 30_000,
    allowCallOverride: false,
  },
  cancellation: {
    supported: true,
    cleanup: "bestEffort",
    userVisibleMessage: "Gen UI sandbox inspection was cancelled",
  },
  trace: {
    required: true,
    propagateToAdapters: true,
    recordInput: "summary",
    recordOutput: "summary",
  },
};
