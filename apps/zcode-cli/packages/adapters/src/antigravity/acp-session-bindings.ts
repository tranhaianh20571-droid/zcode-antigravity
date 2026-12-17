import {
  SESSION_ENTRY_ANTIGRAVITY_SESSION_BINDINGS,
  type SessionEntryInfo,
  type SessionId,
} from "@zcode/contracts";

export const ANTIGRAVITY_SESSION_BINDINGS_ENTRY_TYPE =
  SESSION_ENTRY_ANTIGRAVITY_SESSION_BINDINGS;

export interface AntigravitySessionBinding {
  /** 当前可复用的 Antigravity ACP 会话 ID；作废后清空，下一次轮次创建新会话。 */
  acpSessionId?: string;
  /** 最近一次已同步到该 ACP 会话的 ZCode 规范消息 ID，用于返回原账号时只构建增量 Delta Handoff。 */
  lastSyncedMessageId?: string;
  /** 签名损坏或分支/压缩使会话失效后标记为 broken，避免继续 session/resume。 */
  broken?: boolean;
  /** 延迟 Handoff：当前用户输入是 `/` 开头命令时跳过的 Handoff 需要在下一条普通消息补发。 */
  handoffPending?: boolean;
  /** 该 ACP 会话在 `session/new` 时发送的精确 systemPrompt.append；`session/resume` 原样复用保护缓存。 */
  systemPromptAppend?: string;
  lastUpdatedAt: number;
}

export interface AntigravitySessionEntryStorage {
  sessionEntries(input: {
    sessionID: SessionId;
    type?: string;
  }): Promise<SessionEntryInfo[]>;
  saveSessionEntry(input: SessionEntryInfo): Promise<void>;
}

interface StoredBindingsPayload {
  version: 1;
  bindings: Record<string, AntigravitySessionBinding>;
}

export interface AntigravityBindingMutationResult {
  changed: boolean;
  bindings: Map<string, AntigravitySessionBinding>;
}

/**
 * 按 ZCode sessionId + Antigravity profileId 维护持久会话绑定。
 * 数据落在既有 session_entry 表（同一 entry 内按 profileId 索引），不引入 schema 迁移；
 * 每个账号的底层 ACP 会话数据库由 profileDir 隔离，绑定彼此独立。
 */
export class AntigravitySessionBindingsStore {
  readonly #memory = new Map<string, Map<string, AntigravitySessionBinding>>();

  constructor(private readonly storage?: AntigravitySessionEntryStorage) {}

  get hasStorage(): boolean {
    return Boolean(this.storage);
  }

  async load(sessionId: SessionId): Promise<Map<string, AntigravitySessionBinding>> {
    const sessionKey = String(sessionId);
    if (this.storage) {
      const entry = await this.#readEntry(sessionId);
      const parsed = parseBindingsPayload(entry?.data);
      if (parsed.size > 0 || entry) this.#memory.set(sessionKey, parsed);
      return new Map(parsed);
    }
    return new Map(this.#memory.get(sessionKey) ?? []);
  }

  async get(
    sessionId: SessionId,
    profileId: string,
  ): Promise<AntigravitySessionBinding | undefined> {
    const bindings = await this.load(sessionId);
    return bindings.get(profileId);
  }

  async upsert(
    sessionId: SessionId,
    profileId: string,
    binding: AntigravitySessionBinding,
  ): Promise<void> {
    const bindings = await this.load(sessionId);
    bindings.set(profileId, { ...binding, lastUpdatedAt: binding.lastUpdatedAt ?? Date.now() });
    await this.#save(sessionId, bindings);
  }

  async invalidate(
    sessionId: SessionId,
    reason: string,
    options: {
      profileId?: string;
      rewindTargetMessageId?: string;
      keptMessageIds?: readonly string[];
    } = {},
  ): Promise<AntigravityBindingMutationResult> {
    const bindings = await this.load(sessionId);
    let changed = false;
    const now = Date.now();
    const keptSet = options.keptMessageIds ? new Set(options.keptMessageIds) : undefined;
    for (const [profileId, binding] of bindings) {
      if (options.profileId && profileId !== options.profileId) continue;
      if (!binding.acpSessionId && !binding.lastSyncedMessageId && !binding.broken) continue;
      // 若 rewind 目标晚于该账号已同步前缀（lastSyncedMessageId 仍在保留分支中），保留绑定不作废。
      if (keptSet && binding.lastSyncedMessageId && keptSet.has(binding.lastSyncedMessageId)) {
        continue;
      }
      bindings.set(profileId, {
        ...binding,
        acpSessionId: undefined,
        lastSyncedMessageId: undefined,
        handoffPending: false,
        broken: true,
        lastUpdatedAt: now,
      });
      changed = true;
      void reason;
    }
    if (changed) await this.#save(sessionId, bindings);
    return { bindings, changed };
  }

  async clear(sessionId: SessionId): Promise<void> {
    this.#memory.delete(String(sessionId));
  }

  async #readEntry(sessionId: SessionId): Promise<SessionEntryInfo | undefined> {
    if (!this.storage) return undefined;
    const entries = await this.storage.sessionEntries({
      sessionID: sessionId,
      type: ANTIGRAVITY_SESSION_BINDINGS_ENTRY_TYPE,
    });
    return entries.at(-1);
  }

  async #save(
    sessionId: SessionId,
    bindings: Map<string, AntigravitySessionBinding>,
  ): Promise<void> {
    const sessionKey = String(sessionId);
    const snapshot = new Map(bindings);
    this.#memory.set(sessionKey, snapshot);
    if (!this.storage) return;
    const payload: StoredBindingsPayload = {
      version: 1,
      bindings: Object.fromEntries(snapshot.entries()),
    };
    const now = Date.now();
    await this.storage.saveSessionEntry({
      id: `${sessionKey}:antigravity:session_bindings`,
      sessionID: sessionId,
      type: ANTIGRAVITY_SESSION_BINDINGS_ENTRY_TYPE,
      touchSession: false,
      time: { created: now, updated: now },
      data: payload,
    });
  }
}

export function parseBindingsPayload(
  data: unknown,
): Map<string, AntigravitySessionBinding> {
  const result = new Map<string, AntigravitySessionBinding>();
  const record = asRecord(data);
  if (!record) return result;
  const source = asRecord(record.bindings) ?? record;
  for (const [profileId, raw] of Object.entries(source)) {
    if (profileId === "version") continue;
    const binding = normalizeBinding(raw);
    if (binding) result.set(profileId, binding);
  }
  return result;
}

function normalizeBinding(raw: unknown): AntigravitySessionBinding | undefined {
  const record = asRecord(raw);
  if (!record) return undefined;
  const lastUpdatedAt =
    typeof record.lastUpdatedAt === "number" && Number.isFinite(record.lastUpdatedAt)
      ? record.lastUpdatedAt
      : 0;
  const acpSessionId =
    typeof record.acpSessionId === "string" && record.acpSessionId.trim()
      ? record.acpSessionId.trim()
      : undefined;
  const lastSyncedMessageId =
    typeof record.lastSyncedMessageId === "string" && record.lastSyncedMessageId.trim()
      ? record.lastSyncedMessageId.trim()
      : undefined;
  const systemPromptAppend =
    typeof record.systemPromptAppend === "string" && record.systemPromptAppend.length > 0
      ? record.systemPromptAppend
      : undefined;
  return {
    ...(acpSessionId ? { acpSessionId } : {}),
    ...(lastSyncedMessageId ? { lastSyncedMessageId } : {}),
    broken: record.broken === true,
    ...(record.handoffPending === true ? { handoffPending: true } : {}),
    ...(systemPromptAppend ? { systemPromptAppend } : {}),
    lastUpdatedAt,
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
