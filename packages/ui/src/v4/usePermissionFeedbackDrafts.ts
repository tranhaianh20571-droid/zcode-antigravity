import { useCallback, useState } from "react";

/** 反馈/修改意见草稿按 interactionId 保留：收起胶囊再展开后恢复，不写主会话历史。 */
export function usePermissionFeedbackDrafts() {
  const [drafts, setDrafts] = useState<Record<string, string>>({});

  const updateDraft = useCallback((interactionId: string, feedback: string) => {
    setDrafts((current) =>
      current[interactionId] === feedback ? current : { ...current, [interactionId]: feedback },
    );
  }, []);

  const clearDraft = useCallback((interactionId: string) => {
    setDrafts((current) => {
      if (!(interactionId in current)) return current;
      const next = { ...current };
      delete next[interactionId];
      return next;
    });
  }, []);

  return { drafts, updateDraft, clearDraft };
}
