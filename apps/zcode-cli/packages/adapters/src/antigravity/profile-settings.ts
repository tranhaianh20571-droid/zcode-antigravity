import { readFile } from "node:fs/promises";
import { atomicWritePrivateTextFile } from "@zcode/shared/node";
import { resolveAntigravityProfileSettingsPath } from "./profile-isolation.js";

export const ANTIGRAVITY_PROFILE_PERMISSION_DENY_RULES = [
  "execute_url(*)",
  "download_url(*)",
] as const;

/**
 * 根因：agy acp 默认 `default` 模式按自身 settings.json 权限规则决定是否向 ACP client 发
 * `session/request_permission`；只写 `deny` 不写 `ask` 时，agy 会把大量命令（甚至含 Remove-Item 的
 * 复合命令）在内部 autoReview 放行并直接执行，Zeno 的只读分类与三选项确认卡根本收不到回调。
 * 强制 `ask: ["command(*)"]` 后每条 run_command 都先上报 Zeno，由 Zeno 统一裁决；
 * 桥接层只对放行回 `allow_once`，绝不回 `allow_always`，因此 agy 不会把批准记成永久 allow 规则。
 */
export const ANTIGRAVITY_PROFILE_PERMISSION_ASK_RULES = ["command(*)"] as const;

const PERMISSIONS_KEY = "permissions";
const DENY_KEY = "deny";
const ASK_KEY = "ask";

export class AntigravityProfileSettingsError extends Error {
  readonly code = "ANTIGRAVITY_PROFILE_SETTINGS_ERROR";

  constructor(message: string) {
    super(message);
    this.name = "AntigravityProfileSettingsError";
  }
}

type SettingsRecord = Record<string, unknown>;
type SettingsUpdate = SettingsRecord | ((current: SettingsRecord) => SettingsRecord);

const settingsMutationTails = new Map<string, Promise<void>>();

export async function readAntigravityProfileSettings(profileDir: string): Promise<SettingsRecord> {
  return await readSettingsFile(resolveAntigravityProfileSettingsPath(profileDir));
}

/**
 * Ensures the profile `settings.json` persists ZCode-managed permission deny and ask
 * rules while preserving unrelated user/runtime keys and stripping secret-like
 * values so no API key or credential is ever written to disk.
 */
export async function ensureAntigravityProfileSettings(
  profileDir: string,
  update: SettingsUpdate = {},
): Promise<SettingsRecord> {
  const settingsPath = resolveAntigravityProfileSettingsPath(profileDir);
  return await enqueueSettingsMutation(settingsPath, async () => {
    const existing = await readSettingsFile(settingsPath);
    const patch = typeof update === "function" ? update(sanitizeSettingsRecord(existing)) : update;
    const merged = mergeSettingsRecords(existing, patch);
    const sanitized = sanitizeSettingsRecord(merged);
    const enforced = enforceAntigravityProfilePermissionRules(sanitized);
    await atomicWritePrivateTextFile(settingsPath, `${JSON.stringify(enforced, null, 2)}\n`);
    return enforced;
  });
}

export async function updateAntigravityProfileSettings(
  profileDir: string,
  update: SettingsUpdate,
): Promise<SettingsRecord> {
  return await ensureAntigravityProfileSettings(profileDir, update);
}

export function enforceAntigravityProfilePermissionRules(settings: SettingsRecord): SettingsRecord {
  const existingPermissions = asRecord(settings[PERMISSIONS_KEY]) ?? {};
  return {
    ...settings,
    [PERMISSIONS_KEY]: {
      ...existingPermissions,
      [DENY_KEY]: mergePermissionRuleList(
        existingPermissions[DENY_KEY],
        ANTIGRAVITY_PROFILE_PERMISSION_DENY_RULES,
      ),
      [ASK_KEY]: mergePermissionRuleList(
        existingPermissions[ASK_KEY],
        ANTIGRAVITY_PROFILE_PERMISSION_ASK_RULES,
      ),
    },
  };
}

function mergePermissionRuleList(value: unknown, required: readonly string[]): string[] {
  const existing = Array.isArray(value)
    ? value.filter((rule): rule is string => typeof rule === "string")
    : [];
  const merged: string[] = [];
  for (const rule of [...existing, ...required]) {
    if (!merged.includes(rule)) merged.push(rule);
  }
  return merged;
}

export function sanitizeAntigravityProfileSettings(settings: SettingsRecord): SettingsRecord {
  return enforceAntigravityProfilePermissionRules(sanitizeSettingsRecord(settings));
}

async function readSettingsFile(settingsPath: string): Promise<SettingsRecord> {
  let text: string;
  try {
    text = await readFile(settingsPath, "utf8");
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
    throw new AntigravityProfileSettingsError(
      `Antigravity profile settings "${settingsPath}" is not valid JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const record = asRecord(parsed);
  if (!record) {
    throw new AntigravityProfileSettingsError(
      `Antigravity profile settings "${settingsPath}" must contain a JSON object.`,
    );
  }
  return record;
}

function mergeSettingsRecords(current: SettingsRecord, update: SettingsRecord): SettingsRecord {
  const result: SettingsRecord = { ...current };
  for (const [key, value] of Object.entries(update)) {
    if (isSecretLikeSettingKey(key)) continue;
    const existing = result[key];
    const existingRecord = asRecord(existing);
    const nextRecord = asRecord(value);
    if (existingRecord && nextRecord) {
      result[key] = mergeSettingsRecords(existingRecord, nextRecord);
    } else {
      result[key] = value;
    }
  }
  return result;
}

function sanitizeSettingsRecord(settings: SettingsRecord): SettingsRecord {
  const result: SettingsRecord = {};
  for (const [key, value] of Object.entries(settings)) {
    if (isSecretLikeSettingKey(key)) continue;
    const record = asRecord(value);
    if (record) {
      result[key] = sanitizeSettingsRecord(record);
    } else if (Array.isArray(value)) {
      result[key] = value.map((item) => {
        const itemRecord = asRecord(item);
        if (itemRecord) return sanitizeSettingsRecord(itemRecord);
        return item;
      });
    } else {
      result[key] = value;
    }
  }
  return result;
}

export function isSecretLikeAntigravitySettingKey(key: string): boolean {
  const normalized = key.replace(/[-_\s]/gu, "").toLowerCase();
  if (
    normalized === "token" ||
    normalized === "accesstoken" ||
    normalized === "refreshtoken" ||
    normalized === "idtoken" ||
    normalized === "bearertoken" ||
    normalized === "sessiontoken" ||
    normalized === "secret" ||
    normalized === "clientsecret" ||
    normalized === "password" ||
    normalized === "passwd" ||
    normalized === "authorization" ||
    normalized === "credential" ||
    normalized === "credentials" ||
    normalized === "cookie"
  ) {
    return true;
  }
  return (
    normalized.endsWith("apikey") ||
    normalized.endsWith("secret") ||
    normalized.endsWith("password") ||
    normalized.includes("credential")
  );
}

function isSecretLikeSettingKey(key: string): boolean {
  return isSecretLikeAntigravitySettingKey(key);
}

async function enqueueSettingsMutation<T>(
  settingsPath: string,
  operation: () => Promise<T>,
): Promise<T> {
  const key = process.platform === "win32" ? settingsPath.toLowerCase() : settingsPath;
  const previous = settingsMutationTails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  settingsMutationTails.set(key, current);
  await previous.catch(() => undefined);
  try {
    return await operation();
  } finally {
    release();
    if (settingsMutationTails.get(key) === current) settingsMutationTails.delete(key);
  }
}

function asRecord(value: unknown): SettingsRecord | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as SettingsRecord)
    : undefined;
}
