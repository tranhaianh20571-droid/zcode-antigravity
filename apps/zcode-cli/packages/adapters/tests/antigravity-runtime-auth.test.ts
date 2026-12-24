import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AntigravityProfileAccessConfig,
  ModelConfigRules,
  ProviderApiConfig,
  ProviderConfig,
  ProviderConfigMap,
  ProviderConfigResolver,
  parseModelConfig,
  parsePersonalProviderConfigMap,
  parseProviderConfig,
} from "@zcode/provider";
import {
  ANTIGRAVITY_CLI_MANIFEST_BASE,
  ANTIGRAVITY_QUOTA_DEFAULT_MIN_INTERVAL_MS,
  AntigravityAuthService,
  AntigravityQuotaProbe,
  antigravityCredentialKey,
  assertOfficialAntigravityDownloadUrl,
  assertOfficialAntigravityManifestUrl,
  buildAntigravityAcpArgs,
  buildScrubbedAntigravityEnv,
  discoverAntigravityExecutable,
  downloadManagedAntigravity,
  probeAntigravityModelCatalog,
  resolveAntigravityManagedRoot,
  resolveAntigravityProfileDir,
  verifyAntigravityAcpRuntime,
  type AntigravityCredentialStore,
} from "../../../../../packages/provider-node/src/index.js";
import { resolveOrGenerateAntigravityProfileId } from "../../../../../packages/services/src/model-provider/antigravityAccountService.js";

const FAKE_AGY_SOURCE = `
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const env = process.env;
const logFile = env.FAKE_AGY_LOG;
function log(entry) {
  if (!logFile) return;
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.appendFileSync(logFile, JSON.stringify(entry) + "\\n");
  } catch {}
}
function argValue(flag) {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
}
const geminiDir = argValue("--gemini-dir") || path.join(env.HOME || ".", ".gemini");
function profileHash() {
  return path.basename(geminiDir);
}
function writeToken() {
  const dir = path.join(geminiDir, "antigravity-acp");
  fs.mkdirSync(dir, { recursive: true });
  const key = profileHash();
  const email = "user-" + key.slice(0, 8) + "@example.com";
  const token = "tok-" + key;
  const content = JSON.stringify({ id_token_email: email, token });
  fs.writeFileSync(path.join(dir, "antigravity-oauth-token"), content);
  return { email, token };
}

if (args.includes("usage")) {
  const home = env.HOME || env.USERPROFILE || "";
  const tokenDir = path.join(home, ".gemini", "antigravity-cli");
  let entries = [];
  try {
    entries = fs.readdirSync(tokenDir);
  } catch {}
  let tokenText = "";
  try {
    tokenText = fs.readFileSync(path.join(tokenDir, "antigravity-oauth-token"), "utf8");
  } catch {}
  let tokenEmail;
  try {
    tokenEmail = JSON.parse(tokenText).id_token_email;
  } catch {}
  const email = env.FAKE_AGY_QUOTA_EMAIL || tokenEmail || "nobody@example.com";
  const tokenSha =
    env.FAKE_AGY_QUOTA_TOKEN_HASH ||
    crypto.createHash("sha256").update(tokenText).digest("hex");
  log({
    type: "usage",
    args,
    home,
    userprofile: env.USERPROFILE,
    entries,
    forceFileTokenStorage: env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE,
    sshConnection: env.SSH_CONNECTION,
    autoUpdate: env.AGY_CLI_DISABLE_AUTO_UPDATE,
  });
  process.stdout.write(
    JSON.stringify({
      status: "SUCCESS",
      email,
      token_sha256: tokenSha,
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 0.5,
                  reset_time: "2026-12-08T06:54:52Z",
                },
              ],
            },
          ],
        },
      },
    }),
  );
  process.exit(0);
}

if (args.includes("--login")) {
  log({ type: "invoke", args, cwd: process.cwd(), env });
  const invalid = env.FAKE_AGY_INVALID_AUTH_URL === "1";
  const host = invalid ? "evil.example" : "accounts.google.com";
  const state = "state-" + profileHash().slice(0, 12);
  const redirectUri = "https://antigravity.google/oauth-callback";
  const url =
    "https://" +
    host +
    "/o/oauth2/auth?response_type=code&redirect_uri=" +
    encodeURIComponent(redirectUri) +
    "&state=" +
    encodeURIComponent(state);
  process.stdout.write("Open the following link to authenticate the ACP server: " + url + "\\n");
  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    const index = buffer.indexOf("\\n");
    if (index === -1) return;
    const line = buffer.slice(0, index).trim();
    log({ type: "loginStdin", line, state });
    writeToken();
    process.exit(0);
  });
  process.stdin.resume();
} else {
  log({ type: "invoke", args, cwd: process.cwd(), env });
  let authServer = null;
  let authenticateId = null;
  function send(message) {
    process.stdout.write(JSON.stringify(message) + "\\n");
  }
  function startBusinessAuth() {
    const state = env.FAKE_AGY_BUSINESS_STATE || "biz-" + profileHash().slice(0, 12);
    authServer = http.createServer((request, response) => {
      log({ type: "businessCallbackReceived", url: request.url });
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("ok");
      writeToken();
      try {
        authServer.close();
      } catch {}
      if (authenticateId !== null) {
        send({ jsonrpc: "2.0", id: authenticateId, result: {} });
      }
    });
    authServer.listen(0, "127.0.0.1", () => {
      const address = authServer.address();
      const port = typeof address === "object" && address ? address.port : 0;
      const redirectUri = "http://127.0.0.1:" + port + "/";
      const url =
        "https://accounts.google.com/o/oauth2/v2/auth?response_type=code&redirect_uri=" +
        encodeURIComponent(redirectUri) +
        "&state=" +
        encodeURIComponent(state);
      process.stdout.write("Open the following link to authenticate the ACP server: " + url + "\\n");
    });
  }
  function handleMessage(message) {
    if (!message || typeof message !== "object") return;
    if (message.method === "initialize") {
      log({
        type: "initialize",
        clientInfo: message.params && message.params.clientInfo,
        env: process.env,
      });
      send({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: 1,
          agentInfo: {
            name: env.FAKE_AGY_SERVER_NAME || "agy",
            title: "Antigravity",
            version: env.FAKE_AGY_VERSION || "1.5.30",
          },
          agentCapabilities: { auth: { logout: true } },
        },
      });
      return;
    }
    if (message.method === "session/new") {
      log({ type: "sessionNew", params: message.params, cwd: process.cwd() });
      const sessionId = "fake-session-1";
      try {
        const dir = path.join(geminiDir, "antigravity-acp", "conversations");
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(
          path.join(dir, sessionId + ".db"),
          JSON.stringify({ cwd: message.params && message.params.cwd }),
        );
      } catch {}
      send({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          sessionId,
          configOptions: [
            {
              id: "model",
              name: "Model",
              type: "select",
              currentValue: "gemini-pro",
              options: [
                { value: "gemini-pro", name: "Gemini Pro" },
                { value: "gemini-flash", name: "Gemini Flash" },
              ],
            },
          ],
        },
      });
      return;
    }
    if (message.method === "session/set_config_option") {
      log({ type: "setConfigOption", params: message.params });
      const value = message.params && message.params.value;
      const levels =
        value === "gemini-flash"
          ? [
              { value: "low", name: "Low" },
              { value: "high", name: "High" },
            ]
          : [
              { value: "low", name: "Low" },
              { value: "medium", name: "Medium" },
              { value: "high", name: "High" },
            ];
      send({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          configOptions: [
            {
              id: "thought_level",
              name: "Thinking Level",
              type: "select",
              currentValue: levels[0].value,
              options: levels,
            },
          ],
        },
      });
      return;
    }
    if (message.method === "authenticate") {
      authenticateId = message.id;
      log({ type: "authenticate", params: message.params });
      startBusinessAuth();
    }
  }
  process.stdin.setEncoding("utf8");
  let inputBuffer = "";
  process.stdin.on("data", (chunk) => {
    inputBuffer += chunk;
    let index = inputBuffer.indexOf("\\n");
    while (index !== -1) {
      const line = inputBuffer.slice(0, index).replace(/\\r$/, "");
      inputBuffer = inputBuffer.slice(index + 1);
      if (line.trim()) {
        try {
          handleMessage(JSON.parse(line));
        } catch {}
      }
      index = inputBuffer.indexOf("\\n");
    }
  });
  process.stdin.on("end", () => process.exit(0));
  process.on("SIGTERM", () => process.exit(0));
}
`;

interface TempContext {
  readonly root: string;
  readonly zcodeHome: string;
  readonly binDir: string;
  readonly stubPath: string;
  readonly logFile: string;
  readonly baseEnv: Record<string, string | undefined>;
}

let temp: TempContext | null = null;

async function writeFakeAgy(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const scriptPath = join(dir, "fake-agy.mjs");
  await writeFile(scriptPath, FAKE_AGY_SOURCE, "utf8");
  if (process.platform === "win32") {
    const cmdPath = join(dir, "agy.cmd");
    await writeFile(cmdPath, `@echo off\r\nnode "${scriptPath}" %*\r\n`, "utf8");
    return cmdPath;
  }
  const wrapperPath = join(dir, "agy");
  await writeFile(wrapperPath, `#!/bin/sh\nexec node "${scriptPath}" "$@"\n`, "utf8");
  const { chmod } = await import("node:fs/promises");
  await chmod(wrapperPath, 0o755);
  return wrapperPath;
}

async function setupTemp(extraBin = true): Promise<TempContext> {
  const root = await mkdtemp(join(tmpdir(), "zcode-antigravity-test-"));
  const zcodeHome = join(root, "zcode-home");
  const binDir = join(root, "bin");
  const stubPath = await writeFakeAgy(binDir);
  const logFile = join(root, "fake-agy.log");
  const baseEnv: Record<string, string | undefined> = {
    ...process.env,
    PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
    FAKE_AGY_LOG: logFile,
    GEMINI_API_KEY: "host-gemini-secret",
    GOOGLE_APPLICATION_CREDENTIALS: "/host/google-creds.json",
    GOOGLE_CLOUD_PROJECT: "host-project",
    VERTEX_AI_PROJECT: "host-vertex",
    CLOUDSDK_CORE_PROJECT: "host-cloudsdk",
    GCLOUD_PROJECT: "host-gcloud",
    CHROME_USER_DATA_DIR: "/host/chrome",
    CHROMIUM_PATH: "/host/chromium",
    BROWSER: "/host/browser",
    ANTIGRAVITY_HOST_TOKEN: "host-antigravity",
  };
  if (!extraBin) baseEnv.PATH = process.env.PATH ?? "";
  temp = { root, zcodeHome, binDir, stubPath, logFile, baseEnv };
  return temp;
}

async function readLogEntries(logFile: string): Promise<Array<Record<string, unknown>>> {
  try {
    const text = await readFile(logFile, "utf8");
    return text
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

async function readTreeText(dir: string): Promise<string> {
  let text = "";
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) text += await readTreeText(full);
    else if (entry.isFile()) text += await readFile(full, "utf8").catch(() => "");
  }
  return text;
}

function createMemoryCredentialStore(): AntigravityCredentialStore & {
  readonly values: Map<string, string>;
} {
  const values = new Map<string, string>();
  return {
    values,
    async load(key) {
      return values.get(key) ?? null;
    },
    async save(key, value) {
      values.set(key, value);
    },
    async delete(key) {
      values.delete(key);
    },
  };
}

function fullModelConfig(reasoningValues: string[]) {
  return parseModelConfig({
    enabled: true,
    properties: {
      requiresMfjsToolSchema: false,
      contextWindow: 1_000_000,
      inputFormat: {
        supportsText: true,
        supportsImage: true,
        supportsVideo: false,
        supportsAudio: false,
        supportsPdf: true,
      },
      outputFormat: { supportsText: true },
      supportsToolCall: true,
      supportsJsonSchemaOutput: false,
      supportsNativeWebSearch: false,
      supportsMidConversationSystem: false,
    },
    optionSpecs: {
      reasoningLevel: { values: reasoningValues, map: "{}" },
      maxOutputTokens: { max: 65_536, map: "{}" },
    },
  });
}

beforeEach(async () => {
  await setupTemp();
});

afterEach(async () => {
  const current = temp;
  temp = null;
  if (current) {
    await rm(current.root, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
  }
});

describe("Antigravity Ticket 01 acceptance", () => {
  it("1. provider config schema round-trips, overlays, validates, and resolves independent accounts", () => {
    const config = new ProviderConfig({
      group: "standard-personal",
      access: new AntigravityProfileAccessConfig({
        profileId: "acct-a",
        authMethod: "oauth-personal",
        accountEmail: "a@example.com",
      }),
      api: new ProviderApiConfig({
        type: "antigravity-acp",
        baseUrl: "https://antigravity.google/acp",
      }),
      personalModelIds: ["gemini-pro"],
      modelOrder: ["gemini-pro"],
    });
    expect(config.validateComplete()).toEqual([]);
    const roundTripped = parseProviderConfig(JSON.parse(JSON.stringify(config.toJSON())));
    expect(roundTripped.toJSON()).toEqual(config.toJSON());
    const incomplete = parseProviderConfig({
      group: "standard-personal",
      access: { type: "antigravity-profile" },
    });
    expect(incomplete.validateComplete().length).toBeGreaterThan(0);
    expect(() =>
      parseProviderConfig({
        access: { type: "antigravity-profile", profileId: "a", authMethod: "invalid" },
      }),
    ).toThrow();
    const overlaid = parseProviderConfig({
      group: "standard-personal",
      access: {
        type: "antigravity-profile",
        profileId: "acct-a",
        authMethod: "oauth-personal",
        displayName: "Work",
      },
    }).overlay(
      parseProviderConfig({
        access: {
          type: "antigravity-profile",
          authMethod: "gemini-api-key",
          accountEmail: "a@example.com",
        },
      }),
    );
    expect(overlaid.access?.type).toBe("antigravity-profile");
    expect((overlaid.access as AntigravityProfileAccessConfig).profileId).toBe("acct-a");
    expect((overlaid.access as AntigravityProfileAccessConfig).authMethod).toBe("gemini-api-key");
    expect((overlaid.access as AntigravityProfileAccessConfig).displayName).toBe("Work");

    const providers = new ProviderConfigMap([
      {
        providerId: "antigravity-profile-acct-a",
        providerName: "Antigravity A",
        enabled: true,
        config: new ProviderConfig({
          group: "standard-personal",
          access: new AntigravityProfileAccessConfig({
            profileId: "acct-a",
            authMethod: "oauth-personal",
            accountEmail: "a@example.com",
          }),
          api: new ProviderApiConfig({
            type: "antigravity-acp",
            baseUrl: "https://antigravity.google/acp",
          }),
          personalModelIds: ["gemini-pro"],
          modelOrder: ["gemini-pro"],
        }),
      },
      {
        providerId: "antigravity-profile-acct-b",
        providerName: "Antigravity B",
        enabled: true,
        config: new ProviderConfig({
          group: "standard-personal",
          access: new AntigravityProfileAccessConfig({
            profileId: "acct-b",
            authMethod: "gemini-api-key",
            accountEmail: "b@example.com",
          }),
          api: new ProviderApiConfig({
            type: "antigravity-acp",
            baseUrl: "https://antigravity.google/acp",
          }),
          personalModelIds: ["gemini-flash"],
          modelOrder: ["gemini-flash"],
        }),
      },
    ]);
    const decoded = parsePersonalProviderConfigMap({
      providerRules: providers.toJSON(),
    });
    expect(decoded.keys().sort()).toEqual([
      "antigravity-profile-acct-a",
      "antigravity-profile-acct-b",
    ]);
    let models = ModelConfigRules.empty()
      .setExact("antigravity-profile-acct-a", "gemini-pro", fullModelConfig(["low", "high"]))
      .setExact("antigravity-profile-acct-b", "gemini-flash", fullModelConfig(["low"]));
    const resolution = new ProviderConfigResolver().resolve({
      zcodeBuiltinProviders: ProviderConfigMap.empty(),
      personalProviders: decoded,
      zcodeBuiltinModelRules: ModelConfigRules.empty(),
      personalModels: models,
      accountProviders: ProviderConfigMap.empty(),
    });
    expect(resolution.registryProviders).toHaveLength(2);
    expect(
      resolution.registryProviders.map((provider) => ({
        providerId: provider.providerId,
        accessType: provider.config.access.type,
        modelIds: provider.models.map((model) => model.modelId),
        reasoning: provider.models[0]?.config.optionSpecs.reasoningLevel.values ?? [],
      })),
    ).toEqual([
      {
        providerId: "antigravity-profile-acct-a",
        accessType: "antigravity-profile",
        modelIds: ["gemini-pro"],
        reasoning: ["low", "high"],
      },
      {
        providerId: "antigravity-profile-acct-b",
        accessType: "antigravity-profile",
        modelIds: ["gemini-flash"],
        reasoning: ["low"],
      },
    ]);
  });

  it("2a. discovers agy in strict custom -> PATH -> managed order", async () => {
    const current = temp!;
    const customDir = join(current.root, "custom");
    const customPath = await writeFakeAgy(customDir);
    const pathDir = join(current.root, "path-bin");
    await writeFakeAgy(pathDir);
    const managedBinDir = join(current.zcodeHome, "v2", "antigravity", "bin");
    await mkdir(managedBinDir, { recursive: true });
    const managedName = process.platform === "win32" ? "agy.exe" : "agy";
    await writeFile(join(managedBinDir, managedName), "managed-binary");

    const withAll = await discoverAntigravityExecutable({
      zcodeHome: current.zcodeHome,
      customPathOverride: customPath,
      baseEnv: { ...current.baseEnv, PATH: pathDir },
      platform: process.platform,
      arch: process.arch,
      autoDownload: false,
    });
    expect(withAll.source).toBe("custom");
    expect(withAll.path).toBe(customPath);

    const fromPath = await discoverAntigravityExecutable({
      zcodeHome: current.zcodeHome,
      baseEnv: { ...current.baseEnv, PATH: pathDir },
      platform: process.platform,
      arch: process.arch,
      autoDownload: false,
    });
    expect(fromPath.source).toBe("path");
    expect(fromPath.path).toBe(join(pathDir, process.platform === "win32" ? "agy.cmd" : "agy"));

    const fromManaged = await discoverAntigravityExecutable({
      zcodeHome: current.zcodeHome,
      baseEnv: { ...current.baseEnv, PATH: join(current.root, "empty-path") },
      platform: process.platform,
      arch: process.arch,
      autoDownload: false,
    });
    expect(fromManaged.source).toBe("managed");
    expect(fromManaged.path).toBe(join(managedBinDir, managedName));
  });

  it("2b. managed download enforces official hosts and SHA-512, then promotes atomically", async () => {
    const current = temp!;
    const platform = process.platform;
    const arch = process.arch;
    const target =
      (platform === "win32" ? "windows" : platform) + "_" + (arch === "x64" ? "amd64" : "arm64");
    const manifestUrl = `${ANTIGRAVITY_CLI_MANIFEST_BASE}/${target}.json`;
    const bytes = Buffer.from("official-agy-binary-payload");
    const sha512 = createHash("sha512").update(bytes).digest("hex");
    const pkgName = platform === "win32" ? "cli_windows_x64.exe" : `cli_${platform}_${arch}`;
    const folder = `${platform === "win32" ? "windows" : platform}-${arch === "arm64" ? "arm" : "x64"}`;
    const officialUrl = `https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.30-1/${folder}/${pkgName}`;

    expect(() => assertOfficialAntigravityManifestUrl(manifestUrl)).not.toThrow();
    expect(() =>
      assertOfficialAntigravityManifestUrl("https://evil.example/manifests/x.json"),
    ).toThrow();
    expect(() =>
      assertOfficialAntigravityManifestUrl(manifestUrl.replace("https:", "http:")),
    ).toThrow();
    expect(() => assertOfficialAntigravityDownloadUrl(officialUrl)).not.toThrow();
    expect(() =>
      assertOfficialAntigravityDownloadUrl(
        "https://evil.example/antigravity-public/antigravity-cli/x",
      ),
    ).toThrow();
    expect(() =>
      assertOfficialAntigravityDownloadUrl("https://storage.googleapis.com/other-bucket/x"),
    ).toThrow();

    const makeFetch = (sha512Value: string, downloadUrl = officialUrl) => {
      return (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === manifestUrl) {
          return new Response(
            JSON.stringify({ version: "1.5.30", url: downloadUrl, sha512: sha512Value }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url === downloadUrl) {
          return new Response(bytes, { status: 200 });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;
    };

    await expect(
      downloadManagedAntigravity({
        zcodeHome: current.zcodeHome,
        platform,
        arch,
        fetchImpl: makeFetch("0".repeat(128)),
      }),
    ).rejects.toThrow(/SHA-512/);

    await expect(
      downloadManagedAntigravity({
        zcodeHome: current.zcodeHome,
        platform,
        arch,
        fetchImpl: makeFetch(
          sha512,
          "https://evil.example/antigravity-public/antigravity-cli/1.5.30-1/x",
        ),
      }),
    ).rejects.toThrow(/官方|下载/);

    const downloaded = await downloadManagedAntigravity({
      zcodeHome: current.zcodeHome,
      platform,
      arch,
      fetchImpl: makeFetch(sha512),
    });
    expect(downloaded.source).toBe("managed");
    expect(downloaded.version).toBe("1.5.30");
    expect(await readFile(downloaded.path)).toEqual(bytes);
    if (platform !== "win32") {
      const info = await stat(downloaded.path);
      expect(info.mode & 0o222).toBe(0);
      expect(info.mode & 0o777).toBe(0o555);
    }
  });

  it("2c. ACP initialize verifies official identity, honest clientInfo and version gate", async () => {
    const current = temp!;
    const ok = await verifyAntigravityAcpRuntime({
      executablePath: current.stubPath,
      zcodeHome: current.zcodeHome,
      profileId: "acct-init",
      baseEnv: current.baseEnv,
      clientVersion: "9.9.9-test",
    });
    expect(ok.version).toBe("1.5.30");
    expect(ok.clientInfo).toEqual({ name: "zeno", version: "9.9.9-test" });
    expect(ok.capabilities.supportsPromptSteering).toBe(true);
    expect(ok.capabilities.supportsEagerMcpServers).toBe(true);
    expect(ok.capabilities.supportsLogout).toBe(true);
    const initEntries = (await readLogEntries(current.logFile)).filter(
      (entry) => entry.type === "initialize",
    );
    expect((initEntries[0]?.clientInfo as { name: string }).name).toBe("zeno");

    await expect(
      verifyAntigravityAcpRuntime({
        executablePath: current.stubPath,
        zcodeHome: current.zcodeHome,
        profileId: "acct-old",
        baseEnv: { ...current.baseEnv, FAKE_AGY_VERSION: "1.5.0" },
      }),
    ).rejects.toThrow(/1\.5\.1/);

    const accepted = await verifyAntigravityAcpRuntime({
      executablePath: current.stubPath,
      zcodeHome: current.zcodeHome,
      profileId: "acct-min",
      baseEnv: { ...current.baseEnv, FAKE_AGY_VERSION: "1.5.1" },
    });
    expect(accepted.version).toBe("1.5.1");
    expect(accepted.capabilities.supportsPromptSteering).toBe(true);
    expect(accepted.capabilities.supportsEagerMcpServers).toBe(false);

    await expect(
      verifyAntigravityAcpRuntime({
        executablePath: current.stubPath,
        zcodeHome: current.zcodeHome,
        profileId: "acct-evil",
        baseEnv: { ...current.baseEnv, FAKE_AGY_SERVER_NAME: "spoofed-editor" },
      }),
    ).rejects.toThrow(/非官方|身份/);
  });

  it("3. scrubs host env, hashes profile ids and fixes ACP args", async () => {
    const current = temp!;
    const profileDir = resolveAntigravityProfileDir(current.zcodeHome, "Account-A");
    const expectedHash = createHash("sha256").update("Account-A").digest("hex");
    expect(profileDir).toBe(join(current.zcodeHome, "v2", "antigravity", "profiles", expectedHash));
    expect(resolveAntigravityProfileDir(current.zcodeHome, "account-a")).not.toBe(profileDir);
    expect(buildAntigravityAcpArgs("/profile", "/profile/acp.log", ["--login"])).toEqual([
      "acp",
      "--gemini-dir",
      "/profile",
      "--app-data-dir",
      "antigravity-acp",
      "--log-file",
      "/profile/acp.log",
      "--login",
    ]);
    const scrubbed = buildScrubbedAntigravityEnv(current.baseEnv, {
      authMethod: "oauth-personal",
      managedEnv: { GEMINI_API_KEY: "managed-key" },
    });
    expect(scrubbed.GEMINI_API_KEY).toBe("managed-key");
    for (const key of [
      "GOOGLE_APPLICATION_CREDENTIALS",
      "GOOGLE_CLOUD_PROJECT",
      "VERTEX_AI_PROJECT",
      "CLOUDSDK_CORE_PROJECT",
      "GCLOUD_PROJECT",
      "CHROME_USER_DATA_DIR",
      "CHROMIUM_PATH",
      "BROWSER",
      "ANTIGRAVITY_HOST_TOKEN",
    ]) {
      expect(scrubbed[key]).toBeUndefined();
    }
    expect(scrubbed.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
    expect(scrubbed.AGY_ACP_FORCE_FILE_STORAGE).toBe("1");
    expect(scrubbed.SSH_CONNECTION).toBe("127.0.0.1 0 127.0.0.1 0");
    const preservedSsh = buildScrubbedAntigravityEnv(
      { ...current.baseEnv, SSH_CONNECTION: "10.0.0.1 1 10.0.0.2 2" },
      { authMethod: "oauth-personal" },
    );
    expect(preservedSsh.SSH_CONNECTION).toBe("10.0.0.1 1 10.0.0.2 2");
    const nonPersonalBase: Record<string, string | undefined> = { ...current.baseEnv };
    delete nonPersonalBase.SSH_CONNECTION;
    const nonPersonal = buildScrubbedAntigravityEnv(nonPersonalBase, {
      authMethod: "gemini-api-key",
      managedEnv: { GEMINI_API_KEY: "k" },
    });
    expect(nonPersonal.SSH_CONNECTION).toBeUndefined();
    expect(nonPersonal.AGY_ACP_FORCE_FILE_STORAGE).toBeUndefined();
    expect(nonPersonal.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
  });

  it("4. isolates multiple oauth-personal accounts with file storage and validates login responses", async () => {
    const current = temp!;
    const store = createMemoryCredentialStore();
    const service = new AntigravityAuthService({
      zcodeHome: current.zcodeHome,
      executablePath: current.stubPath,
      credentialStore: store,
      baseEnv: current.baseEnv,
    });
    const accountA = await service.startPersonalLogin("acct-a");
    const accountB = await service.startPersonalLogin("acct-b");
    expect(accountA.state).not.toBe(accountB.state);
    expect(accountA.redirectUri).toBe("https://antigravity.google/oauth-callback");

    // Invalid callback URL state must be rejected before writing to stdin.
    await expect(
      accountA.submitResponse(
        `${accountA.redirectUri}?state=${accountA.state}-wrong&code=bad-code`,
      ),
    ).rejects.toThrow(/无效|state/);

    const callbackUrl = `${accountA.redirectUri}?state=${encodeURIComponent(accountA.state)}&code=code-a`;
    const completionA = await accountA.submitResponse(callbackUrl);
    const completionB = await accountB.submitResponse("code-b");
    expect(completionA.authMethod).toBe("oauth-personal");
    expect(completionB.authMethod).toBe("oauth-personal");
    expect(completionA.accountEmail).not.toBe(completionB.accountEmail);

    const tokenA = JSON.parse(
      await readFile(
        join(
          resolveAntigravityProfileDir(current.zcodeHome, "acct-a"),
          "antigravity-acp",
          "antigravity-oauth-token",
        ),
        "utf8",
      ),
    ) as { token: string; id_token_email: string };
    const tokenB = JSON.parse(
      await readFile(
        join(
          resolveAntigravityProfileDir(current.zcodeHome, "acct-b"),
          "antigravity-acp",
          "antigravity-oauth-token",
        ),
        "utf8",
      ),
    ) as { token: string; id_token_email: string };
    expect(tokenA.token).not.toBe(tokenB.token);
    expect(tokenA.id_token_email).not.toBe(tokenB.id_token_email);
    expect(store.values.has(antigravityCredentialKey("acct-a"))).toBe(true);
    expect(store.values.has(antigravityCredentialKey("acct-b"))).toBe(true);

    const entries = await readLogEntries(current.logFile);
    const loginInvokes = entries.filter(
      (entry) =>
        entry.type === "invoke" &&
        Array.isArray(entry.args) &&
        (entry.args as string[]).includes("--login"),
    );
    expect(loginInvokes).toHaveLength(2);
    for (const entry of loginInvokes) {
      const args = entry.args as string[];
      expect(args).toContain("--gemini-dir");
      expect(args).toContain("--app-data-dir");
      expect(args[args.indexOf("--app-data-dir") + 1]).toBe("antigravity-acp");
      const env = entry.env as Record<string, string>;
      expect(env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
      expect(env.AGY_ACP_FORCE_FILE_STORAGE).toBe("1");
      expect(env.SSH_CONNECTION).toBe("127.0.0.1 0 127.0.0.1 0");
      expect(env.GEMINI_API_KEY).toBeUndefined();
      expect(env.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined();
      expect(env.BROWSER).toBeUndefined();
    }
    const stdinEntries = entries.filter((entry) => entry.type === "loginStdin");
    expect(stdinEntries.map((entry) => entry.line)).toEqual(
      expect.arrayContaining([callbackUrl, "code-b"]),
    );

    const invalidService = new AntigravityAuthService({
      zcodeHome: current.zcodeHome,
      executablePath: current.stubPath,
      credentialStore: createMemoryCredentialStore(),
      baseEnv: { ...current.baseEnv, FAKE_AGY_INVALID_AUTH_URL: "1" },
    });
    await expect(invalidService.startPersonalLogin("acct-invalid")).rejects.toThrow(/无效|Google/);
  });

  it("5a. verifies and forwards oauth-business loopback callbacks", async () => {
    const current = temp!;
    const store = createMemoryCredentialStore();
    const service = new AntigravityAuthService({
      zcodeHome: current.zcodeHome,
      executablePath: current.stubPath,
      credentialStore: store,
      baseEnv: { ...current.baseEnv, FAKE_AGY_BUSINESS_STATE: "business-state-1" },
    });
    const handle = await service.startBusinessLogin("acct-business", {
      gcpProject: "proj-1",
      gcpLocation: "us-central1",
    });
    expect(handle.state).toBe("business-state-1");
    expect(handle.callbackUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    const pending = handle.waitForCompletion();

    const badResponse = await fetch(`${handle.callbackUrl}?state=wrong&code=abc`);
    expect(badResponse.status).toBe(400);
    await expect(pending).rejects.toThrow(/state/);

    const second = await service.startBusinessLogin("acct-business-2");
    const secondCompletion = second.waitForCompletion();
    const goodResponse = await fetch(
      `${second.callbackUrl}?state=${encodeURIComponent(second.state)}&code=biz-code`,
    );
    expect(goodResponse.status).toBe(200);
    const completion = await secondCompletion;
    expect(completion.authMethod).toBe("oauth-business");
    expect(store.values.has(antigravityCredentialKey("acct-business-2"))).toBe(true);
    const entries = await readLogEntries(current.logFile);
    const forwarded = entries.filter((entry) => entry.type === "businessCallbackReceived");
    expect(forwarded.some((entry) => String(entry.url).includes("state=" + second.state))).toBe(
      true,
    );
  });

  it("5b. stores API keys encrypted and injects them only at spawn time", async () => {
    const current = temp!;
    const store = createMemoryCredentialStore();
    const service = new AntigravityAuthService({
      zcodeHome: current.zcodeHome,
      executablePath: current.stubPath,
      credentialStore: store,
      baseEnv: current.baseEnv,
    });
    const geminiSecret = "AIza-gemini-secret-never-on-disk";
    await service.saveApiKeyCredential("acct-gemini", {
      authMethod: "gemini-api-key",
      apiKey: geminiSecret,
    });
    const agentSecret = "AIza-agent-platform-secret";
    await service.saveApiKeyCredential("acct-agent", {
      authMethod: "agent-platform",
      apiKey: agentSecret,
      gcpProject: "proj-x",
      gcpLocation: "europe-west4",
    });
    expect(store.values.get(antigravityCredentialKey("acct-gemini"))).toContain(geminiSecret);
    expect(store.values.get(antigravityCredentialKey("acct-agent"))).toContain(agentSecret);

    const geminiDir = resolveAntigravityProfileDir(current.zcodeHome, "acct-gemini");
    const agentDir = resolveAntigravityProfileDir(current.zcodeHome, "acct-agent");
    const geminiTree = await readTreeText(geminiDir);
    const agentTree = await readTreeText(agentDir);
    expect(geminiTree).not.toContain(geminiSecret);
    expect(agentTree).not.toContain(agentSecret);
    const geminiSettings = JSON.parse(
      await readFile(join(geminiDir, "antigravity-acp", "settings.json"), "utf8"),
    ) as { auth: { type: string } };
    expect(geminiSettings.auth.type).toBe("gemini-api-key");
    expect(JSON.stringify(geminiSettings)).not.toContain("apiKey");

    const geminiEnv = await service.buildAccountEnvironment("acct-gemini");
    expect(geminiEnv.GEMINI_API_KEY).toBe(geminiSecret);
    expect(geminiEnv.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined();
    expect(geminiEnv.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
    const agentEnv = await service.buildAccountEnvironment("acct-agent");
    expect(agentEnv.GOOGLE_API_KEY).toBe(agentSecret);
    expect(agentEnv.GEMINI_API_KEY).toBeUndefined();
  });

  it("6. probes ephemeral model catalog and cleans verified temp session files", async () => {
    const current = temp!;
    const profileId = "acct-catalog";
    const profileDir = resolveAntigravityProfileDir(current.zcodeHome, profileId);
    const conversationsDir = join(profileDir, "antigravity-acp", "conversations");
    await mkdir(conversationsDir, { recursive: true });
    await writeFile(join(conversationsDir, "foreign-session.db"), "keep-me");

    const result = await probeAntigravityModelCatalog({
      executablePath: current.stubPath,
      zcodeHome: current.zcodeHome,
      profileId,
      baseEnv: current.baseEnv,
    });
    expect(
      result.models.map((model) => ({
        modelId: model.modelId,
        levels: model.thoughtLevels.map((level) => level.value),
      })),
    ).toEqual([
      { modelId: "gemini-pro", levels: ["low", "medium", "high"] },
      { modelId: "gemini-flash", levels: ["low", "high"] },
    ]);
    expect(result.cleanup.verified).toBe(true);
    expect(result.cleanup.removedFiles.some((file) => file.endsWith("fake-session-1.db"))).toBe(
      true,
    );
    expect(result.cleanup.skippedFiles).toEqual([]);
    await expect(access(join(conversationsDir, "fake-session-1.db"))).rejects.toThrow();
    expect(await readFile(join(conversationsDir, "foreign-session.db"), "utf8")).toBe("keep-me");
    const entries = await readLogEntries(current.logFile);
    const sessionEntry = entries.find((entry) => entry.type === "sessionNew");
    const tempCwd = (sessionEntry?.params as { cwd?: string } | undefined)?.cwd;
    expect(tempCwd).toBeTruthy();
    await expect(access(tempCwd!)).rejects.toThrow();
    expect(entries.filter((entry) => entry.type === "setConfigOption")).toHaveLength(2);
  });

  it("7. reads isolated throttled quota and rejects cross-account mislabeling", async () => {
    const current = temp!;
    const profileId = "acct-quota";
    const profileDir = resolveAntigravityProfileDir(current.zcodeHome, profileId);
    const acpDir = join(profileDir, "antigravity-acp");
    await mkdir(acpDir, { recursive: true });
    const tokenContent = JSON.stringify({
      id_token_email: "quota-user@example.com",
      token: "quota-token",
    });
    await writeFile(join(acpDir, "antigravity-oauth-token"), tokenContent);
    const tokenSha = createHash("sha256").update(tokenContent).digest("hex");
    let clock = 1_000_000;
    const probe = new AntigravityQuotaProbe({
      executablePath: current.stubPath,
      zcodeHome: current.zcodeHome,
      baseEnv: current.baseEnv,
      now: () => clock,
    });
    expect(ANTIGRAVITY_QUOTA_DEFAULT_MIN_INTERVAL_MS).toBe(5 * 60 * 1000);
    expect(
      () =>
        new AntigravityQuotaProbe({
          executablePath: current.stubPath,
          zcodeHome: current.zcodeHome,
          minIntervalMs: 1_000,
        }),
    ).toThrow();
    const first = await probe.readQuota({
      profileId,
      expectedEmail: "quota-user@example.com",
      expectedTokenSha256: tokenSha,
    });
    expect(first.throttled).toBe(false);
    expect(first.email).toBe("quota-user@example.com");
    expect(first.tokenSha256).toBe(tokenSha);
    expect(first.windows[0]).toMatchObject({
      id: "gemini-5h",
      usedPercent: 50,
    });
    const usageEntries = (await readLogEntries(current.logFile)).filter(
      (entry) => entry.type === "usage",
    );
    expect(usageEntries).toHaveLength(1);
    const tempHome = String(usageEntries[0]?.home);
    expect(tempHome).not.toBe(profileDir);
    expect(usageEntries[0]?.forceFileTokenStorage).toBe("1");
    expect(usageEntries[0]?.sshConnection).toBe("127.0.0.1 0 127.0.0.1 0");
    expect(usageEntries[0]?.entries).toEqual(["antigravity-oauth-token"]);
    await expect(access(tempHome)).rejects.toThrow();

    const second = await probe.readQuota({
      profileId,
      expectedEmail: "quota-user@example.com",
      expectedTokenSha256: tokenSha,
    });
    expect(second.throttled).toBe(true);
    expect(
      (await readLogEntries(current.logFile)).filter((entry) => entry.type === "usage"),
    ).toHaveLength(1);

    await expect(
      probe.readQuota({
        profileId: "acct-other",
        profileDir,
        expectedEmail: "someone-else@example.com",
        expectedTokenSha256: null,
      }),
    ).rejects.toThrow(/邮箱|跨账号/);
    probe.clearThrottle(profileId);
    await expect(
      probe.readQuota({
        profileId,
        expectedEmail: null,
        expectedTokenSha256: "0".repeat(64),
      }),
    ).rejects.toThrow(/token|跨账号/);

    clock += ANTIGRAVITY_QUOTA_DEFAULT_MIN_INTERVAL_MS;
    const third = await probe.readQuota({
      profileId,
      expectedEmail: "quota-user@example.com",
      expectedTokenSha256: tokenSha,
    });
    expect(third.throttled).toBe(false);
    expect(
      (await readLogEntries(current.logFile)).filter((entry) => entry.type === "usage"),
    ).toHaveLength(3);
  });

  it("8. logout stops only the target account processes and clears only its credentials", async () => {
    const current = temp!;
    const store = createMemoryCredentialStore();
    const service = new AntigravityAuthService({
      zcodeHome: current.zcodeHome,
      executablePath: current.stubPath,
      credentialStore: store,
      baseEnv: current.baseEnv,
    });
    // Seed stored credentials + token files for both accounts, plus a sibling-only
    // file and the shared managed runtime binary that lives outside profiles/.
    const sharedRuntimePath = join(
      resolveAntigravityManagedRoot(current.zcodeHome),
      "bin",
      process.platform === "win32" ? "agy.exe" : "agy",
    );
    await mkdir(join(resolveAntigravityManagedRoot(current.zcodeHome), "bin"), {
      recursive: true,
    });
    await writeFile(sharedRuntimePath, "shared-runtime-binary", "utf8");
    for (const profileId of ["acct-logout-a", "acct-logout-b"]) {
      const profileDir = resolveAntigravityProfileDir(current.zcodeHome, profileId);
      const acpDir = join(profileDir, "antigravity-acp");
      await mkdir(acpDir, { recursive: true });
      await writeFile(
        join(acpDir, "antigravity-oauth-token"),
        JSON.stringify({ id_token_email: `${profileId}@example.com`, token: profileId }),
      );
      await writeFile(join(profileDir, "profile-marker.txt"), profileId, "utf8");
      await store.save(
        antigravityCredentialKey(profileId),
        JSON.stringify({
          authMethod: "oauth-personal",
          accountEmail: `${profileId}@example.com`,
          tokenSha256: "placeholder",
        }),
      );
    }
    const loginA = await service.startPersonalLogin("acct-logout-a");
    const loginB = await service.startPersonalLogin("acct-logout-b");
    expect(service.getActiveProcessCount("acct-logout-a")).toBe(1);
    expect(service.getActiveProcessCount("acct-logout-b")).toBe(1);
    const pendingA = loginA.waitForCompletion();
    const pendingB = loginB.waitForCompletion();

    const logoutResult = await service.logoutAccount("acct-logout-a");
    expect(logoutResult.stoppedProcesses).toBe(1);
    expect(logoutResult.removedTokenFiles).toContain("antigravity-oauth-token");
    expect(service.getActiveProcessCount("acct-logout-a")).toBe(0);
    expect(service.getActiveProcessCount("acct-logout-b")).toBe(1);
    expect(store.values.has(antigravityCredentialKey("acct-a"))).toBe(false);
    expect(store.values.has(antigravityCredentialKey("acct-logout-a"))).toBe(false);
    expect(store.values.has(antigravityCredentialKey("acct-logout-b"))).toBe(true);
    await expect(pendingA).rejects.toThrow();
    await expect(
      stat(resolveAntigravityProfileDir(current.zcodeHome, "acct-logout-a")),
    ).rejects.toThrow();
    const tokenBPath = join(
      resolveAntigravityProfileDir(current.zcodeHome, "acct-logout-b"),
      "antigravity-acp",
      "antigravity-oauth-token",
    );
    expect(JSON.parse(await readFile(tokenBPath, "utf8")).token).toBe("acct-logout-b");
    expect(
      await readFile(
        join(
          resolveAntigravityProfileDir(current.zcodeHome, "acct-logout-b"),
          "profile-marker.txt",
        ),
        "utf8",
      ),
    ).toBe("acct-logout-b");
    expect(await readFile(sharedRuntimePath, "utf8")).toBe("shared-runtime-binary");

    const completionB = await loginB.submitResponse("code-b");
    expect(completionB.credentialSaved).toBe(true);
    await expect(pendingB).resolves.toMatchObject({ profileId: "acct-logout-b" });
  });

  it("9. generates unique ag-* profile ids for omitted or blank input and preserves explicit ids", () => {
    const generatedFromOmitted = resolveOrGenerateAntigravityProfileId();
    const generatedFromBlank = resolveOrGenerateAntigravityProfileId("   ");
    expect(generatedFromOmitted).toMatch(/^ag-[0-9a-f]{12}$/);
    expect(generatedFromBlank).toMatch(/^ag-[0-9a-f]{12}$/);
    expect(generatedFromOmitted).not.toBe(generatedFromBlank);
    expect(resolveOrGenerateAntigravityProfileId("  acct-explicit  ")).toBe("acct-explicit");
  });
});
