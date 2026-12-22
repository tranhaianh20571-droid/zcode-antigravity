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
    // Native ↔ Intent 任意方向切换都清空本轮运行命令授权（execute-state 内存布尔，不跨轮）。
    clearRuntimeIntentCommandRun(runtime);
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

/** 本轮 Intent 主 Agent 是否已获得运行非只读命令的授权（单一布尔，仅内存）。 */
export function isRuntimeIntentCommandRunAuthorized(runtime: AgentRuntimeInternal): boolean {
  return runtime.intentCommandRunAuthorized === true;
}

/** 清空本轮运行命令授权（turn 结束 / 中止 / Native ↔ Intent 切换时调用）。 */
export function clearRuntimeIntentCommandRun(runtime: AgentRuntimeInternal): void {
  runtime.intentCommandRunAuthorized = false;
}

/** 用户批准「允许本轮运行命令」后写入授权；只在仍处于 Intent 模式时生效。 */
export function grantRuntimeIntentCommandRun(runtime: AgentRuntimeInternal): void {
  if (getRuntimeGovernanceMode(runtime) === "intent") {
    runtime.intentCommandRunAuthorized = true;
  }
}
