import { ChevronRightIcon, UserRoundIcon, UsersRoundIcon } from "lucide-react";
import { useState } from "react";
import type {
  PermissionWorkerDispatchContext,
  PermissionWorkerDispatchItem,
} from "@zcode/shared/zcode-protocol-v4";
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

function resolveRoleLabel(
  intl: ReturnType<typeof useZCodeIntl>["intl"],
  role: string | undefined,
  agentType: string | undefined,
): string {
  const roleText = role?.trim();
  const rolePart = roleText ? resolveWorkerAgentTypeDisplayLabel(intl, roleText) : undefined;
  const typePart = resolveWorkerAgentTypeDisplayLabel(intl, agentType);
  const identityParts = [rolePart, typePart].filter((item): item is string => Boolean(item));
  // role 与内置类型本地化后可能同名（例如 role 也写了 general-purpose），只展示一次。
  const uniqueIdentityParts = identityParts.filter(
    (part, index) =>
      identityParts.findIndex((other) => other.toLowerCase() === part.toLowerCase()) === index,
  );
  return (
    uniqueIdentityParts.join(" · ") ||
    intl.formatMessage({ id: "chat.permission.workerDispatch.workerFallback" })
  );
}

/** 单条完整指令折叠区：独立组件持有自己的展开状态，保证批量清单中每项折叠互不联动。 */
function WorkerPromptCollapsible({
  fullTask,
  showLabel,
  hideLabel,
  toggleTestId = "permission-worker-dispatch-prompt-toggle",
  bodyTestId = "permission-worker-dispatch-full-task",
}: {
  fullTask: string;
  showLabel: string;
  hideLabel: string;
  toggleTestId?: string;
  bodyTestId?: string;
}) {
  const [promptOpen, setPromptOpen] = useState(false);
  return (
    <Collapsible open={promptOpen} onOpenChange={setPromptOpen}>
      <CollapsibleTrigger
        data-testid={toggleTestId}
        className="flex min-w-0 items-center gap-1 rounded-md py-0.5 text-left text-ui-xs font-medium text-foreground-subtlest transition-colors hover:text-foreground-subtle"
      >
        <ChevronRightIcon
          className={cn("size-3.5 shrink-0 transition-transform", promptOpen && "rotate-90")}
        />
        <span className="min-w-0 truncate">{promptOpen ? hideLabel : showLabel}</span>
      </CollapsibleTrigger>
      <CollapsibleContent className="pt-1.5">
        <pre
          className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-background px-2.5 py-2 font-mono text-ui-xs leading-5 text-foreground-subtle"
          data-testid={bodyTestId}
        >
          {fullTask}
        </pre>
      </CollapsibleContent>
    </Collapsible>
  );
}

function WorkerDispatchBatchItem({
  item,
  index,
}: {
  item: PermissionWorkerDispatchItem;
  index: number;
}) {
  const { intl } = useZCodeIntl();
  const roleLabel = resolveRoleLabel(intl, item.role, item.agentType);
  return (
    <div
      className="space-y-1.5 rounded-md border border-border bg-background px-2.5 py-2"
      data-testid={`permission-worker-dispatch-item-${index}`}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <UserRoundIcon className="size-3.5 shrink-0 text-foreground-subtle" />
        <span
          className="shrink-0 text-ui-xs text-foreground-subtlest"
          data-testid={`permission-worker-dispatch-item-index-${index}`}
        >
          {index + 1}.
        </span>
        <span
          className="min-w-0 break-words text-ui-sm font-medium text-foreground"
          data-testid={`permission-worker-dispatch-item-role-${index}`}
        >
          {roleLabel}
        </span>
        {item.isolation === "worktree" ? (
          <span
            className="shrink-0 rounded border border-border bg-surface px-1.5 py-0.5 text-ui-xs text-foreground-subtle"
            data-testid={`permission-worker-dispatch-item-isolation-${index}`}
          >
            {intl.formatMessage({ id: "chat.permission.workerDispatch.isolationWorktree" })}
          </span>
        ) : null}
      </div>
      {item.resolvedModelLabel ? (
        <div className="flex min-w-0 flex-col gap-1 rounded-md bg-surface px-2 py-1.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
          <span className="shrink-0 text-ui-xs text-foreground-subtlest">
            {intl.formatMessage({ id: "chat.permission.workerDispatch.modelLabel" })}
          </span>
          <span
            className="min-w-0 break-words text-ui-sm font-semibold text-foreground"
            data-testid={`permission-worker-dispatch-item-model-${index}`}
          >
            {item.resolvedModelLabel}
          </span>
        </div>
      ) : null}
      {item.description ? (
        <div className="flex min-w-0 flex-col gap-0.5 sm:flex-row sm:items-baseline sm:gap-2">
          <span className="shrink-0 text-ui-xs text-foreground-subtlest">
            {intl.formatMessage({ id: "chat.permission.workerDispatch.taskLabel" })}
          </span>
          <span className="min-w-0 break-words text-ui-xs text-foreground-subtle">
            {item.description}
          </span>
        </div>
      ) : null}
      {item.prompt ? (
        <WorkerPromptCollapsible
          fullTask={item.prompt}
          showLabel={intl.formatMessage({
            id: "chat.permission.workerDispatch.showPrompt",
          })}
          hideLabel={intl.formatMessage({
            id: "chat.permission.workerDispatch.hidePrompt",
          })}
          toggleTestId={`permission-worker-dispatch-prompt-toggle-${index}`}
          bodyTestId={`permission-worker-dispatch-full-task-${index}`}
        />
      ) : null}
    </div>
  );
}

/**
 * Intent 执行层 Worker 派发 / 恢复确认专用视图（05d R4，批量扩展见方案 A spec §2.3.3）。
 * 后端透传结构化、语言中立的 workerDispatch 上下文；这里按当前语言渲染角色、任务、
 * 可展开完整指令与获批后生效执行策略说明，不落回裸 JSON。items.length > 1 时渲染批量清单。
 */
export function WorkerDispatchPermissionBlock({
  dispatch,
}: {
  dispatch: PermissionWorkerDispatchContext;
}) {
  const { intl } = useZCodeIntl();
  const items = dispatch.items ?? [];
  const isBatch = items.length > 1;
  const fullTask = dispatch.prompt ?? dispatch.message ?? "";
  const roleLabel = resolveRoleLabel(intl, dispatch.role, dispatch.agentType);
  const policyLabel = permissionPolicyModeLabel(intl, dispatch.effectivePermissionMode);
  const policyExplanation = intl.formatMessage(
    { id: policyExplanationKey(dispatch.permissionSource) },
    { policy: policyLabel },
  );

  if (isBatch) {
    return (
      <div
        className="space-y-2.5 rounded-lg border border-border bg-surface px-3 py-2.5"
        data-testid="permission-worker-dispatch-block"
        data-worker-dispatch-action={dispatch.action}
        data-worker-dispatch-batch-count={items.length}
        data-worker-effective-policy={dispatch.effectivePermissionMode}
      >
        <div className="flex min-w-0 items-center gap-2 text-ui-base font-medium text-foreground">
          <UsersRoundIcon className="size-4 shrink-0 text-foreground-subtle" />
          <span className="min-w-0 break-words" data-testid="permission-worker-dispatch-batch-title">
            {intl.formatMessage(
              { id: "chat.permission.workerDispatch.batchHeader" },
              { count: items.length },
            )}
          </span>
        </div>
        <div className="space-y-2">
          {items.map((item, index) => (
            <WorkerDispatchBatchItem
              key={`${index}:${item.role ?? ""}:${item.description ?? ""}`}
              item={item}
              index={index}
            />
          ))}
        </div>
        <p
          className="text-ui-sm leading-5 text-foreground-subtle"
          data-testid="permission-worker-dispatch-policy"
        >
          {policyExplanation}
        </p>
        <p
          className="text-ui-xs leading-5 text-foreground-subtlest"
          data-testid="permission-worker-dispatch-turn-note"
        >
          {intl.formatMessage({ id: "chat.permission.workerDispatch.batchPolicyNote" })}
        </p>
      </div>
    );
  }

  return (
    <SingleWorkerDispatchView
      dispatch={dispatch}
      fullTask={fullTask}
      roleLabel={roleLabel}
      policyExplanation={policyExplanation}
    />
  );
}

function SingleWorkerDispatchView({
  dispatch,
  fullTask,
  roleLabel,
  policyExplanation,
}: {
  dispatch: PermissionWorkerDispatchContext;
  fullTask: string;
  roleLabel: string;
  policyExplanation: string;
}) {
  const { intl } = useZCodeIntl();
  const showPromptLabel = intl.formatMessage({
    id: "chat.permission.workerDispatch.showPrompt",
  });
  const hidePromptLabel = intl.formatMessage({
    id: "chat.permission.workerDispatch.hidePrompt",
  });
  const showMessageLabel = intl.formatMessage({
    id: "chat.permission.workerDispatch.showMessage",
  });
  return (
    <div
      className="space-y-2 rounded-lg border border-border bg-surface px-3 py-2.5"
      data-testid="permission-worker-dispatch-block"
      data-worker-dispatch-action={dispatch.action}
      data-worker-effective-policy={dispatch.effectivePermissionMode}
      data-worker-worktree-isolation={dispatch.isolation === "worktree" ? "worktree" : undefined}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2 text-ui-base font-medium text-foreground">
        <UserRoundIcon className="size-4 shrink-0 text-foreground-subtle" />
        <span className="min-w-0 break-words" data-testid="permission-worker-dispatch-role">
          {roleLabel}
        </span>
        {dispatch.isolation === "worktree" ? (
          <span
            className="shrink-0 rounded border border-border bg-background px-1.5 py-0.5 text-ui-xs font-normal text-foreground-subtle"
            data-testid="permission-worker-dispatch-isolation"
          >
            {intl.formatMessage({ id: "chat.permission.workerDispatch.isolationWorktree" })}
          </span>
        ) : null}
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
        <WorkerPromptCollapsible
          fullTask={fullTask}
          showLabel={dispatch.action === "resume" ? showMessageLabel : showPromptLabel}
          hideLabel={hidePromptLabel}
        />
      ) : null}
      <p className="text-ui-sm leading-5 text-foreground-subtle" data-testid="permission-worker-dispatch-policy">
        {policyExplanation}
      </p>
    </div>
  );
}
