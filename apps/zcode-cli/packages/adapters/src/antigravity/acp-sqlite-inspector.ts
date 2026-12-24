import { statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const ERROR_STEP_TYPE = 17;
const MAX_ERROR_PAYLOAD_BYTES = 16_384;
const VALIDATION_REQUIRED = /\bVALIDATION_REQUIRED\b/;
const QUOTA_EXHAUSTED = /\bQUOTA_EXHAUSTED\b/;
const INVALID_THINKING_SIGNATURE =
  /\bINVALID_THINKING_SIGNATURE\b|\bmessages\.\d+\.content\.\d+(?:\.thinking\.signature: Field required|: Invalid `signature` in `thinking` block)/;
const STREAM_IDLE_TIMEOUT = /\brequest failed: stream idle timeout\b/i;
const NETWORK_ISSUE_BANNER =
  /There was a network issue connecting to the server, please try again\./i;
const TRANSPORT_ERROR_LINE =
  /\b(?:stream reading error|request failed: (?:Post|Get) "https?:\/\/[^"\n]{1,512}"): [^\n]{0,256}(?:unexpected EOF|(?<![A-Za-z0-9_])EOF|connection reset by peer|broken pipe|network is unreachable|no such host|TLS handshake timeout|i\/o timeout|context deadline exceeded|connection refused|use of closed network connection)(?![A-Za-z_])/i;
const VALIDATION_URL_PATTERN =
  /https?:\/\/[^\s"'\\]+(?:accounts\.google\.com|antigravity\.google|google\.com\/[^\s"'\\]*verif)[^\s"'\\]*/i;
const JSON_ERROR_START = /\{\s*"error"\s*:/g;
const RESET_TIMESTAMP = /\bquotaResetTimeStamp["']?\s*:\s*["']?([^\s"',}\]]+)/;
const RESET_DELAY =
  /\b(?:quotaResetDelay|retryDelay)["']?\s*:\s*["']?((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)/;
const RESETS_IN = /\bResets in ((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)/i;
const GO_DURATION_PART = /(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|h|m|s)/g;
const GO_DURATION_UNIT_MS: Record<string, number> = {
  ns: 1e-6,
  us: 1e-3,
  µs: 1e-3,
  μs: 1e-3,
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
};
const SESSION_ID_PATTERN = /^[\w-]+$/;

export interface AntigravityTurnRiskBase {
  readonly code: string;
  readonly message: string;
  readonly rawExcerpt?: string;
}

export interface AntigravityValidationRequiredRisk extends AntigravityTurnRiskBase {
  readonly kind: "validation_required";
  readonly code: "VALIDATION_REQUIRED";
  readonly httpStatus: 403;
  readonly retryable: false;
  readonly verificationUrl?: string;
}

export interface AntigravityQuotaExhaustedRisk extends AntigravityTurnRiskBase {
  readonly kind: "quota_exhausted";
  readonly code: "QUOTA_EXHAUSTED";
  readonly httpStatus: 429;
  readonly retryable: false;
  readonly resetAt?: string;
}

export interface AntigravityInvalidThinkingSignatureRisk extends AntigravityTurnRiskBase {
  readonly kind: "invalid_thinking_signature";
  readonly code: "INVALID_THINKING_SIGNATURE";
  readonly retryable: true;
  readonly brokenSession: true;
}

export interface AntigravityTransientStreamDropRisk extends AntigravityTurnRiskBase {
  readonly kind: "transient_stream_drop";
  readonly retryable: true;
}

export type AntigravityTurnRisk =
  | AntigravityValidationRequiredRisk
  | AntigravityQuotaExhaustedRisk
  | AntigravityInvalidThinkingSignatureRisk
  | AntigravityTransientStreamDropRisk;

export interface InspectAntigravityTurnOptions {
  readonly profileDir: string;
  readonly acpSessionId: string;
  readonly sinceStepIndex: number;
  readonly now?: Date;
}

export function resolveAntigravitySessionDatabasePath(
  profileDir: string,
  acpSessionId: string,
): string | undefined {
  const id = acpSessionId.trim();
  if (!id || !SESSION_ID_PATTERN.test(id)) return undefined;
  return join(profileDir, "antigravity-acp", "conversations", `${id}.db`);
}

export function readAntigravitySessionStepWatermark(
  profileDir: string,
  acpSessionId: string,
): number {
  const dbPath = resolveAntigravitySessionDatabasePath(profileDir, acpSessionId);
  if (!dbPath) return -1;
  return (
    readSteps(dbPath, (database) => {
      const row = database.prepare("SELECT max(idx) AS idx FROM steps").get() as
        | { idx?: unknown }
        | undefined;
      return typeof row?.idx === "number" ? row.idx : -1;
    }) ?? -1
  );
}

export function inspectAntigravityTurnSteps(
  options: InspectAntigravityTurnOptions,
): AntigravityTurnRisk | null {
  const dbPath = resolveAntigravitySessionDatabasePath(options.profileDir, options.acpSessionId);
  if (!dbPath) return null;
  const payloadText = readSteps(dbPath, (database) => {
    const rows = database
      .prepare(
        `SELECT idx, step_type AS type, status, step_payload AS payload
           FROM steps WHERE idx > ? ORDER BY idx ASC`,
      )
      .all(options.sinceStepIndex) as Array<{
      idx?: unknown;
      type?: unknown;
      status?: unknown;
      payload?: unknown;
    }>;
    if (rows.length === 0) return "";
    const parts: string[] = [];
    let consumed = 0;
    for (const row of rows) {
      const isErrorStep = row.type === ERROR_STEP_TYPE;
      if (!isErrorStep) continue;
      const text = decodePayload(row.payload);
      if (!text) continue;
      const remaining = MAX_ERROR_PAYLOAD_BYTES - consumed;
      if (remaining <= 0) break;
      const slice = text.length > remaining ? text.slice(0, remaining) : text;
      parts.push(slice);
      consumed += slice.length;
    }
    if (parts.length > 0) return parts.join("\n");
    // 某些上游版本把错误写在非 17 的步骤正文里；仅在没有 error step 时回退扫描新增步骤。
    for (const row of rows) {
      const text = decodePayload(row.payload);
      if (text) parts.push(text.slice(0, 2_048));
    }
    return parts.join("\n");
  });
  if (!payloadText) return null;
  return classifyAntigravityTurnFailure(payloadText, options.now);
}

export function classifyAntigravityTurnFailure(
  rawText: string,
  now: Date = new Date(),
): AntigravityTurnRisk | null {
  const text = rawText.trim();
  if (!text) return null;
  const excerpt = text.slice(0, 2_048);
  const validationUrl = extractValidationUrl(text);
  if (VALIDATION_REQUIRED.test(text) || validationUrl !== undefined) {
    return {
      code: "VALIDATION_REQUIRED",
      httpStatus: 403,
      kind: "validation_required",
      message:
        validationUrl !== undefined
          ? `Google account verification is required (403 VALIDATION_REQUIRED). Verify this account at ${validationUrl} and then retry. This request will not be retried automatically.`
          : "Google account verification is required (403 VALIDATION_REQUIRED). Verify this account in your browser and then retry. This request will not be retried automatically.",
      rawExcerpt: excerpt,
      retryable: false,
      ...(validationUrl !== undefined ? { verificationUrl: validationUrl } : {}),
    };
  }
  if (QUOTA_EXHAUSTED.test(text) || RESET_TIMESTAMP.test(text)) {
    const resetAt = extractResetAt(text, now);
    return {
      code: "QUOTA_EXHAUSTED",
      httpStatus: 429,
      kind: "quota_exhausted",
      message:
        resetAt !== undefined
          ? `Antigravity quota exhausted (429 QUOTA_EXHAUSTED). Quota resets at ${resetAt}. Switch to another Antigravity account or wait until the reset time before retrying.`
          : "Antigravity quota exhausted (429 QUOTA_EXHAUSTED). Switch to another Antigravity account or wait for the quota window to reset before retrying.",
      rawExcerpt: excerpt,
      retryable: false,
      ...(resetAt !== undefined ? { resetAt } : {}),
    };
  }
  if (INVALID_THINKING_SIGNATURE.test(text)) {
    return {
      brokenSession: true,
      code: "INVALID_THINKING_SIGNATURE",
      kind: "invalid_thinking_signature",
      message:
        "Antigravity rejected the saved conversation thinking signature. The ACP session must be rebuilt from Zeno canonical history.",
      rawExcerpt: excerpt,
      retryable: true,
    };
  }
  if (STREAM_IDLE_TIMEOUT.test(text)) {
    return {
      code: "STREAM_IDLE_TIMEOUT",
      kind: "transient_stream_drop",
      message: "Antigravity timed out waiting for the upstream response. Retry this turn.",
      rawExcerpt: excerpt,
      retryable: true,
    };
  }
  if (NETWORK_ISSUE_BANNER.test(text) || TRANSPORT_ERROR_LINE.test(text)) {
    return {
      code: "NETWORK_ERROR",
      kind: "transient_stream_drop",
      message: "A transient network issue interrupted Antigravity's response. Retry this turn.",
      rawExcerpt: excerpt,
      retryable: true,
    };
  }
  return null;
}

function readSteps<T>(dbPath: string, read: (database: DatabaseSync) => T): T | null {
  try {
    statSync(dbPath);
  } catch {
    return null;
  }
  let database: DatabaseSync | undefined;
  try {
    database = new DatabaseSync(dbPath, { readOnly: true });
    database.exec("PRAGMA busy_timeout = 100");
    const hasSteps =
      database
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'")
        .get() !== undefined;
    if (!hasSteps) return null;
    return read(database);
  } catch {
    return null;
  } finally {
    try {
      database?.close();
    } catch {
      // ignore close errors
    }
  }
}

function decodePayload(payload: unknown): string {
  if (typeof payload === "string") return payload;
  if (payload instanceof Uint8Array) return Buffer.from(payload).toString("utf8");
  if (payload instanceof ArrayBuffer) return Buffer.from(payload).toString("utf8");
  if (payload && typeof payload === "object" && "data" in payload) {
    const data = (payload as { data?: unknown }).data;
    if (Array.isArray(data) && data.every((item) => typeof item === "number")) {
      return Buffer.from(data).toString("utf8");
    }
  }
  return "";
}

function extractValidationUrl(text: string): string | undefined {
  for (const match of text.matchAll(JSON_ERROR_START)) {
    const start = match.index ?? -1;
    if (start < 0) continue;
    const json = balancedJsonObject(text, start);
    if (!json) continue;
    try {
      const parsed = JSON.parse(json) as {
        error?: { details?: Array<{ metadata?: { validation_url?: unknown } }> };
      };
      for (const detail of parsed.error?.details ?? []) {
        const url = detail?.metadata?.validation_url;
        if (typeof url === "string" && /^https:\/\//i.test(url)) return url;
      }
    } catch {
      // fall through to regex
    }
  }
  const direct = /"validation_url"\s*:\s*"([^"]+)"/.exec(text);
  if (direct?.[1] && /^https:\/\//i.test(direct[1])) return direct[1];
  const match = VALIDATION_URL_PATTERN.exec(text);
  return match?.[0];
}

function balancedJsonObject(text: string, start: number): string | undefined {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  return undefined;
}

function extractResetAt(text: string, now: Date): string | undefined {
  const timestamp = RESET_TIMESTAMP.exec(text)?.[1];
  if (timestamp && !Number.isNaN(Date.parse(timestamp))) return timestamp;
  const delay = RESET_DELAY.exec(text)?.[1] ?? RESETS_IN.exec(text)?.[1];
  if (!delay) return undefined;
  let delayMs = 0;
  for (const [, amount, unit] of delay.matchAll(GO_DURATION_PART)) {
    delayMs += Number(amount) * (GO_DURATION_UNIT_MS[unit] ?? 0);
  }
  if (delayMs <= 0) return undefined;
  return new Date(now.getTime() + delayMs).toISOString();
}
