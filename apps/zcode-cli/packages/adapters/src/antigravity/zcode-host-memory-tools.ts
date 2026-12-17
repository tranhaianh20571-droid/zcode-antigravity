import type {
  ClaudeMemGetObservationsInput,
  ClaudeMemMemorySaveInput,
  ClaudeMemSearchInput,
  ClaudeMemTimelineInput,
  ClaudeMemTranscriptSegmentInput,
} from "@zcode/contracts/claude-mem";
import {
  ZCODE_HOST_MEMORY_MAX_RESPONSE_BYTES,
  ZCODE_HOST_MEMORY_TOOL_NAMES,
  asRecord,
  readTrimmedString,
  type ToolCallResult,
  type ToolDefinition,
  type ZcodeHostMemoryContext,
  type ZcodeHostRuntimeContext,
} from "./zcode-host-mcp-shared.js";

const PLATFORM_SOURCE = "zcode";

const MEMORY_SEARCH_INPUT_SCHEMA = {
  additionalProperties: false,
  properties: {
    concepts: { items: { type: "string" }, type: "array" },
    dateEnd: { type: "string" },
    dateStart: { type: "string" },
    deep: { type: "boolean" },
    files: { items: { type: "string" }, type: "array" },
    format: { type: "string" },
    limit: { minimum: 1, type: "integer" },
    obsType: { type: "string" },
    offset: { minimum: 0, type: "integer" },
    orderBy: { type: "string" },
    platformSource: { type: "string" },
    project: { type: "string" },
    projects: { items: { type: "string" }, type: "array" },
    query: { type: "string" },
    type: {
      anyOf: [{ type: "string" }, { items: { type: "string" }, type: "array" }],
    },
  },
  type: "object",
} as const;

const MEMORY_TIMELINE_INPUT_SCHEMA = {
  additionalProperties: false,
  properties: {
    anchor: { anyOf: [{ type: "string" }, { type: "number" }] },
    depthAfter: { minimum: 0, type: "integer" },
    depthBefore: { minimum: 0, type: "integer" },
    limit: { minimum: 1, type: "integer" },
    offset: { minimum: 0, type: "integer" },
    orderBy: { type: "string" },
    platformSource: { type: "string" },
    project: { type: "string" },
    projects: { items: { type: "string" }, type: "array" },
    query: { type: "string" },
  },
  type: "object",
} as const;

const MEMORY_GET_OBSERVATIONS_INPUT_SCHEMA = {
  additionalProperties: false,
  properties: {
    ids: {
      items: { anyOf: [{ type: "string" }, { type: "number" }] },
      type: "array",
    },
    limit: { minimum: 1, type: "integer" },
    orderBy: { type: "string" },
    platformSource: { type: "string" },
    project: { type: "string" },
    projects: { items: { type: "string" }, type: "array" },
  },
  required: ["ids"],
  type: "object",
} as const;

const MEMORY_TRANSCRIPT_SEGMENT_INPUT_SCHEMA = {
  additionalProperties: true,
  properties: {
    contentSessionId: { type: "string" },
    cwd: { type: "string" },
    end: { minimum: 0, type: "integer" },
    id: { anyOf: [{ type: "string" }, { type: "number" }] },
    limit: { minimum: 1, type: "integer" },
    observationId: { anyOf: [{ type: "string" }, { type: "number" }] },
    offset: { minimum: 0, type: "integer" },
    platformSource: { type: "string" },
    project: { type: "string" },
    segmentId: { anyOf: [{ type: "string" }, { type: "number" }] },
    sessionId: { type: "string" },
    start: { minimum: 0, type: "integer" },
  },
  type: "object",
} as const;

const MEMORY_SAVE_INPUT_SCHEMA = {
  additionalProperties: false,
  properties: {
    cwd: { type: "string" },
    metadata: { additionalProperties: true, type: "object" },
    project: { type: "string" },
    text: { type: "string" },
    title: { type: "string" },
  },
  required: ["text"],
  type: "object",
} as const;

function memoryResult(text: string): ToolCallResult {
  return { maxResponseBytes: ZCODE_HOST_MEMORY_MAX_RESPONSE_BYTES, text };
}

function applyCommonDefaults(
  args: Record<string, unknown>,
  memory: ZcodeHostMemoryContext,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...args };
  if (!readTrimmedString(next.platformSource)) next.platformSource = PLATFORM_SOURCE;
  const hasProject = Boolean(readTrimmedString(next.project)) || Array.isArray(next.projects);
  if (memory.project && !hasProject) next.project = memory.project;
  if (memory.cwd && !readTrimmedString(next.cwd)) next.cwd = memory.cwd;
  return next;
}

export function buildZcodeHostMemoryTools(context: ZcodeHostRuntimeContext): ToolDefinition[] {
  const memory = context.memory;
  if (!memory) return [];
  const tools: ToolDefinition[] = [
    {
      annotations: { readOnlyHint: true },
      description:
        "Search persistent claude-mem project memory. Returns bounded records (up to 32 KB) with progressive-disclosure hints.",
      execute: async (args) =>
        memoryResult(
          await memory.client.memorySearch(
            applyCommonDefaults(args, memory) as unknown as ClaudeMemSearchInput,
          ),
        ),
      inputSchema: MEMORY_SEARCH_INPUT_SCHEMA as unknown as Record<string, unknown>,
      maxResponseBytes: ZCODE_HOST_MEMORY_MAX_RESPONSE_BYTES,
      name: ZCODE_HOST_MEMORY_TOOL_NAMES[0],
    },
    {
      annotations: { readOnlyHint: true },
      description:
        "Read a claude-mem timeline around an anchor or query. Responses are capped at 32 KB.",
      execute: async (args) =>
        memoryResult(
          await memory.client.memoryTimeline(
            applyCommonDefaults(args, memory) as unknown as ClaudeMemTimelineInput,
          ),
        ),
      inputSchema: MEMORY_TIMELINE_INPUT_SCHEMA as unknown as Record<string, unknown>,
      maxResponseBytes: ZCODE_HOST_MEMORY_MAX_RESPONSE_BYTES,
      name: ZCODE_HOST_MEMORY_TOOL_NAMES[1],
    },
    {
      annotations: { readOnlyHint: true },
      description:
        "Fetch full claude-mem observations by ID (at most 20 IDs per call). Responses are capped at 32 KB.",
      execute: async (args) =>
        memoryResult(
          await memory.client.memoryGetObservations(
            applyCommonDefaults(args, memory) as unknown as ClaudeMemGetObservationsInput,
          ),
        ),
      inputSchema: MEMORY_GET_OBSERVATIONS_INPUT_SCHEMA as unknown as Record<string, unknown>,
      maxResponseBytes: ZCODE_HOST_MEMORY_MAX_RESPONSE_BYTES,
      name: ZCODE_HOST_MEMORY_TOOL_NAMES[2],
    },
    {
      annotations: { readOnlyHint: true },
      description:
        "Read an original claude-mem transcript segment. Responses are capped at 32 KB.",
      execute: async (args) =>
        memoryResult(
          await memory.client.memoryTranscriptSegment(
            applyCommonDefaults(args, memory) as unknown as ClaudeMemTranscriptSegmentInput,
          ),
        ),
      inputSchema: MEMORY_TRANSCRIPT_SEGMENT_INPUT_SCHEMA as unknown as Record<string, unknown>,
      maxResponseBytes: ZCODE_HOST_MEMORY_MAX_RESPONSE_BYTES,
      name: ZCODE_HOST_MEMORY_TOOL_NAMES[3],
    },
    {
      annotations: { readOnlyHint: false },
      description:
        "Save one durable project memory with claude-mem only when explicitly requested or clearly durable.",
      execute: async (args) => {
        const record = asRecord(args) ?? {};
        return memoryResult(
          await memory.client.memorySave(
            applyCommonDefaults(record, memory) as unknown as ClaudeMemMemorySaveInput,
          ),
        );
      },
      inputSchema: MEMORY_SAVE_INPUT_SCHEMA as unknown as Record<string, unknown>,
      maxResponseBytes: ZCODE_HOST_MEMORY_MAX_RESPONSE_BYTES,
      name: ZCODE_HOST_MEMORY_TOOL_NAMES[4],
    },
  ];
  return tools;
}
