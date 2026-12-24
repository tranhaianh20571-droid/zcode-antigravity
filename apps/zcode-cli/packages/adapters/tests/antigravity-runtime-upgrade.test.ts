import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ANTIGRAVITY_UPGRADE_ACTIVE_TURN_MESSAGE,
  ANTIGRAVITY_UPGRADE_EXTERNAL_RUNTIME_MESSAGE,
  clearAntigravityExecutableVersionCache,
  clearAntigravityRuntimeStatusCache,
  checkAntigravityRuntimeStatus,
  cleanupStaleAntigravityBinaries,
  readAntigravityExecutableVersion,
  resolveManagedAntigravityExecutablePath,
  stopProcessesForExecutablePath,
  upgradeManagedAntigravity,
} from "../../../../../packages/provider-node/src/index.js";
import { AntigravityAccountService } from "../../../../../packages/services/src/model-provider/antigravityAccountService.js";
import { createAntigravityAccountRpcService } from "../../../../../packages/services/src/model-provider/antigravityAccountRpcService.js";

const OFFICIAL_DOWNLOAD_URL =
  "https://storage.googleapis.com/antigravity-public/antigravity-cli/releases/1.6.3/agy";

let root: string;
const tempDirs: string[] = [];

beforeEach(async () => {
  clearAntigravityExecutableVersionCache();
  clearAntigravityRuntimeStatusCache();
  root = await mkdtemp(join(tmpdir(), "zcode-ag-runtime-upgrade-"));
  tempDirs.push(root);
});

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(
      () => undefined,
    );
  }
});

function isolatedBaseEnv(
  overrides: Record<string, string> = {},
): Record<string, string | undefined> {
  const emptyDir = join(root, "empty-home");
  return {
    ...process.env,
    HOME: join(emptyDir, "home"),
    USERPROFILE: join(emptyDir, "profile"),
    LOCALAPPDATA: join(emptyDir, "local"),
    PATH: join(root, "empty-path"),
    Path: join(root, "empty-path"),
    ANTIGRAVITY_CLI_PATH: "",
    ...overrides,
  };
}

const emptyRunCommand = async () => "";

async function writeVersionScript(
  dir: string,
  binaryName: string,
  versionOutput: string,
  padding = "",
): Promise<string> {
  await mkdir(dir, { recursive: true });
  const scriptPath = join(dir, `${binaryName}-script.mjs`);
  await writeFile(
    scriptPath,
    `import fs from "node:fs";\nif (process.env.FAKE_VERSION_LOG) fs.appendFileSync(process.env.FAKE_VERSION_LOG, "called\\n");\nprocess.stdout.write(${JSON.stringify(versionOutput)});\n`,
    "utf8",
  );
  if (process.platform === "win32") {
    const cmdPath = join(dir, `${binaryName}.cmd`);
    // padding 让每次重写 wrapper 的 size 发生变化，用于验证按 mtime+size 缓存失效。
    await writeFile(cmdPath, `@echo off\r\nREM ${padding}\r\nnode "${scriptPath}" %*\r\n`, "utf8");
    return cmdPath;
  }
  const wrapperPath = join(dir, binaryName);
  await writeFile(wrapperPath, `#!/bin/sh\n# ${padding}\nexec node "${scriptPath}" "$@"\n`, "utf8");
  await chmod(wrapperPath, 0o755);
  return wrapperPath;
}

function makeFetchWithManifest(
  version: string,
  payload: Buffer,
  calls?: string[],
  transformStream?: (response: Response) => Response,
): typeof fetch {
  const sha512 = createHash("sha512").update(payload).digest("hex");
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls?.push(url);
    if (url.endsWith(".json")) {
      return new Response(JSON.stringify({ version, url: OFFICIAL_DOWNLOAD_URL, sha512 }), {
        status: 200,
      });
    }
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let offset = 0; offset < payload.byteLength; offset += 256 * 1024) {
          controller.enqueue(payload.subarray(offset, offset + 256 * 1024));
        }
        controller.close();
      },
    });
    const response = new Response(stream, {
      status: 200,
      headers: { "content-length": String(payload.byteLength) },
    });
    return transformStream ? transformStream(response) : response;
  }) as typeof fetch;
}

async function binEntries(zcodeHome: string): Promise<string[]> {
  return readdir(join(zcodeHome, "v2", "antigravity", "bin")).catch(() => [] as string[]);
}

describe("readAntigravityExecutableVersion", () => {
  it("reads --version asynchronously and caches by mtime+size until binary changes", async () => {
    const logFile = join(root, "version-calls.log");
    const binDir = join(root, "bin");
    let exe = await writeVersionScript(binDir, "agy", "1.6.3\n", "v1");
    const baseEnv = { ...process.env, FAKE_VERSION_LOG: logFile };

    const first = await readAntigravityExecutableVersion(exe, { baseEnv });
    const second = await readAntigravityExecutableVersion(exe, { baseEnv });
    expect(first).toBe("1.6.3");
    expect(second).toBe("1.6.3");
    expect((await readFile(logFile, "utf8")).trim().split("\n")).toHaveLength(1);

    // 文件内容/size 变化后缓存自动失效，读取新版本。
    exe = await writeVersionScript(binDir, "agy", "agy 1.6.4\n", "v2-with-longer-padding");
    const third = await readAntigravityExecutableVersion(exe, { baseEnv });
    expect(third).toBe("1.6.4");
    expect((await readFile(logFile, "utf8")).trim().split("\n")).toHaveLength(2);

    // 不存在的路径 / 损坏的非可执行文件不抛错，优雅返回 null。
    expect(
      await readAntigravityExecutableVersion(join(root, "missing-agy"), { baseEnv }),
    ).toBeNull();
    const brokenExe = join(
      root,
      "broken-bin",
      process.platform === "win32" ? "broken.exe" : "broken",
    );
    await mkdir(join(root, "broken-bin"), { recursive: true });
    await writeFile(brokenExe, "not a valid executable", "utf8");
    expect(await readAntigravityExecutableVersion(brokenExe, { baseEnv })).toBeNull();
  });
});

describe("checkAntigravityRuntimeStatus", () => {
  it("detects managed runtime updates (canSelfUpgrade=true) and caches manifest for 30min with forceCheck bypass", async () => {
    const zcodeHome = join(root, "zcode-home");
    const platform = process.platform;
    const managedPath = resolveManagedAntigravityExecutablePath(zcodeHome, platform);
    await mkdir(join(zcodeHome, "v2", "antigravity", "bin"), { recursive: true });
    await writeFile(managedPath, "managed-placeholder", "utf8");

    const calls: string[] = [];
    const fetchImpl = makeFetchWithManifest("1.6.3", Buffer.from("unused"), calls);
    let clock = 1_000_000;
    const common = {
      zcodeHome,
      platform,
      baseEnv: isolatedBaseEnv(),
      runCommand: emptyRunCommand,
      fetchImpl,
      readLocalVersion: async () => "1.6.1",
      now: () => clock,
    };

    const first = await checkAntigravityRuntimeStatus(common);
    expect(first).toMatchObject({
      source: "managed",
      executablePath: managedPath,
      currentVersion: "1.6.1",
      latestVersion: "1.6.3",
      updateAvailable: true,
      canSelfUpgrade: true,
    });
    expect(calls.filter((url) => url.endsWith(".json"))).toHaveLength(1);

    clock += 10 * 60 * 1000;
    await checkAntigravityRuntimeStatus(common);
    expect(calls.filter((url) => url.endsWith(".json"))).toHaveLength(1);

    await checkAntigravityRuntimeStatus({ ...common, forceCheck: true });
    expect(calls.filter((url) => url.endsWith(".json"))).toHaveLength(2);

    clock += 31 * 60 * 1000;
    await checkAntigravityRuntimeStatus(common);
    expect(calls.filter((url) => url.endsWith(".json"))).toHaveLength(3);

    // 本地版本已等于最新版本时 updateAvailable=false。
    const upToDate = await checkAntigravityRuntimeStatus({
      ...common,
      readLocalVersion: async () => "1.6.3",
    });
    expect(upToDate.updateAvailable).toBe(false);
    expect(upToDate.canSelfUpgrade).toBe(true);
  });

  it("never offers self-upgrade for external PATH or custom installs, and handles uninstalled state", async () => {
    const externalDir = join(root, "external-bin");
    const externalExe = await writeVersionScript(externalDir, "agy", "1.6.1\n");
    const manifestFetch = makeFetchWithManifest("1.6.3", Buffer.from("unused"));

    const fromPath = await checkAntigravityRuntimeStatus({
      zcodeHome: join(root, "zh-path"),
      baseEnv: isolatedBaseEnv({
        PATH: `${externalDir}${delimiter}${join(root, "other-path")}`,
      }),
      runCommand: emptyRunCommand,
      fetchImpl: manifestFetch,
    });
    expect(fromPath).toMatchObject({
      source: "path",
      currentVersion: "1.6.1",
      latestVersion: "1.6.3",
      updateAvailable: true,
      canSelfUpgrade: false,
    });

    const fromCustom = await checkAntigravityRuntimeStatus({
      zcodeHome: join(root, "zh-custom"),
      customPathOverride: externalExe,
      baseEnv: isolatedBaseEnv(),
      runCommand: emptyRunCommand,
      fetchImpl: manifestFetch,
    });
    expect(fromCustom.source).toBe("custom");
    expect(fromCustom.canSelfUpgrade).toBe(false);

    const notInstalled = await checkAntigravityRuntimeStatus({
      zcodeHome: join(root, "zh-none"),
      baseEnv: isolatedBaseEnv(),
      runCommand: emptyRunCommand,
      fetchImpl: manifestFetch,
    });
    expect(notInstalled).toMatchObject({
      source: "none",
      updateAvailable: false,
      canSelfUpgrade: false,
      latestVersion: "1.6.3",
    });
    expect(notInstalled.currentVersion).toBeUndefined();
  });

  it("returns local status with checkError instead of throwing when manifest network fails offline", async () => {
    const zcodeHome = join(root, "zh-offline");
    const managedPath = resolveManagedAntigravityExecutablePath(zcodeHome);
    await mkdir(join(zcodeHome, "v2", "antigravity", "bin"), { recursive: true });
    await writeFile(managedPath, "managed", "utf8");
    const status = await checkAntigravityRuntimeStatus({
      zcodeHome,
      baseEnv: isolatedBaseEnv(),
      runCommand: emptyRunCommand,
      fetchImpl: (async () => {
        throw new Error("network unreachable");
      }) as typeof fetch,
      readLocalVersion: async () => "1.6.1",
    });
    expect(status.source).toBe("managed");
    expect(status.currentVersion).toBe("1.6.1");
    expect(status.updateAvailable).toBe(false);
    expect(status.checkError).toContain("network unreachable");
  });
});

describe("upgradeManagedAntigravity", () => {
  it("streams with SHA-512 + progress, stops processes, atomically replaces and immediately deletes .agy-old-*", async () => {
    const zcodeHome = join(root, "zcode-home");
    const managedPath = resolveManagedAntigravityExecutablePath(zcodeHome);
    await mkdir(join(zcodeHome, "v2", "antigravity", "bin"), { recursive: true });
    await writeFile(managedPath, "old-agy-binary-bytes", "utf8");

    const payload = Buffer.alloc(1024 * 1024 + 321, 0x5a);
    const order: string[] = [];
    const progress: Array<{
      downloadedBytes: number;
      totalBytes?: number | null;
      version?: string;
    }> = [];
    let arrayBufferCalled = false;
    const baseFetch = makeFetchWithManifest("1.6.3", payload);
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await baseFetch(input, init);
      response.arrayBuffer = async () => {
        arrayBufferCalled = true;
        throw new Error("must stream instead of arrayBuffer()");
      };
      return response;
    }) as typeof fetch;

    const result = await upgradeManagedAntigravity({
      zcodeHome,
      fetchImpl,
      hasActiveAntigravityTurn: () => false,
      onReplaceStart: () => {
        order.push("replace-start");
      },
      stopRunningProcesses: async () => {
        order.push("stop");
        // 停止进程回调执行时旧二进制必须尚未被替换，证明时序正确。
        expect(await readFile(managedPath, "utf8")).toBe("old-agy-binary-bytes");
      },
      onProgress: (p) => {
        progress.push(p);
      },
    });

    expect(arrayBufferCalled).toBe(false);
    expect(result).toEqual({ path: managedPath, source: "managed", version: "1.6.3" });
    const written = await readFile(managedPath);
    expect(written.byteLength).toBe(payload.byteLength);
    expect(written.equals(payload)).toBe(true);
    expect(order).toEqual(["replace-start", "stop"]);
    expect(progress.length).toBeGreaterThanOrEqual(2);
    expect(progress.at(-1)?.downloadedBytes).toBe(payload.byteLength);

    // 替换完成后立即删除 .agy-old-* 且无遗留 .agy-download-*，目录里只剩 agy 本体。
    const entries = await binEntries(zcodeHome);
    expect(entries.filter((name) => name.startsWith(".agy-old-"))).toEqual([]);
    expect(entries.filter((name) => name.startsWith(".agy-download-"))).toEqual([]);
  });

  it("rejects with clear prompt before network when an Antigravity turn is already active", async () => {
    const zcodeHome = join(root, "zcode-home");
    const managedPath = resolveManagedAntigravityExecutablePath(zcodeHome);
    await mkdir(join(zcodeHome, "v2", "antigravity", "bin"), { recursive: true });
    await writeFile(managedPath, "keep-me", "utf8");
    const calls: string[] = [];
    let stopCalled = 0;

    await expect(
      upgradeManagedAntigravity({
        zcodeHome,
        fetchImpl: makeFetchWithManifest("1.6.3", Buffer.from("new"), calls),
        hasActiveAntigravityTurn: () => true,
        stopRunningProcesses: () => {
          stopCalled += 1;
        },
      }),
    ).rejects.toThrow(ANTIGRAVITY_UPGRADE_ACTIVE_TURN_MESSAGE);

    expect(calls).toHaveLength(0);
    expect(stopCalled).toBe(0);
    expect(await readFile(managedPath, "utf8")).toBe("keep-me");
    expect(await binEntries(zcodeHome)).toEqual([managedPath.split(/[\\/]/u).pop()!]);
  });

  it("aborts replacement and cleans temp download when a turn starts mid-download", async () => {
    const zcodeHome = join(root, "zcode-home");
    const managedPath = resolveManagedAntigravityExecutablePath(zcodeHome);
    await mkdir(join(zcodeHome, "v2", "antigravity", "bin"), { recursive: true });
    await writeFile(managedPath, "old-binary", "utf8");

    let turnActive = false;
    let stopCalled = 0;
    await expect(
      upgradeManagedAntigravity({
        zcodeHome,
        fetchImpl: makeFetchWithManifest("1.6.3", Buffer.alloc(1024 * 1024, 7)),
        hasActiveAntigravityTurn: () => turnActive,
        onProgress: (p) => {
          if ((p.downloadedBytes ?? 0) > 0) turnActive = true;
        },
        stopRunningProcesses: () => {
          stopCalled += 1;
        },
      }),
    ).rejects.toThrow(ANTIGRAVITY_UPGRADE_ACTIVE_TURN_MESSAGE);

    expect(stopCalled).toBe(0);
    expect(await readFile(managedPath, "utf8")).toBe("old-binary");
    expect(await binEntries(zcodeHome)).toEqual([managedPath.split(/[\\/]/u).pop()!]);
  });

  it("AbortSignal mid-download aborts connection, removes .agy-download-* and leaves original binary intact", async () => {
    const zcodeHome = join(root, "zcode-home");
    const managedPath = resolveManagedAntigravityExecutablePath(zcodeHome);
    await mkdir(join(zcodeHome, "v2", "antigravity", "bin"), { recursive: true });
    await writeFile(managedPath, "original-binary", "utf8");

    const payload = Buffer.alloc(4 * 1024 * 1024, 9);
    const controller = new AbortController();
    let streamCancelled = false;
    let stopCalled = 0;
    const baseFetch = makeFetchWithManifest("1.6.3", payload);
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const response = await baseFetch(input);
      if (!String(input).endsWith(".json")) {
        let sent = false;
        const body = new ReadableStream<Uint8Array>({
          pull(c) {
            if (!sent) {
              sent = true;
              c.enqueue(payload.subarray(0, 600 * 1024));
              return;
            }
            return new Promise<void>(() => undefined);
          },
          cancel() {
            streamCancelled = true;
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-length": String(payload.byteLength) },
        });
      }
      return response;
    }) as typeof fetch;

    await expect(
      upgradeManagedAntigravity({
        zcodeHome,
        fetchImpl,
        signal: controller.signal,
        onProgress: (p) => {
          if (p.downloadedBytes > 0 && !controller.signal.aborted) controller.abort();
        },
        stopRunningProcesses: () => {
          stopCalled += 1;
        },
      }),
    ).rejects.toMatchObject({ name: "AbortError" });

    expect(stopCalled).toBe(0);
    expect(await readFile(managedPath, "utf8")).toBe("original-binary");
    const entries = await binEntries(zcodeHome);
    expect(entries.some((name) => name.startsWith(".agy-download-"))).toBe(false);
    expect(entries.some((name) => name.startsWith(".agy-old-"))).toBe(false);
    expect(streamCancelled).toBe(true);
  });
});

describe("cleanupStaleAntigravityBinaries", () => {
  it("sweeps leftover .agy-old-* and .agy-download-* files on startup without touching live or directory entries", async () => {
    const zcodeHome = join(root, "zcode-home");
    const binDir = join(zcodeHome, "v2", "antigravity", "bin");
    await mkdir(binDir, { recursive: true });
    const agyName = process.platform === "win32" ? "agy.exe" : "agy";
    await writeFile(join(binDir, agyName), "live-binary", "utf8");
    await writeFile(join(binDir, ".agy-old-111"), "old-1", "utf8");
    await writeFile(join(binDir, ".agy-old-222"), "old-2", "utf8");
    await writeFile(join(binDir, ".agy-download-333"), "partial", "utf8");
    await writeFile(join(binDir, "keep-me.txt"), "unrelated", "utf8");
    const fakeDir = join(binDir, ".agy-old-dir");
    await mkdir(fakeDir);
    await writeFile(join(fakeDir, "inner.txt"), "inner", "utf8");

    const removed = await cleanupStaleAntigravityBinaries(zcodeHome);
    expect(removed).toHaveLength(3);
    const after = (await binEntries(zcodeHome)).sort();
    expect(after).toEqual([agyName, ".agy-old-dir", "keep-me.txt"].sort());
    expect(await readFile(join(fakeDir, "inner.txt"), "utf8")).toBe("inner");
    // 目录不存在时幂等返回空数组。
    expect(await cleanupStaleAntigravityBinaries(join(root, "missing-home"))).toEqual([]);
  });
});

describe("stopProcessesForExecutablePath", () => {
  it("only targets OS processes whose executable path matches the managed binary", async () => {
    if (process.platform !== "win32") return;
    const managedExe = join(root, "v2", "antigravity", "bin", "agy.exe");
    const commands: Array<{ file: string; args: readonly string[] }> = [];
    const runCommand = (async (file: string, args: readonly string[]) => {
      commands.push({ file, args });
      if (file === "powershell.exe") {
        return JSON.stringify([
          { ProcessId: 43210, ExecutablePath: managedExe },
          { ProcessId: 43211, ExecutablePath: "C:\\external\\agy.exe" },
        ]);
      }
      return "";
    }) as never;

    const stopped = await stopProcessesForExecutablePath(managedExe, {
      platform: "win32",
      runCommand,
    });
    expect(stopped).toBe(1);
    const kills = commands.filter((entry) => entry.file === "taskkill");
    expect(kills).toHaveLength(1);
    expect(kills[0]?.args).toContain("43210");
  });
});

describe("AntigravityAccountService + RPC runtime upgrade integration", () => {
  function createMemoryCredentialService() {
    const values = new Map<string, string>();
    return {
      values,
      async load(key: string) {
        return values.get(key) ?? null;
      },
      async save(key: string, value: string) {
        values.set(key, value);
      },
      async delete(key: string) {
        values.delete(key);
      },
    };
  }

  function repoStub() {
    return {
      async read() {
        throw new Error("not used in upgrade tests");
      },
      async update() {
        throw new Error("not used in upgrade tests");
      },
    } as never;
  }

  it("service + RPC streams upgrade progress, blocks active turns, rejects external PATH runtimes and cancels via requestId", async () => {
    const zcodeHome = join(root, "service-zcode-home");
    const managedPath = resolveManagedAntigravityExecutablePath(zcodeHome);
    const binDir = join(zcodeHome, "v2", "antigravity", "bin");
    await mkdir(binDir, { recursive: true });
    await writeFile(managedPath, "managed-v1", "utf8");

    // 1. 活跃 turn 时 service.upgradeRuntime 直接拒绝且不发下载请求。
    let activeTurn = false;
    let stopIdleCalls = 0;
    const payload = Buffer.alloc(1024 * 1024 + 64, 0x3c);
    const calls: string[] = [];
    const fetchImpl = makeFetchWithManifest("1.6.3", payload, calls);

    const service = new AntigravityAccountService({
      zcodeHome,
      credentialService: createMemoryCredentialService(),
      personalProviderConfigRepository: repoStub(),
      baseEnv: isolatedBaseEnv(),
      fetchImpl,
      runCommand: emptyRunCommand,
      resolveProxyConfig: () => ({ source: "direct" }),
      hasActiveAntigravityTurn: () => activeTurn,
      stopIdleAntigravityProcesses: () => {
        stopIdleCalls += 1;
      },
    });
    const rpc = createAntigravityAccountRpcService(service);

    const initialStatus = await rpc.getRuntimeStatus({ forceCheck: true });
    expect(initialStatus.source).toBe("managed");
    expect(initialStatus.canSelfUpgrade).toBe(true);
    expect(initialStatus.latestVersion).toBe("1.6.3");

    activeTurn = true;
    await expect(rpc.upgradeRuntime({ requestId: "req-busy" })).rejects.toThrow(
      ANTIGRAVITY_UPGRADE_ACTIVE_TURN_MESSAGE,
    );
    activeTurn = false;

    // 2. 正常升级：收到流式进度事件与 replacing_runtime 阶段，替换成功且清理 .agy-old-*。
    const events: Array<{ requestId: string; phase: string }> = [];
    const sub = rpc.onRuntimeUpgradeProgress((event) => {
      events.push({ requestId: event.requestId, phase: event.phase });
    });
    const after = await rpc.upgradeRuntime({ requestId: "req-ok" });
    sub.dispose();
    expect(after.canSelfUpgrade).toBe(true);
    expect(stopIdleCalls).toBe(1);
    const upgradedBytes = await readFile(managedPath);
    expect(upgradedBytes.byteLength).toBe(payload.byteLength);
    expect(upgradedBytes.equals(payload)).toBe(true);
    expect(events.some((e) => e.requestId === "req-ok" && e.phase === "downloading_runtime")).toBe(
      true,
    );
    expect(events.some((e) => e.requestId === "req-ok" && e.phase === "replacing_runtime")).toBe(
      true,
    );
    expect(await binEntries(zcodeHome)).toEqual([managedPath.split(/[\\/]/u).pop()!]);

    // 3. cancelRuntimeUpgrade 通过 requestId 中止慢速下载并清理临时文件，不产生 AbortError 以外的错误。
    const slowFetch = (async (input: RequestInfo | URL) => {
      const response = await fetchImpl(input);
      if (String(input).endsWith(".json")) return response;
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(c) {
          if (!sent) {
            sent = true;
            c.enqueue(payload.subarray(0, 600 * 1024));
            return;
          }
          return new Promise<void>(() => undefined);
        },
        cancel() {},
      });
      return new Response(body, {
        status: 200,
        headers: { "content-length": String(payload.byteLength) },
      });
    }) as typeof fetch;

    const cancelService = new AntigravityAccountService({
      zcodeHome,
      credentialService: createMemoryCredentialService(),
      personalProviderConfigRepository: repoStub(),
      baseEnv: isolatedBaseEnv(),
      fetchImpl: slowFetch,
      runCommand: emptyRunCommand,
      resolveProxyConfig: () => ({ source: "direct" }),
    });
    const cancelRpc = createAntigravityAccountRpcService(cancelService);
    let cancelledOnce = false;
    const cancelSub = cancelRpc.onRuntimeUpgradeProgress((event) => {
      if (event.requestId === "req-cancel" && (event.downloadedBytes ?? 0) > 0 && !cancelledOnce) {
        cancelledOnce = true;
        void cancelRpc.cancelRuntimeUpgrade("req-cancel");
      }
    });
    await expect(cancelRpc.upgradeRuntime({ requestId: "req-cancel" })).rejects.toMatchObject({
      name: "AbortError",
    });
    cancelSub.dispose();
    // 未知 requestId 取消幂等 no-op。
    await cancelRpc.cancelRuntimeUpgrade("does-not-exist");
    // 取消发生在下载阶段（未替换），原二进制保持不变；无 .agy-download-* / .agy-old-* 残留。
    const unchangedBytes = await readFile(managedPath);
    expect(unchangedBytes.byteLength).toBe(payload.byteLength);
    expect(unchangedBytes.equals(payload)).toBe(true);
    const afterCancelEntries = await binEntries(zcodeHome);
    expect(afterCancelEntries.filter((name) => name.startsWith(".agy-"))).toEqual([]);

    // 4. 外部 PATH 安装：canSelfUpgrade=false 且 upgradeRuntime 拒绝，外部 agy 不被覆写。
    const externalDir = join(root, "external-bin");
    await mkdir(externalDir, { recursive: true });
    const externalName = process.platform === "win32" ? "agy.exe" : "agy";
    const externalExe = join(externalDir, externalName);
    await writeFile(externalExe, "external-binary", "utf8");
    const externalService = new AntigravityAccountService({
      zcodeHome,
      credentialService: createMemoryCredentialService(),
      personalProviderConfigRepository: repoStub(),
      baseEnv: isolatedBaseEnv({
        PATH: `${externalDir}${delimiter}${process.env.PATH ?? ""}`,
        Path: `${externalDir}${delimiter}${process.env.PATH ?? ""}`,
      }),
      fetchImpl,
      runCommand: emptyRunCommand,
      resolveProxyConfig: () => ({ source: "direct" }),
    });
    const externalStatus = await externalService.getRuntimeStatus({ forceCheck: true });
    expect(externalStatus.source).toBe("path");
    expect(externalStatus.canSelfUpgrade).toBe(false);
    await expect(externalService.upgradeRuntime()).rejects.toThrow(
      ANTIGRAVITY_UPGRADE_EXTERNAL_RUNTIME_MESSAGE,
    );
    expect(await readFile(externalExe, "utf8")).toBe("external-binary");
  });
});
