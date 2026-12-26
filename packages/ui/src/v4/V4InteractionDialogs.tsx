/* eslint-disable max-lines -- T4 并发审批排队协调器集中管理多类型交互挂载与按 interactionId 隔离的本地视图状态，不为行数机械拆分。 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  type ZCodeElicitationRequest,
  type ZCodePermissionOption,
  type ZCodeProvider,
} from "@zcode/shared";
import { captureRecentOrder } from "@/lib/composerRecent.js";
import type { ComposerScope } from "@/v4/composer/composerDraftStore.js";
import {
  INTERACTION_ARTIFACT_CHANGED_FAULT,
  committedPermissionGrantMode,
  permissionGrantMode,
  type ConversationSnapshot,
  type PendingInteraction,
  type PlanReviewAction,
} from "@zcode/shared/zcode-protocol-v4";
import { Button } from "@/components/ui/button.js";
import { ElicitationDialog } from "@/ElicitationDialog.js";
import { PermissionDialog } from "@/PermissionDialog.js";
import { workflowSessionModelOf } from "@/components/workflow-timeline/workflowRunSettings.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { usePendingInteractionTaskNotifications } from "@/hooks/useTaskNotifications.js";
import { logger } from "@/logger.js";
import { useZCodeStoreWithDefault } from "@/store/StoreProvider.js";
import { useWorkspaceHookReviewStore } from "@/store/workspaceHookReviewStore.js";
import {
  getTaskUiState,
  getWorkspaceState,
  useZCodeSessionStore,
} from "@/store/zcodeSessionStore.js";
import type { ElicitationFormDraft } from "@/store/zcodeSessionStoreTypes.js";
import { createCommandEnvelope } from "@/v4/commandFactory.js";
import { pendingCommandRegistry } from "@/v4/pendingCommandRegistry.js";
import {
  createInteractionAutoResolutionIntentTracker,
  sendInteractionAutoResolutionSnooze,
} from "@/v4/interactionAutoResolutionCommand.js";
import { useElicitationArtifactVersionRecovery } from "@/v4/useElicitationArtifactVersionRecovery.js";
import { usePermissionFeedbackDrafts } from "@/v4/usePermissionFeedbackDrafts.js";
export {
  createInteractionAutoResolutionIntentTracker,
  type InteractionAutoResolutionIntentTracker,
} from "@/v4/interactionAutoResolutionCommand.js";
import {
  pendingPermissionToLegacyRequest,
  pendingUserInputToElicitationRequest,
  pendingUserInputToViewModel,
} from "@/v4/pendingInteractionAdapter.js";
import { resolvePermissionInteractionTitle } from "@/lib/permissionPresentation.js";
import { createCodeViewerSourceForWorkspaceFile } from "@/workspace-file-tree/model.js";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import { V4UserInputDialog } from "@/v4/V4UserInputDialog.js";
import { reportAppTelemetryEvent } from "@/lib/appTelemetry.js";
import {
  buildPermissionPromptResultTelemetryEvent,
  createPermissionPromptShownClock,
  resolveConversationRewindTarget,
} from "@zcode/shared/conversation-telemetry";

// 授权弹窗首次在本窗口出现的时间（wait_ms 起点）。按 interactionId 存在模块级：切换会话、
// SessionPane 重挂载都不能重置计时；不用 CLI 的 createdAt，远程工作区两端时钟可能不一致。
const permissionPromptShownClock = createPermissionPromptShownClock();
import { PluginInstallCard } from "@/v4/PluginInstallCard.js";
import {
  InteractionQueueControls,
  type InteractionQueueEntry,
} from "@/v4/InteractionQueueBar.js";
import { useV4Conversation } from "@/v4/V4ConversationContext.js";

export interface V4InteractionDialogsProps {
  sessionId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  isWebRemoteControl?: boolean;
  provider?: ZCodeProvider;
  snapshot: ConversationSnapshot | null;
  onCommandSettled?: (commandId: string) => void;
  resolveRecentScope: (sessionId: string) => Promise<ComposerScope>;
  /** 展开态按 Esc 时只由所属 pane 消费一次（收起胶囊，不触发停止/拒绝）。 */
  ownsEscapeEvent?: (event: KeyboardEvent) => boolean;
  /** 文档修改总卡点击已存在文件路径时的只读预览入口（复用右侧预览，不打断挂起卡）。 */
  onOpenCodeViewer?: (source: CodeViewerSource) => void;
}

// 选择器兜底必须用稳定引用，避免旧持久化状态缺字段时每次返回新对象触发重渲染。
const EMPTY_COLLAPSED_INTERACTIONS: Record<string, true> = {};
const EMPTY_VERIFY_CONCLUSIONS: Record<string, string> = {};
const EMPTY_ELICITATION_DRAFTS: Record<string, ElicitationFormDraft> = {};

/** 收起期间的紧凑胶囊：仅展示类型、草稿状态与展开入口，不触发拒绝，不隐藏草稿。 */
function CollapsedInteractionCapsule({
  kind,
  kindLabel,
  title,
  hasDraft,
  expandLabel,
  draftSavedLabel,
  awaitingLabel,
  queueControls,
  onExpand,
}: {
  kind: "permission" | "userInput" | "pluginInstall";
  kindLabel: string;
  title: string;
  hasDraft: boolean;
  expandLabel: string;
  draftSavedLabel: string;
  awaitingLabel: string;
  queueControls?: ReactNode;
  onExpand: () => void;
}) {
  return (
    <div
      data-testid="v4-collapsed-interaction-capsule"
      data-interaction-kind={kind}
      className="flex w-full shrink-0 items-center gap-2 rounded-2xl border border-border bg-popover px-3 py-2 shadow-xs"
    >
      <span className="inline-flex shrink-0 items-center rounded-md border border-border px-1.5 py-0.5 text-ui-xs font-medium text-foreground-subtle">
        {kindLabel}
      </span>
      <span
        className="min-w-0 flex-1 truncate text-ui-base font-medium text-foreground"
        title={title}
        data-testid="v4-collapsed-interaction-title"
      >
        {title}
      </span>
      <span
        className="shrink-0 text-ui-xs text-foreground-subtlest"
        data-testid="v4-collapsed-interaction-draft-state"
      >
        {hasDraft ? draftSavedLabel : awaitingLabel}
      </span>
      {queueControls}
      <Button
        type="button"
        size="xs"
        variant="outline"
        data-testid="v4-collapsed-interaction-expand"
        onClick={onExpand}
      >
        {expandLabel}
      </Button>
    </div>
  );
}

export function getCurrentSessionInteractionSnapshot(
  sessionId: string,
  snapshot: ConversationSnapshot | null,
): ConversationSnapshot | null {
  return snapshot?.sessionId === sessionId ? snapshot : null;
}

export function resolveV4ElicitationRequest(
  projected: ZCodeElicitationRequest | null,
  botProgress: ZCodeElicitationRequest | null,
): ZCodeElicitationRequest | null {
  // Bugfix：V4 snapshot 只保留原始阻塞请求，Bot 代答后的逐题进度必须覆盖同一 request 的投影。
  if (projected && botProgress?.requestId === projected.requestId) {
    return botProgress;
  }
  return projected;
}

export function buildV4ElicitationProgressKey(request: ZCodeElicitationRequest): string {
  return `${request.requestId}:${request.currentQuestionIndex ?? 0}:${JSON.stringify(request.answerDrafts ?? {})}`;
}

/**
 * 竖切：把 projection.pendingInteractions 接到 PermissionDialog / userInput 弹窗。
 * ChatView 删除后若无此组件，带 tool 权限的会话会永久阻塞。
 */
// 内部权限原因（requiresUserInteraction 的 ask reason）不得作为用户可读摘要/胶囊标题回退。
const INTERNAL_USER_INTERACTION_REASON_PATTERN =
  /^Tool\s+\S+\s+requires\s+user\s+interaction\.?$/iu;

function isInternalUserInteractionReason(value: string | undefined): boolean {
  return typeof value === "string" && INTERNAL_USER_INTERACTION_REASON_PATTERN.test(value.trim());
}

function readableInteractionText(
  value: string | undefined,
  fallback: string | undefined,
): string | undefined {
  const trimmed = value?.trim();
  if (trimmed && trimmed.length > 0 && !isInternalUserInteractionReason(trimmed)) return trimmed;
  const fallbackTrimmed = fallback?.trim();
  return fallbackTrimmed && fallbackTrimmed.length > 0 ? fallbackTrimmed : undefined;
}

export function V4InteractionDialogs({
  sessionId,
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
  isWebRemoteControl = false,
  provider,
  snapshot,
  onCommandSettled,
  resolveRecentScope,
  ownsEscapeEvent,
  onOpenCodeViewer,
}: V4InteractionDialogsProps) {
  const { sendCommand } = useV4Conversation();
  const connectWorkspaceHookCommands = useWorkspaceHookReviewStore((state) => state.connect);
  const disconnectWorkspaceHookCommands = useWorkspaceHookReviewStore((state) => state.disconnect);
  const upsertWorkspaceHookReview = useWorkspaceHookReviewStore((state) => state.upsert);
  const clearWorkspaceHookReview = useWorkspaceHookReviewStore((state) => state.clear);
  const platform = useOptionalPlatform();
  const { intl } = useZCodeIntl();
  // task 切换时 sessionId 会先更新，旧 task snapshot 可能再保留一帧。
  // 若直接使用旧 snapshot，会把当前 task 的 renderer-local 问答草稿误判为过期并清理。
  const currentSnapshot = getCurrentSessionInteractionSnapshot(sessionId, snapshot);
  // 工作流确认窗里「会话模型」那一项的名字（与 run 卡「配置」弹层同一个来源）。
  const workflowSessionModel = useMemo(
    () => workflowSessionModelOf(currentSnapshot?.config),
    [currentSnapshot?.config],
  );
  // Bug 根因：workspaceHookReview 是 Settings/Hooks 处理的特殊交互，不能由通用 Dialog 渲染；
  // 但它可以和 permission/userInput 共存，固定读取 [0] 会遮挡后续真正需要弹窗的交互。
  // 这里只选择本组件可渲染的首个交互，同时保留 permission/userInput 的队列顺序。
  // T4：保留服务端 pendingInteractions 队列顺序，过滤出全部可渲染交互（不新建第二套队列）。
  const renderableInteractions = useMemo(
    () =>
      (currentSnapshot?.pendingInteractions ?? []).filter(
        (
          interaction,
        ): interaction is PendingInteraction & {
          payload: Extract<
            PendingInteraction["payload"],
            { kind: "permission" | "userInput" | "pluginInstall" }
          >;
        } =>
          interaction.payload.kind === "permission" ||
          interaction.payload.kind === "userInput" ||
          interaction.payload.kind === "pluginInstall",
      ),
    [currentSnapshot?.pendingInteractions],
  );
  // 当前选中交互 id 属于 renderer-local 视图状态（默认队首）；选中项被任一端决议移除后，
  // 自动收敛到剩余队列中同位置的下一项（或新队首）。
  const [activeInteractionId, setActiveInteractionId] = useState<string | null>(null);
  const previousQueueIdsRef = useRef<string[]>([]);
  useEffect(() => {
    const ids = renderableInteractions.map((interaction) => interaction.interactionId);
    const previousIds = previousQueueIdsRef.current;
    previousQueueIdsRef.current = ids;
    setActiveInteractionId((current) => {
      if (ids.length === 0) return null;
      if (current && ids.includes(current)) return current;
      if (!current) return ids[0]!;
      const previousIndex = previousIds.indexOf(current);
      if (previousIndex >= 0) return ids[Math.min(previousIndex, ids.length - 1)]!;
      return ids[0]!;
    });
  }, [renderableInteractions]);
  const activeInteractionIndex = activeInteractionId
    ? renderableInteractions.findIndex(
        (interaction) => interaction.interactionId === activeInteractionId,
      )
    : -1;
  const pending =
    (activeInteractionIndex >= 0
      ? renderableInteractions[activeInteractionIndex]
      : renderableInteractions[0]) ?? null;
  const workspaceHookReview = currentSnapshot?.pendingInteractions.find(
    (interaction) => interaction.payload.kind === "workspaceHookReview",
  );
  const notificationEnabled = useZCodeStoreWithDefault((state) => state.notificationEnabled, true);
  const botElicitationProgress = useZCodeSessionStore(
    (state) =>
      getTaskUiState(getWorkspaceState(state, workspacePath, workspaceIdentity), sessionId)
        .elicitationRequest,
  );
  const elicitationFormDraftsByRequestId = useZCodeSessionStore((state) => {
    const drafts = getTaskUiState(
      getWorkspaceState(state, workspacePath, workspaceIdentity),
      sessionId,
    ).elicitationFormDraftsByRequestId;
    return drafts ?? EMPTY_ELICITATION_DRAFTS;
  });
  const localElicitationDraft =
    pending?.payload.kind === "userInput"
      ? elicitationFormDraftsByRequestId[pending.interactionId]
      : undefined;
  // 折叠态与核对结论都是 renderer-local 视图状态（按 workspaceKey + sessionId + interactionId 归属）；
  // 服务端 pendingInteractions 仍是唯一权威，snapshot 收敛后由下方清理 effect 回收。
  const collapsedInteractionIds = useZCodeSessionStore(
    (state) =>
      getTaskUiState(getWorkspaceState(state, workspacePath, workspaceIdentity), sessionId)
        .collapsedInteractionIds ?? EMPTY_COLLAPSED_INTERACTIONS,
  );
  const lastVerifyConclusionByInteractionId = useZCodeSessionStore(
    (state) =>
      getTaskUiState(getWorkspaceState(state, workspacePath, workspaceIdentity), sessionId)
        .lastVerifyConclusionByInteractionId ?? EMPTY_VERIFY_CONCLUSIONS,
  );
  usePendingInteractionTaskNotifications({
    snapshot: currentSnapshot,
    enabled: notificationEnabled,
    platform,
    formatMessage: intl.formatMessage,
  });
  useEffect(() => {
    connectWorkspaceHookCommands(sessionId, {
      sessionId,
      workspacePath,
      workspaceIdentity,
      remoteSessionId,
      sendCommand,
      onCommandSettled,
    });
    return () => disconnectWorkspaceHookCommands(sessionId, sendCommand);
  }, [
    connectWorkspaceHookCommands,
    disconnectWorkspaceHookCommands,
    onCommandSettled,
    sendCommand,
    sessionId,
    workspaceIdentity,
    remoteSessionId,
    workspacePath,
  ]);
  useEffect(() => {
    if (!workspaceHookReview || workspaceHookReview.payload.kind !== "workspaceHookReview") {
      clearWorkspaceHookReview(sessionId);
      return;
    }
    upsertWorkspaceHookReview(sessionId, {
      request: workspaceHookReview.payload,
      workspacePath,
      sendCommand,
      onCommandSettled,
    });
    // 软门禁：不再强制跳转 Settings/Hooks。
    // 用户通过 WorkspaceHookPendingIndicator 的 [去审核] 按钮主动打开 Hooks 设置。
  }, [
    clearWorkspaceHookReview,
    onCommandSettled,
    sendCommand,
    sessionId,
    upsertWorkspaceHookReview,
    workspaceHookReview,
    workspacePath,
  ]);
  const autoResolutionIntentRef = useRef(createInteractionAutoResolutionIntentTracker());
  const loggedSnoozeSourceIdsRef = useRef(new Set<string>());
  const [permissionResponse, setPermissionResponse] = useState<{
    interactionId: string;
    pending: boolean;
    failed: boolean;
    artifactChanged?: boolean;
    committedMode?: "guarded" | "yolo";
  } | null>(null);
  const permissionResponseFlight = useRef<string | null>(null);
  const {
    drafts: permissionFeedbackDrafts,
    updateDraft: updatePermissionFeedbackDraft,
    clearDraft: clearFeedbackDraft,
  } = usePermissionFeedbackDrafts();
  const { markChanged, clearChanged, clearRefreshed, resolveExpectedVersion } =
    useElicitationArtifactVersionRecovery();

  const resolveInteraction = useCallback(
    async (
      interactionId: string,
      answer: {
        optionId?: string;
        freeText?: string;
        action?: "accept" | "decline" | "cancel";
        content?: Record<string, unknown>;
        reviewAction?: PlanReviewAction;
      },
      expectedArtifactVersion?: string,
    ) => {
      const envelope = createCommandEnvelope({
        type: "resolveInteraction",
        sessionId,
        payload: {
          interactionId,
          // 审批前复验：只有 pending 带有产物版本才携带，旧 CLI/旧快照保持原 payload。
          ...(expectedArtifactVersion === undefined ? {} : { expectedArtifactVersion }),
          answer,
        },
      });
      // 权限/freeText/content 不落盘；registry 只持摘要，用于 ACK 丢失后的 query 对账。
      try {
        const mode = permissionGrantMode(answer.optionId);
        if (mode) {
          const order = captureRecentOrder();
          pendingCommandRegistry.record(
            envelope,
            { workspace: { workspacePath, workspaceIdentity } },
            async () => ({
              order,
              mode,
              scope: await resolveRecentScope(sessionId),
            }),
          );
        } else pendingCommandRegistry.record(envelope);
        const ack = await sendCommand(envelope);
        pendingCommandRegistry.applyAck(envelope, ack);
        const artifactChanged = ack.reasonCode === INTERACTION_ARTIFACT_CHANGED_FAULT;
        const accepted =
          ack.status === "accepted" || ack.status === "duplicate" || ack.status === "noop";
        if (!accepted) {
          logger.warn(
            artifactChanged
              ? "[v4-interaction] 交互产物已变化，要求重新审阅后再次确认"
              : "[v4-interaction] resolveInteraction 被拒绝",
            {
              interactionId,
              status: ack.status,
              reasonCode: ack.reasonCode,
            },
          );
        }
        return {
          accepted,
          ackStatus: ack.status,
          artifactChanged,
          artifactVersion: ack.artifactVersion,
          committedMode:
            mode && ack.status === "failed"
              ? committedPermissionGrantMode(ack.reasonCode)
              : undefined,
        };
      } catch (error) {
        logger.error("[v4-interaction] resolveInteraction 失败", { interactionId, error });
        return {
          accepted: false,
          ackStatus: "failed",
          artifactChanged: false,
          artifactVersion: undefined,
          committedMode: undefined,
        };
      } finally {
        onCommandSettled?.(envelope.commandId);
      }
    },
    [
      onCommandSettled,
      sendCommand,
      sessionId,
      resolveRecentScope,
      workspaceIdentity,
      workspacePath,
    ],
  );

  const snoozeAutoResolution = useCallback(
    async (interactionId: string) => {
      return sendInteractionAutoResolutionSnooze({
        sessionId,
        interactionId,
        sendCommand,
        source: "dialog",
        onCommandSettled,
      });
    },
    [onCommandSettled, sendCommand, sessionId],
  );

  const sendSnoozeOnce = useCallback(
    async (interactionId: string, autoResolutionReady: boolean) => {
      // 首个 userInput 与 autoResolution durable event 可能相邻两帧到达。未就绪时保留
      // tracker 意图，但向弹窗返回 false，让后续真实操作仍可重试；就绪后的 effect 会补发。
      if (!autoResolutionReady) return false;
      if (!autoResolutionIntentRef.current.consumeSnooze(interactionId, autoResolutionReady)) {
        return true;
      }
      try {
        const accepted = await snoozeAutoResolution(interactionId);
        if (!accepted) autoResolutionIntentRef.current.releaseSnooze(interactionId);
        return accepted;
      } catch {
        autoResolutionIntentRef.current.releaseSnooze(interactionId);
        return false;
      }
    },
    [snoozeAutoResolution],
  );

  const persistElicitationDraft = useCallback(
    (requestId: string, draft: ElicitationFormDraft) => {
      useZCodeSessionStore
        .getState()
        .setTaskElicitationFormDraft(workspacePath, sessionId, requestId, draft, workspaceIdentity);
    },
    [sessionId, workspaceIdentity, workspacePath],
  );

  const removeElicitationDraft = useCallback(
    (requestId: string) => {
      useZCodeSessionStore
        .getState()
        .removeTaskElicitationFormDraft(workspacePath, sessionId, requestId, workspaceIdentity);
    },
    [sessionId, workspaceIdentity, workspacePath],
  );

  useEffect(() => {
    if (!currentSnapshot) return;
    const activeInteractionIds = currentSnapshot.pendingInteractions.map(
      (interaction) => interaction.interactionId,
    );
    const activeInteractionIdSet = new Set(activeInteractionIds);
    const activeRequestIds = new Set(
      currentSnapshot.pendingInteractions
        .filter((interaction) => interaction.payload.kind === "userInput")
        .map((interaction) => interaction.interactionId),
    );
    const taskUiState = getTaskUiState(
      getWorkspaceState(useZCodeSessionStore.getState(), workspacePath, workspaceIdentity),
      sessionId,
    );
    for (const requestId of Object.keys(taskUiState.elicitationFormDraftsByRequestId)) {
      if (!activeRequestIds.has(requestId)) {
        // 请求可能在 task 不可见期间被另一端回答或自动结束；回到该 task 后以
        // snapshot 的 pendingInteractions 为权威清理过期 renderer 草稿。
        removeElicitationDraft(requestId);
      }
    }
    // 折叠态与核对结论同样跟随权威 pendingInteractions 收敛：两端任一完成交互后自动回收。
    const hasStaleCollapsed = Object.keys(taskUiState.collapsedInteractionIds ?? {}).some(
      (interactionId) => !activeInteractionIdSet.has(interactionId),
    );
    const hasStaleConclusion = Object.keys(
      taskUiState.lastVerifyConclusionByInteractionId ?? {},
    ).some((interactionId) => !activeInteractionIdSet.has(interactionId));
    if (hasStaleCollapsed || hasStaleConclusion) {
      useZCodeSessionStore
        .getState()
        .clearStaleCollapsedInteractions(
          workspacePath,
          sessionId,
          activeInteractionIds,
          workspaceIdentity,
        );
    }
  }, [currentSnapshot, removeElicitationDraft, sessionId, workspaceIdentity, workspacePath]);

  const collapseInteraction = useCallback(
    (interactionId: string) => {
      useZCodeSessionStore
        .getState()
        .setInteractionCollapsed(workspacePath, sessionId, interactionId, true, workspaceIdentity);
      // 折叠只收起弹窗为胶囊：不触发 deny/dismiss，不清理草稿；仅对带自动结束计时的交互
      // 暂停（幂等 snooze），避免用户查看源码/核对时被自动拒绝。
      const interaction = currentSnapshot?.pendingInteractions.find(
        (candidate) => candidate.interactionId === interactionId,
      );
      if (interaction?.autoResolution !== undefined) {
        autoResolutionIntentRef.current.markInteracted(interactionId);
        void sendSnoozeOnce(interactionId, Boolean(interaction.autoResolution));
      }
    },
    [currentSnapshot, sendSnoozeOnce, sessionId, workspaceIdentity, workspacePath],
  );

  const expandInteraction = useCallback(
    (interactionId: string) => {
      useZCodeSessionStore
        .getState()
        .setInteractionCollapsed(workspacePath, sessionId, interactionId, false, workspaceIdentity);
    },
    [sessionId, workspaceIdentity, workspacePath],
  );

  useEffect(() => {
    // 展开态 Esc = 收起胶囊（只消费一次，不触发停止/拒绝）。弹窗自身已处理的 Escape
    // 会 preventDefault，这里跳过；焦点在弹窗之外时由此兜底，保证不会误停本轮。
    if (!pending || collapsedInteractionIds[pending.interactionId] === true) return;
    const interactionId = pending.interactionId;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (ownsEscapeEvent && !ownsEscapeEvent(event)) return;
      event.preventDefault();
      collapseInteraction(interactionId);
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [collapseInteraction, collapsedInteractionIds, ownsEscapeEvent, pending]);

  const clearInteractionLocalState = useCallback(
    (interactionId: string) => {
      const state = useZCodeSessionStore.getState();
      state.setInteractionCollapsed(
        workspacePath,
        sessionId,
        interactionId,
        false,
        workspaceIdentity,
      );
      state.setLastVerifyConclusion(
        workspacePath,
        sessionId,
        interactionId,
        null,
        workspaceIdentity,
      );
      clearFeedbackDraft(interactionId);
      clearChanged(interactionId);
    },
    [clearChanged, clearFeedbackDraft, sessionId, workspaceIdentity, workspacePath],
  );

  const pendingInteractionId = pending?.interactionId ?? null;
  const pendingAutoResolution = pending?.autoResolution;
  useEffect(() => {
    // PermissionRequested 可能先投出 userInput，紧接着 autoResolution durable event 才到。
    // 用户若在这两帧之间完成首个分题操作，先记本地意图，registry 就绪后立即补发一次。
    if (pendingInteractionId) {
      void sendSnoozeOnce(pendingInteractionId, Boolean(pendingAutoResolution));
    }
  }, [pendingAutoResolution, pendingInteractionId, sendSnoozeOnce]);

  const mainOriginLabel = intl.formatMessage({ id: "chat.interaction.queue.originMain" });
  const queueEntries = useMemo<InteractionQueueEntry[]>(() => {
    const hasElicitationDraft = (interactionId: string): boolean => {
      const draft = elicitationFormDraftsByRequestId[interactionId];
      if (!draft) return false;
      return (
        draft.questionIndex > 0 ||
        Object.values(draft.drafts ?? {}).some(
          (item) => item.selectedValues.length > 0 || item.customAnswer.trim().length > 0,
        )
      );
    };
    return renderableInteractions.map((interaction) => {
      const payload = interaction.payload;
      const id = interaction.interactionId;
      const origin =
        payload.kind === "permission" || payload.kind === "userInput"
          ? payload.origin
          : undefined;
      const originLabel = origin ? origin.description?.trim() || origin.agentType : mainOriginLabel;
      let summary: string;
      if (payload.kind === "permission") {
        summary = resolvePermissionInteractionTitle(intl, payload);
      } else if (payload.kind === "userInput") {
        const questionSummary = payload.questions
          ?.map((question) => question.question?.trim())
          .find((question): question is string => Boolean(question));
        summary =
          readableInteractionText(payload.prompt, questionSummary) ||
          questionSummary ||
          readableInteractionText(payload.toolName, undefined) ||
          intl.formatMessage({ id: "chat.interaction.capsule.pendingAnswer" });
      } else {
        summary = payload.displayName?.trim() || payload.name.trim() || payload.pluginId;
      }
      const collapsed =
        payload.kind !== "pluginInstall" && collapsedInteractionIds[id] === true;
      const hasDraft =
        payload.kind === "permission"
          ? (permissionFeedbackDrafts[id] ?? "").trim().length > 0
          : payload.kind === "userInput"
            ? hasElicitationDraft(id)
            : false;
      return {
        interactionId: id,
        kind: payload.kind,
        originLabel,
        summary,
        collapsed,
        hasDraft,
      };
    });
  }, [
    collapsedInteractionIds,
    elicitationFormDraftsByRequestId,
    intl,
    mainOriginLabel,
    permissionFeedbackDrafts,
    renderableInteractions,
  ]);
  const activeQueueId = pending?.interactionId ?? null;
  const queueControls = (variant: "dialog" | "capsule") =>
    activeQueueId ? (
      <InteractionQueueControls
        entries={queueEntries}
        activeInteractionId={activeQueueId}
        onSelect={(id) => {
          setActiveInteractionId(id);
          // 胶囊中切换到未收起的其他项时立即展开该项；被切换走的项保持各自折叠态与草稿。
          expandInteraction(id);
        }}
        variant={variant}
      />
    ) : null;

  if (!pending) {
    return null;
  }

  if (pending.payload.kind === "pluginInstall") {
    // pluginInstall 保持原卡片，不可折叠（安装确认必须完整阅读权限/来源）。
    return (
      <>
        {queueControls("dialog")}
        <PluginInstallCard
          key={pending.interactionId}
          request={pending.payload}
          onRespond={(optionId) =>
            resolveInteraction(pending.interactionId, { optionId }, pending.artifactVersion).then(
              ({ accepted }) => accepted,
            )
          }
        />
      </>
    );
  }

  const interactionId = pending.interactionId;
  const isCollapsed = collapsedInteractionIds[interactionId] === true;
  const verifyConclusion = lastVerifyConclusionByInteractionId[interactionId];
  const expandLabel = intl.formatMessage({ id: "chat.interaction.capsule.expand" });
  const draftSavedLabel = intl.formatMessage({ id: "chat.interaction.capsule.draftSaved" });
  const awaitingLabel = intl.formatMessage({ id: "chat.interaction.capsule.awaiting" });
  const pendingApprovalLabel = intl.formatMessage({
    id: "chat.interaction.capsule.pendingApproval",
  });
  const pendingAnswerLabel = intl.formatMessage({
    id: "chat.interaction.capsule.pendingAnswer",
  });
  const artifactChangedNotice = intl.formatMessage({
    id: "chat.interaction.artifactChangedNotice",
  });

  if (pending.payload.kind === "permission") {
    permissionPromptShownClock.markShown(interactionId, Date.now());
    const permissionPayload = pending.payload;
    const response =
      permissionResponse?.interactionId === interactionId ? permissionResponse : null;
    const request = pendingPermissionToLegacyRequest(sessionId, {
      ...pending,
      payload: pending.payload,
    });
    const permissionTitle = resolvePermissionInteractionTitle(intl, permissionPayload);
    const feedbackDraft = permissionFeedbackDrafts[interactionId] ?? "";
    return (
      <>
        {isCollapsed ? (
          <CollapsedInteractionCapsule
            kind="permission"
            kindLabel={pendingApprovalLabel}
            title={permissionTitle}
            hasDraft={feedbackDraft.trim().length > 0}
            expandLabel={expandLabel}
            draftSavedLabel={draftSavedLabel}
            awaitingLabel={awaitingLabel}
            queueControls={queueControls("capsule")}
            onExpand={() => expandInteraction(interactionId)}
          />
        ) : (
          queueControls("dialog")
        )}
        {/* 连续 permission 会复用输入框焦点状态，按 interaction 重建。
            收起时保持挂载并隐藏：保留反馈草稿、模式选择与工作流设置调整，恢复时原样展开。 */}
        <PermissionDialog
          key={interactionId}
          hidden={isCollapsed}
          request={request}
          permissionMode={currentSnapshot?.config?.mode}
          modeSwitch={pending.payload.modeSwitch}
          workspacePath={workspacePath}
          {...(workspaceIdentity === undefined ? {} : { workspaceIdentity })}
          {...(remoteSessionId === undefined ? {} : { remoteSessionId })}
          {...(workflowSessionModel === undefined ? {} : { workflowSessionModel })}
          isWebRemoteControl={isWebRemoteControl}
          provider={provider}
          responding={response?.pending}
          committedMode={response?.committedMode}
          onCollapse={() => collapseInteraction(interactionId)}
          verifyConclusion={verifyConclusion}
          initialFeedback={feedbackDraft}
          onFeedbackChange={(feedback) => updatePermissionFeedbackDraft(interactionId, feedback)}
          artifactChangedNotice={response?.artifactChanged ? artifactChangedNotice : undefined}
          responseError={
            response?.failed
              ? response.committedMode
                ? intl.formatMessage(
                    { id: "chat.permission.retryCommittedMode" },
                    {
                      mode: intl.formatMessage({ id: `mode.label.glm.${response.committedMode}` }),
                    },
                  )
                : intl.formatMessage({ id: "chat.permission.responseFailed" })
              : undefined
          }
          {...(onOpenCodeViewer
            ? {
                onOpenDocPreview: (path: string) => {
                  // 只读打开右侧预览，绝不修改/关闭当前挂起总卡。
                  onOpenCodeViewer({
                    ...createCodeViewerSourceForWorkspaceFile(path),
                    workspacePath,
                    ...(workspaceIdentity === undefined ? {} : { workspaceIdentity }),
                    ...(remoteSessionId === undefined ? {} : { workspaceRemoteSessionId: remoteSessionId }),
                  });
                },
              }
            : {})}
          onRespond={(_requestId, option: ZCodePermissionOption, feedback, content) => {
            if (permissionResponseFlight.current === interactionId) return;
            permissionResponseFlight.current = interactionId;
            setPermissionResponse({
              interactionId,
              pending: true,
              failed: false,
              artifactChanged: false,
              committedMode: response?.committedMode,
            });
            // content：工作流确认窗里改过的设置，只在放行应答上（docs/dynamic-workflow/launch.md
            // 「Adjusting the settings in the window」）。
            void resolveInteraction(
              interactionId,
              {
                optionId: option.optionId,
                ...(feedback ? { freeText: feedback } : {}),
                ...(content === undefined ? {} : { content }),
              },
              pending.artifactVersion,
            ).then(({ accepted, ackStatus, artifactChanged, committedMode }) => {
              // 已收口过的 interaction 不再上报（双击 / 连点）；规则见 createPermissionPromptShownClock。
              const claim = permissionPromptShownClock.claimReport(interactionId, ackStatus);
              if (platform && claim.report) {
                void reportAppTelemetryEvent(
                  platform,
                  buildPermissionPromptResultTelemetryEvent({
                    sessionId,
                    // anchorRowId 所在轮次的 sourceCommandId，与该轮 agent_step 的 message_id 一致。
                    messageId:
                      pending.anchorRowId === null || !currentSnapshot
                        ? undefined
                        : resolveConversationRewindTarget(
                            currentSnapshot.rows.window,
                            pending.anchorRowId,
                          ).targetMessageId,
                    toolName: permissionPayload.toolName,
                    toolCallId: permissionPayload.toolCallId,
                    option,
                    feedback,
                    fromSubagent: permissionPayload.origin?.kind === "subagent",
                    askMode: currentSnapshot?.config?.mode,
                    modeSwitch: permissionPayload.modeSwitch,
                    shownAt: claim.shownAt,
                    respondedAt: Date.now(),
                    ackStatus,
                  }),
                  "V4InteractionDialogs",
                );
              }
              if (permissionResponseFlight.current !== interactionId) return;
              permissionResponseFlight.current = null;
              setPermissionResponse({
                interactionId,
                pending: false,
                // 产物已变化是独立复验失败：不静默放行，也不展示通用「审批未完成」错误，
                // 由 artifactChangedNotice 明确要求重新审阅后再确认。
                failed: !accepted && !artifactChanged,
                artifactChanged,
                committedMode: committedMode ?? response?.committedMode,
              });
              if (accepted) clearInteractionLocalState(interactionId);
            });
          }}
        />
      </>
    );
  }

  const projectedElicitationRequest = pendingUserInputToElicitationRequest(sessionId, {
    ...pending,
    payload: pending.payload,
  });
  const elicitationRequest = resolveV4ElicitationRequest(
    projectedElicitationRequest,
    botElicitationProgress,
  );
  if (elicitationRequest) {
    const isAskUserQuestion =
      pending.payload.toolName?.trim().toLowerCase() === "askuserquestion" ||
      pending.autoResolution !== undefined;
    const hasDraft = Boolean(
      localElicitationDraft &&
      (localElicitationDraft.questionIndex > 0 ||
        Object.values(localElicitationDraft.drafts ?? {}).some(
          (draft) => draft.selectedValues.length > 0 || draft.customAnswer.trim().length > 0,
        )),
    );
    // 胶囊标题取首题题干；无可读题干时用可读摘要或工具名，绝不回退内部原因英文句。
    const firstQuestionText = elicitationRequest.questions
      ?.map((question) => question.question?.trim())
      .find((question): question is string => Boolean(question));
    const capsuleTitle =
      firstQuestionText ??
      readableInteractionText(elicitationRequest.message, pending.payload.toolName) ??
      pendingAnswerLabel;
    return (
      <>
        {isCollapsed ? (
          <CollapsedInteractionCapsule
            kind="userInput"
            kindLabel={pendingAnswerLabel}
            title={capsuleTitle}
            hasDraft={hasDraft}
            expandLabel={expandLabel}
            draftSavedLabel={draftSavedLabel}
            awaitingLabel={awaitingLabel}
            queueControls={queueControls("capsule")}
            onExpand={() => expandInteraction(interactionId)}
          />
        ) : (
          queueControls("dialog")
        )}
        <ElicitationDialog
          key={buildV4ElicitationProgressKey(elicitationRequest)}
          hidden={isCollapsed}
          request={elicitationRequest}
          initialFormDraft={
            botElicitationProgress?.requestId === elicitationRequest.requestId
              ? undefined
              : localElicitationDraft
          }
          onFormDraftChange={persistElicitationDraft}
          onCollapse={() => collapseInteraction(interactionId)}
          verifyConclusion={verifyConclusion}
          autoResolution={isAskUserQuestion ? pending.autoResolution : undefined}
          onFirstInteraction={
            isAskUserQuestion
              ? (source) => {
                  if (!loggedSnoozeSourceIdsRef.current.has(interactionId)) {
                    loggedSnoozeSourceIdsRef.current.add(interactionId);
                    logger.debug("[v4-interaction] AskUserQuestion 请求暂停自动结束", {
                      interactionId,
                      source,
                    });
                  }
                  autoResolutionIntentRef.current.markInteracted(interactionId);
                  return sendSnoozeOnce(interactionId, Boolean(pending.autoResolution));
                }
              : undefined
          }
          onRespond={(_requestId, action, content) => {
            void resolveInteraction(
              interactionId,
              {
                action,
                ...(content ? { content } : {}),
              },
              resolveExpectedVersion(interactionId, pending.artifactVersion),
            ).then(({ accepted, artifactChanged, artifactVersion }) => {
              if (artifactChanged) {
                markChanged(interactionId, artifactVersion);
                return;
              }
              clearChanged(interactionId);
              if (!accepted) return;
              clearRefreshed(interactionId);
              removeElicitationDraft(interactionId);
              clearInteractionLocalState(interactionId);
            });
          }}
        />
      </>
    );
  }

  const model = pendingUserInputToViewModel({
    ...pending,
    payload: pending.payload,
  });
  const fallbackTitle =
    readableInteractionText(pending.payload.prompt, pending.payload.toolName) ??
    pendingAnswerLabel;
  return (
    <>
      {isCollapsed ? (
        <CollapsedInteractionCapsule
          kind="userInput"
          kindLabel={pendingAnswerLabel}
          title={fallbackTitle}
          hasDraft={false}
          expandLabel={expandLabel}
          draftSavedLabel={draftSavedLabel}
          awaitingLabel={awaitingLabel}
          queueControls={queueControls("capsule")}
          onExpand={() => expandInteraction(interactionId)}
        />
      ) : (
        queueControls("dialog")
      )}
      <V4UserInputDialog
        hidden={isCollapsed}
        model={model}
        verifyConclusion={verifyConclusion}
        onCollapse={() => collapseInteraction(interactionId)}
        onSubmit={(answer) => {
          void resolveInteraction(interactionId, answer, pending.artifactVersion).then(
            ({ accepted }) => {
              if (accepted) clearInteractionLocalState(interactionId);
            },
          );
        }}
      />
    </>
  );
}
