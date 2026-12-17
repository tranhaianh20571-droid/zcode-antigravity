import {
  CLAUDE_MEM_MEMORY_TOOL_NAMES,
  MemoryGetObservationsInputJsonSchema,
  MemorySaveInputJsonSchema,
  MemorySearchInputJsonSchema,
  MemoryTimelineInputJsonSchema,
  MemoryTranscriptSegmentInputJsonSchema,
} from "@zcode/contracts";
import type {
  ClaudeMemGetObservationsInput,
  ClaudeMemMemorySaveInput,
  ClaudeMemSearchInput,
  ClaudeMemTimelineInput,
  ClaudeMemTranscriptSegmentInput,
} from "@zcode/contracts/claude-mem";
import {
  ZCODE_HOST_MEMORY_MAX_RESPONSE_BYTES,
  asRecord,
  readTrimmedString,
  type ToolCallResult,
  type ToolDefinition,
  type ZcodeHostMemoryContext,
  type ZcodeHostRuntimeContext,
} from "./zcode-host-mcp-shared.js";

function memoryResult(text: string): ToolCallResult {
  return { maxResponseBytes: ZCODE_HOST_MEMORY_MAX_RESPONSE_BYTES, text };
}

function applyCommonDefaults(
  args: Record<string, unknown>,
  memory: ZcodeHostMemoryContext,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...args };
  // 不强制 platformSource 过滤：工具查询与原生工具一致，只做 project 作用域限定。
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
      inputSchema: MemorySearchInputJsonSchema as unknown as Record<string, unknown>,
      maxResponseBytes: ZCODE_HOST_MEMORY_MAX_RESPONSE_BYTES,
      name: CLAUDE_MEM_MEMORY_TOOL_NAMES[0],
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
      inputSchema: MemoryTimelineInputJsonSchema as unknown as Record<string, unknown>,
      maxResponseBytes: ZCODE_HOST_MEMORY_MAX_RESPONSE_BYTES,
      name: CLAUDE_MEM_MEMORY_TOOL_NAMES[1],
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
      inputSchema: MemoryGetObservationsInputJsonSchema as unknown as Record<string, unknown>,
      maxResponseBytes: ZCODE_HOST_MEMORY_MAX_RESPONSE_BYTES,
      name: CLAUDE_MEM_MEMORY_TOOL_NAMES[2],
    },
    {
      annotations: { readOnlyHint: true },
      description:
        "Read an original claude-mem transcript segment by observation_id. Responses are capped at 32 KB.",
      execute: async (args) =>
        memoryResult(
          await memory.client.memoryTranscriptSegment(
            applyCommonDefaults(args, memory) as unknown as ClaudeMemTranscriptSegmentInput,
          ),
        ),
      inputSchema: MemoryTranscriptSegmentInputJsonSchema as unknown as Record<string, unknown>,
      maxResponseBytes: ZCODE_HOST_MEMORY_MAX_RESPONSE_BYTES,
      name: CLAUDE_MEM_MEMORY_TOOL_NAMES[3],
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
      inputSchema: MemorySaveInputJsonSchema as unknown as Record<string, unknown>,
      maxResponseBytes: ZCODE_HOST_MEMORY_MAX_RESPONSE_BYTES,
      name: CLAUDE_MEM_MEMORY_TOOL_NAMES[4],
    },
  ];
  return tools;
}
