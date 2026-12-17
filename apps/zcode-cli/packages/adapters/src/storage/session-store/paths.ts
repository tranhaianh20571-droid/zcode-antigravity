import { homedir } from "node:os";
import { join } from "node:path";

function readEnvRoot(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const value = env[key]?.trim();
  return value && value.length > 0 ? value : undefined;
}

/**
 * Resolve the `.zcode` data root injected by Desktop/Host or standalone CLI overrides.
 * Precedence: ZCODE_HOME > ZCODE_STORAGE_DIR > ZCODE_DATA_BASE_DIR/.zcode > ~/.zcode.
 * OS HOME/USERPROFILE remains untouched so Git/SSH keep reading the real user home.
 */
export function resolveZCodeRootDir(
  env: NodeJS.ProcessEnv = process.env,
  fallbackHomeDir: string = homedir(),
): string {
  const zcodeHome = readEnvRoot(env, "ZCODE_HOME");
  if (zcodeHome) return zcodeHome;
  const storageDir = readEnvRoot(env, "ZCODE_STORAGE_DIR");
  if (storageDir) return storageDir;
  const dataBaseDir = readEnvRoot(env, "ZCODE_DATA_BASE_DIR");
  if (dataBaseDir) return join(dataBaseDir, ".zcode");
  return join(fallbackHomeDir, ".zcode");
}

export function getDefaultSessionDbPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveZCodeRootDir(env), "cli", "db", "db.sqlite");
}
