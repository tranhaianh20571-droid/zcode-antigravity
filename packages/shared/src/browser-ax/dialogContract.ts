/**
 * JS 弹窗的形状：状态渲染、动作结果与 batch 中止摘要共用，避免多处 schema 漂移。
 * 规格：docs/browser-use/2026-12-19-browser-ax-fast-path-spec.md。
 */
import { z } from "zod";

/** backend 已知的 JS 弹窗；与 browser-use 的 dialog 形状一致，核心不负责探测或处理。 */
export const axDialogSchema = z
  .object({
    type: z.enum(["alert", "confirm", "prompt", "beforeunload"]),
    message: z.string(),
    defaultPrompt: z.string().optional(),
  })
  .strict();
export type AxDialog = z.infer<typeof axDialogSchema>;
