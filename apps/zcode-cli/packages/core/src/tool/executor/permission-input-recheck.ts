import { type CollaborationMode, type PermissionRuleset } from "@zcode/contracts";

import type { PermissionDecisionResult, PermissionContext } from "../../permission/service.js";
import type {
  ExecutableToolCall,
  ToolEntry,
  ToolRuntimePermissionCapabilityContext,
} from "../types.js";
import { resolveRuntimePermissionCapability } from "./permission-capability.js";
import type { ToolExecutorDeps } from "./types.js";

export interface PermissionHookInputRecheckResult {
  permissionDecision?: PermissionDecisionResult;
}

export function recheckPermissionHookModifiedInput(input: {
  deps: ToolExecutorDeps;
  entry: ToolEntry;
  mode: CollaborationMode;
  modifiedInput: unknown;
  projectRules: PermissionRuleset | null;
  toolCall: ExecutableToolCall;
  /** 与首次判权同一份上下文（mode、bashShellSelection、cwd 快照），由 executor 构造并透传。 */
  context: ToolRuntimePermissionCapabilityContext & {
    workingDirectory: string;
    workspaceRoot: string;
  };
}): PermissionHookInputRecheckResult {
  // 根因（2026-09-17 review）：此前在此重新构造只含 runtimeScope/cwd 的缩减上下文，丢掉 mode 与
  // bashShellSelection；一旦 guarded 复用重判路径，matcher 会静默失效。上下文只能有一个构造点。
  const { context: runtimePermissionContext } = input;
  // 合并修复：HEAD 移除原生 memory 时删除了 workspaceRoot 解构，而 calm-sailing-badger
  // 在下方 permissionContext 中用 workspaceRoot 复核实验目录/Gen UI 边界，这里补回解构。
  const { workingDirectory, workspaceRoot } = runtimePermissionContext;
  const permissionContext: PermissionContext = {
    input: input.modifiedInput,
    mode: input.mode,
    prePlanMode: input.deps.sessionModePort?.getPrePlanMode(),
    planEnabled: input.deps.sessionModePort?.isPlanEnabled?.(),
    governanceMode: input.deps.sessionModePort?.getGovernanceMode?.(),
    riskLevel: input.entry.metadata.riskLevel,
    toolName: input.toolCall.name,
    // 与首次判定同源：hook 改过 input 之后，草稿免确认与实验目录/Gen UI 边界仍要按同一个工作目录复核。
    workingDirectory,
    workspaceRoot,
    genUiOutputDirectory: input.deps.getGenUiOutputDirectory?.(),
    intentCommandRunAuthorized:
      input.deps.sessionModePort?.isIntentCommandRunAuthorized?.() ?? false,
    intentWorkerDispatchAuthorized:
      input.deps.sessionModePort?.isIntentWorkerDispatchAuthorized?.() ?? false,
    intentApprovedDocPaths: input.deps.sessionModePort?.getIntentApprovedDocPaths?.() ?? [],
    runtimeScope: runtimePermissionContext.runtimeScope,
    bashDialect: runtimePermissionContext.bashShellSelection?.dialect,
  };
  const rulePolicy = input.entry.resolvePermissionRulePolicy?.(
    input.modifiedInput,
    runtimePermissionContext,
  );
  const decision = input.deps.permissionService.checkPermission(
    permissionContext,
    resolveRuntimePermissionCapability(input.entry, input.modifiedInput, runtimePermissionContext),
    input.projectRules,
    rulePolicy,
  );

  if (decision.decision === "deny") {
    return {
      permissionDecision: decision,
    };
  }
  if (decision.decision !== "ask" || decision.ruleId !== "rule.project.ask") {
    return {};
  }

  // 仅返回旧模式需要保留的策略事实；请求登记/发布/终态全部由 executor 统一处理。
  return { permissionDecision: decision };
}
