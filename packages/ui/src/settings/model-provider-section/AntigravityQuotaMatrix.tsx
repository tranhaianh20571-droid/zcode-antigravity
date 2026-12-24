import { RefreshCw } from "lucide-react";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { Button } from "@/components/ui/button.js";
import { Progress } from "@/components/ui/progress.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  formatAntigravityQuotaCheckedAt,
  formatAntigravityQuotaResetCountdown,
  shortAntigravityQuotaGroupName,
} from "./antigravityAccountPresentation.js";
import type {
  AntigravityQuotaView,
  AntigravityQuotaWindowView,
} from "./antigravityAccountsUiTypes.js";

const HIGH_USAGE_PERCENT = 85;

interface QuotaMatrixRow {
  readonly key: string;
  readonly label: string;
  readonly tooltip: string;
  readonly fiveHour?: AntigravityQuotaWindowView;
  readonly weekly?: AntigravityQuotaWindowView;
}

function quotaSlot(window: AntigravityQuotaWindowView): "fiveHour" | "weekly" | null {
  if (window.window === "5h") return "fiveHour";
  if (window.window === "weekly" || window.window === "7d") return "weekly";
  return null;
}

function buildQuotaRows(quota: AntigravityQuotaView): {
  rows: QuotaMatrixRow[];
  ungrouped: AntigravityQuotaWindowView[];
} {
  if (quota.groups && quota.groups.length > 0) {
    return {
      rows: quota.groups.map((group) => ({
        key: group.name,
        label: shortAntigravityQuotaGroupName(group.name),
        tooltip: group.description
          ? `${group.name} — ${group.description}`
          : group.name,
        ...(group.fiveHour ? { fiveHour: group.fiveHour } : {}),
        ...(group.weekly ? { weekly: group.weekly } : {}),
      })),
      ungrouped: [],
    };
  }
  // 兼容尚未提供 groups 的旧 Host 或缓存：把带 5h/weekly 标识的扁平 windows 归入二维表。
  const byGroup = new Map<string, { fiveHour?: AntigravityQuotaWindowView; weekly?: AntigravityQuotaWindowView }>();
  const ungrouped: AntigravityQuotaWindowView[] = [];
  for (const window of quota.windows) {
    const slot = quotaSlot(window);
    if (!slot) {
      ungrouped.push(window);
      continue;
    }
    const key = window.name || (slot === "fiveHour" ? "5h" : "weekly");
    const entry = byGroup.get(key) ?? {};
    if (slot === "fiveHour" && !entry.fiveHour) entry.fiveHour = window;
    if (slot === "weekly" && !entry.weekly) entry.weekly = window;
    byGroup.set(key, entry);
  }
  return {
    rows: [...byGroup.entries()].map(([name, entry]) => ({
      key: name,
      label: shortAntigravityQuotaGroupName(name),
      tooltip: name,
      ...(entry.fiveHour ? { fiveHour: entry.fiveHour } : {}),
      ...(entry.weekly ? { weekly: entry.weekly } : {}),
    })),
    ungrouped,
  };
}

function QuotaMatrixCell({
  window,
  nowMs,
}: {
  readonly window?: AntigravityQuotaWindowView;
  readonly nowMs: number;
}) {
  if (!window) {
    return (
      <div className="flex items-center text-ui-sm text-foreground-subtlest">-</div>
    );
  }
  const usedPercent = Math.min(100, Math.max(0, Math.round(window.usedPercent)));
  const highUsage = usedPercent >= HIGH_USAGE_PERCENT;
  // 按产品规则：无重置时间或 0% 已用时省略倒计时。
  const countdown =
    usedPercent > 0
      ? formatAntigravityQuotaResetCountdown(window.resetsAt, nowMs)
      : null;
  return (
    <div
      className="min-w-0 space-y-1"
      data-quota-window={window.window ?? window.id}
      data-used-percent={usedPercent}
    >
      <div className="flex items-baseline justify-between gap-1 text-ui-xs tabular-nums">
        <span className="font-medium text-foreground">{usedPercent}%</span>
        {countdown ? (
          <span className="shrink-0 text-foreground-subtle">{countdown}</span>
        ) : null}
      </div>
      {/* 修复原因：外层容器在暗色模式下为 bg-background，默认 bg-muted 轨道对比度不足导致 0% 与剩余部分隐身；使用 bg-foreground/15 保证暗/亮色主题下均清晰可见。 */}
      <Progress
        value={usedPercent}
        aria-label={`${usedPercent}%`}
        className="h-1.5 bg-foreground/15"
        indicatorClassName={highUsage ? "bg-warning" : "bg-primary"}
      />
    </div>
  );
}

export function AntigravityQuotaMatrix({
  quota,
  nowMs,
  busy = false,
  onRefresh,
}: {
  readonly quota: AntigravityQuotaView | { readonly error: string };
  readonly nowMs: number;
  readonly busy?: boolean;
  readonly onRefresh?: () => void;
}) {
  const { intl, locale } = useZCodeIntl();
  if ("error" in quota) {
    return (
      <div className="flex items-start justify-between gap-2 rounded-lg border border-border bg-background p-3">
        <p className="text-ui-sm text-destructive">{quota.error}</p>
        {onRefresh ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 shrink-0 px-2 text-ui-xs"
            disabled={busy}
            onClick={onRefresh}
            aria-label={intl.formatMessage({ id: "settings.modelProvider.antigravity.refreshQuota" })}
          >
            <RefreshCw className={`size-3 ${busy ? "animate-spin" : ""}`} />
          </Button>
        ) : null}
      </div>
    );
  }

  const { rows, ungrouped } = buildQuotaRows(quota);
  const hasMatrix = rows.length > 0;
  const formattedCheckedAt = formatAntigravityQuotaCheckedAt(
    quota.checkedAt,
    locale,
    nowMs,
  );

  return (
    <div
      className="space-y-2.5 rounded-lg border border-border bg-background p-3"
      data-antigravity-quota-matrix="true"
    >
      <div className="flex items-center justify-between gap-2 text-ui-xs text-foreground-subtle">
        <span className="min-w-0 truncate">
          {intl.formatMessage(
            { id: "settings.modelProvider.antigravity.quotaCheckedAt" },
            { time: formattedCheckedAt },
          )}
          {quota.throttled
            ? ` · ${intl.formatMessage({ id: "settings.modelProvider.antigravity.quotaThrottled" })}`
            : ""}
        </span>
        {onRefresh ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 shrink-0 px-2 text-ui-xs text-foreground-subtle hover:text-foreground"
            disabled={busy}
            onClick={onRefresh}
            aria-label={intl.formatMessage({ id: "settings.modelProvider.antigravity.refreshQuota" })}
          >
            <RefreshCw className={`size-3 ${busy ? "animate-spin" : ""}`} />
          </Button>
        ) : null}
      </div>

      {hasMatrix ? (
        <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)_minmax(0,1.5fr)] items-start gap-x-3 gap-y-2.5">
          <div className="text-ui-xs font-medium text-foreground-subtle">
            {intl.formatMessage({
              id: "settings.modelProvider.antigravity.quotaHeaderUsedReset",
            })}
          </div>
          <div className="text-ui-xs font-medium text-foreground-subtle tabular-nums">
            {intl.formatMessage({
              id: "settings.modelProvider.antigravity.quotaHeader5h",
            })}
          </div>
          <div className="text-ui-xs font-medium text-foreground-subtle tabular-nums">
            {intl.formatMessage({
              id: "settings.modelProvider.antigravity.quotaHeaderWeekly",
            })}
          </div>
          {rows.map((row) => (
            <div key={row.key} className="contents">
              <ControlHintTooltip title={row.tooltip} standalone>
                <span className="block min-w-0 truncate self-center text-ui-sm text-foreground">
                  {row.label}
                </span>
              </ControlHintTooltip>
              <QuotaMatrixCell window={row.fiveHour} nowMs={nowMs} />
              <QuotaMatrixCell window={row.weekly} nowMs={nowMs} />
            </div>
          ))}
        </div>
      ) : null}

      {ungrouped.length > 0 ? (
        <ul className="space-y-1">
          {ungrouped.map((window) => {
            const countdown =
              window.usedPercent > 0
                ? formatAntigravityQuotaResetCountdown(window.resetsAt, nowMs)
                : null;
            return (
              <li
                key={window.id}
                className="flex items-center justify-between gap-3 text-ui-sm text-foreground"
              >
                <span className="min-w-0 truncate">{window.name || window.id}</span>
                <span className="shrink-0 text-ui-xs text-foreground-subtle tabular-nums">
                  {Math.round(window.usedPercent)}%
                  {countdown ? ` · ${countdown}` : ""}
                </span>
              </li>
            );
          })}
        </ul>
      ) : null}

      {!hasMatrix && ungrouped.length === 0 ? (
        <p className="text-ui-sm text-foreground-subtle">
          {intl.formatMessage({
            id: "settings.modelProvider.antigravity.noQuotaWindows",
          })}
        </p>
      ) : null}
    </div>
  );
}
