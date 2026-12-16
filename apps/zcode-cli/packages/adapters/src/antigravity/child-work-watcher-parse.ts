import { isAbsolute, relative, resolve } from "node:path";

export interface AntigravityChildTranscriptToolCall {
  readonly name: string;
  readonly args?: unknown;
}

export interface AntigravityChildTranscriptStep {
  readonly stepIndex: number;
  readonly type: string;
  readonly status?: string;
  readonly createdAt?: string;
  readonly thinking?: string;
  readonly content?: string;
  readonly error?: string;
  readonly model?: string;
  readonly toolCalls?: readonly AntigravityChildTranscriptToolCall[];
}

export interface AntigravityInboxMessage {
  readonly fileName: string;
  readonly id?: string;
  readonly sender?: string;
  readonly timestamp?: string;
  readonly priority?: string;
  readonly content?: string;
  readonly read: boolean;
  readonly sourceMetadata?: {
    readonly conversationId?: string;
    readonly tool?: {
      readonly conversationId?: string;
      readonly toolCall?: {
        readonly id?: string;
        readonly name?: string;
        readonly argumentsJson?: string;
      };
    };
  };
}

export function isSafeSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment.length <= 256 &&
    segment !== "." &&
    segment !== ".." &&
    !segment.includes("\\") &&
    !segment.includes("/") &&
    !segment.includes("\u0000")
  );
}

export function normalizeComparablePath(value: string): string {
  const stripped = value.startsWith("\\\\?\\") ? value.slice(4) : value;
  const resolved = resolve(stripped);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function isPathInside(root: string, candidate: string): boolean {
  const rel = relative(normalizeComparablePath(root), normalizeComparablePath(candidate));
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

export function parseTimestamp(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

export function parseTranscriptStep(raw: unknown): AntigravityChildTranscriptStep | undefined {
  const record = asRecord(raw);
  if (!record) return undefined;
  const stepIndex = record.step_index;
  const type = stringValue(record.type);
  if (typeof stepIndex !== "number" || !Number.isInteger(stepIndex) || stepIndex < 0 || !type) {
    return undefined;
  }
  const toolCalls = Array.isArray(record.tool_calls)
    ? record.tool_calls.flatMap((entry) => {
        const call = asRecord(entry);
        const name = stringValue(call?.name);
        return name ? [{ args: call?.args, name }] : [];
      })
    : undefined;
  return {
    content:
      stringValue(record.content) ??
      (typeof record.content === "string" ? record.content : undefined),
    createdAt: stringValue(record.created_at),
    error: stringValue(record.error) ?? (typeof record.error === "string" ? record.error : undefined),
    model: stringValue(record.model),
    status: stringValue(record.status),
    stepIndex,
    thinking:
      stringValue(record.thinking) ??
      (typeof record.thinking === "string" ? record.thinking : undefined),
    type,
    ...(toolCalls && toolCalls.length > 0 ? { toolCalls } : {}),
  };
}

export function parseInboxMessage(
  raw: unknown,
  fileName: string,
  readReceipts: Readonly<Record<string, boolean>>,
): AntigravityInboxMessage | undefined {
  const record = asRecord(raw);
  if (!record) return undefined;
  const id = stringValue(record.id);
  const stem = fileName.endsWith(".json") ? fileName.slice(0, -5) : fileName;
  const read = readReceipts[stem] === true || (id !== undefined && readReceipts[id] === true);
  const source = asRecord(record.sourceMetadata);
  const tool = asRecord(source?.tool);
  const toolCall = asRecord(tool?.toolCall);
  return {
    content: typeof record.content === "string" ? record.content : undefined,
    fileName,
    id,
    priority: stringValue(record.priority),
    read,
    sender: stringValue(record.sender),
    ...(source
      ? {
          sourceMetadata: {
            conversationId: stringValue(source.conversationId),
            ...(tool
              ? {
                  tool: {
                    conversationId: stringValue(tool.conversationId),
                    ...(toolCall
                      ? {
                          toolCall: {
                            argumentsJson:
                              typeof toolCall.argumentsJson === "string"
                                ? toolCall.argumentsJson
                                : undefined,
                            id: stringValue(toolCall.id),
                            name: stringValue(toolCall.name),
                          },
                        }
                      : {}),
                  },
                }
              : {}),
          },
        }
      : {}),
    timestamp: stringValue(record.timestamp),
  };
}

export function isLaunchToolName(name: string | undefined): boolean {
  const normalized = name?.trim().toLowerCase();
  return (
    normalized === "invoke_subagent" ||
    normalized === "start_subagent" ||
    normalized === "swarm"
  );
}

export function safeParseJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}
