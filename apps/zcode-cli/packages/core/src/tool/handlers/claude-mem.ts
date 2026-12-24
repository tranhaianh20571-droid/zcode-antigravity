// ============================================================
// claude-mem Memory Tool Handlers (5 native progressive-disclosure tools)
// ============================================================

import {
  CLAUDE_MEM_OFFLINE_TOOL_MESSAGE,
  CLAUDE_MEM_TOOL_RESPONSE_MAX_BYTES,
} from "@zcode/contracts/claude-mem";
import {
  MEMORY_GET_OBSERVATIONS_TOOL_NAME,
  MEMORY_SAVE_TOOL_NAME,
  MEMORY_SEARCH_TOOL_NAME,
  MEMORY_TIMELINE_TOOL_NAME,
  MEMORY_TRANSCRIPT_SEGMENT_TOOL_NAME,
  MemoryGetObservationsInputJsonSchema,
  MemoryGetObservationsInputSchema,
  MemorySaveInputJsonSchema,
  MemorySaveInputSchema,
  MemorySearchInputJsonSchema,
  MemorySearchInputSchema,
  MemoryTimelineInputJsonSchema,
  MemoryTimelineInputSchema,
  MemoryToolOutputJsonSchema,
  MemoryToolOutputSchema,
  MemoryTranscriptSegmentInputJsonSchema,
  MemoryTranscriptSegmentInputSchema,
  type MemoryToolOutput,
} from "@zcode/contracts";
import type { ModelMessageContent } from "@zcode/contracts";
import type { ToolEntry, ToolHandler } from "../types.js";

const MEMORY_TOOL_TIMEOUT_MS = 10_000;
const MEMORY_TOOL_MODEL_BYTES = CLAUDE_MEM_TOOL_RESPONSE_MAX_BYTES;

const MEMORY_SEARCH_DESCRIPTION = [
  "Search persistent project memory for past decisions, fixes, discoveries, and context.",
  "",
  "- Start with a focused query and project scope; page with `offset` when results are truncated.",
  "- Use `memory_get_observations` on returned IDs when you need full record detail.",
  "- Recalled memory is historical reference: verify file paths and symbols against the workspace before acting.",
].join("\n");

const MEMORY_TIMELINE_DESCRIPTION = [
  "List recent project memory records around an anchor or query in chronological order.",
  "",
  "- Use the startup timeline as a quick index, or pass an observation ID as `anchor` with `depthBefore` / `depthAfter` for surrounding context.",
].join("\n");

const MEMORY_GET_OBSERVATIONS_DESCRIPTION = [
  "Fetch full details for specific memory observation IDs (at most 20 IDs per call).",
  "",
  "- Returns observations in a record-aware response capped at 32 KB; narrow the batch or paginate when records are omitted.",
].join("\n");

const MEMORY_TRANSCRIPT_SEGMENT_DESCRIPTION = [
  "Read the original transcript excerpt behind an observation or transcript segment.",
  "",
  "- Use after memory_search / memory_get_observations when exact wording or surrounding dialogue matters.",
].join("\n");

const MEMORY_SAVE_DESCRIPTION = [
  "Save a durable memory when the user explicitly asks, or when a lasting preference, correction, decision, or environment fact would change future sessions.",
  "",
  "- Never save secrets or credentials, transient logs or task status, or facts already recorded in the repository.",
  "- Keep memory concise and self-contained.",
].join("\n");

function offlineOutput(): MemoryToolOutput {
  return { content: CLAUDE_MEM_OFFLINE_TOOL_MESSAGE };
}

async function runMemoryTool(
  context: Parameters<ToolHandler>[1],
  run: (client: NonNullable<typeof context.claudeMemClient>) => Promise<string>,
): Promise<MemoryToolOutput> {
  const client = context.claudeMemClient;
  if (!client) return offlineOutput();
  try {
    return { content: await run(client) };
  } catch {
    return offlineOutput();
  }
}

const memorySearchHandler: ToolHandler = async (input, context) => {
  const parsed = MemorySearchInputSchema.parse(input);
  return runMemoryTool(context, (client) =>
    client.memorySearch({
      ...parsed,
      ...(parsed.project === undefined && context.claudeMemProject
        ? { project: context.claudeMemProject }
        : {}),
    }),
  );
};

const memoryTimelineHandler: ToolHandler = async (input, context) => {
  const parsed = MemoryTimelineInputSchema.parse(input);
  return runMemoryTool(context, (client) =>
    client.memoryTimeline({
      ...parsed,
      ...(parsed.project === undefined && context.claudeMemProject
        ? { project: context.claudeMemProject }
        : {}),
    }),
  );
};

const memoryGetObservationsHandler: ToolHandler = async (input, context) => {
  const parsed = MemoryGetObservationsInputSchema.parse(input);
  return runMemoryTool(context, (client) =>
    client.memoryGetObservations({
      ...parsed,
      ...(parsed.project === undefined && context.claudeMemProject
        ? { project: context.claudeMemProject }
        : {}),
    }),
  );
};

const memoryTranscriptSegmentHandler: ToolHandler = async (input, context) => {
  const parsed = MemoryTranscriptSegmentInputSchema.parse(input);
  return runMemoryTool(context, (client) =>
    client.memoryTranscriptSegment({
      ...parsed,
      ...(context.claudeMemProject ? { project: context.claudeMemProject } : {}),
    }),
  );
};

const memorySaveHandler: ToolHandler = async (input, context) => {
  const parsed = MemorySaveInputSchema.parse(input);
  return runMemoryTool(context, (client) =>
    client.memorySave({
      ...parsed,
      ...(parsed.project === undefined && context.claudeMemProject
        ? { project: context.claudeMemProject }
        : {}),
      ...(parsed.cwd === undefined && context.workingDirectory
        ? { cwd: context.workingDirectory }
        : {}),
    }),
  );
};

function formatMemoryToolModelContent(output: unknown): ModelMessageContent {
  const parsed = MemoryToolOutputSchema.safeParse(output);
  if (!parsed.success) return "claude-mem tool returned an invalid result.";
  return parsed.data.content;
}

function createMemoryToolEntry(input: {
  readonly name: string;
  readonly capability: string;
  readonly description: string;
  readonly handler: ToolHandler;
  readonly inputSchema: Record<string, unknown>;
  readonly runtimeInputSchema: unknown;
  readonly readOnly: boolean;
  readonly permission: string;
  readonly permissionReason: string;
  readonly sideEffectScope: "none" | "session";
  readonly concurrentSafe: boolean;
}): ToolEntry {
  return {
    capability: input.capability,
    metadata: {
      shouldDefer: false,
      name: input.name,
      description: input.description,
      readOnly: input.readOnly,
      destructive: false,
      concurrentSafe: input.concurrentSafe,
      timeoutMs: MEMORY_TOOL_TIMEOUT_MS,
      maxOutputBytes: MEMORY_TOOL_MODEL_BYTES,
      sideEffectScope: input.sideEffectScope,
      riskLevel: "low",
      needsApproval: false,
    },
    handler: input.handler,
    inputSchema: input.inputSchema as ToolEntry["inputSchema"],
    outputSchema: MemoryToolOutputJsonSchema as unknown as Record<string, unknown>,
    runtimeInputSchema: input.runtimeInputSchema,
    runtimeOutputSchema: MemoryToolOutputSchema,
    formatModelContent: formatMemoryToolModelContent,
    permission: {
      permission: input.permission,
      reason: input.permissionReason,
      riskLevel: "low",
      sideEffectScope: input.sideEffectScope,
      needsApproval: false,
      patternSources: ["toolName"],
      alwaysAllowPatternSources: ["toolName"],
      denyPriority: "beforeAsk",
    },
    resultBudget: {
      maxInlineBytes: MEMORY_TOOL_MODEL_BYTES,
      maxModelBytes: MEMORY_TOOL_MODEL_BYTES,
      strategy: "truncate",
      preview: {
        maxBytes: MEMORY_TOOL_MODEL_BYTES,
        direction: "head",
      },
    },
    timeout: {
      kind: "timed",
      defaultMs: MEMORY_TOOL_TIMEOUT_MS,
      maxMs: MEMORY_TOOL_TIMEOUT_MS,
      allowCallOverride: false,
    },
    cancellation: {
      supported: true,
      cleanup: "none",
      userVisibleMessage: `${input.name} was cancelled before the memory lookup completed`,
    },
    trace: {
      required: true,
      propagateToAdapters: false,
      recordInput: "summary",
      recordOutput: "summary",
    },
  };
}

export const memorySearchToolEntry: ToolEntry = createMemoryToolEntry({
  name: MEMORY_SEARCH_TOOL_NAME,
  capability: "Search persistent project memory via the local claude-mem worker",
  description: MEMORY_SEARCH_DESCRIPTION,
  handler: memorySearchHandler,
  inputSchema: MemorySearchInputJsonSchema as unknown as Record<string, unknown>,
  runtimeInputSchema: MemorySearchInputSchema,
  readOnly: true,
  permission: "memory.search",
  permissionReason: "memory_search reads local claude-mem project memory without modifying it",
  sideEffectScope: "none",
  concurrentSafe: true,
});

export const memoryTimelineToolEntry: ToolEntry = createMemoryToolEntry({
  name: MEMORY_TIMELINE_TOOL_NAME,
  capability: "Browse the project memory timeline via the local claude-mem worker",
  description: MEMORY_TIMELINE_DESCRIPTION,
  handler: memoryTimelineHandler,
  inputSchema: MemoryTimelineInputJsonSchema as unknown as Record<string, unknown>,
  runtimeInputSchema: MemoryTimelineInputSchema,
  readOnly: true,
  permission: "memory.timeline",
  permissionReason:
    "memory_timeline reads the local claude-mem project timeline without modifying it",
  sideEffectScope: "none",
  concurrentSafe: true,
});

export const memoryGetObservationsToolEntry: ToolEntry = createMemoryToolEntry({
  name: MEMORY_GET_OBSERVATIONS_TOOL_NAME,
  capability: "Fetch full memory observation records by ID from the local claude-mem worker",
  description: MEMORY_GET_OBSERVATIONS_DESCRIPTION,
  handler: memoryGetObservationsHandler,
  inputSchema: MemoryGetObservationsInputJsonSchema as unknown as Record<string, unknown>,
  runtimeInputSchema: MemoryGetObservationsInputSchema,
  readOnly: true,
  permission: "memory.getObservations",
  permissionReason:
    "memory_get_observations reads local claude-mem observations without modifying them",
  sideEffectScope: "none",
  concurrentSafe: true,
});

export const memoryTranscriptSegmentToolEntry: ToolEntry = createMemoryToolEntry({
  name: MEMORY_TRANSCRIPT_SEGMENT_TOOL_NAME,
  capability: "Read original transcript segments behind memory observations",
  description: MEMORY_TRANSCRIPT_SEGMENT_DESCRIPTION,
  handler: memoryTranscriptSegmentHandler,
  inputSchema: MemoryTranscriptSegmentInputJsonSchema as unknown as Record<string, unknown>,
  runtimeInputSchema: MemoryTranscriptSegmentInputSchema,
  readOnly: true,
  permission: "memory.transcriptSegment",
  permissionReason:
    "memory_transcript_segment reads local claude-mem transcript excerpts without modifying them",
  sideEffectScope: "none",
  concurrentSafe: true,
});

export const memorySaveToolEntry: ToolEntry = createMemoryToolEntry({
  name: MEMORY_SAVE_TOOL_NAME,
  capability: "Persist a durable memory through the local claude-mem worker",
  description: MEMORY_SAVE_DESCRIPTION,
  handler: memorySaveHandler,
  inputSchema: MemorySaveInputJsonSchema as unknown as Record<string, unknown>,
  runtimeInputSchema: MemorySaveInputSchema,
  readOnly: false,
  permission: "memory.save",
  permissionReason: "memory_save stores a durable memory record via the local claude-mem worker",
  sideEffectScope: "session",
  concurrentSafe: false,
});

export const claudeMemToolEntries: readonly ToolEntry[] = [
  memorySearchToolEntry,
  memoryTimelineToolEntry,
  memoryGetObservationsToolEntry,
  memoryTranscriptSegmentToolEntry,
  memorySaveToolEntry,
];
