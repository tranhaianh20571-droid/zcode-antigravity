import {
  DEFAULT_GOVERNANCE_MODE,
  DEFAULT_NEW_SESSION_PERMISSION_MODE,
  zcodeWorkspaceUpdateExecutionPreferencesParamsSchema,
} from "@zcode/shared";
import { parseParams, type ZCodeProtocolAgentServerContext } from "./server-types.js";

/**
 * 执行权限策略（Build / Guarded / YOLO）与新会话默认入口模式由 Settings 统一管理。
 * Host 经此方法把最新偏好同步到已连接的 CLI 进程：执行权限策略立即应用到活跃会话
 *（下一次工具判定/Worker 派发实时生效），新会话默认入口模式只影响之后新建的会话。
 */
export async function updateExecutionPreferences(
  context: ZCodeProtocolAgentServerContext,
  rawParams: unknown,
) {
  const params = parseParams(zcodeWorkspaceUpdateExecutionPreferencesParamsSchema, rawParams);
  const permissionMode =
    params.preferences.defaultPermissionMode ??
    context.appRuntimePreferences.defaultPermissionMode ??
    DEFAULT_NEW_SESSION_PERMISSION_MODE;
  const governanceMode =
    params.preferences.defaultGovernanceMode ??
    context.appRuntimePreferences.defaultGovernanceMode ??
    DEFAULT_GOVERNANCE_MODE;
  context.appRuntimePreferences.defaultPermissionMode = permissionMode;
  context.appRuntimePreferences.defaultGovernanceMode = governanceMode;

  let updatedSessionCount = 0;
  for (const record of context.sessions.values()) {
    try {
      const currentMode = record.app.getMode();
      // 执行策略与入口治理模式彼此独立：同步执行策略时必须显式带上会话当前 governanceMode，
      // 否则 resolveExecutionState 会把只看 mode 的更新回落为 native，清空活跃 Intent 会话及其租约。
      const currentGovernanceMode =
        record.app.runtime.getGovernanceMode?.() ??
        (record.app.runtime.getPlanEnabled?.() ? "intent" : "native");
      // 仅当会话当前执行权限策略与最新 Settings 不同才同步；用户已显式切换为其它策略时也以 Settings 为准
      //（输入框已不再提供三档切换，Settings 是唯一入口）。
      if (currentMode !== permissionMode) {
        await record.app.runtime.setExecutionState(
          { mode: permissionMode, governanceMode: currentGovernanceMode },
          record.traceContext,
        );
      }
      record.defaultPermissionMode = permissionMode;
      updatedSessionCount += 1;
    } catch (error) {
      context.logger?.warn("Execution preference sync failed for session", {
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "zcode_protocol.execution_preferences.session_sync_failed",
        module: "bootstrap.zcode_protocol",
        sessionId: record.app.sessionId,
      });
    }
  }

  return {
    workspace: params.workspace,
    defaultPermissionMode: permissionMode,
    defaultGovernanceMode: governanceMode,
    updatedSessionCount,
  };
}

