import type { ClaudeMemService, ClaudeMemUninstallOptions } from "./claudeMemService.js";
import { type IMemoryService } from "./memory.js";

/**
 * 创建 Memory 服务实例。
 * 原生文件记忆（~/.claude/memory/MEMORY.md、cli/memories/projects）已彻底移除；
 * 唯一记忆后端为 `claude-mem`。
 */
export function createMemoryService(options?: {
  readonly claudeMem?: ClaudeMemService;
}): IMemoryService {
  const claudeMem = options?.claudeMem;
  return {
    ...(claudeMem
      ? {
          getClaudeMemStatus: () => claudeMem.getStatus(),
          installClaudeMem: (input: Parameters<ClaudeMemService["installAndConfigure"]>[0]) =>
            claudeMem.installAndConfigure(input),
          upgradeClaudeMemBun: () => claudeMem.upgradeBun(),
          checkClaudeMemPluginUpdate: (checkOptions?: { readonly force?: boolean }) =>
            claudeMem.checkPluginUpdate(checkOptions),
          upgradeClaudeMemPlugin: () => claudeMem.upgradePlugin(),
          pruneClaudeMemStorage: (pruneOptions?: { readonly forceVacuum?: boolean }) =>
            claudeMem.pruneStorage(pruneOptions),
          clearClaudeMemProject: (project: string) => claudeMem.clearProjectMemories(project),
          startClaudeMemWorker: () => claudeMem.startWorker(),
          stopClaudeMemWorker: () => claudeMem.stopWorker(),
          restartClaudeMemWorker: () => claudeMem.restartWorker(),
          checkClaudeMemHealth: () => claudeMem.checkHealth(),
          diagnoseClaudeMem: () => claudeMem.diagnose(),
          setClaudeMemEnabled: (enabled: boolean) => claudeMem.setEnabled(enabled),
          updateClaudeMemSettings: (patch: Parameters<ClaudeMemService["updateSettings"]>[0]) =>
            claudeMem.updateSettings(patch),
          uninstallClaudeMem: (uninstallOptions?: ClaudeMemUninstallOptions) =>
            claudeMem.uninstall(uninstallOptions),
          listClaudeMemProjects: () => claudeMem.listProjects(),
          searchClaudeMemObservations: (
            input?: Parameters<ClaudeMemService["searchObservations"]>[0],
          ) => claudeMem.searchObservations(input),
          getClaudeMemObservation: (
            id: string | number,
            options?: Parameters<ClaudeMemService["getObservation"]>[1],
          ) => claudeMem.getObservation(id, options),
          deleteClaudeMemObservation: (
            id: string | number,
            options?: Parameters<ClaudeMemService["deleteObservation"]>[1],
          ) => claudeMem.deleteObservation(id, options),
        }
      : {}),
  };
}
