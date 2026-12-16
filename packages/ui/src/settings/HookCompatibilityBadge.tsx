import { Badge } from "@/components/ui/badge.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  getHookCompatibilityBadge,
  type HookCompatibilitySource,
} from "@/settings/hookCompatibility.js";

export function HookCompatibilityBadge({
  hook,
  className,
}: {
  hook: HookCompatibilitySource;
  className?: string;
}) {
  const { intl } = useZCodeIntl();
  const badge = getHookCompatibilityBadge(hook);
  const toneClass =
    badge.level === "compatible"
      ? "bg-success/10 text-success"
      : badge.level === "partial"
        ? "bg-warning/10 text-warning"
        : "bg-surface text-foreground-subtle";
  return (
    <Badge
      variant="secondary"
      className={`${toneClass}${className ? ` ${className}` : ""}`}
      title={badge.reasons.join(" ") || undefined}
      data-testid="hook-compatibility-badge"
      data-compatibility-level={badge.level}
    >
      {intl.formatMessage({ id: badge.labelId })}
    </Badge>
  );
}
