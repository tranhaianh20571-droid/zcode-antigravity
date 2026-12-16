import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type {
  CanonicalWorkspaceHookEntry,
  CollaborationMode,
  HookEventName,
  HookMatcherConfig,
  HooksRuntimeConfig,
  Logger,
  PluginMetadata,
  SessionId,
  TraceContext,
  WorkspaceHookBundleSnapshot,
} from "@zcode/contracts";
import {
  ANTIGRAVITY_BRIDGED_TOOL_MAPPINGS,
  hookMatcherMatchesValue,
} from "@zcode/shared/hook-compatibility";
import {
  AntigravityHookBridgeServer,
  createAntigravityHookBridgeServer,
  type AntigravityToolHookRunner,
} from "./hook-bridge-server.js";
import {
  buildAntigravityHookShimCommand,
  deployAntigravityHookShim,
} from "./hook-shim-deployer.js";
import {
  AntigravityProfileHooksComposer,
  type AntigravityHookGroup,
} from "./profile-hooks-composer.js";

export const ANTIGRAVITY_NATIVE_PLUGIN_HOOKS_GROUP_NAME = "zcode-native-plugin-hooks";
export const ANTIGRAVITY_HOOK_BRIDGE_GROUP_NAME = "zcode-hook-bridge";
export const ANTIGRAVITY_HOOK_BRIDGE_HOOK_TIMEOUT_SECONDS = 65;

const AGENT_PLUGINS_1_1_0_HOOKS_SCHEMA =
  "https://agent-plugins.org/schemas/1.1.0/hooks.schema.json";

const ANTIGRAVITY_FLAT_HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "Stop",
  "PreInvocation",
  "PostInvocation",
] as const;

const ANTIGRAVITY_TOOL_HOOK_EVENTS = ["PreToolUse", "PostToolUse"] as const;
const PORTABLE_HOOK_EVENTS = new Set([
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "Stop",
]);

export interface AntigravityHooksSessionContext {
  readonly sessionId: SessionId;
  readonly traceContext: TraceContext;
  readonly mode: CollaborationMode;
  readonly workingDirectory: string;
}

export interface AntigravityHooksSyncSnapshot {
  readonly config?: HooksRuntimeConfig;
  readonly pluginHooks?: Partial<Record<HookEventName, HookMatcherConfig[]>>;
  readonly plugins?: readonly PluginMetadata[];
  readonly workspaceHookSnapshot?: WorkspaceHookBundleSnapshot;
  readonly isWorkspaceHookRunnable?: (entry: CanonicalWorkspaceHookEntry) => boolean;
  readonly runToolHook?: AntigravityToolHookRunner;
}

export interface AntigravityHooksSyncInput {
  readonly snapshot?: AntigravityHooksSyncSnapshot;
  readonly sessionContext?: AntigravityHooksSessionContext;
  readonly platform?: NodeJS.Platform;
  readonly execPath?: string;
  readonly workingDirectory?: string;
}

export interface AntigravityHooksSyncResult {
  readonly nativePluginIds: readonly string[];
  readonly bridgeMatchers: {
    readonly PreToolUse?: string;
    readonly PostToolUse?: string;
  };
  readonly shimPath?: string;
  readonly bridgeUrl?: string;
}

export interface AntigravityHookSyncBridgeOptions {
  readonly profileDir: string;
  readonly logger?: Logger;
  readonly platform?: NodeJS.Platform;
  readonly execPath?: string;
}

interface MatcherDescriptor {
  readonly matcher?: string;
  readonly explicitWildcard: boolean;
}

/**
 * Maintains the two ZCode-owned hook groups inside the isolated profile
 * `<profileDir>/config/hooks.json`:
 *
 * - `zcode-native-plugin-hooks`: enabled & trusted plugins that ship an
 *   Antigravity native `hooks.json` or an Agent Plugins 1.1.0 portable
 *   `hooks.json` are projected natively (zero shim round-trip).
 * - `zcode-hook-bridge`: ZCode/Claude-format tool hooks are projected with
 *   ONLY the exact Antigravity tool matchers they actually match. Unmatched
 *   coding tools therefore spawn zero hook processes.
 */
export class AntigravityHookSyncBridge {
  readonly profileDir: string;
  readonly #logger: Logger | undefined;
  readonly #platform: NodeJS.Platform;
  readonly #execPath: string;
  readonly #composer: AntigravityProfileHooksComposer;
  readonly #server: AntigravityHookBridgeServer;
  #disposed = false;

  constructor(options: AntigravityHookSyncBridgeOptions) {
    this.profileDir = resolve(options.profileDir);
    this.#logger = options.logger;
    this.#platform = options.platform ?? process.platform;
    this.#execPath = options.execPath ?? process.execPath;
    this.#composer = new AntigravityProfileHooksComposer(this.profileDir);
    this.#server = createAntigravityHookBridgeServer({ logger: options.logger });
  }

  drainAdditionalContexts(): string[] {
    return this.#server.drainAdditionalContexts();
  }

  async sync(input: AntigravityHooksSyncInput = {}): Promise<AntigravityHooksSyncResult> {
    if (this.#disposed) {
      return { bridgeMatchers: {}, nativePluginIds: [] };
    }
    const snapshot = input.snapshot ?? {};
    const platform = input.platform ?? this.#platform;
    const execPath = input.execPath ?? this.#execPath;
    const workingDirectory = input.workingDirectory ?? input.sessionContext?.workingDirectory;
    if (input.sessionContext) {
      this.#server.setContext({
        cwd: input.sessionContext.workingDirectory,
        mode: input.sessionContext.mode,
        sessionId: String(input.sessionContext.sessionId),
        traceId: String(input.sessionContext.traceContext.traceId),
        ...(input.sessionContext.traceContext.turnId
          ? { turnId: String(input.sessionContext.traceContext.turnId) }
          : {}),
      });
    }
    this.#server.setRunner(snapshot.runToolHook);

    const nativeProjection = await this.#planNativePluginHooks(snapshot.plugins ?? [], platform);
    if (nativeProjection.group) {
      await this.#composer.setGroup(
        ANTIGRAVITY_NATIVE_PLUGIN_HOOKS_GROUP_NAME,
        nativeProjection.group,
      );
    } else {
      await this.#composer.removeGroup(ANTIGRAVITY_NATIVE_PLUGIN_HOOKS_GROUP_NAME);
    }

    const bridgeMatchers = this.#planBridgeMatchers(snapshot);
    const needsBridge = Boolean(bridgeMatchers.PreToolUse || bridgeMatchers.PostToolUse);
    if (!needsBridge) {
      await this.#composer.setGroup(ANTIGRAVITY_HOOK_BRIDGE_GROUP_NAME, {
        enabled: true,
        PreToolUse: [],
      });
      return {
        bridgeMatchers: {},
        nativePluginIds: nativeProjection.pluginIds,
      };
    }

    const endpoint = await this.#server.start();
    const shim = await deployAntigravityHookShim(this.profileDir, {
      bearerToken: endpoint.token,
      endpointUrl: endpoint.url,
      requestTimeoutMs: (ANTIGRAVITY_HOOK_BRIDGE_HOOK_TIMEOUT_SECONDS + 5) * 1000,
    });
    const group: AntigravityHookGroup = {
      enabled: true,
      ...(bridgeMatchers.PreToolUse
        ? {
            PreToolUse: [
              {
                hooks: [
                  {
                    command: buildAntigravityHookShimCommand({
                      eventName: "PreToolUse",
                      execPath,
                      platform,
                      scriptPath: shim.scriptPath,
                    }),
                    timeout: ANTIGRAVITY_HOOK_BRIDGE_HOOK_TIMEOUT_SECONDS,
                    type: "command",
                  },
                ],
                matcher: bridgeMatchers.PreToolUse,
              },
            ],
          }
        : {}),
      ...(bridgeMatchers.PostToolUse
        ? {
            PostToolUse: [
              {
                hooks: [
                  {
                    command: buildAntigravityHookShimCommand({
                      eventName: "PostToolUse",
                      execPath,
                      platform,
                      scriptPath: shim.scriptPath,
                    }),
                    timeout: ANTIGRAVITY_HOOK_BRIDGE_HOOK_TIMEOUT_SECONDS,
                    type: "command",
                  },
                ],
                matcher: bridgeMatchers.PostToolUse,
              },
            ],
          }
        : {}),
    };
    await this.#composer.setGroup(ANTIGRAVITY_HOOK_BRIDGE_GROUP_NAME, group);
    this.#logger?.debug?.("Antigravity hook bridge projected targeted matchers", {
      event: "antigravity.hook_bridge.projected",
      module: "adapters.antigravity",
      preToolUseMatcher: bridgeMatchers.PreToolUse,
      postToolUseMatcher: bridgeMatchers.PostToolUse,
      workingDirectory,
    });
    return {
      bridgeMatchers,
      bridgeUrl: endpoint.url,
      nativePluginIds: nativeProjection.pluginIds,
      shimPath: shim.scriptPath,
    };
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    await this.#server.close();
  }

  #planBridgeMatchers(snapshot: AntigravityHooksSyncSnapshot): {
    PreToolUse?: string;
    PostToolUse?: string;
  } {
    const configuredDescriptors = collectConfiguredMatcherDescriptors(snapshot);
    const preToolUseMatchers = collectMatcherDescriptorsForEvents(
      snapshot,
      configuredDescriptors,
      ["PreToolUse"],
    );
    const postToolUseMatchers = collectMatcherDescriptorsForEvents(
      snapshot,
      configuredDescriptors,
      ["PostToolUse", "PostToolUseFailure"],
    );
    const preMatcher = renderMatcherForAntigravityTools(preToolUseMatchers);
    const postMatcher = renderMatcherForAntigravityTools(postToolUseMatchers);
    return {
      ...(preMatcher ? { PreToolUse: preMatcher } : {}),
      ...(postMatcher ? { PostToolUse: postMatcher } : {}),
    };
  }

  async #planNativePluginHooks(
    plugins: readonly PluginMetadata[],
    platform: NodeJS.Platform,
  ): Promise<{ group?: AntigravityHookGroup; pluginIds: string[] }> {
    const merged: AntigravityHookGroup = { enabled: true };
    let eventCount = 0;
    const pluginIds: string[] = [];
    const sorted = [...plugins].sort((left, right) => left.id.localeCompare(right.id));
    for (const plugin of sorted) {
      if (!isTrustedEnabledPlugin(plugin)) continue;
      const projected = await readNativePluginHooksGroup(plugin, platform);
      if (!projected) continue;
      let pluginEventCount = 0;
      for (const [eventName, entries] of Object.entries(projected)) {
        if (eventName === "enabled" || !Array.isArray(entries) || entries.length === 0) continue;
        const existing = Array.isArray(merged[eventName]) ? (merged[eventName] as unknown[]) : [];
        merged[eventName] = [...existing, ...entries];
        pluginEventCount += entries.length;
      }
      if (pluginEventCount > 0) {
        pluginIds.push(plugin.id);
        eventCount += pluginEventCount;
      }
    }
    return eventCount > 0 ? { group: merged, pluginIds } : { pluginIds: [] };
  }
}

function isTrustedEnabledPlugin(plugin: PluginMetadata): boolean {
  if (!plugin.enabled) return false;
  if (plugin.workspaceTrust && plugin.workspaceTrust.state !== "trusted") return false;
  return Boolean(plugin.rootPath);
}

function collectConfiguredMatcherDescriptors(
  snapshot: AntigravityHooksSyncSnapshot,
): Partial<Record<HookEventName, MatcherDescriptor[]>> {
  const result: Partial<Record<HookEventName, MatcherDescriptor[]>> = {};
  const pluginHooks = snapshot.pluginHooks ?? {};
  const hasPluginHooks = Object.values(pluginHooks).some((matchers) => (matchers?.length ?? 0) > 0);
  const configuredActive = snapshot.config
    ? snapshot.config.enabled === true || hasPluginHooks
    : hasPluginHooks;
  if (configuredActive && snapshot.config) {
    for (const [eventName, matchers] of Object.entries(snapshot.config.events)) {
      if (!matchers || !isBridgeSourceEvent(eventName)) continue;
      const descriptors = matchers
        .filter((matcherConfig) => activeHooksInMatcher(matcherConfig).length > 0)
        .map((matcherConfig) => descriptorForMatcher(matcherConfig.matcher));
      if (descriptors.length > 0) {
        (result[eventName as HookEventName] ??= []).push(...descriptors);
      }
    }
  }
  for (const [eventName, matchers] of Object.entries(pluginHooks)) {
    if (!matchers || !isBridgeSourceEvent(eventName)) continue;
    const descriptors = matchers
      .filter((matcherConfig) => activeHooksInMatcher(matcherConfig).length > 0)
      .map((matcherConfig) => descriptorForMatcher(matcherConfig.matcher));
    if (descriptors.length > 0) {
      (result[eventName as HookEventName] ??= []).push(...descriptors);
    }
  }
  return result;
}

function activeHooksInMatcher(matcherConfig: HookMatcherConfig): unknown[] {
  return (matcherConfig.hooks ?? []).filter((hook) => hook.enabled !== false);
}

function descriptorForMatcher(matcherRaw: string | undefined): MatcherDescriptor {
  const matcher = matcherRaw?.trim();
  const explicitWildcard = matcher === "*";
  return {
    ...(matcher ? { matcher } : {}),
    explicitWildcard,
  };
}

function isBridgeSourceEvent(eventName: string): boolean {
  return eventName === "PreToolUse" || eventName === "PostToolUse" || eventName === "PostToolUseFailure";
}

function collectMatcherDescriptorsForEvents(
  snapshot: AntigravityHooksSyncSnapshot,
  configuredDescriptors: Partial<Record<HookEventName, MatcherDescriptor[]>>,
  eventNames: readonly HookEventName[],
): MatcherDescriptor[] {
  const descriptors: MatcherDescriptor[] = [];
  for (const eventName of eventNames) {
    descriptors.push(...(configuredDescriptors[eventName] ?? []));
  }
  const workspaceHooks = snapshot.workspaceHookSnapshot?.hooks ?? [];
  const isRunnable = snapshot.isWorkspaceHookRunnable;
  for (const entry of workspaceHooks) {
    if (!eventNames.includes(entry.event as HookEventName)) continue;
    if (!entry.configuredEnabled) continue;
    if (!isRunnable || !isRunnable(entry)) continue;
    descriptors.push({
      ...(entry.matcher ? { matcher: entry.matcher } : {}),
      explicitWildcard: entry.matcher === "*",
    });
  }
  return descriptors;
}

function renderMatcherForAntigravityTools(
  descriptors: readonly MatcherDescriptor[],
): string | undefined {
  if (descriptors.length === 0) return undefined;
  if (descriptors.some((descriptor) => descriptor.explicitWildcard)) return "*";
  const matched = new Set<string>();
  for (const descriptor of descriptors) {
    const matcher = descriptor.matcher?.trim();
    if (!matcher) {
      for (const mapping of ANTIGRAVITY_BRIDGED_TOOL_MAPPINGS) {
        matched.add(mapping.antigravity);
      }
      continue;
    }
    for (const mapping of ANTIGRAVITY_BRIDGED_TOOL_MAPPINGS) {
      if (hookMatcherMatchesValue(mapping.zcode, matcher)) {
        matched.add(mapping.antigravity);
      }
    }
  }
  const ordered = ANTIGRAVITY_BRIDGED_TOOL_MAPPINGS.map((mapping) => mapping.antigravity).filter(
    (antigravityName) => matched.has(antigravityName),
  );
  return ordered.length > 0 ? ordered.join("|") : undefined;
}

async function readNativePluginHooksGroup(
  plugin: PluginMetadata,
  platform: NodeJS.Platform,
): Promise<AntigravityHookGroup | undefined> {
  const hooksPath = join(plugin.rootPath, "hooks.json");
  let text: string;
  try {
    text = await readFile(hooksPath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  const record = asRecord(parsed);
  if (!record) return undefined;
  if (isPortableAgentPluginsHooks(record)) {
    return projectPortablePluginHooks(plugin, record, platform);
  }
  if (looksLikeNativeAntigravityPluginHooks(record)) {
    return projectNativeAntigravityPluginHooks(plugin, record, platform);
  }
  return undefined;
}

function isPortableAgentPluginsHooks(record: Record<string, unknown>): boolean {
  if (record.$schema === AGENT_PLUGINS_1_1_0_HOOKS_SCHEMA) {
    return isRecord(record.hooks);
  }
  if (!isRecord(record.hooks)) return false;
  const hooksRoot = record.hooks;
  const keys = Object.keys(hooksRoot);
  return (
    keys.length > 0 &&
    keys.every((key) => PORTABLE_HOOK_EVENTS.has(key)) &&
    keys.some((key) => Array.isArray(hooksRoot[key]))
  );
}

function looksLikeNativeAntigravityPluginHooks(record: Record<string, unknown>): boolean {
  const values = Object.values(record);
  if (values.length === 0) return false;
  return values.some((value) => {
    const group = asRecord(value);
    if (!group) return false;
    return Object.keys(group).some(
      (key) =>
        key === "enabled" ||
        (ANTIGRAVITY_TOOL_HOOK_EVENTS as readonly string[]).includes(key) ||
        (ANTIGRAVITY_FLAT_HOOK_EVENTS as readonly string[]).includes(key),
    );
  });
}

function projectNativeAntigravityPluginHooks(
  plugin: PluginMetadata,
  record: Record<string, unknown>,
  platform: NodeJS.Platform,
): AntigravityHookGroup {
  const groups: Record<string, unknown>[] = [];
  const eventKeys = new Set<string>([
    ...ANTIGRAVITY_TOOL_HOOK_EVENTS,
    ...ANTIGRAVITY_FLAT_HOOK_EVENTS,
    "enabled",
  ]);
  if (Object.keys(record).some((key) => eventKeys.has(key))) {
    groups.push(record);
  } else {
    for (const value of Object.values(record)) {
      const group = asRecord(value);
      if (group) groups.push(group);
    }
  }
  const result: AntigravityHookGroup = { enabled: true };
  for (const group of groups) {
    if (group.enabled === false) continue;
    for (const eventName of ANTIGRAVITY_TOOL_HOOK_EVENTS) {
      const entries = Array.isArray(group[eventName]) ? group[eventName] : [];
      const projected = entries.flatMap((entry) =>
        projectNativeToolMatcherEntry(entry, plugin, platform),
      );
      if (projected.length > 0) {
        const existing = Array.isArray(result[eventName]) ? (result[eventName] as unknown[]) : [];
        result[eventName] = [...existing, ...projected];
      }
    }
    for (const eventName of ANTIGRAVITY_FLAT_HOOK_EVENTS) {
      const handlers = Array.isArray(group[eventName]) ? group[eventName] : [];
      const projected = handlers.flatMap((handler) =>
        projectNativeFlatHandler(handler, plugin, platform),
      );
      if (projected.length > 0) {
        const existing = Array.isArray(result[eventName]) ? (result[eventName] as unknown[]) : [];
        result[eventName] = [...existing, ...projected];
      }
    }
  }
  return result;
}

function projectNativeToolMatcherEntry(
  value: unknown,
  plugin: PluginMetadata,
  platform: NodeJS.Platform,
): unknown[] {
  const entry = asRecord(value);
  if (!entry) return [];
  const hooks = Array.isArray(entry.hooks) ? entry.hooks : [];
  const projectedHooks = hooks.flatMap((hook) => projectNativeFlatHandler(hook, plugin, platform));
  if (projectedHooks.length === 0) return [];
  const matcher = typeof entry.matcher === "string" ? entry.matcher : undefined;
  return [
    {
      ...(matcher !== undefined ? { matcher } : {}),
      hooks: projectedHooks,
    },
  ];
}

function projectNativeFlatHandler(
  value: unknown,
  plugin: PluginMetadata,
  platform: NodeJS.Platform,
): unknown[] {
  const handler = asRecord(value);
  if (!handler || typeof handler.command !== "string" || !handler.command.trim()) return [];
  if (handler.enabled === false) return [];
  const command = prefixWorkingDirectoryCommand(handler.command, plugin.rootPath, platform);
  const projected: Record<string, unknown> = {
    command,
    type: typeof handler.type === "string" ? handler.type : "command",
  };
  if (typeof handler.timeout === "number") projected.timeout = handler.timeout;
  if (typeof handler.statusMessage === "string") projected.statusMessage = handler.statusMessage;
  return [projected];
}

function projectPortablePluginHooks(
  plugin: PluginMetadata,
  record: Record<string, unknown>,
  platform: NodeJS.Platform,
): AntigravityHookGroup {
  const hooksRoot = asRecord(record.hooks) ?? {};
  const result: AntigravityHookGroup = { enabled: true };
  for (const [eventName, rawHandlers] of Object.entries(hooksRoot)) {
    if (!PORTABLE_HOOK_EVENTS.has(eventName) || !Array.isArray(rawHandlers)) continue;
    const handlers = rawHandlers.flatMap((handler) =>
      toPortableHandlerCommand(handler, plugin, platform),
    );
    if (handlers.length === 0) continue;
    if (eventName === "PreToolUse" || eventName === "PostToolUse") {
      result[eventName] = [
        {
          hooks: handlers,
          matcher: ".*",
        },
      ];
    } else {
      result[eventName] = handlers;
    }
  }
  return result;
}

function toPortableHandlerCommand(
  value: unknown,
  plugin: PluginMetadata,
  platform: NodeJS.Platform,
): unknown[] {
  const handler = asRecord(value);
  if (!handler || typeof handler.command !== "string" || !handler.command.trim()) return [];
  const args = Array.isArray(handler.args)
    ? handler.args.filter((arg): arg is string => typeof arg === "string")
    : [];
  const expand = (text: string) =>
    text
      .replaceAll("${PLUGIN_ROOT}", plugin.rootPath)
      .replaceAll("${PLUGIN_DATA}", plugin.dataPath);
  let command = expand(handler.command.trim());
  if (command.startsWith("./") || command.startsWith(".\\")) {
    command = resolve(plugin.rootPath, command);
  }
  const tokens = [command, ...args.map(expand)];
  const commandLine = tokens.map((token) => quoteShellToken(token, platform)).join(" ");
  const prefixed = prefixWorkingDirectoryCommand(
    commandLine,
    plugin.rootPath,
    platform,
    {
      PLUGIN_DATA: plugin.dataPath,
      PLUGIN_ROOT: plugin.rootPath,
    },
  );
  return [
    {
      command: prefixed,
      timeout: 30,
      type: "command",
    },
  ];
}

function prefixWorkingDirectoryCommand(
  command: string,
  cwd: string,
  platform: NodeJS.Platform,
  env?: Readonly<Record<string, string>>,
): string {
  if (platform === "win32") {
    const envPrefix = env
      ? Object.entries(env)
          .map(([key, value]) => `set "${key}=${escapeWindowsShellText(value)}" && `)
          .join("")
      : "";
    return `cd /d "${escapeWindowsShellText(cwd)}" && ${envPrefix}${command}`;
  }
  const envPrefix = env
    ? Object.entries(env)
        .map(([key, value]) => `${key}=${quotePosixShellArg(value)} `)
        .join("")
    : "";
  return `cd ${quotePosixShellArg(cwd)} && ${envPrefix}${command}`;
}

function quoteShellToken(token: string, platform: NodeJS.Platform): string {
  if (platform === "win32") {
    if (/^[A-Za-z0-9_./:=@%+-]+$/u.test(token)) return token;
    return `"${escapeWindowsShellText(token)}"`;
  }
  if (/^[A-Za-z0-9_./:=@%+-]+$/u.test(token)) return token;
  return quotePosixShellArg(token);
}

function quotePosixShellArg(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function escapeWindowsShellText(value: string): string {
  return value.replaceAll('"', "");
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return asRecord(value) !== undefined;
}
