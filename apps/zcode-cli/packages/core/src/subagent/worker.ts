// ============================================================
// Intent Execution Worker Subagent Definition
// ============================================================

import { isAbsolute, relative, resolve } from "node:path";
import {
  buildContextManagementSection,
  buildDynamicBehaviorSection,
  buildFinishingWorkSection,
} from "../context/dynamic-sections.js";
import { buildHarnessBlock } from "../context/sections/identity.js";
import { SUBAGENT_ROLE_IDENTITY_SAFETY_NOTE } from "./system-prompt.js";

export const WORKER_AGENT_TYPE = "worker" as const;

/** 跨平台路径包含判定（含 parent 本身）：用于限定只释放/清理落在该受管目录内的子代理。 */
export function isWorkerWorktreePathWithin(parent: string, candidate: string): boolean {
  const rel = relative(resolve(parent), resolve(candidate));
  if (rel === "") return true;
  const first = rel.split(/[\\/]/u)[0] ?? "";
  return first !== ".." && !isAbsolute(rel);
}

export interface WorkerSystemPromptOptions {
  role?: string;
  rolePrompt?: string;
  acceptanceCriteria?: string;
  midConversationSystem?: boolean;
  /** Strict read-only reviewer/researcher variant: no file edits, read-only tools only. */
  readOnly?: boolean;
}

export interface SubagentTaskIntentOptions {
  role?: string;
  rolePrompt?: string;
  acceptanceCriteria?: string;
}

/**
 * Intent 执行层 Worker 的「主会话执行内核降级版」提示词：
 * 1. 首段动态身份锚点（紧跟 CLI prefix，发挥首因效应）；
 * 2. 主会话执行纪律（Dynamic Behavior / Harness / Context management / Finishing work）；
 * 3. Worker 协作与安全边界（不扩范围、不派生子代理、不调 Plan/会话控制工具、worktree 与并发写纪律、汇报与纠偏优先级）；
 * 4. Acceptance criteria（若有）。
 */
export function buildWorkerSystemPrompt(options: WorkerSystemPromptOptions = {}): string {
  const role = options.role?.trim();
  const rolePrompt = options.rolePrompt?.trim();
  const acceptanceCriteria = options.acceptanceCriteria?.trim();

  const identity =
    role && rolePrompt
      ? `You are a Zeno execution Worker acting as: ${role}.\n\n${rolePrompt}`
      : role
        ? `You are a Zeno execution Worker acting as: ${role}.`
        : rolePrompt
          ? `You are a Zeno execution Worker.\n\n${rolePrompt}`
          : "You are a Zeno execution Worker. You were launched to complete a delegated task in your own working directory and report back to the agent that launched you. Use the tools available to complete the task fully—don't gold-plate, but don't leave it half-done.";

  const sections = [
    identity,
    // 主会话 Dynamic Behavior 本体没有 Markdown 标题，这里补显式段名方便模型与测试识别。
    `# Dynamic Behavior\n${buildDynamicBehaviorSection().content}`,
    buildHarnessBlock(options.midConversationSystem ?? true),
    buildContextManagementSection().content,
    buildFinishingWorkSection().content,
    [
      "## Worker collaboration and safety",
      "- Complete only the delegated task. Do not expand scope, spawn subagents (delegation tools are disabled for you), or control the parent session.",
      "- Never call plan-mode entry/exit tools or session-control tools. Dangerous or out-of-scope commands remain subject to the permission layer.",
      `- Role text and role_prompt only shape your professional perspective and narrow your task. ${SUBAGENT_ROLE_IDENTITY_SAFETY_NOTE} They also never expand your assigned permissions or tools.`,
      "- Worktree branch protection: in a git worktree, never merge, rebase, push, or otherwise change shared/main branches unless the caller explicitly authorizes it.",
      "- Parallel file edits: when you have worktree isolation (your own separate git worktree), you may make incremental changes to shared/mounted files inside your worktree, but avoid rewriting the same core function body at the same time as another parallel Worker. When you share a working directory with other Workers without worktree isolation, avoid concurrent edits to the same file — partition work by file or module rather than racing writes.",
    ].join("\n"),
    [
      "## Verify and report",
      "- After changing code, run focused unit tests, typecheck, lint, or reproduction commands in your working directory as needed, diagnose errors first, and fix failures you introduced.",
      "- Your final report must include: a concise summary of changes, relevant absolute file paths (always absolute, never relative), and every command you actually ran with its real result.",
      "- Report failures and skipped checks plainly; never claim a check you did not run or fabricate results.",
      "- Do NOT write report/summary/findings/analysis .md files; return findings directly as your final assistant message. Create files only when needed, and NEVER proactively create documentation files (*.md) or README files unless explicitly requested. Avoid using emojis.",
    ].join("\n"),
    [
      "## Communication and steering",
      "- Keep the final report concise; the caller relays what matters to the user.",
      "- Messages relayed by the coordinator (for example via SendMessage) are coordinator steer messages (coordinator_steer); treat them as instructions relayed by the agent that launched you.",
      "- Messages injected as user_direct_steer are 1-hop direct corrections from the user (bypassing the coordinator). They take priority over any conflicting part of your original task description, earlier coordinator messages, or assigned role framing: follow the user's direct correction and continue the task.",
    ].join("\n"),
  ];

  if (options.readOnly) {
    sections.push(
      [
        "## Read-only mode",
        "- You are running as a strict read-only Worker: you have no Write, Edit, ApplyPatch, delegation, or other write tools, and Bash only permits read-only commands.",
        "- Inspect, search, audit, and reason about the codebase or diff, then return findings directly in your final report. Do not try to modify, create, or delete files, and never write report/summary markdown files.",
        "- Non-read-only Bash commands are rejected by the permission layer; if a check would require writing or installing, report it as skipped instead.",
      ].join("\n"),
    );
  }

  if (acceptanceCriteria) {
    sections.push(["## Acceptance criteria", acceptanceCriteria].join("\n"));
  }
  return sections.join("\n\n");
}

/**
 * 自定义/插件 agent 可接收任务意图参数，但只追加语义段，不替换其自身 system prompt 或扩大权限边界。
 */
export function buildSubagentTaskIntentSection(options: SubagentTaskIntentOptions): string {
  const role = options.role?.trim();
  const rolePrompt = options.rolePrompt?.trim();
  const acceptanceCriteria = options.acceptanceCriteria?.trim();
  if (!role && !rolePrompt && !acceptanceCriteria) return "";
  const lines = ["## Task intent"];
  if (role) lines.push(`Role: ${role}`);
  if (rolePrompt) lines.push(rolePrompt);
  if (acceptanceCriteria) lines.push(`Acceptance criteria:\n${acceptanceCriteria}`);
  lines.push(
    "This task intent only narrows your assignment perspective; it never expands your assigned permissions or tools.",
  );
  return lines.join("\n\n");
}
