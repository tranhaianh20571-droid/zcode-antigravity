import { CLAUDE_MEM_CAPTURE_STRING_MAX_CHARS } from "./contract.js";

const DEFAULT_TRUNCATION_HINT = (omitted: number) =>
  `${omitted} more omitted, narrow query / paginate`;
const PLAIN_TRUNCATION_HINT = "response truncated; narrow query / paginate";
const CONTENT_TEXT_TRUNCATION_HINT = "\n\n[truncated; narrow query / paginate]";

const RECORD_ARRAY_KEYS = new Set([
  "observations",
  "sessions",
  "prompts",
  "results",
  "items",
  "memories",
  "records",
  "entries",
  "segments",
  "messages",
  "events",
  "toolUses",
  "tool_uses",
]);

export function utf8ByteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

/** Slice by UTF-16 code units without leaving a dangling high surrogate. */
export function truncateStringChars(value: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (value.length <= maxChars) return value;
  let sliced = value.slice(0, maxChars);
  const lastCode = sliced.charCodeAt(sliced.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) sliced = sliced.slice(0, -1);
  return sliced;
}

/** Recursively truncate strings inside tool input/response payloads. */
export function truncateToolPayload(
  value: unknown,
  maxChars = CLAUDE_MEM_CAPTURE_STRING_MAX_CHARS,
  depth = 0,
  seen: WeakSet<object> = new WeakSet(),
): unknown {
  if (typeof value === "string") return truncateStringChars(value, maxChars);
  if (value === null || typeof value !== "object") return value;
  if (depth > 32) return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => truncateToolPayload(item, maxChars, depth + 1, seen));
  }
  const output: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    output[key] = truncateToolPayload(item, maxChars, depth + 1, seen);
  }
  return output;
}

/** Largest UTF-8-safe prefix of `value` whose byte length does not exceed `maxBytes`. */
export function truncateToUtf8Bytes(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (utf8ByteLength(value) <= maxBytes) return value;
  let low = 0;
  let high = value.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (utf8ByteLength(value.slice(0, mid)) <= maxBytes) low = mid;
    else high = mid - 1;
  }
  let end = low;
  if (end > 0) {
    const lastCode = value.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
  }
  return value.slice(0, end);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

interface RecordArrayRef {
  readonly parent: Record<string, unknown> | undefined;
  readonly key: string;
  readonly records: unknown[];
}

function collectRecordArrays(
  value: unknown,
  refs: RecordArrayRef[],
  depth = 0,
): void {
  if (depth > 12 || !isRecord(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (RECORD_ARRAY_KEYS.has(key) && Array.isArray(child)) {
      refs.push({ parent: value, key, records: child });
      continue;
    }
    if (isRecord(child)) collectRecordArrays(child, refs, depth + 1);
  }
}

function collectContentTextItems(payload: unknown): Array<Record<string, unknown>> {
  if (!isRecord(payload) || !Array.isArray(payload.content)) return [];
  const items: Array<Record<string, unknown>> = [];
  for (const item of payload.content) {
    if (isRecord(item) && typeof item.text === "string") items.push(item);
  }
  return items;
}

function boundPlainText(rawText: string, maxBytes: number, extraHint?: string): string {
  const extra = extraHint?.trim();
  if (utf8ByteLength(rawText) <= maxBytes && !extra) return rawText;
  if (extra && utf8ByteLength(`${rawText}\n\n${extra}`) <= maxBytes) {
    return `${rawText}\n\n${extra}`;
  }
  const hint = [PLAIN_TRUNCATION_HINT, extra].filter(Boolean).join(" ");
  const suffix = `\n\n${hint}`;
  const budget = maxBytes - utf8ByteLength(suffix);
  if (budget <= 0) return truncateToUtf8Bytes(hint, maxBytes);
  return `${truncateToUtf8Bytes(rawText, budget)}${suffix}`;
}

function boundContentTextPayload(
  payload: Record<string, unknown>,
  items: Array<Record<string, unknown>>,
  maxBytes: number,
  extraHint?: string,
): string | undefined {
  const first = items[0];
  if (!first || items.length !== 1) return undefined;
  const originalText = first.text as string;
  const originalTruncated = first.truncated;
  const originalHint = payload.hint;
  const extra = extraHint?.trim();
  try {
    if (originalTruncated === undefined) first.truncated = true;
    if (extra) payload.hint = extra;
    const fits = (candidateText: string) => {
      first.text = candidateText;
      return utf8ByteLength(JSON.stringify(payload)) <= maxBytes;
    };
    const withSuffix = (length: number) =>
      `${truncateStringChars(originalText, length)}${CONTENT_TEXT_TRUNCATION_HINT}`;
    if (fits(`${originalText}${CONTENT_TEXT_TRUNCATION_HINT}`)) {
      return JSON.stringify(payload);
    }
    let low = 0;
    let high = originalText.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (fits(withSuffix(mid))) low = mid;
      else high = mid - 1;
    }
    if (!fits(withSuffix(low))) {
      first.text = "";
      const fallback = JSON.stringify({
        truncated: true,
        omittedCount: 1,
        hint: [CONTENT_TEXT_TRUNCATION_HINT.trim(), extra]
          .filter((item): item is string => Boolean(item))
          .join(" "),
      });
      return utf8ByteLength(fallback) <= maxBytes
        ? fallback
        : truncateToUtf8Bytes(fallback, maxBytes);
    }
    return JSON.stringify(payload);
  } finally {
    first.text = originalText;
    if (originalTruncated === undefined) delete first.truncated;
    else first.truncated = originalTruncated;
    if (originalHint === undefined) delete payload.hint;
    else payload.hint = originalHint;
  }
}

export interface BoundToolResponseOptions {
  readonly maxBytes: number;
  readonly extraHint?: string;
}

/**
 * Applies the calibrated 32 KB UTF-8 ceiling to a memory tool response.
 * JSON record arrays are trimmed at whole-record boundaries only; the omitted count and
 * pagination hint are included inside the byte budget.
 */
export function boundToolResponseText(
  rawText: string,
  options: BoundToolResponseOptions,
): string {
  const { maxBytes, extraHint } = options;
  const extra = extraHint?.trim();
  if (utf8ByteLength(rawText) <= maxBytes && !extra) return rawText;

  let payload: unknown;
  try {
    payload = JSON.parse(rawText) as unknown;
  } catch {
    return boundPlainText(rawText, maxBytes, extra);
  }

  if (Array.isArray(payload)) {
    const records = payload;
    if (records.length === 0) return boundPlainText(rawText, maxBytes, extra);
    const build = (kept: number): string => {
      const omitted = records.length - kept;
      const hints = [
        omitted > 0 ? DEFAULT_TRUNCATION_HINT(omitted) : undefined,
        extra,
      ].filter((item): item is string => Boolean(item));
      const suffix = hints.length > 0 ? `\n\n${hints.join(" ")}` : "";
      return `${JSON.stringify(records.slice(0, kept))}${suffix}`;
    };
    if (utf8ByteLength(build(records.length)) <= maxBytes) return build(records.length);
    let low = 0;
    let high = records.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (utf8ByteLength(build(mid)) <= maxBytes) low = mid;
      else high = mid - 1;
    }
    const bounded = build(low);
    return utf8ByteLength(bounded) <= maxBytes
      ? bounded
      : truncateToUtf8Bytes(bounded, maxBytes);
  }

  if (!isRecord(payload)) return boundPlainText(rawText, maxBytes, extra);

  const refs: RecordArrayRef[] = [];
  collectRecordArrays(payload, refs);
  const totalRecords = refs.reduce((sum, ref) => sum + ref.records.length, 0);
  if (totalRecords === 0) {
    const contentText = boundContentTextPayload(payload, collectContentTextItems(payload), maxBytes, extra);
    if (contentText !== undefined) return contentText;
    const hints = [
      "1 more omitted, narrow query / paginate",
      extra,
    ].filter((item): item is string => Boolean(item));
    const fallback = JSON.stringify({
      truncated: true,
      omittedCount: 1,
      hint: hints.join(" "),
    });
    return utf8ByteLength(fallback) <= maxBytes
      ? fallback
      : truncateToUtf8Bytes(fallback, maxBytes);
  }

  const build = (kept: number): string => {
    const savedArrays: Array<{ ref: RecordArrayRef; original: unknown[] }> = [];
    let remaining = kept;
    for (const ref of refs) {
      if (!ref.parent) continue;
      const take = Math.min(remaining, ref.records.length);
      remaining -= take;
      savedArrays.push({ ref, original: ref.parent[ref.key] as unknown[] });
      ref.parent[ref.key] = ref.records.slice(0, take);
    }
    const omitted = totalRecords - kept;
    const hasMeta = omitted > 0 || Boolean(extra);
    const savedMeta: Record<string, { present: boolean; value: unknown }> = {};
    if (hasMeta) {
      for (const key of ["truncated", "omittedCount", "hint"]) {
        savedMeta[key] = { present: key in payload, value: payload[key] };
      }
      if (omitted > 0) {
        payload.truncated = true;
        payload.omittedCount = omitted;
        payload.hint = [DEFAULT_TRUNCATION_HINT(omitted), extra]
          .filter((item): item is string => Boolean(item))
          .join(" ");
      } else if (extra) {
        payload.hint = extra;
      }
    }
    const text = JSON.stringify(payload);
    for (const [key, saved] of Object.entries(savedMeta)) {
      if (saved.present) payload[key] = saved.value;
      else delete payload[key];
    }
    for (const { ref, original } of savedArrays) {
      if (ref.parent) ref.parent[ref.key] = original;
    }
    return text;
  };

  if (utf8ByteLength(build(totalRecords)) <= maxBytes) return build(totalRecords);
  let low = 0;
  let high = totalRecords;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (utf8ByteLength(build(mid)) <= maxBytes) low = mid;
    else high = mid - 1;
  }
  const bounded = build(low);
  return utf8ByteLength(bounded) <= maxBytes
    ? bounded
    : truncateToUtf8Bytes(bounded, maxBytes);
}
