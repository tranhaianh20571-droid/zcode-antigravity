import { ChevronRightIcon, EyeIcon } from "lucide-react";
import { useState } from "react";
import type {
  PermissionDocEditContext,
  PermissionDocEditItem,
} from "@zcode/shared/zcode-protocol-v4";
import { Checkbox } from "@/components/ui/checkbox.js";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible.js";
import { cn } from "@/components/lib/utils.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

const DOC_EDIT_ACTION_MESSAGE_IDS: Record<PermissionDocEditItem["action"], string> = {
  create: "chat.permission.docEdit.action.create",
  modify: "chat.permission.docEdit.action.modify",
  delete: "chat.permission.docEdit.action.delete",
};

function splitDisplayPath(displayPath: string): { directory: string; fileName: string } {
  const normalized = displayPath.replace(/\\/g, "/");
  const lastSeparator = normalized.lastIndexOf("/");
  if (lastSeparator < 0) return { directory: "", fileName: normalized };
  return {
    directory: normalized.slice(0, lastSeparator + 1),
    fileName: normalized.slice(lastSeparator + 1),
  };
}

function DocEditActionBadge({ action }: { action: PermissionDocEditItem["action"] }) {
  const { intl } = useZCodeIntl();
  return (
    <span
      data-testid="permission-doc-edit-action-badge"
      data-doc-edit-action={action}
      className={cn(
        "shrink-0 rounded border px-1.5 py-0.5 text-ui-xs font-medium leading-none",
        action === "delete"
          ? "border-destructive/40 bg-destructive/10 text-destructive"
          : action === "create"
            ? "border-success/30 bg-success/10 text-success"
            : "border-border bg-surface text-foreground-subtle",
      )}
    >
      {intl.formatMessage({ id: DOC_EDIT_ACTION_MESSAGE_IDS[action] })}
    </span>
  );
}

/** 单条文档的改法详情折叠区：独立组件持有展开状态，保证多文件清单中各条互不联动。 */
function DocEditItemDetails({ details, index }: { details: string; index: number }) {
  const { intl } = useZCodeIntl();
  const [open, setOpen] = useState(false);
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger
        data-testid={`permission-doc-edit-details-toggle-${index}`}
        className="flex min-w-0 items-center gap-1 rounded-md py-0.5 text-left text-ui-xs font-medium text-foreground-subtlest transition-colors hover:text-foreground-subtle"
      >
        <ChevronRightIcon
          className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")}
          aria-hidden="true"
        />
        <span className="min-w-0 truncate">
          {intl.formatMessage({
            id: open
              ? "chat.permission.docEdit.hideDetails"
              : "chat.permission.docEdit.showDetails",
          })}
        </span>
      </CollapsibleTrigger>
      <CollapsibleContent className="pt-1">
        <p
          className="whitespace-pre-wrap break-words rounded-lg border border-border bg-surface px-2.5 py-2 text-ui-sm leading-5 text-foreground-subtle"
          data-testid={`permission-doc-edit-details-${index}`}
        >
          {details}
        </p>
      </CollapsibleContent>
    </Collapsible>
  );
}

function DocEditPathLabel({
  item,
  index,
  onOpenPreview,
}: {
  item: PermissionDocEditItem;
  index: number;
  onOpenPreview?: (path: string) => void;
}) {
  const { intl } = useZCodeIntl();
  const { directory, fileName } = splitDisplayPath(item.displayPath);
  const canPreview = item.action !== "create" && onOpenPreview !== undefined;
  const pathContent = (
    <>
      {directory ? <span className="text-foreground-subtlest">{directory}</span> : null}
      <span className="font-medium text-foreground">{fileName}</span>
    </>
  );
  if (!canPreview) {
    return (
      <span
        className="min-w-0 break-all font-mono text-ui-sm leading-5"
        title={item.path}
        data-testid={`permission-doc-edit-path-${index}`}
      >
        {pathContent}
      </span>
    );
  }
  const previewHint = intl.formatMessage({ id: "chat.permission.docEdit.previewHint" });
  return (
    <button
      type="button"
      title={`${item.path}\n${previewHint}`}
      aria-label={`${item.displayPath} — ${previewHint}`}
      data-testid={`permission-doc-edit-path-${index}`}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onOpenPreview(item.path);
      }}
      className="flex min-w-0 max-w-full items-center gap-1 rounded-sm text-left font-mono text-ui-sm leading-5 outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-input-border-focused/30"
    >
      <span className="min-w-0 break-all">{pathContent}</span>
      <EyeIcon className="size-3 shrink-0 text-foreground-subtlest" aria-hidden="true" />
    </button>
  );
}

/**
 * Intent 纯文档修改总卡（docs/specs/intent-doc-edit-gate-and-remove-experiments.md §4.3）：
 * 卡面展示顶层整体原因（why）与逐项文件清单（客观动作徽标、相对路径/点击只读预览、改法概要与独立折叠详情）。
 * 复选框选中状态由 PermissionDialog 按 interactionId 隔离管理；本组件只负责渲染与回调。
 */
export function IntentDocEditPermissionBlock({
  context,
  selectedPaths,
  onTogglePath,
  onOpenPreview,
}: {
  context: PermissionDocEditContext;
  selectedPaths?: ReadonlySet<string>;
  onTogglePath?: (path: string, checked: boolean) => void;
  onOpenPreview?: (path: string) => void;
}) {
  const { intl } = useZCodeIntl();
  const items = context.items;
  const showCheckboxes = items.length >= 2 && onTogglePath !== undefined;
  const reason = context.reason.trim();

  return (
    <div
      className="space-y-2.5"
      data-testid="permission-doc-edit-block"
      data-doc-edit-item-count={items.length}
    >
      {reason ? (
        <p
          className="break-words text-ui-base leading-5 text-foreground"
          data-testid="permission-doc-edit-reason"
        >
          {reason}
        </p>
      ) : null}
      <div className="space-y-1.5">
        {items.map((item, index) => {
          const details = item.details?.trim() ?? "";
          return (
            <div
              key={`${item.path}:${index}`}
              className="flex min-w-0 items-start gap-2.5 rounded-lg border border-border bg-background px-2.5 py-2"
              data-testid={`permission-doc-edit-item-${index}`}
              data-doc-edit-action={item.action}
            >
              {showCheckboxes ? (
                <Checkbox
                  className="mt-0.5"
                  checked={selectedPaths?.has(item.path) !== false}
                  onCheckedChange={(checked) => onTogglePath(item.path, checked === true)}
                  aria-label={intl.formatMessage(
                    { id: "chat.permission.docEdit.selectFile" },
                    { path: item.displayPath },
                  )}
                  data-testid={`permission-doc-edit-checkbox-${index}`}
                />
              ) : null}
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <DocEditActionBadge action={item.action} />
                  <DocEditPathLabel item={item} index={index} onOpenPreview={onOpenPreview} />
                </div>
                <p
                  className="break-words text-ui-sm leading-5 text-foreground-subtle"
                  data-testid={`permission-doc-edit-summary-${index}`}
                >
                  {item.summary}
                </p>
                {details ? <DocEditItemDetails details={details} index={index} /> : null}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
