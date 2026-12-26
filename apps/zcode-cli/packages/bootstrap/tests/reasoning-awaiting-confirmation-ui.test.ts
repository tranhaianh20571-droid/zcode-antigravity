// @vitest-environment jsdom
// 等待授权/问答卡期间 reasoning 行保持运行态与持续计时（docs/chat/reasoning-streaming-auto-collapse.md）。
// 覆盖两件事：
// 1. 纯派生规则 resolveAwaitingConfirmationReasoningRowIds 从权威 pendingInteractions 找到同一步骤的 reasoning 行；
// 2. Reasoning / ReasoningTrigger 在 waiting 态展示「等待确认」与持续计时，解除后冻结累计耗时且不归零。
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import type {
  ConversationRow,
  PendingInteraction,
  ReasoningRow,
  ToolCallRow,
  TurnHeaderRow,
  UserInputRow,
} from "@zcode/shared/zcode-protocol-v4";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import { Reasoning, ReasoningTrigger } from "@/components/ai-elements/reasoning.js";
import { resolveAwaitingConfirmationReasoningRowIds } from "@/v4/pendingApprovalReasoning.js";

const BASE_TIME = 1_700_000_000_000;

function rowBase(rowId: number, kind: string) {
  return {
    rowId,
    createdAt: BASE_TIME + rowId,
    createdAtSeq: rowId,
    turnId: "turn-1",
    productTurnId: "turn-1",
    entityId: `entity-${rowId}`,
    visibility: "visible" as const,
    kind,
  };
}

function turnHeader(rowId: number): TurnHeaderRow {
  return {
    ...rowBase(rowId, "turnHeader"),
    kind: "turnHeader",
    origin: "realUser",
    executionKind: "agent",
    state: "running",
    startedAt: BASE_TIME,
  } as TurnHeaderRow;
}

function userInput(rowId: number): UserInputRow {
  return {
    ...rowBase(rowId, "userInput"),
    kind: "userInput",
    origin: "realUser",
    text: "改一下文档",
  } as UserInputRow;
}

function reasoningRow(
  rowId: number,
  state: ReasoningRow["state"],
  assistantResponseId?: string,
): ReasoningRow {
  return {
    ...rowBase(rowId, "reasoning"),
    kind: "reasoning",
    state,
    text: "先看下文档结构",
    ...(assistantResponseId ? { assistantResponseId } : {}),
  } as ReasoningRow;
}

function toolRow(
  rowId: number,
  status: ToolCallRow["status"],
  assistantResponseId?: string,
): ToolCallRow {
  return {
    ...rowBase(rowId, "toolCall"),
    kind: "toolCall",
    toolCallId: `tool-${rowId}`,
    toolName: "RequestDocEdit",
    status,
    inputText: "{}",
    ...(assistantResponseId ? { assistantResponseId } : {}),
  } as ToolCallRow;
}

function assistantTextRow(rowId: number, assistantResponseId: string): ConversationRow {
  return {
    ...rowBase(rowId, "assistantText"),
    kind: "assistantText",
    text: "先确认一下",
    state: "complete",
    assistantResponseId,
  } as ConversationRow;
}

function permissionInteraction(
  interactionId: string,
  anchorRowId: number | null,
  toolCallId = "tool-x",
): PendingInteraction {
  return {
    interactionId,
    kind: "permission",
    anchorRowId,
    createdAt: BASE_TIME,
    payload: {
      kind: "permission",
      toolCallId,
      toolName: "RequestDocEdit",
      riskLevel: "medium",
      reason: "Intent mode requires batch approval",
      input: {},
      options: [],
    },
  } as PendingInteraction;
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  if (root) {
    act(() => {
      root?.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
  vi.useRealTimers();
});

describe("resolveAwaitingConfirmationReasoningRowIds", () => {
  it("挂起授权卡时标记同一步骤的最近一条 reasoning 行", () => {
    const rows: ConversationRow[] = [
      turnHeader(1),
      userInput(2),
      reasoningRow(3, "complete", "resp-a"),
      toolRow(4, "pendingApproval", "resp-a"),
    ];
    const marked = resolveAwaitingConfirmationReasoningRowIds(rows, [
      permissionInteraction("perm-1", 4),
    ]);
    expect([...marked]).toEqual([3]);
  });

  it("同一 response 内跳过并行工具行与正文行，向前找到 reasoning", () => {
    const rows: ConversationRow[] = [
      turnHeader(1),
      reasoningRow(2, "complete", "resp-a"),
      toolRow(3, "success", "resp-a"),
      assistantTextRow(4, "resp-a"),
      toolRow(5, "pendingApproval", "resp-a"),
    ];
    const marked = resolveAwaitingConfirmationReasoningRowIds(rows, [
      permissionInteraction("perm-1", 5),
    ]);
    expect([...marked]).toEqual([2]);
  });

  it("不跨 response / 轮次边界回溯，也不标记 interrupted 行或无锚点交互", () => {
    const rows: ConversationRow[] = [
      turnHeader(1),
      reasoningRow(2, "complete", "resp-old"),
      assistantTextRow(3, "resp-old"),
      turnHeader(4),
      reasoningRow(5, "interrupted", "resp-b"),
      toolRow(6, "pendingApproval", "resp-b"),
    ];
    expect(
      [...resolveAwaitingConfirmationReasoningRowIds(rows, [permissionInteraction("perm-1", 6)])],
    ).toEqual([]);
    expect(
      [...resolveAwaitingConfirmationReasoningRowIds(rows, [permissionInteraction("perm-2", null)])],
    ).toEqual([]);
    expect(
      [...resolveAwaitingConfirmationReasoningRowIds(rows, [permissionInteraction("perm-3", 999)])],
    ).toEqual([]);
    expect(resolveAwaitingConfirmationReasoningRowIds(rows, [])).toEqual(new Set());
  });
});

function AwaitingHarness({
  waiting,
  tickWhileCollapsed,
  text = "先看下文档结构",
}: {
  waiting: boolean;
  tickWhileCollapsed: boolean;
  text?: string;
}) {
  const awaitingMessage = waiting
    ? (_isStreaming: boolean, duration?: number) =>
        createElement(
          "span",
          { className: "inline-flex items-center gap-2" },
          createElement("span", null, "等待确认"),
          createElement("span", null, `持续了 ${duration ?? 1} 秒`),
        )
    : undefined;
  return createElement(
    Reasoning,
    {
      isStreaming: waiting,
      tickWhileCollapsed,
      autoCollapseKey: waiting ? null : "complete",
    },
    createElement(ReasoningTrigger, { streamingText: text, getThinkingMessage: awaitingMessage }),
  );
}

function hostFor(node: ReactNode): HTMLDivElement {
  if (!container) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  }
  act(() => {
    root?.render(
      createElement(ZCodeIntlProvider, { initialLocale: "zh-CN", children: node }),
    );
  });
  return container;
}

describe("Reasoning awaitingConfirmation", () => {
  it("等待确认期间收起态也每秒推进计时，解除后保留等待耗时", () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);
    const host = hostFor(createElement(AwaitingHarness, { waiting: true, tickWhileCollapsed: true }));
    const readText = () => host.textContent ?? "";
    expect(readText()).toContain("等待确认");
    expect(readText()).toContain("持续了 1 秒");
    // 不依赖挂载瞬间的具体时刻，只断言计时持续前进且不再冻结在 1 秒。
    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    const afterThreeSeconds = readText();
    expect(afterThreeSeconds).toContain("等待确认");
    expect(afterThreeSeconds).not.toContain("持续了 1 秒");
    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    const afterEightSeconds = readText();
    expect(afterEightSeconds).not.toBe(afterThreeSeconds);
    // 交互解决 → 恢复普通完成态：不再展示等待文案，并冻结在解除前的累计耗时上（不归零、不再增长）。
    hostFor(createElement(AwaitingHarness, { waiting: false, tickWhileCollapsed: false }));
    const frozenText = readText();
    expect(frozenText).not.toContain("等待确认");
    expect(frozenText).not.toContain("持续了 1 秒");
    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(readText()).toBe(frozenText);
  });

  it("运行态暂停再恢复时从累计耗时续算，不归零重计", () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);
    const host = hostFor(
      createElement(AwaitingHarness, { waiting: true, tickWhileCollapsed: true, text: "第一段思考" }),
    );
    const readText = () => host.textContent ?? "";
    expect(readText()).toContain("等待确认");
    // 运行 3 秒后进入完成态暂停（模拟 reasoning_end 先于卡片到达）。
    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    const durationWhenPaused = readText();
    expect(readText()).toContain("等待确认");
    hostFor(createElement(AwaitingHarness, { waiting: false, tickWhileCollapsed: false, text: "第一段思考" }));
    expect(readText()).not.toContain("等待确认");
    // 暂停后等待 4 秒：完成态不再累计。
    act(() => {
      vi.advanceTimersByTime(4_000);
    });
    // 恢复运行态（等待确认）1 秒：若实现归零重计，恢复后 1 秒应只展示 1–2 秒；
    // 续算实现应保留暂停前耗时并继续向前。
    hostFor(createElement(AwaitingHarness, { waiting: true, tickWhileCollapsed: true, text: "第一段思考" }));
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(readText()).toContain("等待确认");
    expect(readText()).not.toContain("持续了 1 秒");
    expect(readText()).not.toBe(durationWhenPaused);
  });
});
