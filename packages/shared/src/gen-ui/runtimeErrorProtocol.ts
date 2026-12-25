import { z } from "zod";

export const GEN_UI_RUNTIME_ERROR_MAX_COUNT = 3;
export const GEN_UI_RUNTIME_ERROR_MAX_CHARS = 400;

export const genUiRuntimeErrorSchema = z
  .object({
    message: z.string().trim().min(1).max(GEN_UI_RUNTIME_ERROR_MAX_CHARS),
    line: z.number().int().min(0).max(1_000_000).optional(),
    column: z.number().int().min(0).max(1_000_000).optional(),
  })
  .strict();

export type GenUiRuntimeError = z.infer<typeof genUiRuntimeErrorSchema>;

export const genUiPresentationParamsSchema = z
  .object({
    hovered: z.boolean().optional(),
    escape: z.literal(true).optional(),
    runtimeError: genUiRuntimeErrorSchema.optional(),
  })
  .strict();
