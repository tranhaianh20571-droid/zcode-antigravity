import { mkdir, readFile, readdir, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { Logger, PluginMetadata } from "@zcode/contracts";
import { atomicWritePrivateTextFile } from "@zcode/shared/node";
import {
  resolveAntigravityProfileConfigDir,
  resolveAntigravityProfileManagedDir,
} from "./profile-isolation.js";

export const ANTIGRAVITY_MANAGED_AGENTS_DIRNAME = "agents";

const AGENT_TOOL_MAP: Readonly<Record<string, readonly string[]>> = {
  read: ["read_file"],
  read_file: ["read_file"],
  glob: ["find_by_name"],
  find_by_name: ["find_by_name"],
  grep: ["grep_search"],
  grep_search: ["grep_search"],
  edit: ["edit_file"],
  edit_file: ["edit_file"],
  write: ["write_file"],
  write_file: ["write_file"],
  bash: ["run_command", "manage_task"],
  run_command: ["run_command"],
  manage_task: ["manage_task"],
  websearch: ["search_web"],
  web_search: ["search_web"],
  webfetch: ["read_url_content"],
  web_fetch: ["read_url_content"],
};

/** Tools that are ZCode-only orchestration helpers and never valid for Antigravity agents. */
const FORBIDDEN_AGENT_TOOLS = new Set<string>([
  "agent",
  "task",
  "createworkflow",
  "amendworkflow",
  "saveworkflow",
  "listsavedworkflows",
  "evalworkflowsnippet",
  "listworkflowruns",
  "getworkflowrun",
  "resumeworkflowrun",
  "resolveworkflowquestion",
  "fillworkflowhole",
  "workflow",
  "sendmessage",
  "taskoutput",
  "taskstop",
  "enterplanmode",
  "exitplanmode",
  "toolsearch",
]);

export interface AntigravityPluginAgentsSyncInput {
  readonly profileDir: string;
  readonly plugins: readonly PluginMetadata[];
  readonly logger?: Logger;
}

export interface AntigravityPluginAgentsSyncResult {
  readonly manifestPath: string;
  readonly agentsDir: string;
  readonly registeredPaths: readonly string[];
  readonly translatedAgents: readonly string[];
}

interface AgentFrontmatterSegment {
  readonly key: string;
  readonly lines: readonly string[];
  readonly inlineValue: string;
}

interface ParsedAgentFile {
  readonly name: string;
  readonly description: string;
  readonly tools: readonly string[];
  readonly hasToolsField: boolean;
  readonly remainingSegments: readonly AgentFrontmatterSegment[];
  readonly body: string;
}

/** Translates enabled plugin agents/ Markdown files into Antigravity custom agents. */
export async function syncAntigravityPluginAgents(
  input: AntigravityPluginAgentsSyncInput,
): Promise<AntigravityPluginAgentsSyncResult> {
  const profileDir = resolve(input.profileDir);
  const configDir = resolveAntigravityProfileConfigDir(profileDir);
  const managedDir = resolveAntigravityProfileManagedDir(profileDir);
  const agentsDir = join(managedDir, ANTIGRAVITY_MANAGED_AGENTS_DIRNAME);
  const manifestPath = join(configDir, "agents.json");
  await mkdir(configDir, { recursive: true });
  await mkdir(managedDir, { recursive: true });

  const currentFiles = new Set<string>();
  const registeredPaths: string[] = [];
  const translatedAgents: string[] = [];
  const usedFileNames = new Set<string>();

  for (const plugin of input.plugins) {
    if (!plugin.enabled) continue;
    const agentFiles = await discoverPluginAgentFiles(plugin);
    for (const filePath of agentFiles) {
      let raw: string;
      try {
        raw = await readFile(filePath, "utf8");
      } catch (error) {
        input.logger?.warn("Antigravity plugin agent read failed", {
          errorMessage: error instanceof Error ? error.message : String(error),
          module: "adapters.antigravity",
          pluginId: plugin.id,
        });
        continue;
      }
      const parsed = parseAgentFile(raw, filePath);
      if (!parsed) continue;
      const translatedTools = translateAgentTools(parsed.tools);
      const rendered = renderAgentMarkdown(parsed, translatedTools);
      const baseFileName = `${safeFileSegment(plugin.name)}__${safeFileSegment(
        basename(filePath, ".md"),
      )}.md`;
      let fileName = baseFileName;
      let suffix = 2;
      while (usedFileNames.has(fileName.toLowerCase())) {
        fileName = `${baseFileName.slice(0, -3)}-${suffix++}.md`;
      }
      usedFileNames.add(fileName.toLowerCase());
      const targetPath = join(agentsDir, fileName);
      currentFiles.add(fileName.toLowerCase());
      await mkdir(agentsDir, { recursive: true });
      await writeTextIfChanged(targetPath, rendered);
      registeredPaths.push(targetPath);
      translatedAgents.push(parsed.name);
    }
  }

  await pruneStaleAgents(agentsDir, currentFiles);
  if (currentFiles.size === 0) {
    await rm(agentsDir, { recursive: true, force: true }).catch(() => undefined);
  }

  const existingEntries = await readExistingForeignAgentEntries(manifestPath, agentsDir);
  const entries = [
    ...existingEntries,
    ...registeredPaths.map((path) => ({ path: resolve(path) })),
  ];
  await writeTextIfChanged(manifestPath, `${JSON.stringify({ entries }, null, 2)}\n`);

  return {
    manifestPath,
    agentsDir,
    registeredPaths,
    translatedAgents,
  };
}

export function translateAgentTools(tools: readonly string[]): string[] {
  const translated: string[] = [];
  const seen = new Set<string>();
  for (const rawTool of tools) {
    const tool = rawTool.trim().replace(/^["']|["']$/gu, "");
    if (!tool) continue;
    const lower = tool.toLowerCase();
    if (FORBIDDEN_AGENT_TOOLS.has(lower)) continue;
    const mapped = AGENT_TOOL_MAP[lower];
    if (mapped) {
      for (const name of mapped) pushUnique(name);
      continue;
    }
    if (isNativeAntigravityTool(lower)) pushUnique(lower);
  }
  return translated;

  function pushUnique(name: string): void {
    if (seen.has(name)) return;
    seen.add(name);
    translated.push(name);
  }
}

function isNativeAntigravityTool(lower: string): boolean {
  return (
    lower === "read_file" ||
    lower === "write_file" ||
    lower === "edit_file" ||
    lower === "run_command" ||
    lower === "manage_task" ||
    lower === "search_web" ||
    lower === "read_url_content" ||
    lower === "find_by_name" ||
    lower === "grep_search" ||
    lower === "list_dir" ||
    lower === "invoke_subagent" ||
    lower === "ask_question" ||
    lower === "send_message"
  );
}

async function discoverPluginAgentFiles(plugin: PluginMetadata): Promise<string[]> {
  const files = new Set<string>();
  const agentGroup = plugin.components.find((group) => group.kind === "agent");
  for (const item of agentGroup?.items ?? []) {
    if (item.path) files.add(resolve(item.path));
  }
  const agentsDir = join(plugin.rootPath, "agents");
  try {
    const entries = await readdir(agentsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".md")) continue;
      files.add(resolve(join(agentsDir, entry.name)));
    }
  } catch {
    // Missing agents directory is normal.
  }
  return [...files].sort((left, right) => left.localeCompare(right));
}

function parseAgentFile(content: string, filePath: string): ParsedAgentFile | undefined {
  const normalized = content.replace(/^\uFEFF/u, "");
  const lines = normalized.split(/\r?\n/u);
  let frontmatterLines: string[] = [];
  let body = normalized;
  if (lines[0]?.trim() === "---") {
    const endIndex = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
    if (endIndex > 0) {
      frontmatterLines = lines.slice(1, endIndex);
      body = lines.slice(endIndex + 1).join("\n");
    }
  }
  const segments = parseSegments(frontmatterLines);
  const fallbackName = basename(filePath, ".md");
  const name = readScalarSegment(segments, "name") ?? fallbackName;
  const description =
    readScalarSegment(segments, "description") ??
    firstMeaningfulLine(body) ??
    `Plugin agent ${name}`;
  const toolsSegment = segments.find((segment) => segment.key === "tools");
  const tools = toolsSegment ? parseToolList(toolsSegment) : [];
  const remainingSegments = segments.filter(
    (segment) => segment.key !== "name" && segment.key !== "description" && segment.key !== "tools",
  );
  return {
    name,
    description,
    tools,
    hasToolsField: Boolean(toolsSegment),
    remainingSegments,
    body,
  };
}

function parseSegments(lines: readonly string[]): AgentFrontmatterSegment[] {
  const segments: { key: string; lines: string[]; inlineValue: string }[] = [];
  for (const line of lines) {
    if (!line.trim() || line.trim().startsWith("#")) {
      if (segments.length > 0) segments.at(-1)!.lines.push(line);
      continue;
    }
    if (/^\s/u.test(line)) {
      if (segments.length > 0) segments.at(-1)!.lines.push(line);
      continue;
    }
    const separator = line.indexOf(":");
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim();
    const inlineValue = line.slice(separator + 1).trim();
    segments.push({ key, lines: [line], inlineValue });
  }
  return segments;
}

function readScalarSegment(
  segments: readonly AgentFrontmatterSegment[],
  key: string,
): string | undefined {
  const segment = segments.find((item) => item.key === key);
  if (!segment) return undefined;
  const inline = segment.inlineValue;
  if (!inline) {
    const block = segment.lines
      .slice(1)
      .map((line) => line.trim())
      .filter(Boolean);
    const joined = block.join(" ").trim();
    return joined || undefined;
  }
  if (/^[>|][+-]?$/u.test(inline)) {
    const block = segment.lines
      .slice(1)
      .map((line) => line.trim())
      .filter(Boolean);
    return block.join(" ").trim() || undefined;
  }
  return stripQuotes(inline) || undefined;
}

function parseToolList(segment: AgentFrontmatterSegment): string[] {
  const inline = segment.inlineValue.trim();
  if (inline && !/^[>|][+-]?$/u.test(inline)) {
    const unwrapped = inline.replace(/^\[/u, "").replace(/\]$/u, "").trim();
    if (!unwrapped) return [];
    return unwrapped
      .split(",")
      .map((item) => stripQuotes(item.trim()))
      .filter((item) => item.length > 0);
  }
  const items: string[] = [];
  for (const line of segment.lines.slice(1)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("-")) {
      const value = stripQuotes(trimmed.slice(1).trim());
      if (value) items.push(value);
    }
  }
  return items;
}

function renderAgentMarkdown(parsed: ParsedAgentFile, tools: readonly string[]): string {
  const lines = [
    "---",
    `name: ${JSON.stringify(parsed.name)}`,
    `description: ${JSON.stringify(truncateScalar(parsed.description))}`,
  ];
  if (parsed.hasToolsField || tools.length > 0) {
    lines.push("tools:");
    for (const tool of tools) lines.push(`  - ${tool}`);
  }
  for (const segment of parsed.remainingSegments) {
    lines.push(...segment.lines);
  }
  lines.push("---", "", parsed.body.replace(/^\r?\n/u, "").trimEnd());
  if (!parsed.body.endsWith("\n")) lines.push("");
  return `${lines.join("\n")}\n`;
}

function truncateScalar(value: string): string {
  const collapsed = value.replace(/\s+/gu, " ").trim();
  return collapsed.length > 1024 ? `${collapsed.slice(0, 1021)}...` : collapsed;
}

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function firstMeaningfulLine(body: string): string | undefined {
  for (const line of body.split(/\r?\n/u)) {
    const cleaned = line.replace(/^#+\s*/u, "").trim();
    if (cleaned) return cleaned;
  }
  return undefined;
}

function safeFileSegment(value: string): string {
  const cleaned = value
    .trim()
    .replace(/[^A-Za-z0-9._-]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return cleaned || "agent";
}

async function pruneStaleAgents(agentsDir: string, currentFiles: ReadonlySet<string>): Promise<void> {
  let entries;
  try {
    entries = await readdir(agentsDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (currentFiles.has(entry.name.toLowerCase())) continue;
    await rm(join(agentsDir, entry.name), { recursive: true, force: true }).catch(() => undefined);
  }
}

async function readExistingForeignAgentEntries(
  manifestPath: string,
  agentsDir: string,
): Promise<Array<{ path: string }>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(manifestPath, "utf8"));
  } catch {
    return [];
  }
  const entries = asRecord(parsed)?.entries;
  if (!Array.isArray(entries)) return [];
  const managedKey = pathKey(resolve(agentsDir));
  const result: Array<{ path: string }> = [];
  for (const entry of entries) {
    const path = asRecord(entry)?.path;
    if (typeof path !== "string" || !path.trim()) continue;
    const resolvedPath = resolve(path);
    const key = pathKey(resolvedPath);
    if (key === managedKey || key.startsWith(`${managedKey}${sepForPlatform()}`)) continue;
    result.push({ path: resolvedPath });
  }
  return result;
}

function sepForPlatform(): string {
  return process.platform === "win32" ? "\\" : "/";
}

function pathKey(path: string): string {
  return process.platform === "win32" ? path.toLowerCase() : path;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

async function writeTextIfChanged(path: string, content: string): Promise<void> {
  try {
    const current = await readFile(path, "utf8");
    if (current === content) return;
  } catch {
    // Missing file.
  }
  await mkdir(dirname(path), { recursive: true });
  await atomicWritePrivateTextFile(path, content);
}
