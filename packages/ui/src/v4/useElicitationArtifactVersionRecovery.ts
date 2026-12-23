import { useCallback, useState } from "react";

/**
 * 审阅产物在挂起期间变化时，用 ACK 带回的当前版本覆盖下一次确认的 expectedArtifactVersion。
 * 首次点击只提示重新审阅，不提交批准；再次确认使用新版本，旧 reviewGate 由 handler 复验拒绝并促模型重提。
 */
export function useElicitationArtifactVersionRecovery() {
  // 审批前复验失败的提示按 interactionId 记录。
  const [changedId, setChangedId] = useState<string | null>(null);
  const [refreshedVersions, setRefreshedVersions] = useState<Record<string, string>>({});

  const markChanged = useCallback((interactionId: string, artifactVersion: string | undefined) => {
    setChangedId(interactionId);
    if (!artifactVersion) return;
    setRefreshedVersions((current) => ({ ...current, [interactionId]: artifactVersion }));
  }, []);

  const clearChanged = useCallback((interactionId: string) => {
    setChangedId((current) => (current === interactionId ? null : current));
  }, []);

  const clearRefreshed = useCallback((interactionId: string) => {
    setRefreshedVersions((current) => {
      if (!(interactionId in current)) return current;
      const next = { ...current };
      delete next[interactionId];
      return next;
    });
  }, []);

  const resolveExpectedVersion = useCallback(
    (interactionId: string, pendingVersion: string | undefined) =>
      refreshedVersions[interactionId] ?? pendingVersion,
    [refreshedVersions],
  );

  return { changedId, markChanged, clearChanged, clearRefreshed, resolveExpectedVersion };
}
