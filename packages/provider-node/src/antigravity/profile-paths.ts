import { createHash } from "node:crypto";
import { join } from "node:path";
import type { AntigravityProfileAuthMethod } from "@zcode/provider";

export const ANTIGRAVITY_DEFAULT_SSH_CONNECTION = "127.0.0.1 0 127.0.0.1 0";

/**
 * Assigns each Antigravity account a profile directory isolated by the lowercase
 * SHA-256 digest of its logical profile id. Hashing prevents case-only ids from
 * colliding on case-insensitive filesystems (macOS / Windows).
 */
export function resolveAntigravityProfileDir(zcodeHome: string, profileId: string): string {
  const home = zcodeHome.trim();
  if (!home) throw new Error("Antigravity ZCode Home 不能为空");
  const id = profileId.trim();
  if (!id) throw new Error("Antigravity profileId 不能为空");
  const digest = createHash("sha256").update(id, "utf8").digest("hex");
  return join(home, "v2", "antigravity", "profiles", digest);
}

export function resolveAntigravityManagedRoot(zcodeHome: string): string {
  const home = zcodeHome.trim();
  if (!home) throw new Error("Antigravity ZCode Home 不能为空");
  return join(home, "v2", "antigravity");
}

export function resolveAntigravityManagedBinDir(zcodeHome: string): string {
  return join(resolveAntigravityManagedRoot(zcodeHome), "bin");
}

export function resolveAntigravityProfileAcpDir(profileDir: string): string {
  return join(profileDir, "antigravity-acp");
}

export function resolveAntigravityProfileSettingsPath(profileDir: string): string {
  return join(resolveAntigravityProfileAcpDir(profileDir), "settings.json");
}

export function resolveAntigravityProfileLogFile(profileDir: string): string {
  return join(resolveAntigravityProfileAcpDir(profileDir), "acp.log");
}

export function buildAntigravityAcpArgs(
  profileDir: string,
  logFile: string,
  extraArgs: readonly string[] = [],
): string[] {
  return [
    "acp",
    "--gemini-dir",
    profileDir,
    "--app-data-dir",
    "antigravity-acp",
    "--log-file",
    logFile,
    ...extraArgs,
  ];
}

const SCRUBBED_ENV_PREFIXES = [
  "GOOGLE_",
  "GEMINI_",
  "VERTEX_",
  "CLOUDSDK_",
  "CLOUD_SDK_",
  "GCLOUD_",
  "CHROME_",
  "CHROMIUM_",
  "ANTIGRAVITY_",
  "AGY_",
] as const;

const SCRUBBED_ENV_EXACT = new Set(["BROWSER"]);

export interface AntigravityEnvironmentOptions {
  readonly authMethod?: AntigravityProfileAuthMethod;
  /**
   * Explicit keys managed by the runtime/host (for example an ephemeral
   * GEMINI_API_KEY or GOOGLE_API_KEY). They are injected after scrubbing so
   * host credential variables can never leak into the child process.
   */
  readonly managedEnv?: Readonly<Record<string, string | undefined>>;
}

export function isScrubbedAntigravityEnvKey(
  key: string,
  managedKeys?: ReadonlySet<string>,
): boolean {
  const upper = key.toUpperCase();
  if (managedKeys?.has(upper)) return false;
  if (SCRUBBED_ENV_EXACT.has(upper)) return true;
  return SCRUBBED_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

/**
 * Builds a scrubbed environment for spawning `agy`: every host Google /
 * Gemini / Vertex / Cloud SDK / Browser / Antigravity / AGY variable is
 * stripped and only explicitly managed keys are injected afterwards.
 */
export function buildScrubbedAntigravityEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  options: AntigravityEnvironmentOptions = {},
): Record<string, string> {
  const managedEnv = options.managedEnv ?? {};
  const managedKeys = new Set(Object.keys(managedEnv).map((key) => key.toUpperCase()));
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (isScrubbedAntigravityEnvKey(key, managedKeys)) continue;
    env[key] = value;
  }
  for (const [key, value] of Object.entries(managedEnv)) {
    if (value === undefined) continue;
    env[key] = value;
  }
  env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
  if (options.authMethod === "oauth-personal") {
    env.AGY_ACP_FORCE_FILE_STORAGE = "1";
    env.SSH_CONNECTION =
      findEnvValue(baseEnv, "SSH_CONNECTION") || ANTIGRAVITY_DEFAULT_SSH_CONNECTION;
  }
  return env;
}

function findEnvValue(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined {
  const direct = env[name];
  if (typeof direct === "string" && direct.trim()) return direct;
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper && typeof value === "string" && value.trim()) return value;
  }
  return undefined;
}
