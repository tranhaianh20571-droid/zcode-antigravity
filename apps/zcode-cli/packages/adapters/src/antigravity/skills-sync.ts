import { lstat, mkdir, readFile, readdir, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { atomicWritePrivateTextFile } from "@zcode/shared/node";
import type { CustomCommandRoot, Logger } from "@zcode/contracts";
import { createNodeCustomCommandAdapter } from "../commands/index.js";
import { scanSkillFilesUnderRoot } from "../skills/scan.js";
import {
  resolveAntigravityProfileConfigDir,
  resolveAntigravityProfileManagedDir,
} from "./profile-isolation.js";

/** Antigravity built-ins incompatible with the ZCode host (browser/CUA/guide). */
export const ANTIGRAVITY_INCOMPATIBLE_BUILTIN_SKILL_EXCLUDES = [
  "antigravity-guide",
  "learn",
  "browser",
  "browser-use",
  "computer-use",
  "computer_use",
  "cua",
  "zcode-cua",
  "migrate-workflows",
  "agy-customizations",
] as const;

export const ANTIGRAVITY_WRAPPED_SKILLS_DIRNAME = "wrapped-skills";

export interface AntigravitySkillSyncCandidate {
  readonly name: string;
  readonly description?: string;
  readonly path: string;
  readonly directory: string;
  readonly rootPath?: string;
  readonly pluginName?: string;
  readonly qualifiedName?: string;
}

export interface AntigravitySkillsSyncInput {
  readonly profileDir: string;
  readonly workingDirectory?: string;
  readonly skills: readonly AntigravitySkillSyncCandidate[];
  readonly commandRoots?: readonly CustomCommandRoot[];
  readonly logger?: Logger;
}

export interface AntigravitySkillsManifestEntry {
  readonly path: string;
  readonly include_only?: string[];
  readonly exclude?: string[];
}

export interface AntigravitySkillsSyncResult {
  readonly manifestPath: string;
  readonly entries: readonly AntigravitySkillsManifestEntry[];
  readonly excluded: readonly string[];
  readonly wrappedSkillNames: readonly string[];
}

interface ParsedFrontmatter {
  readonly name?: string;
  readonly description?: string;
  readonly raw: string;
}

interface WrappedSkill {
  readonly name: string;
  readonly slug: string;
  readonly description: string;
  readonly content: string;
}

/**
 * Generates `<profileDir>/config/skills.json` declaratively. Standard skills
 * point directly at their existing directories (no copy and no symlink);
 * frontmatter-less skills and plugin commands get lightweight managed shims.
 */
export async function syncAntigravitySkills(
  input: AntigravitySkillsSyncInput,
): Promise<AntigravitySkillsSyncResult> {
  const profileDir = resolve(input.profileDir);
  const configDir = resolveAntigravityProfileConfigDir(profileDir);
  const managedDir = resolveAntigravityProfileManagedDir(profileDir);
  const wrappedRoot = join(managedDir, ANTIGRAVITY_WRAPPED_SKILLS_DIRNAME);
  const manifestPath = join(configDir, "skills.json");
  await mkdir(configDir, { recursive: true });
  await mkdir(managedDir, { recursive: true });

  const excludedNames = new Set<string>(
    ANTIGRAVITY_INCOMPATIBLE_BUILTIN_SKILL_EXCLUDES.map((name) => name.toLowerCase()),
  );
  const wrappedSkills = new Map<string, WrappedSkill>();
  const activeSkillPaths = new Set<string>();
  const standardSkills: Array<{ candidate: AntigravitySkillSyncCandidate; rootPath?: string }> =
    [];

  for (const candidate of input.skills) {
    const name = candidate.name?.trim();
    if (!name) continue;
    if (excludedNames.has(name.toLowerCase())) continue;
    const skillPath = resolve(candidate.path);
    activeSkillPaths.add(pathKey(skillPath));
    let raw: string;
    try {
      raw = await readFile(skillPath, "utf8");
    } catch {
      continue;
    }
    const parsed = parseFrontmatter(raw);
    const standard =
      parsed !== undefined && Boolean(parsed.name?.trim()) && Boolean(parsed.description?.trim());
    if (standard) {
      standardSkills.push({ candidate: { ...candidate, name }, rootPath: candidate.rootPath });
      continue;
    }
    const body = stripFrontmatter(raw);
    const description =
      candidate.description?.trim() || firstMeaningfulLine(body) || `${name} skill`;
    addWrappedSkill(wrappedSkills, {
      name,
      slug: safeSlug(name),
      description,
      content: body,
    });
  }

  // Plugin commands become managed SKILL.md shims because Antigravity only
  // recognizes files named SKILL.md; they also stay expandable via ZCode `/cmd`.
  if (input.commandRoots && input.commandRoots.length > 0) {
    const adapter = createNodeCustomCommandAdapter();
    const workingDirectory = resolve(input.workingDirectory ?? process.cwd());
    let outcome;
    try {
      outcome = await adapter.discoverCommands({
        roots: [...input.commandRoots],
        workingDirectory,
      });
    } catch (error) {
      input.logger?.warn("Antigravity plugin command discovery failed", {
        errorMessage: error instanceof Error ? error.message : String(error),
        module: "adapters.antigravity",
      });
      outcome = undefined;
    }
    for (const command of outcome?.commands ?? []) {
      if (excludedNames.has(command.name.toLowerCase())) continue;
      let body: string;
      try {
        body = (
          await adapter.loadCommand({
            name: command.name,
            roots: [...input.commandRoots],
            workingDirectory,
          })
        ).content;
      } catch {
        continue;
      }
      const description =
        command.description?.trim() || firstMeaningfulLine(body) || `${command.name} command`;
      addWrappedSkill(wrappedSkills, {
        name: command.name,
        slug: safeSlug(command.name),
        description,
        content: body,
      });
    }
  }

  const wrappedNames: string[] = [];
  const currentWrapperSlugs = new Set<string>();
  for (const wrapped of wrappedSkills.values()) {
    currentWrapperSlugs.add(wrapped.slug);
    wrappedNames.push(wrapped.name);
    const skillDir = join(wrappedRoot, wrapped.slug);
    await mkdir(skillDir, { recursive: true });
    const content = renderWrappedSkill(wrapped);
    await writeTextIfChanged(join(skillDir, "SKILL.md"), content);
  }
  await pruneWrappedSkills(wrappedRoot, currentWrapperSlugs);

  const entries: AntigravitySkillsManifestEntry[] = [];
  const seenEntryKeys = new Set<string>();
  const addEntry = (path: string) => {
    const resolvedPath = resolve(path);
    const key = pathKey(resolvedPath);
    if (seenEntryKeys.has(key)) return;
    seenEntryKeys.add(key);
    entries.push({ path: resolvedPath });
  };

  // Prefer a root-level entry when every skill the root contains is active;
  // otherwise fall back to individual skill directories so disabled skills in
  // the same root can never leak back through Antigravity's scanner.
  const grouped = new Map<string, { rootPath: string; items: AntigravitySkillSyncCandidate[] }>();
  for (const item of standardSkills) {
    const rootPath = item.rootPath ? resolve(item.rootPath) : undefined;
    if (!rootPath) {
      addEntry(item.candidate.directory);
      continue;
    }
    const key = pathKey(rootPath);
    const existing = grouped.get(key);
    if (existing) existing.items.push(item.candidate);
    else grouped.set(key, { rootPath, items: [item.candidate] });
  }
  for (const group of grouped.values()) {
    const rootSafe = await isRootSafeForActiveSkills(group.rootPath, activeSkillPaths);
    if (rootSafe) {
      addEntry(group.rootPath);
    } else {
      for (const item of group.items) addEntry(item.directory);
    }
  }

  if (wrappedSkills.size > 0) addEntry(wrappedRoot);

  const manifest = {
    exclude: [...ANTIGRAVITY_INCOMPATIBLE_BUILTIN_SKILL_EXCLUDES],
    entries,
  };
  await writeTextIfChanged(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  return {
    manifestPath,
    entries,
    excluded: ANTIGRAVITY_INCOMPATIBLE_BUILTIN_SKILL_EXCLUDES,
    wrappedSkillNames: wrappedNames,
  };
}

function addWrappedSkill(map: Map<string, WrappedSkill>, wrapped: WrappedSkill): void {
  const baseSlug = wrapped.slug || "skill";
  let slug = baseSlug;
  let suffix = 2;
  while ([...map.values()].some((item) => item.slug === slug && item.name !== wrapped.name)) {
    slug = `${baseSlug}-${suffix++}`;
  }
  const existing = map.get(wrapped.name);
  if (existing) {
    map.set(wrapped.name, { ...wrapped, slug: existing.slug });
    return;
  }
  map.set(wrapped.name, { ...wrapped, slug });
}

async function isRootSafeForActiveSkills(
  rootPath: string,
  activeSkillPaths: ReadonlySet<string>,
): Promise<boolean> {
  try {
    const info = await lstat(rootPath);
    if (!info.isDirectory()) return false;
    const files = await scanSkillFilesUnderRoot(rootPath);
    if (files.length === 0) return false;
    return files.every((file) => activeSkillPaths.has(pathKey(resolve(file))));
  } catch {
    return false;
  }
}

async function pruneWrappedSkills(
  wrappedRoot: string,
  currentSlugs: ReadonlySet<string>,
): Promise<void> {
  let entries;
  try {
    entries = await readdir(wrappedRoot, { withFileTypes: true });
  } catch {
    return;
  }
  if (currentSlugs.size === 0 && entries.length > 0) {
    await rm(wrappedRoot, { recursive: true, force: true }).catch(() => undefined);
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory() && currentSlugs.has(entry.name)) continue;
    await rm(join(wrappedRoot, entry.name), { recursive: true, force: true }).catch(
      () => undefined,
    );
  }
}

function renderWrappedSkill(wrapped: WrappedSkill): string {
  const frontmatter = [
    "---",
    `name: ${JSON.stringify(wrapped.name)}`,
    `description: ${JSON.stringify(truncateDescription(wrapped.description))}`,
    "---",
    "",
  ].join("\n");
  const body = wrapped.content.trim();
  return `${frontmatter}${body}${body ? "\n" : ""}`;
}

function truncateDescription(description: string): string {
  const collapsed = description.replace(/\s+/gu, " ").trim();
  return collapsed.length > 1024 ? `${collapsed.slice(0, 1021)}...` : collapsed;
}

function firstMeaningfulLine(body: string): string | undefined {
  for (const line of body.split(/\r?\n/u)) {
    const cleaned = line
      .replace(/^#+\s*/u, "")
      .replace(/^[-*]\s*/u, "")
      .trim();
    if (cleaned) return cleaned;
  }
  return undefined;
}

function safeSlug(value: string): string {
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return slug || basename(value) || "skill";
}

function parseFrontmatter(content: string): ParsedFrontmatter | undefined {
  const normalized = content.replace(/^\uFEFF/u, "");
  const lines = normalized.split(/\r?\n/u);
  if (lines[0]?.trim() !== "---") return undefined;
  const endIndex = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (endIndex <= 0) return undefined;
  const rawLines = lines.slice(1, endIndex);
  const values = parseTopLevelScalars(rawLines);
  return {
    name: values.name,
    description: values.description,
    raw: rawLines.join("\n"),
  };
}

function parseTopLevelScalars(lines: readonly string[]): Record<string, string> {
  const values: Record<string, string> = {};
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (!line.trim() || line.trim().startsWith("#") || /^\s/u.test(line)) continue;
    const separator = line.indexOf(":");
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();
    const blockStyle = /^[>|][+-]?$/u.test(value);
    if (blockStyle) {
      const block: string[] = [];
      let cursor = index + 1;
      while (cursor < lines.length) {
        const next = lines[cursor] ?? "";
        if (next.trim() && !/^\s/u.test(next)) break;
        block.push(next.trim());
        cursor += 1;
      }
      values[key] = block.join(" ").trim();
      index = cursor - 1;
    } else {
      values[key] = stripQuotes(value);
    }
  }
  return values;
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

function stripFrontmatter(content: string): string {
  const normalized = content.replace(/^\uFEFF/u, "");
  const lines = normalized.split(/\r?\n/u);
  if (lines[0]?.trim() !== "---") return normalized;
  const endIndex = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (endIndex <= 0) return normalized;
  return lines.slice(endIndex + 1).join("\n");
}

async function writeTextIfChanged(path: string, content: string): Promise<void> {
  try {
    const current = await readFile(path, "utf8");
    if (current === content) return;
  } catch {
    // Missing file writes below.
  }
  await mkdir(dirname(path), { recursive: true });
  await atomicWritePrivateTextFile(path, content);
}

function pathKey(path: string): string {
  return process.platform === "win32" ? path.toLowerCase() : path;
}
