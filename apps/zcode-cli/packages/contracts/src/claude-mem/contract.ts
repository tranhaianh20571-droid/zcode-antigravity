import type { ClaudeMemRulesInjectMode } from "@zcode/shared";

export type { ClaudeMemRulesInjectMode };

/** Timeout for session-start context injection (`GET /api/context/inject`). */
export const CLAUDE_MEM_CONTEXT_INJECT_TIMEOUT_MS = 1_500;
/** Character ceiling applied to the injected context text. */
export const CLAUDE_MEM_CONTEXT_INJECT_MAX_CHARS = 25_000;
/** Timeout for smart rules lookup (`POST /api/context/rules`). */
export const CLAUDE_MEM_RULES_TIMEOUT_MS = 500;
/** Character ceiling applied to smart rules content. */
export const CLAUDE_MEM_RULES_MAX_CHARS = 10_000;
/** Background capture timeout (`/api/sessions/*`). */
export const CLAUDE_MEM_CAPTURE_TIMEOUT_MS = 3_000;
/** Maximum characters kept for each tool input/response string in observations. */
export const CLAUDE_MEM_CAPTURE_STRING_MAX_CHARS = 16_000;
/** UTF-8 byte ceiling for the 5 memory tool responses. */
export const CLAUDE_MEM_TOOL_RESPONSE_MAX_BYTES = 32 * 1024;
/** Maximum observation IDs accepted by one `memory_get_observations` call. */
export const CLAUDE_MEM_BATCH_MAX_IDS = 20;
/** Default timeout for interactive memory tool requests. */
export const CLAUDE_MEM_TOOL_TIMEOUT_MS = 5_000;
/**
 * Shared claude-mem `platformSource` for every engine inside ZCode (native + Antigravity ACP),
 * so one ZCode conversation maps to exactly one claude-mem session across engine/account switches.
 */
export const CLAUDE_MEM_PLATFORM_SOURCE = "zcode";
/** Friendly tool fallback when the local worker is unavailable. */
export const CLAUDE_MEM_OFFLINE_TOOL_MESSAGE =
  "claude-mem worker is unavailable (offline or timed out). Memory lookup skipped.";
/** Short tool result returned once claude-mem is disabled mid-session. */
export const CLAUDE_MEM_DISABLED_TOOL_MESSAGE = "claude-mem is disabled.";
/** Upper bound applied to worker `error` text surfaced in HTTP error tool results. */
export const CLAUDE_MEM_TOOL_HTTP_ERROR_MAX_CHARS = 500;

export interface ClaudeMemRuntimeLogger {
  debug?(message: string, context?: Record<string, unknown>): void;
}

export interface ClaudeMemRuntimeTimeouts {
  readonly injectMs: number;
  readonly rulesMs: number;
  readonly captureMs: number;
  readonly toolMs: number;
}

export interface ClaudeMemRuntimeClientOptions {
  readonly homeDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly zcodeHome?: string;
  readonly fetchImpl?: typeof fetch;
  readonly logger?: ClaudeMemRuntimeLogger;
  readonly timeouts?: Partial<ClaudeMemRuntimeTimeouts>;
}

export interface ClaudeMemRuntimeState {
  readonly enabled: boolean;
  readonly rulesInjectMode: ClaudeMemRulesInjectMode;
  readonly workerPort: number;
  readonly dataDir: string;
  readonly settingsPath: string;
}

export interface ClaudeMemContextInjectInput {
  readonly cwd?: string;
  readonly project?: string;
  readonly projects?: readonly string[];
  readonly branch?: string;
  readonly sessionId?: string;
  readonly platformSource?: string;
  readonly signal?: AbortSignal;
}

export interface ClaudeMemRulesInput {
  readonly sessionId: string;
  readonly prompt?: string;
  /** Files touched this turn; matched against `files:` conditional rules. */
  readonly files?: readonly string[];
  readonly cwd?: string;
  readonly project?: string;
  readonly platformSource?: string;
}

export interface ClaudeMemCaptureSessionInitInput {
  readonly contentSessionId?: string;
  readonly sessionId?: string;
  readonly project?: string;
  readonly prompt?: string;
  readonly cwd?: string;
  readonly platformSource?: string;
  readonly customTitle?: string;
  readonly nativePromptId?: string;
}

export interface ClaudeMemCaptureObservationInput {
  readonly contentSessionId?: string;
  readonly sessionId?: string;
  readonly toolName?: string;
  readonly tool_name?: string;
  readonly nativeToolName?: string;
  readonly toolInput?: unknown;
  readonly toolResponse?: unknown;
  readonly cwd?: string;
  readonly agentId?: string;
  readonly agentType?: string;
  readonly platformSource?: string;
  readonly toolUseId?: string;
}

export interface ClaudeMemCaptureSummarizeInput {
  readonly contentSessionId?: string;
  readonly sessionId?: string;
  readonly lastAssistantMessage?: string;
  readonly last_assistant_message?: string;
  readonly agentId?: string;
  readonly observedModel?: string;
  readonly observedBilling?: string;
  readonly cwd?: string;
  readonly platformSource?: string;
}

export interface ClaudeMemCaptureSessionEndInput {
  readonly contentSessionId?: string;
  readonly sessionId?: string;
  readonly platformSource?: string;
  readonly reason?: string;
  readonly cwd?: string;
}

export interface ClaudeMemSearchInput {
  readonly query?: string;
  readonly project?: string;
  readonly projects?: readonly string[];
  readonly limit?: number;
  readonly offset?: number;
  readonly type?: string | readonly string[];
  readonly format?: string;
  readonly orderBy?: string;
  readonly platformSource?: string;
  readonly dateStart?: string;
  readonly dateEnd?: string;
  readonly obsType?: string;
  readonly concepts?: readonly string[];
  readonly files?: readonly string[];
  readonly deep?: boolean;
}

export interface ClaudeMemTimelineInput {
  readonly anchor?: string | number;
  readonly query?: string;
  readonly depthBefore?: number;
  readonly depthAfter?: number;
  readonly depth_before?: number;
  readonly depth_after?: number;
  readonly project?: string;
  readonly projects?: readonly string[];
  readonly platformSource?: string;
  readonly limit?: number;
  readonly offset?: number;
  readonly orderBy?: string;
}

export interface ClaudeMemGetObservationsInput {
  readonly ids: readonly (string | number)[];
  readonly orderBy?: string;
  readonly limit?: number;
  readonly project?: string;
  readonly projects?: readonly string[];
  readonly platformSource?: string;
}

export interface ClaudeMemTranscriptSegmentInput {
  /** Real claude-mem 17.13 `POST /api/transcript/segment` body: positive integer observation id. */
  readonly observation_id: number;
  readonly query?: string;
  readonly project?: string;
  readonly projects?: readonly string[];
  readonly platformSource?: string;
}

export interface ClaudeMemMemorySaveInput {
  readonly text: string;
  readonly title?: string;
  readonly project?: string;
  readonly metadata?: Record<string, unknown>;
  readonly cwd?: string;
}
