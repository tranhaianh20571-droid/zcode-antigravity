import { LoaderCircle } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Progress } from "@/components/ui/progress.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type { AntigravityLoginProgressView } from "./antigravityAccountsUiTypes.js";

const BYTES_PER_MB = 1024 * 1024;

export function AntigravityLoginProgressCard({
  progress,
  cancelling = false,
  onCancel,
}: {
  readonly progress: AntigravityLoginProgressView;
  readonly cancelling?: boolean;
  readonly onCancel: () => void;
}) {
  const { intl } = useZCodeIntl();
  const totalBytes =
    typeof progress.totalBytes === "number" && progress.totalBytes > 0
      ? progress.totalBytes
      : null;
  const downloadedBytes = Math.max(0, progress.downloadedBytes ?? 0);
  const hasDeterminateTotal = progress.phase === "downloading_runtime" && totalBytes !== null;
  const percent = hasDeterminateTotal
    ? Math.min(100, Math.max(0, Math.floor((downloadedBytes / totalBytes) * 100)))
    : 0;
  const downloadedMb = (downloadedBytes / BYTES_PER_MB).toFixed(1);
  const totalMb = totalBytes !== null ? (totalBytes / BYTES_PER_MB).toFixed(1) : downloadedMb;

  let statusText: string;
  if (progress.phase === "resolving_runtime") {
    statusText = intl.formatMessage({
      id: "settings.modelProvider.antigravity.resolvingRuntime",
    });
  } else if (progress.phase === "launching_auth") {
    statusText = intl.formatMessage({
      id: "settings.modelProvider.antigravity.launchingAuth",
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
    <div
      className="space-y-3 rounded-xl border border-border bg-card p-4"
      data-antigravity-login-preparing="true"
      data-phase={progress.phase}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-ui-base font-medium text-foreground">
          <LoaderCircle className="size-3.5 animate-spin" />
          <span>
            {intl.formatMessage({ id: "settings.modelProvider.antigravity.loginInProgress" })}
          </span>
        </div>
        <Button
          type="button"
          variant="outline"
          size="lg"
          disabled={cancelling}
          onClick={onCancel}
        >
          {cancelling ? <LoaderCircle className="size-3.5 animate-spin" /> : null}
          {intl.formatMessage({
            id: cancelling
              ? "settings.modelProvider.antigravity.cancelling"
              : "settings.modelProvider.antigravity.cancel",
          })}
        </Button>
      </div>
      <div className="space-y-2">
        <Progress
          aria-label={statusText}
          indeterminate={!hasDeterminateTotal}
          value={percent}
          indicatorClassName={
            hasDeterminateTotal
              ? "bg-progress-surface-foreground"
              : "bg-progress-surface-foreground tool-call-progress-indeterminate"
          }
        />
        <p className="text-ui-sm text-foreground-subtle tabular-nums" role="status" aria-live="polite">
          {statusText}
        </p>
      </div>
    </div>
  );
}
