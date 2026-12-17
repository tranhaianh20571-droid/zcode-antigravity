import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setDataBaseDir } from "@zcode/services/node";
import { ZCODE_CREDENTIALS_FILE_ENV } from "@zcode/shared/credential-security";

export const ZCODE_DATA_BASE_DIR_ENV = "ZCODE_DATA_BASE_DIR";
export const ZCODE_DESKTOP_HOME_DIR_ENV = "ZCODE_DESKTOP_HOME_DIR";
export const ZCODE_DESKTOP_USER_DATA_DIR_ENV = "ZCODE_DESKTOP_USER_DATA_DIR";
export const ZCODE_DESKTOP_USE_ELECTRON_DEFAULT_USER_DATA_ENV =
  "ZCODE_DESKTOP_USE_ELECTRON_DEFAULT_USER_DATA";
export const ZCODE_HOME_ENV = "ZCODE_HOME";
export const ZCODE_STORAGE_DIR_ENV = "ZCODE_STORAGE_DIR";

export const ZENO_PORTABLE_DATA_DIR_NAME = "data";
export const ZENO_ELECTRON_DATA_DIR_NAME = "electron";
export const ZENO_HOME_DIR_NAME = ".zeno";
export const ZENO_DEV_HOME_DIR_NAME = ".zeno-dev";
export const ZENO_APP_DATA_NAME = "Zeno";
export const ZENO_DEV_APP_DATA_NAME = "Zeno Dev";

export type DesktopDataPathSource =
  | "env-override"
  | "portable"
  | "readonly-fallback"
  | "development";

export interface DesktopDataPathResolution {
  dataBaseDir: string;
  zcodeHomeDir: string;
  /** Electron userData 目录；`null` 表示显式要求保留 Chromedriver/Electron 默认目录。 */
  userData: string | null;
  sessionData: string | null;
  source: DesktopDataPathSource;
}

export interface DesktopDataPathResolutionOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform | string;
  isPackaged?: boolean;
  execPath?: string;
  realHomeDir?: string;
  appDataDir?: string;
  applicationName?: string;
  /** 仅供测试注入可写探针；默认实际创建目录并写入/删除临时文件。 */
  canWritePortableDataDir?: (candidate: string) => boolean;
}

export interface DesktopBootstrapAppRuntime {
  isPackaged?: boolean;
  getPath?: (name: "appData") => string;
}

export interface ApplyEarlyDataBaseDirBootstrapOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform | string;
  isPackaged?: boolean;
  execPath?: string;
  realHomeDir?: string;
  appDataDir?: string;
  applicationName?: string;
  canWritePortableDataDir?: (candidate: string) => boolean;
  appRuntime?: DesktopBootstrapAppRuntime;
}

let appliedDataPathResolution: DesktopDataPathResolution | null = null;

function readTrimmedEnv(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const value = env[key]?.trim();
  return value && value.length > 0 ? value : undefined;
}

function isTruthyEnvFlag(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

function resolveDefaultAppDataDir(
  platform: NodeJS.Platform | string,
  env: NodeJS.ProcessEnv,
  realHomeDir: string,
): string {
  if (platform === "win32") {
    return readTrimmedEnv(env, "APPDATA") ?? join(realHomeDir, "AppData", "Roaming");
  }
  if (platform === "darwin") {
    return join(realHomeDir, "Library", "Application Support");
  }
  return readTrimmedEnv(env, "XDG_CONFIG_HOME") ?? join(realHomeDir, ".config");
}

function resolvePortableDataDirCandidate(options: {
  platform: NodeJS.Platform | string;
  execPath: string;
}): string | null {
  if (options.platform === "darwin") {
    // macOS 打包产物位于 .app/Contents/MacOS 内，目录随 .app 只读/可替换，直接走用户目录回退。
    return null;
  }
  if (options.platform !== "win32" && options.platform !== "linux") {
    return null;
  }
  return join(dirname(options.execPath), ZENO_PORTABLE_DATA_DIR_NAME);
}

/** 创建目录并写入/删除临时探针文件，确认目标数据根真实可写。 */
export function isPortableDataDirWritable(candidate: string): boolean {
  let probePath: string | null = null;
  try {
    mkdirSync(candidate, { recursive: true });
    probePath = join(
      candidate,
      `.zeno-write-probe-${process.pid}-${Date.now()}-${randomUUID()}`,
    );
    writeFileSync(probePath, "zeno", { encoding: "utf8", flag: "wx" });
    unlinkSync(probePath);
    probePath = null;
    return true;
  } catch {
    return false;
  } finally {
    if (probePath) {
      try {
        unlinkSync(probePath);
      } catch {
        // 探针清理失败不应覆盖不可写结论。
      }
    }
  }
}

export function resolveDesktopDataPaths(
  options: DesktopDataPathResolutionOptions = {},
): DesktopDataPathResolution {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const isPackaged = options.isPackaged === true;
  const realHomeDir = options.realHomeDir ?? homedir();
  const appDataDir =
    options.appDataDir ?? resolveDefaultAppDataDir(platform, env, realHomeDir);
  const applicationName =
    options.applicationName ??
    (isPackaged ? ZENO_APP_DATA_NAME : ZENO_DEV_APP_DATA_NAME);
  const explicitDataBaseDir = readTrimmedEnv(env, ZCODE_DATA_BASE_DIR_ENV);
  const explicitDesktopHomeDir = readTrimmedEnv(env, ZCODE_DESKTOP_HOME_DIR_ENV);
  const explicitUserDataDir = readTrimmedEnv(env, ZCODE_DESKTOP_USER_DATA_DIR_ENV);
  const useElectronDefaultUserData = isTruthyEnvFlag(
    env[ZCODE_DESKTOP_USE_ELECTRON_DEFAULT_USER_DATA_ENV],
  );

  let defaultBaseDir: string;
  let defaultSource: Exclude<DesktopDataPathSource, "env-override">;
  if (!isPackaged) {
    defaultBaseDir = join(realHomeDir, ZENO_DEV_HOME_DIR_NAME);
    defaultSource = "development";
  } else {
    const portableCandidate = resolvePortableDataDirCandidate({
      platform,
      execPath: options.execPath ?? process.execPath,
    });
    const canWritePortableDataDir =
      options.canWritePortableDataDir ?? isPortableDataDirWritable;
    if (portableCandidate && canWritePortableDataDir(portableCandidate)) {
      defaultBaseDir = portableCandidate;
      defaultSource = "portable";
    } else {
      defaultBaseDir = join(realHomeDir, ZENO_HOME_DIR_NAME);
      defaultSource = "readonly-fallback";
    }
  }

  const explicitBaseDir = explicitDataBaseDir ?? explicitDesktopHomeDir;
  const dataBaseDir = explicitBaseDir ?? defaultBaseDir;
  const source: DesktopDataPathSource =
    explicitBaseDir !== undefined ? "env-override" : defaultSource;

  let userData: string | null;
  if (useElectronDefaultUserData) {
    userData = null;
  } else if (explicitUserDataDir) {
    userData = explicitUserDataDir;
  } else if (source === "portable") {
    userData = join(dataBaseDir, ZENO_ELECTRON_DATA_DIR_NAME);
  } else {
    userData = join(appDataDir, applicationName);
  }

  return {
    dataBaseDir,
    zcodeHomeDir: join(dataBaseDir, ".zcode"),
    userData,
    sessionData: userData ? join(userData, "session") : null,
    source,
  };
}

export function resolveBootstrapSettingsFile(
  baseDir: string = readTrimmedEnv(process.env, ZCODE_DESKTOP_HOME_DIR_ENV) ?? resolveResolvedDataBaseDir(),
): string {
  return join(baseDir, ".zcode", "v2", "setting.json");
}

export function extractBootstrapDataBaseDir(rawValue: unknown): string | null {
  if (!rawValue || typeof rawValue !== "object") {
    return null;
  }

  const dataBaseDir = (rawValue as { dataBaseDir?: unknown }).dataBaseDir;
  if (typeof dataBaseDir !== "string") {
    return null;
  }

  const trimmed = dataBaseDir.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readBootstrapDataBaseDirFromDisk(settingsFile: string): string | null {
  if (!existsSync(settingsFile)) {
    return null;
  }

  try {
    const raw = readFileSync(settingsFile, "utf-8");
    return extractBootstrapDataBaseDir(JSON.parse(raw));
  } catch {
    return null;
  }
}

/**
 * 当前进程已解析的数据根；Main 的早期 bootstrap 是所有桌面路径的唯一 owner，
 * runtime env / settings / locale / hardware acceleration bootstrap 只读这一结果。
 */
export function getResolvedDesktopDataPaths(): DesktopDataPathResolution | null {
  return appliedDataPathResolution;
}

export function resolveResolvedDataBaseDir(env: NodeJS.ProcessEnv = process.env): string {
  const applied = appliedDataPathResolution?.dataBaseDir;
  if (applied) return applied;
  const explicit = readTrimmedEnv(env, ZCODE_DATA_BASE_DIR_ENV) ??
    readTrimmedEnv(env, ZCODE_DESKTOP_HOME_DIR_ENV);
  return explicit ?? homedir();
}

export function applyEarlyDataBaseDirBootstrap(
  options: ApplyEarlyDataBaseDirBootstrapOptions = {},
): string | null {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const realHomeDir = options.realHomeDir ?? homedir();
  const appRuntime = options.appRuntime;
  const isPackaged = appRuntime?.isPackaged ?? options.isPackaged ?? false;
  let appDataDir = options.appDataDir;
  if (!appDataDir && appRuntime?.getPath) {
    try {
      appDataDir = appRuntime.getPath("appData");
    } catch {
      appDataDir = undefined;
    }
  }
  appDataDir ??= resolveDefaultAppDataDir(platform, env, realHomeDir);

  // Bug 原因（评审 CR-01）：ZCODE_CREDENTIALS_FILE 是 Source Server Core 的进程装配，
  // 会覆盖 Desktop 数据根下的凭据路径。必须在任何凭据读写方创建、Host fork 之前移除，
  // 确保 Main、Host 与 Agent 都只用 Desktop 解析出的数据根。
  delete env[ZCODE_CREDENTIALS_FILE_ENV];

  const resolved = resolveDesktopDataPaths({
    env,
    platform,
    isPackaged,
    execPath: options.execPath ?? process.execPath,
    realHomeDir,
    appDataDir,
    applicationName: options.applicationName,
    canWritePortableDataDir: options.canWritePortableDataDir,
  });

  const explicitBaseDirSet =
    readTrimmedEnv(env, ZCODE_DATA_BASE_DIR_ENV) !== undefined ||
    readTrimmedEnv(env, ZCODE_DESKTOP_HOME_DIR_ENV) !== undefined;
  let resolvedBaseDir = resolved.dataBaseDir;
  if (!explicitBaseDirSet) {
    // 保留现有「用户手动切换数据目录」能力：指针只从新的 Zeno 数据根读取，
    // 绝不读取/迁移闭源 ZCODE 的 ~/.zcode 或 %APPDATA%\ZCode。
    const persistedBaseDir = readBootstrapDataBaseDirFromDisk(
      resolveBootstrapSettingsFile(resolvedBaseDir),
    );
    if (persistedBaseDir) {
      resolvedBaseDir = persistedBaseDir;
    }
  }

  const zcodeHomeDir = join(resolvedBaseDir, ".zcode");
  setDataBaseDir(resolvedBaseDir);
  env[ZCODE_DATA_BASE_DIR_ENV] = resolvedBaseDir;
  if (!readTrimmedEnv(env, ZCODE_DESKTOP_HOME_DIR_ENV)) {
    // 切换业务目录时，启动设置和迁移凭据的指针仍保存在原位置，否则重启会丢失选择。
    env[ZCODE_DESKTOP_HOME_DIR_ENV] = resolved.dataBaseDir;
  }
  env[ZCODE_HOME_ENV] = zcodeHomeDir;
  env[ZCODE_STORAGE_DIR_ENV] = zcodeHomeDir;
  // 注意：绝不改写 HOME/USERPROFILE，Git 与 SSH 等开发者工具继续读取真实系统用户目录。
  appliedDataPathResolution = {
    ...resolved,
    dataBaseDir: resolvedBaseDir,
    zcodeHomeDir,
  };
  return resolvedBaseDir;
}
