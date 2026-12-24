// Antigravity agy.exe 进程池 LRU / 空闲回收纯策略（票 02）。
// 只做确定性选择，不触碰进程、文件或 SQLite；执行与状态所有权在 AntigravityAcpTurnExecutor。

import type { Logger } from "@zcode/contracts";

export const DEFAULT_ANTIGRAVITY_MAX_WARM_PROCESSES = 3;
export const DEFAULT_ANTIGRAVITY_IDLE_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_ANTIGRAVITY_POOL_CHECK_INTERVAL_MS = 60 * 1000;

export interface AntigravityProcessPoolOptions {
  /** 默认 true；显式 false 可整体关闭池回收（保留旧版 idleTimeoutMs 语义）。 */
  readonly enabled?: boolean;
  /** 默认 3：常驻 warm agy.exe 上限，超出时按 LRU 淘汰最久未交互的非 pinned/非聚焦进程。 */
  readonly maxWarmProcesses?: number;
  /** 默认 30 * 60 * 1000（30 分钟）；<= 0 表示关闭空闲 TTL 回收（仅保留容量 LRU）。 */
  readonly idleTtlMs?: number;
  /** 周期检查间隔，默认 60_000ms；定时器必须 unref。 */
  readonly checkIntervalMs?: number;
  /** 时钟源（测试注入虚拟时钟），默认 Date.now。 */
  readonly now?: () => number;
}

export interface ResolvedAntigravityProcessPoolOptions {
  readonly enabled: boolean;
  readonly maxWarmProcesses: number;
  readonly idleTtlMs: number;
  readonly checkIntervalMs: number;
  readonly now: () => number;
}

export interface ProcessPoolCandidate {
  readonly sessionId: string;
  readonly lastUsedAt: number;
  readonly alive: boolean;
  /** 正在跑 turn、有挂起权限/问答交互、或在跑后台 Worker 等：绝不回收。 */
  readonly pinned: boolean;
  /** 宿主标记的当前聚焦会话：TTL 与 LRU 都保活。 */
  readonly focused: boolean;
  /** 已持久化非 broken 的 acpSessionId：只有可无损 resume 的会话才允许回收进程。 */
  readonly reclaimable: boolean;
}

export interface IdleReclaimVictim {
  readonly sessionId: string;
  readonly reason: "idle_ttl" | "lru_capacity";
}

export function resolveAntigravityProcessPoolOptions(
  raw?: AntigravityProcessPoolOptions,
): ResolvedAntigravityProcessPoolOptions {
  const maxWarm =
    raw?.maxWarmProcesses !== undefined && Number.isFinite(raw.maxWarmProcesses)
      ? Math.max(1, Math.floor(raw.maxWarmProcesses))
      : DEFAULT_ANTIGRAVITY_MAX_WARM_PROCESSES;
  const idleTtl =
    raw?.idleTtlMs !== undefined && Number.isFinite(raw.idleTtlMs)
      ? raw.idleTtlMs
      : DEFAULT_ANTIGRAVITY_IDLE_TTL_MS;
  const interval =
    raw?.checkIntervalMs !== undefined && Number.isFinite(raw.checkIntervalMs)
      ? Math.max(50, Math.floor(raw.checkIntervalMs))
      : DEFAULT_ANTIGRAVITY_POOL_CHECK_INTERVAL_MS;
  return {
    enabled: raw?.enabled !== false,
    maxWarmProcesses: maxWarm,
    idleTtlMs: idleTtl,
    checkIntervalMs: interval,
    now: raw?.now ?? (() => Date.now()),
  };
}

/**
 * 选择本轮需要回收的空闲进程（TTL 在前，容量 LRU 在后，各组内 lastUsedAt 升序即最久未交互优先）。
 * - TTL：仅回收非 pinned、非聚焦、已 reclaimable 且 now - lastUsedAt >= idleTtlMs 的进程；
 * - 容量：以全部存活进程数（含 pinned/聚焦）计算是否超过 maxWarmProcesses，超出部分仅从非 pinned、非聚焦的候选里按 LRU 补足。
 */
export function selectIdleReclaimVictims(input: {
  readonly candidates: readonly ProcessPoolCandidate[];
  readonly now: number;
  readonly maxWarmProcesses: number;
  readonly idleTtlMs: number;
}): IdleReclaimVictim[] {
  const alive = input.candidates.filter((candidate) => candidate.alive);
  const byLru = (left: ProcessPoolCandidate, right: ProcessPoolCandidate): number =>
    left.lastUsedAt !== right.lastUsedAt
      ? left.lastUsedAt - right.lastUsedAt
      : left.sessionId < right.sessionId
        ? -1
        : left.sessionId > right.sessionId
          ? 1
          : 0;

  const eligible = alive
    .filter((candidate) => !candidate.pinned && !candidate.focused && candidate.reclaimable)
    .sort(byLru);

  const picked = new Set<string>();
  const victims: IdleReclaimVictim[] = [];

  if (input.idleTtlMs > 0) {
    for (const candidate of eligible) {
      if (input.now - candidate.lastUsedAt >= input.idleTtlMs) {
        picked.add(candidate.sessionId);
        victims.push({ sessionId: candidate.sessionId, reason: "idle_ttl" });
      }
    }
  }

  const remainingAliveCount = alive.length - picked.size;
  if (input.maxWarmProcesses > 0 && remainingAliveCount > input.maxWarmProcesses) {
    let excess = remainingAliveCount - input.maxWarmProcesses;
    for (const candidate of eligible) {
      if (excess <= 0) break;
      if (picked.has(candidate.sessionId)) continue;
      picked.add(candidate.sessionId);
      victims.push({ sessionId: candidate.sessionId, reason: "lru_capacity" });
      excess -= 1;
    }
  }

  return victims;
}

/** 进程池读取/停止所需的会话最小结构（AntigravitySessionState 天然满足该结构）。 */
export interface AntigravityProcessPoolSession {
  readonly profileId: string;
  lastUsedAt: number;
  manager?: {
    readonly alive: boolean;
    terminate(): Promise<void>;
    clearHandlersForTurn?(): void;
  };
  readonly activeTurn?: unknown;
  readonly pendingInteractionCount?: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  readonly workerHost?: { hasRunningWorkers?(): boolean };
}

export interface AntigravityProcessPoolHost {
  readonly sessions: ReadonlyMap<string, AntigravityProcessPoolSession>;
  readonly logger?: Logger;
  getPersistedBinding(
    sessionId: string,
    profileId: string,
  ): Promise<{ acpSessionId?: string; broken?: boolean } | undefined>;
  discardSessionProcess(sessionId: string): void;
}

/**
 * AntigravityAcpTurnExecutor 持有的进程池执行控制器（timer 生命周期、聚焦标记、回收互斥与扫描）。
 * 状态唯一所有者仍是外层 executor 的 #sessions；本类不复制会话表，只按 #sessions 活引用驱动选择并回调停止进程。
 */
export class AntigravityProcessPoolController {
  readonly #host: AntigravityProcessPoolHost;
  readonly #options: ResolvedAntigravityProcessPoolOptions;
  readonly #evictions = new WeakMap<AntigravityProcessPoolSession, Promise<void>>();
  readonly #evicting = new WeakSet<AntigravityProcessPoolSession>();
  #timer?: ReturnType<typeof setInterval>;
  #focusedSessionId?: string;
  #closed = false;

  constructor(host: AntigravityProcessPoolHost, rawOptions?: AntigravityProcessPoolOptions) {
    this.#host = host;
    this.#options = resolveAntigravityProcessPoolOptions(rawOptions);
    if (this.#options.enabled) {
      this.#timer = setInterval(() => {
        void this.runMaintenance().catch(() => undefined);
      }, this.#options.checkIntervalMs);
      this.#timer.unref?.();
    }
  }

  now(): number {
    return this.#options.now();
  }

  setFocusedSession(sessionId: string | undefined): void {
    const key = sessionId?.trim() ?? "";
    this.#focusedSessionId = key || undefined;
  }

  /** 新 turn 在启动新进程前先等待同一 session 上可能正在进行的进程回收落定，避免半关闭句柄复用。 */
  async waitForPendingEviction(sessionId: string): Promise<void> {
    const state = this.#host.sessions.get(sessionId);
    const pending = state ? this.#evictions.get(state) : undefined;
    if (pending) await pending.catch(() => undefined);
  }

  notifyTurnSettled(): void {
    void this.runMaintenance().catch(() => undefined);
  }

  dispose(): void {
    this.#closed = true;
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
  }

  async runMaintenance(): Promise<void> {
    if (!this.#options.enabled || this.#closed) return;
    const entries = [...this.#host.sessions.entries()].filter(
      ([, state]) => state.manager?.alive === true,
    );
    if (entries.length === 0) return;
    const candidates: ProcessPoolCandidate[] = await Promise.all(
      entries.map(async ([sessionId, state]) => ({
        sessionId,
        lastUsedAt: state.lastUsedAt,
        alive: state.manager?.alive === true,
        pinned: this.#isPinned(state),
        focused: this.#focusedSessionId !== undefined && sessionId === this.#focusedSessionId,
        reclaimable: await this.#hasPersistedSession(sessionId, state.profileId),
      })),
    );
    const victims = selectIdleReclaimVictims({
      candidates,
      now: this.now(),
      maxWarmProcesses: this.#options.maxWarmProcesses,
      idleTtlMs: this.#options.idleTtlMs,
    });
    for (const victim of victims) {
      if (this.#closed) break;
      await this.#reclaim(victim.sessionId, victim.reason).catch(() => undefined);
    }
  }

  #isPinned(state: AntigravityProcessPoolSession): boolean {
    if (state.activeTurn || (state.pendingInteractionCount ?? 0) > 0) {
      return true;
    }
    const workerHost = state.workerHost;
    if (!workerHost?.hasRunningWorkers) return false;
    try {
      // 同步读 Core 登记表活快照，无模型轮询；探针异常时保守按 pinned 处理不误杀。
      return workerHost.hasRunningWorkers() === true;
    } catch {
      return true;
    }
  }

  async #hasPersistedSession(sessionId: string, profileId: string): Promise<boolean> {
    try {
      const binding = await this.#host.getPersistedBinding(sessionId, profileId);
      return Boolean(binding?.acpSessionId && !binding.broken);
    } catch {
      return false;
    }
  }

  async #reclaim(sessionId: string, reason: "idle_ttl" | "lru_capacity"): Promise<void> {
    const state = this.#host.sessions.get(sessionId);
    if (!state || this.#closed || sessionId === this.#focusedSessionId) return;
    // 回收互斥只防并发重复回收同一进程；不能计入 #isPinned，否则回收自身会被当成 pinned 永远跳过。
    if (this.#evicting.has(state)) return;
    if (this.#isPinned(state)) return;
    const manager = state.manager;
    if (!manager || !manager.alive) return;

    // 同步登记回收互斥后再 await；executeTurn 的 waitForPendingEviction 会等本 Promise 完成。
    this.#evicting.add(state);
    const work = (async () => {
      if (!(await this.#hasPersistedSession(sessionId, state.profileId))) return;
      if (this.#closed || sessionId === this.#focusedSessionId || this.#isPinned(state)) {
        return;
      }
      if (state.manager !== manager || !manager.alive) return;
      if (state.idleTimer) {
        clearTimeout(state.idleTimer);
        state.idleTimer = undefined;
      }
      // 只关闭 agy.exe 释放内存：保留 state.zcodeHost、syncBridge、workerHost、SQLite 历史、
      // sessionEntry 持久绑定与 profileDir 会话文件；下一轮走 session/resume 无损恢复。
      this.#host.discardSessionProcess(sessionId);
      manager.clearHandlersForTurn?.();
      await manager.terminate().catch(() => undefined);
      state.lastUsedAt = this.now();
      this.#host.logger?.info("Antigravity idle agy.exe process reclaimed by pool policy", {
        event: "antigravity.acp.process_pool.reclaimed",
        module: "adapters.antigravity",
        sessionId,
        profileId: state.profileId,
        reason,
        maxWarmProcesses: this.#options.maxWarmProcesses,
        idleTtlMs: this.#options.idleTtlMs,
      });
    })();
    this.#evictions.set(state, work);
    try {
      await work;
    } finally {
      if (this.#evictions.get(state) === work) this.#evictions.delete(state);
      this.#evicting.delete(state);
    }
  }
}
