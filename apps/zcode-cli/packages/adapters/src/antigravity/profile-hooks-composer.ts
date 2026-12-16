import { readFile } from "node:fs/promises";
import { atomicWritePrivateTextFile } from "@zcode/shared/node";
import { resolveAntigravityProfileHooksPath } from "./profile-isolation.js";

export type AntigravityHookGroup = Record<string, unknown>;
export type AntigravityHookGroups = Record<string, AntigravityHookGroup>;

export class AntigravityProfileHooksComposerError extends Error {
  readonly code = "ANTIGRAVITY_PROFILE_HOOKS_COMPOSER_ERROR";

  constructor(message: string) {
    super(message);
    this.name = "AntigravityProfileHooksComposerError";
  }
}

export interface AntigravityProfileHooksComposerOptions {
  readonly profileDir: string;
}

const hooksMutationTails = new Map<string, Promise<void>>();

/**
 * Named-group manager for the profile-global Antigravity
 * `<profileDir>/config/hooks.json`.
 *
 * Each top-level key in Antigravity's hooks file is an independent named hook
 * group. Mutations are read-modify-write operations serialized per file, so
 * updating or removing one group never overwrites sibling groups registered by
 * the built-in guardrail, the ZCode hook bridge, native plugin hooks, or
 * claude-mem.
 */
export class AntigravityProfileHooksComposer {
  readonly profileDir: string;
  readonly hooksPath: string;

  constructor(profileDirOrOptions: string | AntigravityProfileHooksComposerOptions) {
    this.profileDir =
      typeof profileDirOrOptions === "string"
        ? profileDirOrOptions
        : profileDirOrOptions.profileDir;
    this.hooksPath = resolveAntigravityProfileHooksPath(this.profileDir);
  }

  async readGroups(): Promise<AntigravityHookGroups> {
    return await readAntigravityProfileHooksGroups(this.hooksPath);
  }

  async getGroup(groupName: string): Promise<AntigravityHookGroup | undefined> {
    assertValidGroupName(groupName);
    const groups = await this.readGroups();
    return groups[groupName];
  }

  async setGroup(groupName: string, group: AntigravityHookGroup): Promise<void> {
    assertValidGroupName(groupName);
    const validatedGroup = assertHookGroupObject(groupName, group);
    await enqueueHooksMutation(this.hooksPath, async () => {
      const groups = await readAntigravityProfileHooksGroups(this.hooksPath);
      await writeAntigravityProfileHooksGroups(this.hooksPath, {
        ...groups,
        [groupName]: validatedGroup,
      });
    });
  }

  async updateGroup(
    groupName: string,
    updater: (current: AntigravityHookGroup | undefined) => AntigravityHookGroup,
  ): Promise<AntigravityHookGroup> {
    assertValidGroupName(groupName);
    return await enqueueHooksMutation(this.hooksPath, async () => {
      const groups = await readAntigravityProfileHooksGroups(this.hooksPath);
      const nextGroup = assertHookGroupObject(groupName, updater(groups[groupName]));
      await writeAntigravityProfileHooksGroups(this.hooksPath, {
        ...groups,
        [groupName]: nextGroup,
      });
      return nextGroup;
    });
  }

  async removeGroup(groupName: string): Promise<boolean> {
    assertValidGroupName(groupName);
    return await enqueueHooksMutation(this.hooksPath, async () => {
      const groups = await readAntigravityProfileHooksGroups(this.hooksPath);
      if (!(groupName in groups)) return false;
      const nextGroups = { ...groups };
      delete nextGroups[groupName];
      await writeAntigravityProfileHooksGroups(this.hooksPath, nextGroups);
      return true;
    });
  }
}

export async function readAntigravityProfileHooksGroups(
  hooksPath: string,
): Promise<AntigravityHookGroups> {
  let text: string;
  try {
    text = await readFile(hooksPath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return {};
    throw error;
  }
  if (!text.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new AntigravityProfileHooksComposerError(
      `Antigravity profile hooks "${hooksPath}" is not valid JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new AntigravityProfileHooksComposerError(
      `Antigravity profile hooks "${hooksPath}" must contain a JSON object of named groups.`,
    );
  }
  const groups: AntigravityHookGroups = {};
  for (const [groupName, group] of Object.entries(parsed as Record<string, unknown>)) {
    const record = asRecord(group);
    if (!record) {
      throw new AntigravityProfileHooksComposerError(
        `Antigravity profile hooks group "${groupName}" in "${hooksPath}" must be a JSON object.`,
      );
    }
    groups[groupName] = record;
  }
  return groups;
}

export async function writeAntigravityProfileHooksGroups(
  hooksPath: string,
  groups: AntigravityHookGroups,
): Promise<void> {
  await atomicWritePrivateTextFile(hooksPath, `${JSON.stringify(groups, null, 2)}\n`);
}

export function createAntigravityProfileHooksComposer(
  profileDir: string,
): AntigravityProfileHooksComposer {
  return new AntigravityProfileHooksComposer(profileDir);
}

function assertValidGroupName(groupName: string): void {
  const trimmed = groupName.trim();
  if (!trimmed || trimmed !== groupName) {
    throw new AntigravityProfileHooksComposerError(
      `Antigravity hook group name "${groupName}" must be a non-empty string without surrounding whitespace.`,
    );
  }
}

function assertHookGroupObject(groupName: string, group: unknown): AntigravityHookGroup {
  const record = asRecord(group);
  if (!record) {
    throw new AntigravityProfileHooksComposerError(
      `Antigravity hook group "${groupName}" must be a JSON object.`,
    );
  }
  return record;
}

async function enqueueHooksMutation<T>(hooksPath: string, operation: () => Promise<T>): Promise<T> {
  const key = process.platform === "win32" ? hooksPath.toLowerCase() : hooksPath;
  const previous = hooksMutationTails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  hooksMutationTails.set(key, current);
  await previous.catch(() => undefined);
  try {
    return await operation();
  } finally {
    release();
    if (hooksMutationTails.get(key) === current) hooksMutationTails.delete(key);
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
