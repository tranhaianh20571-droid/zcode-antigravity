import { z } from "zod";

export const GEN_UI_INSPECT_MIN_WIDTH = 320;
export const GEN_UI_INSPECT_MAX_WIDTH = 1400;
export const GEN_UI_INSPECT_DEFAULT_WIDTH = 960;
export const GEN_UI_INSPECT_MAX_HTML_BYTES = 1_048_576;

export const genUiInspectParamsSchema = z
  .object({
    requestId: z.string().min(1).max(128).optional(),
    sessionId: z.string().min(1).max(512),
    fileName: z.string().min(1).max(256),
    html: z.string().min(1).max(GEN_UI_INSPECT_MAX_HTML_BYTES),
    width: z.number().int().min(GEN_UI_INSPECT_MIN_WIDTH).max(GEN_UI_INSPECT_MAX_WIDTH).optional(),
    theme: z.enum(["light", "dark"]).optional(),
    includeScreenshot: z.boolean().optional(),
  })
  .strict();

export type GenUiInspectParams = z.infer<typeof genUiInspectParamsSchema>;

export const genUiInspectResultSchema = z
  .object({
    ok: z.boolean(),
    viewportWidth: z.number().int().nonnegative(),
    contentWidth: z.number().int().nonnegative(),
    contentHeight: z.number().int().nonnegative(),
    horizontalOverflowPx: z.number().int().nonnegative(),
    theme: z.enum(["light", "dark"]),
    runtimeErrors: z.array(z.string()).max(10),
    layoutIssues: z.array(z.string()).max(20),
    undefinedCssVars: z.array(z.string()).max(20),
    invisibleVisualElements: z.number().int().nonnegative(),
    zeroSizeMediaCount: z.number().int().nonnegative(),
    interactionProbe: z
      .object({
        testedControls: z.number().int().nonnegative(),
        errors: z.array(z.string()).max(10),
        postOverflowPx: z.number().int().nonnegative(),
      })
      .strict()
      .optional(),
    screenshotBase64: z.string().max(1_500_000).optional(),
    screenshotMimeType: z.enum(["image/jpeg", "image/png"]).optional(),
    error: z.string().max(500).optional(),
  })
  .strict();

export type GenUiInspectResult = z.infer<typeof genUiInspectResultSchema>;
