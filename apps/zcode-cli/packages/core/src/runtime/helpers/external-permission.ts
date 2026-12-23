// 外部执行器（Antigravity ACP 等）权限仲裁：复用与原生工具同一套规则（matchDangerousCommand /
// 实验目录 realpath 边界 / Optional Intent 严格边界与每轮命令授权 / Guarded 单次确认），由 ZCode Core
// 统一裁决后经 ExternalTurnHost 契约把结果传回 ACP 桥接层（adapters 不依赖 core）。
import {
  HookEventName,
  type CollaborationMode,
  type ExternalTurnPermissionDecision,
  type ExternalTurnPermissionRequest,
  type PermissionRuleset,
} from "@zcode/contracts";
import type { PermissionIntentCommandRunContext } from "@zcode/shared/zcode-protocol-v4";
import { hookMatcherToolNamesForTool } from "../../tool/compat.js";
import type { TraceContext } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import {
  classifyIntentAllowedWrite,
  isIntentFileMutationToolName,
  type PlanArtifactRuntimeScope,
} from "../../permission/plan-mode-policy.js";
import { isBashReadOnlyCommand } from "../../tool/handlers/bash-semantics.js";
import { matchDangerousCommand } from "../../tool/handlers/guarded/command.js";

const EXTERNAL_TOOL_NAME_MAP: Readonly<Record<string, string>> = {
  edit_file: "Edit",
  find_by_name: "Glob",
  grep_search: "Grep",
  read_file: "Read",
  run_command: "Bash",
  write_file: "Write",
};

const FILE_PATH_KEYS = [
  "FilePath",
  "file_path",
  "filePath",
  "TargetFile",
  "targetFile",
  "AbsolutePath",
  "absolutePath",
  "Path",
  "path",
] as const;
const COMMAND_KEYS = ["CommandLine", "commandLine", "command", "Command"] as const;

export interface ExternalPermissionEvaluationInput {
  mode: CollaborationMode;
  governanceMode: "native" | "intent";
  /** ACP 侧原始工具名/标题（如 edit_file / run_command）。 */
  toolName: string;
  input: unknown;
  /** 确认卡片展示用原始 reason（Build 普通确认回退）。 */
  reason?: string;
  /** ACP toolCall.kind（read/search/edit/delete/write/execute/fetch/other）。 */
  kind?: string;
  workingDirectory: string;
  workspaceRoot: string;
  experimentsDirectory?: string;
  genUiOutputDirectory?: string;
  /** 本轮 Intent 主 Agent 是否已获得运行非只读命令的授权（外部 turn 宿主持有）。 */
  intentCommandRunAuthorized?: boolean;
  zcodeHostSafe?: boolean;
  bashDialect?: "posix" | "cmd" | "git-bash" | "legacy-shell";
  runtimeScope?: PlanArtifactRuntimeScope;
}

export interface ExternalPermissionEvaluation {
  outcome: "allow" | "ask" | "deny";
  ruleId: string;
  reasonCode?: string;
  reason: string;
  /** 危险命令 / 本轮运行命令确认：不提供始终允许、跳 Hook。 */
  approvalMode?: "user-once";
  skipHooks?: boolean;
  optionsPolicy?: "no-always-allow";
  /** Intent 主 Agent 本轮运行命令确认的结构化展示上下文。 */
  intentCommandRun?: PermissionIntentCommandRunContext;
}

export function mapExternalToolNameToZCode(toolName: string): string {
  const trimmed = toolName.trim();
  if (!trimmed) return trimmed;
  const direct = EXTERNAL_TOOL_NAME_MAP[trimmed];
  if (direct) return direct;
  const lower = trimmed.toLowerCase();
  for (const [externalName, zcodeName] of Object.entries(EXTERNAL_TOOL_NAME_MAP)) {
    if (externalName === lower) return zcodeName;
  }
  return trimmed;
}

const KNOWN_ZCODE_TOOL_NAMES = new Set(Object.values(EXTERNAL_TOOL_NAME_MAP));

/**
 * 把 ACP toolName/title + kind 归一为 ZCode 工具名：标题常是自然语言（如 "Edit file"），
 * 需结合 ACP toolCall.kind（edit/delete/write → Edit；execute → Bash；read/search/fetch → Read）
 * 才能命中与原生工具相同的规则（实验目录 realpath、越界 source_files ask、危险命令等）。
 */
export function resolveExternalZCodeToolName(toolName: string, kind?: string): string {
  const mapped = mapExternalToolNameToZCode(toolName);
  if (KNOWN_ZCODE_TOOL_NAMES.has(mapped)) return mapped;
  switch (kind) {
    case "edit":
    case "delete":
    case "write":
      return "Edit";
    case "execute":
      return "Bash";
    case "read":
    case "search":
    case "fetch":
      return "Read";
    default:
      return mapped;
  }
}

function readStringKey(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

/** 把 ACP rawInput 归一为 ZCode 工具入参形状（Write/Edit 的 file_path、Bash 的 command）。 */
export function normalizeExternalToolInput(
  rawInput: unknown,
  zcodeToolName: string,
): Record<string, unknown> {
  const record =
    rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)
      ? (rawInput as Record<string, unknown>)
      : {};
  if (zcodeToolName === "Bash") {
    const command = readStringKey(record, COMMAND_KEYS);
    return command !== undefined ? { command } : { ...record };
  }
  const filePath = readStringKey(record, FILE_PATH_KEYS);
  if (filePath !== undefined && isIntentFileMutationToolName(zcodeToolName)) {
    return { ...record, file_path: filePath };
  }
  return { ...record };
}

function resolveDialect(
  dialect: ExternalPermissionEvaluationInput["bashDialect"],
): "posix" | "cmd" | "git-bash" | "legacy-shell" {
  if (dialect) return dialect;
  return process.platform === "win32" ? "cmd" : "posix";
}

function isReadOnlyExternalCall(
  input: ExternalPermissionEvaluationInput,
  zcodeToolName: string,
  normalized: Record<string, unknown>,
): boolean {
  if (input.zcodeHostSafe) return true;
  if (zcodeToolName === "Read" || zcodeToolName === "Glob" || zcodeToolName === "Grep") return true;
  if (zcodeToolName === "Bash") {
    const command = typeof normalized.command === "string" ? normalized.command : "";
    return command.length > 0 && isBashReadOnlyCommand(command);
  }
  if (input.kind === "read" || input.kind === "search") return true;
  return false;
}

/**
 * 外部执行器权限仲裁（唯一实现）：
 * - Native：Build 走普通确认；Guarded 普通操作自动放行、危险命令 user-once；YOLO 自动放行（不再强弹危险命令）。
 * - Intent：只读与独立实验目录/Gen UI 目录内写改删自动放行；项目源码写改直接 deny；
 *   非只读命令本轮首次 ask「允许本轮运行命令」，批准后按执行策略裁决；其余副作用直接 deny。
 */
export function evaluateExternalPermission(
  input: ExternalPermissionEvaluationInput,
): ExternalPermissionEvaluation {
  const zcodeToolName = resolveExternalZCodeToolName(input.toolName, input.kind);
  const normalized = normalizeExternalToolInput(input.input, zcodeToolName);
  const governanceMode: "native" | "intent" =
    input.mode === "plan" ? "intent" : input.governanceMode;
  const mode: CollaborationMode = input.mode === "plan" ? "build" : input.mode;
  const executionMode = mode === "guarded" || mode === "yolo" ? mode : "build";

  const command = typeof normalized.command === "string" ? normalized.command : undefined;
  const dangerousMatch =
    zcodeToolName === "Bash" && command
      ? matchDangerousCommand(command, resolveDialect(input.bashDialect))
      : undefined;
  const isDangerousCommand = dangerousMatch?.status === "matched";

  if (governanceMode === "intent") {
    // 意图层免审批：只读操作与只读子代理。
    if (isReadOnlyExternalCall(input, zcodeToolName, normalized)) {
      return {
        outcome: "allow",
        ruleId: "mode.intent.readOnly",
        reason: "Intent mode allows read-only operations without approval",
      };
    }
    // 写/改/删目标全部在独立实验目录或会话 Gen UI 目录内免审批；越界项目写改直接 deny。
    if (isIntentFileMutationToolName(zcodeToolName)) {
      const scope = classifyIntentAllowedWrite({
        experimentsDirectory: input.experimentsDirectory,
        genUiOutputDirectory: input.genUiOutputDirectory,
        input: normalized,
        runtimeScope: input.runtimeScope,
        toolName: zcodeToolName,
        workingDirectory: input.workingDirectory,
        workspaceRoot: input.workspaceRoot,
      });
      if (scope === "experiments") {
        return {
          outcome: "allow",
          ruleId: "mode.intent.experimentWrite",
          reason: "Intent mode allows writes inside the workspace experiments directory",
        };
      }
      if (scope === "gen_ui") {
        return {
          outcome: "allow",
          ruleId: "mode.intent.genUiWrite",
          reason: "Intent mode allows writes inside the session Gen UI output directory",
        };
      }
      return {
        outcome: "deny",
        ruleId: "mode.intent.directProjectMutationDenied",
        reasonCode: "intentDirectProjectMutationDenied",
        reason:
          "Intent mode is active: write prototypes inside the experiments directory, or switch back to Native mode to modify project files directly.",
      };
    }
    if (zcodeToolName === "Bash") {
      if (!input.intentCommandRunAuthorized) {
        // normalizeExternalToolInput 对 Bash 只保留 command，用途与风险说明须从原始入参记录读取。
        const rawRecord =
          input.input && typeof input.input === "object" && !Array.isArray(input.input)
            ? (input.input as Record<string, unknown>)
            : normalized;
        const description = readStringKey(rawRecord, ["description"]);
        const riskNote = readStringKey(rawRecord, ["risk_note", "riskNote"]);
        return {
          outcome: "ask",
          ruleId: "mode.intent.commandRun",
          reasonCode: "intentCommandRun",
          reason: isDangerousCommand
            ? "Intent mode requires confirmation before running this dangerous command for the current turn"
            : "Intent mode requires confirmation before running non-read-only commands for the current turn",
          approvalMode: "user-once",
          skipHooks: true,
          optionsPolicy: "no-always-allow",
          intentCommandRun: {
            command: command ?? "",
            cwd: input.workingDirectory,
            dangerous: isDangerousCommand,
            executionMode,
            ...(description ? { description } : {}),
            ...(riskNote ? { riskNote } : {}),
          },
        };
      }
      if (mode === "yolo") {
        return {
          outcome: "allow",
          ruleId: "mode.yolo",
          reasonCode: "intentCommandRunAuthorized",
          reason: "Yolo mode bypasses permission prompts",
        };
      }
      if (mode === "guarded") {
        if (dangerousMatch?.status === "matched") {
          return {
            outcome: "ask",
            ruleId: dangerousMatch.ruleId,
            reasonCode: "dangerousCommand",
            reason: "Dangerous command requires your approval for this execution",
            approvalMode: "user-once",
            skipHooks: true,
            optionsPolicy: "no-always-allow",
          };
        }
        return {
          outcome: "allow",
          ruleId: "mode.guarded",
          reasonCode: "intentCommandRunAuthorized",
          reason: "Guarded mode allows ordinary operations without approval",
        };
      }
      return {
        outcome: "ask",
        ruleId: "mode.build.sideEffect",
        reasonCode: "buildSideEffect",
        reason: "Tool has side effects and requires approval",
      };
    }
    return {
      outcome: "deny",
      ruleId: "mode.intent.directExecutionDenied",
      reasonCode: "intentDirectExecutionDenied",
      reason:
        "Intent mode is active: delegate side-effecting work such as non-read-only MCP tools or Computer Use to an execution Worker, or switch back to Native mode.",
    };
  }

  // Native 模式：危险命令单次确认只在 Guarded 生效（YOLO 放行；Build 走常规询问）。
  if (mode === "guarded" && dangerousMatch?.status === "matched") {
    return {
      outcome: "ask",
      ruleId: dangerousMatch.ruleId,
      reasonCode: "dangerousCommand",
      reason: "Dangerous command requires your approval for this execution",
      approvalMode: "user-once",
      skipHooks: true,
      optionsPolicy: "no-always-allow",
    };
  }
  if (mode === "yolo") {
    return {
      outcome: "allow",
      ruleId: "mode.yolo",
      reason: "Yolo mode bypasses permission prompts",
    };
  }
  if (mode === "guarded") {
    // 普通文件读写与普通命令：内存判定直接放行，无弹窗。
    return {
      outcome: "allow",
      ruleId: "mode.guarded",
      reason: "Guarded mode allows ordinary operations without approval",
    };
  }
  if ((mode === "edit" || mode === "auto") && input.zcodeHostSafe) {
    return {
      outcome: "allow",
      ruleId: "tool.zcodeHost.safeRead",
      reason: "Verified safe zcode-host read-only tool is auto-allowed",
    };
  }
  if (mode === "edit" && (input.kind === "edit" || input.kind === "write" || input.kind === "delete")) {
    return {
      outcome: "allow",
      ruleId: "mode.edit.fileEdit",
      reason: "Edit mode allows file edits",
    };
  }
  return {
    outcome: "ask",
    ruleId: "mode.build.sideEffect",
    reasonCode: "externalToolAsk",
    reason: input.reason || "External tool requires approval",
  };
}

export async function runExternalPermissionRequestHooks(input: {
  abortSignal?: AbortSignal;
  input: ExternalTurnPermissionRequest;
  mode: CollaborationMode;
  requestId: string;
  riskLevel: NonNullable<ExternalTurnPermissionRequest["riskLevel"]>;
  runtime: AgentRuntimeInternal;
  traceContext: TraceContext;
}): Promise<ExternalTurnPermissionDecision | undefined> {
  const runner = input.runtime.hookRunner;
  if (!runner) return undefined;
  const { input: request, mode, requestId, riskLevel, runtime, traceContext } = input;
  const zcodeToolName = mapExternalToolNameToZCode(request.toolName);
  const matchValues = [
    ...new Set([
      zcodeToolName,
      request.toolName,
      ...hookMatcherToolNamesForTool(zcodeToolName),
      ...hookMatcherToolNamesForTool(request.toolName),
    ]),
  ];
  const hookResult = await runner.run(
    {
      cwd: runtime.workingDirectory,
      hookEventName: HookEventName.PermissionRequest,
      mode,
      reason: request.reason,
      requestId,
      riskLevel,
      sessionId: runtime.sessionId,
      timestamp: new Date().toISOString(),
      toolCallId: request.toolCallId,
      toolInput: request.input,
      toolName: zcodeToolName,
      traceId: traceContext.traceId,
      ...(traceContext.turnId ? { turnId: traceContext.turnId } : {}),
    },
    {
      matchValue: zcodeToolName,
      matchValues,
      signal: input.abortSignal,
    },
  );
  const decision = hookResult.permissionRequestResult;
  if (hookResult.preventContinuation) {
    return {
      decision: "deny",
      reason: hookResult.stopReason ?? "Denied by PermissionRequest hook",
    };
  }
  if (!decision) {
    if (hookResult.permissionBehavior === "deny") {
      return {
        decision: "deny",
        reason: hookResult.stopReason ?? "Denied by PermissionRequest hook",
      };
    }
    return hookResult.permissionBehavior === "allow"
      ? { decision: "allow", reason: "Allowed by PermissionRequest hook" }
      : undefined;
  }
  if (decision.behavior === "deny") {
    return {
      decision: "deny",
      reason: decision.message ?? "Denied by PermissionRequest hook",
    };
  }
  const permissionUpdates = decision.permissionUpdates ?? decision.updatedPermissions;
  return decision.updatedInput === undefined
    ? {
        decision: "allow",
        ...(permissionUpdates ? { permissionUpdates } : {}),
        reason: "Allowed by PermissionRequest hook",
      }
    : {
        decision: "modify",
        modifiedInput: decision.updatedInput,
        ...(permissionUpdates ? { permissionUpdates } : {}),
        reason: "Allowed with modified input by PermissionRequest hook",
      };
}

export async function loadExternalProjectRules(
  runtime: AgentRuntimeInternal,
): Promise<PermissionRuleset | null> {
  const store = runtime.sessionStore;
  if (!store) return null;
  try {
    const session = await store.getSession(runtime.sessionId);
    if (session?.permission?.scope === "session") return session.permission;
    const projectId = session?.projectID ?? runtime.getProjectId();
    if (!projectId) return null;
    return await store.getProjectPermission(projectId);
  } catch {
    return null;
  }
}
