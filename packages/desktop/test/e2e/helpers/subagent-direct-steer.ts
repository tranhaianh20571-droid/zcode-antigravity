import {
  TID_V4_COMPOSER_SEND,
  TID_V4_DIRECT_WORKER_STEER_BANNER,
  TID_V4_DIRECT_WORKER_STEER_CLEAR,
  TID_V4_DIRECT_WORKER_STEER_QUERY,
  TID_V4_DIRECT_WORKER_STEER_STATUS,
  TID_V4_DIRECT_WORKER_STEER_STOP_WHOLE,
  TID_V4_RUNNING_SUBAGENT_STEER,
  TID_V4_RUNNING_SUBAGENT_STEER_QUERY,
  TID_V4_RUNNING_SUBAGENT_STEER_STATE,
  TID_V4_RUNNING_SUBAGENT_STEER_STOP_WHOLE,
} from "@zcode/shared/test-ids";

export interface DirectSteerRunningSubagentControl {
  childSessionId: string;
  taskId: string;
  executionId: string;
  title: string;
  steerVisible: boolean;
  steerDisabled: boolean;
  steerSelected: boolean;
  steerState: string;
  steerStateKind: string | null;
  stopCancelStatus: string | null;
  stopVisible: boolean;
  stopWholeVisible: boolean;
  stopWholeDisabled: boolean;
  stopWholeText: string;
}

export function readDirectSteerSubagentControls(): Promise<DirectSteerRunningSubagentControl[]> {
  return browser.execute(
    (steerId, stateId, stopWholeId) => {
      const panel = document.querySelector<HTMLElement>('[data-status-capsule-content="activity"]');
      return Array.from(
        panel?.querySelectorAll<HTMLElement>('li[data-background-task-kind="agent"]') ?? [],
      ).map((row) => {
        const steer = row.querySelector<HTMLButtonElement>(`[data-testid="${steerId}"]`);
        const state = row.querySelector<HTMLElement>(`[data-testid="${stateId}"]`);
        const stop = row.querySelector<HTMLButtonElement>(
          '[data-testid="v4-running-subagent-stop"]',
        );
        const stopWhole = row.querySelector<HTMLButtonElement>(`[data-testid="${stopWholeId}"]`);
        return {
          childSessionId: row.dataset.childSessionId ?? "",
          taskId: row.dataset.subagentTaskId ?? "",
          executionId: row.dataset.subagentExecutionId ?? "",
          title: row.innerText,
          steerVisible: Boolean(steer?.checkVisibility()),
          steerDisabled: Boolean(steer?.disabled),
          steerSelected: steer?.getAttribute("aria-pressed") === "true",
          steerState: (state?.innerText ?? "").replace(/\s+/g, " ").trim(),
          steerStateKind: state?.dataset.steerStateKind ?? null,
          stopCancelStatus: state?.dataset.cancellationStatus ?? null,
          stopVisible: Boolean(stop?.checkVisibility()),
          stopWholeVisible: Boolean(stopWhole?.checkVisibility()),
          stopWholeDisabled: Boolean(stopWhole?.disabled),
          stopWholeText: (stopWhole?.innerText ?? "").replace(/\s+/g, " ").trim(),
        };
      });
    },
    TID_V4_RUNNING_SUBAGENT_STEER,
    TID_V4_RUNNING_SUBAGENT_STEER_STATE,
    TID_V4_RUNNING_SUBAGENT_STEER_STOP_WHOLE,
  );
}

export async function waitForDirectSteerSubagent(
  predicate: (row: DirectSteerRunningSubagentControl) => boolean,
  timeout = 90000,
  timeoutMsg = "没有出现符合条件的运行中 Worker 行",
): Promise<DirectSteerRunningSubagentControl> {
  let latest: DirectSteerRunningSubagentControl[] = [];
  try {
    await browser.waitUntil(
      async () => {
        latest = await readDirectSteerSubagentControls();
        return latest.some(predicate);
      },
      { timeout, timeoutMsg },
    );
  } catch (error) {
    throw new Error(`${timeoutMsg}; latest=${JSON.stringify(latest)}`, { cause: error });
  }
  return latest.find(predicate)!;
}

export async function clickDirectSteerSubagent(
  control: DirectSteerRunningSubagentControl,
): Promise<void> {
  const clicked = await browser.execute(
    (childSessionId, taskId, executionId, steerId) => {
      const row = Array.from(
        document.querySelectorAll<HTMLElement>('li[data-background-task-kind="agent"]'),
      ).find(
        (candidate) =>
          candidate.dataset.childSessionId === childSessionId &&
          candidate.dataset.subagentTaskId === taskId &&
          candidate.dataset.subagentExecutionId === executionId,
      );
      const button = row?.querySelector<HTMLButtonElement>(`[data-testid="${steerId}"]`);
      if (!button || button.disabled) return false;
      button.click();
      return true;
    },
    control.childSessionId,
    control.taskId,
    control.executionId,
    TID_V4_RUNNING_SUBAGENT_STEER,
  );
  if (!clicked) throw new Error(`直达纠偏选择按钮不可点击: ${JSON.stringify(control)}`);
}

export function readDirectWorkerSteerBanner(): Promise<{
  exists: boolean;
  text: string;
  status: string;
  targetTitle: string;
  targetAgentId: string;
  targetExecutionId: string;
  targetStale: boolean;
  clearVisible: boolean;
  queryVisible: boolean;
  queryDisabled: boolean;
  stopWholeVisible: boolean;
  stopWholeDisabled: boolean;
  stopWholeText: string;
  stateKind: string;
}> {
  return browser.execute(
    (bannerId, statusId, clearId, queryId, stopWholeId) => {
      const banner = document.querySelector<HTMLElement>(`[data-testid="${bannerId}"]`);
      const clear = banner?.querySelector<HTMLButtonElement>(`[data-testid="${clearId}"]`);
      const status = banner?.querySelector<HTMLElement>(`[data-testid="${statusId}"]`);
      const query = banner?.querySelector<HTMLButtonElement>(`[data-testid="${queryId}"]`);
      const stopWhole = banner?.querySelector<HTMLButtonElement>(`[data-testid="${stopWholeId}"]`);
      return {
        exists: Boolean(banner),
        text: (banner?.innerText ?? "").replace(/\s+/g, " ").trim(),
        status: (status?.innerText ?? "").replace(/\s+/g, " ").trim(),
        targetTitle: banner?.dataset.steerTargetTitle ?? "",
        targetAgentId: banner?.dataset.steerTargetAgentId ?? "",
        targetExecutionId: banner?.dataset.steerTargetExecutionId ?? "",
        targetStale: banner?.dataset.steerTargetStale === "true",
        clearVisible: Boolean(clear?.checkVisibility()),
        queryVisible: Boolean(query?.checkVisibility()),
        queryDisabled: Boolean(query?.disabled),
        stopWholeVisible: Boolean(stopWhole?.checkVisibility()),
        stopWholeDisabled: Boolean(stopWhole?.disabled),
        stopWholeText: (stopWhole?.innerText ?? "").replace(/\s+/g, " ").trim(),
        stateKind: status?.dataset.steerStateKind ?? banner?.dataset.steerStateKind ?? "",
      };
    },
    TID_V4_DIRECT_WORKER_STEER_BANNER,
    TID_V4_DIRECT_WORKER_STEER_STATUS,
    TID_V4_DIRECT_WORKER_STEER_CLEAR,
    TID_V4_DIRECT_WORKER_STEER_QUERY,
    TID_V4_DIRECT_WORKER_STEER_STOP_WHOLE,
  );
}

export async function waitForDirectWorkerSteerBanner(
  predicate: (banner: Awaited<ReturnType<typeof readDirectWorkerSteerBanner>>) => boolean,
  timeout = 30000,
  timeoutMsg = "Composer 直达纠偏横幅状态未达到预期",
) {
  let latest: Awaited<ReturnType<typeof readDirectWorkerSteerBanner>> | null = null;
  try {
    await browser.waitUntil(
      async () => {
        latest = await readDirectWorkerSteerBanner();
        return predicate(latest);
      },
      { timeout, timeoutMsg },
    );
  } catch (error) {
    throw new Error(`${timeoutMsg}; latest=${JSON.stringify(latest)}`, { cause: error });
  }
  return latest!;
}

export async function clickDirectWorkerSteerClear(): Promise<void> {
  const clicked = await browser.execute(
    (bannerId, clearId) => {
      const button = document
        .querySelector<HTMLElement>(`[data-testid="${bannerId}"]`)
        ?.querySelector<HTMLButtonElement>(`[data-testid="${clearId}"]`);
      if (!button || button.disabled) return false;
      button.click();
      return true;
    },
    TID_V4_DIRECT_WORKER_STEER_BANNER,
    TID_V4_DIRECT_WORKER_STEER_CLEAR,
  );
  if (!clicked) throw new Error("Composer 直达纠偏清除按钮不可点击");
}

/** 点击 Composer 横幅上按原 commandId 查询结果的手动入口（Worker 结束后仍可达）。 */
export async function clickDirectWorkerSteerQuery(): Promise<void> {
  const clicked = await browser.execute(
    (bannerId, queryId) => {
      const button = document
        .querySelector<HTMLElement>(`[data-testid="${bannerId}"]`)
        ?.querySelector<HTMLButtonElement>(`[data-testid="${queryId}"]`);
      if (!button || button.disabled) return false;
      button.click();
      return true;
    },
    TID_V4_DIRECT_WORKER_STEER_BANNER,
    TID_V4_DIRECT_WORKER_STEER_QUERY,
  );
  if (!clicked) throw new Error("Composer 直达纠偏查询按钮不可点击");
}

/** 点击运行中 Worker 行内取消未确认状态的「停止整个 Worker」按钮。 */
export async function clickDirectSteerStopWholeRow(
  taskId: string,
  executionId: string,
): Promise<void> {
  const clicked = await browser.execute(
    (expectedTaskId, expectedExecutionId, stopWholeId) => {
      const row = Array.from(
        document.querySelectorAll<HTMLElement>('li[data-background-task-kind="agent"]'),
      ).find(
        (candidate) =>
          candidate.dataset.subagentTaskId === expectedTaskId &&
          candidate.dataset.subagentExecutionId === expectedExecutionId,
      );
      const button = row?.querySelector<HTMLButtonElement>(`[data-testid="${stopWholeId}"]`);
      if (!button || button.disabled) return false;
      button.click();
      return true;
    },
    taskId,
    executionId,
    TID_V4_RUNNING_SUBAGENT_STEER_STOP_WHOLE,
  );
  if (!clicked) throw new Error(`Worker 行内「停止整个 Worker」按钮不可点击: ${executionId}`);
}

/** 点击 Composer 目标横幅上取消未确认状态的「停止整个 Worker」按钮。 */
export async function clickDirectWorkerSteerBannerStopWhole(): Promise<void> {
  const clicked = await browser.execute(
    (bannerId, stopWholeId) => {
      const button = document
        .querySelector<HTMLElement>(`[data-testid="${bannerId}"]`)
        ?.querySelector<HTMLButtonElement>(`[data-testid="${stopWholeId}"]`);
      if (!button || button.disabled) return false;
      button.click();
      return true;
    },
    TID_V4_DIRECT_WORKER_STEER_BANNER,
    TID_V4_DIRECT_WORKER_STEER_STOP_WHOLE,
  );
  if (!clicked) throw new Error("Composer 直达纠偏横幅「停止整个 Worker」按钮不可点击");
}

export interface DirectSteerFaultRecord {
  type: string;
  commandId: string;
  payload: Record<string, unknown>;
  intercepted: boolean;
}

export interface DirectSteerSyntheticAckPlan {
  ackStatus?: "accepted" | "rejected" | "stale" | "duplicate" | "noop" | "failed";
  resultStatus?:
    | "accepted"
    | "staleGeneration"
    | "noReceiver"
    | "completed"
    | "cancellationUnconfirmed"
    | "duplicate";
  delivery?: "steered" | "queued";
  reasonCode?: string;
  cancellation?: {
    toolCallId: string;
    status: "cancelled" | "completed" | "failed" | "unsupported" | "notRunning" | "unconfirmed";
    toolName?: string;
  };
}

/** 设置仅 E2E build 暴露的命令层故障注入计划（见 conversationTransportDelayE2E.ts）。 */
export async function setCommandFaultPlan(plan: {
  type?: string;
  delayMs?: number;
  dropAck?: boolean;
  holdAckThrow?: boolean;
  releaseAckThrow?: boolean;
  stripAckResult?: boolean;
  queryMissCount?: number;
  synthesizeAck?: DirectSteerSyntheticAckPlan;
  holdSend?: boolean;
  releaseSend?: boolean;
  recordCommands?: boolean;
}): Promise<void> {
  await browser.execute((nextPlan) => {
    (
      window as Window & {
        __zcodeCommandFaultE2E?: typeof nextPlan & {
          faultedCommandId?: string;
          consumed?: boolean;
          records?: DirectSteerFaultRecord[];
        };
      }
    ).__zcodeCommandFaultE2E = nextPlan;
  }, plan);
}

/** 放行 holdAckThrow 的迟到 ACK 丢失错误（真实发送已执行、查询已由测试先行完成）。 */
export async function releaseCommandFaultAckThrow(): Promise<void> {
  await browser.execute(() => {
    const plan = (
      window as Window & {
        __zcodeCommandFaultE2E?: { releaseAckThrow?: boolean };
      }
    ).__zcodeCommandFaultE2E;
    if (!plan) throw new Error("Missing command fault plan");
    plan.releaseAckThrow = true;
  });
}

/** 放行 holdSend 的真实发送（用于观察「正在停止…」等中间态后再真正下发命令）。 */
export async function releaseCommandFaultSend(): Promise<void> {
  await browser.execute(() => {
    const plan = (
      window as Window & {
        __zcodeCommandFaultE2E?: { releaseSend?: boolean };
      }
    ).__zcodeCommandFaultE2E;
    if (!plan) throw new Error("Missing command fault plan");
    plan.releaseSend = true;
  });
}

export async function clearCommandFaultPlan(): Promise<void> {
  await browser.execute(() => {
    delete (window as Window & { __zcodeCommandFaultE2E?: unknown }).__zcodeCommandFaultE2E;
  });
}

export async function readCommandFaultPlan(): Promise<{
  faultedCommandId?: string;
  consumed?: boolean;
  queryMissCount?: number;
} | null> {
  return browser.execute(() => {
    const plan = (
      window as Window & {
        __zcodeCommandFaultE2E?: {
          faultedCommandId?: string;
          consumed?: boolean;
          queryMissCount?: number;
        };
      }
    ).__zcodeCommandFaultE2E;
    return plan
      ? {
          ...(plan.faultedCommandId ? { faultedCommandId: plan.faultedCommandId } : {}),
          ...(plan.consumed === undefined ? {} : { consumed: plan.consumed }),
          ...(plan.queryMissCount === undefined ? {} : { queryMissCount: plan.queryMissCount }),
        }
      : null;
  });
}

/** 读取故障计划记录的匹配命令（type/commandId/payload/intercepted），用于断言目标代次与仅一次。 */
export function readCommandFaultRecords(): Promise<DirectSteerFaultRecord[]> {
  return browser.execute(() => {
    const plan = (
      window as Window & {
        __zcodeCommandFaultE2E?: { records?: DirectSteerFaultRecord[] };
      }
    ).__zcodeCommandFaultE2E;
    return plan?.records ? plan.records.map((record) => ({ ...record })) : [];
  });
}

export function hasDirectSteerStateAction(
  stateKind: string,
  action: "stopWhole" | "query",
): Promise<boolean> {
  const testId =
    action === "stopWhole"
      ? TID_V4_RUNNING_SUBAGENT_STEER_STOP_WHOLE
      : TID_V4_RUNNING_SUBAGENT_STEER_QUERY;
  return browser.execute(
    (expectedKind, targetTestId) => {
      const state = Array.from(
        document.querySelectorAll<HTMLElement>('[data-testid="v4-running-subagent-steer-state"]'),
      ).find((element) => element.dataset.steerStateKind === expectedKind);
      return Boolean(state?.querySelector<HTMLButtonElement>(`[data-testid="${targetTestId}"]`));
    },
    stateKind,
    testId,
  );
}

export function readLatestDirectSteerAck(): Promise<{
  type: string;
  status: string;
  reasonCode?: string;
  result?: {
    type?: string;
    status?: string;
    delivery?: string;
    agentId?: string;
    executionId?: string;
    cancellation?: { toolCallId?: string; status?: string; toolName?: string };
  };
} | null> {
  return browser.execute(() => {
    const entries =
      (
        window as Window & {
          __zcodeV4CommandAcksE2E?: Array<{
            type: string;
            status: string;
            reasonCode?: string;
            result?: {
              type?: string;
              status?: string;
              delivery?: string;
              agentId?: string;
              executionId?: string;
              cancellation?: { toolCallId?: string; status?: string; toolName?: string };
            };
          }>;
        }
      ).__zcodeV4CommandAcksE2E ?? [];
    return [...entries].reverse().find((entry) => entry.type === "steerWorker") ?? null;
  });
}

/** 统计 steerWorker 命令落定的 ACK 条数（含 transport-error），用于证明对账/结算没有二次发送。 */
export function countDirectSteerCommandAcks(): Promise<number> {
  return browser.execute(() => {
    const entries =
      (
        window as Window & {
          __zcodeV4CommandAcksE2E?: Array<{ type: string }>;
        }
      ).__zcodeV4CommandAcksE2E ?? [];
    return entries.filter((entry) => entry.type === "steerWorker").length;
  });
}

/** 读取最新 stopSubagent ACK 摘要（type/status/reasonCode），用于证明仅显式点击才停止。 */
export function readLatestStopSubagentAck(): Promise<{
  type: string;
  status: string;
  reasonCode?: string;
} | null> {
  return browser.execute(() => {
    const entries =
      (
        window as Window & {
          __zcodeV4CommandAcksE2E?: Array<{
            type: string;
            status: string;
            reasonCode?: string;
          }>;
        }
      ).__zcodeV4CommandAcksE2E ?? [];
    const entry = [...entries].reverse().find((candidate) => candidate.type === "stopSubagent");
    return entry
      ? {
          type: entry.type,
          status: entry.status,
          ...(entry.reasonCode ? { reasonCode: entry.reasonCode } : {}),
        }
      : null;
  });
}

/** 统计 stopSubagent 命令落定的 ACK 条数（含失败/transport-error）。 */
export function countStopSubagentCommandAcks(): Promise<number> {
  return browser.execute(() => {
    const entries =
      (
        window as Window & {
          __zcodeV4CommandAcksE2E?: Array<{ type: string }>;
        }
      ).__zcodeV4CommandAcksE2E ?? [];
    return entries.filter((entry) => entry.type === "stopSubagent").length;
  });
}

/** 等待直达纠偏提交结束且 Composer 恢复可发送（用于确认迟到失败后的结算/草稿保护已落定）。 */
export async function waitForDirectSteerComposerIdle(timeout = 15000): Promise<void> {
  await browser.waitUntil(
    async () =>
      browser.execute((sendId) => {
        const button = document.querySelector<HTMLButtonElement>(`[data-testid="${sendId}"]`);
        return Boolean(button && !button.disabled);
      }, TID_V4_COMPOSER_SEND),
    { timeout, timeoutMsg: "直达纠偏提交结束后 Composer 没有恢复可用" },
  );
}
