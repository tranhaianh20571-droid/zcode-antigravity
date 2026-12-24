import type { Event } from "@zcode/rpc";
import { ServiceChannels } from "@zcode/shared";
import { createServiceDescriptor } from "../descriptors.js";

/**
 * Browser-safe runtime status DTO。与 provider-node 的 AntigravityRuntimeStatus 结构保持一致，
 * 但在此独立声明，避免浏览器侧 RPC 契约通过 `.d.ts` 把 provider-node/src（Node 模块）拖入编译。
 */
export interface AntigravityRuntimeStatus {
  readonly source: "managed" | "path" | "custom" | "none";
  readonly executablePath?: string;
  readonly currentVersion?: string;
  readonly latestVersion?: string;
  readonly updateAvailable: boolean;
  readonly canSelfUpgrade: boolean;
  readonly checkedAt: string;
  readonly checkError?: string;
}

export type AntigravityAccountRpcAuthMethod =
  | "oauth-personal"
  | "oauth-business"
  | "gemini-api-key"
  | "agent-platform";

export interface AntigravityAccountRpcThoughtLevel {
  readonly value: string;
  readonly name?: string;
}

export interface AntigravityAccountRpcModel {
  readonly modelId: string;
  readonly name?: string;
  readonly thoughtLevels: readonly AntigravityAccountRpcThoughtLevel[];
}

export interface AntigravityAccountRpcSummary {
  readonly profileId: string;
  readonly providerId: string;
  readonly authMethod: AntigravityAccountRpcAuthMethod;
  readonly accountEmail?: string;
  readonly displayName?: string;
  readonly gcpProject?: string;
  readonly gcpLocation?: string;
  readonly planTierId?: string;
  readonly planTierName?: string;
  readonly models: readonly AntigravityAccountRpcModel[];
}

export interface AntigravityAccountRpcLoginSession {
  readonly loginId: string;
  readonly profileId: string;
  readonly authMethod: "oauth-personal" | "oauth-business";
  readonly authorizationUrl: string;
  readonly redirectUri: string;
  readonly state: string;
  readonly callbackUrl: string;
}

export interface AntigravityAccountRpcQuotaWindow {
  readonly id: string;
  readonly name?: string;
  readonly window?: string;
  readonly usedPercent: number;
  readonly resetsAt?: string;
}

export interface AntigravityAccountRpcQuotaGroup {
  readonly name: string;
  readonly description?: string;
  readonly fiveHour?: AntigravityAccountRpcQuotaWindow;
  readonly weekly?: AntigravityAccountRpcQuotaWindow;
}

export interface AntigravityAccountRpcQuota {
  readonly checkedAt: string;
  readonly windows: readonly AntigravityAccountRpcQuotaWindow[];
  readonly groups?: readonly AntigravityAccountRpcQuotaGroup[];
  readonly email?: string;
  readonly throttled?: boolean;
}

export interface AntigravityRuntimeUpgradeProgressEvent {
  readonly requestId: string;
  readonly phase: "downloading_runtime" | "replacing_runtime";
  readonly version?: string;
  readonly downloadedBytes?: number;
  readonly totalBytes?: number | null;
}

export interface AntigravityLoginProgressEvent {
  readonly requestId: string;
  readonly authMethod: "oauth-personal" | "oauth-business";
  readonly phase: "resolving_runtime" | "downloading_runtime" | "launching_auth";
  readonly version?: string;
  readonly downloadedBytes?: number;
  readonly totalBytes?: number | null;
  readonly proxySource?: "settings" | "env" | "system" | "direct";
}

export interface SaveAntigravityApiKeyAccountRpcInput {
  readonly profileId?: string;
  readonly authMethod: "gemini-api-key" | "agent-platform";
  readonly apiKey: string;
  readonly accountEmail?: string | null;
  readonly displayName?: string | null;
  readonly gcpProject?: string | null;
  readonly gcpLocation?: string | null;
}

/**
 * Browser-safe RPC contract for managing isolated Antigravity ACP accounts from
 * Desktop Settings UI. Long-lived OAuth login handles stay on the Node Host and
 * are referenced over IPC via an opaque `loginId`.
 */
export interface IAntigravityAccountService {
  readonly onLoginProgress: Event<AntigravityLoginProgressEvent>;
  listAccounts(): Promise<readonly AntigravityAccountRpcSummary[]>;
  startPersonalLogin(
    profileId?: string,
    options?: { readonly displayName?: string; readonly requestId?: string },
  ): Promise<AntigravityAccountRpcLoginSession>;
  startBusinessLogin(
    profileId?: string,
    options?: {
      readonly displayName?: string;
      readonly gcpProject?: string | null;
      readonly gcpLocation?: string | null;
      readonly requestId?: string;
    },
  ): Promise<AntigravityAccountRpcLoginSession>;
  cancelPendingLogin(requestId: string): Promise<void>;
  submitLoginResponse(loginId: string, response: string): Promise<unknown>;
  waitForLoginCompletion(loginId: string): Promise<unknown>;
  cancelLogin(loginId: string): Promise<void>;
  saveApiKeyAccount(
    input: SaveAntigravityApiKeyAccountRpcInput,
  ): Promise<AntigravityAccountRpcSummary>;
  refreshModels(profileId: string): Promise<AntigravityAccountRpcSummary>;
  readQuota(profileId: string): Promise<AntigravityAccountRpcQuota>;
  logoutAccount(profileId: string): Promise<unknown>;
  readonly onRuntimeUpgradeProgress: Event<AntigravityRuntimeUpgradeProgressEvent>;
  getRuntimeStatus(options?: {
    readonly forceCheck?: boolean;
  }): Promise<AntigravityRuntimeStatus>;
  upgradeRuntime(options?: {
    readonly requestId?: string;
  }): Promise<AntigravityRuntimeStatus>;
  cancelRuntimeUpgrade(requestId: string): Promise<void>;
}

export const IAntigravityAccountService = createServiceDescriptor<IAntigravityAccountService>(
  ServiceChannels.AntigravityAccounts,
);
