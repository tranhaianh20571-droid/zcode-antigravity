import type {
  CommandAck,
  CommandAckStatus,
  CommandEnvelope,
  CommandsQueryParams,
  CommandsQueryResult,
  SteerWorkerResultStatus,
} from "@zcode/shared/zcode-protocol-v4";
import { shouldExposeE2EStoreBridge } from "@/lib/e2eStoreBridge.js";

interface DelayPlan {
  commandMs: number;
  ackMs: number;
  consumed?: boolean;
  ackReleased?: boolean;
}

type WorkerToolCancellationStatus =
  | "cancelled"
  | "completed"
  | "failed"
  | "unsupported"
  | "notRunning"
  | "unconfirmed";

interface SyntheticSteerWorkerAckPlan {
  ackStatus?: CommandAckStatus;
  resultStatus?: SteerWorkerResultStatus;
  delivery?: "steered" | "queued";
  reasonCode?: string;
  cancellation?: {
    toolCallId: string;
    status: WorkerToolCancellationStatus;
    toolName?: string;
  };
}

interface CommandFaultRecord {
  type: string;
  commandId: string;
  payload: Record<string, unknown>;
  intercepted: boolean;
}

/**
 * 仅 E2E build 的公开命令层故障注入计划（由测试通过 window 注入，生产构建不暴露）。
 * - `type`：只对指定命令类型生效；
 * - `delayMs`：发送前延迟；
 * - `dropAck`：真实发送（CLI 已执行）后丢弃 ACK，模拟 ACK 丢失；
 * - `holdAckThrow`：丢弃 ACK 抛错前保持不抛，等待测试置 `releaseAckThrow=true` 放行
 *   （用于构造原命令查询先到 accepted、原发送迟到失败的真实时序，不靠固定延时猜状态）；
 * - `stripAckResult`：真实发送后保留传输层 ACK 但剥离业务结果，模拟无结果 ACK 弱信号；
 * - `queryMissCount`：对已丢弃 ACK/无结果 ACK 的原命令，前 N 次 commands/query 返回 unknown（模拟查询未命中）；
 * - `synthesizeAck`：在真实上行前截断命令并返回结构合法的合成 ACK（不调用 send()，CLI 不执行），
 *   用于在真实渲染组件上受控触发业务状态；仅 E2E build 生效；
 * - `holdSend`/`releaseSend`：真实发送前保持，测试显式放行后再调用 send()，用于观察「正在停止…」等中间态；
 * - `recordCommands`：把匹配命令的类型、commandId 与 payload 记入 `records`，供断言目标/代次/仅一次。
 */
interface CommandFaultPlan {
  type?: string;
  delayMs?: number;
  dropAck?: boolean;
  holdAckThrow?: boolean;
  releaseAckThrow?: boolean;
  stripAckResult?: boolean;
  queryMissCount?: number;
  faultedCommandId?: string;
  consumed?: boolean;
  synthesizeAck?: SyntheticSteerWorkerAckPlan;
  holdSend?: boolean;
  releaseSend?: boolean;
  recordCommands?: boolean;
  records?: CommandFaultRecord[];
}

type CommandFaultWindow = Window & { __zcodeCommandFaultE2E?: CommandFaultPlan };

function commandFaultPlan(): CommandFaultPlan | undefined {
  if (typeof window === "undefined" || !shouldExposeE2EStoreBridge()) return undefined;
  return (window as CommandFaultWindow).__zcodeCommandFaultE2E;
}

async function waitForAckThrowReleaseE2E(): Promise<void> {
  // 仅 E2E build：测试先完成原命令查询/草稿断言，再显式置 releaseAckThrow 放行迟到失败。
  while (commandFaultPlan()?.releaseAckThrow !== true) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

async function waitForSendReleaseE2E(): Promise<void> {
  // 仅 E2E build：测试先观察「正在停止…」等中间态，再显式置 releaseSend 放行真实发送。
  while (commandFaultPlan()?.releaseSend !== true) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

function recordFaultCommand(
  plan: CommandFaultPlan,
  envelope: CommandEnvelope,
  intercepted: boolean,
): void {
  const records = (plan.records ??= []);
  records.push({
    type: envelope.type,
    commandId: envelope.commandId,
    payload: JSON.parse(JSON.stringify(envelope.payload)) as Record<string, unknown>,
    intercepted,
  });
}

function buildSyntheticSteerWorkerAck(
  envelope: CommandEnvelope,
  spec: SyntheticSteerWorkerAckPlan,
): CommandAck {
  const payload = envelope.payload as {
    agentId?: string;
    executionId?: string;
  };
  const agentId = String(payload.agentId ?? "");
  const executionId = String(payload.executionId ?? "");
  const result =
    spec.resultStatus === undefined
      ? undefined
      : {
          type: "steerWorker" as const,
          status: spec.resultStatus,
          agentId,
          executionId,
          ...(spec.delivery === undefined ? {} : { delivery: spec.delivery }),
          ...(spec.reasonCode === undefined ? {} : { reasonCode: spec.reasonCode }),
          ...(spec.cancellation === undefined
            ? {}
            : {
                cancellation: {
                  toolCallId: spec.cancellation.toolCallId,
                  status: spec.cancellation.status,
                  ...(spec.cancellation.toolName === undefined
                    ? {}
                    : { toolName: spec.cancellation.toolName }),
                },
              }),
        };
  return {
    commandId: envelope.commandId,
    status: spec.ackStatus ?? (result ? "accepted" : "failed"),
    ...(spec.reasonCode && !result ? { reasonCode: spec.reasonCode } : {}),
    revisionAtDecision: 0,
    ...(result ? { result } : {}),
  };
}

/** 仅 E2E build 的公开传输 seam 故障注入；只延迟真实命令/ACK，不伪造事件。 */
export async function sendWithConversationDelayE2E(
  envelope: CommandEnvelope,
  send: () => Promise<CommandAck>,
): Promise<CommandAck> {
  const host =
    typeof window === "undefined"
      ? undefined
      : (window as Window & { __zcodeTransportDelayE2E?: DelayPlan });
  const plan =
    shouldExposeE2EStoreBridge() && envelope.ttft ? host?.__zcodeTransportDelayE2E : undefined;
  if (!plan || plan.consumed) return send();
  plan.consumed = true;
  const delay = (ms: number) =>
    new Promise<void>((resolve) =>
      setTimeout(resolve, Number.isFinite(ms) ? Math.min(10000, Math.max(0, ms)) : 0),
    );
  await delay(plan.commandMs);
  const ack = await send();
  await delay(plan.ackMs);
  plan.ackReleased = true;
  return ack;
}

/**
 * 仅 E2E build 的命令层故障注入：对匹配类型的命令可选延迟、记录、截断合成 ACK、
 * 发送前保持，或在真实发送后丢弃 ACK/剥离业务结果。
 * 合成 ACK 在真实上行前截断，不调用 send()，CLI 不会执行；丢弃 ACK 时 CLI 已完成执行
 * （CommandInbox 记录首次结果），renderer 只能按原 commandId 查询对账。
 */
export async function sendWithCommandFaultE2E(
  envelope: CommandEnvelope,
  send: () => Promise<CommandAck>,
): Promise<CommandAck> {
  const plan = commandFaultPlan();
  if (!plan || plan.consumed || (plan.type && plan.type !== envelope.type)) return send();
  plan.consumed = true;
  if (plan.recordCommands) recordFaultCommand(plan, envelope, plan.synthesizeAck !== undefined);
  if (plan.synthesizeAck) {
    // 受控合成回执：必须在真实上行前截断并记录，禁止调用 send() 让 CLI 实际投递。
    plan.faultedCommandId = envelope.commandId;
    return buildSyntheticSteerWorkerAck(envelope, plan.synthesizeAck);
  }
  const delayMs = Number.isFinite(plan.delayMs)
    ? Math.min(10000, Math.max(0, plan.delayMs ?? 0))
    : 0;
  if (delayMs > 0) {
    await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
  }
  if (plan.holdSend) await waitForSendReleaseE2E();
  const ack = await send();
  if (plan.dropAck) {
    plan.faultedCommandId = envelope.commandId;
    if (plan.holdAckThrow) await waitForAckThrowReleaseE2E();
    throw new Error("e2e.command.ackLost");
  }
  if (plan.stripAckResult) {
    plan.faultedCommandId = envelope.commandId;
    const { result: _result, ...stripped } = ack;
    return stripped;
  }
  return ack;
}

/**
 * 仅 E2E build：对被丢弃 ACK 的原命令，前 N 次查询返回 unknown（真实查询已执行，仅覆盖返回），
 * 之后返回 CLI 权威首次结果；其他命令查询不受影响。
 */
export async function queryWithCommandFaultE2E(
  params: CommandsQueryParams,
  query: () => Promise<CommandsQueryResult>,
): Promise<CommandsQueryResult> {
  const result = await query();
  const plan = commandFaultPlan();
  if (!plan || !plan.faultedCommandId || (plan.queryMissCount ?? 0) <= 0) return result;
  if (!params.commands.some((command) => command.commandId === plan.faultedCommandId)) {
    return result;
  }
  plan.queryMissCount = (plan.queryMissCount ?? 0) - 1;
  return {
    ...result,
    results: result.results.map((item) =>
      item.key.commandId === plan.faultedCommandId
        ? { ...item, result: "unknown" as const }
        : item,
    ),
  };
}
