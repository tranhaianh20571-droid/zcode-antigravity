import type { McpToolDescriptor, PluginMetadata } from "@zcode/contracts";
import { resolveMcpToolVisibility } from "@zcode/contracts";
import {
  MCP_APPS_LEGACY_RESOURCE_URI_META_KEY,
  MCP_APPS_UI_RESOURCE_SCHEME,
  normalizeMcpToolUiMeta,
  readMcpToolVisibility,
  type McpAppsToolVisibility,
} from "@zcode/shared/mcp-apps";

export type AntigravityUiPluginClassificationReason =
  | "static_ui_surface"
  | "dynamic_ui_tool_meta"
  | "plain_mcp";

export interface AntigravityUiPluginClassification {
  readonly isUiPlugin: boolean;
  readonly reason: AntigravityUiPluginClassificationReason;
  readonly matchedTools: readonly string[];
}

/**
 * 纯协议驱动的 UI 插件分类（Ticket 08）。
 *
 * 只依据 MCP Apps 标准元数据判断，绝不按插件名/工具名硬编码白名单：
 * - 静态：所属启用插件的清单声明了非空 `ui.surfaces` 且包含合法 `ui://` 资源 URI；
 * - 动态：`tools/list` 任意工具带 `_meta.ui.resourceUri`（或兼容别名）或 `_meta.ui.visibility`。
 */
export function classifyAntigravityMcpServer(input: {
  readonly serverName: string;
  readonly plugins?: readonly PluginMetadata[];
  readonly tools?: readonly unknown[];
}): AntigravityUiPluginClassification {
  const serverName = input.serverName.trim();
  if (pluginsDeclareUiSurfaceForServer(input.plugins ?? [], serverName)) {
    return {
      isUiPlugin: true,
      matchedTools: [],
      reason: "static_ui_surface",
    };
  }
  const matchedTools = (input.tools ?? [])
    .filter((tool) => isUiProtocolMetadataTool(tool))
    .map((tool) => readToolName(tool))
    .filter((name): name is string => Boolean(name));
  if (matchedTools.length > 0) {
    return {
      isUiPlugin: true,
      matchedTools,
      reason: "dynamic_ui_tool_meta",
    };
  }
  return {
    isUiPlugin: false,
    matchedTools: [],
    reason: "plain_mcp",
  };
}

/** 判定插件清单是否声明了归属于该 server 的 `ui://` 表面。 */
export function pluginsDeclareUiSurfaceForServer(
  plugins: readonly PluginMetadata[],
  serverName: string,
): boolean {
  if (!serverName) return false;
  for (const plugin of plugins) {
    if (plugin.enabled === false) continue;
    const surfaces = plugin.uiSurfaces ?? [];
    if (!surfaces.some((surface) => isUiResourceUri(surface.resourceUri))) continue;
    const ownerPrefix = `plugin:${plugin.name}:`;
    const ownsServer =
      plugin.mcpServerNames.includes(serverName) ||
      surfaces.some(
        (surface) =>
          surface.server === serverName ||
          (surface.declaredServer.length > 0 &&
            `${ownerPrefix}${surface.declaredServer}` === serverName),
      ) ||
      (plugin.mcpServerNames.length === 0 && serverName.startsWith(ownerPrefix));
    if (ownsServer) return true;
  }
  return false;
}

/** 单个工具是否带有标准 MCP Apps UI 协议元数据（兼容归一化 descriptor 与原始 tools/list 项）。 */
export function isUiProtocolMetadataTool(tool: unknown): boolean {
  const record = asRecord(tool);
  if (!record) return false;
  const meta = asRecord(record._meta);
  if (meta) {
    const ui = asRecord(meta.ui);
    if (ui) {
      if (typeof ui.resourceUri === "string" && isUiResourceUri(ui.resourceUri)) return true;
      if (Object.hasOwn(ui, "visibility") && ui.visibility !== undefined) return true;
    }
    const legacy = meta[MCP_APPS_LEGACY_RESOURCE_URI_META_KEY];
    if (typeof legacy === "string" && isUiResourceUri(legacy)) return true;
    const openAi = meta["openai/outputTemplate"];
    if (typeof openAi === "string" && isUiResourceUri(openAi)) return true;
    if (normalizeMcpToolUiMeta(meta) !== null) return true;
  }
  // 归一化后的 McpToolDescriptor：ui 只在合法 ui:// resourceUri 时存在；
  // visibility 在 adapter 总会补默认值，显式非默认值也足以证明协议元数据存在。
  if (asRecord(record.ui) && typeof asRecord(record.ui)?.resourceUri === "string") return true;
  const visibility = record.visibility;
  if (Array.isArray(visibility) && visibility.length > 0) {
    if (!isDefaultVisibility(visibility)) return true;
  }
  return false;
}

/** 工具对模型是否可见（缺省 `["model", "app"]`）。 */
export function isModelVisibleTool(tool: unknown): boolean {
  return resolveToolVisibility(tool).includes("model");
}

/** 工具对交互面板（app）是否可见。 */
export function isAppVisibleTool(tool: unknown): boolean {
  return resolveToolVisibility(tool).includes("app");
}

export function resolveToolVisibility(tool: unknown): readonly McpAppsToolVisibility[] {
  const record = asRecord(tool);
  if (!record) return ["model", "app"];
  if (record.visibility === undefined && record.ui === undefined) {
    const meta = asRecord(record._meta);
    if (meta) return readMcpToolVisibility(meta);
  }
  return resolveMcpToolVisibility(record as Pick<McpToolDescriptor, "visibility" | "ui">);
}

export function isUiResourceUri(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.trim().startsWith(MCP_APPS_UI_RESOURCE_SCHEME)
  );
}

function readToolName(tool: unknown): string | undefined {
  const record = asRecord(tool);
  if (!record) return undefined;
  if (typeof record.name === "string" && record.name.trim()) return record.name.trim();
  if (typeof record.toolName === "string" && record.toolName.trim()) return record.toolName.trim();
  return undefined;
}

function isDefaultVisibility(value: readonly unknown[]): boolean {
  return (
    value.length === 2 &&
    value.includes("model") &&
    value.includes("app")
  );
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
