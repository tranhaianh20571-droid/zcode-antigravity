import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ANTIGRAVITY_PROFILE_PERMISSION_ASK_RULES,
  ANTIGRAVITY_PROFILE_PERMISSION_DENY_RULES,
  enforceAntigravityProfilePermissionRules,
  ensureAntigravityProfileSettings,
  sanitizeAntigravityProfileSettings,
} from "../src/antigravity/profile-settings.js";
import { resolveAntigravityProfileSettingsPath } from "../src/antigravity/profile-isolation.js";

const tempDirs: string[] = [];

function makeTempProfileDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agy-profile-settings-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响测试结论
    }
  }
});

describe("Antigravity profile settings 强制权限规则（deny + ask）", () => {
  it("空 profile 初始化时把 ask=command(*) 与 deny 规则写入 --gemini-dir 下的 settings.json", async () => {
    const profileDir = makeTempProfileDir();
    const result = await ensureAntigravityProfileSettings(profileDir);

    // 路径必须与 buildAntigravityAcpArgs 的 --gemini-dir <profileDir> 对齐（不是 antigravity-acp/settings.json）
    const settingsPath = resolveAntigravityProfileSettingsPath(profileDir);
    expect(settingsPath).toBe(join(profileDir, "settings.json"));
    const onDisk = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
    const permissions = onDisk.permissions as Record<string, unknown>;

    expect(permissions.ask).toEqual([...ANTIGRAVITY_PROFILE_PERMISSION_ASK_RULES]);
    expect(permissions.deny).toEqual([...ANTIGRAVITY_PROFILE_PERMISSION_DENY_RULES]);
    expect(result).toEqual(onDisk);
  });

  it("保留用户已有 ask / allow / deny 与其它键并去重，剥离 secret-like 字段", async () => {
    const profileDir = makeTempProfileDir();
    await ensureAntigravityProfileSettings(profileDir, {
      permissions: {
        ask: ["command(git push*)", "command(*)"] as unknown as Record<string, unknown>,
        allow: ["command(npm test)"],
        deny: ["command(rm *)"],
      } as unknown as Record<string, unknown>,
      ui: { theme: "dark" },
      apiKey: "sk-should-not-persist",
    });

    // update 经 mergeSettingsRecords 会替换数组，强制规则必须在合并之后再次补齐且幂等去重
    const enforced = await ensureAntigravityProfileSettings(profileDir, {
      permissions: {
        ask: ["command(git push*)", "command(*)"],
        allow: ["command(npm test)"],
        deny: ["command(rm *)"],
      },
      apiKey: "sk-should-not-persist",
    });

    const permissions = enforced.permissions as Record<string, unknown>;
    expect(permissions.ask).toEqual(["command(git push*)", "command(*)"]);
    expect(permissions.allow).toEqual(["command(npm test)"]);
    expect(permissions.deny).toEqual(["command(rm *)", "execute_url(*)", "download_url(*)"]);
    expect(enforced.ui).toEqual({ theme: "dark" });
    expect(enforced).not.toHaveProperty("apiKey");
  });

  it("纯函数 sanitize / enforce 同样补齐 ask=command(*) 且多次执行幂等", () => {
    const sanitized = sanitizeAntigravityProfileSettings({});
    const twice = sanitizeAntigravityProfileSettings(sanitized);
    expect(twice).toEqual(sanitized);

    const enforced = enforceAntigravityProfilePermissionRules({ permissions: { ask: "bad" } });
    const perms = enforced.permissions as Record<string, unknown>;
    expect(perms.ask).toEqual(["command(*)"]);
    expect(perms.deny).toEqual(["execute_url(*)", "download_url(*)"]);
  });
});
