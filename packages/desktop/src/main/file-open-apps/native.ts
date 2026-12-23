import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import { win32 } from "node:path";
import type {
  FileApplicationNativeAdapter,
  FileApplicationOpenResult,
  NativeFileApplication,
} from "./contract.js";
import { applicationId, applicationIdentity, deduplicateApplications } from "./applications.js";
import { MAC_APPLICATION_QUERY } from "./mac.js";
import { WINDOWS_APPLICATION_SCRIPT } from "./windows.js";
import { resolveWindowsAssociationIcon } from "./windows-icon.js";
import {
  applyWindowsDefaultAssociation,
  type WindowsDefaultAssociation,
} from "./windows-default.js";
import { queryLinuxApplications, type NativeRun } from "./linux.js";

const exec = promisify(execFile);
const WINDOWS_HELPER_FILENAME = "zcode-file-open-apps-helper.exe";
const WINDOWS_HELPER_TIMEOUT_MS = 15_000;
const WINDOWS_HELPER_MAX_OUTPUT = 1024 * 1024;

function runWithInput(
  command: string,
  args: string[],
  input: string,
  env?: NodeJS.ProcessEnv,
): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: env ? { ...process.env, ...env } : process.env,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const settle = (error: Error | null, value?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) rejectPromise(error);
      else resolvePromise(value ?? "");
    };
    const timer = setTimeout(() => {
      child.kill();
      settle(new Error("windows_file_open_apps_helper_timeout"));
    }, WINDOWS_HELPER_TIMEOUT_MS);
    const append = (chunk: string, target: "stdout" | "stderr") => {
      if (target === "stdout") stdout += chunk;
      else stderr += chunk;
      if (stdout.length + stderr.length > WINDOWS_HELPER_MAX_OUTPUT) {
        child.kill();
        settle(new Error("windows_file_open_apps_helper_output_too_large"));
      }
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => append(chunk, "stdout"));
    child.stderr.on("data", (chunk: string) => append(chunk, "stderr"));
    // helper 可能提前退出；写入 stdin 的 EPIPE 交给 close/error 统一收口。
    child.stdin.on("error", () => {});
    child.once("error", (error) => settle(error));
    child.once("close", (code, signal) => {
      if (code === 0) settle(null, stdout);
      else
        settle(
          new Error(
            stderr.trim() || `windows_file_open_apps_helper_failed:${code ?? signal ?? "unknown"}`,
          ),
        );
    });
    child.stdin.end(input, "utf8");
  });
}

const runNative: NativeRun = async (command, args, env, detached, input) => {
  if (detached) {
    // xdg-open 可能等待阅读器退出；只等待启动，避免超时把正常打开误报失败。
    const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: false });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    child.unref();
    return "";
  }
  if (input !== undefined) return runWithInput(command, args, input, env);
  const { stdout } = await exec(command, args, {
    encoding: "utf8",
    timeout: 15_000,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
    env: env ? { ...process.env, ...env } : process.env,
  });
  return stdout;
};

export function parseNativeApplications(text: string): NativeFileApplication[] {
  const value: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
  return parseNativeApplicationList(value);
}

function parseNativeApplicationList(value: unknown): NativeFileApplication[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is NativeFileApplication =>
    Boolean(
      item &&
      typeof item.key === "string" &&
      typeof item.name === "string" &&
      item.key.length > 0 &&
      item.name.length > 0 &&
      typeof item.isDefault === "boolean" &&
      (item.identity === undefined || typeof item.identity === "string") &&
      (item.version === undefined || typeof item.version === "string") &&
      (item.iconPath === undefined ||
        item.iconPath === null ||
        typeof item.iconPath === "string") &&
      (item.executablePath === undefined ||
        item.executablePath === null ||
        typeof item.executablePath === "string"),
    ),
  );
}

export function parseWindowsApplications(text: string): NativeFileApplication[] {
  const value: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const result = value as {
    applications?: unknown;
    defaultAssociation?: WindowsDefaultAssociation | null;
  };
  return applyWindowsDefaultAssociation(
    parseNativeApplicationList(result.applications),
    result.defaultAssociation,
  ).map((application) => ({
    ...application,
    // Windows 资源读取失败必须保持无图；WPS 使用独立套件入口，不能误用 Writer 资源。
    ...resolveWindowsAssociationIcon(application),
  }));
}

function parseWindowsOpenResult(text: string): FileApplicationOpenResult {
  const value: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("application_open_failed");
  const result = value as { success?: unknown; error?: unknown; identity?: unknown };
  if (result.success === true) {
    return {
      available: true,
      ...(typeof result.identity === "string" && result.identity.trim()
        ? { identity: result.identity.trim() }
        : {}),
    };
  }
  if (result.error === "application_not_available") return { available: false };
  throw new Error(typeof result.error === "string" ? result.error : "application_open_failed");
}

function resolveWindowsFileOpenAppsHelperPath(platform: NodeJS.Platform): string | undefined {
  if (platform !== "win32") return undefined;
  const platformKey = `win32-${process.arch}`;
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const candidates = [
    resourcesPath ? win32.join(resourcesPath, "file-open-apps", WINDOWS_HELPER_FILENAME) : null,
    // 与预装 shim 相同：E2E/开发态的 import.meta.dirname 相对副本优先于 cwd 共享目录。
    win32.join(
      import.meta.dirname,
      "../../bundled-tools",
      platformKey,
      "file-open-apps",
      WINDOWS_HELPER_FILENAME,
    ),
    win32.join(
      process.cwd(),
      "bundled-tools",
      platformKey,
      "file-open-apps",
      WINDOWS_HELPER_FILENAME,
    ),
    win32.join(
      process.cwd(),
      "packages",
      "desktop",
      "bundled-tools",
      platformKey,
      "file-open-apps",
      WINDOWS_HELPER_FILENAME,
    ),
  ].filter((candidate): candidate is string => Boolean(candidate));
  return candidates.find((candidate) => existsSync(candidate));
}

export function createNativeApplicationAdapter(
  platform: NodeJS.Platform = process.platform,
  run: NativeRun = runNative,
): FileApplicationNativeAdapter {
  const powershell = win32.join(
    process.env.SystemRoot || "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const windowsCall = (path: string, action: "query" | "open", handler = "", includeIcons = true) =>
    run(
      powershell,
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-STA",
        "-EncodedCommand",
        Buffer.from(WINDOWS_APPLICATION_SCRIPT, "utf16le").toString("base64"),
      ],
      {
        // 聊天 Markdown 链接在 Windows 上还原成 `C:/...` 正斜杠路径；Node stat 能过，
        // 但 SHCreateItemFromParsingName 会返回 E_INVALIDARG，导致菜单可列出却打不开。
        ZCODE_FILE_APP_PATH: win32.normalize(path),
        ZCODE_FILE_APP_ACTION: action,
        ZCODE_FILE_APP_HANDLER: handler,
        ZCODE_FILE_APP_INCLUDE_ICONS: includeIcons ? "1" : "0",
      },
    );
  const windowsHelperCall = async (
    request: Record<string, unknown>,
  ): Promise<string | undefined> => {
    const helperPath = resolveWindowsFileOpenAppsHelperPath(platform);
    if (!helperPath) return undefined;
    // 绝不拼 shell：直接 exec/spawn helper，经 stdin JSON 传参；helper 用完即退。
    return run(helperPath, [], undefined, false, JSON.stringify(request));
  };
  return {
    async query(path, options) {
      if (platform === "darwin")
        return parseNativeApplications(
          await run("/usr/bin/osascript", ["-l", "JavaScript", "-e", MAC_APPLICATION_QUERY, path]),
        );
      if (platform === "win32") {
        const includeIcons = options?.includeIcons !== false;
        const helperOutput = await windowsHelperCall({
          action: "query",
          path: win32.normalize(path),
          includeIcons,
          skipIconIdentities: options?.skipIconIdentities ?? [],
        });
        return parseWindowsApplications(
          helperOutput ?? (await windowsCall(path, "query", "", includeIcons)),
        );
      }
      if (platform === "linux") return queryLinuxApplications(path, run);
      return [];
    },
    async open(application, path) {
      if (platform === "darwin") {
        await run("/usr/bin/open", ["-a", application.key, "--", path]);
      } else if (platform === "win32") {
        await windowsCall(path, "open", application.key);
      } else if (platform === "linux") {
        // 桌面启动器负责 desktop Exec 字段展开，不在 Node 中手写 shell 解析。
        if (application.launchKind === "system-default")
          await run("xdg-open", [path], undefined, true);
        else await run("gio", ["launch", application.key, path]);
      } else throw new Error("platform_not_supported");
    },
    async openById(id, path) {
      if (platform !== "win32") throw new Error("platform_not_supported");
      const helperOutput = await windowsHelperCall({
        action: "open",
        path: win32.normalize(path),
        applicationId: id,
      });
      if (helperOutput !== undefined) return parseWindowsOpenResult(helperOutput);
      // 降级：保留既有 PowerShell 链路，重新枚举并用同一套身份/去重/公开 ID 规则匹配。
      const applications = deduplicateApplications(
        parseWindowsApplications(await windowsCall(path, "query", "", false)),
      );
      const application = applications.find((item) => applicationId(item) === id);
      if (!application) return { available: false };
      await windowsCall(path, "open", application.key);
      return { available: true, identity: applicationIdentity(application) };
    },
  };
}
