import { useState } from "react";
import { MessageResponse } from "@/components/ai-elements/message.js";
import { ToolOutput } from "@/components/ai-elements/tool.js";
import { Button } from "@/components/ui/button.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { getToolCallErrorText } from "@/lib/toolError.js";
import {
  extractPlanToolCallContent,
  getPlanFileLabel,
} from "@/lib/planToolCall.js";
import { ToolSnapshotFieldNotice } from "@/ToolCallBlocks/ToolSnapshotFieldNotice.js";
import type { ToolCallBlockRenderContext } from "../shared.js";
import {
  CheckIcon,
  ChevronDown,
  ChevronUp,
  CopyIcon,
  FileTextIcon,
  NotepadTextIcon,
  PanelRightIcon,
} from "lucide-react";

/**
 * 方案 / 产物突显展示卡片（消息流内唯一界面，单源渲染）：
 * - 默认完整展开，复用 MessageResponse 渲染完整美化 Markdown；
 * - 头部仅展示单一自由 label 标签，右侧提供收起/展开、在侧边栏打开（低调图标）与复制；
 * - 底部按需展示可点击的只读 artifacts 列表（点击打开文件预览）；
 * - 不再压缩高度/渐隐截断，不挂审批按钮、不挂「查看完整计划」浮层入口，不做任务票正则拆分。
 */
export function SwitchModeToolCallBlock(context: ToolCallBlockRenderContext) {
  const { intl } = useZCodeIntl();
  const { toolCall } = context.toolCallNode;
  const errorText = getToolCallErrorText(toolCall);
  const { markdown, planFilePath, label, artifacts } = extractPlanToolCallContent(
    toolCall,
    context.workspacePath,
  );
  const snapshotNotice = (
    <ToolSnapshotFieldNotice
      refs={toolCall.snapshotRefs ?? []}
      onLoadFullToolCallFields={
        context.onLoadFullToolCallFields
          ? () => context.onLoadFullToolCallFields?.(toolCall.toolId)
          : undefined
      }
    />
  );
  const hasMarkdown = typeof markdown === "string" && markdown.length > 0;
  const [collapsed, setCollapsed] = useState(false);
  const [copiedMarkdown, setCopiedMarkdown] = useState<string | null>(null);
  const copied = copiedMarkdown === markdown;

  const openSidePane = () => {
    if (!markdown || !context.onOpenPlanDetail) return;
    context.onOpenPlanDetail({
      toolCallId: toolCall.toolId,
      markdown,
      ...(planFilePath ? { planFilePath } : {}),
    });
  };

  const openArtifact = (artifactPath: string) => {
    context.onOpenFileLink?.({
      path: artifactPath,
      label: getPlanFileLabel(artifactPath) ?? artifactPath,
      pathKind: "file",
    });
  };

  const handleCopy = () => {
    if (!markdown || typeof navigator === "undefined" || !navigator.clipboard?.writeText) return;
    void navigator.clipboard.writeText(markdown).then(
      () => setCopiedMarkdown(markdown),
      () => setCopiedMarkdown(null),
    );
  };

  if (hasMarkdown) {
    const toggleLabel = intl.formatMessage({
      id: collapsed ? "planTool.panel.expand" : "planTool.panel.collapse",
    });
    return (
      <>
        <section
          data-testid="plan-card"
          data-plan-card-collapsed={collapsed ? "true" : "false"}
          data-plan-card-label={label}
          className="w-full min-w-0 overflow-hidden rounded-xl border border-border bg-surface text-foreground shadow-xs"
        >
          <header className="flex min-w-0 items-start gap-2 px-4 pt-3 pb-1">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <NotepadTextIcon className="size-4 shrink-0 text-foreground-subtle" />
              <span
                data-testid="plan-card-label"
                className="min-w-0 truncate text-ui-base font-medium text-foreground"
              >
                {label}
              </span>
              {planFilePath ? (
                <code
                  className="min-w-0 truncate text-ui-sm text-foreground-subtlest"
                  title={planFilePath}
                >
                  {getPlanFileLabel(planFilePath)}
                </code>
              ) : null}
            </div>
            <div className="flex shrink-0 items-center gap-0.5">
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                data-testid="plan-card-toggle"
                aria-expanded={!collapsed}
                aria-label={toggleLabel}
                title={toggleLabel}
                onClick={() => setCollapsed((value) => !value)}
              >
                {collapsed ? (
                  <ChevronDown className="size-3.5" />
                ) : (
                  <ChevronUp className="size-3.5" />
                )}
              </Button>
              {context.onOpenPlanDetail ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  data-testid="plan-card-open-side-pane"
                  aria-label={intl.formatMessage({ id: "planTool.panel.open" })}
                  title={intl.formatMessage({ id: "planTool.panel.open" })}
                  onClick={openSidePane}
                >
                  <PanelRightIcon className="size-3.5" />
                </Button>
              ) : null}
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                data-testid="plan-card-copy"
                aria-label={intl.formatMessage({
                  id: copied ? "planTool.panel.copied" : "planTool.panel.copy",
                })}
                title={intl.formatMessage({
                  id: copied ? "planTool.panel.copied" : "planTool.panel.copy",
                })}
                onClick={handleCopy}
              >
                {copied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
              </Button>
            </div>
          </header>
          {collapsed ? null : (
            <div data-testid="plan-card-body" className="min-w-0 px-4 pt-1 pb-4">
              <MessageResponse
                className="min-w-0 break-words text-foreground [&_h1]:text-foreground [&_h2]:text-foreground [&_h3]:text-foreground [&_li]:text-foreground-subtle [&_p]:text-foreground-subtle"
                workspacePath={context.workspacePath}
                theme={context.theme}
                codePreviewSettings={context.codePreviewSettings}
                onOpenCodeViewer={context.onOpenCodeViewer}
                onOpenFileLink={context.onOpenFileLink}
                onOpenExternalUrl={context.onOpenBrowserUrl}
              >
                {markdown}
              </MessageResponse>
            </div>
          )}
          {artifacts.length > 0 ? (
            <div
              data-testid="plan-card-artifacts"
              className="border-t border-border px-4 py-2.5"
            >
              <div className="pb-1 text-ui-sm font-medium text-foreground-subtle">
                {intl.formatMessage({ id: "chat.planReview.artifacts" })}
              </div>
              <div className="flex flex-col gap-0.5">
                {artifacts.map((artifactPath) => (
                  <button
                    key={artifactPath}
                    type="button"
                    data-testid="plan-card-artifact"
                    title={artifactPath}
                    disabled={!context.onOpenFileLink}
                    onClick={() => openArtifact(artifactPath)}
                    className="flex w-full min-w-0 items-center gap-2 rounded-lg px-1.5 py-1 text-left text-ui-sm text-foreground-subtle transition-colors hover:bg-hover hover:text-foreground disabled:cursor-default disabled:hover:bg-transparent"
                  >
                    <FileTextIcon className="size-3.5 shrink-0 text-foreground-subtlest" />
                    <span className="min-w-0 flex-1 truncate font-mono">{artifactPath}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : null}
        </section>
        {snapshotNotice}
      </>
    );
  }

  // switch_mode 的有效信息通常就是那段 markdown 结果，不应该再套一层通用工具卡片。
  // 只有当 provider 没给出 markdown、或者当前是失败态时，才回退到最小输出块，避免 UI 彻底空白。
  if (toolCall.output !== undefined || errorText) {
    return (
      <>
        <ToolOutput errorText={errorText} output={errorText ? undefined : toolCall.output} />
        {snapshotNotice}
      </>
    );
  }

  return snapshotNotice;
}
