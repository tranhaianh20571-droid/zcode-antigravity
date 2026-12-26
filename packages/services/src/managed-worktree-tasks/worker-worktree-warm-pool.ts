// Worker Warm 热槽位池与依赖准备（docs/specs/worker-optional-worktree-isolation.md §2.7）。
// 只管理「空闲可复用」槽位（warmSlots，以规范化 worktreeRoot 为唯一键，杜绝同目录多份随机键）；
// 活跃 Worker 记录、基线与 operationId 幂等由 worker-worktree-service.ts 独占持有。
import { isSamePath } from "@zcode/shared/managed-worktree";
import type { ManagedWorktreeWorkerSlot } from "@zcode/shared";
import type {
  DependencyManagerKind,
  DiscoveredWorkerSlot,
  WorkerWorktreeCarriedChanges,
  WorkerWorktreeGitOps,
} from "#src/git/managed-worktree/index.js";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import type { WorktreeRemovalGate } from "./removal-gate.js";

const log = createServiceLogger("worker-worktree");
const BATCH_SAMPLE_MAX_ATTEMPTS = 2;
const OFFLINE_SKIP_NOTE =
  "Do not block work; skip dependency-based checks and report them for main-workspace verification.";

export interface WarmPoolEntry {
  poolKey: string;
  workspaceKey: string;
  sourceRoot: string;
  worktreeRoot: string;
  bucketDir: string;
  lastUsedAt: number;
  dependencyFingerprint: string | null;
  hasDependencies: boolean;
  pinned: boolean;
}

export type WorkerWorktreeDependencyInstaller = (input: {
  worktreeRoot: string;
  manager: DependencyManagerKind;
  crossDrive: boolean;
}) => Promise<{ ok: boolean; detail?: string }>;

export function warmPoolGroupKey(workspaceKey: string, sourceRoot: string): string {
  return `${workspaceKey}\u0000${sourceRoot}`;
}

function canonicalPathKey(path: string): string {
  return process.platform === "win32" ? path.toLowerCase() : path;
}

export function summarizeWorkerFiles(
  files: Array<{ path: string; additions?: number; deletions?: number }>,
): string {
  const totalAdd = files.reduce((sum, item) => sum + (item.additions ?? 0), 0);
  const totalDel = files.reduce((sum, item) => sum + (item.deletions ?? 0), 0);
  return `${files.length} file${files.length === 1 ? "" : "s"} changed (+${totalAdd}/-${totalDel})`;
}

export async function sampleWorkerDirtyBaseline(
  git: WorkerWorktreeGitOps,
  checkoutRoot: string,
): Promise<{ head: string; changes: WorkerWorktreeCarriedChanges } | null> {
  // 有界重试：若采集中间 HEAD 变化，重取一次避免产生撕裂快照。
  for (let attempt = 0; attempt < BATCH_SAMPLE_MAX_ATTEMPTS; attempt += 1) {
    const headBefore = await git.resolveHead(checkoutRoot);
    if (!headBefore) return null;
    const changes = await git.readDirtyChanges(checkoutRoot, headBefore);
    const headAfter = await git.resolveHead(checkoutRoot);
    if (headBefore === headAfter) return { head: headBefore, changes };
  }
  const finalHead = await git.resolveHead(checkoutRoot);
  if (!finalHead) return null;
  return { head: finalHead, changes: await git.readDirtyChanges(checkoutRoot, finalHead) };
}

export async function ensureWorkerSlotDependencies(input: {
  git: WorkerWorktreeGitOps;
  installDependencies: WorkerWorktreeDependencyInstaller;
  isCrossDrive: (worktreeRoot: string, manager: DependencyManagerKind) => boolean;
  worktreeRoot: string;
  warmReused: boolean;
  previousFingerprint: string | null;
  previousInstalled?: boolean;
  sourceFingerprint?: string | null;
  sourceManager?: DependencyManagerKind | null;
  worktreeFingerprint?: string | null;
}): Promise<{
  hasDependencies: boolean;
  dependencyFingerprint: string | null;
  dependencyStatus: "ready" | "installed" | "unchanged" | "unavailable" | "none";
  dependencyNote?: string;
}> {
  const { git, installDependencies, isCrossDrive } = input;
  const current = await git.computeDependencyState(input.worktreeRoot);
  // 若工作树清单被源侧未提交改动带入，安装后写回清单指纹，避免源侧与工作树指纹之间反复抖动。
  const effectiveFingerprint =
    input.worktreeFingerprint && input.worktreeFingerprint !== input.sourceFingerprint
      ? input.worktreeFingerprint
      : (input.sourceFingerprint !== undefined ? input.sourceFingerprint : current.fingerprint);
  const depState = {
    fingerprint: effectiveFingerprint,
    manager: input.sourceManager !== undefined ? input.sourceManager : current.manager,
  };
  const hasDeps = await git.hasDependencies(input.worktreeRoot);
  if (!depState.fingerprint) {
    return { hasDependencies: hasDeps, dependencyFingerprint: null, dependencyStatus: "none" };
  }

  const runInstall = async (keepFingerprintOnFailure: boolean) => {
    if (!depState.manager) {
      return {
        hasDependencies: hasDeps,
        dependencyFingerprint: keepFingerprintOnFailure ? depState.fingerprint : null,
        dependencyStatus: hasDeps && !keepFingerprintOnFailure ? ("ready" as const) : ("unavailable" as const),
        ...(hasDeps && !keepFingerprintOnFailure
          ? {}
          : {
              dependencyNote:
                "Dependency manifest detected without a supported offline installer; install dependencies manually or skip dependency-based checks for main-workspace verification.",
            }),
      };
    }
    const crossDrive = isCrossDrive(input.worktreeRoot, depState.manager);
    const crossDriveNote = crossDrive
      ? "Cross-drive worktree detected; hardlinks fall back to copies and may consume extra disk space."
      : undefined;
    const install = await installDependencies({
      worktreeRoot: input.worktreeRoot,
      manager: depState.manager,
      crossDrive,
    });
    const afterHasDeps = await git.hasDependencies(input.worktreeRoot);
    if (install.ok) {
      const afterState = await git.computeDependencyState(input.worktreeRoot);
      return {
        hasDependencies: afterHasDeps,
        dependencyFingerprint:
          afterState.fingerprint ?? (keepFingerprintOnFailure ? depState.fingerprint : null),
        dependencyStatus: "installed" as const,
        ...(crossDriveNote ? { dependencyNote: crossDriveNote } : {}),
      };
    }
    const reason = install.detail ? `: ${install.detail}` : "";
    return {
      hasDependencies: afterHasDeps,
      dependencyFingerprint: keepFingerprintOnFailure ? depState.fingerprint : null,
      dependencyStatus: "unavailable" as const,
      dependencyNote: [
        `Offline ${depState.manager} dependency install unavailable${reason}.`,
        crossDriveNote,
        OFFLINE_SKIP_NOTE,
      ]
        .filter(Boolean)
        .join(" "),
    };
  };

  if (input.warmReused && input.previousFingerprint === depState.fingerprint) {
    if (input.previousInstalled === true && hasDeps) {
      return {
        hasDependencies: true,
        dependencyFingerprint: depState.fingerprint,
        dependencyStatus: "unchanged",
      };
    }
    // 指纹未变但依赖目录被外部清掉或上次安装失败：按相同锁文件离线补装。
    return await runInstall(true);
  }
  if (!input.warmReused && hasDeps && !input.previousFingerprint) {
    return {
      hasDependencies: true,
      dependencyFingerprint: depState.fingerprint,
      dependencyStatus: "ready",
    };
  }
  return await runInstall(false);
}

export function createWorkerWarmPool(deps: {
  git: WorkerWorktreeGitOps;
  now: () => number;
  maxPerRepo: number;
  maxGlobal: number;
  idleTtlMs: number;
  removalGate?: WorktreeRemovalGate;
  hasTerminalsUnder?: (path: string) => Promise<boolean>;
  releaseSessionsUnder?: (directory: string) => Promise<{ released: string[]; busy: string[] }>;
  removeWarmSlot: (sourceRoot: string, worktreeRoot: string) => Promise<void>;
  onChanged: () => void;
}) {
  const { git, now, removalGate } = deps;
  const warmSlots = new Map<string, WarmPoolEntry>();

  function mapKey(worktreeRoot: string): string {
    return canonicalPathKey(worktreeRoot);
  }

  function isLeasedHere(worktreeRoot: string, alreadyLeasedRoot?: string): boolean {
    if (!removalGate) return false;
    if (alreadyLeasedRoot && isSamePath(worktreeRoot, alreadyLeasedRoot)) return false;
    return removalGate.isRemoving(worktreeRoot);
  }

  function hydrateFromEntries(entries: DiscoveredWorkerSlot[]): void {
    for (const entry of entries) {
      if (entry.marker.kind !== "warm" || removalGate?.isRemoving(entry.worktreeRoot)) continue;
      warmSlots.set(mapKey(entry.worktreeRoot), {
        poolKey: warmPoolGroupKey(entry.marker.workspaceKey, entry.sourceRoot),
        workspaceKey: entry.marker.workspaceKey,
        sourceRoot: entry.sourceRoot,
        worktreeRoot: entry.worktreeRoot,
        bucketDir: entry.bucketDir,
        lastUsedAt: entry.marker.lastUsedAt,
        dependencyFingerprint: entry.marker.dependencyFingerprint ?? null,
        hasDependencies: entry.hasDependencies,
        pinned: false,
      });
    }
  }

  async function removeEvictedSlot(slot: WarmPoolEntry, alreadyLeasedRoot?: string): Promise<boolean> {
    const alreadyLeased = Boolean(
      alreadyLeasedRoot && isSamePath(slot.worktreeRoot, alreadyLeasedRoot),
    );
    const ownsLease = Boolean(removalGate) && !alreadyLeased;
    if (ownsLease && !removalGate!.acquire(slot.worktreeRoot)) return false;
    try {
      // 热槽位淘汰同样先确认无终端与无忙子进程，绝不拔盘。
      if (deps.hasTerminalsUnder && (await deps.hasTerminalsUnder(slot.worktreeRoot))) return false;
      if (deps.releaseSessionsUnder) {
        const released = await deps.releaseSessionsUnder(slot.worktreeRoot).catch(() => ({ released: [], busy: ["unknown"] }));
        if (released.busy.length > 0) return false;
      }
      await deps.removeWarmSlot(slot.sourceRoot, slot.worktreeRoot);
      warmSlots.delete(mapKey(slot.worktreeRoot));
      deps.onChanged();
      return true;
    } catch (error) {
      log.warn(undefined, "淘汰 Warm 槽位失败（保留在池中稍后重试）", {
        worktreeRoot: slot.worktreeRoot,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    } finally {
      if (ownsLease) removalGate!.release(slot.worktreeRoot);
    }
  }

  async function evict(alreadyLeasedRoot?: string): Promise<void> {
    const cutoff = now() - deps.idleTtlMs;
    const expired = [...warmSlots.values()].filter(
      (slot) => !slot.pinned && slot.lastUsedAt < cutoff && !isLeasedHere(slot.worktreeRoot, alreadyLeasedRoot),
    );
    for (const slot of expired) {
      await removeEvictedSlot(slot, alreadyLeasedRoot);
    }

    const unpinnedSorted = () =>
      [...warmSlots.values()]
        .filter((slot) => !slot.pinned && !isLeasedHere(slot.worktreeRoot, alreadyLeasedRoot))
        .sort((left, right) => left.lastUsedAt - right.lastUsedAt);

    for (const slot of unpinnedSorted()) {
      if (unpinnedSorted().length <= deps.maxGlobal) break;
      if (warmSlots.has(mapKey(slot.worktreeRoot))) {
        await removeEvictedSlot(slot, alreadyLeasedRoot);
      }
    }

    while (true) {
      const byPool = new Map<string, WarmPoolEntry[]>();
      for (const slot of warmSlots.values()) {
        if (slot.pinned || isLeasedHere(slot.worktreeRoot, alreadyLeasedRoot)) continue;
        const list = byPool.get(slot.poolKey) ?? [];
        list.push(slot);
        byPool.set(slot.poolKey, list);
      }
      const overfull = [...byPool.values()].find((list) => list.length > deps.maxPerRepo);
      if (!overfull) break;
      const victim = [...overfull].sort((a, b) => a.lastUsedAt - b.lastUsedAt)[0]!;
      if (!(await removeEvictedSlot(victim, alreadyLeasedRoot))) break;
    }
  }

  async function take(workspaceKey: string, sourceRoot: string): Promise<WarmPoolEntry | undefined> {
    const key = warmPoolGroupKey(workspaceKey, sourceRoot);
    const candidates = [...warmSlots.entries()]
      .filter(([, slot]) => slot.poolKey === key && !slot.pinned)
      // 优先取最新使用的槽位（与依赖热度一致），同时间按路径稳定排序。
      .sort((left, right) => right[1].lastUsedAt - left[1].lastUsedAt || left[0].localeCompare(right[0]));
    for (const [id, slot] of candidates) {
      if (removalGate?.isRemoving(slot.worktreeRoot)) continue;
      if (await git.isRemovalLeftover(slot.worktreeRoot)) {
        warmSlots.delete(id);
        continue;
      }
      warmSlots.delete(id);
      return slot;
    }
    return undefined;
  }

  async function putFromActive(record: {
    workspaceKey: string;
    sourceRoot: string;
    worktreeRoot: string;
    bucketDir: string;
    dependencyFingerprint: string | null;
  }, alreadyLeasedRoot?: string): Promise<boolean> {
    try {
      await git.resetWorktreeToWarm(record.worktreeRoot, record.sourceRoot);
    } catch (error) {
      log.warn(undefined, "重置 Worker worktree 为 Warm 槽位失败", {
        worktreeRoot: record.worktreeRoot,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
    const lastUsedAt = now();
    const hasDeps = await git.hasDependencies(record.worktreeRoot);
    try {
      await git.writeSlotMarker(record.worktreeRoot, {
        kind: "warm",
        workspaceKey: record.workspaceKey,
        sourceRoot: record.sourceRoot,
        lastUsedAt,
        dependencyFingerprint: record.dependencyFingerprint,
      });
    } catch (error) {
      log.warn(undefined, "写入 Warm 槽位标记失败", {
        worktreeRoot: record.worktreeRoot,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
    warmSlots.set(mapKey(record.worktreeRoot), {
      poolKey: warmPoolGroupKey(record.workspaceKey, record.sourceRoot),
      workspaceKey: record.workspaceKey,
      sourceRoot: record.sourceRoot,
      worktreeRoot: record.worktreeRoot,
      bucketDir: record.bucketDir,
      lastUsedAt,
      dependencyFingerprint: record.dependencyFingerprint,
      hasDependencies: hasDeps,
      pinned: false,
    });
    await evict(alreadyLeasedRoot);
    deps.onChanged();
    return true;
  }

  return {
    hydrateFromEntries,
    evict,
    take,
    putFromActive,
    forget(worktreeRoot: string): boolean {
      return warmSlots.delete(mapKey(worktreeRoot));
    },
    list(): Array<{ key: string; sourceRoot: string; worktreeRoot: string; lastUsedAt: number; pinned: boolean }> {
      return [...warmSlots.values()].map((slot) => ({
        key: slot.poolKey,
        sourceRoot: slot.sourceRoot,
        worktreeRoot: slot.worktreeRoot,
        lastUsedAt: slot.lastUsedAt,
        pinned: slot.pinned,
      }));
    },
    appendMetadata(map: Map<string, ManagedWorktreeWorkerSlot>): void {
      for (const slot of warmSlots.values()) {
        map.set(slot.worktreeRoot, {
          kind: "warm",
          workspaceKey: slot.workspaceKey,
          pinned: slot.pinned,
          lastUsedAt: slot.lastUsedAt,
          hasDependencies: slot.hasDependencies,
        });
      }
    },
    isPinned(worktreeRoot: string): boolean {
      return [...warmSlots.values()].some(
        (slot) => slot.pinned && isSamePath(slot.worktreeRoot, worktreeRoot),
      );
    },
  };
}
