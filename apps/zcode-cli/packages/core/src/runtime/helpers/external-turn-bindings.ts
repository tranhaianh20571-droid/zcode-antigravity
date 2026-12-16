import type { MessageId } from "@zcode/contracts";
import type { AgentRuntimeInternal } from "../internal.js";

/**
 * 编辑/重试、对话撤回、跨引擎压缩或签名损坏时，通知外部执行器作废其持久化的引擎会话绑定。
 * 外部执行器没有实现该能力或未配置时为空操作；作废失败只记录告警，不阻断 Core 自己的分支提交。
 */
export async function invalidateExternalTurnBindings(
  runtime: AgentRuntimeInternal,
  reason: string,
  options?: { rewindTargetMessageId?: MessageId; keptMessageIds?: readonly MessageId[] },
): Promise<void> {
  const executor = runtime.externalTurnExecutor;
  if (!executor?.invalidateSessionBindings) return;
  try {
    await executor.invalidateSessionBindings(
      runtime.sessionId,
      reason,
      options?.rewindTargetMessageId || options?.keptMessageIds
        ? {
            ...(options.rewindTargetMessageId
              ? { rewindTargetMessageId: options.rewindTargetMessageId }
              : {}),
            ...(options.keptMessageIds ? { keptMessageIds: options.keptMessageIds } : {}),
          }
        : undefined,
    );
  } catch (error) {
    runtime.logger?.warn("External turn session binding invalidation failed", {
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "external_turn.bindings.invalidation_failed",
      module: "core.runtime",
      reason,
      sessionId: String(runtime.sessionId),
    });
  }
}
