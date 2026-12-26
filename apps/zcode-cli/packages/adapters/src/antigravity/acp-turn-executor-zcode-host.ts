import type {
  ExternalTurnDocEditHost,
  ExternalTurnExecutionRequest,
  ExternalTurnWorkerHost,
} from "@zcode/contracts";
import type { AntigravityAcpInitializeInfo } from "./acp-process-manager.js";
import type { AntigravitySessionEntryStorage } from "./acp-session-bindings.js";
import type {
  AntigravityAcpTurnExecutorOptions,
  AntigravityHostCapabilitiesSnapshot,
} from "./acp-turn-executor-helpers.js";
import { defaultHandoffHistoryStore } from "./handoff-builder.js";
import type { AntigravityAcpMcpServer } from "./plain-mcp-sync.js";
import {
  buildAntigravitySystemPromptAppend,
  withAntigravitySessionMeta,
} from "./system-prompt-append.js";
import { filterAntigravityMcpServers, normalizeAntigravityCuaMcpServer } from "./tool-boundary.js";
import {
  startZcodeHostMcpServer,
  ZCODE_HOST_MCP_SERVER_NAME,
  type ZcodeHostMcpServerHandle,
} from "./zcode-host-mcp-server.js";

import type { AntigravityClaudeMemTurnContext } from "./antigravity-claude-mem.js";

export interface AntigravityZcodeHostState {
  zcodeHost?: ZcodeHostMcpServerHandle;
  zcodeHostStartPromise?: Promise<ZcodeHostMcpServerHandle>;
}

export function resolveAntigravityHostCapabilities(
  options: AntigravityAcpTurnExecutorOptions,
): AntigravityHostCapabilitiesSnapshot {
  const nested = options.hostCapabilities;
  return {
    browserPluginEnabled: nested?.browserPluginEnabled ?? options.browserPluginEnabled ?? false,
    cuaPluginEnabled: nested?.cuaPluginEnabled ?? options.cuaPluginEnabled ?? false,
    ...((nested?.cuaMcpServer ?? options.cuaMcpServer)
      ? { cuaMcpServer: nested?.cuaMcpServer ?? options.cuaMcpServer }
      : {}),
  };
}

export async function ensureAntigravityZcodeHostServer(input: {
  readonly options: AntigravityAcpTurnExecutorOptions;
  readonly sessionEntryStorage?: AntigravitySessionEntryStorage;
  readonly sessionId: string;
  readonly state: AntigravityZcodeHostState;
  readonly claudeMem?: AntigravityClaudeMemTurnContext;
  readonly getWorkerHost?: () => ExternalTurnWorkerHost | undefined;
  readonly getDocEditHost?: () => ExternalTurnDocEditHost | undefined;
}): Promise<ZcodeHostMcpServerHandle> {
  const { options, state } = input;
  if (state.zcodeHost) return state.zcodeHost;
  if (!state.zcodeHostStartPromise) {
    const capabilities = resolveAntigravityHostCapabilities(options);
    const starting = startZcodeHostMcpServer({
      browserControlPort: options.browserControlPort,
      browserPluginEnabled: capabilities.browserPluginEnabled === true,
      ...(options.genUiOutputDirectory ? { genUiOutputDirectory: options.genUiOutputDirectory } : {}),
      ...(options.genUiInspectPort ? { genUiInspectPort: options.genUiInspectPort } : {}),
      handoffStore: defaultHandoffHistoryStore,
      logger: options.logger,
      sessionId: input.sessionId,
      ...(input.getWorkerHost ? { getWorkerHost: input.getWorkerHost } : {}),
      ...(input.getDocEditHost ? { getDocEditHost: input.getDocEditHost } : {}),
      ...(input.sessionEntryStorage ? { sessionEntryStorage: input.sessionEntryStorage } : {}),
      ...(input.claudeMem
        ? {
            claudeMem: {
              client: input.claudeMem.runtime.client,
              cwd: input.claudeMem.cwd,
              project: input.claudeMem.project,
            },
          }
        : {}),
    });
    const startPromise = starting.then(
      (handle) => {
        state.zcodeHost = handle;
        state.zcodeHostStartPromise = undefined;
        return handle;
      },
      (error: unknown) => {
        state.zcodeHostStartPromise = undefined;
        throw error;
      },
    );
    state.zcodeHostStartPromise = startPromise;
  }
  return await state.zcodeHostStartPromise;
}

/**
 * Assembles `session/new` / `session/resume` parameters: dynamically gated
 * ZCode CUA passthrough, the slim zcode-host server, MCP boundary filtering,
 * system-prompt append and `_meta.antigravity.eagerMcpServers` (agy >= 1.5.26).
 */
export async function buildAntigravitySessionParams(input: {
  readonly hookMcpServers: readonly unknown[];
  readonly initialize: AntigravityAcpInitializeInfo;
  readonly options: AntigravityAcpTurnExecutorOptions;
  readonly platform: NodeJS.Platform;
  readonly request: ExternalTurnExecutionRequest;
  readonly syncedMcpServers?: readonly AntigravityAcpMcpServer[];
  readonly zcodeHostEntry?: AntigravityAcpMcpServer;
  readonly claudeMemPromptMode?: "claude-mem";
  readonly claudeMemTimeline?: string | null;
  /** Exact stored append text from `session/new`, reused byte-identically on `session/resume`. */
  readonly systemPromptAppendOverride?: string;
}): Promise<Record<string, unknown>> {
  const { options, request } = input;
  const capabilities = resolveAntigravityHostCapabilities(options);
  const zcodeHostEntry = input.zcodeHostEntry;
  const normalizedCuaMcpServer =
    capabilities.cuaPluginEnabled === true && capabilities.cuaMcpServer !== undefined
      ? normalizeAntigravityCuaMcpServer(capabilities.cuaMcpServer)
      : undefined;
  const cuaMcpServers = normalizedCuaMcpServer
    ? filterAntigravityMcpServers([normalizedCuaMcpServer])
    : [];
  const reservedServerNames = new Set(
    [
      zcodeHostEntry?.name ?? ZCODE_HOST_MCP_SERVER_NAME,
      ...cuaMcpServers.map((server) => readServerName(server)),
    ]
      .filter((name): name is string => Boolean(name))
      .map((name) => name.toLowerCase()),
  );
  const externalMcpServers = [...(input.syncedMcpServers ?? []), ...input.hookMcpServers].filter(
    (server) => {
      const name = readServerName(server);
      return !name || !reservedServerNames.has(name.toLowerCase());
    },
  );
  const mcpServers = filterAntigravityMcpServers([
    ...externalMcpServers,
    ...(zcodeHostEntry ? [zcodeHostEntry] : []),
    ...cuaMcpServers,
  ]);
  const governanceMode =
    request.governanceMode ??
    (request.planEnabled || request.mode === "plan" ? "intent" : "native");
  const collaborationMode = request.mode === "plan" ? "build" : request.mode;
  let systemPromptAppend: string;
  if (input.systemPromptAppendOverride !== undefined) {
    // 修复原因：session/new 持久化的 append 已是 host+custom 合并后的完整文本；
    // session/resume 必须原样复用，否则 custom append 会被再次拼接导致重复。
    systemPromptAppend = input.systemPromptAppendOverride;
  } else {
    const hostSystemPromptAppend = await buildAntigravitySystemPromptAppend({
      collaborationMode,
      governanceMode,
      env: options.baseEnv ?? process.env,
      genUiOutputDirectory: options.genUiOutputDirectory,
      desktopVisualGuidance: options.desktopVisualGuidance,
      platform: input.platform,
      workingDirectory: request.workingDirectory,
      workspaceRoot: request.workspaceRoot,
      ...(input.claudeMemPromptMode ? { memoryPromptMode: input.claudeMemPromptMode } : {}),
      ...(input.claudeMemTimeline !== undefined ? { memoryTimeline: input.claudeMemTimeline } : {}),
    });
    const customSystemPromptAppend = options.hooks?.buildSystemPromptAppend?.({
      mode: request.mode,
      platform: input.platform,
      selection: request.selection,
      workingDirectory: request.workingDirectory,
      workspaceRoot: request.workspaceRoot,
    });
    systemPromptAppend = [hostSystemPromptAppend, customSystemPromptAppend?.trim()]
      .filter((value): value is string => Boolean(value && value.trim()))
      .join("\n\n");
  }
  const eagerMcpServers = input.initialize.capabilities.supportsEagerMcpServers
    ? [ZCODE_HOST_MCP_SERVER_NAME]
    : [];
  return withAntigravitySessionMeta(
    {
      cwd: request.workingDirectory,
      mcpServers,
    },
    input.initialize.raw,
    systemPromptAppend,
    { eagerMcpServers },
  );
}

function readServerName(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const name = record.name ?? record.serverName;
  return typeof name === "string" && name.trim() ? name.trim() : undefined;
}
