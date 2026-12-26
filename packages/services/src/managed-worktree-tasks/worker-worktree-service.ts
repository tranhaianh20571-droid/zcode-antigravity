// Host 侧 Worker 受管 worktree 编排服务（docs/specs/worker-optional-worktree-isolation.md §2.5–§2.7、§4.1）。
// 唯一所有者：设备侧 Host 内存持有活跃/近期关闭的 Worker 记录（records）与 operationId 幂等结果；
// Warm 空闲池、LRU/TTL 与依赖准备委托给 worker-worktree-warm-pool.ts（无重叠的第二份活跃状态表）。
// 重启后以受管目录 git admin 目录内的 zcode-worker-warm 标记重建：warm 标记进热池，active 标记直接恢复 WorkerRecord，
// leftover 标记不进入热池也不视为活跃（留给 Settings 的 git scan 作为残留目录展示与清理）。
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { isSamePath } from "@zcode/shared/managed-worktree";
import type {
  ManagedWorktreeWorkerSlot,
  WorkerWorktreeAcquireResult,
  WorkerWorktreeConflict,
  WorkerWorktreeDiscardResult,
  WorkerWorktreeInspectResult,
  WorkerWorktreeMergeResult,
} from "@zcode/shared";
import {
  isCrossDriveDependencyStore,
  runOfflineDependencyInstall,
  type DependencyManagerKind,
  type WorkerWorktreeCarriedChanges,
  type WorkerWorktreeGitOps,
} from "#src/git/managed-worktree/index.js";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import type { WorktreeRemovalGate } from "./removal-gate.js";
import {
  createWorkerWarmPool,
  ensureWorkerSlotDependencies,
  sampleWorkerDirtyBaseline,
  summarizeWorkerFiles,
  type WorkerWorktreeDependencyInstaller,
} from "./worker-worktree-warm-pool.js";

export type { WorkerWorktreeDependencyInstaller } from "./worker-worktree-warm-pool.js";

const log = createServiceLogger("worker-worktree");

export const WORKER_WORKTREE_MAX_PER_REPO_DEFAULT = 2;
export const WORKER_WORKTREE_MAX_GLOBAL_DEFAULT = 4;
export const WORKER_WORKTREE_IDLE_TTL_MS_DEFAULT = 7 * 24 * 60 * 60 * 1000;
const BATCH_BASELINE_TTL_MS = 10 * 60 * 1000;
const MAX_OPERATION_RESULTS_PER_RECORD = 32;

export interface WorkerWorktreeServiceOptions {
  git: WorkerWorktreeGitOps;
  maxPerRepo?: number;
  maxGlobal?: number;
  idleTtlMs?: number;
  now?: () => number;
  removalGate?: WorktreeRemovalGate;
  hasTerminalsUnder?: (path: string) => Promise<boolean>;
  /**
   * 复用受管 worktree 删除的 session/releaseUnderDirectory 通道：卸载 cwd 位于该 worktree 内的驻留会话
   * 与子代理运行时（含后台 Bash 进程树收尾）；忙时返回 busy，绝不强杀、绝不触及其它目录。
   */
  releaseSessionsUnder?: (directory: string) => Promise<{ released: string[]; busy: string[] }>;
  removeWarmSlot?: (sourceRoot: string, worktreeRoot: string) => Promise<void>;
  installDependencies?: WorkerWorktreeDependencyInstaller;
  isCrossDrive?: (worktreeRoot: string, manager: DependencyManagerKind) => boolean;
  /** 槽位集合变化（创建 / 回收 / 丢弃 / 淘汰 / removal-leftover）时通知 Settings inventory 刷新。 */
  onWorktreesChanged?: () => void;
}

interface WorkerRecord {
  sessionId: string;
  agentId: string;
  /** 首次 acquire 的代次（Host 槽位绑定键），SendMessage 续接不改变它。 */
  executionId: string;
  workspaceKey: string;
  workspacePath: string;
  sourceRoot: string;
  checkoutRoot: string;
  relativeCwd: string;
  worktreeRoot: string;
  bucketDir: string;
  baselineHead: string;
  baselineTreeOid: string;
  dependencyFingerprint: string | null;
  status: "active" | "merged" | "discarded";
  operationResults: Map<string, WorkerWorktreeMergeResult>;
  /**
   * 冲突自动返工额度记账：键为 (冲突时主工作区 mainTreeOid + 冲突路径集合)。
   * 同一事件默认预算 1 轮；主工作区发生新合入（mainTreeOid 改变）自动重置预算；
   * userAuthorizedRework=true 每次为当前事件追加 1 轮已被用户授权的额度（当次立即消费）。
   */
  conflictBudget?: {
    mainTreeOid: string;
    conflictKey: string;
    conflictCount: number;
    extraGrants: number;
  };
  warmReused: boolean;
  lastUsedAt: number;
}

interface BatchBaseline {
  workspaceKey: string;
  sourceRoot: string;
  head: string;
  changes: WorkerWorktreeCarriedChanges;
  createdAt: number;
}

export interface WorkerWorktreeHostService {
  acquire(input: {
    workspaceKey: string;
    workspacePath: string;
    sessionId: string;
    agentId: string;
    executionId: string;
    batchId?: string;
  }): Promise<WorkerWorktreeAcquireResult>;
  inspect(input: {
    sessionId: string;
    agentId: string;
    executionId: string;
    workspaceKey?: string;
    includePatch?: boolean;
    maxBytes?: number;
  }): Promise<WorkerWorktreeInspectResult>;
  merge(input: {
    sessionId: string;
    agentId: string;
    executionId: string;
    operationId: string;
    workspaceKey?: string;
    commitMode?: "patch" | "commit";
    commitMessage?: string;
    userAuthorizedRework?: boolean;
  }): Promise<WorkerWorktreeMergeResult>;
  discard(input: {
    sessionId: string;
    agentId: string;
    executionId: string;
    operationId?: string;
    workspaceKey?: string;
  }): Promise<WorkerWorktreeDiscardResult>;
  /** 从受管目录与 git worktree admin 标记重建内存槽位索引（幂等）。 */
  hydrate(): Promise<void>;
  listWarmSlots(): Array<{
    key: string;
    sourceRoot: string;
    worktreeRoot: string;
    lastUsedAt: number;
    pinned: boolean;
  }>;
  /** 供 ManagedWorktreeInventoryService 附加只读 workerSlot 元数据（键为 worktreeRoot）。 */
  listSlotMetadata(): Promise<Map<string, ManagedWorktreeWorkerSlot>>;
  /** 判断某个受管 worktree 是否被活跃/未合并 Worker 占用（防自动回收与误删）。 */
  isWorktreePinned(worktreeRoot: string): boolean;
  /** 设置页手动删除某个受管目录成功后同步丢弃内存记录。 */
  forgetWorktree(worktreeRoot: string): void;
}

function isSameWorkerTarget(record: WorkerRecord, input: {
  sessionId: string;
  agentId: string;
  executionId: string;
  workspaceKey?: string;
}): boolean {
  return (
    record.sessionId === input.sessionId &&
    record.agentId === input.agentId &&
    record.executionId === input.executionId &&
    (!input.workspaceKey || record.workspaceKey === input.workspaceKey)
  );
}

export function createWorkerWorktreeHostService(
  options: WorkerWorktreeServiceOptions,
): WorkerWorktreeHostService {
  const git = options.git;
  const now = options.now ?? Date.now;
  const removalGate = options.removalGate;
  const hasTerminalsUnder = options.hasTerminalsUnder;
  const releaseSessionsUnder = options.releaseSessionsUnder;
  const installDependencies = options.installDependencies ?? runOfflineDependencyInstall;
  const isCrossDrive = options.isCrossDrive ?? isCrossDriveDependencyStore;
  const removeWarmSlot =
    options.removeWarmSlot ??
    ((sourceRoot: string, worktreeRoot: string) =>
      git.removeWorktreeDirectory(sourceRoot, worktreeRoot));

  const records = new Map<string, WorkerRecord>();
  const batchBaselines = new Map<string, BatchBaseline>();
  const sourceQueues = new Map<string, Promise<unknown>>();
  let hydrated = false;
  let hydrating: Promise<void> | null = null;

  function notifyChanged(): void {
    options.onWorktreesChanged?.();
  }

  function recordKey(sessionId: string, agentId: string): string {
    return `${sessionId}\u0000${agentId}`;
  }

  function enqueueBySource<T>(sourceRoot: string, task: () => Promise<T>): Promise<T> {
    const queueKey = process.platform === "win32" ? sourceRoot.toLowerCase() : sourceRoot;
    const previous = sourceQueues.get(queueKey) ?? Promise.resolve();
    const next = previous.then(task, task);
    sourceQueues.set(queueKey, next);
    return next.finally(() => {
      if (sourceQueues.get(queueKey) === next) sourceQueues.delete(queueKey);
    });
  }

  const warmPool = createWorkerWarmPool({
    git,
    now,
    maxPerRepo: options.maxPerRepo ?? WORKER_WORKTREE_MAX_PER_REPO_DEFAULT,
    maxGlobal: options.maxGlobal ?? WORKER_WORKTREE_MAX_GLOBAL_DEFAULT,
    idleTtlMs: options.idleTtlMs ?? WORKER_WORKTREE_IDLE_TTL_MS_DEFAULT,
    ...(removalGate ? { removalGate } : {}),
    ...(hasTerminalsUnder ? { hasTerminalsUnder } : {}),
    ...(releaseSessionsUnder ? { releaseSessionsUnder } : {}),
    removeWarmSlot,
    onChanged: notifyChanged,
  });

  async function hydrate(): Promise<void> {
    if (hydrated) return;
    if (hydrating) return await hydrating;
    hydrating = (async () => {
      const discovered = await git.listWorkerSlotDirectories().catch((error: unknown) => {
        log.warn(undefined, "扫描受管目录重建 Warm 槽位失败", {
          error: error instanceof Error ? error.message : String(error),
        });
        return [];
      });
      warmPool.hydrateFromEntries(discovered);
      for (const entry of discovered) {
        if (entry.marker.kind !== "active" || removalGate?.isRemoving(entry.worktreeRoot)) continue;
        const { sessionId, agentId, executionId, baselineTreeOid, baselineHead } = entry.marker;
        if (!sessionId || !agentId || !executionId || !baselineTreeOid || !baselineHead) continue;
        if (records.has(recordKey(sessionId, agentId))) continue;
        if ([...records.values()].some((rec) => isSamePath(rec.worktreeRoot, entry.worktreeRoot))) {
          continue;
        }
        const workspacePath = entry.marker.workspacePath ?? entry.sourceRoot;
        const resolvedMain = await git.resolveSource(workspacePath).catch(() => null);
        const checkoutRoot = resolvedMain?.checkoutRoot ?? entry.sourceRoot;
        const relativeCwd =
          entry.marker.relativeCwd !== undefined
            ? entry.marker.relativeCwd
            : relative(checkoutRoot, workspacePath);
        records.set(recordKey(sessionId, agentId), {
          sessionId,
          agentId,
          executionId,
          workspaceKey: entry.marker.workspaceKey,
          workspacePath,
          sourceRoot: entry.sourceRoot,
          checkoutRoot,
          relativeCwd: isAbsolute(relativeCwd) || relativeCwd.startsWith("..") ? "" : relativeCwd,
          worktreeRoot: entry.worktreeRoot,
          bucketDir: entry.bucketDir,
          baselineHead,
          baselineTreeOid,
          dependencyFingerprint: entry.marker.dependencyFingerprint ?? null,
          status: "active",
          operationResults: new Map(),
          warmReused: false,
          lastUsedAt: entry.marker.lastUsedAt,
        });
      }
      hydrated = true;
    })().finally(() => {
      hydrating = null;
    });
    await hydrating;
  }

  function findActiveRecord(input: {
    sessionId: string;
    agentId: string;
    executionId: string;
    workspaceKey?: string;
  }): WorkerRecord | null {
    const record = records.get(recordKey(input.sessionId, input.agentId));
    if (!record || record.status !== "active") return null;
    return isSameWorkerTarget(record, input) ? record : null;
  }

  function cacheOperationResult(record: WorkerRecord, result: WorkerWorktreeMergeResult): void {
    record.operationResults.set(result.operationId, result);
    while (record.operationResults.size > MAX_OPERATION_RESULTS_PER_RECORD) {
      const oldest = record.operationResults.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      record.operationResults.delete(oldest);
    }
  }

  async function releaseWorkerSessions(record: WorkerRecord): Promise<{ busy: string[]; error?: string }> {
    if (hasTerminalsUnder && (await hasTerminalsUnder(record.worktreeRoot))) {
      return { busy: ["terminal"], error: "Close the terminals running in this Worker worktree first." };
    }
    if (!releaseSessionsUnder) return { busy: [] };
    try {
      const result = await releaseSessionsUnder(record.worktreeRoot);
      if (result.busy.length > 0) {
        return {
          busy: result.busy,
          error: `Worker sessions are still active: ${result.busy.join(", ")}`,
        };
      }
      return { busy: [] };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      // 无法确认驻留会话已退出时 fail-closed，绝不直接删目录或重置热槽位。
      return { busy: ["release-unverified"], error: detail };
    }
  }

  /** 回收为热槽位失败时，把磁盘标记改为 leftover，避免重启把未清理目录复活为活跃 Worker 或热槽位。 */
  async function writeLeftoverMarker(record: WorkerRecord): Promise<void> {
    await git
      .writeSlotMarker(record.worktreeRoot, {
        kind: "leftover",
        workspaceKey: record.workspaceKey,
        sourceRoot: record.sourceRoot,
        lastUsedAt: now(),
      })
      .catch(() => undefined);
  }

  function cleanupBatchBaselines(): void {
    const cutoff = now() - BATCH_BASELINE_TTL_MS;
    for (const [batchId, baseline] of batchBaselines) {
      if (baseline.createdAt < cutoff) batchBaselines.delete(batchId);
    }
  }

  return {
    hydrate,

    async acquire(input) {
      await hydrate();
      cleanupBatchBaselines();
      await warmPool.evict();
      const source = await git.resolveSource(input.workspacePath);
      if (!source) return { ok: false, code: "not-repository" };
      return await enqueueBySource(source.sourceRoot, async () => {
        // 同一执行重复 acquire（例如 RPC 超时重试）直接返回已绑定的槽位，不重复分配目录。
        const existing = findActiveRecord(input);
        if (existing) {
          return {
            ok: true,
            worktreeRoot: existing.worktreeRoot,
            cwd: existing.relativeCwd
              ? join(existing.worktreeRoot, existing.relativeCwd)
              : existing.worktreeRoot,
            baselineHead: existing.baselineHead,
            baselineTreeOid: existing.baselineTreeOid,
            carriedCount: 0,
            hasDependencies: await git.hasDependencies(existing.worktreeRoot),
            warmReused: existing.warmReused,
          };
        }

        const head = await git.resolveHead(source.checkoutRoot);
        if (!head) return { ok: false, code: "head-unavailable" };

        // 同批隔离 Worker 共享同一脏基线快照（同一 workspaceKey + 源仓库 + batchId）。
        let baseline: BatchBaseline | undefined;
        if (input.batchId) {
          const cached = batchBaselines.get(input.batchId);
          if (
            cached &&
            cached.workspaceKey === input.workspaceKey &&
            isSamePath(cached.sourceRoot, source.sourceRoot)
          ) {
            baseline = cached;
          }
        }

        let worktreeRoot = "";
        let bucketDir = "";
        let warmReused = false;
        let previousFingerprint: string | null = null;
        let previousInstalled = false;
        const baseHead = baseline?.head ?? head;
        const sourceDependencyState = await git.computeDependencyState(source.checkoutRoot);
        const warm = await warmPool.take(input.workspaceKey, source.sourceRoot);
        if (warm) {
          worktreeRoot = warm.worktreeRoot;
          bucketDir = warm.bucketDir;
          previousFingerprint = warm.dependencyFingerprint;
          previousInstalled = warm.hasDependencies;
          warmReused = true;
          try {
            // 复用前刷新到目标基线 HEAD 并清掉上次遗留的非忽略改动；保留被忽略的依赖与构建产物。
            await git.resetWorktreeToWarm(worktreeRoot, source.sourceRoot, baseHead);
          } catch (error) {
            log.warn(undefined, "Warm 槽位刷新失败，删除该槽位后退回新建受管 worktree", {
              worktreeRoot: warm.worktreeRoot,
              error: error instanceof Error ? error.message : String(error),
            });
            warmReused = false;
            previousFingerprint = null;
            previousInstalled = false;
            await removeWarmSlot(source.sourceRoot, warm.worktreeRoot).catch(() => undefined);
          }
        }
        if (!warmReused) {
          const location = await git.allocateLocation(source.sourceRoot);
          worktreeRoot = location.worktreeRoot;
          bucketDir = location.bucketDir;
          const created = await git.createDetachedWorktree(source, worktreeRoot, baseHead);
          if (!created.ok) {
            await git.rollbackCreate(source.sourceRoot, bucketDir, worktreeRoot);
            return { ok: false, code: "worktree-create-failed", detail: created.detail };
          }
        }

        try {
          let changes: WorkerWorktreeCarriedChanges;
          let resolvedHead = baseHead;
          if (baseline) {
            changes = baseline.changes;
          } else {
            const sampled = await sampleWorkerDirtyBaseline(git, source.checkoutRoot);
            if (!sampled) {
              throw new Error("worktree.head-unavailable");
            }
            resolvedHead = sampled.head;
            changes = sampled.changes;
          }
          // 复用热槽位时 reset 用的是 baseHead；若采样 HEAD 晚于它且非 batch 复用，需对齐到采样 HEAD。
          if (resolvedHead !== baseHead) {
            await git.resetWorktreeToWarm(worktreeRoot, source.sourceRoot, resolvedHead);
          }
          await git.applyDirtyChanges(source.checkoutRoot, bucketDir, worktreeRoot, changes);
          await git.copyIncludedFiles(source.sourceRoot, worktreeRoot);
          const depOutcome = await ensureWorkerSlotDependencies({
            git,
            installDependencies,
            isCrossDrive,
            worktreeRoot,
            warmReused,
            previousFingerprint,
            previousInstalled,
            sourceFingerprint: sourceDependencyState.fingerprint,
            sourceManager: sourceDependencyState.manager,
            worktreeFingerprint: (await git.computeDependencyState(worktreeRoot)).fingerprint,
          });
          const baselineTreeOid = await git.computeTreeOid(worktreeRoot);
          if (input.batchId && !baseline) {
            batchBaselines.set(input.batchId, {
              workspaceKey: input.workspaceKey,
              sourceRoot: source.sourceRoot,
              head: resolvedHead,
              changes,
              createdAt: now(),
            });
          }
          const lastUsedAt = now();
          const record: WorkerRecord = {
            sessionId: input.sessionId,
            agentId: input.agentId,
            executionId: input.executionId,
            workspaceKey: input.workspaceKey,
            workspacePath: input.workspacePath,
            sourceRoot: source.sourceRoot,
            checkoutRoot: source.checkoutRoot,
            relativeCwd: source.relativeCwd,
            worktreeRoot,
            bucketDir,
            baselineHead: resolvedHead,
            baselineTreeOid,
            dependencyFingerprint: depOutcome.dependencyFingerprint,
            status: "active",
            operationResults: new Map(),
            warmReused,
            lastUsedAt,
          };
          await git.writeSlotMarker(worktreeRoot, {
            kind: "active",
            workspaceKey: input.workspaceKey,
            sourceRoot: source.sourceRoot,
            lastUsedAt,
            dependencyFingerprint: depOutcome.dependencyFingerprint,
            sessionId: input.sessionId,
            agentId: input.agentId,
            executionId: input.executionId,
            baselineTreeOid,
            baselineHead: resolvedHead,
            workspacePath: input.workspacePath,
            relativeCwd: source.relativeCwd,
          });
          records.set(recordKey(input.sessionId, input.agentId), record);
          notifyChanged();
          return {
            ok: true,
            worktreeRoot: record.worktreeRoot,
            cwd: record.relativeCwd ? join(record.worktreeRoot, record.relativeCwd) : record.worktreeRoot,
            baselineHead: record.baselineHead,
            baselineTreeOid,
            carriedCount: changes.count,
            hasDependencies: depOutcome.hasDependencies,
            dependencyStatus: depOutcome.dependencyStatus,
            ...(depOutcome.dependencyNote ? { dependencyNote: depOutcome.dependencyNote } : {}),
            ...(warmReused ? { warmReused: true } : {}),
          };
        } catch (error) {
          // 分配后任一步失败：回收本次占用的目录并返回明确 fail-closed 错误，绝不留下无主目录。
          if (worktreeRoot && bucketDir) {
            await git.rollbackCreate(source.sourceRoot, bucketDir, worktreeRoot).catch(() => undefined);
          }
          return {
            ok: false,
            code: "carry-failed",
            detail: error instanceof Error ? error.message : String(error),
          };
        }
      });
    },

    async inspect(input) {
      await hydrate();
      const record = findActiveRecord(input);
      if (!record) {
        const prior = records.get(recordKey(input.sessionId, input.agentId));
        if (prior && prior.executionId === input.executionId && prior.status !== "active") {
          return {
            status: prior.status,
            files: [],
            summary: `Worker worktree already ${prior.status}.`,
          };
        }
        return { status: "missing", files: [], summary: "Worker worktree record not found." };
      }
      if (await git.isRemovalLeftover(record.worktreeRoot)) {
        record.status = "discarded";
        warmPool.forget(record.worktreeRoot);
        return { status: "missing", files: [], summary: "Worker worktree directory is missing." };
      }
      try {
        const currentTreeOid = await git.computeTreeOid(record.worktreeRoot);
        if (currentTreeOid === record.baselineTreeOid) {
          return { status: "clean", files: [], summary: "No net changes." };
        }
        const { files, patch } = await git.listNetChanges(
          record.worktreeRoot,
          record.baselineTreeOid,
          currentTreeOid,
          {
            ...(input.includePatch ? { includePatch: true } : {}),
            ...(input.maxBytes ? { maxBytes: input.maxBytes } : {}),
          },
        );
        return {
          status: "has_changes",
          files,
          summary: summarizeWorkerFiles(files),
          ...(patch !== undefined ? { patch } : {}),
        };
      } catch (error) {
        return {
          status: "missing",
          files: [],
          summary: `Worker worktree could not be read: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    },

    async merge(input) {
      await hydrate();
      const record = records.get(recordKey(input.sessionId, input.agentId));
      if (!record || !isSameWorkerTarget(record, input)) {
        return {
          status: "failed",
          operationId: input.operationId,
          code: "worker-worktree-missing",
        };
      }
      return await enqueueBySource(record.sourceRoot, async () => {
        // 幂等缓存只存已确定生效的 merged / conflict 结果；busy / 环境瞬时失败不缓存，允许同 operationId 重试。
        const cached = record.operationResults.get(input.operationId);
        if (cached) return cached;
        if (record.status !== "active") {
          return {
            status: "failed",
            operationId: input.operationId,
            code: "worker-worktree-closed",
            detail: `Worker worktree is already ${record.status}.`,
          };
        }
        const leasedHere = !removalGate || removalGate.acquire(record.worktreeRoot);
        if (!leasedHere) {
          return {
            status: "failed",
            operationId: input.operationId,
            code: "worktree-removing",
            detail: "Worktree is being removed or leased by another operation.",
          };
        }
        try {
          // 合入成功后槽位会立即重置复用；先卸载并等待本 Worker 驻留会话/子进程退出，避免重置时仍有进程写盘。
          const released = await releaseWorkerSessions(record);
          if (released.busy.length > 0) {
            return {
              status: "failed",
              operationId: input.operationId,
              code: "worker-busy",
              detail: released.error ?? "Worker processes are still running in the worktree.",
            };
          }
          const currentTreeOid = await git.computeTreeOid(record.worktreeRoot);
          if (currentTreeOid === record.baselineTreeOid) {
            const cleaned = await warmPool.putFromActive(record, record.worktreeRoot);
            if (!cleaned) await writeLeftoverMarker(record);
            record.status = "merged";
            const zero: WorkerWorktreeMergeResult = {
              status: "merged",
              operationId: input.operationId,
              appliedFiles: [],
              cleaned,
            };
            cacheOperationResult(record, zero);
            return zero;
          }
          const outcome = await git.mergeIntoMain(
            {
              checkoutRoot: record.checkoutRoot,
              sourceRoot: record.sourceRoot,
              relativeCwd: record.relativeCwd,
            },
            {
              baselineTreeOid: record.baselineTreeOid,
              workerTreeOid: currentTreeOid,
              ...(input.commitMode ? { commitMode: input.commitMode } : {}),
              ...(input.commitMessage ? { commitMessage: input.commitMessage } : {}),
            },
          );
          if (outcome.status === "merged") {
            const cleaned = await warmPool.putFromActive(record, record.worktreeRoot);
            if (!cleaned) await writeLeftoverMarker(record);
            record.status = "merged";
            const merged: WorkerWorktreeMergeResult = {
              status: "merged",
              operationId: input.operationId,
              appliedFiles: outcome.appliedFiles,
              ...(outcome.commitSha ? { commitSha: outcome.commitSha } : {}),
              cleaned,
            };
            cacheOperationResult(record, merged);
            return merged;
          }
          if (outcome.status === "conflict") {
            record.lastUsedAt = now();
            const mainTreeOid = outcome.mainTreeOid;
            const conflictKey = outcome.conflicts
              .map((item) => item.path)
              .sort()
              .join("\u0000");
            const prev = record.conflictBudget;
            // 主工作区树 OID 变化（如返工期间其它 Worker 合入了新改动）视为新冲突事件，重新给 1 轮自动额度。
            const nextBudget =
              !prev || prev.mainTreeOid !== mainTreeOid || prev.conflictKey !== conflictKey
                ? { mainTreeOid, conflictKey, conflictCount: 1, extraGrants: 0 }
                : { ...prev, conflictCount: prev.conflictCount + 1 };
            if (input.userAuthorizedRework) nextBudget.extraGrants += 1;
            record.conflictBudget = nextBudget;
            const reworkRoundsUsed = nextBudget.conflictCount - 1;
            const autoReworkAvailable = reworkRoundsUsed < 1 + nextBudget.extraGrants;
            const conflict: WorkerWorktreeMergeResult = {
              status: "conflict",
              operationId: input.operationId,
              conflicts: outcome.conflicts satisfies WorkerWorktreeConflict[],
              autoReworkAvailable,
              requiresUserDecision: !autoReworkAvailable,
              reworkRoundsUsed,
            };
            cacheOperationResult(record, conflict);
            return conflict;
          }
          return {
            status: "failed",
            operationId: input.operationId,
            code: outcome.code,
            ...(outcome.detail ? { detail: outcome.detail } : {}),
            ...(outcome.unrecoveredPaths ? { unrecoveredPaths: outcome.unrecoveredPaths } : {}),
          };
        } finally {
          if (removalGate) removalGate.release(record.worktreeRoot);
        }
      });
    },

    async discard(input) {
      await hydrate();
      const record = records.get(recordKey(input.sessionId, input.agentId));
      if (!record || !isSameWorkerTarget(record, input) || record.status !== "active") {
        return { status: "already_absent" as const };
      }
      return await enqueueBySource(record.sourceRoot, async () => {
        if (record.status !== "active") {
          return { status: "already_absent" as const };
        }
        if (removalGate && !removalGate.acquire(record.worktreeRoot)) {
          return { status: "busy" as const, detail: "removing" };
        }
        try {
          const released = await releaseWorkerSessions(record);
          if (released.busy.length > 0) {
            return {
              status: "busy" as const,
              ...(released.error ? { detail: released.error } : {}),
            };
          }
          const cleaned = await warmPool.putFromActive(record, record.worktreeRoot);
          if (cleaned) {
            record.status = "discarded";
            return { status: "discarded" as const };
          }
          // 重置失败（多为 Windows 文件锁）：尝试直接移除受管目录；仍失败则退出热池并标 leftover，交延迟/手动清理。
          try {
            await removeWarmSlot(record.sourceRoot, record.worktreeRoot);
            warmPool.forget(record.worktreeRoot);
            record.status = "discarded";
            notifyChanged();
            return { status: "discarded" as const };
          } catch (error) {
            warmPool.forget(record.worktreeRoot);
            record.status = "discarded";
            await writeLeftoverMarker(record);
            notifyChanged();
            return {
              status: "removal_leftover" as const,
              detail: error instanceof Error ? error.message : String(error),
            };
          }
        } finally {
          removalGate?.release(record.worktreeRoot);
        }
      });
    },

    listWarmSlots() {
      return warmPool.list();
    },

    async listSlotMetadata() {
      await hydrate();
      const map = new Map<string, ManagedWorktreeWorkerSlot>();
      warmPool.appendMetadata(map);
      for (const record of records.values()) {
        if (record.status !== "active") continue;
        map.set(record.worktreeRoot, {
          kind: "active",
          workspaceKey: record.workspaceKey,
          pinned: true,
          lastUsedAt: record.lastUsedAt,
          hasDependencies: await git.hasDependencies(record.worktreeRoot).catch(() => false),
        });
      }
      return map;
    },

    isWorktreePinned(worktreeRoot) {
      for (const record of records.values()) {
        if (record.status === "active" && isSamePath(record.worktreeRoot, worktreeRoot)) {
          return true;
        }
      }
      return warmPool.isPinned(worktreeRoot);
    },

    forgetWorktree(worktreeRoot) {
      let changed = warmPool.forget(worktreeRoot);
      for (const record of records.values()) {
        if (record.status === "active" && isSamePath(record.worktreeRoot, worktreeRoot)) {
          record.status = "discarded";
          changed = true;
        }
      }
      if (changed) notifyChanged();
    },
  };
}

/** 供测试与启动前校验：确认目录真实存在（不跟随已删除槽位）。 */
export async function isExistingManagedDirectory(path: string): Promise<boolean> {
  const info = await stat(path).catch(() => null);
  const real = await realpath(path).catch(() => null);
  return Boolean(info?.isDirectory() && real);
}
