import {
  CoreErrorType,
  SessionEventType,
  type ExternalTurnHost,
  type Logger,
  type McpToolCallResult,
} from "@zcode/contracts";
import type {
  AntigravityAcpMcpServer,
  AntigravityMcpPartitionInput,
  AntigravityMcpPartitionResult,
  AntigravityPlainMcpSyncHooks,
} from "./plain-mcp-sync.js";
import { classifyAntigravityMcpServer } from "./ui-plugin-classifier.js";
import {
  AntigravityUiPluginMcpProxy,
  type AntigravityUiPluginPanelEvent,
} from "./ui-plugin-mcp-proxy.js";
import type { AntigravityAcpTurnExecutorOptions } from "./acp-turn-executor-helpers.js";

export interface AntigravityUiPluginProxyRuntime {
  readonly proxy?: AntigravityUiPluginMcpProxy;
  readonly ownedProxy?: AntigravityUiPluginMcpProxy;
  readonly unsubscribe?: () => void;
}

/** Ticket 08：创建/复用 UI 插件本地 MCP Proxy 并订阅其面板事件。 */
export function createAntigravityUiPluginProxyRuntime(
  options: AntigravityAcpTurnExecutorOptions,
  onPanelEvent: (event: AntigravityUiPluginPanelEvent) => Promise<void>,
): AntigravityUiPluginProxyRuntime {
  const ownedProxy =
    options.uiPluginProxy || !options.mcpPort
      ? undefined
      : new AntigravityUiPluginMcpProxy({
          ...(options.logger ? { logger: options.logger } : {}),
          mcpPort: options.mcpPort,
          ...(options.resolveUiPluginPluginId
            ? { resolvePluginId: options.resolveUiPluginPluginId }
            : {}),
          ...(options.uiPluginSamplingHandler
            ? { samplingHandler: options.uiPluginSamplingHandler }
            : {}),
          ...(options.uiPluginToolProbeTimeoutMs
            ? { toolProbeTimeoutMs: options.uiPluginToolProbeTimeoutMs }
            : {}),
        });
  const proxy = options.uiPluginProxy ?? ownedProxy;
  const runtime: {
    proxy?: AntigravityUiPluginMcpProxy;
    ownedProxy?: AntigravityUiPluginMcpProxy;
    unsubscribe?: () => void;
  } = {};
  if (ownedProxy) runtime.ownedProxy = ownedProxy;
  if (proxy) {
    runtime.proxy = proxy;
    runtime.unsubscribe = proxy.subscribePanelEvents(onPanelEvent);
  }
  return runtime;
}

/** Ticket 08：按静态清单与动态 tools/list 协议元数据分区并转换 UI 插件 MCP。 */
export function createAntigravityUiPluginMcpSyncHooks(
  options: AntigravityAcpTurnExecutorOptions,
  proxy: AntigravityUiPluginMcpProxy | undefined,
  sessionId: string,
): AntigravityPlainMcpSyncHooks {
  const userHooks = options.mcpSyncHooks;
  return {
    partitionUiPluginMcp: async (partitionInput) => {
      const custom = await userHooks?.partitionUiPluginMcp?.(partitionInput);
      if (custom !== undefined) return custom;
      return await partitionAntigravityUiPluginMcp(partitionInput, proxy, options);
    },
    transformMcpServer: async (transformInput) => {
      const custom = await userHooks?.transformMcpServer?.(transformInput);
      if (custom !== undefined) return custom;
      if (transformInput.route !== "proxy") return transformInput.server;
      if (!proxy) return null;
      const endpoint = await proxy.exposeServer(sessionId, transformInput.name);
      const server: AntigravityAcpMcpServer = {
        headers: [{ name: "Authorization", value: endpoint.authorizationHeader }],
        name: transformInput.name,
        type: "http",
        url: endpoint.url,
      };
      return server;
    },
  };
}

async function partitionAntigravityUiPluginMcp(
  input: AntigravityMcpPartitionInput,
  proxy: AntigravityUiPluginMcpProxy | undefined,
  options: AntigravityAcpTurnExecutorOptions,
): Promise<AntigravityMcpPartitionResult> {
  const plugins = input.plugins ?? [];
  const staticClassification = classifyAntigravityMcpServer({
    plugins,
    serverName: input.name,
  });
  if (staticClassification.isUiPlugin) {
    return { reason: staticClassification.reason, route: "proxy" };
  }
  if (!proxy) return "passthrough";
  let tools: readonly unknown[] = [];
  try {
    const waitTimeoutMs = options.uiPluginToolProbeTimeoutMs;
    tools = await proxy.listLiveTools(
      input.name,
      waitTimeoutMs ? { waitTimeoutMs } : undefined,
    );
  } catch (error) {
    options.logger?.warn("Antigravity UI plugin tool probe failed", {
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "antigravity.ui_plugin.probe.failed",
      module: "adapters.antigravity",
      mcpServerName: input.name,
    });
  }
  const classification = classifyAntigravityMcpServer({
    plugins,
    serverName: input.name,
    tools,
  });
  if (classification.isUiPlugin) {
    return { reason: classification.reason, route: "proxy" };
  }
  return "passthrough";
}

/** Ticket 08：画布侧 updateModelContext 队列在下一次 Antigravity 回合开始时注入并消费。 */
export function appendAntigravityUiModelContextPrompt(
  promptText: string,
  proxy: AntigravityUiPluginMcpProxy | undefined,
  sessionId: string,
): string {
  const block = proxy?.consumeModelContextBlock(sessionId);
  return block ? `${promptText}\n\n${block}` : promptText;
}

export async function dispatchAntigravityUiPluginPanelEvent(
  event: AntigravityUiPluginPanelEvent,
  options: AntigravityAcpTurnExecutorOptions,
  state:
    | {
        activeHost?: ExternalTurnHost;
        panelEventQueue?: Promise<void>;
      }
    | undefined,
): Promise<void> {
  const task = forwardAntigravityUiPluginPanelEvent({
    event,
    host: state?.activeHost,
    logger: options.logger,
    onPanelEvent: options.onUiPluginPanelEvent,
    previousQueue: state?.panelEventQueue,
  });
  if (state) state.panelEventQueue = task;
  await task;
}

/** Ticket 08：将代理层面板事件转发给宿主会话事件与可选监听器。 */
function forwardAntigravityUiPluginPanelEvent(input: {
  readonly event: AntigravityUiPluginPanelEvent;
  readonly host: ExternalTurnHost | undefined;
  readonly logger: Logger | undefined;
  readonly onPanelEvent:
    | ((event: AntigravityUiPluginPanelEvent) => Promise<void> | void)
    | undefined;
  readonly previousQueue: Promise<void> | undefined;
}): Promise<void> {
  const { event, host, logger, onPanelEvent, previousQueue } = input;
  const task = (previousQueue ?? Promise.resolve()).then(async () => {
    if (onPanelEvent) {
      try {
        await onPanelEvent(event);
      } catch (error) {
        warnAntigravityUiPluginPanelEventError(logger, error);
      }
    }
    if (host) await emitAntigravityUiPluginPanelEventToHost(host, event);
  });
  return task.catch((error: unknown) => {
    warnAntigravityUiPluginPanelEventError(logger, error);
  });
}

async function emitAntigravityUiPluginPanelEventToHost(
  host: ExternalTurnHost,
  event: AntigravityUiPluginPanelEvent,
): Promise<void> {
  const toolName = buildMcpModelToolName(event.serverName, event.toolName);
  if (event.kind === "ontoolinput") {
    const display = buildAntigravityMcpDisplay(event);
    await host.emitEvent(SessionEventType.ToolCallScheduled, {
      ...(display ? { display } : {}),
      input: event.arguments,
      schedule: {
        executionOrder: [event.toolCallId],
        parallelGroups: [[event.toolCallId]],
      },
      toolCallId: event.toolCallId,
      toolName,
    });
    await host.emitEvent(SessionEventType.ToolCallStarted, {
      ...(display ? { display } : {}),
      startedAt: new Date(),
      toolCallId: event.toolCallId,
      toolName,
    });
    return;
  }
  if (event.kind === "ontoolresult") {
    const display = buildAntigravityMcpDisplay(event, event.result);
    await host.emitEvent(SessionEventType.ToolCallResult, {
      duration: event.durationMs,
      ...(event.pluginId ? { pluginId: event.pluginId } : {}),
      result: {
        content: extractMcpResultText(event.result),
        ...(display ? { display } : {}),
        success: true,
      },
      toolCallId: event.toolCallId,
    });
    return;
  }
  await host.emitEvent(SessionEventType.ToolCallError, {
    error: {
      code: "TOOL_CANCELLED",
      message: event.reason ?? "UI plugin tool call was cancelled",
      type: CoreErrorType.ToolCancelled,
    },
    ...(event.pluginId ? { pluginId: event.pluginId } : {}),
    toolCallId: event.toolCallId,
  });
}

function warnAntigravityUiPluginPanelEventError(logger: Logger | undefined, error: unknown): void {
  logger?.warn("Antigravity UI plugin panel event forwarding failed", {
    errorMessage: error instanceof Error ? error.message : String(error),
    event: "antigravity.ui_plugin.panel_event.failed",
    module: "adapters.antigravity",
  });
}

function buildMcpModelToolName(serverName: string, toolName: string): string {
  return `mcp__${sanitizeMcpNamePart(serverName)}__${sanitizeMcpNamePart(toolName)}`;
}

function sanitizeMcpNamePart(value: string): string {
  const sanitized = value.replace(/[^a-zA-Z0-9_-]/gu, "_").replace(/_+/gu, "_");
  return sanitized.length > 0 ? sanitized : "unknown";
}

function buildAntigravityMcpDisplay(
  event: AntigravityUiPluginPanelEvent,
  result?: McpToolCallResult,
): Record<string, unknown> | undefined {
  const ui = event.ui;
  if (!ui?.resourceUri) return undefined;
  const pluginId = event.pluginId ?? event.serverName;
  const displayUi: Record<string, unknown> = {
    pluginId,
    resourceUri: ui.resourceUri,
    ...(ui.preferredDisplayMode ? { preferredDisplayMode: ui.preferredDisplayMode } : {}),
    ...(ui.prefersBorder !== undefined ? { prefersBorder: ui.prefersBorder } : {}),
    ...(ui.surface ? { surface: ui.surface } : {}),
    ...(ui.showInline === true ? { showInline: true } : {}),
  };
  if (result) {
    if (result.structuredContent !== undefined) {
      const text = safeJsonText(result.structuredContent);
      if (text !== undefined) displayUi.structuredContent = text;
    }
    if (result._meta !== undefined) {
      const text = safeJsonText(result._meta);
      if (text !== undefined) displayUi.widgetMeta = text;
    }
    if (Array.isArray(result.content)) {
      const text = safeJsonText(result.content);
      if (text !== undefined) displayUi.content = text;
    }
    if (result.isError === true) displayUi.isError = true;
  }
  return {
    ...(event.description ? { description: event.description } : {}),
    kind: "mcp_tool",
    serverName: event.serverName,
    toolName: event.toolName,
    ui: displayUi,
  };
}

function extractMcpResultText(result: McpToolCallResult): string {
  const text = (result.content ?? [])
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => String(block.text))
    .join("\n");
  if (text) return text;
  const fallback = result.structuredContent ?? result.content;
  return safeJsonText(fallback) ?? "";
}

function safeJsonText(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  try {
    const text = JSON.stringify(value);
    return typeof text === "string" ? text : undefined;
  } catch {
    return undefined;
  }
}
