import type { SessionModePort } from "./deps.js";
import type { AgentRuntimeInternal } from "./internal.js";
import {
  addRuntimeIntentApprovedDocPaths,
  applyRuntimeExecutionState,
  clearRuntimeIntentApprovedDocPaths,
  getRuntimeIntentApprovedDocPaths,
  grantRuntimeIntentCommandRun,
  grantRuntimeIntentWorkerDispatch,
  isRuntimeIntentCommandRunAuthorized,
  isRuntimeIntentWorkerDispatchAuthorized,
  readRuntimeExecutionState,
} from "./execution-state.js";

export function createRuntimeSessionModePort(runtime: AgentRuntimeInternal): SessionModePort {
  return {
    supportsPermissionFullAccess: () => Boolean(runtime.sessionStore?.commitPermissionFullAccess),
    getMode: () => runtime.config.mode ?? "build",
    getPrePlanMode: () => undefined,
    isPlanEnabled: () => readRuntimeExecutionState(runtime).planEnabled,
    getGovernanceMode: () => readRuntimeExecutionState(runtime).governanceMode,
    isIntentCommandRunAuthorized: () => isRuntimeIntentCommandRunAuthorized(runtime),
    grantIntentCommandRun() {
      grantRuntimeIntentCommandRun(runtime);
    },
    isIntentWorkerDispatchAuthorized: () => isRuntimeIntentWorkerDispatchAuthorized(runtime),
    grantIntentWorkerDispatch() {
      grantRuntimeIntentWorkerDispatch(runtime);
    },
    getIntentApprovedDocPaths: () => getRuntimeIntentApprovedDocPaths(runtime),
    addIntentApprovedDocPaths(keys) {
      addRuntimeIntentApprovedDocPaths(runtime, keys);
    },
    clearIntentApprovedDocPaths() {
      clearRuntimeIntentApprovedDocPaths(runtime);
    },
    async enterPlanMode(_input) {
      // EnterPlanMode 已退役：保持当前状态不变，返回稳定结果供历史调用方兼容。
      const previous = readRuntimeExecutionState(runtime);
      return {
        ...previous,
        previousMode: previous.mode,
        previousPlanEnabled: previous.planEnabled,
      };
    },
    async exitPlanMode(_input) {
      // 通用审阅卡片不再绑定 Plan 状态：Native 模式下为幂等兼容转换，Intent 模式下保持 Intent。
      const previous = readRuntimeExecutionState(runtime);
      if (previous.governanceMode === "intent") {
        return {
          ...previous,
          previousMode: previous.mode,
          previousPlanEnabled: previous.planEnabled,
        };
      }
      if (!previous.planEnabled) {
        return { ...previous, previousMode: previous.mode, previousPlanEnabled: false };
      }
      const next = await applyRuntimeExecutionState(
        runtime,
        { governanceMode: "native", planEnabled: false },
        { ..._input, source: "tool" },
      );
      return { ...next, previousMode: previous.mode, previousPlanEnabled: true };
    },
  };
}
