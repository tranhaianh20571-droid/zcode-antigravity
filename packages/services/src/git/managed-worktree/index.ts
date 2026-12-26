export type { GitWorktreeCreateOptions, GitWorktreeRepo } from "./contract.js";
export { WORKTREE_INCLUDE_FILE, createGitWorktreeRepo } from "./gitWorktreeRepo.js";
export { parseWorktreeListPorcelain } from "./worktreeSupport.js";
export type {
  DependencyManagerKind,
  DependencyState,
  DiscoveredWorkerSlot,
  WorkerWorktreeCarriedChanges,
  WorkerWorktreeConflict,
  WorkerWorktreeFileChange,
  WorkerWorktreeGitOps,
  WorkerWorktreeMergeOutcome,
  WorkerWorktreeSlotMarker,
  WorkerWorktreeSource,
} from "./workerWorktreeOps.js";
export {
  createWorkerWorktreeGitOps,
  isManagedWorkerWorktreePath,
  sameWorkerWorktreePath,
} from "./workerWorktreeOps.js";
export {
  isCrossDriveDependencyStore,
  runOfflineDependencyInstall,
} from "./workerWorktreeDeps.js";
