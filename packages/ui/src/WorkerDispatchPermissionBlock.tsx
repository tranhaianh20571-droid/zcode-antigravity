import { ChevronRightIcon, UserRoundIcon } from "lucide-react";
import { useState } from "react";
import type { PermissionWorkerDispatchContext } from "@zcode/shared/zcode-protocol-v4";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible.js";
import { cn } from "@/components/lib/utils.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

function permissionPolicyModeLabel(
  intl: ReturnType<typeof useZCodeIntl>["intl"],
  mode: string | undefined,
): string {
  switch (mode) {
    case "build":
      return intl.formatMessage({ id: "chat.permission.policyMode.build" });
    case "guarded":
      return intl.formatMessage({ id: "chat.permission.policyMode.guarded" });
    case "yolo":
      return intl.formatMessage({ id: "chat.permission.policyMode.yolo" });
    case "edit":
      return intl.formatMessage({ id: "chat.permission.policyMode.edit" });
    case "plan":
      return intl.formatMessage({ id: "chat.permission.policyMode.plan" });
    case "auto":
      return intl.formatMessage({ id: "chat.permission.policyMode.auto" });
    default:
      return intl.formatMessage({ id: "chat.permission.policyMode.build" });
  }
}

function policyExplanationKey(source: string): string {
  switch (source) {
    case "user-profile":
      return "chat.permission.workerDispatch.policy.userProfile";
    case "restricted-profile":
      return "chat.permission.workerDispatch.policy.restrictedProfile";
    default:
      return "chat.permission.workerDispatch.policy.settings";
  }
}

/**
 * Intent 执行层 Worker 派发 / 恢复确认专用视图（05d R4）。
 * 后端透传结构化、语言中立的 workerDispatch 上下文；这里按当前语言渲染角色、任务、
 * 可展开完整指令与获批后生效执行策略说明，不落回裸 JSON。
 */
export function WorkerDispatchPermissionBlock({
  dispatch,
}: {
  dispatch: PermissionWorkerDispatchContext;
}) {
  const { intl } = useZCodeIntl();
  const [promptOpen, setPromptOpen] = useState(false);
  const fullTask = dispatch.prompt ?? dispatch.message ?? "";
  const roleLabel =
    [dispatch.role, dispatch.agentType].filter((item): item is string => Boolean(item?.trim())).join(" · ") ||
    intl.formatMessage({ id: "chat.permission.workerDispatch.workerFallback" });
  const policyLabel = permissionPolicyModeLabel(intl, dispatch.effectivePermissionMode);
  const policyExplanation = intl.formatMessage(
    { id: policyExplanationKey(dispatch.permissionSource) },
    { policy: policyLabel },
  );

  return (
    <div
      className="space-y-2 rounded-lg border border-border bg-surface px-3 py-2.5"
      data-testid="permission-worker-dispatch-block"
      data-worker-dispatch-action={dispatch.action}
      data-worker-effective-policy={dispatch.effectivePermissionMode}
    >
      <div className="flex min-w-0 items-center gap-2 text-ui-base font-medium text-foreground">
        <UserRoundIcon className="size-4 shrink-0 text-foreground-subtle" />
        <span className="min-w-0 break-words">{roleLabel}</span>
      </div>
      {dispatch.targetAgentId ? (
        <div className="flex min-w-0 flex-col gap-0.5 sm:flex-row sm:items-baseline sm:gap-2">
          <span className="shrink-0 text-ui-sm text-foreground-subtlest">
            {intl.formatMessage({ id: "chat.permission.workerDispatch.targetLabel" })}
          </span>
          <span className="min-w-0 break-all font-mono text-ui-sm text-foreground-subtle">
            {dispatch.targetAgentId}
          </span>
        </div>
      ) : null}
      {dispatch.description ? (
        <div className="flex min-w-0 flex-col gap-0.5 sm:flex-row sm:items-baseline sm:gap-2">
          <span className="shrink-0 text-ui-sm text-foreground-subtlest">
            {intl.formatMessage({ id: "chat.permission.workerDispatch.taskLabel" })}
          </span>
          <span className="min-w-0 break-words text-ui-sm text-foreground-subtle">
            {dispatch.description}
          </span>
        </div>
      ) : null}
      {fullTask ? (
        <Collapsible open={promptOpen} onOpenChange={setPromptOpen}>
          <CollapsibleTrigger
            data-testid="permission-worker-dispatch-prompt-toggle"
            className="flex min-w-0 items-center gap-1 rounded-md py-0.5 text-left text-ui-xs font-medium text-foreground-subtlest transition-colors hover:text-foreground-subtle"
          >
            <ChevronRightIcon
              className={cn("size-3.5 shrink-0 transition-transform", promptOpen && "rotate-90")}
            />
            <span className="min-w-0 truncate">
              {intl.formatMessage({
                id: promptOpen
                  ? "chat.permission.workerDispatch.hidePrompt"
                  : dispatch.action === "resume"
                    ? "chat.permission.workerDispatch.showMessage"
                    : "chat.permission.workerDispatch.showPrompt",
              })}
            </span>
          </CollapsibleTrigger>
          <CollapsibleContent className="pt-1.5">
            <pre
              className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-background px-2.5 py-2 font-mono text-ui-xs leading-5 text-foreground-subtle"
              data-testid="permission-worker-dispatch-full-task"
            >
              {fullTask}
            </pre>
          </CollapsibleContent>
        </Collapsible>
      ) : null}
      <p className="text-ui-sm leading-5 text-foreground-subtle" data-testid="permission-worker-dispatch-policy">
        {policyExplanation}
      </p>
    </div>
  );
}
