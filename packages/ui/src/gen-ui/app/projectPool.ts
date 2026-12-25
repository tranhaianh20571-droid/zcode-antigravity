/** 交互视图按项目共进程沙箱的窗口级生命周期所有者（纯逻辑，时钟与定时器注入）。 */

export const GEN_UI_DEFAULT_MAX_RETAINED_PROJECTS = 8;
export const GEN_UI_PROJECT_RETENTION_MS = 4 * 60 * 60 * 1000;

export interface GenUiProjectPoolMember {
  readonly key: string;
  readonly groupKey: string;
  isBusy(): boolean;
  /** 整组释放时销毁本卡片的 iframe 与 Main 注册；保留 owner 以便再次可见时重建。 */
  release(): void | Promise<void>;
}

export interface GenUiProjectPoolOptions {
  now?: () => number;
  setTimer?: (run: () => void, ms: number) => () => void;
  initialMaxRetainedProjects?: number;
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
  const groups = new Map<string, PoolGroup>();
  const activeMembers = new Set<GenUiProjectPoolMember>();
  /** 期望可见性（由锚点/展示面驱动）与已应用到组计数的可见性。 */
  const desiredVisibility = new Map<GenUiProjectPoolMember, boolean>();
  const appliedVisibility = new Map<GenUiProjectPoolMember, boolean>();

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
  const releaseGroup = (group: PoolGroup): void => {
    if (group.releasing) return;
    group.releasing = true;
    cancelGroupTimer(group);
    groups.delete(group.key);
    const members = [...group.members];
    group.members.clear();
    for (const member of members) {
      activeMembers.delete(member);
      appliedVisibility.delete(member);
      void Promise.resolve()
        .then(() => member.release())
        .catch(() => undefined);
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
    if (group.members.size === 0) {
      cancelGroupTimer(group);
      groups.delete(group.key);
    } else refreshHiddenState(group);
  };

  const pool: GenUiProjectPool = {
    get maxRetainedProjects() {
      return maxRetainedProjects;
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
        if (visible) group.lastUsedAt = now();
        return;
      }
      appliedVisibility.set(member, visible);
      if (visible) {
        group.visibleCount += 1;
        group.hiddenSince = null;
        cancelGroupTimer(group);
        group.lastUsedAt = now();
      } else {
        group.visibleCount = Math.max(0, group.visibleCount - 1);
        if (previousDesired || group.visibleCount === 0) {
          if (group.visibleCount === 0) group.hiddenSince ??= now();
          refreshHiddenState(group);
          // 修复原因：此前新项目激活时若旧项目正可见导致暂时超额滞留，旧项目随后隐藏归零未补跑 LRU。
          if (group.visibleCount === 0) enforceLimit();
        }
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
      activeMembers.delete(member);
      desiredVisibility.delete(member);
    },
    disposeAll() {
      for (const group of groups.values()) releaseGroup(group);
      for (const member of activeMembers) {
        activeMembers.delete(member);
        void Promise.resolve(member.release()).catch(() => undefined);
      }
      desiredVisibility.clear();
      appliedVisibility.clear();
    },
    activeGroupKeys: () => [...groups.keys()],
    isActive: (member) => activeMembers.has(member),
  };
  return pool;
}
