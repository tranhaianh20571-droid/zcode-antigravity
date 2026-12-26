import type { ModelToolSideEffectScope } from "@zcode/contracts";
import type {
  PermissionDocEditContext,
  PermissionWorkerDispatchContext,
} from "@zcode/shared/zcode-protocol-v4";
import type { PermissionToolCapability } from "../../permission/service.js";
import type { ToolEntry, ToolRuntimePermissionCapabilityContext } from "../types.js";
import type { ToolExecutorDeps } from "./types.js";

export function resolveRuntimePermissionCapability(
  entry: ToolEntry,
  input: unknown,
  context: ToolRuntimePermissionCapabilityContext,
): PermissionToolCapability {
  const runtimeCapability = entry.resolvePermissionCapability?.(input, context);
  // Intent 模式子代理派发/恢复分流：由 runtime 按目标 profile/agent 是否只读给出（Explore/只读 profile 免审批；
  // 可写执行层 Worker 走执行层派发确认）。Native 模式下权限层不消费该标记，保持原有免审批体验。
  const resolvedSubagent =
    context.governanceMode === "intent" &&
    (entry.metadata.name === "Agent" ||
      entry.metadata.name === "Task" ||
      entry.metadata.name === "SendMessage")
      ? context.resolveSubagentAction?.(input, entry.metadata.name)
      : undefined;
  const intentSubagentAction = resolvedSubagent?.action;
  const workerDispatch: PermissionWorkerDispatchContext | undefined =
    resolvedSubagent?.workerDispatch;
  const docEdit: PermissionDocEditContext | undefined = context.resolveDocEdit?.(
    input,
    entry.metadata.name,
  );
  return {
    ...entry.metadata,
    ...runtimeCapability,
    ...(intentSubagentAction ? { intentSubagentAction } : {}),
    ...(workerDispatch ? { workerDispatch } : {}),
    ...(docEdit ? { docEdit } : {}),
    // capability group is provenance, not a runtime/model-controlled override.
    permissionCapabilityGroup: entry.permissionCapabilityGroup,
    permission: {
      ...entry.permission,
      ...runtimeCapability?.permission,
    },
  };
}

/**
 * 一次调用**解析后**的副作用旗标，挂在 `ToolCallStarted` 上：与权限判定同一次解析，所以 Bash 的只读命令判定等运行时结论一并生效。
 * 订阅者（dynamic-workflow 的 driver）据它在 handler 动手之前判断这一笔是否会改写工作区。
 */
export function resolveToolCallCapabilityFlags(
  deps: ToolExecutorDeps,
  entry: ToolEntry,
  input: unknown,
): { readOnly?: boolean; sideEffectScope?: ModelToolSideEffectScope } {
  const capability = resolveRuntimePermissionCapability(
    entry,
    input,
    resolveRuntimePermissionContext(deps),
  );
  return { readOnly: capability.readOnly, sideEffectScope: capability.sideEffectScope };
}

export function resolveRuntimePermissionContext(
  deps: ToolExecutorDeps,
): ToolRuntimePermissionCapabilityContext {
  return {
    runtimeScope: deps.runtimeScope,
    governanceMode: deps.sessionModePort?.getGovernanceMode?.(),
    // 能力事件也必须使用实际 shell，否则经审批的 CMD 命令会被重新标成只读。
    bashShellSelection: deps.getBashShellSelection?.() ?? deps.bashShellSelection,
    workingDirectory: deps.getWorkingDirectory(),
    workspaceRoot: deps.getWorkspaceRoot(),
    ...(deps.resolveSubagentAction ? { resolveSubagentAction: deps.resolveSubagentAction } : {}),
    ...(deps.resolveDocEdit ? { resolveDocEdit: deps.resolveDocEdit } : {}),
    ...(deps.getGenUiOutputDirectory
      ? { genUiOutputDirectory: deps.getGenUiOutputDirectory() }
      : {}),
  };
}
