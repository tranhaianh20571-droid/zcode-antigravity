import { join } from "node:path";
import type { AgentRuntimeConfig } from "@zcode/core";
import type { McpServerConfig, PluginLoadOutcome } from "@zcode/contracts";
import { ZCODE_CUA_OFFICIAL_PLUGIN_ID, ZCODE_PLUGIN_ID_ENV_KEY } from "@zcode/shared";
import type { AntigravityHostCapabilitiesSnapshot } from "@zcode/adapters/antigravity";
import {
  OFFICIAL_BROWSER_USE_PLUGIN_ID,
  OFFICIAL_CUA_PLUGIN_ID,
} from "./official-plugin-definitions.js";

export type RuntimeFeaturesConfig = NonNullable<AgentRuntimeConfig["runtimeFeatures"]>;

export function resolvePluginRuntimeFeatures(
  pluginOutcome: Pick<PluginLoadOutcome, "plugins">,
): RuntimeFeaturesConfig {
  const browserUsePlugin = pluginOutcome.plugins.find(
    (plugin) => plugin.id === OFFICIAL_BROWSER_USE_PLUGIN_ID && plugin.enabled,
  );
  const cuaPlugin = pluginOutcome.plugins.find(
    (plugin) => plugin.id === OFFICIAL_CUA_PLUGIN_ID && plugin.enabled,
  );
  if (!browserUsePlugin && !cuaPlugin) {
    return {};
  }
  return {
    // Node REPL 已迁到真实 MCP server；这里仅启用 BrowserControlPort 注入，不再注册 core 裸 js*。
    ...(browserUsePlugin ? { browserUse: true } : {}),
    ...(browserUsePlugin
      ? { browserDocumentationRoot: join(browserUsePlugin.rootPath, "docs") }
      : {}),
    // CUA 与 Browser Use 共用同一个无状态 node_repl MCP server；这里只记录 CUA
    // SDK 是否需要由 bootstrap 注入 broker。不要设置 nodeRepl：那个字段会重新注册
    // 已迁移前的 core 裸 js 工具，导致 MCP 与 core 重复投影。
    ...(cuaPlugin ? { computerUse: true } : {}),
  };
}

/**
 * Builds the Antigravity host-capability snapshot from plugin enablement and
 * the resolved MCP server map. CUA is hosted by the shared `node_repl` server
 * with Host broker credentials injected into its env; when CUA is enabled that
 * entry is passed through to Antigravity while browser tools stay gated on the
 * embedded browser plugin.
 */
export function resolveAntigravityHostCapabilities(input: {
  runtimeFeatures: RuntimeFeaturesConfig;
  mcpServers?: Readonly<Record<string, McpServerConfig>>;
}): AntigravityHostCapabilitiesSnapshot {
  const browserPluginEnabled = input.runtimeFeatures.browserUse === true;
  const cuaPluginEnabled = input.runtimeFeatures.computerUse === true;
  if (!cuaPluginEnabled) {
    return { browserPluginEnabled, cuaPluginEnabled: false };
  }
  const cuaMcpServer = resolveCuaMcpServerConfig(input.mcpServers);
  return {
    browserPluginEnabled,
    cuaPluginEnabled: true,
    ...(cuaMcpServer ? { cuaMcpServer } : {}),
  };
}

function resolveCuaMcpServerConfig(
  servers: Readonly<Record<string, McpServerConfig>> | undefined,
): (McpServerConfig & { readonly name: string }) | undefined {
  if (!servers) return undefined;
  const namedCandidates = [
    ["node_repl", servers.node_repl],
    ["computer-use", servers["computer-use"]],
  ] as const;
  for (const [name, config] of namedCandidates) {
    if (!config || config.enabled === false) continue;
    return { ...config, name };
  }
  for (const [name, config] of Object.entries(servers)) {
    if (!config || config.enabled === false) continue;
    const env = config.type === "stdio" ? config.env : undefined;
    if (env?.[ZCODE_PLUGIN_ID_ENV_KEY]?.trim().toLowerCase() === ZCODE_CUA_OFFICIAL_PLUGIN_ID) {
      return { ...config, name };
    }
  }
  return undefined;
}
