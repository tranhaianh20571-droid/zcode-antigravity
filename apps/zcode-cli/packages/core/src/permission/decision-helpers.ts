import nodePath from "node:path";
import {
  AMEND_WORKFLOW_TOOL_NAME,
  FILL_WORKFLOW_HOLE_TOOL_NAME,
  isAmendWorkflowOwnedPredecessor,
  isFillWorkflowHoleOwnedRun,
} from "@zcode/contracts";
import type {
  PermissionIntentCommandRunConfirmReason,
  PermissionIntentCommandRunContext,
  PermissionWorkerDispatchContext,
} from "@zcode/shared/zcode-protocol-v4";
import {
  analyzeBashCommand,
  isBashCommandPermissionSafe,
  type BashCommandInvocation,
} from "../tool/handlers/bash-command-parser.js";
import {
  analysisContainsGitCommand,
  isGitRuntimeContextUnsafe,
} from "../tool/handlers/bash-git-runtime-safety.js";
import {
  evaluateBashReadonlyPolicy,
  hasKnownBashWriteOption,
} from "../tool/handlers/bash-readonly-policy.js";
import { assessBashCommandReadOnly } from "../tool/handlers/bash-semantics.js";
import { analyzePowerShellCommand } from "../tool/handlers/powershell/readonly.js";
import {
  tokenizePowerShellCommand,
  type PowerShellToken,
} from "../tool/handlers/powershell/tokenizer.js";
import {
  buildIntentAllowedWriteRoots,
  isContainedWithin,
  normalizeAbsolutePath,
  resolveRealPathWithMissingTail,
  type IntentAllowedWriteRoot,
  type IntentAllowedWriteScope,
  type PlanArtifactRuntimeScope,
} from "./plan-mode-policy.js";
import type { PermissionContext, PermissionDecisionResult } from "./service.js";

/**
 * PermissionService 的结构化产出与工作流归属辅助（05d R4）：把稳定 reasonCode、单次确认
 * 选项策略、语言中立展示上下文与纯谓词从主仲裁流程拆出，保持服务主体可读。
 */
export function withIntentWorkerDispatch(
  base: PermissionDecisionResult,
  workerDispatch?: PermissionWorkerDispatchContext,
): PermissionDecisionResult {
  // 保留 approvalMode=user-once（跳 Hook、无持久建议规则），由 v4 选项策略额外投放纯内存单轮的 allowTurn；
  // v3 legacy 客户端经 toLegacyPermissionOptionsPolicy 降级为 no-always-allow，不会看到半实现选项。
  return {
    ...base,
    approvalMode: "user-once",
    optionsPolicy: "worker-dispatch-turn-allow",
    reasonCode: "intentWorkerDispatch",
    ...(workerDispatch ? { workerDispatch } : {}),
  };
}

/**
 * Intent 子代理派发分流（先于只读放行判定，防权限洗白）：
 * - read_only_ok：只读子代理免审批；
 * - worker_dispatch：本轮已获 allowTurn 内存布尔且非子代理 runtimeScope 时直接放行（ruleId: mode.intent.workerDispatchTurnAuthorized），
 *   否则走带 allowTurn 选项的单轮 Worker 派发确认（项目 deny/ask 在 checkPermission 顶部已先行判定）。
 * 拆在 decision-helpers 中以避免 permission/service.ts 超过单文件 800 行上限。
 */
export function resolveIntentSubagentPermissionDecision(
  context: PermissionContext,
  intentSubagentAction: "read_only_ok" | "worker_dispatch" | undefined,
  workerDispatch: PermissionWorkerDispatchContext | undefined,
  allow: (ruleId: string, reason: string) => PermissionDecisionResult,
  ask: (ruleId: string, reason: string) => PermissionDecisionResult,
): PermissionDecisionResult | undefined {
  if (intentSubagentAction === "read_only_ok") {
    return allow(
      "mode.intent.readOnlySubagent",
      "Intent mode allows read-only subagents without approval",
    );
  }
  if (intentSubagentAction === "worker_dispatch") {
    if (context.intentWorkerDispatchAuthorized === true && context.runtimeScope !== "subagent") {
      return allow(
        "mode.intent.workerDispatchTurnAuthorized",
        "Intent mode turn-scoped Worker dispatch authorization allows this Worker action",
      );
    }
    return withIntentWorkerDispatch(
      ask(
        "mode.intent.workerDispatch",
        "Intent mode requires confirmation before dispatching or resuming a writable execution Worker",
      ),
      workerDispatch,
    );
  }
  return undefined;
}

function readTrimmedNonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * 原生命令确认上下文：confirmReason 优先取只读能力判定时同一次解析写入的 intentCommandConfirmReason；
 * 仅当外部手工构造 capability（未走 resolveBashPermissionCapability）缺该字段时，用同源单次解析补齐。
 */
export function buildIntentCommandRunContext(
  context: PermissionContext,
  dangerous: boolean,
  capability?: { intentCommandConfirmReason?: PermissionIntentCommandRunConfirmReason },
): PermissionIntentCommandRunContext {
  const input = context.input;
  const record =
    input && typeof input === "object" && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : undefined;
  const description = readTrimmedNonEmpty(record?.description);
  const riskNote = readTrimmedNonEmpty(record?.risk_note);
  const command = typeof record?.command === "string" ? record.command : "";
  const parsedFallback = command ? assessBashCommandReadOnly(command).confirmReason : undefined;
  const confirmReason: PermissionIntentCommandRunConfirmReason =
    capability?.intentCommandConfirmReason ??
      parsedFallback ?? {
        kind: "unknown_command",
        ...(command.trim() ? { segment: command.trim().slice(0, 80) } : {}),
      };
  return {
    command,
    cwd: context.workingDirectory ?? context.workspaceRoot ?? "",
    dangerous,
    executionMode: context.mode === "guarded" || context.mode === "yolo" ? context.mode : "build",
    ...(description ? { description } : {}),
    ...(riskNote ? { riskNote } : {}),
    confirmReason,
  };
}

export function withIntentCommandRun(
  base: PermissionDecisionResult,
  context: PermissionContext,
  dangerous: boolean,
  capability?: { intentCommandConfirmReason?: PermissionIntentCommandRunConfirmReason },
): PermissionDecisionResult {
  return {
    ...base,
    approvalMode: "user-once",
    // v4 三选项：只允许这一条（allowOnce，不授予整轮）/ 允许本轮运行命令（allowTurn）/ 拒绝；v3 降级 no-always-allow。
    optionsPolicy: "command-run-turn-allow",
    reasonCode: "intentCommandRun",
    intentCommandRun: buildIntentCommandRunContext(context, dangerous, capability),
  };
}

export function withIntentDirectProjectMutationDenied(
  base: PermissionDecisionResult,
): PermissionDecisionResult {
  return { ...base, reasonCode: "intentDirectProjectMutationDenied" };
}

export function withIntentDocEditApprovalRequired(
  base: PermissionDecisionResult,
): PermissionDecisionResult {
  return { ...base, reasonCode: "intentDocEditApprovalRequired" };
}

export function withIntentDirectExecutionDenied(
  base: PermissionDecisionResult,
): PermissionDecisionResult {
  return { ...base, reasonCode: "intentDirectExecutionDenied" };
}

export function withGuardedSingleUseAsk(base: PermissionDecisionResult): PermissionDecisionResult {
  // 危险命令单次确认由 approvalMode=user-once 约束（UI 裁掉始终允许/持久化更新）；
  // 不写 optionsPolicy，保留既有 Guarded 弹窗的「切换到完全访问」入口语义。
  return {
    ...base,
    approvalMode: "user-once",
    reasonCode: "dangerousCommand",
  };
}

export function isOwnedWorkflowAmend(context: PermissionContext): boolean {
  if (!context.input || typeof context.input !== "object") return false;
  const input = context.input as Record<string, unknown>;
  // 谓词本体住在契约里：就地调并发落回修订时读的必须是同一条规则，不能各写一遍。
  if (context.toolName === AMEND_WORKFLOW_TOOL_NAME) {
    return isAmendWorkflowOwnedPredecessor(input.predecessor);
  }
  if (context.toolName === FILL_WORKFLOW_HOLE_TOOL_NAME) {
    return isFillWorkflowHoleOwnedRun(input.hole);
  }
  return false;
}

// ============================================================
// Intent 纯文件操作 Bash / PowerShell 免审批判定（目标全落 gen-ui 目录内）
// ============================================================

export interface IntentAllowedSandboxShellInput {
  command: string;
  commandShell?: "powershell" | "posix";
  bashDialect?: "posix" | "cmd" | "git-bash" | "legacy-shell";
  workingDirectory: string;
  workspaceRoot: string;
  genUiOutputDirectory?: string;
  runtimeScope?: PlanArtifactRuntimeScope;
}

function mergeSandboxScope(
  _current: IntentAllowedWriteScope | undefined,
  next: IntentAllowedWriteScope,
): IntentAllowedWriteScope {
  return next;
}

function normalizeShellPathToken(raw: string): string {
  const trimmed = raw.trim();
  if (process.platform === "win32") {
    const msys = /^\/([A-Za-z])(?:\/(.*))?$/u.exec(trimmed);
    if (msys) return `${msys[1]!.toUpperCase()}:/${msys[2] ?? ""}`;
  }
  return trimmed;
}

function sameNormalizedPath(a: string, b: string): boolean {
  const na = nodePath.normalize(a).replace(/[\\/]+$/u, "");
  const nb = nodePath.normalize(b).replace(/[\\/]+$/u, "");
  return process.platform === "win32" ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function matchSandboxTargetScope(
  rawTarget: string,
  workingDirectory: string,
  roots: readonly IntentAllowedWriteRoot[],
  allowRootSelf: boolean,
): IntentAllowedWriteScope | undefined {
  const normalizedToken = normalizeShellPathToken(rawTarget);
  if (!normalizedToken || normalizedToken.includes("\0")) return undefined;
  const resolved = nodePath.isAbsolute(normalizedToken)
    ? nodePath.normalize(normalizedToken)
    : nodePath.resolve(workingDirectory, normalizedToken);
  const realTarget = resolveRealPathWithMissingTail(resolved);
  if (!realTarget) return undefined;
  for (const root of roots) {
    if (isContainedWithin(root.realPath, realTarget)) return root.scope;
    if (allowRootSelf && sameNormalizedPath(root.realPath, realTarget)) return root.scope;
  }
  return undefined;
}

const POSIX_DIR_CHANGE_CMDS = new Set(["cd", "pushd", "popd"]);
const POSIX_WRITE_REDIRECT_OPS = new Set([">", ">>", ">|", "&>", "&>>"]);
const POSIX_READ_REDIRECT_OPS = new Set(["<", "<<", "<<<"]);

const POSIX_FILE_CMD_SPECS: Readonly<
  Record<
    string,
    {
      boolFlags: ReadonlySet<string>;
      valueFlags: ReadonlySet<string>;
      minArgs: number;
      mode: "all" | "all-allow-root" | "dest-only" | "move";
    }
  >
> = {
  mkdir: {
    boolFlags: new Set(["-p", "--parents", "-v", "--verbose"]),
    valueFlags: new Set(["-m", "--mode"]),
    minArgs: 1,
    mode: "all-allow-root",
  },
  touch: {
    boolFlags: new Set(["-a", "-c", "--no-create", "-m"]),
    valueFlags: new Set(["-t", "-d", "--date"]),
    minArgs: 1,
    mode: "all",
  },
  rm: {
    boolFlags: new Set(["-f", "--force", "-r", "-R", "--recursive", "-d", "--dir", "-v", "--verbose"]),
    valueFlags: new Set(),
    minArgs: 1,
    mode: "all",
  },
  rmdir: {
    boolFlags: new Set(["-v", "--verbose", "--ignore-fail-on-non-empty"]),
    valueFlags: new Set(),
    minArgs: 1,
    mode: "all",
  },
  tee: {
    boolFlags: new Set(["-a", "--append"]),
    valueFlags: new Set(),
    minArgs: 1,
    mode: "all",
  },
  cp: {
    boolFlags: new Set([
      "-r",
      "-R",
      "--recursive",
      "-f",
      "--force",
      "-n",
      "--no-clobber",
      "-p",
      "-a",
      "-v",
      "--verbose",
    ]),
    valueFlags: new Set(),
    minArgs: 2,
    mode: "dest-only",
  },
  mv: {
    boolFlags: new Set(["-f", "--force", "-n", "--no-clobber", "-v", "--verbose"]),
    valueFlags: new Set(),
    minArgs: 2,
    mode: "move",
  },
};

function parsePosixFileMutationArgs(
  argv: readonly string[],
  spec: (typeof POSIX_FILE_CMD_SPECS)[string],
): string[] | undefined {
  const positionals: string[] = [];
  let afterDoubleDash = false;
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (!afterDoubleDash && arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith("-") && arg.length > 1) {
      if (spec.boolFlags.has(arg)) continue;
      if (spec.valueFlags.has(arg)) {
        if (i + 1 >= argv.length) return undefined;
        i += 1;
        continue;
      }
      if (arg.startsWith("--")) {
        const eq = arg.indexOf("=");
        if (eq > 0 && spec.valueFlags.has(arg.slice(0, eq))) continue;
        return undefined;
      }
      const chars = arg.slice(1);
      if ([...chars].every((ch) => spec.boolFlags.has(`-${ch}`))) continue;
      return undefined;
    }
    positionals.push(arg);
  }
  return positionals.length >= spec.minArgs ? positionals : undefined;
}

function classifyPosixSandboxFileInvocation(
  commandPart: BashCommandInvocation,
  workingDirectory: string,
  roots: readonly IntentAllowedWriteRoot[],
): IntentAllowedWriteScope | undefined {
  const baseName = nodePath.posix.basename(commandPart.name.replaceAll("\\", "/")).toLowerCase();
  const spec = POSIX_FILE_CMD_SPECS[baseName];
  if (!spec) return undefined;
  if (commandPart.words.some((word) => word.hasUnquotedGlob || word.dynamic)) return undefined;
  const targets = parsePosixFileMutationArgs(commandPart.argv, spec);
  if (!targets) return undefined;
  let scope: IntentAllowedWriteScope | undefined;
  if (spec.mode === "dest-only") {
    return matchSandboxTargetScope(targets.at(-1)!, workingDirectory, roots, true);
  }
  for (let i = 0; i < targets.length; i += 1) {
    const allowRootSelf =
      spec.mode === "all-allow-root" || (spec.mode === "move" && i === targets.length - 1);
    const hit = matchSandboxTargetScope(targets[i]!, workingDirectory, roots, allowRootSelf);
    if (!hit) return undefined;
    scope = mergeSandboxScope(scope, hit);
  }
  return scope;
}

function classifyPosixSandboxShell(
  command: string,
  workingDirectory: string,
  workspaceRoot: string,
  roots: readonly IntentAllowedWriteRoot[],
): IntentAllowedWriteScope | undefined {
  const analysis = analyzeBashCommand(command);
  if (!isBashCommandPermissionSafe(analysis) || analysis.commands.length === 0) return undefined;
  if (
    analysisContainsGitCommand(analysis.commands) &&
    isGitRuntimeContextUnsafe({ workingDirectory, workspaceRoot })
  ) {
    return undefined;
  }
  let matched: IntentAllowedWriteScope | undefined;
  for (const part of analysis.commands) {
    if (part.hasAssignmentPrefix) return undefined;
    const baseName = nodePath.posix.basename(part.name.replaceAll("\\", "/")).toLowerCase();
    if (POSIX_DIR_CHANGE_CMDS.has(baseName)) return undefined;

    for (const redirect of part.redirects) {
      if (POSIX_READ_REDIRECT_OPS.has(redirect.operator)) continue;
      if (redirect.operator === ">&" && redirect.target === "1") continue;
      if (POSIX_WRITE_REDIRECT_OPS.has(redirect.operator)) {
        if (redirect.target === "/dev/null") continue;
        if (/[*?]/u.test(redirect.target)) return undefined;
        const hit = matchSandboxTargetScope(redirect.target, workingDirectory, roots, false);
        if (!hit) return undefined;
        matched = mergeSandboxScope(matched, hit);
        continue;
      }
      return undefined;
    }

    const withoutRedirects: BashCommandInvocation = { ...part, hasRedirects: false, redirects: [] };
    if (
      !hasKnownBashWriteOption(withoutRedirects) &&
      evaluateBashReadonlyPolicy(withoutRedirects) === true
    ) {
      continue;
    }
    const fileScope = classifyPosixSandboxFileInvocation(part, workingDirectory, roots);
    if (!fileScope) return undefined;
    matched = mergeSandboxScope(matched, fileScope);
  }
  return matched;
}

const PS_FILE_CMDLET_ALIASES: ReadonlyMap<string, string> = new Map([
  ["mkdir", "mkdir"],
  ["md", "mkdir"],
  ["new-item", "new-item"],
  ["ni", "new-item"],
  ["set-content", "write-content"],
  ["sc", "write-content"],
  ["add-content", "write-content"],
  ["ac", "write-content"],
  ["out-file", "write-content"],
  ["remove-item", "remove-item"],
  ["ri", "remove-item"],
  ["del", "remove-item"],
  ["erase", "remove-item"],
  ["rd", "remove-item"],
  ["rmdir", "remove-item"],
  ["rm", "remove-item"],
  ["copy-item", "copy-item"],
  ["cpi", "copy-item"],
  ["cp", "copy-item"],
  ["move-item", "move-item"],
  ["mi", "move-item"],
  ["mv", "move-item"],
]);

const PS_VALUE_PARAMS = new Set([
  "-path",
  "-literalpath",
  "-filepath",
  "-destination",
  "-name",
  "-itemtype",
  "-type",
  "-value",
  "-encoding",
  "-width",
]);
const PS_SWITCH_PARAMS = new Set(["-force", "-recurse", "-nonewline", "-append"]);

function classifyPowerShellStageFileMutation(
  tokens: readonly PowerShellToken[],
  workingDirectory: string,
  roots: readonly IntentAllowedWriteRoot[],
): IntentAllowedWriteScope | undefined {
  const canonical = PS_FILE_CMDLET_ALIASES.get(tokens[0]!.value.toLowerCase());
  if (!canonical) return undefined;
  const positional: string[] = [];
  let explicitPath: string | undefined;
  let explicitDest: string | undefined;
  let explicitName: string | undefined;
  let itemType = "";

  for (let i = 1; i < tokens.length; i += 1) {
    const raw = tokens[i]!.value;
    const lower = raw.toLowerCase();
    if (raw.startsWith("-") && raw.length > 1) {
      if (PS_SWITCH_PARAMS.has(lower)) continue;
      if (PS_VALUE_PARAMS.has(lower)) {
        if (i + 1 >= tokens.length) return undefined;
        const val = tokens[i + 1]!.value;
        i += 1;
        if (lower === "-path" || lower === "-literalpath" || lower === "-filepath") explicitPath = val;
        else if (lower === "-destination") explicitDest = val;
        else if (lower === "-name") explicitName = val;
        else if (lower === "-itemtype" || lower === "-type") itemType = val.toLowerCase();
        continue;
      }
      return undefined;
    }
    positional.push(raw);
  }

  if (canonical === "mkdir" || canonical === "remove-item") {
    const targets = explicitPath ? [explicitPath, ...positional] : positional;
    if (targets.length === 0) return undefined;
    let scope: IntentAllowedWriteScope | undefined;
    for (const target of targets) {
      const hit = matchSandboxTargetScope(target, workingDirectory, roots, canonical === "mkdir");
      if (!hit) return undefined;
      scope = mergeSandboxScope(scope, hit);
    }
    return scope;
  }
  if (canonical === "new-item") {
    const base = explicitPath ?? positional[0];
    if (!base && !explicitName) return undefined;
    const target = explicitName ? (base ? nodePath.join(base, explicitName) : explicitName) : base!;
    return matchSandboxTargetScope(target, workingDirectory, roots, itemType === "directory");
  }
  if (canonical === "write-content") {
    const target = explicitPath ?? positional[0];
    if (!target) return undefined;
    return matchSandboxTargetScope(target, workingDirectory, roots, false);
  }
  const source = explicitPath ?? positional[0];
  const dest = explicitDest ?? (explicitPath ? positional[0] : positional[1]);
  if (!source || !dest) return undefined;
  if (canonical === "copy-item") {
    return matchSandboxTargetScope(dest, workingDirectory, roots, true);
  }
  const srcScope = matchSandboxTargetScope(source, workingDirectory, roots, false);
  const dstScope = matchSandboxTargetScope(dest, workingDirectory, roots, true);
  if (!srcScope || !dstScope) return undefined;
  return mergeSandboxScope(srcScope, dstScope);
}

function classifyPowerShellSandboxShell(
  command: string,
  workingDirectory: string,
  workspaceRoot: string,
  roots: readonly IntentAllowedWriteRoot[],
): IntentAllowedWriteScope | undefined {
  const lex = tokenizePowerShellCommand(command);
  if (lex.unclosedQuote || lex.unbalancedParens || lex.forbidden.length > 0) return undefined;
  if (
    lex.tokens.some(
      (t) =>
        t.kind === "lparen" ||
        t.kind === "rparen" ||
        t.kind === "call" ||
        t.kind === "op" ||
        (t.kind === "pipe" && t.value === "||"),
    )
  ) {
    return undefined;
  }

  const statements: PowerShellToken[][] = [];
  let curStmt: PowerShellToken[] = [];
  for (const token of lex.tokens) {
    if (token.kind === "sep") {
      if (curStmt.length > 0) statements.push(curStmt);
      curStmt = [];
    } else {
      curStmt.push(token);
    }
  }
  if (curStmt.length > 0) statements.push(curStmt);
  if (statements.length === 0) return undefined;

  let matched: IntentAllowedWriteScope | undefined;
  for (const stmt of statements) {
    const stages: PowerShellToken[][] = [];
    let curStage: PowerShellToken[] = [];
    for (const token of stmt) {
      if (token.kind === "pipe") {
        if (curStage.length === 0) return undefined;
        stages.push(curStage);
        curStage = [];
      } else {
        curStage.push(token);
      }
    }
    if (curStage.length === 0) return undefined;
    stages.push(curStage);

    for (const stage of stages) {
      if (stage.some((t) => t.kind !== "word" || t.dynamic || t.hasUnquotedGlob || t.hasUnquotedComma)) {
        return undefined;
      }
      const fileScope = classifyPowerShellStageFileMutation(stage, workingDirectory, roots);
      if (fileScope) {
        matched = mergeSandboxScope(matched, fileScope);
        continue;
      }
      const slice = command.slice(stage[0]!.start, stage.at(-1)!.end);
      if (!analyzePowerShellCommand(slice, { workingDirectory, workspaceRoot }).readOnly) {
        return undefined;
      }
    }
  }
  return matched;
}

/**
 * Intent 模式下判定纯文件/目录操作类 Bash / PowerShell 命令是否全部作用于 gen-ui 目录：
 * 仅对可静态证明不越界、无动态展开/脚本解释器的纯文件命令免审；任一不确定条件一律 fail-closed 返回 undefined。
 */
export function classifyIntentAllowedSandboxShellCommand(
  input: IntentAllowedSandboxShellInput,
): IntentAllowedWriteScope | undefined {
  if (input.runtimeScope === "subagent") return undefined;
  if (!input.command || !input.command.trim()) return undefined;
  const workingDirectory = normalizeAbsolutePath(input.workingDirectory);
  const workspaceRoot = normalizeAbsolutePath(input.workspaceRoot);
  if (!workingDirectory || !workspaceRoot) return undefined;
  const roots = buildIntentAllowedWriteRoots({
    workspaceRoot,
    genUiOutputDirectory: input.genUiOutputDirectory,
  });
  if (roots.length === 0) return undefined;

  if (input.commandShell === "powershell") {
    return classifyPowerShellSandboxShell(input.command, workingDirectory, workspaceRoot, roots);
  }
  if (input.bashDialect === "cmd" || input.bashDialect === "legacy-shell") return undefined;
  return classifyPosixSandboxShell(input.command, workingDirectory, workspaceRoot, roots);
}
