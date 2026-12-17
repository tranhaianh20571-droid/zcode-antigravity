import {
  CLAUDE_MEM_BATCH_MAX_IDS,
  CLAUDE_MEM_CAPTURE_TIMEOUT_MS,
  CLAUDE_MEM_CAPTURE_STRING_MAX_CHARS,
  CLAUDE_MEM_CONTEXT_INJECT_MAX_CHARS,
  CLAUDE_MEM_CONTEXT_INJECT_TIMEOUT_MS,
  CLAUDE_MEM_DISABLED_TOOL_MESSAGE,
  CLAUDE_MEM_OFFLINE_TOOL_MESSAGE,
  CLAUDE_MEM_RULES_MAX_CHARS,
  CLAUDE_MEM_RULES_TIMEOUT_MS,
  CLAUDE_MEM_TOOL_HTTP_ERROR_MAX_CHARS,
  CLAUDE_MEM_TOOL_RESPONSE_MAX_BYTES,
  CLAUDE_MEM_TOOL_TIMEOUT_MS,
  boundToolResponseText,
  truncateStringChars,
  truncateToolPayload,
  utf8ByteLength,
  type ClaudeMemCaptureObservationInput,
  type ClaudeMemCaptureSessionEndInput,
  type ClaudeMemCaptureSessionInitInput,
  type ClaudeMemCaptureSummarizeInput,
  type ClaudeMemContextInjectInput,
  type ClaudeMemGetObservationsInput,
  type ClaudeMemMemorySaveInput,
  type ClaudeMemRulesInput,
  type ClaudeMemRuntimeClientOptions,
  type ClaudeMemRuntimePort,
  type ClaudeMemRuntimeState,
  type ClaudeMemRuntimeTimeouts,
  type ClaudeMemSearchInput,
  type ClaudeMemTimelineInput,
  type ClaudeMemTranscriptSegmentInput,
} from "@zcode/contracts/claude-mem";
import {
  resolveClaudeMemRuntimeDataDir,
  resolveClaudeMemRuntimeSettingsPath,
  resolveClaudeMemRuntimeState,
} from "./settings.js";

const CONTEXT_TRUNCATION_NOTICE =
  "\n\n[claude-mem context truncated: exceeded 25,000-character safety ceiling]";
const RULES_TRUNCATION_NOTICE =
  "\n\n[claude-mem rules truncated: exceeded 10,000-character limit]";

type FetchLike = typeof fetch;

interface RequestTextInput {
  readonly port: number;
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly body?: unknown;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly accept: string;
}

type RequestTextResult =
  | {
      readonly kind: "response";
      readonly ok: boolean;
      readonly status: number;
      readonly text: string;
    }
  | { readonly kind: "unreachable"; readonly reason: "timeout" | "network" | "aborted" };

function extractWorkerErrorText(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (typeof parsed === "string") return parsed.trim();
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      for (const key of ["error", "message", "detail"]) {
        const value = record[key];
        if (typeof value === "string" && value.trim()) return value.trim();
        if (value && typeof value === "object" && !Array.isArray(value)) {
          const nested = (value as Record<string, unknown>).message;
          if (typeof nested === "string" && nested.trim()) return nested.trim();
        }
      }
    }
  } catch {
    // Plain-text worker errors are used as-is below.
  }
  return trimmed;
}

function formatToolHttpError(status: number, responseText: string): string {
  const raw = extractWorkerErrorText(responseText);
  const message =
    raw.length > CLAUDE_MEM_TOOL_HTTP_ERROR_MAX_CHARS
      ? `${truncateStringChars(raw, CLAUDE_MEM_TOOL_HTTP_ERROR_MAX_CHARS - 1)}…`
      : raw;
  return JSON.stringify({
    error: `claude-mem worker returned HTTP ${status}`,
    status,
    ...(message ? { message } : {}),
  });
}

interface ExtractedRule {
  readonly key: string;
  readonly text: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function boundChars(text: string, maxChars: number, notice: string): string {
  if (text.length <= maxChars) return text;
  if (notice.length >= maxChars) return truncateStringChars(notice, maxChars);
  return `${truncateStringChars(text, maxChars - notice.length)}${notice}`;
}

function compactRecord(record: Record<string, unknown>): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (value !== undefined) output[key] = value;
  }
  return output;
}

function resolveContentSessionId(input: {
  readonly contentSessionId?: string;
  readonly sessionId?: string;
}): string | undefined {
  const value = input.contentSessionId ?? input.sessionId;
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function addQueryValue(params: URLSearchParams, key: string, value: unknown): void {
  if (value === undefined || value === null) return;
  if (typeof value === "number") {
    if (Number.isFinite(value)) params.set(key, String(value));
    return;
  }
  if (typeof value === "boolean") {
    params.set(key, value ? "true" : "false");
    return;
  }
  if (typeof value === "string") {
    if (value.trim().length > 0) params.set(key, value);
    return;
  }
  if (Array.isArray(value)) {
    const joined = value
      .filter((item): item is string | number => typeof item === "string" || typeof item === "number")
      .map((item) => String(item).trim())
      .filter((item) => item.length > 0)
      .join(",");
    if (joined.length > 0) params.set(key, joined);
  }
}

function normalizeObservationId(id: string | number): string | number {
  if (typeof id === "number") return id;
  const trimmed = id.trim();
  return /^\d+$/u.test(trimmed) ? Number(trimmed) : trimmed;
}

function ruleFromItem(item: unknown): ExtractedRule | undefined {
  if (typeof item === "string") {
    const text = item.trim();
    return text ? { key: `text:${text}`, text } : undefined;
  }
  const record = asRecord(item);
  if (!record) return undefined;
  const textCandidate =
    record.markdown ?? record.text ?? record.content ?? record.rule ?? record.then ?? record.instruction;
  const text =
    typeof textCandidate === "string" && textCandidate.trim().length > 0
      ? textCandidate
      : JSON.stringify(record);
  if (!text || text === "{}") return undefined;
  const id = record.id ?? record.ruleId ?? record.key;
  return {
    key: id !== undefined && id !== null ? `id:${String(id)}` : `text:${text}`,
    text,
  };
}

function extractRules(responseText: string): ExtractedRule[] {
  const trimmed = responseText.trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch {
    return [{ key: `text:${trimmed}`, text: trimmed }];
  }
  if (Array.isArray(parsed)) {
    return parsed.map(ruleFromItem).filter((item): item is ExtractedRule => item !== undefined);
  }
  if (typeof parsed === "string") {
    const text = parsed.trim();
    return text ? [{ key: `text:${text}`, text }] : [];
  }
  const record = asRecord(parsed);
  if (!record) return [];
  if (Array.isArray(record.rules)) {
    const rules = record.rules
      .map(ruleFromItem)
      .filter((item): item is ExtractedRule => item !== undefined);
    if (rules.length > 0) return rules;
  }
  for (const field of ["markdown", "context", "text", "content", "result", "prompt"]) {
    const value = record[field];
    if (typeof value === "string" && value.trim().length > 0) {
      return [{ key: `${field}:${value}`, text: value }];
    }
  }
  return [];
}

export class ClaudeMemRuntimeClient implements ClaudeMemRuntimePort {
  readonly #options: ClaudeMemRuntimeClientOptions;
  readonly #fetch: FetchLike;
  readonly #timeouts: ClaudeMemRuntimeTimeouts;
  readonly #seenRulesBySession = new Map<string, Set<string>>();
  /** Sessions whose context was compacted; next rules lookup tells the Worker to forget delivered rules. */
  readonly #restartedRuleSessions = new Set<string>();
  readonly #pendingCaptures = new Set<Promise<void>>();
  readonly #captureChains = new Map<string, Promise<void>>();
  readonly #endedSessions = new Set<string>();

  constructor(options: ClaudeMemRuntimeClientOptions = {}) {
    this.#options = options;
    this.#fetch = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.#timeouts = {
      injectMs: options.timeouts?.injectMs ?? CLAUDE_MEM_CONTEXT_INJECT_TIMEOUT_MS,
      rulesMs: options.timeouts?.rulesMs ?? CLAUDE_MEM_RULES_TIMEOUT_MS,
      captureMs: options.timeouts?.captureMs ?? CLAUDE_MEM_CAPTURE_TIMEOUT_MS,
      toolMs: options.timeouts?.toolMs ?? CLAUDE_MEM_TOOL_TIMEOUT_MS,
    };
  }

  get dataDir(): string {
    return resolveClaudeMemRuntimeDataDir(this.#options);
  }

  get settingsPath(): string {
    return resolveClaudeMemRuntimeSettingsPath(this.#options);
  }

  async resolveSettings(): Promise<ClaudeMemRuntimeState> {
    return resolveClaudeMemRuntimeState(this.#options);
  }

  async resolveState(): Promise<ClaudeMemRuntimeState> {
    return this.resolveSettings();
  }

  async getState(): Promise<ClaudeMemRuntimeState> {
    return this.resolveSettings();
  }

  async resolveWorkerPort(): Promise<number> {
    return (await this.resolveSettings()).workerPort;
  }

  async isEnabled(): Promise<boolean> {
    return (await this.resolveSettings()).enabled;
  }

  async getRulesInjectMode(): Promise<ClaudeMemRuntimeState["rulesInjectMode"]> {
    return (await this.resolveSettings()).rulesInjectMode;
  }

  resetSession(sessionId?: string): void {
    if (sessionId === undefined) {
      for (const id of this.#seenRulesBySession.keys()) this.#restartedRuleSessions.add(id);
      this.#seenRulesBySession.clear();
      return;
    }
    this.#seenRulesBySession.delete(sessionId);
    this.#restartedRuleSessions.add(sessionId);
  }

  async getContextInject(input: ClaudeMemContextInjectInput = {}): Promise<string | null> {
    const state = await this.resolveSettings();
    if (!state.enabled) return null;
    const params = new URLSearchParams();
    const projects = input.projects?.map((item) => item.trim()).filter(Boolean) ?? [];
    if (projects.length > 0) {
      for (const project of projects) params.append("projects", project);
    } else if (input.project?.trim()) {
      params.set("project", input.project.trim());
    }
    if (input.cwd?.trim()) params.set("cwd", input.cwd.trim());
    if (input.branch?.trim()) params.set("branch", input.branch.trim());
    if (input.sessionId?.trim()) params.set("sessionId", input.sessionId.trim());
    if (input.platformSource?.trim()) params.set("platformSource", input.platformSource.trim());
    const query = params.toString();
    const result = await this.#requestText({
      port: state.workerPort,
      method: "GET",
      path: `/api/context/inject${query ? `?${query}` : ""}`,
      timeoutMs: this.#timeouts.injectMs,
      signal: input.signal,
      accept: "text/plain, */*",
    });
    if (result.kind !== "response" || !result.ok) return null;
    if (!result.text.trim()) return null;
    return boundChars(result.text, CLAUDE_MEM_CONTEXT_INJECT_MAX_CHARS, CONTEXT_TRUNCATION_NOTICE);
  }

  async injectContext(input: ClaudeMemContextInjectInput = {}): Promise<string | null> {
    return this.getContextInject(input);
  }

  async getSmartRules(input: ClaudeMemRulesInput): Promise<string | null> {
    const state = await this.resolveSettings();
    if (!state.enabled || state.rulesInjectMode !== "smart") return null;
    const sessionId = input.sessionId?.trim();
    if (!sessionId) return null;
    // 修复原因：真实 claude-mem 17.13 的 `POST /api/context/rules` 通过 passthrough schema 读取 `q`；
    // 之前发送的 `prompt` 被静默忽略，主题规则永远匹配不到。真实字段是 `q`。
    const contextRestarted = this.#restartedRuleSessions.has(sessionId);
    const files = input.files?.map((item) => item.trim()).filter(Boolean);
    const body = compactRecord({
      sessionId,
      q: input.prompt,
      files: files && files.length > 0 ? files : undefined,
      cwd: input.cwd,
      project: input.project,
      platformSource: input.platformSource,
      contextRestarted: contextRestarted ? true : undefined,
    });
    const result = await this.#requestText({
      port: state.workerPort,
      method: "POST",
      path: "/api/context/rules",
      body,
      timeoutMs: this.#timeouts.rulesMs,
      accept: "application/json, text/plain",
    });
    if (result.kind !== "response" || !result.ok) return null;
    if (contextRestarted) this.#restartedRuleSessions.delete(sessionId);
    const rules = extractRules(result.text);
    if (rules.length === 0) return null;
    let seen = this.#seenRulesBySession.get(sessionId);
    if (!seen) {
      seen = new Set();
      this.#seenRulesBySession.set(sessionId, seen);
    }
    const fresh = rules.filter((rule) => !seen.has(rule.key));
    if (fresh.length === 0) return null;
    for (const rule of fresh) seen.add(rule.key);
    const combined = fresh.map((rule) => rule.text).join("\n");
    return boundChars(combined, CLAUDE_MEM_RULES_MAX_CHARS, RULES_TRUNCATION_NOTICE);
  }

  captureSessionInit(input: ClaudeMemCaptureSessionInitInput): void {
    const contentSessionId = resolveContentSessionId(input);
    if (!contentSessionId) return;
    this.#endedSessions.delete(contentSessionId);
    this.#scheduleCapture(
      contentSessionId,
      "/api/sessions/init",
      compactRecord({
        contentSessionId,
        project: input.project,
        prompt: input.prompt,
        cwd: input.cwd,
        platformSource: input.platformSource,
        customTitle: input.customTitle,
        nativePromptId: input.nativePromptId,
      }),
    );
  }

  captureObservation(input: ClaudeMemCaptureObservationInput): void {
    const contentSessionId = resolveContentSessionId(input);
    const toolName = (input.toolName ?? input.tool_name)?.trim();
    if (!contentSessionId || !toolName) return;
    this.#scheduleCapture(
      contentSessionId,
      "/api/sessions/observations",
      compactRecord({
        contentSessionId,
        tool_name: toolName,
        native_tool_name: input.nativeToolName,
        tool_input:
          input.toolInput === undefined
            ? undefined
            : truncateToolPayload(input.toolInput, CLAUDE_MEM_CAPTURE_STRING_MAX_CHARS),
        tool_response:
          input.toolResponse === undefined
            ? undefined
            : truncateToolPayload(input.toolResponse, CLAUDE_MEM_CAPTURE_STRING_MAX_CHARS),
        cwd: input.cwd,
        agentId: input.agentId,
        agentType: input.agentType,
        platformSource: input.platformSource,
        tool_use_id: input.toolUseId,
      }),
    );
  }

  captureSummarize(input: ClaudeMemCaptureSummarizeInput): void {
    const contentSessionId = resolveContentSessionId(input);
    if (!contentSessionId) return;
    this.#scheduleCapture(
      contentSessionId,
      "/api/sessions/summarize",
      compactRecord({
        contentSessionId,
        last_assistant_message: input.lastAssistantMessage ?? input.last_assistant_message,
        agentId: input.agentId,
        observedModel: input.observedModel,
        observedBilling: input.observedBilling,
        cwd: input.cwd,
        platformSource: input.platformSource,
      }),
    );
  }

  captureSessionEnd(input: ClaudeMemCaptureSessionEndInput): void {
    const contentSessionId = resolveContentSessionId(input);
    if (!contentSessionId) return;
    // 修复原因：close/delete 与 runtime dispose 都可能触发同一 ZCode 会话的 session-end；
    // 同一次 session/init 周期内只发送一次，下一次 init 时再清除标记。
    if (this.#endedSessions.has(contentSessionId)) return;
    this.#endedSessions.add(contentSessionId);
    this.#scheduleCapture(
      contentSessionId,
      "/api/sessions/session-end",
      compactRecord({
        contentSessionId,
        platformSource: input.platformSource,
        reason: input.reason,
        cwd: input.cwd,
      }),
    );
  }

  async flushPendingCaptures(): Promise<void> {
    while (this.#pendingCaptures.size > 0) {
      await Promise.allSettled(this.#pendingCaptures);
    }
  }

  async memorySearch(input: ClaudeMemSearchInput = {}): Promise<string> {
    const state = await this.resolveSettings();
    if (!state.enabled) return CLAUDE_MEM_DISABLED_TOOL_MESSAGE;
    const params = new URLSearchParams();
    addQueryValue(params, "query", input.query);
    addQueryValue(params, "project", input.project);
    addQueryValue(params, "projects", input.projects);
    addQueryValue(params, "limit", input.limit);
    addQueryValue(params, "offset", input.offset);
    addQueryValue(params, "type", input.type);
    addQueryValue(params, "format", input.format);
    addQueryValue(params, "orderBy", input.orderBy);
    addQueryValue(params, "platformSource", input.platformSource);
    addQueryValue(params, "dateStart", input.dateStart);
    addQueryValue(params, "dateEnd", input.dateEnd);
    addQueryValue(params, "obs_type", input.obsType);
    addQueryValue(params, "concepts", input.concepts);
    addQueryValue(params, "files", input.files);
    addQueryValue(params, "deep", input.deep);
    const query = params.toString();
    return this.#toolRequest(
      state,
      `/api/search${query ? `?${query}` : ""}`,
      "GET",
      undefined,
    );
  }

  async memoryTimeline(input: ClaudeMemTimelineInput = {}): Promise<string> {
    const state = await this.resolveSettings();
    if (!state.enabled) return CLAUDE_MEM_DISABLED_TOOL_MESSAGE;
    const params = new URLSearchParams();
    addQueryValue(params, "anchor", input.anchor);
    addQueryValue(params, "query", input.query);
    addQueryValue(params, "depth_before", input.depthBefore ?? input.depth_before);
    addQueryValue(params, "depth_after", input.depthAfter ?? input.depth_after);
    addQueryValue(params, "project", input.project);
    addQueryValue(params, "projects", input.projects);
    addQueryValue(params, "platformSource", input.platformSource);
    addQueryValue(params, "limit", input.limit);
    addQueryValue(params, "offset", input.offset);
    addQueryValue(params, "orderBy", input.orderBy);
    const query = params.toString();
    return this.#toolRequest(
      state,
      `/api/timeline${query ? `?${query}` : ""}`,
      "GET",
      undefined,
    );
  }

  async memoryGetObservations(input: ClaudeMemGetObservationsInput): Promise<string> {
    const state = await this.resolveSettings();
    if (!state.enabled) return CLAUDE_MEM_DISABLED_TOOL_MESSAGE;
    const ids = (input.ids ?? []).map(normalizeObservationId);
    if (ids.length === 0) return "No observation IDs provided.";
    const keptIds = ids.slice(0, CLAUDE_MEM_BATCH_MAX_IDS);
    const omittedIds = ids.length - keptIds.length;
    const extraHint =
      omittedIds > 0
        ? `${omittedIds} extra ID(s) omitted: memory_get_observations accepts at most ${CLAUDE_MEM_BATCH_MAX_IDS} IDs per call; request them separately.`
        : undefined;
    const body = compactRecord({
      ids: keptIds,
      orderBy: input.orderBy,
      limit: input.limit,
      project: input.project,
      projects: input.projects,
      platformSource: input.platformSource,
    });
    return this.#toolRequest(state, "/api/observations/batch", "POST", body, extraHint);
  }

  async memoryTranscriptSegment(input: ClaudeMemTranscriptSegmentInput): Promise<string> {
    const state = await this.resolveSettings();
    if (!state.enabled) return CLAUDE_MEM_DISABLED_TOOL_MESSAGE;
    // 真实 claude-mem 17.13 `POST /api/transcript/segment` 只接受这些字段；
    // 之前把工具入参原样透传（observationId/sessionId/start/end 等虚构字段）导致始终 400。
    const body = compactRecord({
      observation_id: input.observation_id,
      query: input.query,
      project: input.project,
      projects: input.projects,
      platformSource: input.platformSource,
    });
    return this.#toolRequest(state, "/api/transcript/segment", "POST", body);
  }

  async memorySave(input: ClaudeMemMemorySaveInput): Promise<string> {
    const state = await this.resolveSettings();
    if (!state.enabled) return CLAUDE_MEM_DISABLED_TOOL_MESSAGE;
    if (typeof input.text !== "string" || input.text.trim().length === 0) {
      return "Memory text is required.";
    }
    const body = compactRecord({
      text: input.text,
      title: input.title,
      project: input.project,
      metadata: input.metadata,
      cwd: input.cwd,
    });
    return this.#toolRequest(state, "/api/memory/save", "POST", body);
  }

  async memory_search(input: ClaudeMemSearchInput = {}): Promise<string> {
    return this.memorySearch(input);
  }

  async memory_timeline(input: ClaudeMemTimelineInput = {}): Promise<string> {
    return this.memoryTimeline(input);
  }

  async memory_get_observations(input: ClaudeMemGetObservationsInput): Promise<string> {
    return this.memoryGetObservations(input);
  }

  async memory_transcript_segment(input: ClaudeMemTranscriptSegmentInput): Promise<string> {
    return this.memoryTranscriptSegment(input);
  }

  async memory_save(input: ClaudeMemMemorySaveInput): Promise<string> {
    return this.memorySave(input);
  }

  #debug(message: string, context?: Record<string, unknown>): void {
    this.#options.logger?.debug?.(message, context);
  }

  #scheduleCapture(
    sessionKey: string,
    path: string,
    body: Record<string, unknown>,
  ): void {
    // 同一会话的捕获请求保持顺序（init → observations → summarize → session-end），
    // 避免琐碎轮次延迟补发的 init 与首个 observation 竞争到达 Worker。
    const previous = this.#captureChains.get(sessionKey) ?? Promise.resolve();
    const task = previous
      .catch(() => undefined)
      .then(() => this.#runCapture(path, body));
    this.#captureChains.set(sessionKey, task);
    this.#pendingCaptures.add(task);
    void task.finally(() => {
      this.#pendingCaptures.delete(task);
      if (this.#captureChains.get(sessionKey) === task) {
        this.#captureChains.delete(sessionKey);
      }
    });
  }

  async #runCapture(path: string, body: Record<string, unknown>): Promise<void> {
    try {
      const state = await this.resolveSettings();
      if (!state.enabled) return;
      const result = await this.#requestText({
        port: state.workerPort,
        method: "POST",
        path,
        body,
        timeoutMs: this.#timeouts.captureMs,
        accept: "application/json",
      });
      if (result.kind !== "response") return;
      if (!result.ok) {
        this.#debug("claude-mem capture request returned non-OK status", {
          path,
          status: result.status,
        });
      }
    } catch (error) {
      this.#debug("claude-mem capture request failed", { path, error: errorMessage(error) });
    }
  }

  async #requestText(input: RequestTextInput): Promise<RequestTextResult> {
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort(input.signal?.reason);
    if (input.signal) {
      if (input.signal.aborted) controller.abort(input.signal.reason);
      else input.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(), input.timeoutMs);
    (timer as { unref?: () => void }).unref?.();
    try {
      const headers: Record<string, string> = { accept: input.accept };
      if (input.body !== undefined) headers["content-type"] = "application/json";
      const response = await this.#fetch(`http://127.0.0.1:${input.port}${input.path}`, {
        method: input.method,
        headers,
        body: input.body === undefined ? undefined : JSON.stringify(input.body),
        signal: controller.signal,
      });
      const text = await response.text();
      return { kind: "response", ok: response.ok, status: response.status, text };
    } catch (error) {
      this.#debug("claude-mem worker request failed", {
        method: input.method,
        path: input.path,
        error: errorMessage(error),
      });
      return {
        kind: "unreachable",
        reason: controller.signal.aborted
          ? input.signal?.aborted
            ? "aborted"
            : "timeout"
          : "network",
      };
    } finally {
      clearTimeout(timer);
      if (input.signal) input.signal.removeEventListener("abort", onExternalAbort);
    }
  }

  async #toolRequest(
    state: ClaudeMemRuntimeState,
    path: string,
    method: "GET" | "POST",
    body: Record<string, unknown> | undefined,
    extraHint?: string,
  ): Promise<string> {
    const result = await this.#requestText({
      port: state.workerPort,
      method,
      path,
      body,
      timeoutMs: this.#timeouts.toolMs,
      accept: "application/json, text/plain",
    });
    if (result.kind === "unreachable") return CLAUDE_MEM_OFFLINE_TOOL_MESSAGE;
    if (!result.ok) return formatToolHttpError(result.status, result.text);
    if (!result.text.trim()) return "";
    const bounded = boundToolResponseText(result.text, {
      maxBytes: CLAUDE_MEM_TOOL_RESPONSE_MAX_BYTES,
      extraHint,
    });
    return utf8ByteLength(bounded) <= CLAUDE_MEM_TOOL_RESPONSE_MAX_BYTES
      ? bounded
      : boundToolResponseText(bounded, { maxBytes: CLAUDE_MEM_TOOL_RESPONSE_MAX_BYTES });
  }
}
