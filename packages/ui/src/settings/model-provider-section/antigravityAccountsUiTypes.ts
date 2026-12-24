export type AntigravityAccountAuthMethod =
  | "oauth-personal"
  | "oauth-business"
  | "gemini-api-key"
  | "agent-platform";

export interface AntigravityAccountThoughtLevelView {
  readonly value: string;
  readonly name?: string;
}

export interface AntigravityAccountModelView {
  readonly modelId: string;
  readonly name?: string;
  readonly thoughtLevels: readonly AntigravityAccountThoughtLevelView[];
}

export interface AntigravityAccountSummaryView {
  readonly profileId: string;
  readonly providerId?: string;
  readonly authMethod: AntigravityAccountAuthMethod;
  readonly accountEmail?: string;
  readonly displayName?: string;
  readonly gcpProject?: string;
  readonly gcpLocation?: string;
  readonly planTierId?: string;
  readonly planTierName?: string;
  readonly models: readonly AntigravityAccountModelView[];
}

export interface AntigravityLoginPromptView {
  readonly profileId: string;
  readonly authMethod: "oauth-personal" | "oauth-business";
  readonly authorizationUrl: string;
  readonly state: string;
  readonly redirectUri: string;
  readonly callbackUrl: string;
  readonly submitResponse?: (response: string) => Promise<unknown>;
  readonly waitForCompletion: () => Promise<unknown>;
  readonly cancel: () => Promise<void>;
}

export interface AntigravityLoginProgressView {
  readonly requestId: string;
  readonly authMethod: "oauth-personal" | "oauth-business";
  readonly phase: "resolving_runtime" | "downloading_runtime" | "launching_auth";
  readonly version?: string;
  readonly downloadedBytes?: number;
  readonly totalBytes?: number | null;
  readonly proxySource?: "settings" | "env" | "system" | "direct";
}

export interface AntigravityQuotaWindowView {
  readonly id: string;
  readonly name?: string;
  readonly window?: string;
  readonly usedPercent: number;
  readonly resetsAt?: string;
}

export interface AntigravityQuotaGroupView {
  readonly name: string;
  readonly description?: string;
  readonly fiveHour?: AntigravityQuotaWindowView;
  readonly weekly?: AntigravityQuotaWindowView;
}

export interface AntigravityQuotaView {
  readonly checkedAt: string;
  readonly windows: readonly AntigravityQuotaWindowView[];
  readonly groups?: readonly AntigravityQuotaGroupView[];
  readonly email?: string;
  readonly throttled?: boolean;
}

export interface AntigravityRuntimeStatusView {
  readonly source: "managed" | "path" | "custom" | "none";
  readonly executablePath?: string;
  readonly currentVersion?: string;
  readonly latestVersion?: string;
  readonly updateAvailable: boolean;
  readonly canSelfUpgrade: boolean;
  readonly checkedAt: string;
  readonly checkError?: string;
}

export interface AntigravityRuntimeUpgradeProgressView {
  readonly requestId: string;
  readonly phase: "downloading_runtime" | "replacing_runtime";
  readonly version?: string;
  readonly downloadedBytes?: number;
  readonly totalBytes?: number | null;
}

export interface AntigravityAccountsUiService {
  listAccounts(): Promise<readonly AntigravityAccountSummaryView[]>;
  startPersonalLogin(
    profileId?: string,
    options?: { readonly displayName?: string; readonly requestId?: string },
  ): Promise<AntigravityLoginPromptView>;
  startBusinessLogin(
    profileId?: string,
    options?: {
      readonly displayName?: string;
      readonly gcpProject?: string | null;
      readonly gcpLocation?: string | null;
      readonly requestId?: string;
    },
  ): Promise<AntigravityLoginPromptView>;
  readonly onLoginProgress?: (
    listener: (event: AntigravityLoginProgressView) => void,
  ) => { dispose(): void } | (() => void);
  cancelPendingLogin?(requestId: string): Promise<void>;
  saveApiKeyAccount(input: {
    readonly profileId?: string;
    readonly authMethod: "gemini-api-key" | "agent-platform";
    readonly apiKey: string;
    readonly displayName?: string | null;
    readonly gcpProject?: string | null;
    readonly gcpLocation?: string | null;
  }): Promise<AntigravityAccountSummaryView>;
  refreshModels(profileId: string): Promise<AntigravityAccountSummaryView>;
  readQuota(profileId: string): Promise<AntigravityQuotaView>;
  logoutAccount(profileId: string): Promise<unknown>;
  readonly onRuntimeUpgradeProgress?: (
    listener: (event: AntigravityRuntimeUpgradeProgressView) => void,
  ) => { dispose(): void } | (() => void);
  getRuntimeStatus?(options?: {
    readonly forceCheck?: boolean;
  }): Promise<AntigravityRuntimeStatusView>;
  upgradeRuntime?(options?: {
    readonly requestId?: string;
  }): Promise<AntigravityRuntimeStatusView>;
  cancelRuntimeUpgrade?(requestId: string): Promise<void>;
}
