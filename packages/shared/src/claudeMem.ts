/**
 * Shared contracts for the unified `claude-mem` memory backend.
 *
 * These types are intentionally browser-safe so the Host service, CLI adapter
 * sync bridge and Settings UI all speak the same vocabulary without importing
 * Node-only modules.
 */

export const CLAUDE_MEM_SETTINGS_DIRNAME = ".claude-mem";
export const CLAUDE_MEM_SETTINGS_FILENAME = "settings.json";
export const CLAUDE_MEM_DATABASE_FILENAME = "claude-mem.db";
export const CLAUDE_MEM_WORKER_PID_FILENAME = "worker.pid";
export const CLAUDE_MEM_WORKER_PORT_FILENAME = "worker.port";
export const CLAUDE_MEM_DEFAULT_WORKER_PORT = 37777;
export const CLAUDE_MEM_HOOK_GROUP_NAME = "claude-mem";
export const CLAUDE_MEM_MCP_SERVER_NAME = "claude-mem";
export const CLAUDE_MEM_MANAGED_PLUGIN_DIRNAME = "claude-mem";

export const CLAUDE_MEM_LEAN_DEFAULTS = {
  chromaEnabled: false,
  skipReadOnlyTools: true,
  idleSleepEnabled: true,
  disableTodoHijack: true,
} as const;

export type ClaudeMemViewState = "unconfigured" | "ready" | "degraded";

export interface ClaudeMemStatus {
  readonly bunInstalled: boolean;
  readonly pluginInstalled: boolean;
  readonly configured: boolean;
  readonly workerRunning: boolean;
  readonly workerPort: number | null;
  readonly workerHealthy: boolean;
  readonly viewState: ClaudeMemViewState;
  readonly degradedReason?: string;
  readonly bunPath?: string;
  readonly pluginRoot?: string;
  readonly settingsPath?: string;
  readonly databasePath?: string;
  readonly workerPid?: number | null;
  readonly enabled?: boolean;
  readonly observerProviderId?: string;
  readonly observerModelId?: string;
  readonly observerModelLabel?: string;
  readonly apiBaseUrl?: string;
  readonly chromaEnabled?: boolean;
  readonly observationCount?: number;
  readonly missingDependencies?: readonly string[];
  readonly credentialsValid?: boolean;
}

export interface ClaudeMemHealth {
  readonly healthy: boolean;
  readonly port: number | null;
  readonly status?: string;
  readonly version?: string;
  readonly error?: string;
}

export interface ClaudeMemProjectSummary {
  readonly project: string;
  readonly name?: string;
  readonly observationCount: number;
  readonly updatedAt?: number;
}

export interface ClaudeMemObservation {
  readonly id: string;
  readonly project?: string;
  readonly type?: string;
  readonly title?: string;
  readonly subtitle?: string;
  readonly text: string;
  readonly content?: string;
  readonly narrative?: string;
  readonly facts?: string;
  readonly concepts?: string;
  readonly filesRead?: readonly string[];
  readonly filesModified?: readonly string[];
  readonly createdAt?: number;
  readonly updatedAt?: number;
  readonly metadata?: Record<string, unknown>;
  readonly [key: string]: unknown;
}

export interface ClaudeMemSearchInput {
  readonly project?: string;
  readonly query?: string;
  readonly limit?: number;
  readonly offset?: number;
}

export interface ClaudeMemSearchResult {
  readonly observations: readonly ClaudeMemObservation[];
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
}

export interface ClaudeMemSettingsFile {
  readonly enabled: boolean;
  readonly providerId: string;
  readonly modelId: string;
  readonly apiBaseUrl: string;
  readonly apiKey: string;
  readonly apiFormat?: string;
  readonly observerProviderId?: string;
  readonly observerModelId?: string;
  readonly observerModelLabel?: string;
  readonly chromaEnabled: boolean;
  readonly skipReadOnlyTools: boolean;
  readonly idleSleepEnabled: boolean;
  readonly disableTodoHijack: boolean;
  readonly runtime?: "bun" | string;
  readonly storage?: "sqlite-fts5" | string;
  readonly workerPort?: number;
  readonly env?: Readonly<Record<string, string>>;
}

export interface ClaudeMemInstallInput {
  readonly providerId: string;
  readonly modelId: string;
  readonly chromaEnabled?: boolean;
  readonly skipReadOnlyTools?: boolean;
  readonly idleSleepEnabled?: boolean;
  readonly disableTodoHijack?: boolean;
  readonly workerPort?: number;
}

export interface ClaudeMemSettingsPatch {
  readonly providerId?: string;
  readonly modelId?: string;
  readonly chromaEnabled?: boolean;
  readonly skipReadOnlyTools?: boolean;
  readonly idleSleepEnabled?: boolean;
  readonly disableTodoHijack?: boolean;
  readonly workerPort?: number;
  readonly enabled?: boolean;
}

export interface ClaudeMemResolvedModel {
  readonly providerId: string;
  readonly modelId: string;
  readonly apiBaseUrl: string;
  readonly apiKey: string;
  readonly apiFormat?: string;
  readonly label?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface ClaudeMemCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface ResolveEffectiveNativeMemoryInput {
  readonly memoryEnabled: boolean;
  readonly claudeMemEnabled?: boolean;
}

/**
 * Native ZCode memory extraction must never run in parallel with the unified
 * `claude-mem` backend: enabling `claude-mem` always wins and disables native
 * extraction even if a stale `memoryEnabled: true` remains persisted.
 */
export function resolveEffectiveNativeMemoryEnabled(
  input: ResolveEffectiveNativeMemoryInput,
): boolean {
  if (input.claudeMemEnabled === true) return false;
  return input.memoryEnabled === true;
}

export function resolveClaudeMemStatusViewState(input: {
  readonly bunInstalled: boolean;
  readonly pluginInstalled: boolean;
  readonly configured: boolean;
  readonly enabled?: boolean;
  readonly workerHealthy: boolean;
  readonly credentialsValid?: boolean;
}): { readonly viewState: ClaudeMemViewState; readonly degradedReason?: string } {
  const observerReady = input.configured;
  if (!input.bunInstalled || !input.pluginInstalled || !observerReady) {
    return { viewState: "unconfigured" };
  }
  if (input.enabled === false) {
    return { viewState: "ready" };
  }
  if (input.credentialsValid === false) {
    return { viewState: "degraded", degradedReason: "observer_credentials_invalid" };
  }
  if (!input.workerHealthy) {
    return { viewState: "degraded", degradedReason: "worker_unreachable" };
  }
  return { viewState: "ready" };
}
