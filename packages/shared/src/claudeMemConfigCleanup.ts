/**
 * Browser-safe pure predicates and JSON filters for cleaning legacy external
 * `claude-mem` hooks / MCP server entries. No fs or process access lives here:
 * the services cleanup and the CLI/Antigravity adapter sync both call these
 * functions so their ownership rules can never drift apart.
 */

import { CLAUDE_MEM_HOOK_GROUP_NAME } from "./claudeMem.js";

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
}

function collectCommandText(record: JsonRecord): string {
  const parts: string[] = [];
  if (typeof record.command === "string") parts.push(record.command);
  else if (Array.isArray(record.command)) {
    for (const item of record.command) if (typeof item === "string") parts.push(item);
  }
  if (Array.isArray(record.args)) {
    for (const item of record.args) if (typeof item === "string") parts.push(item);
  } else if (typeof record.args === "string") {
    parts.push(record.args);
  }
  return parts.join(" ");
}

// 路径里包含 claude-mem 包/插件目录（如 .../claude-mem/... 或 ...\claude-mem\...）。
const CLAUDE_MEM_PACKAGE_DIR_PATTERN = /(?:^|[\\/\s"'=])claude-mem[\\/]/iu;
// 已知 claude-mem 可执行脚本；仅凭裸 hook-runner.js 不能判定归属（其他插件也会用）。
const CLAUDE_MEM_SCRIPT_PATTERN =
  /(?:^|[\\/\s"'=])(?:hook-runner\.js|worker-service\.cjs|mcp-server\.js|mcp-server\.cjs)(?=$|[\s"';|&])/iu;

function hasClaudeMemOwnedCommand(record: JsonRecord): boolean {
  const text = collectCommandText(record);
  if (!text.trim()) return false;
  return CLAUDE_MEM_PACKAGE_DIR_PATTERN.test(text) && CLAUDE_MEM_SCRIPT_PATTERN.test(text);
}

/**
 * A hook entry is claude-mem-owned only when it carries the explicit
 * `zcodeClaudeMem: true` marker, or its command/args reference a `claude-mem`
 * package/plugin directory together with one of the known claude-mem scripts.
 */
export function isClaudeMemHookObject(value: unknown): boolean {
  const record = asRecord(value);
  if (!record) return false;
  if (record.zcodeClaudeMem === true) return true;
  return hasClaudeMemOwnedCommand(record);
}

/** Same narrowed ownership rule for an external MCP server definition. */
export function isClaudeMemMcpServerEntry(value: unknown): boolean {
  const record = asRecord(value);
  if (!record) return false;
  if (record.zcodeClaudeMem === true) return true;
  return hasClaudeMemOwnedCommand(record);
}

export function filterClaudeMemHookMatchers(list: readonly unknown[]): {
  readonly next: unknown[];
  readonly changed: boolean;
} {
  const next: unknown[] = [];
  let changed = false;
  for (const matcher of list) {
    const matcherRecord = asRecord(matcher);
    if (!matcherRecord) {
      next.push(matcher);
      continue;
    }
    if (
      matcherRecord.id === CLAUDE_MEM_HOOK_GROUP_NAME ||
      matcherRecord.name === CLAUDE_MEM_HOOK_GROUP_NAME
    ) {
      changed = true;
      continue;
    }
    if (!Array.isArray(matcherRecord.hooks)) {
      if (isClaudeMemHookObject(matcherRecord)) {
        changed = true;
      } else {
        next.push(matcher);
      }
      continue;
    }
    const nextHooks = matcherRecord.hooks.filter((hook) => !isClaudeMemHookObject(hook));
    if (nextHooks.length !== matcherRecord.hooks.length) changed = true;
    if (nextHooks.length === matcherRecord.hooks.length) {
      next.push(matcher);
    } else if (nextHooks.length > 0) {
      next.push({ ...matcherRecord, hooks: nextHooks });
    }
  }
  return { next, changed };
}

/** Mutates native `config.hooks.events`, removing claude-mem-owned entries. */
export function removeClaudeMemNativeHooksFromConfig(config: JsonRecord): boolean {
  const hooks = asRecord(config.hooks);
  const events = asRecord(hooks?.events);
  if (!hooks || !events) return false;
  let changed = false;
  for (const [eventName, matchersValue] of Object.entries(events)) {
    if (!Array.isArray(matchersValue)) continue;
    const { next, changed: eventChanged } = filterClaudeMemHookMatchers(matchersValue);
    if (!eventChanged) continue;
    changed = true;
    if (next.length === 0) delete events[eventName];
    else events[eventName] = next;
  }
  if (changed) {
    if (Object.keys(events).length === 0) delete hooks.events;
    if (Object.keys(hooks).length === 0) delete config.hooks;
  }
  return changed;
}

function removeMcpEntriesFromContainer(container: JsonRecord): boolean {
  const servers = asRecord(container.servers);
  if (!servers) return false;
  let changed = false;
  for (const [name, value] of Object.entries(servers)) {
    if (!isClaudeMemMcpServerEntry(value)) continue;
    delete servers[name];
    changed = true;
  }
  if (!changed) return false;
  if (Object.keys(servers).length === 0) delete container.servers;
  else container.servers = servers;
  return true;
}

/** Mutates native config (`mcp.servers` / legacy `mcpServers`), removing claude-mem entries. */
export function removeClaudeMemNativeMcpServersFromConfig(config: JsonRecord): boolean {
  let changed = false;
  const mcp = asRecord(config.mcp);
  if (mcp && removeMcpEntriesFromContainer(mcp)) {
    changed = true;
    if (Object.keys(mcp).length === 0) delete config.mcp;
    else config.mcp = mcp;
  }
  if (removeMcpEntriesFromContainer(config)) changed = true;
  return changed;
}

/** Mutates profile/Antigravity mcp JSON (`mcpServers` and `servers`), removing claude-mem entries. */
export function removeClaudeMemMcpServersFromMcpConfig(config: JsonRecord): boolean {
  let changed = false;
  for (const key of ["mcpServers", "servers"]) {
    const servers = asRecord(config[key]);
    if (!servers) continue;
    let keyChanged = false;
    for (const [name, value] of Object.entries(servers)) {
      if (!isClaudeMemMcpServerEntry(value)) continue;
      delete servers[name];
      keyChanged = true;
    }
    if (keyChanged) {
      changed = true;
      config[key] = servers;
    }
  }
  return changed;
}

/** Removes the legacy named `claude-mem` hook group key from profile JSON. */
export function removeClaudeMemHookGroupFromJson(groups: JsonRecord): boolean {
  if (!(CLAUDE_MEM_HOOK_GROUP_NAME in groups)) return false;
  delete groups[CLAUDE_MEM_HOOK_GROUP_NAME];
  return true;
}
