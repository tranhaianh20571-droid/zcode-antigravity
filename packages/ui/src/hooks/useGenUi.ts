import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { remoteHostIdFromWorkspaceIdentity } from "@zcode/shared";
import { useOptionalPlatform } from "./usePlatform.js";
import { useSettings } from "./useSettingService.js";
import {
  useOptionalBaseWorkspaceServices,
  useWorkspaceServicesResolution,
} from "./useWorkspaceServices.js";
import {
  acquireGenUiPage,
  setGenUiMaxRetainedProjects,
  type GenUiCardTarget,
  type RetainedGenUiPage,
} from "@/gen-ui/host.js";

export function useGenUi(
  target: GenUiCardTarget,
  confirm: (prompt: string) => Promise<string | null>,
  retry: number,
) {
  const platformService = useOptionalPlatform();
  const platform = platformService?.genUiSandbox;
  const services = useOptionalBaseWorkspaceServices();
  const { settings } = useSettings({ services: services ?? undefined });
  const state = services?.genUiService;
  const resolution = useWorkspaceServicesResolution(
    target.workspacePath,
    target.remoteSessionId,
    target.workspaceIdentity,
  );
  const files = resolution.services.genUiService;
  const targetKey = JSON.stringify(target);
  const [groupInfo, setGroupInfo] = useState<{ key: string; groupKey: string } | null>(null);
  const [result, setResult] = useState<{
    key: string;
    page: RetainedGenUiPage | null;
    error?: string;
  }>({ key: "", page: null });

  useEffect(() => {
    const limit = settings?.genUiMaxRetainedProjects ?? 8;
    setGenUiMaxRetainedProjects(limit);
  }, [settings?.genUiMaxRetainedProjects]);

  // 项目归属只用于桌面沙箱分组：归属任务取 project:${hostId}:${projectId}（含受管 worktree）；
  // 未归类/默认/草稿任务（projectId == null）统一归入 unassigned:${hostId}，仅占 1 个进程/名额；
  // 仅当 projectService 不可用或查询失败时才回退 workspace:${identity || path}，不向 CLI 传递项目概念。
  useEffect(() => {
    let cancelled = false;
    const fallback = `workspace:${target.workspaceIdentity?.trim() || target.workspacePath}`;
    const projectService = services?.projectService;
    if (!projectService) {
      setGroupInfo({ key: targetKey, groupKey: fallback });
      return;
    }
    const hostId = target.workspaceIdentity
      ? (remoteHostIdFromWorkspaceIdentity(target.workspaceIdentity) ?? "local")
      : "local";
    void projectService
      .readTree({ hostId, includeDeleted: true })
      .then((tree) => {
        if (cancelled) return;
        const task = tree.tasks.find((item) => item.taskId === target.sessionId);
        const groupKey =
          task?.projectId != null
            ? `project:${task.hostId}:${task.projectId}`
            : `unassigned:${hostId}`;
        setGroupInfo({ key: targetKey, groupKey });
      })
      .catch(() => {
        if (!cancelled) setGroupInfo({ key: targetKey, groupKey: fallback });
      });
    return () => {
      cancelled = true;
    };
  }, [services, target.workspacePath, target.workspaceIdentity, target.sessionId, targetKey]);

  const resolvedTarget = useMemo<GenUiCardTarget | null>(() => {
    if (groupInfo?.key !== targetKey) return null;
    return { ...target, processGroupKey: groupInfo.groupKey };
  }, [groupInfo, target, targetKey]);
  const resolvedKey = resolvedTarget
    ? JSON.stringify([targetKey, resolvedTarget.processGroupKey])
    : "";
  const targetRef = useRef(resolvedTarget);
  targetRef.current = resolvedTarget;

  useEffect(() => {
    if (
      !resolvedTarget ||
      !platformService ||
      !platform ||
      !state ||
      !files ||
      !resolution.rpcReady
    ) {
      setResult({ key: resolvedKey, page: null });
      return;
    }
    let cancelled = false;
    const currentTarget = resolvedTarget;
    void acquireGenUiPage({
      target: currentTarget,
      platform,
      state,
      files,
      openExternal: (url) => platformService.openExternal(url),
      watchTaskLifecycle(handlers) {
        const subscription = services?.zcodeTaskService?.onDynamicWorkspaceEvent({
          workspacePath: currentTarget.workspacePath,
          workspaceIdentity: currentTarget.workspaceIdentity,
        })((event) => {
          if (
            event.type !== "workspace_task_list_changed" ||
            event.taskId !== currentTarget.sessionId
          )
            return;
          if (event.reason === "task_deleted") handlers.onDeleted();
          else if (event.reason === "task_archived") handlers.onArchived();
          else if (event.reason === "task_unarchived") handlers.onUnarchived?.();
        });
        return () => subscription?.dispose();
      },
    }).then(
      (owner) => {
        if (!cancelled) {
          if (retry && owner.getSnapshot().phase === "error") owner.retry();
          setResult({ key: resolvedKey, page: owner });
        }
      },
      (error) => {
        if (!cancelled) setResult({ key: resolvedKey, page: null, error: String(error) });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [
    resolvedTarget,
    resolvedKey,
    platformService,
    platform,
    state,
    files,
    services,
    retry,
    resolution.rpcReady,
  ]);
  const page = resolvedKey && resolvedKey === result.key ? result.page : null;
  useLayoutEffect(() => page?.attachConfirmation(confirm), [page, confirm]);
  return {
    page,
    error: resolvedKey && resolvedKey === result.key ? result.error : undefined,
    supported: Boolean(platform),
    online: resolution.rpcReady,
  };
}
