import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { atomicWritePrivateTextFile } from "@zcode/shared/node";
import {
  AntigravityProfileHooksComposer,
  type AntigravityHookGroup,
} from "./profile-hooks-composer.js";
import { resolveAntigravityProfileManagedDir } from "./profile-isolation.js";

export const ANTIGRAVITY_BUILTIN_GUARDRAIL_GROUP_NAME = "zcode-builtin-guardrail";
export const ANTIGRAVITY_GUARDRAIL_SCRIPT_FILENAME = "guardrail-pretool.mjs";
export const ANTIGRAVITY_GUARDRAIL_HOOK_TIMEOUT_SECONDS = 10;

/**
 * Exact PreToolUse matcher for Antigravity built-in browser / computer-use
 * tools and native subagent dispatch. Regular coding tools such as read_file,
 * edit_file, write_file, run_command, grep_search and find_by_name never match,
 * so they spawn zero hook processes.
 */
export const ANTIGRAVITY_PRETOOL_GUARDRAIL_MATCHER =
  "browser_.*|open_browser.*|read_browser.*|computer_use.*|invoke_subagent";

export const ANTIGRAVITY_GUARDRAIL_SCRIPT_SOURCE = `// ZCode built-in PreToolUse guardrail for isolated Antigravity profiles.
// Blocks Antigravity built-in browser / computer-use tools and the built-in
// "browser" subagent while allowing every other native subagent.
const FORBIDDEN_TOOL_PATTERN = /^(?:browser_.*|open_browser.*|read_browser.*|computer_use.*)$/;
const BROWSER_TOOL_DENY_REASON =
  "ZCode host guardrail: Antigravity built-in browser and computer-use tools are disabled inside ZCode. Use ZCode environment tools instead: the \\"zcode-host\\" MCP server embedded browser tools, or ZCode CUA (computer-use) tools when enabled.";
const BROWSER_SUBAGENT_DENY_REASON =
  "ZCode host guardrail: Antigravity built-in \\"browser\\" subagent is disabled inside ZCode. Use ZCode environment tools instead: the \\"zcode-host\\" MCP server embedded browser tools, or ZCode CUA (computer-use) tools when enabled.";
const INVALID_INPUT_DENY_REASON =
  "ZCode host guardrail could not parse the PreToolUse payload; blocking this guarded tool call.";

function asRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

function readText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function parseMaybeObject(value) {
  const direct = asRecord(value);
  if (direct) return direct;
  if (typeof value === "string") {
    try {
      return asRecord(JSON.parse(value));
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function readToolName(payload) {
  const direct =
    readText(payload.tool_name) ||
    readText(payload.toolName) ||
    readText(payload.name) ||
    readText(payload.tool);
  if (direct) return direct;
  const tool = asRecord(payload.tool);
  return readText(tool && tool.name);
}

function collectSubagentTypes(payload) {
  const types = [];
  const visit = (record) => {
    if (!record) return;
    for (const key of ["TypeName", "typeName", "subagent_type", "subagentType"]) {
      const value = readText(record[key]);
      if (value) types.push(value);
    }
  };
  visit(payload);
  for (const key of ["tool_input", "toolInput", "input", "arguments", "args"]) {
    const nested = parseMaybeObject(payload[key]);
    if (!nested) continue;
    visit(nested);
    for (const subKey of ["args", "arguments", "input"]) {
      visit(parseMaybeObject(nested[subKey]));
    }
  }
  return types;
}

function decide(payload) {
  const toolName = readToolName(payload);
  if (toolName && FORBIDDEN_TOOL_PATTERN.test(toolName)) {
    return { decision: "deny", reason: BROWSER_TOOL_DENY_REASON };
  }
  if (toolName === "invoke_subagent") {
    const subagentTypes = collectSubagentTypes(payload);
    if (subagentTypes.some((value) => value.toLowerCase() === "browser")) {
      return { decision: "deny", reason: BROWSER_SUBAGENT_DENY_REASON };
    }
    return { decision: "allow" };
  }
  return { decision: "allow" };
}

function respond(payload) {
  process.stdout.write(JSON.stringify(decide(payload)));
  process.exit(0);
}

let rawInput = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  rawInput += chunk;
});
process.stdin.on("end", () => {
  let parsed;
  try {
    parsed = JSON.parse(rawInput);
  } catch {
    process.stdout.write(JSON.stringify({ decision: "deny", reason: INVALID_INPUT_DENY_REASON }));
    process.exit(0);
  }
  respond(asRecord(parsed) || {});
});
process.stdin.on("error", () => {
  process.stdout.write(JSON.stringify({ decision: "deny", reason: INVALID_INPUT_DENY_REASON }));
  process.exit(0);
});
`;

export interface AntigravityGuardrailHookCommandInput {
  readonly platform?: NodeJS.Platform;
  readonly execPath?: string;
  readonly scriptPath: string;
}

export function resolveAntigravityGuardrailScriptPath(profileDir: string): string {
  return join(
    resolveAntigravityProfileManagedDir(profileDir),
    ANTIGRAVITY_GUARDRAIL_SCRIPT_FILENAME,
  );
}

export function buildAntigravityGuardrailHookCommand(
  input: AntigravityGuardrailHookCommandInput,
): string {
  const platform = input.platform ?? process.platform;
  const execPath = input.execPath ?? process.execPath;
  if (platform === "win32") {
    return `"${escapeWindowsShellArg(execPath)}" "${escapeWindowsShellArg(input.scriptPath)}"`;
  }
  return `${quotePosixShellArg(execPath)} ${quotePosixShellArg(input.scriptPath)}`;
}

export function buildAntigravityBuiltinGuardrailGroup(input: {
  readonly profileDir: string;
  readonly platform?: NodeJS.Platform;
  readonly execPath?: string;
}): AntigravityHookGroup {
  const scriptPath = resolveAntigravityGuardrailScriptPath(input.profileDir);
  const command = buildAntigravityGuardrailHookCommand({
    platform: input.platform,
    execPath: input.execPath,
    scriptPath,
  });
  return {
    enabled: true,
    PreToolUse: [
      {
        matcher: ANTIGRAVITY_PRETOOL_GUARDRAIL_MATCHER,
        hooks: [
          {
            command,
            timeout: ANTIGRAVITY_GUARDRAIL_HOOK_TIMEOUT_SECONDS,
            type: "command",
          },
        ],
      },
    ],
  };
}

export async function deployAntigravityGuardrailHookScript(profileDir: string): Promise<string> {
  const scriptPath = resolveAntigravityGuardrailScriptPath(profileDir);
  let existing: string | undefined;
  try {
    existing = await readFile(scriptPath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== "ENOENT") throw error;
  }
  if (existing !== ANTIGRAVITY_GUARDRAIL_SCRIPT_SOURCE) {
    await atomicWritePrivateTextFile(scriptPath, ANTIGRAVITY_GUARDRAIL_SCRIPT_SOURCE);
  }
  return scriptPath;
}

export async function registerAntigravityBuiltinGuardrailHook(input: {
  readonly profileDir: string;
  readonly composer?: AntigravityProfileHooksComposer;
  readonly platform?: NodeJS.Platform;
  readonly execPath?: string;
}): Promise<{
  readonly composer: AntigravityProfileHooksComposer;
  readonly group: AntigravityHookGroup;
  readonly scriptPath: string;
}> {
  const scriptPath = await deployAntigravityGuardrailHookScript(input.profileDir);
  const composer = input.composer ?? new AntigravityProfileHooksComposer(input.profileDir);
  const group = buildAntigravityBuiltinGuardrailGroup({
    platform: input.platform,
    execPath: input.execPath,
    profileDir: input.profileDir,
  });
  await composer.setGroup(ANTIGRAVITY_BUILTIN_GUARDRAIL_GROUP_NAME, group);
  return { composer, group, scriptPath };
}

function quotePosixShellArg(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function escapeWindowsShellArg(value: string): string {
  return value.replaceAll('"', "");
}
