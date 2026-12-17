// ============================================================
// claude-mem Memory Tools - the 5 native progressive-disclosure tools
// ============================================================

import { z } from "zod";
import { toToolJsonSchema } from "./json-schema.js";

export const MEMORY_SEARCH_TOOL_NAME = "memory_search";
export const MEMORY_TIMELINE_TOOL_NAME = "memory_timeline";
export const MEMORY_GET_OBSERVATIONS_TOOL_NAME = "memory_get_observations";
export const MEMORY_TRANSCRIPT_SEGMENT_TOOL_NAME = "memory_transcript_segment";
export const MEMORY_SAVE_TOOL_NAME = "memory_save";

export const CLAUDE_MEM_MEMORY_TOOL_NAMES = [
  MEMORY_SEARCH_TOOL_NAME,
  MEMORY_TIMELINE_TOOL_NAME,
  MEMORY_GET_OBSERVATIONS_TOOL_NAME,
  MEMORY_TRANSCRIPT_SEGMENT_TOOL_NAME,
  MEMORY_SAVE_TOOL_NAME,
] as const;

export type ClaudeMemMemoryToolName = (typeof CLAUDE_MEM_MEMORY_TOOL_NAMES)[number];

const projectField = z.string().optional().describe("Project name to scope the lookup");
const projectsField = z
  .array(z.string())
  .optional()
  .describe("Multiple project names to include in the lookup");
const limitField = z.number().int().positive().optional().describe("Maximum records to return");
const offsetField = z.number().int().nonnegative().optional().describe("Pagination offset");
const orderByField = z
  .string()
  .optional()
  .describe("Ordering key (for example created_at or relevance)");

export const MemorySearchInputSchema = z
  .object({
    query: z.string().optional().describe("Search query text"),
    project: projectField,
    projects: projectsField,
    limit: limitField,
    offset: offsetField,
    type: z
      .union([z.string(), z.array(z.string())])
      .optional()
      .describe("Observation type filter"),
    format: z.string().optional().describe("Response format hint"),
    orderBy: orderByField,
    dateStart: z.string().optional().describe("Earliest observation date (ISO string)"),
    dateEnd: z.string().optional().describe("Latest observation date (ISO string)"),
    obsType: z.string().optional().describe("Observation type alias"),
    concepts: z.array(z.string()).optional().describe("Concept filters"),
    files: z.array(z.string()).optional().describe("File path filters"),
    deep: z.boolean().optional().describe("Use deeper semantic/recursive search"),
  })
  .strict();

export type MemorySearchInput = z.infer<typeof MemorySearchInputSchema>;
export const MemorySearchInputJsonSchema = toToolJsonSchema(MemorySearchInputSchema);

export const MemoryTimelineInputSchema = z
  .object({
    anchor: z
      .union([z.string(), z.number()])
      .optional()
      .describe("Observation id or timeline anchor"),
    query: z.string().optional().describe("Optional query around the timeline"),
    depthBefore: z.number().int().nonnegative().optional().describe("Records before the anchor"),
    depthAfter: z.number().int().nonnegative().optional().describe("Records after the anchor"),
    depth_before: z.number().int().nonnegative().optional().describe("Alias for depthBefore"),
    depth_after: z.number().int().nonnegative().optional().describe("Alias for depthAfter"),
    project: projectField,
    projects: projectsField,
    limit: limitField,
    offset: offsetField,
    orderBy: orderByField,
  })
  .strict();

export type MemoryTimelineInput = z.infer<typeof MemoryTimelineInputSchema>;
export const MemoryTimelineInputJsonSchema = toToolJsonSchema(MemoryTimelineInputSchema);

export const MemoryGetObservationsInputSchema = z
  .object({
    ids: z
      .array(z.union([z.string(), z.number()]))
      .min(1)
      .describe("Observation IDs to fetch (at most 20 per call)"),
    orderBy: orderByField,
    limit: limitField,
    project: projectField,
    projects: projectsField,
  })
  .strict();

export type MemoryGetObservationsInput = z.infer<typeof MemoryGetObservationsInputSchema>;
export const MemoryGetObservationsInputJsonSchema = toToolJsonSchema(
  MemoryGetObservationsInputSchema,
);

export const MemoryTranscriptSegmentInputSchema = z
  .object({
    sessionId: z.string().optional().describe("Source session id"),
    contentSessionId: z.string().optional().describe("Source content session id"),
    observationId: z
      .union([z.string(), z.number()])
      .optional()
      .describe("Observation id to locate its transcript segment"),
    segmentId: z.union([z.string(), z.number()]).optional().describe("Transcript segment id"),
    id: z.union([z.string(), z.number()]).optional().describe("Segment or observation id alias"),
    project: projectField,
    cwd: z.string().optional().describe("Working directory context"),
    start: z.number().int().nonnegative().optional().describe("Start offset"),
    end: z.number().int().nonnegative().optional().describe("End offset"),
    offset: offsetField,
    limit: limitField,
  })
  .strict();

export type MemoryTranscriptSegmentInput = z.infer<typeof MemoryTranscriptSegmentInputSchema>;
export const MemoryTranscriptSegmentInputJsonSchema = toToolJsonSchema(
  MemoryTranscriptSegmentInputSchema,
);

export const MemorySaveInputSchema = z
  .object({
    text: z.string().min(1).describe("Memory content to persist"),
    title: z.string().optional().describe("Optional short title"),
    project: projectField,
    metadata: z.record(z.string(), z.unknown()).optional().describe("Optional structured metadata"),
    cwd: z.string().optional().describe("Working directory context"),
  })
  .strict();

export type MemorySaveInput = z.infer<typeof MemorySaveInputSchema>;
export const MemorySaveInputJsonSchema = toToolJsonSchema(MemorySaveInputSchema);

export const MemoryToolOutputSchema = z
  .object({
    content: z.string().describe("Raw claude-mem response text"),
  })
  .strict();

export type MemoryToolOutput = z.infer<typeof MemoryToolOutputSchema>;
export const MemoryToolOutputJsonSchema = toToolJsonSchema(MemoryToolOutputSchema);

export function isClaudeMemMemoryToolName(value: string): value is ClaudeMemMemoryToolName {
  return (CLAUDE_MEM_MEMORY_TOOL_NAMES as readonly string[]).includes(value);
}
