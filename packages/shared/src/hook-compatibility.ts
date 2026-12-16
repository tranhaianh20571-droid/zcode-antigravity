/**
 * Static compatibility inspector for ZCode hooks when they are projected into
 * Antigravity sessions (native-first + targeted low-latency shim bridge).
 *
 * The classifier is intentionally pure and shared between the CLI adapter
 * (which owns the Antigravity bridge) and the settings UI (which renders the
 * compatibility badge). It never executes or parses hook scripts.
 */

export type HookCompatibilityLevel = "compatible" | "partial" | "native-only";

export interface HookCompatibilityAssessment {
  level: HookCompatibilityLevel;
  reasons: string[];
}

export interface HookCompatibilityInput {
  event: string;
  matcher?: string;
  command?: string;
  args?: readonly string[];
  type?: string;
  custom?: Readonly<Record<string, unknown>>;
}

export interface AntigravityToolMapping {
  readonly antigravity: string;
  readonly zcode: string;
}

/**
 * Canonical ZCode/Claude ↔ Antigravity built-in tool mapping used by both the
 * profile matcher projection and the local shim bridge.
 */
export const ANTIGRAVITY_BRIDGED_TOOL_MAPPINGS: readonly AntigravityToolMapping[] = [
  { antigravity: "run_command", zcode: "Bash" },
  { antigravity: "read_file", zcode: "Read" },
  { antigravity: "edit_file", zcode: "Edit" },
  { antigravity: "write_file", zcode: "Write" },
  { antigravity: "grep_search", zcode: "Grep" },
  { antigravity: "find_by_name", zcode: "Glob" },
];

const BRIDGED_ZCODE_TOOL_NAMES = new Set(
  ANTIGRAVITY_BRIDGED_TOOL_MAPPINGS.map((mapping) => mapping.zcode),
);

const KNOWN_UNMAPPED_ZCODE_TOOL_NAMES = [
  "Agent",
  "Task",
  "Skill",
  "TodoWrite",
  "WebFetch",
  "WebSearch",
  "MultiEdit",
  "NotebookEdit",
  "AskUserQuestion",
  "CreateWorkflow",
  "AmendWorkflow",
  "ResumeWorkflowRun",
  "BashOutput",
  "TaskStop",
  "EnterPlanMode",
  "ExitPlanMode",
  "ReadMcpResource",
  "ListMcpResources",
  "mcp__plugin__tool",
] as const;

const TOOL_EVENTS = new Set(["PreToolUse", "PostToolUse", "PostToolUseFailure"]);

const BRIDGED_EVENTS = new Set([
  "SessionStart",
  "UserPromptSubmit",
  "PermissionRequest",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "Stop",
]);

const SUPPORTED_HOOK_VARIABLES = new Set([
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_PLUGIN_DATA",
  "CLAUDE_PLUGIN_ROOT",
  "CLAUDE_PROJECT_DIR",
  "CLAUDE_SESSION_ID",
  "ZCODE_PLUGIN_DATA",
  "ZCODE_PLUGIN_ROOT",
  "ZCODE_PROJECT_DIR",
  "ZCODE_SESSION_ID",
]);

const HOOK_VARIABLE_PATTERN = /\$\{?(ZCODE_[A-Z0-9_]+|CLAUDE_[A-Z0-9_]+)\}?/gu;

/**
 * Mirrors the core hook matcher dialect:
 * - empty / `*` matches every value
 * - plain pipe-separated identifiers (`Write|Edit`) are exact token matches
 * - anything else is a regular expression tested against the value
 */
export function hookMatcherMatchesValue(value: string, matcher: string | undefined): boolean {
  if (!matcher || matcher === "*") return true;
  if (/^[a-zA-Z0-9_|]+$/u.test(matcher)) {
    return matcher.split("|").includes(value);
  }
  try {
    return new RegExp(matcher, "u").test(value);
  } catch {
    return false;
  }
}

export function classifyHookCompatibility(
  hook: HookCompatibilityInput,
): HookCompatibilityAssessment {
  const event = typeof hook.event === "string" ? hook.event.trim() : "";
  if (!BRIDGED_EVENTS.has(event)) {
    return {
      level: "native-only",
      reasons: [`Event "${event || "(missing)"}" is only supported by the native ZCode engine.`],
    };
  }

  const privateReferences = findPrivateZCodeReferences(hook);
  if (privateReferences.length > 0) {
    return {
      level: "native-only",
      reasons: [
        `References ZCode-only hook field(s) unavailable in Antigravity: ${privateReferences.join(", ")}.`,
      ],
    };
  }

  if (!TOOL_EVENTS.has(event)) {
    return { level: "compatible", reasons: [] };
  }

  return classifyToolEventMatcher(hook.matcher);
}

export function analyzeHookCompatibility(
  hook: HookCompatibilityInput,
): HookCompatibilityAssessment {
  return classifyHookCompatibility(hook);
}

function classifyToolEventMatcher(matcherRaw: string | undefined): HookCompatibilityAssessment {
  const matcher = matcherRaw?.trim();
  if (!matcher || matcher === "*" || matcher === ".*") {
    return {
      level: "partial",
      reasons: [
        "Wildcard tool matcher only bridges the mapped Antigravity coding tools (Bash, Read, Edit, Write, Grep, Glob).",
      ],
    };
  }

  if (/^[a-zA-Z0-9_|]+$/u.test(matcher)) {
    const tokens = matcher.split("|").filter(Boolean);
    const mapped = tokens.filter((token) => BRIDGED_ZCODE_TOOL_NAMES.has(token));
    const unmapped = tokens.filter((token) => !BRIDGED_ZCODE_TOOL_NAMES.has(token));
    if (mapped.length === 0) {
      return {
        level: "native-only",
        reasons: [
          `Matcher "${matcher}" only targets tool(s) without an Antigravity bridge mapping: ${unmapped.join(", ")}.`,
        ],
      };
    }
    if (unmapped.length > 0) {
      return {
        level: "partial",
        reasons: [
          `Tool(s) without an Antigravity bridge mapping will be skipped: ${unmapped.join(", ")}.`,
        ],
      };
    }
    return { level: "compatible", reasons: [] };
  }

  const mappedMatches = [...BRIDGED_ZCODE_TOOL_NAMES].filter((tool) =>
    hookMatcherMatchesValue(tool, matcher),
  );
  const knownUnmappedMatches = KNOWN_UNMAPPED_ZCODE_TOOL_NAMES.filter((tool) =>
    hookMatcherMatchesValue(tool, matcher),
  );
  if (mappedMatches.length === 0) {
    return {
      level: "native-only",
      reasons: [
        `Matcher "${matcher}" does not match any Antigravity-bridged tool (Bash, Read, Edit, Write, Grep, Glob).`,
      ],
    };
  }
  if (knownUnmappedMatches.length > 0 || matchesBroadRegexPattern(matcher)) {
    return {
      level: "partial",
      reasons: [
        "Regular expression matcher also covers tools without an Antigravity bridge mapping; only mapped coding tools run in Antigravity.",
      ],
    };
  }
  return { level: "compatible", reasons: [] };
}

function matchesBroadRegexPattern(matcher: string): boolean {
  // A pattern that matches arbitrary strings (such as `.` or `.*`) is broader
  // than the six mapped tools even if no sampled unmapped name matched.
  return hookMatcherMatchesValue("__zcode_unmapped_tool_probe__", matcher);
}

function findPrivateZCodeReferences(hook: HookCompatibilityInput): string[] {
  const texts: string[] = [];
  if (typeof hook.command === "string") texts.push(hook.command);
  if (hook.args) {
    for (const arg of hook.args) {
      if (typeof arg === "string") texts.push(arg);
    }
  }
  if (hook.custom) {
    try {
      texts.push(JSON.stringify(hook.custom));
    } catch {
      // ignore unserializable custom metadata
    }
  }
  const matches = new Set<string>();
  for (const text of texts) {
    HOOK_VARIABLE_PATTERN.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = HOOK_VARIABLE_PATTERN.exec(text)) !== null) {
      const variable = match[1];
      if (variable && !SUPPORTED_HOOK_VARIABLES.has(variable)) matches.add(variable);
    }
  }
  return [...matches];
}
