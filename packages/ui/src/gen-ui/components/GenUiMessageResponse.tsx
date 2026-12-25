import { memo, useMemo, useState } from "react";
import { MessageResponse, type MessageResponseProps } from "@/components/ai-elements/message.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { projectGenUiReferences } from "../domain/references.js";
import { GenUiCard } from "./GenUiCard.js";
export const GenUiMessageResponse = memo(function GenUiMessageResponse({
  completed,
  messageKey,
  ...props
}: MessageResponseProps & { completed: boolean; messageKey: string }) {
  const { intl } = useZCodeIntl();
  // 新鲜度闸门：仅记录本挂载周期内曾观察到未完成态（流式生成中）的消息；
  // 历史会话/切换会话/重载/Fork 首帧即 completed=true，allowAutoFix 恒为 false。
  const [sawIncomplete, setSawIncomplete] = useState(!completed);
  if (!completed && !sawIncomplete) setSawIncomplete(true);
  const allowAutoFix = completed && sawIncomplete;
  const parts = useMemo(
    () =>
      projectGenUiReferences(typeof props.children === "string" ? props.children : "", completed),
    [props.children, completed],
  );
  const targets = useMemo(
    () =>
      parts.map((part) =>
        part.kind === "ui" && props.workspacePath && props.sessionId
          ? {
              workspacePath: props.workspacePath,
              workspaceIdentity: props.workspaceIdentity,
              remoteSessionId: props.workspaceRemoteSessionId,
              sessionId: props.sessionId,
              path: part.reference.path,
              instanceKey: `${messageKey}:${part.offset}`,
              ...(allowAutoFix ? { allowAutoFix: true } : {}),
            }
          : null,
      ),
    [
      parts,
      props.workspacePath,
      props.workspaceIdentity,
      props.workspaceRemoteSessionId,
      props.sessionId,
      messageKey,
      allowAutoFix,
    ],
  );
  return parts.map((part, index) =>
    part.kind === "text" ? (
      <MessageResponse {...props} key={`text:${index}`}>
        {part.text}
      </MessageResponse>
    ) : part.kind === "ui" && targets[index] ? (
      <GenUiCard
        key={`${messageKey}:${part.offset}`}
        reference={part.reference}
        target={targets[index]!}
      />
    ) : (
      <div
        key={`status:${index}`}
        className="my-3 rounded-xl border border-panel-border p-3 text-ui-sm text-foreground-subtle"
      >
        {intl.formatMessage({
          id:
            part.kind === "pending"
              ? props.streaming
                ? "genUi.waiting"
                : "genUi.incomplete"
              : "genUi.invalid",
        })}
      </div>
    ),
  );
});
