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

function builtinAgentTypeMessageId(agentType: string): string | undefined {
  const normalized = agentType.trim().toLowerCase();
  if (normalized === "general-purpose") {
    return "chat.permission.workerDispatch.agentType.generalPurpose";
  }
  if (normalized === "explore") {
    return "chat.permission.workerDispatch.agentType.explore";
  }
  if (normalized === "worker") {
    return "chat.permission.workerDispatch.agentType.worker";
  }
  return undefined;
}

/**
 * 内置 agentType 映射为当前界面语言的本地化名称（不再原样拼接英文 general-purpose）；
 * 自定义 profile 名回退保留原名，空值返回 undefined。
 */
export function resolveWorkerAgentTypeDisplayLabel(
  intl: ReturnType<typeof useZCodeIntl>["intl"],
  agentType: string | undefined,
): string | undefined {
  const trimmed = agentType?.trim();
  if (!trimmed) return undefined;
  const messageId = builtinAgentTypeMessageId(trimmed);
  return messageId ? intl.formatMessage({ id: messageId }) : trimmed;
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
  const roleText = dispatch.role?.trim();
  const rolePart = roleText ? resolveWorkerAgentTypeDisplayLabel(intl, roleText) : undefined;
  const typePart = resolveWorkerAgentTypeDisplayLabel(intl, dispatch.agentType);
  const identityParts = [rolePart, typePart].filter((item): item is string => Boolean(item));
  // role 与内置类型本地化后可能同名（例如 role 也写了 general-purpose），只展示一次。
  const uniqueIdentityParts = identityParts.filter(
    (part, index) =>
      identityParts.findIndex((other) => other.toLowerCase() === part.toLowerCase()) === index,
  );
  const roleLabel =
    uniqueIdentityParts.join(" · ") ||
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
        <span className="min-w-0 break-words" data-testid="permission-worker-dispatch-role">
          {roleLabel}
        </span>
      </div>
      {dispatch.resolvedModelLabel ? (
        <div
          className="flex min-w-0 flex-col gap-1 rounded-md border border-border bg-background px-2.5 py-2 sm:flex-row sm:items-center sm:justify-between sm:gap-3"
          data-testid="permission-worker-dispatch-model"
        >
          <span className="shrink-0 text-ui-xs font-medium text-foreground-subtlest">
            {intl.formatMessage({ id: "chat.permission.workerDispatch.modelLabel" })}
          </span>
          <span className="min-w-0 break-words text-ui-base font-semibold text-foreground">
            {dispatch.resolvedModelLabel}
          </span>
        </div>
      ) : null}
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
