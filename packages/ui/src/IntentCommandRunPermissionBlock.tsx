import { AlertTriangleIcon, InfoIcon } from "lucide-react";
import type { PermissionIntentCommandRunContext } from "@zcode/shared/zcode-protocol-v4";
import {
  CodeBlock,
  CodeBlockCopyButton,
} from "@/components/ai-elements/code-block.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { cn } from "@/components/lib/utils.js";

export function intentCommandRunEffectMessageId(executionMode: string): string {
  if (executionMode === "yolo") return "chat.permission.commandRun.effect.yolo";
  if (executionMode === "guarded") return "chat.permission.commandRun.effect.guarded";
  return "chat.permission.commandRun.effect.build";
}

const CONFIRM_REASON_MESSAGE_IDS = {
  delete: "chat.permission.commandRun.confirmReason.delete",
  write: "chat.permission.commandRun.confirmReason.write",
  install: "chat.permission.commandRun.confirmReason.install",
  script: "chat.permission.commandRun.confirmReason.script",
  unknown_command: "chat.permission.commandRun.confirmReason.unknown_command",
  unsupported_syntax: "chat.permission.commandRun.confirmReason.unsupported_syntax",
} as const;

export function intentCommandRunConfirmReasonMessageId(kind: string): string {
  return kind in CONFIRM_REASON_MESSAGE_IDS
    ? CONFIRM_REASON_MESSAGE_IDS[kind as keyof typeof CONFIRM_REASON_MESSAGE_IDS]
    : CONFIRM_REASON_MESSAGE_IDS.unknown_command;
}

/**
 * Intent 主 Agent 本轮首次运行非只读命令的确认视图（2026-12-24 信息分层收口）：
 * 卡面只保留「干什么、险不险/为什么不只读、命令是什么」三层重点——用途 + 互斥的单行风险/原因 +
 * 单层命令代码块（去 bash 标签头、仅留内部右上角悬浮复制）。
 * 策略长说明、完整工作目录与命中的 segment 片段统一收进 PermissionDialog 标题旁的 ? 浮层，避免说明书平铺。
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
  // 风险与原因互斥：优先展示具体风险（模型 riskNote 或危险兜底），无风险时才给一行中性原因。
  const riskText =
    riskNote ||
    (context.dangerous ? intl.formatMessage({ id: "chat.permission.commandRun.dangerHint" }) : "");

  return (
    <div
      className="space-y-2.5"
      data-testid="permission-intent-command-run-block"
      data-intent-command-dangerous={context.dangerous ? "true" : "false"}
      data-intent-command-policy={context.executionMode}
    >
      {purpose ? (
        <div className="space-y-0.5">
          {context.descriptionSource === "tool_summary" ? (
            <p
              className="text-ui-xs leading-4 text-foreground-subtlest"
              data-testid="permission-intent-command-model-summary-label"
            >
              {intl.formatMessage({ id: "chat.permission.commandRun.modelSummaryLabel" })}
            </p>
          ) : null}
          <p
            className="break-words text-ui-base leading-5 text-foreground"
            data-testid="permission-intent-command-purpose"
          >
            {purpose}
          </p>
        </div>
      ) : null}

      {riskText ? (
        <p
          className={cn(
            "flex items-start gap-1.5 text-ui-sm leading-5",
            context.dangerous ? "text-destructive" : "text-warning",
          )}
          data-testid="permission-intent-command-danger-hint"
        >
          <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" />
          <span className="min-w-0 break-words">{riskText}</span>
        </p>
      ) : context.confirmReason ? (
        <p
          className="flex items-start gap-1.5 text-ui-sm leading-5 text-foreground-subtle"
          data-testid="permission-intent-command-confirm-reason"
          data-confirm-reason-kind={context.confirmReason.kind}
        >
          <InfoIcon className="mt-0.5 size-3.5 shrink-0" />
          <span className="min-w-0 break-words">
            {intl.formatMessage({
              id: intentCommandRunConfirmReasonMessageId(context.confirmReason.kind),
            })}
          </span>
        </p>
      ) : null}

      {/* CodeBlockCopyButton 必须作为 <CodeBlock> 的子节点渲染，才能从 CodeBlockContext 取到 code 文本；
          contentClassName 顶部留出按钮空间（pt-9），悬浮复制图标不会遮挡第一行命令。 */}
      <CodeBlock
        code={shownCommand}
        language="bash"
        renderMermaid={false}
        wrapLongLines
        contentClassName="max-h-40 overflow-auto px-3 pb-3 pt-9"
        data-testid="permission-intent-command-code"
      >
        <div className="absolute right-2 top-2 z-10 rounded-md bg-background/85">
          <CodeBlockCopyButton size="icon-sm" className="size-6" />
        </div>
      </CodeBlock>
    </div>
  );
}
