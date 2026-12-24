import { createHash } from "node:crypto";
import http from "node:http";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { PersonalProviderConfigRepository } from "@zcode/provider";
import {
  AntigravityAuthService,
  antigravityCredentialKey,
  applyAntigravityProxyEnv,
  buildAntigravityProxyEnv,
  convertWindowsProxyOverride,
  discoverAntigravityExecutable,
  downloadManagedAntigravity,
  resolveAntigravityManagedRoot,
  resolveAntigravityProfileDir,
  resolveEffectiveProxyConfig,
  resolveManagedAntigravityExecutablePath,
  type AntigravityCredentialStore,
} from "../../../../../packages/provider-node/src/index.js";
import {
  getAppConfigDir,
  getZCodeDataRootDir,
  setDataBaseDir,
} from "../../../../../packages/services/src/paths.js";
import { resolveZcodeHome } from "../../../../../packages/shared/src/node.js";
import {
  AntigravityAccountService,
  createAntigravityAccountRpcService,
  createAntigravityAccountService,
  type AntigravityAccountServiceOptions,
} from "../../../../../packages/services/src/model-provider/antigravityAccountService.js";
import {
  createDynamicProxyFetch,
  type DynamicProxyFetchHandle,
} from "../../../../../packages/services/src/providers/api/nodeApiNetwork.js";
import type { AntigravityLoginProgressEvent } from "../../../../../packages/services/src/model-provider/antigravityAccount.js";
import { AntigravityAcpProcessManager } from "../src/antigravity/acp-process-manager.js";

const OFFICIAL_DOWNLOAD_URL =
  "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.30/test-runtime-pkg";
const LARGE_CHUNK_BYTES = 600 * 1024; // > 512KB byte-step so progress is never throttled away

const FAKE_AGY_SOURCE = `
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const env = process.env;
const logFile = env.FAKE_AGY_LOG;

function log(entry) {
  if (!logFile) return;
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.appendFileSync(logFile, JSON.stringify(entry) + "\\n");
}

function readDelay() {
  try {
    return Number(JSON.parse(fs.readFileSync(env.FAKE_AGY_STATE_FILE, "utf8")).delayMs) || 0;
  } catch {
    return 0;
  }
}

process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));

if (args.includes("--login")) {
  const idx = args.indexOf("--gemini-dir");
  const profileDir = idx >= 0 ? args[idx + 1] : "profile";
  log({
    type: "login_start",
    httpProxy: env.HTTP_PROXY ?? null,
    httpsProxy: env.HTTPS_PROXY ?? null,
    noProxy: env.NO_PROXY ?? null,
  });
  const emitUrl = () => {
    const state = "state-" + path.basename(profileDir || "profile").slice(0, 12);
    const url =
      "https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=" +
      encodeURIComponent("https://antigravity.google/oauth-callback") +
      "&state=" +
      encodeURIComponent(state);
    if (env.FAKE_AGY_LOGIN_FORMAT === "v1.6.3") {
      const v163Url =
        "https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=fake-client.apps.googleusercontent.com&redirect_uri=" +
        encodeURIComponent("https://antigravity.google/oauth-callback") +
        "&response_type=code&scope=openid%20email&state=" +
        encodeURIComponent(state);
      // 复刻 agy v1.6.3 实测 stdout：多行提示 + 两空格缩进独立 URL 行（CRLF）+ 粘贴提示行。
      // 同时夹带包含 oauth2 字样但在行首不是 URL 的普通日志行，验证不会误触发失败。
      process.stdout.write(
        "Open this link in a browser to log in with Google:\\r\\n" +
          "\\r\\n" +
          "  Note: sign-in flow uses https://accounts.google.com/o/oauth2/ endpoint.\\r\\n" +
          "  " +
          (env.FAKE_AGY_STANDALONE_URL_OVERRIDE || v163Url) +
          "\\r\\n" +
          "\\r\\n" +
          "Then paste the authorization code, or the full URL of the page you land on, and press Enter:\\r\\n",
      );
      return;
    }
    process.stdout.write("Open the following link to authenticate the ACP server: " + url + "\\n");
  };
  const delay = readDelay();
  if (delay > 0) setTimeout(emitUrl, delay);
  else emitUrl();
  let loginInput = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    loginInput += chunk;
    const newlineIndex = loginInput.indexOf("\\n");
    if (newlineIndex === -1) return;
    const submittedLine = loginInput.slice(0, newlineIndex).trim();
    log({ type: "loginStdin", line: submittedLine });
    const tokenDir = path.join(profileDir, "antigravity-acp");
    fs.mkdirSync(tokenDir, { recursive: true });
    const email = "user-" + path.basename(profileDir).slice(0, 8) + "@example.com";
    fs.writeFileSync(
      path.join(tokenDir, "antigravity-oauth-token"),
      JSON.stringify({ id_token_email: email, token: "tok-" + path.basename(profileDir) }),
    );
    process.exit(0);
  });
  process.stdin.resume();
} else {
  let buffer = "";
  let authenticateId = null;
  let bizState = "biz-state";
  const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
  const emitBusinessUrl = () => {
    const redirect = encodeURIComponent("http://127.0.0.1:19234/");
    const url =
      "https://accounts.google.com/o/oauth2/v2/auth?response_type=code&redirect_uri=" +
      redirect +
      "&state=" +
      encodeURIComponent(bizState);
    process.stdout.write("Open the following link to authenticate the ACP server: " + url + "\\n");
  };
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let index = buffer.indexOf("\\n");
    while (index !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf("\\n");
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          log({
            type: "initialize",
            httpProxy: env.HTTP_PROXY ?? null,
            httpsProxy: env.HTTPS_PROXY ?? null,
            allProxy: env.ALL_PROXY ?? null,
            noProxy: env.NO_PROXY ?? null,
          });
          send({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentInfo: { name: "agy", version: "1.5.30" },
              agentCapabilities: {},
            },
          });
        } else if (msg.method === "authenticate") {
          authenticateId = msg.id;
          const delay = readDelay();
          if (delay > 0) setTimeout(emitBusinessUrl, delay);
          else emitBusinessUrl();
        } else if (typeof msg.id === "number") {
          send({ jsonrpc: "2.0", id: msg.id, result: {} });
        }
      } catch {}
    }
  });
  process.stdin.on("end", () => process.exit(0));
}
`;

const tempRoots: string[] = [];
const managers: AntigravityAcpProcessManager[] = [];
const httpServers: http.Server[] = [];
const fetchTransports: DynamicProxyFetchHandle[] = [];

afterEach(async () => {
  for (const manager of managers.splice(0)) {
    await manager.terminate(1_000).catch(() => undefined);
  }
  for (const transport of fetchTransports.splice(0)) {
    await transport.dispose().catch(() => undefined);
  }
  await Promise.all(
    httpServers.splice(0).map((server) =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }).catch(() => undefined),
    ),
  );
  for (const root of tempRoots.splice(0)) {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(
      () => undefined,
    );
  }
});

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "zcode-ag-proxy-cancel-"));
  tempRoots.push(root);
  return root;
}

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
  await chmod(wrapperPath, 0o755);
  return wrapperPath;
}

function envWithoutProxy(
  base: NodeJS.ProcessEnv = process.env,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...base };
  for (const key of [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "NO_PROXY",
    "no_proxy",
    "NODE_EXTRA_CA_CERTS",
    "ANTIGRAVITY_CLI_PATH",
  ]) {
    for (const actual of Object.keys(env)) {
      if (actual.toUpperCase() === key.toUpperCase()) delete env[actual];
    }
  }
  return env;
}

async function writeLoginState(root: string, delayMs: number): Promise<string> {
  const stateFile = join(root, "login-state.json");
  await writeFile(stateFile, JSON.stringify({ delayMs }), "utf8");
  return stateFile;
}

async function readLogLines(logFile: string): Promise<Array<Record<string, unknown>>> {
  const text = await readFile(logFile, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function waitForCondition(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 10_000,
): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error(`waitForCondition timed out after ${timeoutMs}ms`);
}

function createMemoryCredentialStore(): AntigravityCredentialStore {
  const values = new Map<string, string>();
  return {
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

function createAccountServiceOptions(
  root: string,
  overrides: Partial<AntigravityAccountServiceOptions> = {},
): AntigravityAccountServiceOptions {
  return {
    zcodeHome: join(root, "zcode-home"),
    credentialService: createMemoryCredentialStore(),
    personalProviderConfigRepository: {} as unknown as PersonalProviderConfigRepository,
    ...overrides,
  };
}

function makeDownloadUrlManifest() {
  return {
    version: "1.5.30",
    url: OFFICIAL_DOWNLOAD_URL,
    sha512: "",
  };
}

function isAbortError(error: unknown): boolean {
  return Boolean(
    error && typeof error === "object" && (error as { name?: string }).name === "AbortError",
  );
}

describe("Antigravity effective proxy resolution", () => {
  it("1. Zeno settings proxy wins over env and OS proxy without touching OS commands", async () => {
    let commandCalls = 0;
    const proxy = await resolveEffectiveProxyConfig({
      configured: {
        httpProxy: "http://settings-proxy:8080",
        httpProxyNoProxy: "localhost,.corp.internal",
        httpProxyCaCertPath: "/certs/corp-ca.pem",
      },
      env: { HTTPS_PROXY: "http://env-proxy:8080", HTTP_PROXY: "http://env-http:8081" },
      platform: "win32",
      runCommand: async () => {
        commandCalls += 1;
        return "";
      },
    });
    expect(proxy).toEqual({
      httpProxy: "http://settings-proxy:8080",
      noProxy: "localhost,.corp.internal",
      caCertPath: "/certs/corp-ca.pem",
      source: "settings",
    });
    expect(commandCalls).toBe(0);
  });

  it("2. env proxy (HTTPS_PROXY > HTTP_PROXY > ALL_PROXY, case-insensitive) beats system proxy", async () => {
    let commandCalls = 0;
    const runCommand = async () => {
      commandCalls += 1;
      throw new Error("should not query OS when env proxy set");
    };
    const httpsFirst = await resolveEffectiveProxyConfig({
      env: {
        HTTPS_PROXY: "http://https-proxy:8443",
        HTTP_PROXY: "http://http-proxy:8080",
        ALL_PROXY: "socks5://127.0.0.1:1080",
        NO_PROXY: "localhost,127.0.0.1",
      },
      platform: "win32",
      runCommand,
    });
    expect(httpsFirst).toEqual({
      httpProxy: "http://https-proxy:8443",
      noProxy: "localhost,127.0.0.1",
      source: "env",
    });

    const lowerHttp = await resolveEffectiveProxyConfig({
      env: { http_proxy: "proxy-host:8080", no_proxy: "a.test;b.test" },
      platform: "darwin",
      runCommand,
    });
    expect(lowerHttp.httpProxy).toBe("http://proxy-host:8080");
    expect(lowerHttp.noProxy).toBe("a.test,b.test");
    expect(lowerHttp.source).toBe("env");

    const allProxy = await resolveEffectiveProxyConfig({
      env: { ALL_PROXY: "socks5://127.0.0.1:1080" },
      platform: "linux",
      runCommand,
    });
    expect(allProxy.httpProxy).toBe("socks5://127.0.0.1:1080");
    expect(allProxy.source).toBe("env");
    expect(commandCalls).toBe(0);

    const childEnv = buildAntigravityProxyEnv(httpsFirst);
    expect(childEnv.HTTP_PROXY).toBe("http://https-proxy:8443");
    expect(childEnv.HTTPS_PROXY).toBe("http://https-proxy:8443");
    expect(childEnv.ALL_PROXY).toBe("http://https-proxy:8443");
    expect(childEnv.NO_PROXY).toBe("localhost,127.0.0.1");
    const applied = applyAntigravityProxyEnv(
      { HTTP_PROXY: "http://stale:1", http_proxy: "http://stale:2", KEEP_ME: "1" },
      { source: "direct" },
    );
    expect(applied).toEqual({ KEEP_ME: "1" });
  });

  it.each([
    ["127.0.0.1:7892", "http://127.0.0.1:7892"],
    ["http://127.0.0.1:7892", "http://127.0.0.1:7892"],
    ["http=127.0.0.1:7892;https=127.0.0.1:7893", "http://127.0.0.1:7893"],
    ["http=127.0.0.1:7892;https=127.0.0.1:7893", "http://127.0.0.1:7893"],
    ["socks=127.0.0.1:1080", "socks5://127.0.0.1:1080"],
  ])(
    "3. Windows Internet Settings ProxyServer %s resolves to %s with converted ProxyOverride",
    async (proxyServer, expectedProxy) => {
      const output = [
        "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
        "    ProxyEnable    REG_DWORD    0x1",
        `    ProxyServer    REG_SZ    ${proxyServer}`,
        "    ProxyOverride    REG_SZ    localhost;*.example.com;<local>",
      ].join("\r\n");
      const resolved = await resolveEffectiveProxyConfig({
        configured: { httpProxy: "   " },
        env: { PATH: "C:\\Windows\\System32" },
        platform: "win32",
        runCommand: async (file, args) => {
          expect(file).toBe("reg");
          expect(args.join(" ")).toContain("Internet Settings");
          return output;
        },
      });
      expect(resolved.source).toBe("system");
      expect(resolved.httpProxy).toBe(expectedProxy);
      expect(resolved.noProxy).toBeDefined();
      expect(resolved.noProxy).not.toContain(";");
      expect(resolved.noProxy).not.toContain("<local>");
      expect(resolved.noProxy).toContain(".example.com");
      expect(resolved.noProxy).toContain("localhost");
    },
  );

  it("3b. Windows ProxyEnable=0 and failing OS commands fall back to direct", async () => {
    const disabled = await resolveEffectiveProxyConfig({
      env: {},
      platform: "win32",
      runCommand: async () =>
        ["    ProxyEnable    REG_DWORD    0x0", "    ProxyServer    REG_SZ    127.0.0.1:7892"].join(
          "\r\n",
        ),
    });
    expect(disabled).toEqual({ source: "direct" });

    const failed = await resolveEffectiveProxyConfig({
      env: {},
      platform: "win32",
      runCommand: async () => {
        throw new Error("reg query timed out");
      },
    });
    expect(failed).toEqual({ source: "direct" });
    expect(convertWindowsProxyOverride("<local>;*.foo.com;bar.local")).toBe(
      "localhost,127.0.0.1,::1,.local,.foo.com,bar.local",
    );
  });

  it("4. macOS scutil --proxy prefers HTTPS, falls back to HTTP and reads ExceptionsList", async () => {
    const scutilHttps = `
<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : 169.254/16
  }
  HTTPEnable : 1
  HTTPProxy : 127.0.0.1
  HTTPPort : 7890
  HTTPSEnable : 1
  HTTPSProxy : 127.0.0.2
  HTTPSPort : 7891
}
`;
    const httpsPreferred = await resolveEffectiveProxyConfig({
      env: {},
      platform: "darwin",
      runCommand: async (file, args) => {
        expect(file).toBe("scutil");
        expect(args).toEqual(["--proxy"]);
        return scutilHttps;
      },
    });
    expect(httpsPreferred).toEqual({
      httpProxy: "http://127.0.0.2:7891",
      noProxy: ".local,169.254/16",
      source: "system",
    });

    const httpFallback = await resolveEffectiveProxyConfig({
      env: {},
      platform: "darwin",
      runCommand: async () => scutilHttps.replace("HTTPSEnable : 1", "HTTPSEnable : 0"),
    });
    expect(httpFallback.httpProxy).toBe("http://127.0.0.1:7890");
    expect(httpFallback.source).toBe("system");
  });

  it("4b. Linux follows env then direct without OS commands, and honors external abort", async () => {
    let called = 0;
    const linuxDirect = await resolveEffectiveProxyConfig({
      env: {},
      platform: "linux",
      runCommand: async () => {
        called += 1;
        return "";
      },
    });
    expect(linuxDirect).toEqual({ source: "direct" });
    expect(called).toBe(0);

    const controller = new AbortController();
    const pending = resolveEffectiveProxyConfig({
      env: {},
      platform: "darwin",
      signal: controller.signal,
      runCommand: async () => {
        controller.abort();
        throw new Error("aborted");
      },
    });
    const outcome = await pending.then(
      () => null,
      (error: unknown) => error,
    );
    expect(isAbortError(outcome)).toBe(true);
  });
});

describe("Antigravity dynamic undici proxy fetch", { timeout: 20_000 }, () => {
  it("5. routes via undici ProxyAgent, honors noProxy and re-reads options per fetch without caching", async () => {
    const proxySeen: string[] = [];
    let directHits = 0;
    const targetServer = http.createServer((_req, res) => {
      directHits += 1;
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("direct-response");
    });
    const proxyServer = http.createServer((req, res) => {
      proxySeen.push(req.url ?? "");
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("proxied-response");
    });
    // undici ProxyAgent 默认 proxyTunnel=true（HTTP 目标也走 CONNECT 隧道）。
    proxyServer.on("connect", (req, clientSocket, head) => {
      proxySeen.push(req.url ?? "");
      clientSocket.on("error", () => undefined);
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      let inner = Buffer.isBuffer(head) ? head.toString("utf8") : String(head ?? "");
      const onData = (chunk: Buffer) => {
        inner += chunk.toString("utf8");
        if (!inner.includes("\r\n\r\n")) return;
        clientSocket.off("data", onData);
        const body = "proxied-response";
        clientSocket.end(
          `HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
        );
      };
      clientSocket.on("data", onData);
    });
    httpServers.push(targetServer, proxyServer);
    const listen = (server: http.Server) =>
      new Promise<number>((resolve) => {
        server.listen(0, "127.0.0.1", () => {
          const address = server.address();
          resolve(typeof address === "object" && address ? address.port : 0);
        });
      });
    const targetPort = await listen(targetServer);
    const proxyPort = await listen(proxyServer);
    const targetUrl = `http://127.0.0.1:${targetPort}/file`;
    const proxyUrl = `http://127.0.0.1:${proxyPort}`;

    let currentOptions: { httpProxy?: string; noProxy?: string } = { httpProxy: proxyUrl };
    const transport = createDynamicProxyFetch(async () => currentOptions);
    fetchTransports.push(transport);

    const proxied = await (await transport.fetch("http://download.example.test/pkg")).text();
    expect(proxied).toBe("proxied-response");
    expect(proxySeen).toEqual(["download.example.test:80"]);

    // 同一 transport 实例修改配置后立即生效（验证不缓存旧 optionsPromise）。
    currentOptions = {};
    const directAfterChange = await (await transport.fetch(targetUrl)).text();
    expect(directAfterChange).toBe("direct-response");

    currentOptions = { httpProxy: proxyUrl, noProxy: "127.0.0.1" };
    const bypassed = await (await transport.fetch(targetUrl)).text();
    expect(bypassed).toBe("direct-response");
    expect(proxySeen).toHaveLength(1);
    expect(directHits).toBe(2);
  });
});

describe("Antigravity runtime discovery and streaming download", { timeout: 20_000 }, () => {
  it("6. discovers customPathOverride -> ANTIGRAVITY_CLI_PATH -> PATH -> official -> managed without .mirasim", async () => {
    const root = await makeRoot();
    const home = join(root, "home");
    const localAppData = join(root, "LocalAppData");
    const baseEnv: Record<string, string | undefined> = {
      PATH: join(root, "empty-path"),
      HOME: home,
      USERPROFILE: home,
      LOCALAPPDATA: localAppData,
      ANTIGRAVITY_CLI_PATH: "",
    };
    const runCommand = async () => "";

    // 第三方私有目录存在假 agy，但绝不应被发现。
    const privateThirdPartyDir = join(home, ".mirasim", "runtime", "bin");
    await mkdir(privateThirdPartyDir, { recursive: true });
    const privateBinName = process.platform === "win32" ? "agy.exe" : "agy";
    const thirdPartyAgy = join(privateThirdPartyDir, privateBinName);
    await writeFile(thirdPartyAgy, "third-party-private-agy");

    await expect(
      discoverAntigravityExecutable({
        zcodeHome: join(root, "zcode-home"),
        baseEnv,
        platform: process.platform,
        autoDownload: false,
        runCommand,
      }),
    ).rejects.toThrow(/未找到 Antigravity/);

    const managedPath = resolveManagedAntigravityExecutablePath(join(root, "zcode-home"));
    await mkdir(dirname(managedPath), { recursive: true });
    await writeFile(managedPath, "managed-agy");
    const managedHit = await discoverAntigravityExecutable({
      zcodeHome: join(root, "zcode-home"),
      baseEnv,
      platform: process.platform,
      autoDownload: false,
      runCommand,
    });
    expect(managedHit).toMatchObject({ source: "managed", path: managedPath });

    // 官方默认目录优先于 Zeno 托管目录。
    const officialPath = resolveOfficialPathForTest(process.platform, home, localAppData);
    await mkdir(dirname(officialPath), { recursive: true });
    await writeFile(officialPath, "official-agy");
    const officialHit = await discoverAntigravityExecutable({
      zcodeHome: join(root, "zcode-home"),
      baseEnv,
      platform: process.platform,
      autoDownload: false,
      runCommand,
    });
    expect(officialHit).toMatchObject({ source: "path", path: officialPath });

    // PATH 优先于官方默认目录。
    const pathBinDir = join(root, "path-bin");
    await mkdir(pathBinDir, { recursive: true });
    const pathBinName = process.platform === "win32" ? "agy.exe" : "agy";
    const pathAgy = join(pathBinDir, pathBinName);
    await writeFile(pathAgy, "path-agy");
    const pathHit = await discoverAntigravityExecutable({
      zcodeHome: join(root, "zcode-home"),
      baseEnv: { ...baseEnv, PATH: pathBinDir },
      platform: process.platform,
      autoDownload: false,
      runCommand,
    });
    expect(pathHit).toMatchObject({ source: "path", path: pathAgy });

    // ANTIGRAVITY_CLI_PATH 优先于 PATH。
    const envOverrideDir = join(root, "env-override");
    await mkdir(envOverrideDir, { recursive: true });
    const envAgy = join(envOverrideDir, pathBinName);
    await writeFile(envAgy, "env-agy");
    const envOverrideHit = await discoverAntigravityExecutable({
      zcodeHome: join(root, "zcode-home"),
      baseEnv: { ...baseEnv, PATH: pathBinDir, ANTIGRAVITY_CLI_PATH: envAgy },
      platform: process.platform,
      autoDownload: false,
      runCommand,
    });
    expect(envOverrideHit).toMatchObject({ source: "custom", path: envAgy });

    // customPathOverride 最高优先。
    const customAgy = join(root, "explicit-custom-agy");
    await writeFile(customAgy, "custom-agy");
    const customHit = await discoverAntigravityExecutable({
      zcodeHome: join(root, "zcode-home"),
      customPathOverride: customAgy,
      baseEnv: { ...baseEnv, PATH: pathBinDir, ANTIGRAVITY_CLI_PATH: envAgy },
      platform: process.platform,
      autoDownload: false,
      runCommand,
    });
    expect(customHit).toMatchObject({ source: "custom", path: customAgy });

    // 源码层面同样不得包含 .mirasim 探测路径。
    const locatorSource = await readFile(
      fileURLToPath(
        new URL(
          "../../../../../packages/provider-node/src/antigravity/runtime-locator.ts",
          import.meta.url,
        ),
      ),
      "utf8",
    );
    expect(locatorSource.toLowerCase()).not.toContain("mirasim");
  });

  it("7. supplements Windows registry PATH (HKCU/HKLM) with %VAR% expansion before official/managed", async () => {
    const root = await makeRoot();
    const regBinDir = join(root, "FromUserReg");
    await mkdir(regBinDir, { recursive: true });
    const regAgy = join(regBinDir, "agy.exe");
    await writeFile(regAgy, "reg-path-agy");
    const queriedKeys: string[] = [];
    const found = await discoverAntigravityExecutable({
      zcodeHome: join(root, "zcode-home"),
      platform: "win32",
      baseEnv: {
        PATH: "C:\\nonexistent-process-path",
        CUSTOM_AGY_HOME: regBinDir,
        LOCALAPPDATA: join(root, "LocalAppData"),
      },
      autoDownload: false,
      runCommand: async (_file, args) => {
        const joined = args.join(" ");
        queriedKeys.push(joined);
        if (joined.includes("HKCU\\Environment")) {
          return "HKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    %CUSTOM_AGY_HOME%\r\n";
        }
        return "HKEY_LOCAL_MACHINE\\Environment\r\n    Path    REG_SZ    C:\\other\r\n";
      },
    });
    expect(found).toEqual({ path: regAgy, source: "path" });
    expect(queriedKeys.some((key) => key.includes("HKCU\\Environment"))).toBe(true);
    expect(queriedKeys.some((key) => key.includes("HKLM"))).toBe(true);
  });

  it("8. streams binary to disk without arrayBuffer, hashes SHA-512 and reports start/final progress", async () => {
    const root = await makeRoot();
    const chunks = [
      Buffer.alloc(LARGE_CHUNK_BYTES, 1),
      Buffer.alloc(LARGE_CHUNK_BYTES, 2),
      Buffer.alloc(LARGE_CHUNK_BYTES, 3),
    ];
    const payload = Buffer.concat(chunks);
    const sha512 = createHash("sha512").update(payload).digest("hex");
    const progressEvents: Array<{
      phase: string;
      downloadedBytes: number;
      totalBytes?: number | null;
      version?: string;
    }> = [];
    let arrayBufferUsed = false;

    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith(".json")) {
        return new Response(
          JSON.stringify({ version: "1.5.30", url: OFFICIAL_DOWNLOAD_URL, sha512 }),
          { status: 200 },
        );
      }
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
          controller.close();
        },
      });
      const response = new Response(stream, {
        status: 200,
        headers: { "content-length": String(payload.byteLength) },
      });
      response.arrayBuffer = async () => {
        arrayBufferUsed = true;
        throw new Error("downloadManagedAntigravity must not call arrayBuffer()");
      };
      return response;
    }) as typeof fetch;

    const downloaded = await downloadManagedAntigravity({
      zcodeHome: join(root, "zcode-home"),
      fetchImpl,
      onProgress: (progress) => {
        progressEvents.push(progress);
      },
    });
    expect(arrayBufferUsed).toBe(false);
    expect(downloaded.source).toBe("managed");
    expect(downloaded.version).toBe("1.5.30");
    expect(await readFile(downloaded.path)).toEqual(payload);
    expect(progressEvents.length).toBeGreaterThanOrEqual(3);
    expect(progressEvents.every((event) => event.phase === "downloading_runtime")).toBe(true);
    expect(progressEvents[0]).toMatchObject({
      phase: "downloading_runtime",
      version: "1.5.30",
      downloadedBytes: 0,
      totalBytes: payload.byteLength,
    });
    expect(progressEvents.at(-1)?.downloadedBytes).toBe(payload.byteLength);
    expect(
      progressEvents.some(
        (event) =>
          (event.downloadedBytes ?? 0) > 0 && (event.downloadedBytes ?? 0) < payload.byteLength,
      ),
    ).toBe(true);

    const binEntries = await readdir(join(root, "zcode-home", "v2", "antigravity", "bin"));
    expect(binEntries.some((name) => name.startsWith(".agy-download-"))).toBe(false);
  });

  it("9. AbortSignal mid-download cancels the body stream and removes .agy-download-* temp files", async () => {
    const root = await makeRoot();
    const chunk = Buffer.alloc(LARGE_CHUNK_BYTES, 7);
    let streamCancelled = false;
    const controller = new AbortController();

    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith(".json")) {
        return new Response(
          JSON.stringify({
            version: "1.5.30",
            url: OFFICIAL_DOWNLOAD_URL,
            sha512: createHash("sha512").update(chunk).digest("hex"),
          }),
          { status: 200 },
        );
      }
      // 首块后挂起模拟慢源；不做任何 response.arrayBuffer 预读。
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(streamController) {
          if (!sent) {
            sent = true;
            streamController.enqueue(chunk);
            return undefined;
          }
          return new Promise<void>(() => undefined);
        },
        cancel() {
          streamCancelled = true;
        },
      });
      // 故意不响应 fetch init.signal，验证流/管线层自身也能中止并清理临时文件。
      return new Response(body, {
        status: 200,
        headers: { "content-length": String(chunk.byteLength * 4) },
      });
    }) as typeof fetch;

    const pending = downloadManagedAntigravity({
      zcodeHome: join(root, "zcode-home"),
      fetchImpl,
      signal: controller.signal,
      onProgress: (progress) => {
        if (progress.downloadedBytes >= LARGE_CHUNK_BYTES && !controller.signal.aborted) {
          controller.abort();
        }
      },
    });
    const error = await pending.then(
      () => null,
      (failure: unknown) => failure,
    );
    expect(isAbortError(error)).toBe(true);
    await waitForCondition(() => streamCancelled);
    expect(streamCancelled).toBe(true);
    await waitForCondition(async () => {
      const binDir = join(root, "zcode-home", "v2", "antigravity", "bin");
      const entries = await readdir(binDir).catch(() => [] as string[]);
      return !entries.some((name) => name.startsWith(".agy-download-"));
    });
    const binEntries = await readdir(join(root, "zcode-home", "v2", "antigravity", "bin"));
    expect(binEntries.some((name) => name.startsWith(".agy-download-"))).toBe(false);
    expect(binEntries).not.toContain(process.platform === "win32" ? "agy.exe" : "agy");
  });

  it("9b. SHA-512 mismatch removes temp files and never promotes final binary", async () => {
    const root = await makeRoot();
    const fetchImpl = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith(".json")) {
        return new Response(
          JSON.stringify({
            version: "1.5.30",
            url: OFFICIAL_DOWNLOAD_URL,
            sha512: "0".repeat(128),
          }),
          { status: 200 },
        );
      }
      return new Response(Buffer.from("tampered-runtime"), { status: 200 });
    }) as typeof fetch;
    await expect(
      downloadManagedAntigravity({ zcodeHome: join(root, "zcode-home"), fetchImpl }),
    ).rejects.toThrow(/SHA-512/);
    const binEntries = await readdir(join(root, "zcode-home", "v2", "antigravity", "bin"));
    expect(binEntries).toEqual([]);
  });
});

describe("Antigravity cancellable login (service + Host RPC owner)", { timeout: 20_000 }, () => {
  it("10. AntigravityAuthService honors signal before and during agy --login and injects proxyEnv", async () => {
    const root = await makeRoot();
    const stubPath = await writeFakeAgy(join(root, "bin"));
    const logFile = join(root, "fake-agy.log");
    const stateFile = await writeLoginState(root, 30_000);
    const baseEnv = {
      ...envWithoutProxy(),
      FAKE_AGY_LOG: logFile,
      FAKE_AGY_STATE_FILE: stateFile,
    };
    const service = new AntigravityAuthService({
      zcodeHome: join(root, "zcode-home"),
      executablePath: stubPath,
      credentialStore: createMemoryCredentialStore(),
      baseEnv,
    });

    const preAborted = new AbortController();
    preAborted.abort();
    const preOutcome = await service
      .startPersonalLogin("pre-aborted", { signal: preAborted.signal })
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(isAbortError(preOutcome)).toBe(true);
    expect(service.getActiveProcessCount("pre-aborted")).toBe(0);

    const controller = new AbortController();
    const loginPromise = service.startPersonalLogin("mid-launch-abort", {
      signal: controller.signal,
      proxyEnv: {
        HTTP_PROXY: "http://127.0.0.1:7890",
        HTTPS_PROXY: "http://127.0.0.1:7890",
      },
    });
    const outcomePromise = loginPromise.then(
      () => null,
      (error: unknown) => error,
    );
    await waitForCondition(async () =>
      (await readLogLines(logFile)).some((entry) => entry.type === "login_start"),
    );
    controller.abort();
    const outcome = await outcomePromise;
    expect(isAbortError(outcome)).toBe(true);
    await waitForCondition(() => service.getActiveProcessCount("mid-launch-abort") === 0);
    const starts = (await readLogLines(logFile)).filter((entry) => entry.type === "login_start");
    expect(starts[0]).toMatchObject({
      httpProxy: "http://127.0.0.1:7890",
      httpsProxy: "http://127.0.0.1:7890",
    });
  });

  it("11. cancelPendingLogin during downloading_runtime aborts stream, cleans temp and allows immediate retry", async () => {
    const root = await makeRoot();
    const manifest = { ...makeDownloadUrlManifest() };
    manifest.sha512 = createHash("sha512").update(Buffer.alloc(LARGE_CHUNK_BYTES, 1)).digest("hex");
    let binaryFetchCalls = 0;
    const cancelledStreams: Array<{ value: boolean }> = [];

    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith(".json")) {
        return new Response(JSON.stringify(manifest), { status: 200 });
      }
      binaryFetchCalls += 1;
      const cancelled = { value: false };
      cancelledStreams.push(cancelled);
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(streamController) {
          if (!sent) {
            sent = true;
            streamController.enqueue(Buffer.alloc(LARGE_CHUNK_BYTES, 1));
            return undefined;
          }
          return new Promise<void>(() => undefined);
        },
        cancel() {
          cancelled.value = true;
        },
      });
      return new Response(body, {
        status: 200,
        headers: { "content-length": String(LARGE_CHUNK_BYTES * 10) },
      });
    }) as typeof fetch;

    const service = new AntigravityAccountService(
      createAccountServiceOptions(root, {
        platform: "linux",
        baseEnv: {
          PATH: join(root, "empty-bin"),
          HOME: join(root, "home"),
          LOCALAPPDATA: join(root, "local"),
        },
        fetchImpl,
        resolveProxyConfig: () => ({
          httpProxy: "http://127.0.0.1:7890",
          noProxy: "localhost",
          source: "settings",
        }),
      }),
    );
    const rpc = createAntigravityAccountRpcService(service);
    const events: AntigravityLoginProgressEvent[] = [];
    const subscription = rpc.onLoginProgress((event) => events.push(event));

    try {
      for (const requestId of ["dl-req-1", "dl-req-2"]) {
        let cancelDone: Promise<void> | null = null;
        const localSub = rpc.onLoginProgress((event) => {
          if (
            !cancelDone &&
            event.requestId === requestId &&
            event.phase === "downloading_runtime" &&
            (event.downloadedBytes ?? 0) >= LARGE_CHUNK_BYTES
          ) {
            cancelDone = rpc.cancelPendingLogin(requestId);
          }
        });
        const outcomePromise = rpc.startPersonalLogin(`profile-${requestId}`, { requestId }).then(
          (session) => ({ ok: true as const, session }),
          (error: unknown) => ({ ok: false as const, error }),
        );
        const outcome = await outcomePromise;
        if (cancelDone) await cancelDone;
        localSub.dispose();

        expect(outcome.ok).toBe(false);
        if (!outcome.ok) expect(isAbortError(outcome.error)).toBe(true);
        // cancelPendingLogin 未知 requestId 幂等不抛错。
        await rpc.cancelPendingLogin(`nonexistent-${requestId}`);
        const binDir = join(root, "zcode-home", "v2", "antigravity", "bin");
        await waitForCondition(async () => {
          const entries = await readdir(binDir).catch(() => [] as string[]);
          return !entries.some((name) => name.startsWith(".agy-download-"));
        });
        const runEvents = events.filter((event) => event.requestId === requestId);
        expect(runEvents[0]?.phase).toBe("resolving_runtime");
        expect(runEvents.some((event) => event.phase === "downloading_runtime")).toBe(true);
        expect(
          runEvents.some(
            (event) =>
              event.phase === "downloading_runtime" &&
              (event.downloadedBytes ?? 0) >= LARGE_CHUNK_BYTES &&
              event.totalBytes === LARGE_CHUNK_BYTES * 10 &&
              event.version === "1.5.30" &&
              event.proxySource === "settings",
          ),
        ).toBe(true);
      }

      // 两次下载都真正发起了新的网络流：#executablePromise 没有缓存 rejected Promise。
      expect(binaryFetchCalls).toBe(2);
      expect(cancelledStreams.map((item) => item.value)).toEqual([true, true]);
      const managedBinDir = join(root, "zcode-home", "v2", "antigravity", "bin");
      const entries = await readdir(managedBinDir).catch(() => [] as string[]);
      expect(entries.some((name) => name.startsWith(".agy-download-"))).toBe(false);
      expect(entries).not.toContain("agy");
    } finally {
      subscription.dispose();
    }
  });

  it("12. cancelPendingLogin during launching_auth kills agy --login child and immediate retry succeeds", async () => {
    const root = await makeRoot();
    const stubPath = await writeFakeAgy(join(root, "bin"));
    const logFile = join(root, "fake-agy.log");
    const stateFile = await writeLoginState(root, 30_000);
    const baseEnv = {
      ...envWithoutProxy(),
      FAKE_AGY_LOG: logFile,
      FAKE_AGY_STATE_FILE: stateFile,
    };
    const service = new AntigravityAccountService(
      createAccountServiceOptions(root, {
        executablePath: stubPath,
        baseEnv,
        resolveProxyConfig: () => ({
          httpProxy: "http://127.0.0.1:7891",
          noProxy: "localhost",
          source: "settings",
        }),
      }),
    );
    const rpc = createAntigravityAccountRpcService(service);
    const events: AntigravityLoginProgressEvent[] = [];
    const sub = rpc.onLoginProgress((event) => events.push(event));

    try {
      const firstStart = rpc
        .startPersonalLogin("launch-personal-a", { requestId: "launch-req-a" })
        .then(
          (session) => ({ ok: true as const, session }),
          (error: unknown) => ({ ok: false as const, error }),
        );
      await waitForCondition(async () =>
        (await readLogLines(logFile)).some((entry) => entry.type === "login_start"),
      );
      await rpc.cancelPendingLogin("launch-req-a");
      const firstOutcome = await firstStart;
      expect(firstOutcome.ok).toBe(false);
      if (!firstOutcome.ok) expect(isAbortError(firstOutcome.error)).toBe(true);
      await waitForCondition(
        () => service.authService.getActiveProcessCount("launch-personal-a") === 0,
      );

      const firstPhases = events
        .filter((event) => event.requestId === "launch-req-a")
        .map((event) => event.phase);
      expect(firstPhases).toContain("resolving_runtime");
      expect(firstPhases).toContain("launching_auth");

      // 允许下一次启动立即吐出授权链接，验证取消后锁与子进程已完全释放。
      await writeFile(stateFile, JSON.stringify({ delayMs: 0 }), "utf8");
      const second = await rpc.startPersonalLogin("launch-personal-b", {
        requestId: "launch-req-b",
      });
      expect(second.loginId).toBeTruthy();
      expect(second.profileId).toBe("launch-personal-b");
      expect(second.authorizationUrl.startsWith("https://accounts.google.com/o/oauth2/auth?")).toBe(
        true,
      );
      await rpc.cancelLogin(second.loginId);
      await waitForCondition(
        () => service.authService.getActiveProcessCount("launch-personal-b") === 0,
      );

      const starts = (await readLogLines(logFile)).filter((entry) => entry.type === "login_start");
      expect(starts).toHaveLength(2);
      expect(starts.every((entry) => entry.httpProxy === "http://127.0.0.1:7891")).toBe(true);
    } finally {
      sub.dispose();
    }
  });

  it("12b. cancelPendingLogin during business launching_auth closes loopback server and kills agy", async () => {
    const root = await makeRoot();
    const stubPath = await writeFakeAgy(join(root, "bin"));
    const logFile = join(root, "fake-agy.log");
    const stateFile = await writeLoginState(root, 30_000);
    const service = new AntigravityAccountService(
      createAccountServiceOptions(root, {
        executablePath: stubPath,
        baseEnv: {
          ...envWithoutProxy(),
          FAKE_AGY_LOG: logFile,
          FAKE_AGY_STATE_FILE: stateFile,
        },
        resolveProxyConfig: () => ({ source: "direct" }),
      }),
    );
    const rpc = createAntigravityAccountRpcService(service);
    try {
      const pending = rpc
        .startBusinessLogin("launch-biz-a", {
          requestId: "biz-launch-req-a",
          gcpProject: "proj-1",
        })
        .then(
          (session) => ({ ok: true as const, session }),
          (error: unknown) => ({ ok: false as const, error }),
        );
      await waitForCondition(async () =>
        (await readLogLines(logFile)).some((entry) => entry.type === "initialize"),
      );
      await rpc.cancelPendingLogin("biz-launch-req-a");
      const outcome = await pending;
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) expect(isAbortError(outcome.error)).toBe(true);
      await waitForCondition(() => service.authService.getActiveProcessCount("launch-biz-a") === 0);
    } finally {
      // no-op
    }
  });
});

function resolveOfficialPathForTest(
  platform: NodeJS.Platform,
  home: string,
  localAppData: string,
): string {
  return platform === "win32"
    ? join(localAppData, "agy", "bin", "agy.exe")
    : join(home, ".local", "bin", "agy");
}

describe("CLI AntigravityAcpProcessManager proxy & discovery", { timeout: 20_000 }, () => {
  it("13. injects system proxy into agy acp child when baseEnv lacks proxy vars and discovers via PATH", async () => {
    const root = await makeRoot();
    const stubDir = join(root, "path-bin");
    await writeFakeAgy(stubDir);
    const logFile = join(root, "manager-proxy.log");
    const baseEnv = {
      ...envWithoutProxy(),
      PATH: `${stubDir}${delimiter}${process.env.PATH ?? ""}`,
      FAKE_AGY_LOG: logFile,
      FAKE_AGY_STATE_FILE: await writeLoginState(root, 0),
    };
    const manager = new AntigravityAcpProcessManager({
      zcodeHome: join(root, "zcode-home"),
      profileDir: join(root, "profile-a"),
      authMethod: "oauth-personal",
      baseEnv,
      platform: process.platform,
      resolveProxyConfig: async () => ({
        httpProxy: "http://127.0.0.1:7892",
        noProxy: "localhost,127.0.0.1",
        source: "system",
      }),
    });
    managers.push(manager);
    await manager.start();
    const init = await manager.initialize();
    expect(init.agentInfo.name).toBe("agy");
    await manager.terminate();

    const logs = await readLogLines(logFile);
    const initLog = logs.find((entry) => entry.type === "initialize");
    expect(initLog).toMatchObject({
      httpProxy: "http://127.0.0.1:7892",
      httpsProxy: "http://127.0.0.1:7892",
      allProxy: "http://127.0.0.1:7892",
      noProxy: "localhost,127.0.0.1",
    });
  });

  it("13b. uses explicit baseEnv HTTPS_PROXY through shared resolver when baseEnv sets it", async () => {
    const root = await makeRoot();
    const stubPath = await writeFakeAgy(join(root, "bin"));
    const logFile = join(root, "manager-explicit-proxy.log");
    let resolverCalls = 0;
    const manager = new AntigravityAcpProcessManager({
      zcodeHome: join(root, "zcode-home"),
      profileDir: join(root, "profile-b"),
      authMethod: "oauth-personal",
      executablePath: stubPath,
      baseEnv: {
        ...envWithoutProxy(),
        HTTPS_PROXY: "http://explicit-env-proxy:8888",
        FAKE_AGY_LOG: logFile,
        FAKE_AGY_STATE_FILE: await writeLoginState(root, 0),
      },
      platform: process.platform,
      resolveProxyConfig: async ({ env, platform }) => {
        resolverCalls += 1;
        return resolveEffectiveProxyConfig({ env, platform });
      },
    });
    managers.push(manager);
    await manager.start();
    await manager.initialize();
    await manager.terminate();
    expect(resolverCalls).toBe(1);
    const logs = await readLogLines(logFile);
    const initLog = logs.find((entry) => entry.type === "initialize");
    expect(initLog).toMatchObject({
      httpProxy: "http://explicit-env-proxy:8888",
      httpsProxy: "http://explicit-env-proxy:8888",
    });
  });
});

describe(
  "Antigravity v1.6.3 OAuth URL extraction and Host zcodeHome alignment",
  { timeout: 20_000 },
  () => {
    it("14. extracts agy v1.6.3 two-space-indented standalone OAuth URL, ignores prompt lines and completes submitResponse", async () => {
      const root = await makeRoot();
      const stubPath = await writeFakeAgy(join(root, "bin"));
      const logFile = join(root, "fake-v163.log");
      const stateFile = await writeLoginState(root, 0);
      const zcodeHome = join(root, ".zcode");
      const credentialStore = createMemoryCredentialStore();
      const service = new AntigravityAuthService({
        zcodeHome,
        executablePath: stubPath,
        credentialStore,
        baseEnv: {
          ...envWithoutProxy(),
          FAKE_AGY_LOG: logFile,
          FAKE_AGY_STATE_FILE: stateFile,
          FAKE_AGY_LOGIN_FORMAT: "v1.6.3",
        },
        loginTimeoutMs: 10_000,
      });

      const profileId = "ag-v163-personal";
      // fake agy 在 URL 前输出了含 https://accounts.google.com/o/oauth2/ 字样的普通日志行与提示行，
      // 若误把这些行当候选会在 startPersonalLogin 阶段直接 fail，本用例成功返回即证明未误报。
      const handle = await service.startPersonalLogin(profileId);
      expect(handle.authMethod).toBe("oauth-personal");
      expect(handle.profileId).toBe(profileId);
      expect(handle.redirectUri).toBe("https://antigravity.google/oauth-callback");
      const parsedUrl = new URL(handle.authorizationUrl);
      expect(parsedUrl.origin).toBe("https://accounts.google.com");
      expect(parsedUrl.pathname).toBe("/o/oauth2/auth");
      expect(parsedUrl.searchParams.get("access_type")).toBe("offline");
      expect(parsedUrl.searchParams.get("response_type")).toBe("code");
      expect(parsedUrl.searchParams.get("redirect_uri")).toBe(
        "https://antigravity.google/oauth-callback",
      );
      expect(parsedUrl.searchParams.get("state")).toBe(handle.state);
      expect(handle.state.length).toBeGreaterThan(0);

      const code = "4/0AfaTestCodeForV163StandaloneLine";
      const completion = await handle.submitResponse(code);
      expect(completion.profileId).toBe(profileId);
      expect(completion.authMethod).toBe("oauth-personal");
      expect(completion.credentialSaved).toBe(true);
      expect(completion.accountEmail).toMatch(/@example\.com$/u);
      await expect(handle.waitForCompletion()).resolves.toEqual(completion);
      await waitForCondition(() => service.getActiveProcessCount(profileId) === 0);

      const logEntries = await readLogLines(logFile);
      expect(
        logEntries.filter((entry) => entry.type === "loginStdin").map((entry) => entry.line),
      ).toEqual([code]);
      const savedRaw = await credentialStore.load(antigravityCredentialKey(profileId));
      expect(savedRaw).toBeTruthy();
      const savedCredential = JSON.parse(savedRaw ?? "{}") as { accountEmail?: string };
      expect(savedCredential.accountEmail).toBe(completion.accountEmail);
    });

    it.each([
      [
        "wrong redirect_uri host",
        "https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fevil.example%2Fcb&state=evil-state",
      ],
      [
        "missing state",
        "https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback",
      ],
      [
        "non-auth oauth2 path",
        "https://accounts.google.com/o/oauth2/token?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=s1",
      ],
      [
        "duplicate state",
        "https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=s1&state=s2",
      ],
      [
        "non-code response_type",
        "https://accounts.google.com/o/oauth2/auth?response_type=token&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=s1",
      ],
    ])(
      "15. rejects invalid standalone Google OAuth candidate (%s) via strict whitelist and cleans child",
      async (_label, badUrl) => {
        const root = await makeRoot();
        const stubPath = await writeFakeAgy(join(root, "bin"));
        const stateFile = await writeLoginState(root, 0);
        const credentialStore = createMemoryCredentialStore();
        const profileId = "ag-v163-invalid";
        const service = new AntigravityAuthService({
          zcodeHome: join(root, ".zcode"),
          executablePath: stubPath,
          credentialStore,
          baseEnv: {
            ...envWithoutProxy(),
            FAKE_AGY_LOG: join(root, "fake-v163-invalid.log"),
            FAKE_AGY_STATE_FILE: stateFile,
            FAKE_AGY_LOGIN_FORMAT: "v1.6.3",
            FAKE_AGY_STANDALONE_URL_OVERRIDE: badUrl,
          },
          loginTimeoutMs: 10_000,
        });

        await expect(service.startPersonalLogin(profileId)).rejects.toThrow(
          /无效的 Google 登录 URL/u,
        );
        await waitForCondition(() => service.getActiveProcessCount(profileId) === 0);
        expect(await credentialStore.load(antigravityCredentialKey(profileId))).toBeNull();
      },
    );

    it("16. Host zcodeHome wiring uses getZCodeDataRootDir() ({dataBaseDir}/.zcode) with no v2/v2 and matches CLI paths", async () => {
      const dataBaseDir = await makeRoot();
      const nodeSource = await readFile(
        fileURLToPath(new URL("../../../../../packages/services/src/node.ts", import.meta.url)),
        "utf8",
      );
      // 校验 Host 装配源码：从 ./paths.js 引入 getZCodeDataRootDir 并传给 createAntigravityAccountService。
      expect(nodeSource).toMatch(
        /import\s*\{[^}]*\bgetZCodeDataRootDir\b[^}]*\}\s*from\s*"\.\/paths\.js";/u,
      );
      const factoryIndex = nodeSource.indexOf("createAntigravityAccountService({");
      expect(factoryIndex).toBeGreaterThan(0);
      const wiringSlice = nodeSource.slice(factoryIndex, factoryIndex + 900);
      expect(wiringSlice).toContain("zcodeHome: getZCodeDataRootDir()");
      expect(wiringSlice).not.toContain("zcodeHome: resolveAppConfigDir()");

      setDataBaseDir(dataBaseDir);
      try {
        const zcodeHome = getZCodeDataRootDir();
        expect(zcodeHome).toBe(join(dataBaseDir, ".zcode"));
        // 对照证明旧根因：getAppConfigDir()（即 resolveAppConfigDir）末尾已含 v2，再拼 v2/antigravity 即成 v2/v2。
        expect(getAppConfigDir()).toBe(join(zcodeHome, "v2"));
        expect(resolveAntigravityManagedRoot(getAppConfigDir())).toMatch(/v2[\\/]v2/u);

        const accountService = createAntigravityAccountService({
          zcodeHome,
          credentialService: createMemoryCredentialStore(),
          personalProviderConfigRepository: {} as unknown as PersonalProviderConfigRepository,
        });
        const profileId = "ag-host-alignment";
        const hostProfileDir = accountService.authService.resolveProfileDir(profileId);
        const hostManagedRoot = resolveAntigravityManagedRoot(zcodeHome);
        const hostManagedBin = resolveManagedAntigravityExecutablePath(zcodeHome);

        expect(hostProfileDir).not.toMatch(/v2[\\/]v2/u);
        expect(hostManagedRoot).not.toMatch(/v2[\\/]v2/u);
        expect(hostManagedBin).not.toMatch(/v2[\\/]v2/u);
        expect(hostManagedRoot).toBe(join(dataBaseDir, ".zcode", "v2", "antigravity"));
        expect(dirname(hostManagedBin)).toBe(
          join(dataBaseDir, ".zcode", "v2", "antigravity", "bin"),
        );

        // 与 CLI resolveZcodeHome + resolveAntigravityProfileDir / 托管路径完全一致。
        const cliZcodeHome = resolveZcodeHome(dataBaseDir, { env: {} });
        expect(cliZcodeHome).toBe(join(dataBaseDir, ".zcode"));
        expect(resolveAntigravityProfileDir(cliZcodeHome, profileId)).toBe(hostProfileDir);
        expect(resolveManagedAntigravityExecutablePath(cliZcodeHome)).toBe(hostManagedBin);

        // 真实跑一次登录落盘（fake agy 仅写 temp 目录），确认 token/凭据从同一路径读取且不产生 v2/v2。
        const stubPath = await writeFakeAgy(join(dataBaseDir, "fake-bin"));
        const loginService = new AntigravityAuthService({
          zcodeHome,
          executablePath: stubPath,
          credentialStore: createMemoryCredentialStore(),
          baseEnv: {
            ...envWithoutProxy(),
            FAKE_AGY_LOG: join(dataBaseDir, "host-alignment.log"),
            FAKE_AGY_STATE_FILE: await writeLoginState(dataBaseDir, 0),
          },
        });
        const handle = await loginService.startPersonalLogin(profileId);
        const completion = await handle.submitResponse("code-host-alignment");
        expect(completion.credentialSaved).toBe(true);
        expect(completion.profileId).toBe(profileId);
        expect(loginService.resolveProfileDir(profileId)).toBe(hostProfileDir);

        const v2Entries = await readdir(join(dataBaseDir, ".zcode", "v2"));
        expect(v2Entries).toEqual(["antigravity"]);
        const antigravityEntries = await readdir(join(dataBaseDir, ".zcode", "v2", "antigravity"));
        expect(antigravityEntries.sort()).toEqual(["profiles"]);
        await expect(readFile(join(dataBaseDir, ".zcode", "v2", "v2"), "utf8")).rejects.toThrow();
      } finally {
        setDataBaseDir(null);
      }
    });
  },
);
