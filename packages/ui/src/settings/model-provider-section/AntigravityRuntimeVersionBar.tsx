import { LoaderCircle, RefreshCw } from "lucide-react";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { Button } from "@/components/ui/button.js";
import { Progress } from "@/components/ui/progress.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type {
  AntigravityRuntimeStatusView,
  AntigravityRuntimeUpgradeProgressView,
} from "./antigravityAccountsUiTypes.js";

const BYTES_PER_MB = 1024 * 1024;

function stripLeadingV(version: string): string {
  return version.trim().replace(/^v/iu, "");
}

function UpgradeProgressContent({
  progress,
}: {
  readonly progress: AntigravityRuntimeUpgradeProgressView;
}) {
  const { intl } = useZCodeIntl();
  const totalBytes =
    typeof progress.totalBytes === "number" && progress.totalBytes > 0
      ? progress.totalBytes
      : null;
  const downloadedBytes = Math.max(0, progress.downloadedBytes ?? 0);
  const hasDeterminateTotal =
    progress.phase === "downloading_runtime" && totalBytes !== null;
  const percent = hasDeterminateTotal
    ? Math.min(100, Math.max(0, Math.floor((downloadedBytes / totalBytes) * 100)))
    : 0;
  const downloadedMb = (downloadedBytes / BYTES_PER_MB).toFixed(1);
  const totalMb = totalBytes !== null ? (totalBytes / BYTES_PER_MB).toFixed(1) : downloadedMb;

  let statusText: string;
  if (progress.phase === "replacing_runtime") {
    statusText = intl.formatMessage({
      id: "settings.modelProvider.antigravity.upgradeReplacing",
    });
  } else if (hasDeterminateTotal) {
    statusText = intl.formatMessage(
      { id: "settings.modelProvider.antigravity.downloadingRuntime" },
      { downloaded: downloadedMb, total: totalMb, percent },
    );
  } else {
    statusText = intl.formatMessage(
      { id: "settings.modelProvider.antigravity.downloadingRuntimeIndeterminate" },
      { downloaded: downloadedMb },
    );
  }

  return (
    <div className="min-w-0 flex-1 space-y-1.5">
      <div className="flex items-center gap-2 text-ui-sm text-foreground">
        <LoaderCircle className="size-3.5 animate-spin text-foreground-subtle" />
        <span className="min-w-0 truncate">{statusText}</span>
      </div>
      <Progress
        value={percent}
        indeterminate={progress.phase !== "replacing_runtime" && !hasDeterminateTotal}
        aria-label={statusText}
        indicatorClassName={
          progress.phase !== "replacing_runtime" && !hasDeterminateTotal
            ? "bg-progress-surface-foreground tool-call-progress-indeterminate"
            : "bg-progress-surface-foreground"
        }
      />
    </div>
  );
}

export function AntigravityRuntimeVersionBar({
  status,
  checking,
  upgradeProgress,
  actionDisabled = false,
  onCheckUpdate,
  onUpgrade,
  onCancelUpgrade,
}: {
  readonly status: AntigravityRuntimeStatusView | null;
  readonly checking: boolean;
  readonly upgradeProgress: AntigravityRuntimeUpgradeProgressView | null;
  readonly actionDisabled?: boolean;
  readonly onCheckUpdate: () => void;
  readonly onUpgrade: () => void;
  readonly onCancelUpgrade: () => void;
}) {
  const { intl } = useZCodeIntl();
  const checkLabel = intl.formatMessage({
    id: "settings.modelProvider.antigravity.runtimeCheckUpdate",
  });
  const upgrading = upgradeProgress !== null;

  return (
    <div
      className="space-y-2 rounded-lg border border-border bg-surface px-3 py-2"
      data-antigravity-runtime-bar="true"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        {upgrading ? (
          <UpgradeProgressContent progress={upgradeProgress} />
        ) : (
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {!status && checking ? (
              <>
                <LoaderCircle className="size-3.5 animate-spin text-foreground-subtle" />
                <span className="text-ui-sm text-foreground-subtle">
                  {intl.formatMessage({
                    id: "settings.modelProvider.antigravity.runtimeChecking",
                  })}
                </span>
              </>
            ) : null}
            {status && status.source !== "none" && status.currentVersion ? (
              <>
                {status.updateAvailable && status.latestVersion ? (
                  <span className="font-mono text-ui-sm text-foreground tabular-nums">
                    v{stripLeadingV(status.currentVersion)} → {stripLeadingV(status.latestVersion)}
                  </span>
                ) : (
                  <span className="font-mono text-ui-sm text-foreground-subtle tabular-nums">
                    v{stripLeadingV(status.currentVersion)}
                  </span>
                )}
                {status.updateAvailable && status.canSelfUpgrade ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={actionDisabled}
                    onClick={onUpgrade}
                  >
                    {intl.formatMessage({
                      id: "settings.modelProvider.antigravity.upgrade",
                    })}
                  </Button>
                ) : null}
                {status.updateAvailable && !status.canSelfUpgrade ? (
                  <span className="text-ui-xs text-foreground-subtle">
                    {intl.formatMessage({
                      id: "settings.modelProvider.antigravity.runtimeExternalUpgradeHint",
                    })}
                  </span>
                ) : null}
              </>
            ) : null}
            {status && status.source !== "none" && !status.currentVersion ? (
              <span
                className="text-ui-sm text-foreground-subtle"
                title={status.checkError}
              >
                {intl.formatMessage({
                  id: status.checkError
                    ? "settings.modelProvider.antigravity.runtimeCheckFailed"
                    : "settings.modelProvider.antigravity.runtimeVersionUnknown",
                })}
              </span>
            ) : null}
            {status && status.source === "none" ? (
              <span className="text-ui-sm text-foreground-subtle">
                {intl.formatMessage({
                  id: "settings.modelProvider.antigravity.runtimeNotInstalled",
                })}
              </span>
            ) : null}
            {status && status.checkError && status.currentVersion ? (
              <span
                className="text-ui-xs text-foreground-subtlest"
                title={status.checkError}
              >
                {intl.formatMessage({
                  id: "settings.modelProvider.antigravity.runtimeCheckFailed",
                })}
              </span>
            ) : null}
          </div>
        )}

        {upgrading ? (
          <Button type="button" variant="outline" size="sm" onClick={onCancelUpgrade}>
            {intl.formatMessage({ id: "settings.modelProvider.antigravity.cancel" })}
          </Button>
        ) : (
          <ControlHintTooltip title={checkLabel} standalone>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={checkLabel}
              disabled={checking || upgrading}
              onClick={onCheckUpdate}
            >
              {checking ? (
                <LoaderCircle className="size-3.5 animate-spin" />
              ) : (
                <RefreshCw className="size-3.5" />
              )}
            </Button>
          </ControlHintTooltip>
        )}
      </div>
    </div>
  );
}
