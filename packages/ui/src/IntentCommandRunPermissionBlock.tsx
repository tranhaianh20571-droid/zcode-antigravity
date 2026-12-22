import { AlertTriangleIcon, CopyIcon, FolderIcon } from "lucide-react";
import type { PermissionIntentCommandRunContext } from "@zcode/shared/zcode-protocol-v4";
import { CodeBlock, CodeBlockHeader } from "@/components/ai-elements/code-block.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

function commandRunEffectKey(executionMode: string): string {
  if (executionMode === "yolo") return "chat.permission.commandRun.effect.yolo";
  if (executionMode === "guarded") return "chat.permission.commandRun.effect.guarded";
  return "chat.permission.commandRun.effect.build";
}

/**
 * Intent 主 Agent 本轮首次运行非只读命令的确认视图（05d R4）：
 * 展示第一条命令（可复制）、工作目录、危险命令风险提示与按当前执行策略生成的批准效果说明。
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
  return (
    <div
      className="space-y-2 rounded-lg border border-border bg-surface px-3 py-2.5"
      data-testid="permission-intent-command-run-block"
      data-intent-command-dangerous={context.dangerous ? "true" : "false"}
      data-intent-command-policy={context.executionMode}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-ui-sm font-medium text-foreground-subtle">
          {intl.formatMessage({ id: "chat.permission.commandRun.commandLabel" })}
        </span>
        <button
          type="button"
          className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-ui-xs text-foreground-subtlest transition-colors hover:text-foreground-subtle"
          data-testid="permission-intent-command-copy"
          onClick={() => {
            void navigator.clipboard?.writeText(shownCommand);
          }}
        >
          <CopyIcon className="size-3.5" />
          {intl.formatMessage({ id: "codeBlock.copyCode" })}
        </button>
      </div>
      <CodeBlock
        code={shownCommand}
        language="bash"
        renderMermaid={false}
        contentClassName="max-h-40 overflow-auto"
        data-testid="permission-intent-command-code"
      >
        <CodeBlockHeader language="bash" showWrapButton={false} />
      </CodeBlock>
      {context.cwd ? (
        <div className="flex min-w-0 items-center gap-1.5 text-ui-sm text-foreground-subtle">
          <FolderIcon className="size-3.5 shrink-0 text-foreground-subtlest" />
          <span className="shrink-0 text-foreground-subtlest">
            {intl.formatMessage({ id: "chat.permission.commandRun.workingDirectory" })}
          </span>
          <span
            className="min-w-0 break-all font-mono text-ui-xs text-foreground-subtle"
            data-testid="permission-intent-command-cwd"
          >
            {context.cwd}
          </span>
        </div>
      ) : null}
      {context.dangerous ? (
        <p
          className="flex items-start gap-1.5 rounded-md border border-destructive/30 bg-destructive/10 px-2 py-1.5 text-ui-sm leading-5 text-destructive"
          data-testid="permission-intent-command-danger-hint"
        >
          <AlertTriangleIcon className="mt-0.5 size-4 shrink-0" />
          <span>{intl.formatMessage({ id: "chat.permission.commandRun.dangerHint" })}</span>
        </p>
      ) : null}
      <p
        className="text-ui-sm leading-5 text-foreground-subtle"
        data-testid="permission-intent-command-effect"
      >
        {intl.formatMessage({ id: commandRunEffectKey(context.executionMode) })}
      </p>
    </div>
  );
}
