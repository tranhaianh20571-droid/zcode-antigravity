import type { Event } from "@zcode/rpc";
import { ServiceChannels } from "@zcode/shared";
import { createServiceDescriptor } from "../descriptors.js";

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

export interface AntigravityAccountRpcQuota {
  readonly checkedAt: string;
  readonly windows: readonly AntigravityAccountRpcQuotaWindow[];
  readonly email?: string;
  readonly throttled?: boolean;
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
}

export const IAntigravityAccountService = createServiceDescriptor<IAntigravityAccountService>(
  ServiceChannels.AntigravityAccounts,
);
