/** 交互视图按项目共进程沙箱的窗口级生命周期所有者（纯逻辑，时钟与定时器注入）。 */

export const GEN_UI_DEFAULT_MAX_RETAINED_PROJECTS = 8;
export const GEN_UI_MAX_PARKED_CARDS_PER_GROUP = 16;
export const GEN_UI_PROJECT_RETENTION_MS = 4 * 60 * 60 * 1000;

export interface GenUiProjectPoolMember {
  readonly key: string;
  readonly groupKey: string;
  isBusy(): boolean;
  /** 整组释放或组内停放超限淘汰时销毁本卡片的 iframe 与 Main 注册；保留 owner 以便再次可见时重建。 */
  release(): void | Promise<void>;
}

export interface GenUiProjectPoolOptions {
  now?: () => number;
  setTimer?: (run: () => void, ms: number) => () => void;
  initialMaxRetainedProjects?: number;
  maxParkedCardsPerGroup?: number;
}

interface PoolGroup {
  key: string;
  members: Set<GenUiProjectPoolMember>;
  visibleCount: number;
  lastUsedAt: number;
  hiddenSince: number | null;
  cancelTimer?: () => void;
  releasing: boolean;
}

export interface GenUiProjectPool {
  readonly maxRetainedProjects: number;
  readonly maxParkedCardsPerGroup: number;
  setMaxRetainedProjects(max: number): void;
  setVisible(member: GenUiProjectPoolMember, visible: boolean): void;
  activate(member: GenUiProjectPoolMember): void;
  deactivate(member: GenUiProjectPoolMember): void;
  settled(member: GenUiProjectPoolMember): void;
  unregister(member: GenUiProjectPoolMember): void;
  disposeAll(): void;
  activeGroupKeys(): string[];
  isActive(member: GenUiProjectPoolMember): boolean;
}

function clampMax(value: number): number {
  if (!Number.isFinite(value)) return GEN_UI_DEFAULT_MAX_RETAINED_PROJECTS;
  return Math.min(32, Math.max(1, Math.trunc(value)));
}

function clampParkedCap(value: number): number {
  if (!Number.isFinite(value)) return GEN_UI_MAX_PARKED_CARDS_PER_GROUP;
  return Math.max(0, Math.trunc(value));
}

export function createGenUiProjectPool(options: GenUiProjectPoolOptions = {}): GenUiProjectPool {
  const now = options.now ?? (() => Date.now());
  const setTimer =
    options.setTimer ??
    ((run: () => void, ms: number) => {
      const timer = setTimeout(run, ms);
      return () => clearTimeout(timer);
    });
  let maxRetainedProjects = clampMax(
    options.initialMaxRetainedProjects ?? GEN_UI_DEFAULT_MAX_RETAINED_PROJECTS,
  );
  const maxParkedCardsPerGroup = clampParkedCap(
    options.maxParkedCardsPerGroup ?? GEN_UI_MAX_PARKED_CARDS_PER_GROUP,
  );
  const groups = new Map<string, PoolGroup>();
  const activeMembers = new Set<GenUiProjectPoolMember>();
  /** 期望可见性（由锚点/展示面驱动）与已应用到组计数的可见性。 */
  const desiredVisibility = new Map<GenUiProjectPoolMember, boolean>();
  const appliedVisibility = new Map<GenUiProjectPoolMember, boolean>();
  const memberLastUsedAt = new Map<GenUiProjectPoolMember, number>();
  const memberLastUsedSeq = new Map<GenUiProjectPoolMember, number>();
  let touchSeq = 0;

  const touchMember = (member: GenUiProjectPoolMember) => {
    memberLastUsedAt.set(member, now());
    memberLastUsedSeq.set(member, ++touchSeq);
  };
  const forgetMember = (member: GenUiProjectPoolMember) => {
    activeMembers.delete(member);
    appliedVisibility.delete(member);
    memberLastUsedAt.delete(member);
    memberLastUsedSeq.delete(member);
  };
  const invokeRelease = (member: GenUiProjectPoolMember) => {
    // 同步发起 release 前半段（清理 core 与 epoch），避免同 tick 切回可见时错过微任务销毁竞态。
    try {
      void Promise.resolve(member.release()).catch(() => undefined);
    } catch {
      // 单卡释放异常不能阻断项目池继续淘汰其余成员或释放组。
    }
  };
  const groupBusy = (group: PoolGroup) => {
    for (const member of group.members) if (member.isBusy()) return true;
    return false;
  };
  const cancelGroupTimer = (group: PoolGroup) => {
    group.cancelTimer?.();
    group.cancelTimer = undefined;
  };
  const scheduleRetention = (group: PoolGroup) => {
    cancelGroupTimer(group);
    if (group.releasing || group.visibleCount > 0 || group.members.size === 0) return;
    const hiddenSince = (group.hiddenSince ??= now());
    const dueAt = hiddenSince + GEN_UI_PROJECT_RETENTION_MS;
    const delay = Math.max(0, dueAt - now());
    group.cancelTimer = setTimer(() => {
      group.cancelTimer = undefined;
      if (groups.get(group.key) !== group || group.releasing) return;
      if (group.visibleCount > 0) return;
      if (groupBusy(group)) return;
      if (now() < dueAt) {
        scheduleRetention(group);
        return;
      }
      releaseGroup(group);
    }, delay);
  };
  const refreshHiddenState = (group: PoolGroup) => {
    if (group.visibleCount > 0) {
      group.hiddenSince = null;
      cancelGroupTimer(group);
      return;
    }
    group.hiddenSince ??= now();
    scheduleRetention(group);
  };
  const releaseMember = (group: PoolGroup, member: GenUiProjectPoolMember): void => {
    if (!group.members.has(member)) return;
    if (appliedVisibility.get(member) === true)
      group.visibleCount = Math.max(0, group.visibleCount - 1);
    group.members.delete(member);
    forgetMember(member);
    if (group.members.size === 0) {
      cancelGroupTimer(group);
      groups.delete(group.key);
    }
    invokeRelease(member);
  };
  const releaseGroup = (group: PoolGroup): void => {
    if (group.releasing) return;
    group.releasing = true;
    cancelGroupTimer(group);
    groups.delete(group.key);
    const members = [...group.members];
    group.members.clear();
    for (const member of members) {
      forgetMember(member);
      invokeRelease(member);
    }
  };
  const enforceParkedLimit = (group: PoolGroup, excludeMember?: GenUiProjectPoolMember) => {
    if (groups.get(group.key) !== group || group.releasing) return;
    let parkedCount = 0;
    for (const member of group.members) {
      if (appliedVisibility.get(member) !== true) parkedCount += 1;
    }
    while (parkedCount > maxParkedCardsPerGroup) {
      if (groups.get(group.key) !== group || group.releasing) break;
      let candidate: GenUiProjectPoolMember | undefined;
      let candidateAt = Infinity;
      let candidateSeq = Infinity;
      for (const member of group.members) {
        if (member === excludeMember) continue;
        if (appliedVisibility.get(member) === true || member.isBusy()) continue;
        const usedAt = memberLastUsedAt.get(member) ?? 0;
        const usedSeq = memberLastUsedSeq.get(member) ?? 0;
        if (usedAt < candidateAt || (usedAt === candidateAt && usedSeq < candidateSeq)) {
          candidate = member;
          candidateAt = usedAt;
          candidateSeq = usedSeq;
        }
      }
      if (!candidate) break;
      parkedCount -= 1;
      releaseMember(group, candidate);
    }
  };
  const enforceLimit = (excludeGroupKey?: string) => {
    while (groups.size > maxRetainedProjects) {
      let candidate: PoolGroup | undefined;
      for (const group of groups.values()) {
        if (group.key === excludeGroupKey || group.releasing) continue;
        if (group.visibleCount > 0 || groupBusy(group)) continue;
        if (!candidate || group.lastUsedAt < candidate.lastUsedAt) candidate = group;
      }
      if (!candidate) break;
      releaseGroup(candidate);
    }
  };
  const removeFromGroup = (member: GenUiProjectPoolMember) => {
    const group = groups.get(member.groupKey);
    if (!group || !group.members.has(member)) return;
    if (appliedVisibility.get(member) === true)
      group.visibleCount = Math.max(0, group.visibleCount - 1);
    group.members.delete(member);
    appliedVisibility.delete(member);
    memberLastUsedAt.delete(member);
    memberLastUsedSeq.delete(member);
    if (group.members.size === 0) {
      cancelGroupTimer(group);
      groups.delete(group.key);
    } else refreshHiddenState(group);
  };

  const pool: GenUiProjectPool = {
    get maxRetainedProjects() {
      return maxRetainedProjects;
    },
    get maxParkedCardsPerGroup() {
      return maxParkedCardsPerGroup;
    },
    setMaxRetainedProjects(max: number) {
      maxRetainedProjects = clampMax(max);
      enforceLimit();
    },
    setVisible(member, visible) {
      const previousDesired = desiredVisibility.get(member) === true;
      desiredVisibility.set(member, visible);
      if (!activeMembers.has(member)) return;
      const group = groups.get(member.groupKey);
      if (!group || !group.members.has(member)) return;
      const previousApplied = appliedVisibility.get(member) === true;
      if (previousApplied === visible) {
        if (visible) {
          group.lastUsedAt = now();
          touchMember(member);
        }
        return;
      }
      appliedVisibility.set(member, visible);
      if (visible) {
        group.visibleCount += 1;
        group.hiddenSince = null;
        cancelGroupTimer(group);
        group.lastUsedAt = now();
        touchMember(member);
      } else {
        // 刚离开屏幕的卡片视为最新停放卡片，不早于更久未见的后台卡片被淘汰。
        touchMember(member);
        group.visibleCount = Math.max(0, group.visibleCount - 1);
        if (previousDesired || group.visibleCount === 0) {
          if (group.visibleCount === 0) group.hiddenSince ??= now();
          refreshHiddenState(group);
          // 修复原因：此前新项目激活时若旧项目正可见导致暂时超额滞留，旧项目随后隐藏归零未补跑 LRU。
          if (group.visibleCount === 0) enforceLimit();
        }
        enforceParkedLimit(group);
      }
    },
    activate(member) {
      if (activeMembers.has(member)) return;
      activeMembers.add(member);
      let group = groups.get(member.groupKey);
      if (!group) {
        group = {
          key: member.groupKey,
          members: new Set(),
          visibleCount: 0,
          lastUsedAt: now(),
          hiddenSince: null,
          releasing: false,
        };
        groups.set(group.key, group);
      }
      group.members.add(member);
      touchMember(member);
      const visible = desiredVisibility.get(member) === true;
      appliedVisibility.set(member, visible);
      if (visible) {
        group.visibleCount += 1;
        group.hiddenSince = null;
        cancelGroupTimer(group);
        group.lastUsedAt = now();
      } else if (group.visibleCount === 0) {
        group.hiddenSince ??= now();
        scheduleRetention(group);
      }
      enforceParkedLimit(group, member);
      enforceLimit(member.groupKey);
    },
    deactivate(member) {
      if (!activeMembers.has(member)) return;
      activeMembers.delete(member);
      removeFromGroup(member);
    },
    settled(member) {
      const group = groups.get(member.groupKey);
      if (!group || !group.members.has(member)) return;
      if (appliedVisibility.get(member) === true) touchMember(member);
      // 后台卡片忙完后立即补跑组内停放上限，避免此前因 busy 滞留的超额卡片一直占位（即使组内仍有其他可见或忙碌卡）。
      enforceParkedLimit(group);
      if (groups.get(member.groupKey) !== group || group.releasing || group.members.size === 0)
        return;
      if (group.visibleCount > 0) {
        group.lastUsedAt = now();
        return;
      }
      if (groupBusy(group)) return;
      if (group.hiddenSince === null) group.hiddenSince = now();
      if (now() - group.hiddenSince >= GEN_UI_PROJECT_RETENTION_MS) {
        releaseGroup(group);
        return;
      }
      scheduleRetention(group);
      // 修复原因：忙碌态阻止了先前的 LRU 淘汰；后台组空闲后立即复检上限，不把超额留到下次开新项目。
      enforceLimit();
    },
    unregister(member) {
      removeFromGroup(member);
      forgetMember(member);
      desiredVisibility.delete(member);
    },
    disposeAll() {
      for (const group of groups.values()) releaseGroup(group);
      for (const member of activeMembers) {
        forgetMember(member);
        invokeRelease(member);
      }
      desiredVisibility.clear();
      appliedVisibility.clear();
      memberLastUsedAt.clear();
      memberLastUsedSeq.clear();
    },
    activeGroupKeys: () => [...groups.keys()],
    isActive: (member) => activeMembers.has(member),
  };
  return pool;
}
