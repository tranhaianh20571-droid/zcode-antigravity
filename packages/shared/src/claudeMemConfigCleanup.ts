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

const CLAUDE_MEM_DIRECTORY_NAME = "claude-mem";
// 已知 claude-mem 可执行脚本；仅凭裸 hook-runner.js 不能判定归属（其他插件也会用）。
const CLAUDE_MEM_SCRIPT_BASENAMES: ReadonlySet<string> = new Set([
  "hook-runner.js",
  "worker-service.cjs",
  "mcp-server.js",
  "mcp-server.cjs",
]);
const COMMAND_TOKEN_PATTERN = /"([^"]*)"|'([^']*)'|([^\s"']+)/gu;

function tokenizeCommandText(text: string): string[] {
  const tokens: string[] = [];
  for (const match of text.matchAll(COMMAND_TOKEN_PATTERN)) {
    const token = match[1] ?? match[2] ?? match[3];
    if (token?.trim()) tokens.push(token.trim());
  }
  return tokens;
}

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  return trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
    ? trimmed.slice(1, -1).trim()
    : trimmed;
}

function collectCommandTokens(record: JsonRecord): string[] {
  const tokens: string[] = [];
  const pushArrayItems = (values: readonly unknown[]) => {
    for (const item of values) {
      if (typeof item !== "string") continue;
      const token = stripQuotes(item);
      if (token) tokens.push(token);
    }
  };
  if (typeof record.command === "string") tokens.push(...tokenizeCommandText(record.command));
  else if (Array.isArray(record.command)) pushArrayItems(record.command);
  if (Array.isArray(record.args)) pushArrayItems(record.args);
  else if (typeof record.args === "string") tokens.push(...tokenizeCommandText(record.args));
  return tokens;
}

/**
 * 修复原因：旧实现把 command+args 拼成整段文本后分别搜索目录名和脚本名，
 * 会把 `node /x/hook-runner.js --data ~/.zcode/claude-mem/` 这类无关命令误删。
 * 归属判定必须落在同一个路径 token 上：该 token 位于 claude-mem 包/插件目录下，
 * 且 basename 是四个已知脚本之一。
 */
function isClaudeMemOwnedScriptPathToken(rawToken: string): boolean {
  const token = stripQuotes(rawToken);
  if (!token) return false;
  const segments = token.split(/[\\/]+/u).filter(Boolean);
  if (segments.length < 2) return false;
  const basename = segments.at(-1)?.toLowerCase();
  if (!basename || !CLAUDE_MEM_SCRIPT_BASENAMES.has(basename)) return false;
  return segments
    .slice(0, -1)
    .some((segment) => segment.toLowerCase() === CLAUDE_MEM_DIRECTORY_NAME);
}

function isClaudeMemOwnedEntry(value: unknown): boolean {
  const record = asRecord(value);
  if (!record) return false;
  if (record.zcodeClaudeMem === true) return true;
  return collectCommandTokens(record).some((token) => isClaudeMemOwnedScriptPathToken(token));
}

/**
 * A hook / MCP entry is claude-mem-owned only when it carries the explicit
 * `zcodeClaudeMem: true` marker, or a single script path token lies under a
 * `claude-mem` package/plugin directory and ends in one of the known scripts.
 */
const isClaudeMemHookObject = isClaudeMemOwnedEntry;
const isClaudeMemMcpServerEntry = isClaudeMemOwnedEntry;

/** Hook entries share the same ownership predicate as MCP server definitions. */
export { isClaudeMemHookObject, isClaudeMemMcpServerEntry };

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
