// ============================================================
// Agent Tool - Subagent orchestration tool
// ============================================================
// 支持基于配置的子代理和异步启动。

import { z } from "zod";
import type { ToolCallId, TraceId } from "../interfaces/shared.js";
import type { ModelUsage } from "../model/index.js";
import { toToolJsonSchema } from "./json-schema.js";

export const AgentType = {
  GeneralPurpose: "general-purpose",
  Explore: "Explore",
  Worker: "worker",
} as const;

export type AgentType = string;

// Agent 总在后台运行时（开关打开，缺省）的输入，没有 run_in_background（07-subagent.md「ZCode 当前实现」）。
// 不能改成 strict：模型和插件指令仍会传这个字段，非 strict 的解析把它丢掉，不报参数错误。
export const AgentInputSchema = z.object({
  description: z
    .string()
    .describe(
      "A short (3-5 word) description of the task, also shown to the user in Worker dispatch confirmations. Write it in the user's current conversation language (Chinese in a Chinese conversation, English in an English conversation).",
    ),
  prompt: z.string().describe("The task for the agent to perform"),
  subagent_type: z
    .string()
    .optional()
    .describe("The type of specialized agent to use for this task"),
  role: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "Optional short responsibility label for an Intent execution worker (subagent_type 'worker'). Shown to the user in Worker dispatch confirmations and focus card: write it as a short natural label in the user's current conversation language (Chinese in a Chinese conversation, English in an English conversation), not an English enum. Shapes the Worker's prompt only and never expands its permissions or the session's limits.",
    ),
  role_prompt: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "Optional 2-5 sentence expert identity perspective, focus areas, and working methodology tailored to this task by the coordinator. Injected at the very top of a subagent_type 'worker' system prompt to shape expert identity; never expands permissions, safety boundaries, or tools.",
    ),
  acceptance_criteria: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "Optional definition of done for the Worker's final report and self-checks. It never expands permissions.",
    ),
  model: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "Model id for this Worker, passed ONLY when the user explicitly named a model for this task. Omit to use the configured Worker default or inherit the session model.",
    ),
  reasoning_effort: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "Reasoning effort level for this Worker, passed ONLY when the user explicitly named one for this task. Omit to use the configured Worker default or inherit the session model.",
    ),
  read_only: z
    .boolean()
    .optional()
    .describe(
      "Set true to run an Intent built-in 'worker' as a strict read-only reviewer/researcher: same Worker model/role/acceptance pipeline but read-only tools only, no file edits, no worktree, and no dispatch confirmation. Only for independent cross-model review/audit; use Explore or research for ordinary code search.",
    ),
  isolation: z
    .enum(["worktree"])
    .optional()
    .describe(
      "Set 'worktree' to run this writable Worker in an isolated Host-managed git worktree. Omit for the default shared working directory. Mutually exclusive with read_only.",
    ),
  // subagent 模型默认由 Settings / runtime config 决定；这里只接受用户显式点名的单次覆盖。
});

// 开关关闭时的输入：可选 run_in_background，省略时前台。字段排在最后，与开关出现前的 schema 字节相同。
export const AgentInputWithBackgroundSchema = AgentInputSchema.extend({
  run_in_background: z
    .boolean()
    .optional()
    .describe(
      "Set to true to run this agent in the background. You will be notified when it completes.",
    ),
});

export type AgentInput = z.infer<typeof AgentInputWithBackgroundSchema>;

export const AgentInputJsonSchema = toToolJsonSchema(AgentInputSchema);

export const AgentInputWithBackgroundJsonSchema = toToolJsonSchema(AgentInputWithBackgroundSchema);

export interface AgentTextContentBlock {
  type: "text";
  text: string;
}

export interface AgentCompletedOutput {
  status: "completed";
  agentId: string;
  agentType: AgentType;
  description: string;
  prompt: string;
  content: AgentTextContentBlock[];
  totalToolUseCount: number;
  totalDurationMs: number;
  totalTokens?: number;
  usage?: ModelUsage;
}

export interface AgentBackgroundedOutput {
  status: "async_launched";
  isAsync: true;
  agentId: string;
  agentType: AgentType;
  description: string;
  prompt: string;
  childSessionId: string;
  backgroundTaskId: string;
  outputFile: string;
  canReadOutputFile: boolean;
}

export type AgentOutput = AgentCompletedOutput | AgentBackgroundedOutput;

export const AgentTextContentBlockSchema = z
  .object({
    type: z.literal("text"),
    text: z.string(),
  })
  .strict();

export const AgentCompletedOutputSchema = z
  .object({
    status: z.literal("completed"),
    agentId: z.string(),
    agentType: z.string(),
    description: z.string(),
    prompt: z.string(),
    content: z.array(AgentTextContentBlockSchema),
    totalToolUseCount: z.number().int().nonnegative(),
    totalDurationMs: z.number().int().nonnegative(),
    totalTokens: z.number().int().nonnegative().optional(),
    usage: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export const AgentBackgroundedOutputSchema = z
  .object({
    status: z.literal("async_launched"),
    isAsync: z.literal(true),
    agentId: z.string(),
    agentType: z.string(),
    description: z.string(),
    prompt: z.string(),
    childSessionId: z.string(),
    backgroundTaskId: z.string(),
    outputFile: z.string(),
    canReadOutputFile: z.boolean(),
  })
  .strict();

export const AgentOutputSchema = z.union([
  AgentCompletedOutputSchema,
  AgentBackgroundedOutputSchema,
]);

export const AgentOutputJsonSchema = toToolJsonSchema(AgentOutputSchema);

/**
 * 同步子代理开始运行后失败时，runner 交给 Agent 工具、只给模型的交接数据。
 * 挂在抛出的错误上且不可枚举，不放进 `context`：日志序列化 `context`，UI 摘要读 cause 链，
 * 两边都不会带上部分报告。
 */
export const AgentFailureHandbackSchema = z
  .object({
    agentId: z.string(),
    report: z.string().optional(),
    totalToolUseCount: z.number().int().nonnegative(),
    totalDurationMs: z.number().int().nonnegative(),
    totalTokens: z.number().int().nonnegative().optional(),
  })
  .strict();

export type AgentFailureHandback = z.infer<typeof AgentFailureHandbackSchema>;

const AGENT_FAILURE_HANDBACK_PROPERTY = "agentFailureHandback";

/**
 * 在原错误上挂交接数据，返回同一个对象。
 * 修复原因：曾用 `Object.create` + `getOwnPropertyDescriptors` 复制错误再挂数据。Node 的 `stack`
 * 是读原对象内部槽的 accessor，复制品上读到 undefined，`tool_call_error` 与结果里的 stack 随之丢失。
 * 现在只加一个不可枚举属性，不改任何已有字段，错误身份与 stack 不变；对象不可扩展时不挂。
 */
export function withAgentFailureHandback<T extends Error>(
  error: T,
  handback: AgentFailureHandback,
): T {
  Reflect.defineProperty(error, AGENT_FAILURE_HANDBACK_PROPERTY, {
    configurable: true,
    enumerable: false,
    value: handback,
  });
  return error;
}

export function readAgentFailureHandback(error: unknown): AgentFailureHandback | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const parsed = AgentFailureHandbackSchema.safeParse(
    (error as Record<string, unknown>)[AGENT_FAILURE_HANDBACK_PROPERTY],
  );
  return parsed.success ? parsed.data : undefined;
}

export interface AgentToolCall {
  id: ToolCallId;
  name: "Agent";
  input: AgentInput;
  traceId: TraceId;
  startedAt: Date;
}

export interface AgentToolResult {
  toolCallId: ToolCallId;
  output: AgentOutput;
  traceId: TraceId;
  durationMs: number;
}

export const AgentErrorCode = {
  SUBAGENT_UNAVAILABLE: "agent_subagent_unavailable",
  BACKGROUND_UNAVAILABLE: "agent_background_unavailable",
  UNKNOWN_AGENT_TYPE: "agent_unknown_type",
  CHILD_RUNTIME_FAILED: "agent_child_runtime_failed",
} as const;

export type AgentErrorCode = (typeof AgentErrorCode)[keyof typeof AgentErrorCode];
