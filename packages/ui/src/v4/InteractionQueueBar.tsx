import { ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  TID_V4_COLLAPSED_INTERACTION_QUEUE,
  TID_V4_INTERACTION_QUEUE_BAR,
  TID_V4_INTERACTION_QUEUE_COUNTER,
  TID_V4_INTERACTION_QUEUE_ITEM,
  TID_V4_INTERACTION_QUEUE_MENU_TRIGGER,
  TID_V4_INTERACTION_QUEUE_NEXT,
  TID_V4_INTERACTION_QUEUE_PREV,
  testId,
} from "@zcode/shared/test-ids";

export interface InteractionQueueEntry {
  interactionId: string;
  kind: "permission" | "userInput" | "pluginInstall";
  /** 来源标签：子代理 agentType/description，或主会话。 */
  originLabel: string;
  /** 动作摘要：toolName / 提问摘要 / 插件名。 */
  summary: string;
  collapsed: boolean;
  hasDraft: boolean;
}

export interface InteractionQueueControlsProps {
  entries: readonly InteractionQueueEntry[];
  activeInteractionId: string;
  onSelect: (interactionId: string) => void;
  variant: "dialog" | "capsule";
}

/**
 * T4 多子代理并发审批排队控件：只消费权威 pendingInteractions 的有序投影与本地的当前选中 id，
 * 提供 1 / N 计数、上一条/下一条与下拉直选（含来源子代理标签、动作摘要、折叠/草稿标识）。
 * 折叠态/草稿/核对结论仍由各 interactionId 独立维护，这里只做切换。
 */
export function InteractionQueueControls({
  entries,
  activeInteractionId,
  onSelect,
  variant,
}: InteractionQueueControlsProps) {
  const { intl } = useZCodeIntl();
  if (entries.length < 2) return null;
  const foundIndex = entries.findIndex((entry) => entry.interactionId === activeInteractionId);
  const activeIndex = foundIndex >= 0 ? foundIndex : 0;
  const activeEntry = entries[activeIndex]!;
  const selectRelative = (delta: number) => {
    const nextIndex = (activeIndex + delta + entries.length) % entries.length;
    onSelect(entries[nextIndex]!.interactionId);
  };
  const kindLabel = (kind: InteractionQueueEntry["kind"]) =>
    intl.formatMessage({ id: `chat.interaction.queue.kind.${kind}` });
  const counterText = intl.formatMessage(
    { id: "chat.interaction.queue.counter" },
    { current: activeIndex + 1, total: entries.length },
  );
  const menu = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          data-testid={TID_V4_INTERACTION_QUEUE_MENU_TRIGGER}
          aria-label={intl.formatMessage({ id: "chat.interaction.queue.menuLabel" })}
          className="h-6 w-6 shrink-0 p-0"
        >
          <ChevronDownIcon className="size-3.5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" sideOffset={4} className="w-80">
        {entries.map((entry, index) => (
          <DropdownMenuItem
            key={entry.interactionId}
            data-testid={testId(TID_V4_INTERACTION_QUEUE_ITEM, entry.interactionId)}
            data-active-queue-item={index === activeIndex ? "true" : "false"}
            onSelect={() => onSelect(entry.interactionId)}
            className="flex min-w-0 items-start gap-2 py-2"
          >
            <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-md border border-border text-ui-xs text-foreground-subtle">
              {index + 1}
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="flex min-w-0 flex-wrap items-center gap-1.5 text-ui-sm">
                <span className="truncate font-medium text-foreground">{entry.originLabel}</span>
                <span className="text-foreground-subtle">· {kindLabel(entry.kind)}</span>
                {entry.collapsed ? (
                  <span
                    data-testid={testId(
                      TID_V4_INTERACTION_QUEUE_ITEM,
                      `${entry.interactionId}-collapsed`,
                    )}
                    className="rounded border border-border px-1 text-ui-xs text-foreground-subtle"
                  >
                    {intl.formatMessage({ id: "chat.interaction.queue.collapsed" })}
                  </span>
                ) : null}
                {entry.hasDraft ? (
                  <span
                    data-testid={testId(
                      TID_V4_INTERACTION_QUEUE_ITEM,
                      `${entry.interactionId}-draft`,
                    )}
                    className="rounded border border-border px-1 text-ui-xs text-foreground-subtle"
                  >
                    {intl.formatMessage({ id: "chat.interaction.queue.draft" })}
                  </span>
                ) : null}
              </span>
              <span className="truncate text-ui-sm text-foreground-subtle" title={entry.summary}>
                {entry.summary}
              </span>
            </span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
  const navButtons = (
    <>
      <Button
        type="button"
        size="xs"
        variant="ghost"
        data-testid={TID_V4_INTERACTION_QUEUE_PREV}
        aria-label={intl.formatMessage({ id: "chat.interaction.queue.previous" })}
        onClick={() => selectRelative(-1)}
        className="h-6 w-6 shrink-0 p-0"
      >
        <ChevronLeftIcon className="size-3.5" />
      </Button>
      <span
        data-testid={TID_V4_INTERACTION_QUEUE_COUNTER}
        className="shrink-0 tabular-nums text-ui-xs font-medium text-foreground-subtle"
      >
        {counterText}
      </span>
      <Button
        type="button"
        size="xs"
        variant="ghost"
        data-testid={TID_V4_INTERACTION_QUEUE_NEXT}
        aria-label={intl.formatMessage({ id: "chat.interaction.queue.next" })}
        onClick={() => selectRelative(1)}
        className="h-6 w-6 shrink-0 p-0"
      >
        <ChevronRightIcon className="size-3.5" />
      </Button>
    </>
  );
  if (variant === "capsule") {
    return (
      <span
        data-testid={TID_V4_COLLAPSED_INTERACTION_QUEUE}
        className="flex shrink-0 items-center gap-0.5"
      >
        {navButtons}
        {menu}
        <span className="sr-only">{activeEntry.originLabel}</span>
      </span>
    );
  }
  return (
    <div
      data-testid={TID_V4_INTERACTION_QUEUE_BAR}
      className="flex w-full shrink-0 items-center gap-1 rounded-t-2xl border border-b-0 border-border bg-popover px-2.5 py-1.5 shadow-xs"
    >
      {navButtons}
      {menu}
      <span className="min-w-0 flex-1 truncate text-ui-sm text-foreground-subtle">
        {activeEntry.originLabel} · {kindLabel(activeEntry.kind)} · {activeEntry.summary}
      </span>
    </div>
  );
}
