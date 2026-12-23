import { AlertTriangleIcon, FolderIcon } from "lucide-react";
import type { PermissionIntentCommandRunContext } from "@zcode/shared/zcode-protocol-v4";
import { CodeBlock, CodeBlockHeader } from "@/components/ai-elements/code-block.js";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu.js";
import { toast } from "@/components/ui/toast.js";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { cn } from "@/components/lib/utils.js";

function commandRunEffectKey(executionMode: string): string {
  if (executionMode === "yolo") return "chat.permission.commandRun.effect.yolo";
  if (executionMode === "guarded") return "chat.permission.commandRun.effect.guarded";
  return "chat.permission.commandRun.effect.build";
}

/**
 * Intent 主 Agent 本轮首次运行非只读命令的确认视图（05d R4 / 2026-12-23 排版收口）：
 * 修复原因：旧版同时渲染外层「首条命令 + 复制」栏与 CodeBlockHeader，再加标题/原因/横条造成重复套娃。
 * 现在只保留 3 层留白：① 用途说明 + 至多 1 条真实风险提示（无真实风险不占位）② 单层命令代码块
 * （右上角复制由 CodeBlockHeader 提供）③ 底部工作目录与批准后策略轻元信息。
 */
export function IntentCommandRunPermissionBlock({
  context,
  command,
}: {
  context: PermissionIntentCommandRunContext;
  command: string;
}) {
  const { intl } = useZCodeIntl();
  const shownCommand = context.command || command;
  const purpose = context.description?.trim() ?? "";
  const riskNote = context.riskNote?.trim() ?? "";
  // 有具体 riskNote 时优先展示模型给出的真实风险；无 riskNote 仅 dangerous 命中时回退既有危险提示。
  const riskText =
    riskNote ||
    (context.dangerous ? intl.formatMessage({ id: "chat.permission.commandRun.dangerHint" }) : "");

  // 右键「复制路径」复制完整未截断的 context.cwd（与任务列表复制路径同一 navigator.clipboard 路径）。
  const handleCopyCwd = async () => {
    try {
      await navigator.clipboard.writeText(context.cwd);
      toast(intl.formatMessage({ id: "chat.message.copy.copied" }));
    } catch (error) {
      logger.warn("[IntentCommandRunPermissionBlock] 复制工作路径失败", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  return (
    <div
      className="space-y-3 rounded-lg border border-border bg-surface p-3.5"
      data-testid="permission-intent-command-run-block"
      data-intent-command-dangerous={context.dangerous ? "true" : "false"}
      data-intent-command-policy={context.executionMode}
    >
      {purpose || riskText ? (
        <div className="space-y-2">
          {purpose ? (
            <p
              className="text-ui-base leading-5 text-foreground"
              data-testid="permission-intent-command-purpose"
            >
              {purpose}
            </p>
          ) : null}
          {riskText ? (
            <p
              className={cn(
                "flex items-start gap-2 rounded-lg px-2.5 py-2 text-ui-sm leading-5",
                context.dangerous
                  ? "bg-destructive-surface text-destructive-surface-foreground"
                  : "bg-warning-surface text-warning-surface-foreground",
              )}
              data-testid="permission-intent-command-danger-hint"
            >
              <AlertTriangleIcon className="mt-0.5 size-4 shrink-0" />
              <span className="min-w-0 break-words">{riskText}</span>
            </p>
          ) : null}
        </div>
      ) : null}

      <CodeBlock
        code={shownCommand}
        language="bash"
        renderMermaid={false}
        contentClassName="max-h-40 overflow-auto"
        data-testid="permission-intent-command-code"
      >
        <CodeBlockHeader language="bash" showWrapButton={false} />
      </CodeBlock>

      <div className="space-y-1.5 text-ui-xs leading-5 text-foreground-subtle">
        {context.cwd ? (
          <div className="flex min-w-0 items-center gap-1.5">
            <FolderIcon className="size-3.5 shrink-0 text-foreground-subtlest" />
            <span className="shrink-0 text-foreground-subtlest">
              {intl.formatMessage({ id: "chat.permission.commandRun.workingDirectory" })}
            </span>
            {/* 单行省略展示、右侧不放复制图标；悬浮 Tooltip 看完整路径，右键菜单复制完整路径。 */}
            <ContextMenu>
              <TooltipProvider delayDuration={300}>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <ContextMenuTrigger asChild>
                      <span
                        className="min-w-0 flex-1 truncate font-mono text-foreground-subtle"
                        data-testid="permission-intent-command-cwd"
                      >
                        {context.cwd}
                      </span>
                    </ContextMenuTrigger>
                  </TooltipTrigger>
                  <TooltipContent sideOffset={4} className="block max-w-md">
                    <span className="block whitespace-pre-wrap break-all font-mono text-ui-xs leading-5">
                      {context.cwd}
                    </span>
                  </TooltipContent>
                </Tooltip>
              </TooltipProvider>
              <ContextMenuContent>
                <ContextMenuItem
                  onSelect={() => {
                    void handleCopyCwd();
                  }}
                  data-testid="permission-intent-command-cwd-copy"
                >
                  {intl.formatMessage({ id: "appHeader.copyPath" })}
                </ContextMenuItem>
              </ContextMenuContent>
            </ContextMenu>
          </div>
        ) : null}
        <p data-testid="permission-intent-command-effect">
          {intl.formatMessage({ id: commandRunEffectKey(context.executionMode) })}
        </p>
      </div>
    </div>
  );
}
