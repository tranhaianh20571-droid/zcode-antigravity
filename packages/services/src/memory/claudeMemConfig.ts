import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  CLAUDE_MEM_HOOK_GROUP_NAME,
  CLAUDE_MEM_LEAN_DEFAULTS,
  CLAUDE_MEM_MCP_SERVER_NAME,
  type ClaudeMemResolvedModel,
} from "@zcode/shared";
import { atomicWritePrivateTextFile } from "@zcode/shared/node";
import {
  ClaudeMemServiceError,
  asNonEmptyString,
  asRecord,
  normalizePort,
} from "./claudeMemCommandRuntime.js";

interface ClaudeMemProviderConfigShape {
  readonly providerName?: unknown;
  readonly label?: unknown;
  readonly access?: unknown;
  readonly api?: unknown;
}

interface ClaudeMemProviderModelShape {
  readonly modelId?: unknown;
  readonly enabled?: unknown;
  readonly executable?: unknown;
  readonly effectiveConfig?: unknown;
}

interface ClaudeMemProviderShape {
  readonly providerId?: unknown;
  readonly providerName?: unknown;
  readonly enabled?: unknown;
  readonly executable?: unknown;
  readonly effectiveConfig?: ClaudeMemProviderConfigShape;
  readonly personalConfig?: ClaudeMemProviderConfigShape;
  readonly models?: readonly ClaudeMemProviderModelShape[];
}

export interface ClaudeMemProviderSettingsReader {
  getView(): Promise<{ readonly providers?: readonly ClaudeMemProviderShape[] }>;
}

export interface ClaudeMemCredentialReader {
  load(key: string): Promise<string | null>;
}

export interface ClaudeMemObserverResolverDeps {
  readonly resolveObserverModel?: (
    input: { readonly providerId: string; readonly modelId: string },
  ) => Promise<ClaudeMemResolvedModel | null> | ClaudeMemResolvedModel | null;
  readonly providerSettingsService?: ClaudeMemProviderSettingsReader;
  readonly credentialService?: ClaudeMemCredentialReader;
}

export async function resolveClaudeMemObserverModel(
  deps: ClaudeMemObserverResolverDeps,
  input: { readonly providerId: string; readonly modelId: string },
): Promise<ClaudeMemResolvedModel | null> {
  if (deps.resolveObserverModel) {
    return await deps.resolveObserverModel(input);
  }
  if (!deps.providerSettingsService) return null;
  const view = await deps.providerSettingsService.getView();
  const provider = view.providers?.find(
    (item) => asNonEmptyString(item.providerId) === input.providerId,
  );
  if (!provider) return null;
  const model = provider.models?.find(
    (item) => asNonEmptyString(item.modelId) === input.modelId,
  );
  if (!model) return null;
  const providerConfig = asRecord(provider.effectiveConfig) ?? {};
  const personalConfig = asRecord(provider.personalConfig);
  const modelConfig = asRecord(model.effectiveConfig) ?? {};
  const providerApi =
    asRecord(providerConfig.api) ?? asRecord(personalConfig?.api) ?? undefined;
  const modelApi = asRecord(modelConfig.api) ?? undefined;
  const apiBaseUrl =
    asNonEmptyString(modelApi?.baseUrl) ??
    asNonEmptyString(providerApi?.baseUrl) ??
    asNonEmptyString(providerConfig.baseUrl);
  if (!apiBaseUrl) return null;
  const access = asRecord(providerConfig.access) ?? asRecord(personalConfig?.access);
  let apiKey = asNonEmptyString(access?.apiKey);
  const explicitCredentialKey = asNonEmptyString(access?.apiKeyCredentialKey);
  if (!apiKey && deps.credentialService) {
    const keys = [
      explicitCredentialKey,
      `provider:${input.providerId}:apiKey`,
      `provider:${input.providerId}`,
      `provider-api-key:${input.providerId}`,
      `apiKey:${input.providerId}`,
      `${input.providerId}:apiKey`,
      input.providerId,
    ].filter((key): key is string => Boolean(key));
    for (const key of keys) {
      const value = await deps.credentialService.load(key).catch(() => null);
      const normalized = asNonEmptyString(value);
      if (normalized) {
        apiKey = normalized;
        break;
      }
    }
  }
  if (!apiKey) return null;
  const providerLabel =
    asNonEmptyString(provider.providerName) ??
    asNonEmptyString((providerConfig as ClaudeMemProviderConfigShape).providerName) ??
    asNonEmptyString((providerConfig as ClaudeMemProviderConfigShape).label) ??
    input.providerId;
  const apiFormat = asNonEmptyString(providerApi?.type);
  return {
    providerId: input.providerId,
    modelId: input.modelId,
    apiBaseUrl,
    apiKey,
    ...(apiFormat ? { apiFormat } : {}),
    label: `${providerLabel}/${input.modelId}`,
  };
}

export interface ClaudeMemBuildSettingsInput {
  readonly providerId?: string;
  readonly modelId?: string;
  readonly enabled?: boolean;
  readonly chromaEnabled?: boolean;
  readonly skipReadOnlyTools?: boolean;
  readonly idleSleepEnabled?: boolean;
  readonly disableTodoHijack?: boolean;
  readonly workerPort?: number;
}

export function buildClaudeMemSettings(input: {
  readonly resolved: ClaudeMemResolvedModel | null | undefined;
  readonly existing: Record<string, unknown> | null;
  readonly settingsInput: ClaudeMemBuildSettingsInput;
  readonly defaultWorkerPort: number;
}): Record<string, unknown> {
  const { resolved, existing, settingsInput, defaultWorkerPort } = input;
  const providerId =
    resolved?.providerId ??
    asNonEmptyString(existing?.providerId ?? existing?.observerProviderId) ??
    settingsInput.providerId;
  const modelId =
    resolved?.modelId ??
    asNonEmptyString(existing?.modelId ?? existing?.observerModelId) ??
    settingsInput.modelId;
  const apiBaseUrl =
    resolved?.apiBaseUrl ??
    asNonEmptyString(
      existing?.apiBaseUrl ??
        existing?.baseUrl ??
        asRecord(existing?.env)?.ANTHROPIC_BASE_URL,
    );
  const apiKey =
    resolved?.apiKey ??
    asNonEmptyString(existing?.apiKey ?? asRecord(existing?.env)?.ANTHROPIC_API_KEY);
  if (!apiBaseUrl || !apiKey || !providerId || !modelId) {
    throw new ClaudeMemServiceError(
      "CLAUDE_MEM_CREDENTIALS_MISSING",
      "claude-mem settings require provider API base URL and credentials.",
    );
  }
  const existingEnv = asRecord(existing?.env);
  const chromaEnabled =
    settingsInput.chromaEnabled ??
    (typeof existing?.chromaEnabled === "boolean"
      ? existing.chromaEnabled
      : CLAUDE_MEM_LEAN_DEFAULTS.chromaEnabled);
  const skipReadOnlyTools =
    settingsInput.skipReadOnlyTools ??
    (typeof existing?.skipReadOnlyTools === "boolean"
      ? existing.skipReadOnlyTools
      : CLAUDE_MEM_LEAN_DEFAULTS.skipReadOnlyTools);
  const idleSleepEnabled =
    settingsInput.idleSleepEnabled ??
    (typeof existing?.idleSleepEnabled === "boolean"
      ? existing.idleSleepEnabled
      : CLAUDE_MEM_LEAN_DEFAULTS.idleSleepEnabled);
  const disableTodoHijack =
    settingsInput.disableTodoHijack ??
    (typeof existing?.disableTodoHijack === "boolean"
      ? existing.disableTodoHijack
      : CLAUDE_MEM_LEAN_DEFAULTS.disableTodoHijack);
  const workerPort =
    normalizePort(settingsInput.workerPort) ??
    normalizePort(existing?.workerPort) ??
    normalizePort(existingEnv?.CLAUDE_MEM_WORKER_PORT) ??
    defaultWorkerPort;
  const apiFormat = resolved?.apiFormat ?? asNonEmptyString(existing?.apiFormat);
  const observerModelLabel =
    resolved?.label ?? asNonEmptyString(existing?.observerModelLabel) ?? `${modelId}`;
  const env: Record<string, string> = {
    ...(existingEnv
      ? Object.fromEntries(
          Object.entries(existingEnv).filter(
            ([, value]) => typeof value === "string",
          ) as Array<[string, string]>,
        )
      : {}),
    ANTHROPIC_BASE_URL: apiBaseUrl,
    ANTHROPIC_API_KEY: apiKey,
    CLAUDE_MEM_MODEL: modelId,
    CLAUDE_MEM_PROVIDER_ID: providerId,
    CLAUDE_MEM_WORKER_PORT: String(workerPort),
    CLAUDE_MEM_CHROMA_ENABLED: String(chromaEnabled),
    CLAUDE_MEM_SKIP_READ_ONLY_TOOLS: String(skipReadOnlyTools),
    CLAUDE_MEM_IDLE_SLEEP_ENABLED: String(idleSleepEnabled),
    CLAUDE_MEM_DISABLE_TODO_HIJACK: String(disableTodoHijack),
    CLAUDE_MEM_DISABLE_TODO_TOOLS: String(disableTodoHijack),
    ...(resolved?.headers && Object.keys(resolved.headers).length > 0
      ? { CLAUDE_MEM_PROVIDER_HEADERS: JSON.stringify(resolved.headers) }
      : {}),
  };
  const base: Record<string, unknown> = existing ?? {};
  return {
    ...base,
    enabled: settingsInput.enabled ?? existing?.enabled !== false,
    providerId,
    modelId,
    apiBaseUrl,
    apiKey,
    ...(apiFormat ? { apiFormat } : {}),
    observerProviderId: providerId,
    observerModelId: modelId,
    observerModelLabel,
    chromaEnabled,
    skipReadOnlyTools,
    idleSleepEnabled,
    disableTodoHijack,
    runtime: "bun",
    storage: "sqlite-fts5",
    workerPort,
    env,
  };
}

/**
 * Cleanly removes claude-mem-owned hooks and MCP entries from `~/.zcode/cli/config.json`
 * and every isolated Antigravity profile on explicit disable/uninstall while preserving
 * all unrelated hook groups (such as `zcode-builtin-guardrail`) and MCP servers.
 */
export async function cleanupClaudeMemManagedConfig(input: {
  readonly homeDir: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<void> {
  const nativeConfigPath = join(input.homeDir, ".zcode", "cli", "config.json");
  const nativeRaw = await readJsonFileIfPresent(nativeConfigPath);
  if (nativeRaw) {
    let changed = false;
    const mcp = asRecord(nativeRaw.mcp);
    const mcpServers = asRecord(mcp?.servers);
    if (mcpServers && CLAUDE_MEM_MCP_SERVER_NAME in mcpServers) {
      delete mcpServers[CLAUDE_MEM_MCP_SERVER_NAME];
      changed = true;
    }
    const hooks = asRecord(nativeRaw.hooks);
    const events = asRecord(hooks?.events);
    if (events) {
      for (const [eventName, list] of Object.entries(events)) {
        if (!Array.isArray(list)) continue;
        const filtered = list.filter((entry) => !isClaudeMemManagedHookEntry(entry));
        if (filtered.length !== list.length) {
          changed = true;
          if (filtered.length === 0) delete events[eventName];
          else events[eventName] = filtered;
        }
      }
      if (Object.keys(events).length === 0) delete nativeRaw.hooks;
    }
    if (changed) {
      await atomicWritePrivateTextFile(nativeConfigPath, `${JSON.stringify(nativeRaw, null, 2)}\n`);
    }
  }

  const zcodeHome = input.env.ZCODE_HOME?.trim() || join(input.homeDir, ".zcode");
  const profileRoots = [
    join(zcodeHome, "antigravity-acp", "profiles"),
    join(zcodeHome, "v2", "antigravity", "profiles"),
  ];
  for (const root of profileRoots) {
    const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const profileDir = join(root, entry.name);
      const hooksPath = join(profileDir, "hooks.json");
      const hooksJson = await readJsonFileIfPresent(hooksPath);
      if (hooksJson && CLAUDE_MEM_HOOK_GROUP_NAME in hooksJson) {
        delete hooksJson[CLAUDE_MEM_HOOK_GROUP_NAME];
        await atomicWritePrivateTextFile(hooksPath, `${JSON.stringify(hooksJson, null, 2)}\n`);
      }
      const mcpPath = join(profileDir, "config", "mcp.json");
      const mcpJson = await readJsonFileIfPresent(mcpPath);
      const servers = asRecord(mcpJson?.mcpServers);
      if (mcpJson && servers && CLAUDE_MEM_MCP_SERVER_NAME in servers) {
        delete servers[CLAUDE_MEM_MCP_SERVER_NAME];
        await atomicWritePrivateTextFile(mcpPath, `${JSON.stringify(mcpJson, null, 2)}\n`);
      }
    }
  }
}

async function readJsonFileIfPresent(path: string): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    return asRecord(parsed) ?? null;
  } catch {
    return null;
  }
}

function isClaudeMemManagedHookEntry(entry: unknown): boolean {
  const record = asRecord(entry);
  if (!record) return false;
  if (record.id === CLAUDE_MEM_HOOK_GROUP_NAME || record.name === CLAUDE_MEM_HOOK_GROUP_NAME) {
    return true;
  }
  const hooks = Array.isArray(record.hooks) ? record.hooks : [];
  return hooks.some((hook) => {
    const h = asRecord(hook);
    return (
      h?.statusMessage === CLAUDE_MEM_HOOK_GROUP_NAME ||
      (typeof h?.command === "string" && h.command.includes(CLAUDE_MEM_HOOK_GROUP_NAME))
    );
  });
}
