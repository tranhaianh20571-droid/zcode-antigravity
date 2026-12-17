import {
  CoreErrorType,
  createCoreError,
  type ModelSelection,
} from "@zcode/contracts";
import type { AntigravityProfileAuthMethod } from "@zcode/provider";
import { resolveAntigravityProfileDir } from "@zcode/provider-node";
import { normalizeAuthMethod } from "./acp-turn-executor-helpers.js";
import type { AntigravityAcpTurnExecutorOptions } from "./acp-turn-executor-helpers.js";

export function resolveAntigravityProvider(
  options: AntigravityAcpTurnExecutorOptions,
  selection: ModelSelection,
): {
  profileId: string;
  profileDir: string;
  authMethod: AntigravityProfileAuthMethod;
} {
  const provider = options.providerRegistry.getProvider?.(selection.providerId);
  const config = provider?.config;
  if (config?.api?.type !== "antigravity-acp") {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      `Provider ${selection.providerId} is not configured for antigravity-acp.`,
      { recoverable: true },
    );
  }
  const access = config.access;
  if (access?.type !== "antigravity-profile" || !access.profileId?.trim()) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      `Provider ${selection.providerId} is missing an Antigravity profile.`,
      { recoverable: true },
    );
  }
  const profileId = access.profileId.trim();
  return {
    authMethod: normalizeAuthMethod(access.authMethod),
    profileDir: resolveAntigravityProfileDir(options.zcodeHome, profileId),
    profileId,
  };
}

