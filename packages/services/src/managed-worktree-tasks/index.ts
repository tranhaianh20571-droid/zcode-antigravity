export * from "./contract.js";
export { createManagedWorktreeServices } from "./service.js";
export {
  createWorkerWorktreeHostService,
  WORKER_WORKTREE_IDLE_TTL_MS_DEFAULT,
  WORKER_WORKTREE_MAX_GLOBAL_DEFAULT,
  WORKER_WORKTREE_MAX_PER_REPO_DEFAULT,
  type WorkerWorktreeHostService,
  type WorkerWorktreeServiceOptions,
} from "./worker-worktree-service.js";
export { createManagedWorktreeRouter, type ManagedWorktreeRouter } from "./router.js";
export type { ManagedWorktreeCommand, ManagedWorktreeServicePorts } from "./ports.js";
export {
  createWorktreeRemovalGate,
  WORKTREE_REMOVING_ERROR,
  type WorktreeRemovalGate,
} from "./removal-gate.js";
