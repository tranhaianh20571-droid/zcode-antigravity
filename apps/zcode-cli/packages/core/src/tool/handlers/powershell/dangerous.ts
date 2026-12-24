import type { DangerousCommandResult } from "../guarded/command.js";
import { matchGit, type RuleMatch } from "../guarded/git.js";
import { matchRobocopyDelete } from "../guarded/windows-delete.js";
import type { CommandWord } from "../guarded/word.js";
import {
  MAX_POWERSHELL_COMMAND_LENGTH,
  tokenizePowerShellCommand,
  type PowerShellToken,
} from "./tokenizer.js";

/**
 * PowerShell 危险命令匹配（纯函数，不拉起进程）：
 * 口径对齐 guarded/command.ts 的 rm 规则——Guarded 只确认命中项，单文件普通删除不误报：
 * - Remove-Item 及别名 rm/ri/del/erase/rd/rmdir：带递归（含 -r/-rec 等前缀缩写）、多目标（操作数 ≥2 或非引号逗号数组）、
 *   目标含通配符、或接收管道输入（非首管道段）才命中。
 * - robocopy /MIR、/PURGE 复用 matchRobocopyDelete；git 破坏性操作复用 matchGit。
 */

const REMOVE_ITEM_ALIASES = new Set(["remove-item", "rm", "ri", "del", "erase", "rd", "rmdir"]);

const RECURSE_PARAMETER = "recurse";

interface PowerShellSegment {
  words: PowerShellToken[];
  receivesPipelineInput: boolean;
}

export function matchPowerShellDangerousCommand(command: string): DangerousCommandResult {
  if (command.length > MAX_POWERSHELL_COMMAND_LENGTH) return { status: "unsupported" };
  const lex = tokenizePowerShellCommand(command);
  const segments = collectWordSegments(lex.tokens);
  let unsupported = Boolean(lex.unclosedQuote || lex.unbalancedParens);

  for (const segment of segments) {
    const words = segment.words;
    if (words.length === 0) continue;
    const first = words[0]!;
    const last = words[words.length - 1]!;
    const hasDynamicWord = words.some((word) => word.dynamic);
    if (!first.dynamic) {
      const rawName = first.value;
      const base = (rawName.split(/[\\/]/).at(-1) ?? rawName).toLowerCase().replace(/\.exe$/, "");
      const args = words.slice(1);
      const cmdWords = args.map(toCommandWord);

      let rule: RuleMatch = false;
      if (REMOVE_ITEM_ALIASES.has(base)) {
        rule = matchPowerShellRemoveItem(args, segment.receivesPipelineInput)
          ? "remove-critical-path"
          : false;
      } else if (base === "robocopy") {
        rule = matchRobocopyDelete(cmdWords, "cmd");
      } else if (base === "git") {
        rule = matchGit(cmdWords);
      }

      if (typeof rule === "string") {
        return {
          status: "matched",
          ruleId: `safety.bash.${rule}`,
          start: first.start,
          end: last.end,
        };
      }
    }
    if (hasDynamicWord || first.dynamic) unsupported = true;
  }

  return { status: unsupported ? "unsupported" : "notMatched" };
}

/** 按连续 word token 分组，非 word 分隔符（`|`、`;`、换行、`(`、`{` 等）切分；记录每组是否紧跟单管道 `|`。 */
function collectWordSegments(tokens: readonly PowerShellToken[]): PowerShellSegment[] {
  const segments: PowerShellSegment[] = [];
  let current: PowerShellToken[] = [];
  let nextReceivesPipe = false;
  let currentReceivesPipe = false;

  const flush = () => {
    if (current.length > 0) {
      segments.push({ words: current, receivesPipelineInput: currentReceivesPipe });
      current = [];
    }
  };

  for (const token of tokens) {
    if (token.kind === "word") {
      if (current.length === 0) currentReceivesPipe = nextReceivesPipe;
      current.push(token);
      nextReceivesPipe = false;
      continue;
    }
    flush();
    // 单 `|` 管道把上游输出传给下一段命令；`||`、`;`、`(`、`{`、重定向等不传递管道对象给该段。
    nextReceivesPipe = token.kind === "pipe" && token.value === "|";
  }
  flush();
  return segments;
}

function toCommandWord(token: PowerShellToken): CommandWord {
  return {
    value: token.value,
    dynamic: token.dynamic,
    hasUnquotedGlob: token.hasUnquotedGlob,
    start: token.start,
    end: token.end,
  };
}

function isPowerShellRecurseFlag(token: PowerShellToken): boolean {
  if (token.dynamic || !token.value.startsWith("-") || token.value === "-") return false;
  const body = token.value.replace(/^-+/, "");
  const colonIndex = body.indexOf(":");
  const optionName = (colonIndex < 0 ? body : body.slice(0, colonIndex)).toLowerCase();
  // 模型常跨 shell 混写 `rm -rf`：`-rf`/`-fr` 在 PowerShell 下同样按递归风险保守确认（只多确认、不漏放）。
  if (optionName === "rf" || optionName === "fr") return true;
  if (!optionName || !RECURSE_PARAMETER.startsWith(optionName)) return false;
  if (colonIndex < 0) return true;
  const attachedValue = body.slice(colonIndex + 1).toLowerCase();
  return !["$false", "false", "0"].includes(attachedValue);
}

function collectOperandTokens(args: readonly PowerShellToken[]): PowerShellToken[] {
  const operands: PowerShellToken[] = [];
  let endedOptions = false;
  for (const arg of args) {
    if (!endedOptions && !arg.dynamic && arg.value === "--") {
      endedOptions = true;
      continue;
    }
    // 形如 -Recurse:$false 的参数虽含 $ 标为 dynamic，仍是以 - 开头的开关而非位置目标。
    if (!endedOptions && arg.value.startsWith("-") && arg.value !== "-") {
      continue;
    }
    operands.push(arg);
  }
  return operands;
}

function matchPowerShellRemoveItem(
  args: readonly PowerShellToken[],
  receivesPipelineInput: boolean,
): boolean {
  const recursive = args.some(isPowerShellRecurseFlag);
  const operands = collectOperandTokens(args);
  const multiTarget =
    operands.length >= 2 ||
    operands.some((operand) => !operand.dynamic && operand.hasUnquotedComma);
  const wildcard = operands.some((operand) => !operand.dynamic && operand.hasUnquotedGlob);
  return recursive || multiTarget || wildcard || receivesPipelineInput;
}
