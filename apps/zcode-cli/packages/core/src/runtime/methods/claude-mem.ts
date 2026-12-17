import { CLAUDE_MEM_PLATFORM_SOURCE } from "@zcode/contracts/claude-mem";
import { CLAUDE_MEM_MEMORY_TOOL_NAMES } from "@zcode/contracts";
import {
  systemReminderAttachmentEntry,
  type RuntimeAttachmentEntry,
} from "../../agent/message-history.js";
import type { AgentRuntimeInternal } from "../internal.js";
import {
  isClaudeMemPromptRequested,
  resolveClaudeMemProjectName,
} from "../helpers/project-memory.js";
import { registerClaudeMemTools } from "../../tool/handlers/index.js";
import {
  resolveBuiltInToolAllowlist,
  resolveRuntimeDisallowedTools,
} from "../helpers/tool-allowlist.js";

export function claudeMemSessionId(runtime: AgentRuntimeInternal): string {
  return String(runtime.sessionId);
}

export function claudeMemProjectName(runtime: AgentRuntimeInternal): string {
  return resolveClaudeMemProjectName(runtime.config, runtime.workspaceRoot);
}

function unregisterClaudeMemTools(runtime: AgentRuntimeInternal): void {
  let removed = false;
  for (const name of CLAUDE_MEM_MEMORY_TOOL_NAMES) {
    if (!runtime.registry.has(name)) continue;
    runtime.registry.unregister(name);
    removed = true;
  }
  if (removed) runtime.invalidateToolCache();
}

/**
 * Resolve the claude-mem gate and prepare the startup snapshot:
 * prompt/timeline/tools are enabled only for main memory task types when the host
 * switched to claude-mem prompt mode AND the isolated settings file is enabled+configured.
 */
export async function initializeClaudeMemContext(
  runtime: AgentRuntimeInternal,
  snapshot: { readonly envInfo: { readonly gitBranch?: string } },
): Promise<void> {
  runtime.claudeMemEnabled = false;
  runtime.claudeMemTimeline = undefined;
  if (!isClaudeMemPromptRequested(runtime.config)) {
    unregisterClaudeMemTools(runtime);
    return;
  }
  let enabled = false;
  try {
    enabled = (await runtime.claudeMemClient.resolveSettings()).enabled;
  } catch {
    enabled = false;
  }
  if (!enabled) {
    unregisterClaudeMemTools(runtime);
    return;
  }
  runtime.claudeMemEnabled = true;
  registerClaudeMemTools(runtime.registry, {
    allowedTools: resolveBuiltInToolAllowlist(runtime.config),
    disallowedTools: resolveRuntimeDisallowedTools(runtime.config),
    silentDuplicateWarnings: true,
  });
  runtime.invalidateToolCache();
  const timeline = await runtime.claudeMemClient.getContextInject({
    project: claudeMemProjectName(runtime),
    cwd: runtime.workingDirectory,
    branch: snapshot.envInfo.gitBranch,
    sessionId: claudeMemSessionId(runtime),
    platformSource: CLAUDE_MEM_PLATFORM_SOURCE,
  });
  const trimmed = timeline?.trim();
  runtime.claudeMemTimeline = trimmed ? trimmed : undefined;
}

/**
 * Compaction re-read path: reset per-session smart-rule dedup and refresh the
 * `/api/context/inject` timeline snapshot. Returns undefined when claude-mem is not active.
 */
export async function refreshClaudeMemAfterCompaction(
  runtime: AgentRuntimeInternal,
  signal?: AbortSignal,
): Promise<string | null | undefined> {
  if (!runtime.claudeMemEnabled) return undefined;
  runtime.claudeMemClient.resetSession(claudeMemSessionId(runtime));
  const timeline = await runtime.claudeMemClient.getContextInject({
    project: claudeMemProjectName(runtime),
    cwd: runtime.workingDirectory,
    branch: runtime.contextSourceSnapshot?.envInfo.gitBranch ?? runtime.config.envInfo?.gitBranch,
    sessionId: claudeMemSessionId(runtime),
    platformSource: CLAUDE_MEM_PLATFORM_SOURCE,
    signal,
  });
  // Worker 暂时离线时保留启动时的时间线，不让一次失败把已宣告的记忆清空。
  return timeline ?? runtime.claudeMemTimeline ?? null;
}

/**
 * Smart rules: fetch matching rules (client enforces smart mode + 500ms timeout + per-session
 * dedup; file mode issues zero requests) and wrap them as a `<system-reminder>` user context.
 */
export async function fetchClaudeMemRulesEntry(
  runtime: AgentRuntimeInternal,
  prompt: string,
): Promise<RuntimeAttachmentEntry | undefined> {
  if (!runtime.claudeMemEnabled) return undefined;
  const sessionId = claudeMemSessionId(runtime);
  const files = runtime.claudeMemBridge.getPreviousTurnFiles(sessionId);
  const rules = await runtime.claudeMemClient.getSmartRules({
    sessionId,
    prompt,
    ...(files.length > 0 ? { files } : {}),
    cwd: runtime.workingDirectory,
    project: claudeMemProjectName(runtime),
    platformSource: CLAUDE_MEM_PLATFORM_SOURCE,
  });
  const trimmed = rules?.trim();
  if (!trimmed) return undefined;
  return systemReminderAttachmentEntry("claude_mem_rules", trimmed);
}
