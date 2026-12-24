import type { PermissionIntentCommandRunConfirmReason } from "@zcode/shared/zcode-protocol-v4";
import { classifyArgvNonReadOnly } from "../bash-semantics.js";
import {
  isGitRuntimeContextUnsafe,
  type BashReadonlyRuntimeContext,
} from "../bash-git-runtime-safety.js";
import type { BashCommandInvocation } from "../bash-command-parser.js";
import { evaluateBashReadonlyPolicy, hasKnownBashWriteOption } from "../bash-readonly-policy.js";
import { tokenizePowerShellCommand, type PowerShellToken } from "./tokenizer.js";

/**
 * PowerShell 只读判定（纯函数，不拉起 PowerShell 进程，fail-closed）：
 * 认不出的语法、动态展开、成员调用、非白名单 cmdlet 一律非只读；外部裸程序按 PowerShell 词法分词后
 * 复用现有 argv 级只读策略与 git 运行环境检查。只读布尔与 confirmReason 来自同一次词法+语法分析。
 */

export interface PowerShellReadOnlyAssessment {
  readOnly: boolean;
  confirmReason?: PermissionIntentCommandRunConfirmReason;
}

/** cmdlet 白名单（含别名，全部小写索引）：canonical 用于统一分流 Where-Object 等特别约束。 */
const READONLY_CMDLET_ALIASES: ReadonlyMap<string, string> = new Map(
  (
    [
      ["get-childitem", "gci", "ls", "dir"],
      ["get-content", "gc", "cat", "type"],
      ["get-item", "gi"],
      ["get-location", "gl", "pwd"],
      ["get-date"],
      ["test-path"],
      ["resolve-path"],
      ["select-string", "sls"],
      ["select-object", "select"],
      ["where-object", "where", "?"],
      ["sort-object", "sort"],
      ["measure-object", "measure"],
      ["format-table", "ft"],
      ["format-list", "fl"],
      ["out-string"],
      ["write-output", "echo", "write"],
    ] as const
  ).flatMap((group) => {
    const canonical = group[0];
    return group.map((alias) => [alias, canonical] as const);
  }),
);

const REMOVE_ITEM_NAMES = new Set([
  "remove-item",
  "rm",
  "ri",
  "del",
  "erase",
  "rd",
  "rmdir",
  "remove-itemproperty",
  "clear-item",
]);
const PS_WRITE_NAMES = new Set([
  "set-content",
  "add-content",
  "out-file",
  "new-item",
  "ni",
  "copy-item",
  "cp",
  "cpi",
  "move-item",
  "mv",
  "mi",
  "rename-item",
  "ren",
  "rni",
  "set-item",
  "si",
  "set-itemproperty",
  "sp",
  "new-itemproperty",
  "mkdir",
  "md",
  "clear-content",
  "clc",
  "stop-process",
  "spps",
  "kill",
  "set-variable",
  "sv",
]);
const PS_SCRIPT_NAMES = new Set([
  "foreach-object",
  "%",
  "invoke-expression",
  "iex",
  "invoke-command",
  "icm",
  "start-process",
  "saps",
  "start-job",
  "sajb",
]);
const PS_INSTALL_NAMES = new Set([
  "install-module",
  "install-package",
  "install-script",
  "save-module",
  "save-package",
  "update-module",
]);
const PS_LOCATION_NAMES = new Set([
  "set-location",
  "cd",
  "sl",
  "chdir",
  "pushd",
  "push-location",
  "popd",
  "pop-location",
]);

const WHERE_COMPARISON_OPERATORS = new Set([
  "-eq",
  "-ne",
  "-gt",
  "-ge",
  "-lt",
  "-le",
  "-like",
  "-notlike",
  "-match",
  "-notmatch",
  "-contains",
  "-notcontains",
  "-in",
  "-notin",
]);

type SyntaxFailure = PermissionIntentCommandRunConfirmReason;

function failure(kind: SyntaxFailure["kind"], segment?: string): SyntaxFailure {
  return segment && segment.length > 0 ? { kind, segment } : { kind };
}

export function analyzePowerShellCommand(
  command: string,
  context?: BashReadonlyRuntimeContext,
): PowerShellReadOnlyAssessment {
  if (!command || command.trim().length === 0) {
    return { readOnly: false, confirmReason: failure("unknown_command") };
  }
  const lex = tokenizePowerShellCommand(command);
  if (lex.unclosedQuote) {
    return {
      readOnly: false,
      confirmReason: failure("unsupported_syntax", lex.unclosedQuote),
    };
  }
  if (lex.forbidden.length > 0) {
    const first = lex.forbidden[0]!;
    return { readOnly: false, confirmReason: failure(first.kind, first.segment) };
  }

  const statements = splitTopLevelTokens(lex.tokens, (token) => token.kind === "sep");
  if (statements.length === 0 || statements.some((statement) => statement.length === 0)) {
    // splitTopLevelTokens 只返回非空段；此处仅兜底无有效语句。
    if (statements.length === 0) {
      return { readOnly: false, confirmReason: failure("unknown_command") };
    }
  }

  for (const statement of statements) {
    const issue = evaluatePipelineSlice(statement, command, context);
    if (issue) return { readOnly: false, confirmReason: issue };
  }
  return { readOnly: true };
}

export function isPowerShellReadOnlyCommand(
  command: string,
  context?: BashReadonlyRuntimeContext,
): boolean {
  return analyzePowerShellCommand(command, context).readOnly;
}

/** 仅按当前括号深度 0 的分隔符切分，且丢弃纯空段（`;` 或换行产生的空语句合法忽略）。 */
function splitTopLevelTokens(
  tokens: readonly PowerShellToken[],
  isSeparator: (token: PowerShellToken) => boolean,
  dropEmpty = true,
): PowerShellToken[][] {
  const groups: PowerShellToken[][] = [];
  let current: PowerShellToken[] = [];
  let depth = 0;
  const flush = () => {
    if (current.length > 0 || !dropEmpty) groups.push(current);
    current = [];
  };
  for (const token of tokens) {
    if (token.kind === "lparen") depth++;
    if (token.kind === "rparen") depth = Math.max(0, depth - 1);
    if (depth === 0 && isSeparator(token)) {
      flush();
      continue;
    }
    current.push(token);
  }
  flush();
  return groups;
}

function hasNestedTokenKind(
  tokens: readonly PowerShellToken[],
  kind: PowerShellToken["kind"],
): boolean {
  return tokens.some((token) => token.kind === kind);
}

function evaluatePipelineSlice(
  tokens: readonly PowerShellToken[],
  source: string,
  context: BashReadonlyRuntimeContext | undefined,
): SyntaxFailure | undefined {
  // 一个只读管道内部不允许语句分隔（`;` / 换行）或调用运算符（`&`）——括号里也只能是一个只读管道。
  if (
    tokens.length === 0 ||
    hasNestedTokenKind(tokens, "sep") ||
    hasNestedTokenKind(tokens, "call")
  ) {
    return failure("unsupported_syntax", ";");
  }
  const pipeTokens = tokens.filter((token) => token.kind === "pipe");
  if (pipeTokens.some((token) => token.value === "||")) {
    return failure("unsupported_syntax", "||");
  }
  const stages = splitTopLevelTokens(tokens, (token) => token.kind === "pipe", false);
  for (const stage of stages) {
    if (stage.length === 0) return failure("unsupported_syntax", "|");
    const issue = evaluateStageSlice(stage, source, context);
    if (issue) return issue;
  }
  return undefined;
}

function findMatchingParen(tokens: readonly PowerShellToken[], openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i++) {
    if (tokens[i]!.kind === "lparen") depth++;
    else if (tokens[i]!.kind === "rparen") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function evaluateStageSlice(
  stage: readonly PowerShellToken[],
  source: string,
  context: BashReadonlyRuntimeContext | undefined,
): SyntaxFailure | undefined {
  const first = stage[0]!;

  // 形式一：整段就是一个括号包裹的只读管道，如 (Get-Location)；后面不能再接其它调用参数。
  if (first.kind === "lparen") {
    const closeIndex = findMatchingParen(stage, 0);
    if (closeIndex < 0 || closeIndex !== stage.length - 1) {
      return failure("unsupported_syntax", "(");
    }
    const inner = stage.slice(1, closeIndex);
    if (inner.length === 0) return failure("unsupported_syntax", "()");
    return evaluatePipelineSlice(inner, source, context);
  }

  if (first.kind !== "word" || first.value.length === 0 || first.value.startsWith("-")) {
    return failure("unknown_command", first.raw || first.value);
  }

  const argTokens = stage.slice(1);
  // 参数中的每个 `(...)` 必须是平衡、无多语句且内部为只读管道的子表达式；同时收集顶层 word 参数。
  const argWordTokens: PowerShellToken[] = [];
  let hasParenArg = false;
  for (let i = 0; i < argTokens.length; i++) {
    const token = argTokens[i]!;
    if (token.kind === "lparen") {
      hasParenArg = true;
      const closeIndex = findMatchingParen(argTokens, i);
      if (closeIndex < 0) return failure("unsupported_syntax", "(");
      const inner = argTokens.slice(i + 1, closeIndex);
      if (inner.length === 0) return failure("unsupported_syntax", "()");
      const innerIssue = evaluatePipelineSlice(inner, source, context);
      if (innerIssue) return innerIssue;
      i = closeIndex;
      continue;
    }
    if (token.kind !== "word") {
      return failure("unsupported_syntax", token.raw || token.value);
    }
    argWordTokens.push(token);
  }

  const lowerName = first.value.toLowerCase();
  const canonicalCmdlet = READONLY_CMDLET_ALIASES.get(lowerName);
  if (canonicalCmdlet) {
    if (canonicalCmdlet === "where-object" && !isWhereObjectAttributeComparison(argWordTokens)) {
      return failure("unsupported_syntax", first.value);
    }
    return undefined;
  }

  // 非白名单 PowerShell cmdlet / 别名：给出精准分类（delete / write / script / install 等）。
  if (REMOVE_ITEM_NAMES.has(lowerName)) return failure("delete", first.value);
  if (PS_SCRIPT_NAMES.has(lowerName)) return failure("script", first.value);
  if (PS_INSTALL_NAMES.has(lowerName)) return failure("install", first.value);
  if (PS_WRITE_NAMES.has(lowerName)) return failure("write", first.value);
  if (PS_LOCATION_NAMES.has(lowerName)) return failure("unknown_command", first.value);

  // PowerShell Verb-Noun 形式的未白名单 cmdlet 一律按未知命令拒绝，不落入 POSIX 外部程序 argv 策略。
  if (/^[a-z]+-[a-z][\w-]*$/i.test(first.value)) {
    return failure("unknown_command", first.value);
  }

  // 外部程序：必须是裸程序名（禁止 `.\foo.exe` 工作区同名程序、脚本文件、参数中夹带括号子表达式）。
  if (
    first.value.includes("\\") ||
    first.value.includes("/") ||
    first.value.startsWith(".") ||
    hasParenArg
  ) {
    return failure(
      /\.(?:ps1|bat|cmd|psm1)$/i.test(first.value) || hasParenArg ? "script" : "unknown_command",
      first.value,
    );
  }
  if (/\.(?:ps1|psm1|bat|cmd|vbs)$/i.test(first.value)) {
    return failure("script", first.value);
  }

  const programName = lowerName.endsWith(".exe") ? lowerName.slice(0, -4) : lowerName;
  if (!programName || PS_LOCATION_NAMES.has(programName)) {
    return failure("unknown_command", first.value);
  }

  const allWordTokens = [first, ...argWordTokens];
  const words = allWordTokens.map((token) => ({
    value: token.value,
    dynamic: token.dynamic,
    hasUnquotedGlob: token.hasUnquotedGlob,
    start: token.start,
    end: token.end,
  }));
  const argv = [programName, ...argWordTokens.map((token) => token.value)];
  const lastToken = allWordTokens[allWordTokens.length - 1]!;
  const invocation: BashCommandInvocation = {
    words,
    argv,
    commandText: source.slice(first.start, lastToken.end),
    envAssignments: [],
    hasAssignmentPrefix: false,
    hasDynamicWords: false,
    hasRedirects: false,
    name: programName,
    redirects: [],
  };

  if (hasKnownBashWriteOption(invocation)) {
    return classifyArgvNonReadOnly(argv, true);
  }
  if (evaluateBashReadonlyPolicy(invocation) !== true) {
    return classifyArgvNonReadOnly(argv, false);
  }
  // git 运行环境检查：不可信 .git / 裸仓库指示目录下不自动判只读（与原生 bash 同源）。
  if (programName === "git" && isGitRuntimeContextUnsafe(context)) {
    return failure("unknown_command", first.value);
  }
  return undefined;
}

/**
 * Where-Object / where / ? 仅允许属性比较写法（如 `Where-Object Length -gt 10` 或 `-Property Name -EQ foo`）。
 * 脚本块 `{ ... }` 已由全局 `{`/`}` 禁用先行拦截；这里再要求显式比较运算符或 `-Property` 形式。
 */
function isWhereObjectAttributeComparison(words: readonly PowerShellToken[]): boolean {
  if (words.length === 0) return false;
  const lowerValues = words.map((word) => word.value.toLowerCase());
  const hasComparison = lowerValues.some((value) => WHERE_COMPARISON_OPERATORS.has(value));
  if (hasComparison) return true;
  return lowerValues.includes("-property") && words.length >= 2;
}
