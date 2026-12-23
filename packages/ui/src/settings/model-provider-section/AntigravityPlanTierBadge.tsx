import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { normalizeAntigravityPlanTierLabel } from "./antigravityAccountPresentation.js";

export function AntigravityPlanTierBadge({
  planTierName,
}: {
  readonly planTierName?: string;
}) {
  const label = normalizeAntigravityPlanTierLabel(planTierName);
  const fullName = planTierName?.trim();
  if (!label || !fullName) return null;
  return (
    <ControlHintTooltip title={fullName} standalone>
      <span
        className="inline-flex items-center rounded-md bg-tag px-1.5 py-0.5 text-ui-xs font-medium text-foreground-subtle"
        data-antigravity-plan-tier={label}
      >
        {label}
      </span>
    </ControlHintTooltip>
  );
}
