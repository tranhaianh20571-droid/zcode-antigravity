// ============================================================
// Intent Document Edit Batch Tool - RequestDocEdit
// ============================================================

import { z } from "zod";
import { toToolJsonSchema } from "./json-schema.js";

export const REQUEST_DOC_EDIT_TOOL_NAME = "RequestDocEdit";
export const REQUEST_DOC_EDIT_MAX_FILES = 20;
export const REQUEST_DOC_EDIT_MAX_REASON_CHARS = 2_000;
export const REQUEST_DOC_EDIT_MAX_SUMMARY_CHARS = 2_000;
export const REQUEST_DOC_EDIT_MAX_DETAILS_CHARS = 20_000;

/** 与 Core `doc-edit-policy.ts` 及 Antigravity `zcode_request_doc_edit` 静态 schema 保持 100% 一致。 */
export const REQUEST_DOC_EDIT_ALLOWED_EXTENSIONS = [
  ".md",
  ".mdx",
  ".txt",
  ".mmd",
  ".mermaid",
] as const;

export const RequestDocEditFileOperationSchema = z.enum(["upsert", "delete"]);
export type RequestDocEditFileOperation = z.infer<typeof RequestDocEditFileOperationSchema>;

export const RequestDocEditFileSchema = z
  .object({
    path: z
      .string()
      .trim()
      .min(1)
      .max(1024)
      .describe("Target file path (workspace-relative or absolute)."),
    operation: RequestDocEditFileOperationSchema.describe(
      '"upsert" creates or modifies the file; "delete" removes an existing file.',
    ),
    summary: z
      .string()
      .trim()
      .min(1)
      .max(REQUEST_DOC_EDIT_MAX_SUMMARY_CHARS)
      .describe("1-3 sentence summary of the change or deletion reason in the user's language."),
    details: z
      .string()
      .max(REQUEST_DOC_EDIT_MAX_DETAILS_CHARS)
      .optional()
      .describe("Optional longer outline of the planned change (collapsed by default in the card)."),
  })
  .strict();
export type RequestDocEditFile = z.infer<typeof RequestDocEditFileSchema>;

export const RequestDocEditInputSchema = z
  .object({
    reason: z
      .string()
      .trim()
      .min(1)
      .max(REQUEST_DOC_EDIT_MAX_REASON_CHARS)
      .describe(
        "1-2 sentence overall reason why these documents need to change, in the user's language.",
      ),
    files: z
      .array(RequestDocEditFileSchema)
      .min(1)
      .max(REQUEST_DOC_EDIT_MAX_FILES)
      .describe("1-20 workspace documents to create, modify, or delete after one batch approval."),
  })
  .strict();
export type RequestDocEditInput = z.infer<typeof RequestDocEditInputSchema>;
export const RequestDocEditInputJsonSchema = toToolJsonSchema(RequestDocEditInputSchema);

export const RequestDocEditOutputSchema = z
  .object({
    status: z.enum(["approved", "partially_approved", "denied", "unavailable", "rejected"]),
    message: z.string(),
    deletedPaths: z.array(z.string()).optional(),
    failedDeletes: z
      .array(z.object({ path: z.string(), message: z.string() }).strict())
      .optional(),
    approvedUpsertPaths: z.array(z.string()).optional(),
    rejectedPaths: z.array(z.string()).optional(),
    feedback: z.string().optional(),
  })
  .strict();
export type RequestDocEditOutput = z.infer<typeof RequestDocEditOutputSchema>;
export const RequestDocEditOutputJsonSchema = toToolJsonSchema(RequestDocEditOutputSchema);
