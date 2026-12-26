import type { ConversationRow, PendingInteraction } from "@zcode/shared/zcode-protocol-v4";

const EMPTY_ROW_IDS: ReadonlySet<number> = new Set();

/**
 * 等待人工确认（授权卡/问答卡挂起）期间仍应保持运行态与持续计时的 reasoning 行。
 *
 * 根因：模型输出完思考内容、发起工具调用时就会发出 reasoning_end，reasoning 行在审批卡弹出前
 * 已被收口为 complete；前端 Reasoning 在 isStreaming 变 false 时立刻冻结耗时，卡片等待期间
 * 只显示成已完成的「思考 · 持续了 N 秒」，看起来像整轮已停住。
 *
 * 这里按权威快照派生：pendingInteractions 的 anchorRowId 指向挂起的工具行，沿该行向前找到
 * 同一 assistant response 内最近的一条 reasoning 行（跳过同一 response 的正文与并行工具行），
 * 把它视为仍在等待确认的步骤。纯派生结果不写入协议行，交互解决后自动失效。
 */
export function resolveAwaitingConfirmationReasoningRowIds(
  rows: readonly ConversationRow[],
  pendingInteractions: readonly PendingInteraction[],
): ReadonlySet<number> {
  if (rows.length === 0 || pendingInteractions.length === 0) return EMPTY_ROW_IDS;
  const rowIndexById = new Map<number, number>();
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (row) rowIndexById.set(row.rowId, index);
  }
  const result = new Set<number>();
  for (const interaction of pendingInteractions) {
    const anchorRowId = interaction.anchorRowId;
    if (anchorRowId === null) continue;
    const anchorIndex = rowIndexById.get(anchorRowId);
    if (anchorIndex === undefined) continue;
    const anchorRow = rows[anchorIndex];
    const anchorResponseId = readAssistantResponseId(anchorRow);
    for (let index = anchorIndex - 1; index >= 0; index -= 1) {
      const row = rows[index];
      if (!row) continue;
      if (row.kind === "reasoning") {
        const reasoningResponseId = readAssistantResponseId(row);
        const sameResponse =
          anchorResponseId === undefined ||
          reasoningResponseId === undefined ||
          reasoningResponseId === anchorResponseId;
        if (sameResponse && row.state !== "interrupted") result.add(row.rowId);
        break;
      }
      if (row.kind === "assistantText" || row.kind === "toolCall") {
        // 同一 assistant response 内的正文/并行工具调用不截断步骤；跨 response 或跨轮边界停止回溯。
        if (anchorResponseId !== undefined && readAssistantResponseId(row) === anchorResponseId) {
          continue;
        }
        break;
      }
      // turnHeader / userInput / timelineMarker / subagent / hookInvocation / artifact 等都是步骤边界。
      break;
    }
  }
  return result.size > 0 ? result : EMPTY_ROW_IDS;
}

function readAssistantResponseId(row: ConversationRow | undefined): string | undefined {
  if (!row) return undefined;
  if (row.kind === "assistantText" || row.kind === "reasoning" || row.kind === "toolCall") {
    return row.assistantResponseId;
  }
  return undefined;
}
