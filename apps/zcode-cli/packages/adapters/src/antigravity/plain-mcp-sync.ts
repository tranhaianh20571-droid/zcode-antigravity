import { readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Logger, McpServerConfig, PluginMetadata } from "@zcode/contracts";
import { resolveAntigravityProfileConfigDir } from "./profile-isolation.js";
import { AntigravitySseMcpBridge } from "./sse-mcp-bridge.js";
import {
  filterAntigravityMcpServers,
  isForbiddenZCodeServerNameForAntigravity,
} from "./tool-boundary.js";

const PLACEHOLDER_PATTERN = /\$\{([^}]+)\}/gu;
const ENV_VARIABLE_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const DEFAULT_READINESS_TIMEOUT_MS = 10_000;

export type AntigravityAcpMcpServer = Record<string, unknown> & { readonly name: string };
export type AntigravityMcpRoute = "passthrough" | "proxy" | "drop";

export interface AntigravityMcpPartitionInput {
  readonly name: string;
  readonly config: McpServerConfig;
  readonly profileDir: string;
  readonly plugins?: readonly PluginMetadata[];
}

export type AntigravityMcpPartitionResult =
  | AntigravityMcpRoute
  | { readonly route: AntigravityMcpRoute; readonly reason?: string };

export interface AntigravityMcpTransformInput {
  readonly name: string;
  readonly config: McpServerConfig;
  readonly profileDir: string;
  readonly route: "passthrough" | "proxy";
  readonly server?: AntigravityAcpMcpServer;
}

/**
 * Extension seam for Ticket 08: classify UI plugins and rewrite their ACP
 * server entries to point at ZCode's local MCP proxy without touching the
 * plain MCP pipeline.
 */
export interface AntigravityPlainMcpSyncHooks {
  partitionUiPluginMcp?(
    input: AntigravityMcpPartitionInput,
  ): Promise<AntigravityMcpPartitionResult> | AntigravityMcpPartitionResult;
  transformMcpServer?(
    input: AntigravityMcpTransformInput,
  ):
    | Promise<AntigravityAcpMcpServer | null | undefined>
    | AntigravityAcpMcpServer
    | null
    | undefined;
}

export interface AntigravityPlainMcpSyncOptions {
  readonly profileDir: string;
  readonly hooks?: AntigravityPlainMcpSyncHooks;
  readonly logger?: Logger;
}

export interface AntigravityPlainMcpSyncInput {
  readonly enabled?: boolean;
  readonly servers: Readonly<Record<string, McpServerConfig>>;
  readonly plugins?: readonly PluginMetadata[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly allowsWorkspaceServer?: (
    name: string,
    config: McpServerConfig,
  ) => Promise<boolean> | boolean;
}

export interface AntigravityPlainMcpSyncResult {
  readonly servers: readonly AntigravityAcpMcpServer[];
  readonly bridges: readonly AntigravitySseMcpBridge[];
  readonly skipped: readonly { readonly name: string; readonly reason: string }[];
}

interface ManagedBridge {
  readonly configKey: string;
  readonly bridge: AntigravitySseMcpBridge;
}

/** Owns per-session legacy SSE bridges and computes ACP `mcpServers` entries. */
export class AntigravityPlainMcpSync {
  readonly profileDir: string;
  readonly #hooks: AntigravityPlainMcpSyncHooks | undefined;
  readonly #logger: Logger | undefined;
  readonly #bridges = new Map<string, ManagedBridge>();
  #disposed = false;

  constructor(options: AntigravityPlainMcpSyncOptions) {
    this.profileDir = resolve(options.profileDir);
    this.#hooks = options.hooks;
    this.#logger = options.logger;
  }

  async sync(input: AntigravityPlainMcpSyncInput): Promise<AntigravityPlainMcpSyncResult> {
    if (this.#disposed) return { bridges: [], servers: [], skipped: [] };
    if (input.enabled === false) {
      await this.#pruneBridges(new Set());
      return { bridges: [], servers: [], skipped: [] };
    }
    const profileDeclared = await readProfileDeclaredMcpNames(this.profileDir);
    const env = input.env ?? process.env;
    const servers: AntigravityAcpMcpServer[] = [];
    const skipped: Array<{ name: string; reason: string }> = [];
    const usedNames = new Set<string>();
    const nextBridgeNames = new Set<string>();

    for (const [rawName, rawConfig] of Object.entries(input.servers).toSorted(([left], [right]) =>
      left.localeCompare(right),
    )) {
      const name = rawName.trim();
      if (!name) continue;
      const normalizedName = name.toLowerCase();
      if (usedNames.has(normalizedName)) {
        skipped.push({ name, reason: "duplicate" });
        continue;
      }
      if (rawConfig.enabled === false) {
        skipped.push({ name, reason: "disabled" });
        continue;
      }
      if (rawConfig.source?.kind === "builtin") {
        skipped.push({ name, reason: "builtin" });
        continue;
      }
      if (isForbiddenZCodeServerNameForAntigravity(name)) {
        skipped.push({ name, reason: "forbidden" });
        continue;
      }
      if (rawConfig.source?.kind === "workspace") {
        const allowed = input.allowsWorkspaceServer
          ? await input.allowsWorkspaceServer(name, rawConfig)
          : false;
        if (!allowed) {
          skipped.push({ name, reason: "workspace_untrusted" });
          continue;
        }
      }
      if (profileDeclared.has(normalizedName)) {
        skipped.push({ name, reason: "already_declared_in_profile" });
        continue;
      }

      const resolvedConfig = resolveMcpServerVariables(rawConfig, env);
      const partition = normalizePartition(
        (await this.#hooks?.partitionUiPluginMcp?.({
          config: resolvedConfig,
          name,
          ...(input.plugins ? { plugins: input.plugins } : {}),
          profileDir: this.profileDir,
        })) ?? "passthrough",
      );
      if (partition.route === "drop") {
        skipped.push({ name, reason: partition.reason ?? "dropped" });
        continue;
      }

      let server: AntigravityAcpMcpServer | null | undefined;
      if (partition.route === "proxy") {
        server = await this.#hooks?.transformMcpServer?.({
          config: resolvedConfig,
          name,
          profileDir: this.profileDir,
          route: "proxy",
        });
        if (!server) {
          skipped.push({ name, reason: "proxy_without_transform" });
          continue;
        }
      } else {
        server = await this.#convertServer(name, resolvedConfig, nextBridgeNames);
        if (!server) {
          skipped.push({ name, reason: "conversion_failed" });
          continue;
        }
        server =
          (await this.#hooks?.transformMcpServer?.({
            config: resolvedConfig,
            name,
            profileDir: this.profileDir,
            route: "passthrough",
            server,
          })) ?? server;
        if (!server) {
          skipped.push({ name, reason: "dropped" });
          continue;
        }
      }

      const filtered = filterAntigravityMcpServers([server]);
      if (filtered.length === 0) {
        skipped.push({ name, reason: "forbidden" });
        continue;
      }
      const finalName = readServerName(filtered[0]) ?? name;
      if (profileDeclared.has(finalName.toLowerCase())) {
        skipped.push({ name, reason: "already_declared_in_profile" });
        continue;
      }
      usedNames.add(normalizedName);
      usedNames.add(finalName.toLowerCase());
      servers.push(filtered[0]);
    }

    await this.#pruneBridges(nextBridgeNames);
    return {
      bridges: [...this.#bridges.values()].map((entry) => entry.bridge),
      servers,
      skipped,
    };
  }

  async waitForReady(
    options: {
      readonly signal?: AbortSignal;
      readonly timeoutMs?: number;
    } = {},
  ): Promise<{ readonly timedOut: boolean }> {
    if (options.signal?.aborted) throw abortError(options.signal);
    const bridges = [...this.#bridges.values()].map((entry) => entry.bridge);
    if (bridges.length === 0) return { timedOut: false };
    const timeoutMs = options.timeoutMs ?? DEFAULT_READINESS_TIMEOUT_MS;
    const waitAll = Promise.all(bridges.map((bridge) => bridge.waitForReady(options.signal))).then(
      () => "settled" as const,
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">((resolveTimeout) => {
      timer = setTimeout(() => resolveTimeout("timeout"), timeoutMs);
      timer.unref?.();
    });
    try {
      const outcome = await Promise.race([waitAll, timeout]);
      if (outcome === "timeout") {
        this.#logger?.warn("Antigravity MCP readiness wait timed out", {
          module: "adapters.antigravity",
          pendingServerCount: bridges.filter((bridge) => bridge.state === "connecting").length,
        });
        return { timedOut: true };
      }
      return { timedOut: false };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    await Promise.all(
      [...this.#bridges.values()].map((entry) => entry.bridge.close().catch(() => undefined)),
    );
    this.#bridges.clear();
  }

  async #convertServer(
    name: string,
    config: McpServerConfig,
    nextBridgeNames: Set<string>,
  ): Promise<AntigravityAcpMcpServer | undefined> {
    if (config.type === "stdio") {
      return {
        args: [...(config.args ?? [])],
        command: config.command,
        env: Object.entries(config.env ?? {}).map(([key, value]) => ({ name: key, value })),
        name,
      };
    }
    if (config.type === "http") {
      return {
        headers: Object.entries(config.headers ?? {}).map(([key, value]) => ({ name: key, value })),
        name,
        type: "http",
        url: config.url,
      };
    }
    const configKey = stableConfigKey(config);
    const existing = this.#bridges.get(name);
    let bridge: AntigravitySseMcpBridge;
    if (existing && existing.configKey === configKey) {
      bridge = existing.bridge;
    } else {
      if (existing) await existing.bridge.close().catch(() => undefined);
      try {
        bridge = await AntigravitySseMcpBridge.create({
          headers: resolveHeaderRecord(config.headers ?? {}),
          logger: this.#logger,
          name,
          url: config.url,
        });
      } catch (error) {
        this.#logger?.warn("Antigravity legacy SSE MCP bridge failed to start", {
          errorMessage: error instanceof Error ? error.message : String(error),
          module: "adapters.antigravity",
          serverName: name,
        });
        return undefined;
      }
      this.#bridges.set(name, { bridge, configKey });
    }
    nextBridgeNames.add(name);
    return { headers: [bridge.authHeader], name, type: "http", url: bridge.endpointUrl };
  }

  async #pruneBridges(activeNames: ReadonlySet<string>): Promise<void> {
    for (const [name, entry] of [...this.#bridges]) {
      if (activeNames.has(name)) continue;
      this.#bridges.delete(name);
      await entry.bridge.close().catch(() => undefined);
    }
  }
}

function normalizePartition(result: AntigravityMcpPartitionResult): {
  readonly route: AntigravityMcpRoute;
  readonly reason?: string;
} {
  return typeof result === "string" ? { route: result } : result;
}

function resolveMcpServerVariables(
  config: McpServerConfig,
  env: Readonly<Record<string, string | undefined>>,
): McpServerConfig {
  if (config.type === "stdio") {
    const lookup: Record<string, string | undefined> = {
      ...env,
      ...(config.env ?? {}),
    };
    return {
      ...config,
      command: resolveTemplate(config.command, lookup, false),
      ...(config.args
        ? { args: config.args.map((arg) => resolveTemplate(arg, lookup, false)) }
        : {}),
      ...(config.cwd ? { cwd: resolveTemplate(config.cwd, lookup, false) } : {}),
      ...(config.env
        ? {
            env: Object.fromEntries(
              Object.entries(config.env).map(([key, value]) => [
                key,
                resolveTemplate(value, lookup, true),
              ]),
            ),
          }
        : {}),
    };
  }
  const lookup: Record<string, string | undefined> = { ...env };
  return {
    ...config,
    url: resolveTemplate(config.url, lookup, false),
    ...(config.headers
      ? {
          headers: Object.fromEntries(
            Object.entries(config.headers).map(([key, value]) => [
              key,
              resolveTemplate(value, lookup, true),
            ]),
          ),
        }
      : {}),
  };
}

function resolveTemplate(
  value: string,
  env: Readonly<Record<string, string | undefined>>,
  allowSensitiveEnv: boolean,
): string {
  return value.replace(PLACEHOLDER_PATTERN, (match, rawName: string) => {
    const name = rawName.trim();
    switch (name) {
      case "CLAUDE_PLUGIN_ROOT":
        return env.CLAUDE_PLUGIN_ROOT ?? env.ZCODE_PLUGIN_ROOT ?? match;
      case "ZCODE_PLUGIN_ROOT":
        return env.ZCODE_PLUGIN_ROOT ?? env.CLAUDE_PLUGIN_ROOT ?? match;
      case "CLAUDE_PLUGIN_DATA":
        return env.CLAUDE_PLUGIN_DATA ?? env.ZCODE_PLUGIN_DATA ?? match;
      case "ZCODE_PLUGIN_DATA":
        return env.ZCODE_PLUGIN_DATA ?? env.CLAUDE_PLUGIN_DATA ?? match;
      case "CLAUDE_PROJECT_DIR":
        return env.CLAUDE_PROJECT_DIR ?? env.ZCODE_PROJECT_DIR ?? match;
      case "ZCODE_PROJECT_DIR":
        return env.ZCODE_PROJECT_DIR ?? env.CLAUDE_PROJECT_DIR ?? match;
      default:
        break;
    }
    if (name.startsWith("ZCODE_")) return env[name] ?? match;
    if (allowSensitiveEnv && ENV_VARIABLE_PATTERN.test(name)) return env[name] ?? match;
    // Non-sensitive fields must not expand arbitrary secret-like env values;
    // only plugin path variables and explicit ZCODE_* variables are resolved.
    return match;
  });
}

function resolveHeaderRecord(headers: Readonly<Record<string, string>>): Record<string, string> {
  return { ...headers };
}

async function readProfileDeclaredMcpNames(profileDir: string): Promise<Set<string>> {
  const names = new Set<string>();
  const configDir = resolveAntigravityProfileConfigDir(profileDir);
  const rootConfig = await readJsonRecord(join(configDir, "mcp_config.json"));
  collectEnabledServerNames(rootConfig?.mcpServers, names);
  const preferences = await readJsonRecord(join(configDir, "config.json"));
  const pluginPreferences = asRecord(asRecord(preferences?.plugins)) ?? undefined;
  const pluginsDir = join(configDir, "plugins");
  let pluginEntries;
  try {
    pluginEntries = await readdir(pluginsDir, { withFileTypes: true });
  } catch {
    return names;
  }
  for (const entry of pluginEntries) {
    if (!entry.isDirectory()) continue;
    const pluginDirectory = join(pluginsDir, entry.name);
    const enabled = asRecord(pluginPreferences?.[entry.name])?.enabled;
    const manifest = await readAntigravityPluginManifest(pluginDirectory);
    if (!manifest) continue;
    if (manifest.disabled === true && enabled !== true) continue;
    const pluginConfig = await readJsonRecord(join(pluginDirectory, "mcp_config.json"));
    const pluginNames = new Set<string>();
    collectEnabledServerNames(pluginConfig?.mcpServers, pluginNames);
    for (const serverName of pluginNames) names.add(`${entry.name}_${serverName}`.toLowerCase());
  }
  return names;
}

async function readAntigravityPluginManifest(
  pluginDirectory: string,
): Promise<Record<string, unknown> | undefined> {
  for (const segments of [
    [".antigravity-plugin", "plugin.json"],
    [".gemini-plugin", "plugin.json"],
    ["plugin.json"],
  ] as const) {
    const value = await readJsonRecord(join(pluginDirectory, ...segments));
    if (value) return value;
  }
  return undefined;
}

function collectEnabledServerNames(value: unknown, output: Set<string>): void {
  const servers = asRecord(value);
  if (!servers) return;
  for (const [name, rawConfig] of Object.entries(servers)) {
    if (!name.trim()) continue;
    const config = asRecord(rawConfig);
    if (config?.disabled === true) continue;
    output.add(name.trim().toLowerCase());
  }
}

async function readJsonRecord(path: string): Promise<Record<string, unknown> | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    return asRecord(parsed);
  } catch {
    return undefined;
  }
}

function stableConfigKey(config: McpServerConfig): string {
  return JSON.stringify({ ...config, source: config.source?.kind });
}

function readServerName(server: unknown): string | undefined {
  const record = asRecord(server);
  return typeof record?.name === "string" && record.name.trim() ? record.name.trim() : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("Operation aborted");
}
