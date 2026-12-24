import type { CommandRunConfirmReasonKind } from "@zcode/shared/zcode-protocol-v4";

/**
 * PowerShell 纯词法分析（不拉起任何 powershell 进程）：
 * - `\` 是普通字符（不作转义）；引号外 `;` 与换行分隔语句；`|` 是管道。
 * - 单引号 `'...'`（`''` 为字面单引号）内一切按字面量处理；双引号内除禁用字符外同样按字面量成词（空白/`;`/`(` 不分词）。
 * - 单引号以外的任何位置（含双引号 `"..."` 内）的禁用字符（`` ` ``、`$`、`{ }`、`[ ]`、`&`、`<`、`>`、`@`、`#`、`::`、`--%`）
 *   记入 forbidden，只读判定直接 fail-closed；危险判定仍拿完整 token 流继续扫真实命令片段。
 * - Unicode 弯引号与长短横线（U+2013–U+2015、U+2018–U+201F）全串（含单引号内）拒绝；中文路径不在这些码点内。
 */

export const MAX_POWERSHELL_COMMAND_LENGTH = 10_000;

const UNICODE_SMART_PUNCTUATION_RE = /[\u2013-\u2015\u2018-\u201F]/;

export type PowerShellTokenKind = "word" | "sep" | "pipe" | "call" | "lparen" | "rparen" | "op";

export interface PowerShellToken {
  kind: PowerShellTokenKind;
  /** word 为去引号后的解码值；运算符为原文符号。 */
  value: string;
  /** 原始源码切片（用于展示 segment 与偏移定位）。 */
  raw: string;
  start: number;
  end: number;
  hasUnquotedGlob: boolean;
  hasUnquotedComma: boolean;
  /** 词内含 $、反引号等动态求值成分（危险判定按 dynamic 保守处理）。 */
  dynamic: boolean;
}

export interface PowerShellLexFailure {
  kind: CommandRunConfirmReasonKind;
  segment?: string;
}

export interface PowerShellLexResult {
  tokens: PowerShellToken[];
  forbidden: PowerShellLexFailure[];
  unclosedQuote: "'" | '"' | undefined;
  unbalancedParens: boolean;
}

const DYNAMIC_SCRIPT_CHARS = new Set(["$", "{", "}", "[", "]"]);
const DOUBLE_QUOTE_SYNTAX_FORBIDDEN = new Set(["&", "<", ">", "@", "#"]);

export function hasForbiddenUnicodeSmartPunctuation(source: string): string | undefined {
  const match = UNICODE_SMART_PUNCTUATION_RE.exec(source);
  return match ? match[0] : undefined;
}

export function tokenizePowerShellCommand(source: string): PowerShellLexResult {
  const tokens: PowerShellToken[] = [];
  const forbidden: PowerShellLexFailure[] = [];
  let unclosedQuote: "'" | '"' | undefined;
  let unbalancedParens = false;
  let depth = 0;

  if (source.length > MAX_POWERSHELL_COMMAND_LENGTH) {
    return {
      tokens,
      forbidden: [{ kind: "unsupported_syntax" }],
      unclosedQuote: undefined,
      unbalancedParens: false,
    };
  }

  const smart = hasForbiddenUnicodeSmartPunctuation(source);
  if (smart !== undefined) {
    forbidden.push({ kind: "unsupported_syntax", segment: smart });
  }

  let quote: "'" | '"' | undefined;
  let value = "";
  let start = -1;
  let hasUnquotedGlob = false;
  let hasUnquotedComma = false;
  let dynamic = false;
  let sawTokenPart = false;

  const flushWord = (end: number) => {
    if (!sawTokenPart || start < 0) {
      value = "";
      start = -1;
      hasUnquotedGlob = false;
      hasUnquotedComma = false;
      dynamic = false;
      sawTokenPart = false;
      return;
    }
    tokens.push({
      kind: "word",
      value,
      raw: source.slice(start, end),
      start,
      end,
      hasUnquotedGlob,
      hasUnquotedComma,
      dynamic,
    });
    value = "";
    start = -1;
    hasUnquotedGlob = false;
    hasUnquotedComma = false;
    dynamic = false;
    sawTokenPart = false;
  };

  const beginPart = (index: number) => {
    if (start < 0) start = index;
    sawTokenPart = true;
  };

  const pushToken = (
    kind: PowerShellTokenKind,
    text: string,
    index: number,
    length = text.length,
  ) => {
    flushWord(index);
    tokens.push({
      kind,
      value: text,
      raw: source.slice(index, index + length),
      start: index,
      end: index + length,
      hasUnquotedGlob: false,
      hasUnquotedComma: false,
      dynamic: false,
    });
  };

  for (let i = 0; i < source.length; i++) {
    const c = source[i]!;

    // ── 单引号字符串：只认单引号本身（'' 折叠为字面 '），其余一律字面量 ──
    if (quote === "'") {
      if (c === "'") {
        if (source[i + 1] === "'") {
          value += "'";
          i++;
        } else {
          quote = undefined;
        }
      } else {
        value += c;
      }
      continue;
    }

    // ── 双引号字符串：引号内空白/;/|/括号/逗号/星号均为字面量；禁用字符按 brief 任何位置拒绝 ──
    if (quote === '"') {
      if (c === '"') {
        quote = undefined;
        continue;
      }
      if (c === "-" && source.startsWith("--%", i)) {
        forbidden.push({ kind: "unsupported_syntax", segment: "--%" });
        value += "--%";
        i += 2;
        continue;
      }
      if (c === "`") {
        forbidden.push({ kind: "unsupported_syntax", segment: "`" });
        dynamic = true;
        const next = source[i + 1];
        if (next === undefined) {
          value += "`";
          break;
        }
        value += next;
        i++;
        continue;
      }
      if (c === ":" && source[i + 1] === ":") {
        forbidden.push({ kind: "script", segment: "::" });
        dynamic = true;
        value += "::";
        i++;
        continue;
      }
      if (DYNAMIC_SCRIPT_CHARS.has(c)) {
        forbidden.push({ kind: "script", segment: c });
        dynamic = true;
        value += c;
        continue;
      }
      if (DOUBLE_QUOTE_SYNTAX_FORBIDDEN.has(c)) {
        forbidden.push({
          kind: c === ">" ? "write" : c === "&" ? "script" : "unsupported_syntax",
          segment: c,
        });
        dynamic = true;
        value += c;
        continue;
      }
      value += c;
      continue;
    }

    // ── 引号外 ──
    if (c === "'") {
      beginPart(i);
      quote = "'";
      continue;
    }
    if (c === '"') {
      beginPart(i);
      quote = '"';
      continue;
    }
    if (c === "\r" || c === "\n") {
      if (c === "\r" && source[i + 1] === "\n") {
        pushToken("sep", "\n", i, 2);
        i++;
      } else {
        pushToken("sep", "\n", i, 1);
      }
      continue;
    }
    if (c === " " || c === "\t" || c === "\f" || c === "\v") {
      flushWord(i);
      continue;
    }
    if (c === ";") {
      pushToken("sep", ";", i, 1);
      continue;
    }
    if (c === "|") {
      if (source[i + 1] === "|") {
        pushToken("pipe", "||", i, 2);
        forbidden.push({ kind: "unsupported_syntax", segment: "||" });
        i++;
      } else {
        pushToken("pipe", "|", i, 1);
      }
      continue;
    }
    if (c === "(") {
      depth++;
      pushToken("lparen", "(", i, 1);
      continue;
    }
    if (c === ")") {
      depth--;
      if (depth < 0) {
        depth = 0;
        unbalancedParens = true;
      }
      pushToken("rparen", ")", i, 1);
      // 右括号后（允许水平空白，点号后也允许空白）不得接成员访问或方法调用：如 (Get-Item src).Delete()。
      const after = source.slice(i + 1).match(/^[ \t]*\.[ \t]*[A-Za-z_]?[\w-]*/);
      if (after) {
        forbidden.push({ kind: "script", segment: after[0].trim() || "." });
      }
      continue;
    }
    // 注释只在词首开始（C#、a#b 里的 # 是普通字符）。丢错一段，危险扫描就看不到其后的删除语句；
    // 词内情形一律按字面量继续扫描，宁可多确认。只读判定不受影响：出现即记入 forbidden。
    if (c === "<" && source[i + 1] === "#") {
      forbidden.push({ kind: "unsupported_syntax", segment: "<#" });
      if (sawTokenPart) {
        value += "<#";
        i++;
        continue;
      }
      const close = source.indexOf("#>", i + 2);
      i = close < 0 ? source.length : close + 1;
      continue;
    }
    if (c === "<" || c === ">") {
      const text = source[i + 1] === c ? c + c : c;
      pushToken("op", text, i, text.length);
      forbidden.push({ kind: c === ">" ? "write" : "unsupported_syntax", segment: text });
      i += text.length - 1;
      continue;
    }
    if (c === "&") {
      const text = source[i + 1] === "&" ? "&&" : "&";
      pushToken("call", text, i, text.length);
      forbidden.push({ kind: "script", segment: text });
      i += text.length - 1;
      continue;
    }
    if (c === "#") {
      forbidden.push({ kind: "unsupported_syntax", segment: "#" });
      if (sawTokenPart) {
        value += c;
        continue;
      }
      const newline = source.slice(i + 1).search(/[\r\n]/);
      i = newline < 0 ? source.length : i + newline;
      continue;
    }
    if (c === "-" && source.startsWith("--%", i)) {
      forbidden.push({ kind: "unsupported_syntax", segment: "--%" });
      if (sawTokenPart) {
        value += "--%";
        i += 2;
        continue;
      }
      // --% 只作用到换行或管道符为止，`| Remove-Item` 仍会执行。
      const stop = source.slice(i + 3).search(/[\r\n|]/);
      i = stop < 0 ? source.length : i + 2 + stop;
      continue;
    }
    if (c === "`") {
      forbidden.push({ kind: "unsupported_syntax", segment: "`" });
      beginPart(i);
      dynamic = true;
      const next = source[i + 1];
      if (next === undefined) {
        value += "`";
        break;
      }
      value += next === "\n" || next === "\r" ? "" : next;
      if (next === "\r" && source[i + 2] === "\n") i++;
      i++;
      continue;
    }
    if (DYNAMIC_SCRIPT_CHARS.has(c)) {
      forbidden.push({ kind: "script", segment: c });
      if (c === "{" || c === "}") {
        pushToken("op", c, i, 1);
        continue;
      }
      beginPart(i);
      if (c === "[") hasUnquotedGlob = true;
      value += c;
      dynamic = true;
      continue;
    }
    if (c === ":" && source[i + 1] === ":") {
      pushToken("op", "::", i, 2);
      forbidden.push({ kind: "script", segment: "::" });
      i++;
      continue;
    }
    if (c === "@") {
      forbidden.push({ kind: "unsupported_syntax", segment: "@" });
      beginPart(i);
      const mark = source[i + 1];
      // here-string 整体是一个参数值：内部的引号若按普通引号配对，会把后续语句吞进字符串。
      if ((mark === "'" || mark === '"') && /^[ \t]*\r?\n/.test(source.slice(i + 2))) {
        const close = source.indexOf(`\n${mark}@`, i + 2);
        // 未闭合是 PowerShell 解析错误；沿用未闭合引号的处理。
        if (close < 0) unclosedQuote = mark;
        const body = source.slice(i + 2, close < 0 ? source.length : close);
        value += body;
        if (mark === '"' && /[$`]/.test(body)) dynamic = true;
        i = close < 0 ? source.length : close + 2;
        continue;
      }
      value += c;
      dynamic = true;
      continue;
    }

    // 普通词内字符（含 `\`、中文、盘符冒号、路径与参数前缀 `-` 等）。
    beginPart(i);
    if (c === "*" || c === "?") hasUnquotedGlob = true;
    if (c === ",") hasUnquotedComma = true;
    value += c;
  }

  flushWord(source.length);
  if (quote !== undefined) unclosedQuote = quote;
  if (depth !== 0) unbalancedParens = true;
  if (unbalancedParens) {
    forbidden.push({ kind: "unsupported_syntax", segment: "(" });
  }

  return { tokens, forbidden, unclosedQuote, unbalancedParens };
}
