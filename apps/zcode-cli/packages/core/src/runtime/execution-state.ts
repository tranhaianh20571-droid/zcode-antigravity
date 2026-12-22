import { resolveExecutionState, type ExecutionState, type GovernanceMode } from "@zcode/shared";
import {
  SESSION_ENTRY_EXECUTION_STATE,
  SessionEventType,
  type TraceContext,
  type SessionId,
  type SessionEntryInfo,
} from "@zcode/contracts";
import type { AgentRuntimeInternal } from "./internal.js";
import {
  unpublishedPermissionGrants,
  recoverPendingPermissionGrant,
} from "./permission-grant-recovery.js";

export function readRuntimeExecutionState(runtime: AgentRuntimeInternal): ExecutionState & {
  governanceMode: GovernanceMode;
} {
  return resolveExecutionState(runtime.config);
}

export function getRuntimeGovernanceMode(runtime: AgentRuntimeInternal): GovernanceMode {
  return readRuntimeExecutionState(runtime).governanceMode;
}

export async function persistExecutionState(
  runtime: AgentRuntimeInternal,
  state = readRuntimeExecutionState(runtime),
): Promise<void> {
  if (!runtime.sessionPersisted || !runtime.sessionStore?.saveSessionEntry) return;
  await runtime.sessionStore.saveSessionEntry(buildExecutionStateEntry(runtime.sessionId, state));
}

export function buildExecutionStateEntry(
  sessionId: SessionId,
  state: { mode: ExecutionState["mode"]; planEnabled: boolean; governanceMode?: GovernanceMode },
): SessionEntryInfo {
  const timestamp = Date.now();
  return {
    id: `${sessionId}:runtime-execution-state`,
    sessionID: sessionId,
    type: SESSION_ENTRY_EXECUTION_STATE,
    touchSession: false,
    time: { created: timestamp, updated: timestamp },
    data: {
      mode: state.mode,
      planEnabled: state.governanceMode ? state.governanceMode === "intent" : state.planEnabled,
      ...(state.governanceMode ? { governanceMode: state.governanceMode } : {}),
    },
  };
}

/** 权限与入口治理模式是一个已消费状态；保存失败不发布成功快照，也不提前改内存。 */
export async function applyRuntimeExecutionState(
  runtime: AgentRuntimeInternal,
  input: { mode?: string; planEnabled?: boolean; governanceMode?: string },
  cause: { source: "command" | "tool"; toolCallId?: string; traceContext?: TraceContext },
): Promise<ReturnType<typeof resolveExecutionState>> {
  if (runtime.permissionFullAccessPending)
    throw new Error("Permission update is busy; retry mode change");
  if (unpublishedPermissionGrants.has(runtime)) await recoverPendingPermissionGrant(runtime);
  const previous = readRuntimeExecutionState(runtime);
  const next = resolveExecutionState(input, previous);
  if (
    next.mode === previous.mode &&
    next.governanceMode === previous.governanceMode &&
    next.planEnabled === previous.planEnabled
  )
    return next;
  if (next.governanceMode === "intent" && previous.governanceMode !== "intent") {
    const goal = await runtime.readSessionTargetForContext?.(
      cause.traceContext ?? runtime.rootTraceContext,
    );
    if (goal?.status === "active")
      throw new Error("Intent mode and Goal cannot be active at the same time.");
  }
  await persistExecutionState(runtime, next);
  runtime.config.mode = next.mode;
  runtime.config.planEnabled = next.planEnabled;
  runtime.config.governanceMode = next.governanceMode;
  if (previous.governanceMode !== next.governanceMode) {
    runtime.needsPlanModeExitReminder = next.governanceMode !== "intent";
    // 切回 Native 或取消时清空本 turn 意图租约（IntentGrant 仅限当前 turn 生命周期）。
    if (next.governanceMode !== "intent") clearRuntimeIntentGrants(runtime);
  }
  const trace = cause.traceContext ?? runtime.rootTraceContext;
  await runtime.appendEvent(
    runtime.createEvent(
      SessionEventType.SessionModeChanged,
      {
        ...next,
        previousMode: previous.mode,
        previousPlanEnabled: previous.planEnabled,
        previousGovernanceMode: previous.governanceMode,
        source: cause.source,
        ...(cause.toolCallId ? { toolCallId: cause.toolCallId } : {}),
      },
      trace,
    ),
    trace,
  );
  return next;
}

/** 清空本 turn 的意图级授权租约（turn 结束 / 切回 Native / 取消时调用）。 */
export function clearRuntimeIntentGrants(runtime: AgentRuntimeInternal): void {
  runtime.intentGrants = [];
}

/** 记录本 turn 意图租约（合并去重）。 */
export function grantRuntimeIntentScopes(
  runtime: AgentRuntimeInternal,
  scopes: readonly string[],
  options: { summary?: string; targetPaths?: readonly string[] } = {},
): void {
  const grants = (runtime.intentGrants ??= []);
  for (const scope of scopes) {
    if (
      scope !== "experiment_exec" &&
      scope !== "source_files" &&
      scope !== "worker_dispatch" &&
      scope !== "implementation"
    )
      continue;
    const existing = grants.find((grant) => grant.scope === scope);
    if (existing) {
      if (options.targetPaths?.length) {
        // 后续 allowIntent 批准同一 scope 的新目标时扩展已批准范围，而不是让新目标回到反复询问。
        const merged = existing.targetPaths?.length
          ? [...new Set([...existing.targetPaths, ...options.targetPaths])]
          : [...options.targetPaths];
        grants[grants.indexOf(existing)] = {
          ...existing,
          ...(existing.summary || !options.summary ? {} : { summary: options.summary }),
          targetPaths: merged,
        };
      }
      continue;
    }
    grants.push({
      scope,
      ...(options.summary ? { summary: options.summary } : {}),
      ...(options.targetPaths?.length ? { targetPaths: [...options.targetPaths] } : {}),
    });
  }
}
