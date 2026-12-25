/* eslint-disable max-lines -- Edit 工具块同时维护单文件、多文件子块和 diff 预览引用稳定性；当前变更先保持同文件收口，避免为行数拆分引入展示回归。 */
import { LoaderCircle, PencilIcon } from "lucide-react";
import { useCallback, useMemo } from "react";
import { ToolCallBody } from "@/ToolCallBlocks/ToolCallBody.js";
import { ToolSnapshotFieldNotice } from "@/ToolCallBlocks/ToolSnapshotFieldNotice.js";
import { getFileDisplayPath } from "@/lib/fileDisplay.js";
import type { ToolInlinePreview } from "@/lib/toolDisplay.js";
import { ToolLayout } from "../ToolLayout.js";
import type { ToolCallBlockRenderContext } from "../shared.js";
import { EditInlineDiffContent } from "@/ToolCallBlocks/renderers/EditInlineDiffContent.js";
import {
  getEditKindLabelMessageId,
  renderDiffCount,
  renderJoinedFileChips,
  renderFileChip,
  type EditKindSource,
  type RawToolCallFileSummary,
} from "../shared.js";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

const EDIT_TOOL_ICON = <PencilIcon className="size-4 shrink-0 text-foreground-subtle" />;
// Gen UI 写入目标：.../visualizations/<64位hex>/<lowercase-hyphen>.html（兼容 Windows 分隔符）。
const GEN_UI_OUTPUT_PATH_PATTERN =
  /(?:^|[\\/])visualizations[\\/][0-9a-f]{64}[\\/][a-z0-9]+(?:-[a-z0-9]+)*\.html$/u;
function isGenUiVisualizationWrite(
  summaries: readonly Pick<RawToolCallFileSummary, "path" | "operationKind">[],
): boolean {
  return (
    summaries.length > 0 &&
    summaries.every(
      (summary) =>
        summary.operationKind !== "delete" && GEN_UI_OUTPUT_PATH_PATTERN.test(summary.path),
    )
  );
}

const EDIT_SINGLE_LAYOUT = {
  canToggle: true,
  forceOpen: false,
} as const;

const EDIT_CHILD_LAYOUT = {
  canToggle: true,
  forceOpen: false,
} as const;

type EditToolCall = ToolCallBlockRenderContext["toolCallNode"]["toolCall"];
type EditFileSummary = NonNullable<ToolCallBlockRenderContext["rawFileSummaries"]>[number];
type UnsuccessfulEditState = "failed" | "denied" | "cancelled";

function readRawToolStatus(raw: unknown): string {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return "";
  }

  const { status } = raw as { status?: unknown };
  return typeof status === "string" ? status.toLowerCase() : "";
}

// Bugfix: 写入工具被权限拒绝、失败或取消后真实磁盘并未修改，但 fileSummaryHeuristics 会用
// input.content / oldString / newString 兜底拼出 patch 与 changeStat。共享解析层不能改（PermissionDialog
// 审批预览依赖它），因此卡片层在终态未成功时抑制 diffCount、内联假补丁和点击打开右侧栏 Diff。
function resolveUnsuccessfulEditState(
  toolCall: EditToolCall,
  errorText: string | undefined,
): UnsuccessfulEditState | null {
  const toolStatus = toolCall.status.toLowerCase();
  const rawStatus = readRawToolStatus(toolCall.raw);
  if (toolStatus === "denied" || rawStatus === "denied") return "denied";
  if (
    toolStatus === "cancelled" ||
    toolStatus === "stopped" ||
    rawStatus === "cancelled" ||
    rawStatus === "stopped"
  ) {
    return "cancelled";
  }
  if (
    toolStatus === "failed" ||
    toolStatus === "error" ||
    rawStatus === "failed" ||
    rawStatus === "error" ||
    toolCall.error !== undefined ||
    Boolean(errorText)
  ) {
    return "failed";
  }
  return null;
}

function getUnsuccessfulEditKindLabelId(
  summaries: readonly Pick<EditFileSummary, "operationKind">[],
): "chat.toolCall.kind.write" | "chat.toolCall.kind.delete" | "chat.toolCall.kind.edit" {
  if (summaries.length > 0) {
    if (summaries.every((summary) => summary.operationKind === "write")) {
      return "chat.toolCall.kind.write";
    }
    if (summaries.every((summary) => summary.operationKind === "delete")) {
      return "chat.toolCall.kind.delete";
    }
  }
  return "chat.toolCall.kind.edit";
}

function buildUnsuccessfulToolBodyModel(
  displayModel: ToolCallBlockRenderContext["displayModel"],
  toolCall: EditToolCall,
  errorText: string | undefined,
): ToolCallBlockRenderContext["displayModel"] {
  return {
    ...displayModel,
    // 未成功时禁止 ToolCallBody 回退渲染 displayModel.inlinePreview（Write/Edit 会从入参提取文本或补丁），
    // 改为直接展示入参与错误/输出分区。
    inlinePreview: { type: "none" },
    showInput: toolCall.input !== undefined,
    showOutput: toolCall.output !== undefined || Boolean(errorText) || Boolean(toolCall.error),
  };
}

export function buildEditCodeViewerSource(
  summary: NonNullable<ToolCallBlockRenderContext["rawFileSummaries"]>[number],
): CodeViewerSource {
  if (!summary.patch) {
    return {
      type: "file",
      title: summary.fileName,
      path: summary.path,
    };
  }

  return {
    type: "patch",
    title: summary.fileName,
    // summary.filePath 是 fileDisplay 生成的目录展示路径，不是可打开的文件路径。
    // 传给 side pane 后会按目录解析图标，导致 .ts/.tsx diff tab 退回通用文件图标。
    path: summary.path,
    patch: summary.patch,
  };
}

function buildEditInlinePreview(
  summary: NonNullable<ToolCallBlockRenderContext["rawFileSummaries"]>[number] | null,
): ToolInlinePreview | undefined {
  if (!summary?.patch) {
    return undefined;
  }

  // edit 摘要层已经能从 rawFileSummaries 拿到单文件 patch，
  // 但展开区之前只认 displayModel.inlinePreview，导致卡片自动展开后看不到 diff preview。
  // 这里把当前文件的 patch 直接转成 content 里的 diff 块，避免 ToolCallBody 再次抢走这份预览。
  const source = buildEditCodeViewerSource(summary);
  if (source.type !== "patch") {
    return undefined;
  }

  return {
    type: "patch",
    source,
  };
}

export function EditToolCallBlock(context: ToolCallBlockRenderContext) {
  const { intl } = useZCodeIntl();
  const { toolCallNode, rawFileSummaries, isRunning, statusLabel, errorText, onOpenCodeViewer } =
    context;
  const { toolCall } = toolCallNode;
  const genUiWrite = isGenUiVisualizationWrite(rawFileSummaries);
  const hasMultipleFiles = rawFileSummaries.length > 1;
  // PermissionDialog 显式传 isPermissionPreview（合成 toolCall.status 为 completed），审批前必须继续展示 Diff 预览。
  const unsuccessfulState = context.isPermissionPreview
    ? null
    : resolveUnsuccessfulEditState(toolCall, errorText);
  const isUnsuccessful = unsuccessfulState !== null;
  // legacy mapToolStatus 会把 cancelled/error 落到 input-streaming；未成功终态必须停掉运行态与扫光。
  const effectiveIsRunning = isUnsuccessful ? false : isRunning;
  const effectiveStatusLabel = isUnsuccessful
    ? intl.formatMessage({
        id:
          unsuccessfulState === "denied"
            ? "chat.toolCall.status.denied"
            : unsuccessfulState === "cancelled"
              ? "chat.toolCall.status.stopped"
              : "chat.toolCall.status.failed",
      })
    : statusLabel;
  const openFilePreview = useCallback(
    (summary: EditFileSummary) => {
      if (!onOpenCodeViewer || isUnsuccessful) {
        return;
      }

      onOpenCodeViewer(buildEditCodeViewerSource(summary));
    },
    [isUnsuccessful, onOpenCodeViewer],
  );

  const primaryText = useMemo(
    () =>
      rawFileSummaries.length > 0
        ? renderJoinedFileChips(rawFileSummaries, {
            // 未成功时保留纯文本目标文件名，但不提供点击打开右侧栏假 Patch / 不存在文件的能力。
            clickable: !isUnsuccessful && Boolean(onOpenCodeViewer),
            basePath: context.workspacePath,
            onClick: openFilePreview,
          })
        : null,
    [context.workspacePath, isUnsuccessful, onOpenCodeViewer, openFilePreview, rawFileSummaries],
  );
  const totalChangeStat = useMemo(
    () =>
      rawFileSummaries.reduce(
        (acc, summary) => {
          if (!summary.changeStat) {
            return acc;
          }

          return {
            added: acc.added + summary.changeStat.added,
            removed: acc.removed + summary.changeStat.removed,
          };
        },
        { added: 0, removed: 0 },
      ),
    [rawFileSummaries],
  );
  const diffCount = useMemo(
    () =>
      renderDiffCount(totalChangeStat, {
        animateInitial: context.animateDiffCountOnMount,
      }),
    [context.animateDiffCountOnMount, totalChangeStat],
  );
  const kindLabel = intl.formatMessage({
    id: isUnsuccessful
      ? getUnsuccessfulEditKindLabelId(rawFileSummaries)
      : getEditKindLabelMessageId(
          rawFileSummaries.map((summary) => summary.operationKind),
          rawFileSummaries.map((summary) => summary.actionLabel),
          effectiveIsRunning,
          {
            kind: toolCall.kind,
            title: toolCall.title,
            input: toolCall.input,
            output: toolCall.output,
            raw: toolCall.raw,
          } satisfies EditKindSource,
        ),
  });
  const layoutConfig = hasMultipleFiles
    ? {
        canToggle: true,
        forceOpen: false,
        autoOpen: false,
      }
    : EDIT_SINGLE_LAYOUT;
  const expandedPrimaryText = useMemo(
    () =>
      rawFileSummaries.length > 1 ? (
        <span>
          {intl.formatMessage(
            { id: "chat.toolCall.edit.multipleFiles" },
            { count: String(rawFileSummaries.length) },
          )}
        </span>
      ) : (
        primaryText
      ),
    [intl, primaryText, rawFileSummaries.length],
  );
  const singleFileInlinePreview = isUnsuccessful
    ? undefined
    : buildEditInlinePreview(
        rawFileSummaries.length === 1 ? (rawFileSummaries[0] ?? null) : null,
      );
  const bodyDisplayModel = useMemo(
    () =>
      isUnsuccessful
        ? buildUnsuccessfulToolBodyModel(context.displayModel, toolCall, errorText)
        : context.displayModel,
    [context.displayModel, errorText, isUnsuccessful, toolCall],
  );
  const bodyToolCall = useMemo(
    () =>
      isUnsuccessful && !toolCall.error && errorText
        ? { ...toolCall, error: errorText }
        : toolCall,
    [errorText, isUnsuccessful, toolCall],
  );
  const handleLoadFullToolCallFields = context.onLoadFullToolCallFields;
  const renderContent = useCallback(
    () =>
      rawFileSummaries.length === 0 ? (
        // Fallback for edit tools without raw file summaries (e.g., failed edits)
        <>
          <ToolCallBody
            childToolList={null}
            displayModel={bodyDisplayModel}
            toolCall={bodyToolCall}
            workspacePath={context.workspacePath}
            theme={context.theme}
            codePreviewSettings={context.codePreviewSettings}
            onOpenCodeViewer={context.onOpenCodeViewer}
            onOpenFileLink={context.onOpenFileLink}
            onOpenBrowserUrl={context.onOpenBrowserUrl}
          />
          <ToolSnapshotFieldNotice
            refs={toolCall.snapshotRefs ?? []}
            onLoadFullToolCallFields={
              handleLoadFullToolCallFields
                ? () => handleLoadFullToolCallFields(toolCall.toolId)
                : undefined
            }
          />
        </>
      ) : (
        <>
          {hasMultipleFiles ? (
            <div className="ml-2 space-y-2 border-border border-l pl-3.5 border-border">
              {/* 多文件 edit 的主体只展示一份总览，下面把每个文件拆成独立块，
              这样既能保留总 diff 预览，也能满足“每个文件一个 edit block”的展示。 */}
              {rawFileSummaries.map((summary, index) => (
                <EditFileSummaryBlock
                  key={`${summary.path}:${index}`}
                  summary={summary}
                  isRunning={effectiveIsRunning}
                  statusLabel={effectiveStatusLabel}
                  errorText={errorText}
                  toolId={`${toolCall.toolId}:${index}`}
                  isUnsuccessful={isUnsuccessful}
                  onOpenCodeViewer={context.onOpenCodeViewer}
                  onOpenFileLink={context.onOpenFileLink}
                  onOpenBrowserUrl={context.onOpenBrowserUrl}
                  childToolList={null}
                  displayModel={bodyDisplayModel}
                  toolCall={bodyToolCall}
                  workspacePath={context.workspacePath}
                  theme={context.theme}
                  codePreviewSettings={context.codePreviewSettings}
                  animateDiffCountOnMount={context.animateDiffCountOnMount}
                  showIcon={false}
                  sourceLabel={context.sourceLabel}
                />
              ))}
              <ToolSnapshotFieldNotice
                refs={toolCall.snapshotRefs ?? []}
                onLoadFullToolCallFields={
                  handleLoadFullToolCallFields
                    ? () => handleLoadFullToolCallFields(toolCall.toolId)
                    : undefined
                }
              />
            </div>
          ) : (
            <div className="space-y-3">
              {singleFileInlinePreview?.type === "patch" ? (
                // edit 的 diff 预览需要直接挂在 content 里，避免 ToolCallBody 再次接管 inlinePreview
                // 后把单文件 patch 吃掉，导致展开后只剩输入/输出而看不到真正的变更内容。
                <EditInlineDiffContent
                  preview={singleFileInlinePreview.source}
                  theme={context.theme}
                  codePreviewSettings={context.codePreviewSettings}
                />
              ) : null}
              <ToolCallBody
                childToolList={context.childToolList}
                displayModel={bodyDisplayModel}
                inlinePreviewOverride={
                  singleFileInlinePreview?.type === "patch" || isUnsuccessful
                    ? { type: "none" }
                    : undefined
                }
                toolCall={bodyToolCall}
                workspacePath={context.workspacePath}
                theme={context.theme}
                codePreviewSettings={context.codePreviewSettings}
                onOpenCodeViewer={context.onOpenCodeViewer}
                onOpenFileLink={context.onOpenFileLink}
                onOpenBrowserUrl={context.onOpenBrowserUrl}
              />
              <ToolSnapshotFieldNotice
                refs={toolCall.snapshotRefs ?? []}
                onLoadFullToolCallFields={
                  handleLoadFullToolCallFields
                    ? () => handleLoadFullToolCallFields(toolCall.toolId)
                    : undefined
                }
              />
            </div>
          )}
        </>
      ),
    [
      bodyDisplayModel,
      bodyToolCall,
      context.animateDiffCountOnMount,
      context.childToolList,
      context.codePreviewSettings,
      context.onOpenBrowserUrl,
      context.onOpenCodeViewer,
      context.onOpenFileLink,
      context.sourceLabel,
      context.theme,
      context.workspacePath,
      effectiveIsRunning,
      effectiveStatusLabel,
      errorText,
      handleLoadFullToolCallFields,
      hasMultipleFiles,
      isUnsuccessful,
      rawFileSummaries,
      singleFileInlinePreview,
      toolCall,
    ],
  );

  const quietGenUiWrite = genUiWrite && !isUnsuccessful && !effectiveIsRunning;

  if (genUiWrite && effectiveIsRunning) {
    // 生成过程投影为安静的原生加载态：折叠底层文件路径与 diff 细节，不改协议与持久化。
    return (
      <div
        role="status"
        data-testid="gen-ui-write-loading"
        className="flex items-center gap-2 py-1 text-ui-base text-foreground-subtle"
      >
        <LoaderCircle className="size-4 shrink-0 animate-spin" aria-hidden="true" />
        <span>{intl.formatMessage({ id: "genUi.drawing" })}</span>
      </div>
    );
  }
  return (
    <>
      <ToolLayout
        toolId={toolCall.toolId}
        icon={EDIT_TOOL_ICON}
        showIcon={context.showIcon !== false}
        // edit 的 diff 预览挂在 content 里；单文件和子文件如果不可展开，
        // 用户只能看到摘要行，无法在消息流里直接查看变更。
        {...layoutConfig}
        canToggle={!context.isOfficeMode && layoutConfig.canToggle}
        forceOpen={!context.isOfficeMode && layoutConfig.forceOpen}
        kindLabel={
          quietGenUiWrite
            ? intl.formatMessage({ id: "genUi.drawing.complete" })
            : (context.kindLabelOverride ?? kindLabel)
        }
        sourceLabel={quietGenUiWrite ? undefined : context.sourceLabel}
        primaryText={quietGenUiWrite ? null : primaryText}
        prioritizePrimaryText
        expandedPrimaryText={quietGenUiWrite ? null : expandedPrimaryText}
        diffCount={
          context.isOfficeMode || isUnsuccessful || quietGenUiWrite ? undefined : diffCount
        }
        hideDiffCountWhenOpen={hasMultipleFiles}
        statusLabel={quietGenUiWrite ? undefined : effectiveStatusLabel}
        statusTooltip={isUnsuccessful ? errorText : undefined}
        showFailureStatus={!quietGenUiWrite && isUnsuccessful}
        isRunning={effectiveIsRunning}
        title={quietGenUiWrite ? undefined : toolCall.title}
        renderContent={renderContent}
      />
      {/* <pre className="text-[8px]">{JSON.stringify(toolCall, null, 2)}</pre> */}
    </>
  );
}

function EditFileSummaryBlock({
  summary,
  isRunning,
  statusLabel,
  errorText,
  toolId,
  isUnsuccessful,
  onOpenCodeViewer,
  onOpenFileLink,
  onOpenBrowserUrl,
  childToolList,
  displayModel,
  toolCall,
  workspacePath,
  theme,
  codePreviewSettings,
  showIcon = true,
  sourceLabel,
  animateDiffCountOnMount = false,
}: {
  summary: EditFileSummary;
  isRunning: boolean;
  statusLabel: string;
  errorText?: string;
  toolId: string;
  isUnsuccessful: boolean;
  onOpenCodeViewer?: ToolCallBlockRenderContext["onOpenCodeViewer"];
  onOpenFileLink?: ToolCallBlockRenderContext["onOpenFileLink"];
  onOpenBrowserUrl?: ToolCallBlockRenderContext["onOpenBrowserUrl"];
  childToolList: ToolCallBlockRenderContext["childToolList"];
  displayModel: ToolCallBlockRenderContext["displayModel"];
  toolCall: ToolCallBlockRenderContext["toolCallNode"]["toolCall"];
  workspacePath: string;
  theme?: ToolCallBlockRenderContext["theme"];
  codePreviewSettings?: ToolCallBlockRenderContext["codePreviewSettings"];
  showIcon?: boolean;
  sourceLabel?: string;
  animateDiffCountOnMount?: boolean;
}) {
  const { intl } = useZCodeIntl();
  const kindLabel = intl.formatMessage({
    id: isUnsuccessful
      ? getUnsuccessfulEditKindLabelId([summary])
      : getEditKindLabelMessageId([summary.operationKind], [summary.actionLabel], isRunning),
  });
  // 与单文件块一致：子文件未成功时同样不展示伪造的内联补丁、diffCount 或可点击假 Diff。
  const inlinePreviewOverride = isUnsuccessful ? undefined : buildEditInlinePreview(summary);
  const openFilePreview = useCallback(() => {
    if (!onOpenCodeViewer || isUnsuccessful) {
      return;
    }

    onOpenCodeViewer(buildEditCodeViewerSource(summary));
  }, [isUnsuccessful, onOpenCodeViewer, summary]);
  const primaryText = useMemo(
    () =>
      renderFileChip({
        summary,
        clickable: !isUnsuccessful && Boolean(onOpenCodeViewer),
        basePath: workspacePath,
        onClick: openFilePreview,
      }),
    [isUnsuccessful, onOpenCodeViewer, openFilePreview, summary, workspacePath],
  );
  const diffCount = useMemo(
    () =>
      renderDiffCount(summary.changeStat, {
        animateInitial: animateDiffCountOnMount,
      }),
    [animateDiffCountOnMount, summary.changeStat],
  );
  const title = useMemo(
    () => getFileDisplayPath(summary.filePath ?? summary.path, workspacePath),
    [summary.filePath, summary.path, workspacePath],
  );
  const renderContent = useCallback(
    () => (
      <div className="space-y-3">
        {inlinePreviewOverride?.type === "patch" ? (
          <EditInlineDiffContent
            preview={inlinePreviewOverride.source}
            theme={theme}
            codePreviewSettings={codePreviewSettings}
          />
        ) : null}
        <ToolCallBody
          childToolList={childToolList}
          displayModel={displayModel}
          inlinePreviewOverride={
            inlinePreviewOverride?.type === "patch" || isUnsuccessful ? { type: "none" } : undefined
          }
          toolCall={toolCall}
          workspacePath={workspacePath}
          theme={theme}
          codePreviewSettings={codePreviewSettings}
          onOpenCodeViewer={onOpenCodeViewer}
          onOpenFileLink={onOpenFileLink}
          onOpenBrowserUrl={onOpenBrowserUrl}
        />
      </div>
    ),
    [
      childToolList,
      codePreviewSettings,
      displayModel,
      inlinePreviewOverride,
      isUnsuccessful,
      onOpenBrowserUrl,
      onOpenCodeViewer,
      onOpenFileLink,
      theme,
      toolCall,
      workspacePath,
    ],
  );

  return (
    <>
      <ToolLayout
        toolId={toolId}
        icon={EDIT_TOOL_ICON}
        showIcon={showIcon !== false}
        // 多文件 edit 的每个子文件都有自己的 diff content，必须允许单独展开查看。
        {...EDIT_CHILD_LAYOUT}
        kindLabel={kindLabel}
        sourceLabel={sourceLabel}
        primaryText={primaryText}
        prioritizePrimaryText
        diffCount={isUnsuccessful ? undefined : diffCount}
        statusLabel={statusLabel}
        statusTooltip={isUnsuccessful ? errorText : undefined}
        showFailureStatus={isUnsuccessful}
        isRunning={isRunning}
        title={title}
        renderContent={renderContent}
      />
    </>
  );
}
