import type { ClaudeMemStatus, ClaudeMemViewState } from "@zcode/shared";

export type ClaudeMemRecoveryAction = "restart_worker" | "check_config";

export interface ResolveClaudeMemUiStateInput {
  readonly isDesktop: boolean;
  readonly status?: Partial<ClaudeMemStatus> | null;
  readonly loading?: boolean;
  readonly error?: string | null;
  readonly enabled?: boolean;
  readonly hasObserverModel?: boolean;
}

export interface ClaudeMemUiState {
  readonly viewState: ClaudeMemViewState;
  readonly isRemote: boolean;
  readonly showOnboardingCard: boolean;
  readonly showOnboardingWizard: boolean;
  readonly showMasterSwitch: boolean;
  readonly showSettingsDrawerTrigger: boolean;
  readonly showMemoryBrowser: boolean;
  readonly showRecoveryBanner: boolean;
  readonly showRemoteNotice: boolean;
  readonly recoveryActions: readonly ClaudeMemRecoveryAction[];
  readonly satisfiedDependencies: readonly string[];
  readonly missingDependencies: readonly string[];
  readonly degradedReason?: string;
  readonly masterSwitchEnabled: boolean;
  readonly observerModelLabel?: string;
}

function hasObserverModel(
  status: Partial<ClaudeMemStatus> | null | undefined,
  explicit: boolean | undefined,
): boolean {
  if (explicit !== undefined) return explicit;
  if (!status) return false;
  if (status.configured === false) return false;
  if (status.observerProviderId?.trim() && status.observerModelId?.trim()) return true;
  return status.configured === true;
}

export function resolveClaudeMemUiState(input: ResolveClaudeMemUiStateInput): ClaudeMemUiState {
  const status = input.status ?? null;
  const bunInstalled = status?.bunInstalled === true;
  const pluginInstalled = status?.pluginInstalled === true;
  const observerConfigured = hasObserverModel(status, input.hasObserverModel);
  const satisfiedDependencies: string[] = [];
  const missingDependencies: string[] = [];
  if (bunInstalled) satisfiedDependencies.push("bun");
  else missingDependencies.push("bun");
  if (pluginInstalled) satisfiedDependencies.push("claude-mem");
  else missingDependencies.push("claude-mem");
  if (observerConfigured) satisfiedDependencies.push("observer-model");
  else missingDependencies.push("observer-model");

  const enabled = input.enabled ?? status?.enabled ?? true;
  const masterSwitchEnabled = enabled !== false;
  const observerModelLabel =
    status?.observerModelLabel?.trim() ||
    (status?.observerProviderId && status?.observerModelId
      ? `${status.observerProviderId}/${status.observerModelId}`
      : status?.observerModelId?.trim());

  if (!input.isDesktop) {
    return {
      viewState:
        status?.viewState ??
        (bunInstalled && pluginInstalled && observerConfigured ? "ready" : "unconfigured"),
      isRemote: true,
      showOnboardingCard: false,
      showOnboardingWizard: false,
      showMasterSwitch: true,
      showSettingsDrawerTrigger: false,
      showMemoryBrowser: false,
      showRecoveryBanner: false,
      showRemoteNotice: true,
      recoveryActions: [],
      satisfiedDependencies,
      missingDependencies,
      masterSwitchEnabled,
      ...(observerModelLabel ? { observerModelLabel } : {}),
    };
  }

  const configured = bunInstalled && pluginInstalled && observerConfigured;
  if (!configured) {
    return {
      viewState: "unconfigured",
      isRemote: false,
      showOnboardingCard: true,
      showOnboardingWizard: true,
      showMasterSwitch: false,
      showSettingsDrawerTrigger: false,
      showMemoryBrowser: false,
      showRecoveryBanner: false,
      showRemoteNotice: false,
      recoveryActions: [],
      satisfiedDependencies,
      missingDependencies,
      masterSwitchEnabled,
      ...(observerModelLabel ? { observerModelLabel } : {}),
    };
  }

  const credentialsInvalid = status?.credentialsValid === false;
  const workerHealthy =
    status?.workerHealthy === true ||
    (status?.workerHealthy === undefined && status?.workerRunning === true);
  const degradedReason =
    status?.degradedReason ??
    (credentialsInvalid
      ? "observer_credentials_invalid"
      : !workerHealthy && masterSwitchEnabled
        ? "worker_unreachable"
        : undefined);
  const degraded =
    input.error !== null && input.error !== undefined
      ? true
      : masterSwitchEnabled && (credentialsInvalid || !workerHealthy);

  if (degraded) {
    return {
      viewState: "degraded",
      isRemote: false,
      showOnboardingCard: false,
      showOnboardingWizard: false,
      showMasterSwitch: true,
      showSettingsDrawerTrigger: true,
      showMemoryBrowser: true,
      showRecoveryBanner: true,
      showRemoteNotice: false,
      recoveryActions: ["restart_worker", "check_config"],
      satisfiedDependencies,
      missingDependencies,
      degradedReason: degradedReason ?? "worker_unreachable",
      masterSwitchEnabled,
      ...(observerModelLabel ? { observerModelLabel } : {}),
    };
  }

  return {
    viewState: "ready",
    isRemote: false,
    showOnboardingCard: false,
    showOnboardingWizard: false,
    showMasterSwitch: true,
    showSettingsDrawerTrigger: true,
    showMemoryBrowser: true,
    showRecoveryBanner: false,
    showRemoteNotice: false,
    recoveryActions: [],
    satisfiedDependencies,
    missingDependencies,
    masterSwitchEnabled,
    ...(observerModelLabel ? { observerModelLabel } : {}),
  };
}
