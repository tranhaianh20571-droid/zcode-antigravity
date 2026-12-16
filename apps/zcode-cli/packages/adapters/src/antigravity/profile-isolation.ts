import { lstat, mkdir, readdir, readlink, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

export const ANTIGRAVITY_PROFILE_CONFIG_DIRNAME = "config";
export const ANTIGRAVITY_PROFILE_ACP_DIRNAME = "antigravity-acp";
export const ANTIGRAVITY_PROFILE_MANAGED_DIRNAME = "zcode-managed";
export const ANTIGRAVITY_PROFILE_SETTINGS_FILENAME = "settings.json";
export const ANTIGRAVITY_PROFILE_HOOKS_FILENAME = "hooks.json";

export class AntigravityProfileIsolationError extends Error {
  readonly code = "ANTIGRAVITY_PROFILE_ISOLATION_ERROR";

  constructor(message: string) {
    super(message);
    this.name = "AntigravityProfileIsolationError";
  }
}

export interface AntigravityProfileEnvironmentOptions {
  readonly profileDir: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
  readonly hostGeminiDirs?: readonly string[];
}

export interface AntigravityPreparedProfileEnvironment {
  readonly profileDir: string;
  readonly configDir: string;
  readonly acpDir: string;
  readonly managedDir: string;
  readonly settingsPath: string;
  readonly hooksPath: string;
  readonly hostGeminiDirsChecked: readonly string[];
  readonly symlinkCheck: "verified";
}

export function resolveAntigravityProfileConfigDir(profileDir: string): string {
  return join(resolve(profileDir), ANTIGRAVITY_PROFILE_CONFIG_DIRNAME);
}

export function resolveAntigravityProfileAcpDataDir(profileDir: string): string {
  return join(resolve(profileDir), ANTIGRAVITY_PROFILE_ACP_DIRNAME);
}

export function resolveAntigravityProfileManagedDir(profileDir: string): string {
  return join(resolve(profileDir), ANTIGRAVITY_PROFILE_MANAGED_DIRNAME);
}

export function resolveAntigravityProfileSettingsPath(profileDir: string): string {
  return join(resolve(profileDir), ANTIGRAVITY_PROFILE_SETTINGS_FILENAME);
}

export function resolveAntigravityProfileHooksPath(profileDir: string): string {
  return join(resolveAntigravityProfileConfigDir(profileDir), ANTIGRAVITY_PROFILE_HOOKS_FILENAME);
}

/**
 * Resolves every plausible host Antigravity root (`~/.gemini` / `~/.gemini/config`)
 * so the profile can be checked against host configuration leakage on Windows,
 * macOS and Linux.
 */
export function resolveHostAntigravityGeminiDirs(
  options: Pick<AntigravityProfileEnvironmentOptions, "env" | "homeDir" | "hostGeminiDirs"> = {},
): string[] {
  if (options.hostGeminiDirs && options.hostGeminiDirs.length > 0) {
    return dedupePaths(options.hostGeminiDirs.map((dir) => resolve(dir)));
  }
  const env = options.env ?? process.env;
  const homes: string[] = [];
  const addHome = (value: string | undefined) => {
    const trimmed = value?.trim();
    if (trimmed) homes.push(resolve(trimmed));
  };
  if (options.homeDir) addHome(options.homeDir);
  addHome(env.HOME);
  addHome(env.USERPROFILE);
  addHome(env.HOMEDRIVE && env.HOMEPATH ? join(env.HOMEDRIVE, env.HOMEPATH) : undefined);
  addHome(homedir());
  const roots: string[] = [];
  for (const home of dedupePaths(homes)) {
    const geminiRoot = join(home, ".gemini");
    roots.push(geminiRoot, join(geminiRoot, "config"));
  }
  return dedupePaths(roots);
}

/**
 * Prepares a ZCode-managed Antigravity profile directory as a physically
 * self-contained environment. It never symlinks or copies anything from the
 * host user's `~/.gemini/config/` (MCP servers, plugins, rules, hooks, skills).
 */
export async function prepareAntigravityProfileEnvironment(
  options: AntigravityProfileEnvironmentOptions,
): Promise<AntigravityPreparedProfileEnvironment> {
  const profileDir = resolve(options.profileDir);
  const hostGeminiDirs = resolveHostAntigravityGeminiDirs(options);
  const hostGeminiCanonicalDirs = await resolveExistingCanonicalPaths(hostGeminiDirs);

  await assertProfileRootIsIsolated(profileDir, hostGeminiDirs, hostGeminiCanonicalDirs);

  const configDir = resolveAntigravityProfileConfigDir(profileDir);
  const acpDir = resolveAntigravityProfileAcpDataDir(profileDir);
  const managedDir = resolveAntigravityProfileManagedDir(profileDir);
  await mkdir(profileDir, { recursive: true });
  await Promise.all([
    mkdir(configDir, { recursive: true }),
    mkdir(acpDir, { recursive: true }),
    mkdir(managedDir, { recursive: true }),
  ]);

  const canonicalProfileDir = await realpath(profileDir);
  await assertNoEscapingSymlinks({
    canonicalProfileDir,
    hostGeminiCanonicalDirs,
    profileDir,
  });

  return {
    profileDir,
    configDir,
    acpDir,
    managedDir,
    settingsPath: resolveAntigravityProfileSettingsPath(profileDir),
    hooksPath: resolveAntigravityProfileHooksPath(profileDir),
    hostGeminiDirsChecked: hostGeminiDirs,
    symlinkCheck: "verified",
  };
}

async function assertProfileRootIsIsolated(
  profileDir: string,
  hostGeminiDirs: readonly string[],
  hostGeminiCanonicalDirs: readonly string[],
): Promise<void> {
  for (const hostDir of [...hostGeminiDirs, ...hostGeminiCanonicalDirs]) {
    if (isPathInside(hostDir, profileDir)) {
      throw new AntigravityProfileIsolationError(
        `Antigravity profile directory "${profileDir}" must not live inside the host Antigravity config "${hostDir}".`,
      );
    }
  }
  try {
    const info = await lstat(profileDir);
    if (info.isSymbolicLink()) {
      const target = resolveExistingPath(await readlink(profileDir), profileDir);
      const canonicalTarget = await resolveExistingCanonicalPath(target);
      for (const hostDir of [...hostGeminiDirs, ...hostGeminiCanonicalDirs]) {
        if (isPathInside(hostDir, target) || isPathInside(hostDir, canonicalTarget)) {
          throw new AntigravityProfileIsolationError(
            `Antigravity profile directory "${profileDir}" symlinks into host Antigravity config "${hostDir}".`,
          );
        }
      }
    }
  } catch (error) {
    if (error instanceof AntigravityProfileIsolationError) throw error;
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== "ENOENT") throw error;
  }
}

async function assertNoEscapingSymlinks(input: {
  readonly profileDir: string;
  readonly canonicalProfileDir: string;
  readonly hostGeminiCanonicalDirs: readonly string[];
}): Promise<void> {
  const queue = [input.profileDir];
  while (queue.length > 0) {
    const directory = queue.shift()!;
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") continue;
      throw error;
    }
    for (const entry of entries) {
      const entryPath = join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        const target = resolveExistingPath(await readlink(entryPath), directory);
        const canonicalTarget = await resolveExistingCanonicalPath(target);
        for (const hostDir of input.hostGeminiCanonicalDirs) {
          if (isPathInside(hostDir, target) || isPathInside(hostDir, canonicalTarget)) {
            throw new AntigravityProfileIsolationError(
              `Antigravity profile symlink "${entryPath}" escapes into host Antigravity config "${hostDir}".`,
            );
          }
        }
        if (
          !isPathInside(input.profileDir, target) &&
          !isPathInside(input.canonicalProfileDir, target) &&
          !isPathInside(input.profileDir, canonicalTarget) &&
          !isPathInside(input.canonicalProfileDir, canonicalTarget)
        ) {
          throw new AntigravityProfileIsolationError(
            `Antigravity profile symlink "${entryPath}" escapes the managed profile directory.`,
          );
        }
        continue;
      }
      if (entry.isDirectory()) queue.push(entryPath);
    }
  }
}

function resolveExistingPath(target: string, baseDir: string): string {
  return isAbsolute(target) ? resolve(target) : resolve(baseDir, target);
}

async function resolveExistingCanonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

async function resolveExistingCanonicalPaths(paths: readonly string[]): Promise<string[]> {
  return dedupePaths(await Promise.all(paths.map((path) => resolveExistingCanonicalPath(path))));
}

function dedupePaths(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const path of paths) {
    const key = process.platform === "win32" ? path.toLowerCase() : path;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(path);
  }
  return result;
}

function isPathInside(parent: string, child: string): boolean {
  const normalizedParent = resolve(parent);
  const normalizedChild = resolve(child);
  const comparableParent =
    process.platform === "win32" ? normalizedParent.toLowerCase() : normalizedParent;
  const comparableChild =
    process.platform === "win32" ? normalizedChild.toLowerCase() : normalizedChild;
  const relativePath = relative(comparableParent, comparableChild);
  return relativePath === "" || (!relativePath.startsWith("..") && !isAbsolute(relativePath));
}
