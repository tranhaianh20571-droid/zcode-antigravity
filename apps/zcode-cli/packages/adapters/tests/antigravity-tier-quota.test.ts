import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AntigravityQuotaProbe,
  NodePersonalProviderConfigRepository,
  antigravityCredentialKey,
  parseAntigravityPlanTier,
  parseAntigravityUsageGroups,
  probeAntigravityModelCatalog,
  readAntigravityTokenIdentity,
  resolveAntigravityProfileAcpDir,
  resolveAntigravityProfileDir,
} from "../../../../../packages/provider-node/src/index.js";
import { AntigravityAccountService } from "../../../../../packages/services/src/model-provider/antigravityAccountService.js";
import {
  formatAntigravityQuotaCheckedAt,
  formatAntigravityQuotaResetCountdown,
  normalizeAntigravityPlanTierLabel,
  shortAntigravityQuotaGroupName,
} from "../../../../../packages/ui/src/settings/model-provider-section/antigravityAccountPresentation.js";

const FAKE_CATALOG_AGY_SOURCE = `
import fs from "node:fs";
import path from "node:path";

const logFile = process.env.FAKE_AGY_LOG;
function log(entry) {
  if (!logFile) return;
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.appendFileSync(logFile, JSON.stringify(entry) + "\\n");
  } catch {}
}
function tierMeta() {
  const mode = process.env.FAKE_AGY_TIER_MODE || "full";
  if (mode === "absent") return undefined;
  if (mode === "null-meta") return { antigravity: null };
  if (mode === "malformed") return { antigravity: { tier: { id: 123, name: null, upgradeUri: false } } };
  if (mode === "non-object") return { antigravity: { tier: "pro" } };
  if (mode === "partial") return { antigravity: { tier: { name: "Google AI Free" } } };
  if (mode === "ultra") {
    return {
      antigravity: {
        tier: { id: "g1-ultra-tier", name: "Google AI Ultra", upgradeUri: "https://antigravity.google/g1-upgrade" },
      },
    };
  }
  return {
    antigravity: {
      tier: {
        id: "g1-pro-tier",
        name: "Google AI Pro",
        upgradeUri: "https://antigravity.google/g1-upgrade",
      },
    },
  };
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index = buffer.indexOf("\\n");
  while (index !== -1) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (line) {
      const message = JSON.parse(line);
      log({ type: "rpc", method: message.method });
      if (message.method === "initialize") {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            protocolVersion: 1,
            agentInfo: { name: "agy", version: "1.6.3" },
            agentCapabilities: { auth: { logout: true } },
          },
        }) + "\\n");
      } else if (message.method === "session/new") {
        const meta = tierMeta();
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            sessionId: "sess-tier-probe-001",
            ...(meta ? { _meta: meta } : {}),
            configOptions: [
              {
                id: "model",
                currentValue: "gemini-3-pro",
                options: [
                  { value: "gemini-3-pro", name: "Gemini 3 Pro" },
                  { value: "gemini-3-flash", name: "Gemini 3 Flash" },
                ],
              },
            ],
          },
        }) + "\\n");
      } else if (message.method === "session/set_config_option") {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            configOptions: [
              {
                id: "thought_level",
                currentValue: "high",
                options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }],
              },
            ],
          },
        }) + "\\n");
      }
    }
    index = buffer.indexOf("\\n");
  }
});
process.stdin.on("end", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
`;

const FAKE_QUOTA_AGY_SOURCE = `
const payload = JSON.parse(process.env.FAKE_AGY_USAGE_JSON);
process.stdout.write(JSON.stringify(payload));
process.exit(0);
`;

async function writeExecutableScript(
  dir: string,
  fileBase: string,
  source: string,
): Promise<string> {
  await mkdir(dir, { recursive: true });
  const scriptPath = join(dir, `${fileBase}.mjs`);
  await writeFile(scriptPath, source, "utf8");
  if (process.platform === "win32") {
    const cmdPath = join(dir, `${fileBase}.cmd`);
    await writeFile(cmdPath, `@echo off\r\nnode "${scriptPath}" %*\r\n`, "utf8");
    return cmdPath;
  }
  const wrapperPath = join(dir, fileBase);
  await writeFile(wrapperPath, `#!/bin/sh\nexec node "${scriptPath}" "$@"\n`, "utf8");
  await chmod(wrapperPath, 0o755);
  return wrapperPath;
}

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zcode-ag-tier-quota-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(
    () => undefined,
  );
});

describe("Antigravity model-catalog-probe official tier", () => {
  it("collects _meta.antigravity.tier in the existing session/new call without extra requests", async () => {
    const logFile = join(root, "rpc.log");
    const executablePath = await writeExecutableScript(
      join(root, "bin"),
      "agy",
      FAKE_CATALOG_AGY_SOURCE,
    );
    const profileDir = join(root, "profile");
    const result = await probeAntigravityModelCatalog({
      executablePath,
      zcodeHome: join(root, "zcode-home"),
      profileDir,
      baseEnv: { ...process.env, FAKE_AGY_LOG: logFile, FAKE_AGY_TIER_MODE: "full" },
    });

    expect(result.tier).toEqual({
      id: "g1-pro-tier",
      name: "Google AI Pro",
      upgradeUri: "https://antigravity.google/g1-upgrade",
    });
    expect(result.models.map((model) => model.modelId)).toEqual(["gemini-3-pro", "gemini-3-flash"]);
    expect(result.cleanup.verified).toBe(true);

    const logged = (await readFile(logFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method: string });
    // 只执行原有的一次 session/new，零额外 RPC 开销。
    expect(logged.filter((entry) => entry.method === "session/new")).toHaveLength(1);
  });

  it("degrades gracefully when _meta.tier is missing, partial or malformed", async () => {
    const executablePath = await writeExecutableScript(
      join(root, "bin"),
      "agy",
      FAKE_CATALOG_AGY_SOURCE,
    );
    const cases: Array<[string, unknown]> = [
      ["absent", undefined],
      ["null-meta", undefined],
      ["malformed", undefined],
      ["non-object", undefined],
      ["partial", { name: "Google AI Free" }],
    ];
    for (const [mode, expectedTier] of cases) {
      const result = await probeAntigravityModelCatalog({
        executablePath,
        zcodeHome: join(root, "zcode-home"),
        profileDir: join(root, `profile-${mode}`),
        baseEnv: { ...process.env, FAKE_AGY_TIER_MODE: mode },
      });
      expect(result.tier).toEqual(expectedTier);
      expect(result.models.length).toBe(2);
    }
    expect(parseAntigravityPlanTier({})).toBeUndefined();
    expect(parseAntigravityPlanTier(null)).toBeUndefined();
    expect(
      parseAntigravityPlanTier({ _meta: { antigravity: { tier: { id: "" } } } }),
    ).toBeUndefined();
  });
});

describe("Antigravity quota-probe 2D groups and backward-compatible windows", () => {
  it("maps real command.data.groups[] into fiveHour/weekly groups and keeps windows + 5-min throttle", async () => {
    const usagePayload = {
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              description: "Gemini 3 Pro and Flash models",
              buckets: [
                {
                  id: "gemini-5h",
                  name: "Gemini 5h",
                  window: "5h",
                  remaining_fraction: 0.47,
                  reset_time: "2026-12-23T18:00:00Z",
                },
                {
                  id: "gemini-weekly",
                  name: "Gemini weekly",
                  window: "weekly",
                  remaining_fraction: 0.25,
                  reset_time: "2026-12-27T00:00:00Z",
                },
              ],
            },
            {
              name: "Claude and GPT models",
              description: "Claude Sonnet/Opus and GPT models",
              buckets: [
                {
                  id: "claude-gpt-5h",
                  name: "Claude / GPT 5h",
                  window: "5h",
                  remaining_fraction: 0.1,
                  reset_time: "2026-12-23T19:30:00Z",
                },
                {
                  id: "claude-gpt-weekly",
                  name: "Claude / GPT weekly",
                  window: "weekly",
                  remaining_fraction: 1,
                  reset_time: "2026-12-30T00:00:00Z",
                },
              ],
            },
          ],
        },
      },
    };
    const executablePath = await writeExecutableScript(
      join(root, "bin"),
      "agy-quota",
      FAKE_QUOTA_AGY_SOURCE,
    );
    const zcodeHome = join(root, "zcode-home");
    const profileId = "acct-groups";
    const profileDir = resolveAntigravityProfileDir(zcodeHome, profileId);
    const acpDir = resolveAntigravityProfileAcpDir(profileDir);
    await mkdir(acpDir, { recursive: true });
    await writeFile(
      join(acpDir, "antigravity-oauth-token"),
      JSON.stringify({ id_token_email: "quota-groups@example.com", token: "tok-abc" }),
      "utf8",
    );

    let clock = Date.parse("2026-12-23T17:00:00Z");
    const probe = new AntigravityQuotaProbe({
      executablePath,
      zcodeHome,
      now: () => clock,
      baseEnv: { ...process.env, FAKE_AGY_USAGE_JSON: JSON.stringify(usagePayload) },
    });
    const result = await probe.readQuota({
      profileId,
      expectedEmail: "quota-groups@example.com",
    });

    expect(result.throttled).toBe(false);
    expect(result.groups).toHaveLength(2);
    expect(result.groups[0]).toMatchObject({
      name: "Gemini Models",
      description: "Gemini 3 Pro and Flash models",
      fiveHour: {
        id: "gemini-5h",
        window: "5h",
        usedPercent: 53,
        remainingFraction: 0.47,
        resetsAt: "2026-12-23T18:00:00Z",
      },
      weekly: {
        id: "gemini-weekly",
        window: "weekly",
        usedPercent: 75,
        remainingFraction: 0.25,
        resetsAt: "2026-12-27T00:00:00Z",
      },
    });
    expect(result.groups[1]).toMatchObject({
      name: "Claude and GPT models",
      fiveHour: { usedPercent: 90, resetsAt: "2026-12-23T19:30:00Z" },
      weekly: { usedPercent: 0 },
    });

    // 向后兼容扁平 windows：仍是全部 bucket 的平铺数组。
    expect(result.windows).toHaveLength(4);
    expect(result.windows.map((w) => w.id)).toEqual([
      "gemini-5h",
      "gemini-weekly",
      "claude-gpt-5h",
      "claude-gpt-weekly",
    ]);

    clock += 2 * 60 * 1000;
    const throttled = await probe.readQuota({ profileId });
    expect(throttled.throttled).toBe(true);
    expect(throttled.groups).toHaveLength(2);
  });

  it("parses groups when buckets have no id field and clamps usedPercent to 0..100", () => {
    const groups = parseAntigravityUsageGroups({
      command: {
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                { window: "5h", remaining_fraction: 1.4, reset_time: "2026-12-23T18:00:00Z" },
                { window: "weekly", remaining_fraction: -0.2 },
                { window: "5h", remaining_fraction: 0.5 },
              ],
            },
          ],
        },
      },
    });
    expect(groups).toHaveLength(1);
    expect(groups[0]?.fiveHour?.usedPercent).toBe(0);
    expect(groups[0]?.fiveHour?.id).toBeTruthy();
    expect(groups[0]?.fiveHour?.window).toBe("5h");
    expect(groups[0]?.fiveHour?.resetsAt).toBe("2026-12-23T18:00:00Z");
    expect(groups[0]?.weekly?.usedPercent).toBe(100);
    expect(groups[0]?.weekly?.resetsAt).toBeUndefined();
  });
});

describe("AntigravityAccountService tier persistence", () => {
  it("persists tier into encrypted credential and AntigravityProfileAccessConfig on refreshModels and listAccounts", async () => {
    const zcodeHome = join(root, "zcode-home");
    const executablePath = await writeExecutableScript(
      join(root, "bin"),
      "agy",
      FAKE_CATALOG_AGY_SOURCE,
    );
    const credentials = new Map<string, string>();
    const credentialService = {
      async load(key: string) {
        return credentials.get(key) ?? null;
      },
      async save(key: string, value: string) {
        credentials.set(key, value);
      },
      async delete(key: string) {
        credentials.delete(key);
      },
    };
    const repository = new NodePersonalProviderConfigRepository({
      filePath: join(root, "personal-providers.json"),
      pollingIntervalMs: false,
    });
    const baseEnv: Record<string, string | undefined> = {
      ...process.env,
      FAKE_AGY_TIER_MODE: "full",
    };
    const service = new AntigravityAccountService({
      zcodeHome,
      executablePath,
      credentialService,
      personalProviderConfigRepository: repository,
      baseEnv,
      resolveProxyConfig: () => ({ source: "direct" }),
    });

    const profileId = "acct-tier-persist";
    await service.authService.saveApiKeyCredential(profileId, {
      authMethod: "gemini-api-key",
      apiKey: "sk-secret-key",
    });

    const refreshed = await service.refreshModels(profileId);
    expect(refreshed.planTierId).toBe("g1-pro-tier");
    expect(refreshed.planTierName).toBe("Google AI Pro");

    // 1. 加密凭据（凭据服务）已写入 planTierId / planTierName 且原有凭据字段不丢。
    const stored = JSON.parse(
      credentials.get(antigravityCredentialKey(profileId)) ?? "{}",
    ) as Record<string, unknown>;
    expect(stored).toMatchObject({
      planTierId: "g1-pro-tier",
      planTierName: "Google AI Pro",
      apiKey: "sk-secret-key",
      authMethod: "gemini-api-key",
    });

    // 2. PersonalProviderConfigRepository 落盘的 AntigravityProfileAccessConfig 已持久化且通过 schema。
    const snapshot = await repository.read();
    const rule = snapshot.providers.getRule(refreshed.providerId);
    expect(rule?.config.access?.type).toBe("antigravity-profile");
    expect(rule?.config.access?.planTierId).toBe("g1-pro-tier");
    expect(rule?.config.access?.planTierName).toBe("Google AI Pro");
    expect(rule?.config.access?.toJSON().planTierName).toBe("Google AI Pro");
    expect(rule?.config.access?.validateComplete()).toEqual([]);

    // 3. listAccounts 返回套餐字段供 UI 渲染徽章。
    const listed = await service.listAccounts();
    expect(listed[0]?.planTierId).toBe("g1-pro-tier");
    expect(listed[0]?.planTierName).toBe("Google AI Pro");

    // 4. 再次刷新升级为 Ultra → 同步更新凭据与配置。
    baseEnv.FAKE_AGY_TIER_MODE = "ultra";
    const refreshedUltra = await service.refreshModels(profileId);
    expect(refreshedUltra.planTierId).toBe("g1-ultra-tier");
    expect(refreshedUltra.planTierName).toBe("Google AI Ultra");

    // 5. 某次探测未返回 tier 时保留已有套餐信息，不抹掉旧徽章。
    baseEnv.FAKE_AGY_TIER_MODE = "absent";
    const refreshedAbsent = await service.refreshModels(profileId);
    expect(refreshedAbsent.planTierName).toBe("Google AI Ultra");
    expect((await service.listAccounts())[0]?.planTierName).toBe("Google AI Ultra");

    // 持久化文件本身落盘（JSON 文件含 planTierName，供 Host 重启后读取）。
    const rawConfigFile = await readFile(join(root, "personal-providers.json"), "utf8");
    expect(rawConfigFile).toContain("Google AI Ultra");
  });

  it("keeps stable tokenSha256 across OAuth access_token refresh and heals legacy whole-file hashes for same-email accounts", async () => {
    const zcodeHome = join(root, "zcode-home");
    const profileId = "acct-oauth-refresh";
    const profileDir = resolveAntigravityProfileDir(zcodeHome, profileId);
    const acpDir = resolveAntigravityProfileAcpDir(profileDir);
    await mkdir(acpDir, { recursive: true });

    const tokenFile = join(acpDir, "antigravity-oauth-token");
    const beforeRefresh = JSON.stringify({
      token: {
        access_token: "ya29.access-token-hour-1",
        token_type: "Bearer",
        refresh_token: "1//stable-refresh-token",
        expiry: "2026-12-23T22:33:11Z",
        expires_in: 3600,
      },
      auth_method: "oauth-personal",
      id_token_email: "refresh-user@example.com",
    });
    await writeFile(tokenFile, beforeRefresh, "utf8");
    const firstIdentity = await readAntigravityTokenIdentity(profileDir);
    expect(firstIdentity?.email).toBe("refresh-user@example.com");

    // 模拟 1 小时后 agy 自动用 refresh_token 刷新 access_token 与 expiry 并覆写 token 文件。
    const afterRefresh = JSON.stringify({
      token: {
        access_token: "ya29.access-token-hour-2-rotated",
        token_type: "Bearer",
        refresh_token: "1//stable-refresh-token",
        expiry: "2026-12-23T23:33:11Z",
        expires_in: 3599,
      },
      auth_method: "oauth-personal",
      id_token_email: "refresh-user@example.com",
    });
    await writeFile(tokenFile, afterRefresh, "utf8");
    const refreshedIdentity = await readAntigravityTokenIdentity(profileDir);

    // 1. 稳定指纹跨 access_token 轮换保持完全不变，但整文件 rawTokenSha256 已变化。
    expect(refreshedIdentity?.tokenSha256).toBe(firstIdentity?.tokenSha256);
    expect(refreshedIdentity?.rawTokenSha256).not.toBe(firstIdentity?.rawTokenSha256);

    // 2. 存量老账号凭据保存的是刷新前旧整文件哈希：同邮箱账号放行配额查询并自动回写新稳定指纹。
    const usagePayload = {
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          account: { email: "refresh-user@example.com" },
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                { id: "gemini-5h", window: "5h", remaining_fraction: 0.47 },
                { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.23 },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                { id: "3p-5h", window: "5h", remaining_fraction: 1 },
                { id: "3p-weekly", window: "weekly", remaining_fraction: 0.5 },
              ],
            },
          ],
        },
      },
    };
    const stubPath = await writeExecutableScript(
      join(root, "bin"),
      "agy-quota-refresh",
      FAKE_QUOTA_AGY_SOURCE,
    );
    const credentials = new Map<string, string>();
    credentials.set(
      antigravityCredentialKey(profileId),
      JSON.stringify({
        authMethod: "oauth-personal",
        accountEmail: "refresh-user@example.com",
        tokenSha256: firstIdentity!.rawTokenSha256,
      }),
    );
    const repository = new NodePersonalProviderConfigRepository({
      filePath: join(root, "personal-providers-refresh.json"),
    });
    const quotaEnv = { ...process.env, FAKE_AGY_USAGE_JSON: JSON.stringify(usagePayload) };
    const service = new AntigravityAccountService({
      zcodeHome,
      executablePath: stubPath,
      baseEnv: quotaEnv,
      credentialService: {
        load: async (key) => credentials.get(key) ?? null,
        save: async (key, value) => {
          credentials.set(key, value);
        },
        delete: async (key) => {
          credentials.delete(key);
        },
      },
      personalProviderConfigRepository: repository,
    });

    const quota = await service.readQuota(profileId);
    expect(quota.groups).toHaveLength(2);
    expect(quota.tokenSha256).toBe(refreshedIdentity?.tokenSha256);

    const healed = JSON.parse(credentials.get(antigravityCredentialKey(profileId)) ?? "{}") as {
      tokenSha256?: string;
    };
    expect(healed.tokenSha256).toBe(refreshedIdentity?.tokenSha256);

    // 3. 若隔离目录 token 属于另一个邮箱，即使存在 expectedEmail 也必须 fail-closed 拒绝。
    const probe = new AntigravityQuotaProbe({
      executablePath: stubPath,
      zcodeHome,
      baseEnv: quotaEnv,
    });
    await expect(
      probe.readQuota({
        profileId,
        expectedEmail: "different-account@example.com",
        expectedTokenSha256: "f".repeat(64),
      }),
    ).rejects.toThrow(/token|跨账号/);
  });
});

describe("Antigravity UI presentation helpers", () => {
  it("normalizes official plan names into compact badges and formats reset countdowns", () => {
    expect(normalizeAntigravityPlanTierLabel("Google AI Pro")).toBe("Pro");
    expect(normalizeAntigravityPlanTierLabel("Google AI Ultra")).toBe("Ultra");
    expect(normalizeAntigravityPlanTierLabel("Free")).toBe("Free");
    expect(normalizeAntigravityPlanTierLabel("Team")).toBe("Team");
    expect(normalizeAntigravityPlanTierLabel("Enterprise")).toBe("Enterprise");
    expect(normalizeAntigravityPlanTierLabel(undefined)).toBeNull();
    expect(normalizeAntigravityPlanTierLabel("   ")).toBeNull();

    expect(shortAntigravityQuotaGroupName("Gemini Models")).toBe("Gemini");
    expect(shortAntigravityQuotaGroupName("Claude and GPT models")).toBe("Claude / GPT");
    expect(shortAntigravityQuotaGroupName("Custom Group")).toBe("Custom Group");

    const now = Date.parse("2026-12-23T17:00:00Z");
    expect(formatAntigravityQuotaResetCountdown("2026-12-23T17:23:00Z", now)).toBe("23m");
    expect(formatAntigravityQuotaResetCountdown("2026-12-28T07:00:00Z", now)).toBe("4d 14h");
    expect(formatAntigravityQuotaResetCountdown("2026-12-24T18:20:00Z", now)).toBe("1d 1h");
    expect(formatAntigravityQuotaResetCountdown("2026-12-23T20:15:00Z", now)).toBe("3h 15m");
    expect(formatAntigravityQuotaResetCountdown(undefined, now)).toBeNull();
    expect(formatAntigravityQuotaResetCountdown("not-a-date", now)).toBeNull();

    const formattedSameDay = formatAntigravityQuotaCheckedAt(
      "2026-12-24T03:30:38.535Z",
      "zh-CN",
      Date.parse("2026-12-24T03:35:00.000Z"),
    );
    expect(formattedSameDay).not.toContain("T");
    expect(formattedSameDay).not.toContain("Z");
    expect(formattedSameDay).toMatch(/\d{2}:\d{2}:\d{2}/u);
    expect(formatAntigravityQuotaCheckedAt("invalid-time", "zh-CN", now)).toBe("invalid-time");
  });
});
