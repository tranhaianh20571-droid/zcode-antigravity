import { useMemo } from "react";
import type { AssistantTextRow, TurnHeaderRow } from "@zcode/shared/zcode-protocol-v4";
import { AssistantPreviewCards } from "@/AssistantPreviewCards.js";
import { DEFAULT_CODE_PREVIEW_SETTINGS } from "@/lib/codePreviewSettings.js";
import { ConversationFileSummaryPanel } from "@/v4/ConversationFileSummaryPanel.js";
import { ConversationStatusPanel } from "@/v4/ConversationStatusPanel.js";
import { useAssistantPreviewCardsForAssistantTextRow } from "@/v4/useAssistantPreviewCardsForRow.js";

export type FileSummaryMode =
  | "only"
  | "mixed"
  | "ordinary"
  | "historical-only"
  | "historical-mixed";

export function FileSummaryFixture({
  path,
  root,
  mode,
  compact,
}: {
  path: string;
  root: string;
  mode: FileSummaryMode;
  compact: boolean;
}) {
  const historical = mode === "historical-only" || mode === "historical-mixed";
  const baseMode = mode === "historical-mixed" ? "mixed" : mode === "historical-only" ? "only" : mode;
  // 历史 Antigravity 会话：正文引用与 fileChanges 明细分别带大小写/前导斜杠差异，
  // 验证 UI 兜底按 Windows 盘符路径归一后仍能准确去重，而不是按 basename 一刀切。
  const visualizePath = historical
    ? `C:/Users/Demo/Project/.zcode/v2/visualizations/${"A".repeat(64)}/calendar.html`
    : path;
  const visualizeItemPath = historical
    ? `/C:/Users/demo/project/.zcode/v2/visualizations/${"a".repeat(64)}/calendar.html`
    : path;
  const ordinaryPath = historical
    ? "/C:/Users/demo/project/src/demo.html"
    : `${root}/demo.html`;
  const row = useMemo<AssistantTextRow>(
    () => ({
      rowId: 2,
      entityId: "summary-text",
      turnId: "summary-turn",
      createdAt: 2,
      createdAtSeq: 2,
      kind: "assistantText",
      state: "complete",
      text:
        baseMode === "ordinary"
          ? ordinaryPath
          : `::visualize${JSON.stringify({ path: visualizePath })}\n[可视化](${visualizePath})${baseMode === "mixed" ? `\n${ordinaryPath}` : ""}`,
    }),
    [baseMode, ordinaryPath, visualizePath],
  );
  const rows = useMemo(() => [row], [row]);
  const context = useMemo(
    () => ({
      workspacePath: root,
      workspaceIdentity: "ssh:fixture:/workspace",
      workspaceRemoteSessionId: "remote-1",
      theme: "system" as const,
      codePreviewSettings: DEFAULT_CODE_PREVIEW_SETTINGS,
      compactForRemoteControl: compact,
      fetchFileChanges: async () => ({
        items: [
          ...(baseMode !== "ordinary"
            ? [{ path: visualizeItemPath, additions: 70, deletions: 1, patches: [] }]
            : []),
          ...(baseMode !== "only"
            ? [{ path: ordinaryPath, additions: 7, deletions: 2, patches: [] }]
            : []),
        ],
      }),
    }),
    [baseMode, compact, ordinaryPath, root, visualizeItemPath],
  );
  const header: TurnHeaderRow = {
    rowId: 1,
    entityId: "summary-header",
    turnId: "summary-turn",
    createdAt: 1,
    createdAtSeq: 1,
    kind: "turnHeader",
    origin: "userInput",
    state: "completedSuccess",
    startedAt: 1,
    fileChanges: {
      files: baseMode === "mixed" ? 2 : 1,
      additions: baseMode === "ordinary" ? 7 : baseMode === "mixed" ? 77 : 70,
      deletions: baseMode === "ordinary" ? 2 : baseMode === "mixed" ? 3 : 1,
      state: "active",
    },
  };
  const cards = useAssistantPreviewCardsForAssistantTextRow({
    row,
    assistantTextRows: rows,
    latestAssistantTextRow: row,
    ...context,
    fileChangesTarget: { rowId: 1, entityId: "summary-header" },
    fileChangesState: "active",
  });
  return (
    <div id="file-summary-fixture">
      <div id="file-preview-cards">
        <AssistantPreviewCards cards={cards} {...context} />
      </div>
      <div id="file-summary-panel">
        <ConversationFileSummaryPanel header={header} context={context} assistantText={row.text} />
      </div>
      <div id="file-summary-capsule">
        <ConversationStatusPanel
          latestFileChanges={header}
          latestFileChangesAssistantText={row.text}
          fileChangesContext={context}
          workspacePath={root}
          workspaceIdentity="ssh:fixture:/workspace"
        />
      </div>
    </div>
  );
}
