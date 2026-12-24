import { lstat, mkdtemp, readFile, readdir, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AntigravityProfileAuthMethod } from "@zcode/provider";
import { resolveAntigravityProfileAcpDir, resolveAntigravityProfileDir } from "./profile-paths.js";
import {
  ANTIGRAVITY_ZCODE_CLIENT_VERSION,
  createAntigravityAcpClient,
  initializeAntigravityAcpClient,
  type AntigravityAcpInitializeResult,
} from "./runtime-discovery.js";

export interface AntigravityThoughtLevelOption {
  readonly value: string;
  readonly name?: string;
  readonly description?: string;
}

export interface AntigravityModelCatalogEntry {
  readonly modelId: string;
  readonly name: string;
  readonly description?: string;
  readonly thoughtLevels: readonly AntigravityThoughtLevelOption[];
  readonly defaultThoughtLevel?: string;
  readonly isCurrent?: boolean;
}

export interface AntigravityModelCatalogCleanup {
  readonly verified: boolean;
  readonly removedFiles: readonly string[];
  readonly skippedFiles: readonly string[];
}

export interface AntigravityPlanTierInfo {
  readonly id?: string;
  readonly name?: string;
  readonly upgradeUri?: string;
}

export interface AntigravityModelCatalogProbeResult {
  readonly models: readonly AntigravityModelCatalogEntry[];
  readonly sessionId: string;
  readonly cleanup: AntigravityModelCatalogCleanup;
  readonly initialize: AntigravityAcpInitializeResult;
  readonly tier?: AntigravityPlanTierInfo;
}

export interface ProbeAntigravityModelCatalogOptions {
  readonly executablePath: string;
  readonly zcodeHome: string;
  readonly profileId?: string;
  readonly profileDir?: string;
  readonly authMethod?: AntigravityProfileAuthMethod;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly managedEnv?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly clientVersion?: string;
  readonly timeoutMs?: number;
}

interface ConfigOptionValue {
  readonly value: string;
  readonly name?: string;
  readonly description?: string;
}

interface ConfigOption {
  readonly id: string;
  readonly name?: string;
  readonly currentValue?: string;
  readonly options: readonly ConfigOptionValue[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** 零额外请求解析 session/new `_meta.antigravity.tier`；缺失或字段非字符串时优雅降级。 */
export function parseAntigravityPlanTier(result: unknown): AntigravityPlanTierInfo | undefined {
  if (!isRecord(result) || !isRecord(result._meta)) return undefined;
  const antigravity = result._meta.antigravity;
  if (!isRecord(antigravity) || !isRecord(antigravity.tier)) return undefined;
  const raw = antigravity.tier;
  const readString = (key: string): string | undefined =>
    typeof raw[key] === "string" && (raw[key] as string).trim()
      ? (raw[key] as string).trim()
      : undefined;
  const id = readString("id");
  const name = readString("name");
  const upgradeUri = readString("upgradeUri");
  if (!id && !name && !upgradeUri) return undefined;
  return Object.freeze({
    ...(id ? { id } : {}),
    ...(name ? { name } : {}),
    ...(upgradeUri ? { upgradeUri } : {}),
  });
}

function readConfigOptionId(option: Record<string, unknown>): string | undefined {
  for (const key of ["id", "configId", "key", "name"]) {
    const value = option[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function parseConfigOptions(result: unknown): ConfigOption[] {
  if (!isRecord(result)) return [];
  const raw = result.configOptions;
  if (!Array.isArray(raw)) return [];
  const parsed: ConfigOption[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const id = readConfigOptionId(item);
    if (!id) continue;
    const values: ConfigOptionValue[] = [];
    if (Array.isArray(item.options)) {
      for (const candidate of item.options) {
        if (!isRecord(candidate)) continue;
        const value = candidate.value;
        if (typeof value !== "string" || value.length === 0) continue;
        values.push({
          value,
          ...(typeof candidate.name === "string" && candidate.name.trim()
            ? { name: candidate.name.trim() }
            : {}),
          ...(typeof candidate.description === "string" && candidate.description.trim()
            ? { description: candidate.description.trim() }
            : {}),
        });
      }
    }
    parsed.push({
      id,
      ...(typeof item.name === "string" ? { name: item.name } : {}),
      ...(typeof item.currentValue === "string" ? { currentValue: item.currentValue } : {}),
      options: values,
    });
  }
  return parsed;
}

function findConfigOption(
  options: readonly ConfigOption[],
  ids: readonly string[],
): ConfigOption | undefined {
  const wanted = new Set(ids.map((id) => id.toLowerCase()));
  return options.find((option) => wanted.has(option.id.toLowerCase()));
}

function normalizeModelOptions(
  result: unknown,
  configOptions: readonly ConfigOption[],
): ConfigOptionValue[] {
  const modelOption = findConfigOption(configOptions, ["model"]);
  if (modelOption && modelOption.options.length > 0) return [...modelOption.options];
  if (!isRecord(result)) return [];
  const models = result.models;
  if (!isRecord(models)) return [];
  const available = models.availableModels;
  if (!Array.isArray(available)) return [];
  const options: ConfigOptionValue[] = [];
  for (const item of available) {
    if (!isRecord(item)) continue;
    const value = typeof item.modelId === "string" ? item.modelId : item.value;
    if (typeof value !== "string" || value.length === 0) continue;
    options.push({
      value,
      ...(typeof item.name === "string" && item.name.trim() ? { name: item.name.trim() } : {}),
      ...(typeof item.description === "string" && item.description.trim()
        ? { description: item.description.trim() }
        : {}),
    });
  }
  return options;
}

function contentContainsPath(text: string, targetPath: string): boolean {
  for (const candidate of [
    targetPath,
    targetPath.replaceAll("\\", "\\\\"),
    targetPath.replaceAll("\\", "/"),
    JSON.stringify(targetPath).slice(1, -1),
  ]) {
    if (candidate.length > 0 && text.includes(candidate)) return true;
  }
  return false;
}

async function verifyAndRemoveSessionFiles(
  profileDir: string,
  sessionId: string,
  tempWorkspaceDir: string,
): Promise<AntigravityModelCatalogCleanup> {
  const conversationsDir = join(resolveAntigravityProfileAcpDir(profileDir), "conversations");
  let entries: string[];
  try {
    entries = await readdir(conversationsDir);
  } catch (error) {
    if (isFileNotFound(error)) {
      return Object.freeze({ verified: true, removedFiles: [], skippedFiles: [] });
    }
    throw error;
  }
  const removedFiles: string[] = [];
  const skippedFiles: string[] = [];
  for (const name of entries) {
    if (
      name !== sessionId &&
      !name.startsWith(`${sessionId}.`) &&
      !name.startsWith(`${sessionId}-`)
    ) {
      continue;
    }
    const filePath = join(conversationsDir, name);
    const info = await lstat(filePath).catch(() => undefined);
    if (!info || info.isSymbolicLink() || !info.isFile()) continue;
    const buffer = await readFile(filePath);
    const text = buffer.toString("utf8");
    const sidecarMatch = name.endsWith(".meta")
      ? (() => {
          try {
            const parsed = JSON.parse(text) as { cwd?: unknown };
            return parsed.cwd === tempWorkspaceDir;
          } catch {
            return false;
          }
        })()
      : false;
    const belongsToTempCwd = sidecarMatch || contentContainsPath(text, tempWorkspaceDir);
    if (!belongsToTempCwd) {
      skippedFiles.push(filePath);
      continue;
    }
    await unlink(filePath);
    removedFiles.push(filePath);
  }
  return Object.freeze({
    verified: skippedFiles.length === 0,
    removedFiles: Object.freeze(removedFiles),
    skippedFiles: Object.freeze(skippedFiles),
  });
}

function isFileNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

export async function probeAntigravityModelCatalog(
  options: ProbeAntigravityModelCatalogOptions,
): Promise<AntigravityModelCatalogProbeResult> {
  const profileDir =
    options.profileDir ??
    (options.profileId !== undefined
      ? resolveAntigravityProfileDir(options.zcodeHome, options.profileId)
      : undefined);
  if (!profileDir) throw new Error("Antigravity 模型探测需要 profileDir 或 profileId");
  const timeoutMs = options.timeoutMs ?? 15_000;
  const tempWorkspaceDir = await mkdtemp(join(tmpdir(), "zcode-antigravity-catalog-"));
  const client = createAntigravityAcpClient({
    executablePath: options.executablePath,
    zcodeHome: options.zcodeHome,
    profileDir,
    ...(options.profileId ? { profileId: options.profileId } : {}),
    authMethod: options.authMethod,
    baseEnv: options.baseEnv,
    managedEnv: options.managedEnv,
    platform: options.platform,
    cwd: tempWorkspaceDir,
  });
  let sessionId = "";
  try {
    const initialize = await initializeAntigravityAcpClient(client, {
      executablePath: options.executablePath,
      clientVersion: options.clientVersion ?? ANTIGRAVITY_ZCODE_CLIENT_VERSION,
      timeoutMs,
    });
    const newSessionResult = await client.request(
      "session/new",
      { cwd: tempWorkspaceDir, mcpServers: [] },
      timeoutMs,
    );
    if (
      !isRecord(newSessionResult) ||
      typeof newSessionResult.sessionId !== "string" ||
      !newSessionResult.sessionId
    ) {
      throw new Error("Antigravity ACP session/new 未返回 sessionId");
    }
    sessionId = newSessionResult.sessionId;
    const tier = parseAntigravityPlanTier(newSessionResult);
    const initialOptions = parseConfigOptions(newSessionResult);
    const modelOptions = normalizeModelOptions(newSessionResult, initialOptions);
    const currentModel = findConfigOption(initialOptions, ["model"])?.currentValue;
    const models: AntigravityModelCatalogEntry[] = [];
    for (const modelOption of modelOptions) {
      const switched = await client.request(
        "session/set_config_option",
        { sessionId, configId: "model", value: modelOption.value },
        timeoutMs,
      );
      const switchedOptions = parseConfigOptions(switched);
      const thoughtOption = findConfigOption(switchedOptions, [
        "thought_level",
        "thoughtLevel",
        "reasoning_effort",
        "reasoningEffort",
      ]);
      const thoughtLevels = (thoughtOption?.options ?? []).map((option) =>
        Object.freeze({
          value: option.value,
          ...(option.name ? { name: option.name } : {}),
          ...(option.description ? { description: option.description } : {}),
        }),
      );
      models.push(
        Object.freeze({
          modelId: modelOption.value,
          name: modelOption.name ?? modelOption.value,
          ...(modelOption.description ? { description: modelOption.description } : {}),
          thoughtLevels: Object.freeze(thoughtLevels),
          ...(thoughtOption?.currentValue
            ? { defaultThoughtLevel: thoughtOption.currentValue }
            : {}),
          ...(currentModel === modelOption.value ? { isCurrent: true } : {}),
        }),
      );
    }
    await client.stop();
    const cleanup = sessionId
      ? await verifyAndRemoveSessionFiles(profileDir, sessionId, tempWorkspaceDir)
      : Object.freeze({ verified: true, removedFiles: [], skippedFiles: [] });
    return Object.freeze({
      models: Object.freeze(models),
      sessionId,
      cleanup,
      initialize,
      ...(tier ? { tier } : {}),
    });
  } finally {
    await client.stop().catch(() => undefined);
    if (sessionId) {
      // 进程已停止后兜底：即使中途抛错也先校验归属再清理会话文件。
      // 正常路径已经清理，这里只处理尚未删除的遗留。
      const conversationsDir = join(resolveAntigravityProfileAcpDir(profileDir), "conversations");
      const entries = await readdir(conversationsDir).catch(() => []);
      for (const name of entries) {
        if (name !== sessionId && !name.startsWith(`${sessionId}.`)) continue;
        const filePath = join(conversationsDir, name);
        const info = await lstat(filePath).catch(() => undefined);
        if (!info || info.isSymbolicLink() || !info.isFile()) continue;
        const text = await readFile(filePath, "utf8").catch(() => "");
        if (contentContainsPath(text, tempWorkspaceDir))
          await unlink(filePath).catch(() => undefined);
      }
    }
    await rm(tempWorkspaceDir, { recursive: true, force: true, maxRetries: 3 }).catch(
      () => undefined,
    );
  }
}
