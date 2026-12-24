import { useState } from "react";
import {
  ChevronDown,
  ChevronUp,
  LogOut,
  RefreshCw,
} from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { AntigravityPlanTierBadge } from "./AntigravityPlanTierBadge.js";
import { AntigravityQuotaMatrix } from "./AntigravityQuotaMatrix.js";
import type {
  AntigravityAccountAuthMethod,
  AntigravityAccountSummaryView,
  AntigravityQuotaView,
} from "./antigravityAccountsUiTypes.js";

const AUTH_METHOD_LABEL_IDS: Record<AntigravityAccountAuthMethod, string> = {
  "oauth-personal": "settings.modelProvider.antigravity.authPersonal",
  "oauth-business": "settings.modelProvider.antigravity.authBusiness",
  "gemini-api-key": "settings.modelProvider.antigravity.authGeminiApiKey",
  "agent-platform": "settings.modelProvider.antigravity.authAgentPlatform",
};

export function AntigravityAccountCard({
  account,
  quota,
  busy,
  nowMs,
  onRefreshModels,
  onLoadQuota,
  onSignOut,
}: {
  readonly account: AntigravityAccountSummaryView;
  readonly quota?: AntigravityQuotaView | { readonly error: string };
  readonly busy: boolean;
  readonly nowMs: number;
  readonly onRefreshModels: (profileId: string) => void;
  readonly onLoadQuota: (profileId: string) => void;
  readonly onSignOut: (profileId: string) => void;
}) {
  const { intl } = useZCodeIntl();
  // 模型列表与配额面板默认折叠，仅作为本地 UI 展开投影，不写回服务端。
  const [modelsExpanded, setModelsExpanded] = useState(false);
  const [quotaExpanded, setQuotaExpanded] = useState(false);

  const handleToggleQuota = () => {
    if (quotaExpanded) {
      setQuotaExpanded(false);
      return;
    }
    setQuotaExpanded(true);
    // 尚未加载或上次失败时自动查询；已有缓存结果时直接展开，刷新交给面板内按钮，避免无效触发节流。
    if (!quota || "error" in quota) {
      onLoadQuota(account.profileId);
    }
  };
  const primaryLabel =
    account.displayName?.trim() ||
    account.accountEmail?.trim() ||
    intl.formatMessage({ id: AUTH_METHOD_LABEL_IDS[account.authMethod] });
  const secondaryParts = [
    account.displayName?.trim() && account.accountEmail?.trim()
      ? account.accountEmail.trim()
      : null,
    account.gcpProject?.trim() ? account.gcpProject.trim() : null,
  ].filter((part): part is string => Boolean(part));

  return (
    <article
      className="space-y-3 rounded-xl border border-border bg-card p-4"
      data-antigravity-account-card={account.profileId}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="truncate text-ui-base font-semibold text-foreground">
              {primaryLabel}
            </span>
            <AntigravityPlanTierBadge planTierName={account.planTierName} />
            <span className="rounded-md border border-border bg-background px-2 py-0.5 text-ui-xs text-foreground-subtle">
              {intl.formatMessage({ id: AUTH_METHOD_LABEL_IDS[account.authMethod] })}
            </span>
          </div>
          {secondaryParts.length > 0 ? (
            <div className="text-ui-sm text-foreground-subtle">
              {secondaryParts.join(" · ")}
            </div>
          ) : null}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => onRefreshModels(account.profileId)}
          >
            <RefreshCw className="size-3.5" />
            {intl.formatMessage({ id: "settings.modelProvider.antigravity.refreshModels" })}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy && !quotaExpanded}
            aria-expanded={quotaExpanded}
            data-antigravity-quota-toggle="true"
            onClick={handleToggleQuota}
          >
            {intl.formatMessage({
              id: quotaExpanded
                ? "settings.modelProvider.antigravity.hideQuota"
                : "settings.modelProvider.antigravity.viewQuota",
            })}
            {quotaExpanded ? (
              <ChevronUp className="size-3.5" />
            ) : (
              <ChevronDown className="size-3.5" />
            )}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => onSignOut(account.profileId)}
          >
            <LogOut className="size-3.5" />
            {intl.formatMessage({ id: "settings.modelProvider.antigravity.signOut" })}
          </Button>
        </div>
      </div>

      {quotaExpanded ? (
        quota ? (
          <AntigravityQuotaMatrix
            quota={quota}
            nowMs={nowMs}
            busy={busy}
            onRefresh={() => onLoadQuota(account.profileId)}
          />
        ) : (
          <div className="rounded-lg border border-border bg-background p-3 text-ui-xs text-foreground-subtle">
            {intl.formatMessage({ id: "settings.modelProvider.antigravity.loading" })}
          </div>
        )
      ) : null}

      {account.models.length > 0 ? (
        <div className="space-y-1.5">
          <button
            type="button"
            className="flex w-full items-center justify-between gap-2 rounded-md px-1 py-1 text-left text-ui-sm text-foreground-subtle transition-colors hover:bg-hover hover:text-foreground"
            aria-expanded={modelsExpanded}
            data-antigravity-models-toggle="true"
            onClick={() => setModelsExpanded((open) => !open)}
          >
            <span>
              {intl.formatMessage(
                { id: "settings.modelProvider.antigravity.availableModels" },
                { count: account.models.length },
              )}
            </span>
            {modelsExpanded ? (
              <ChevronUp className="size-3.5" />
            ) : (
              <ChevronDown className="size-3.5" />
            )}
          </button>
          {modelsExpanded ? (
            <ul className="space-y-1.5 px-1 pt-0.5">
              {account.models.map((model) => (
                <li key={model.modelId} className="text-ui-sm text-foreground">
                  <span className="font-medium">{model.name || model.modelId}</span>
                  {model.thoughtLevels.length > 0 ? (
                    <span className="ml-2 text-foreground-subtle">
                      {model.thoughtLevels.map((level) => level.name || level.value).join(" / ")}
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : (
        <p className="text-ui-sm text-foreground-subtle">
          {intl.formatMessage({ id: "settings.modelProvider.antigravity.noModels" })}
        </p>
      )}
    </article>
  );
}
