import { spawn } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";

export class ClaudeMemServiceError extends Error {
  readonly code: string;

  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ClaudeMemServiceError";
    this.code = code;
  }
}

export interface ClaudeMemCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface ClaudeMemCommandRunner {
  run(
    command: string,
    args: readonly string[],
    options?: {
      readonly cwd?: string;
      readonly env?: NodeJS.ProcessEnv;
      readonly timeoutMs?: number;
    },
  ): Promise<ClaudeMemCommandResult>;
}

export interface ClaudeMemWorkerProcess {
  readonly pid?: number;
  kill(signal?: NodeJS.Signals | number): void;
  unref?(): void;
}

export interface ClaudeMemWorkerSpawnInput {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
}

export type ClaudeMemWorkerSpawner = (
  input: ClaudeMemWorkerSpawnInput,
) => Promise<ClaudeMemWorkerProcess> | ClaudeMemWorkerProcess;

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function asPositiveInteger(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
  if (typeof value === "string" && /^\d+$/u.test(value.trim())) {
    const parsed = Number(value.trim());
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

export function normalizePort(value: unknown): number | undefined {
  const parsed = asPositiveInteger(value);
  return parsed !== undefined && parsed <= 65_535 ? parsed : undefined;
}

export function resolveHomeDir(env: NodeJS.ProcessEnv, explicit?: string): string {
  const candidate = explicit?.trim() || env.HOME?.trim() || env.USERPROFILE?.trim();
  return candidate && candidate.length > 0 ? resolve(candidate) : homedir();
}

export function resolveExplicitPath(value: string, baseDir: string): string {
  return isAbsolute(value) ? value : resolve(baseDir, value);
}

function quoteWindowsArgument(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

export function buildCommandInvocation(
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): { readonly file: string; readonly args: string[]; readonly windowsVerbatimArguments?: boolean } {
  if (platform === "win32" && /\.(?:cmd|bat)$/iu.test(command)) {
    const shell = env.ComSpec?.trim() || "cmd.exe";
    const line = [command, ...args].map(quoteWindowsArgument).join(" ");
    return { file: shell, args: ["/d", "/s", "/c", `"${line}"`], windowsVerbatimArguments: true };
  }
  return { file: command, args: [...args] };
}

export function createDefaultClaudeMemCommandRunner(): ClaudeMemCommandRunner {
  return {
    run(command, args, options = {}) {
      const platform = process.platform;
      const env: NodeJS.ProcessEnv = { ...process.env, ...options.env };
      const invocation = buildCommandInvocation(command, args, platform, env);
      return new Promise((resolveResult, rejectResult) => {
        let stdout = "";
        let stderr = "";
        let settled = false;
        const child = spawn(invocation.file, invocation.args, {
          cwd: options.cwd,
          env,
          windowsHide: true,
          windowsVerbatimArguments: invocation.windowsVerbatimArguments,
          stdio: ["ignore", "pipe", "pipe"],
        });
        const timeout = options.timeoutMs
          ? setTimeout(() => {
              if (settled) return;
              settled = true;
              try {
                child.kill();
              } catch {
                // ignore kill errors
              }
              resolveResult({ exitCode: -1, stdout, stderr: `${stderr}\ntimeout` });
            }, options.timeoutMs)
          : undefined;
        timeout?.unref?.();
        child.stdout?.on("data", (chunk: Buffer | string) => {
          stdout += chunk.toString();
        });
        child.stderr?.on("data", (chunk: Buffer | string) => {
          stderr += chunk.toString();
        });
        child.on("error", (error) => {
          if (settled) return;
          settled = true;
          if (timeout) clearTimeout(timeout);
          rejectResult(error);
        });
        child.on("close", (code) => {
          if (settled) return;
          settled = true;
          if (timeout) clearTimeout(timeout);
          resolveResult({ exitCode: code ?? -1, stdout, stderr });
        });
      });
    },
  };
}

export function createDefaultClaudeMemWorkerSpawner(): ClaudeMemWorkerSpawner {
  return (input) => {
    const platform = process.platform;
    const env: NodeJS.ProcessEnv = { ...process.env, ...input.env };
    const invocation = buildCommandInvocation(input.command, input.args, platform, env);
    const child = spawn(invocation.file, invocation.args, {
      cwd: input.cwd,
      env,
      detached: platform !== "win32",
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      stdio: "ignore",
    });
    child.unref();
    return {
      pid: child.pid,
      kill: (signal) => {
        try {
          child.kill(signal as NodeJS.Signals | number | undefined);
        } catch {
          // ignore
        }
      },
      unref: () => child.unref(),
    };
  };
}

export async function fileExists(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    return info.isFile() || info.isSymbolicLink();
  } catch {
    return false;
  }
}

export async function directoryExists(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    return info.isDirectory();
  } catch {
    return false;
  }
}

export function candidateExecutableNames(name: string, platform: NodeJS.Platform): string[] {
  if (platform !== "win32" || /\.[a-z0-9]+$/iu.test(name)) return [name];
  const pathExt = (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
    .split(";")
    .map((ext) => ext.trim().toLowerCase())
    .filter(Boolean);
  return [name, ...pathExt.map((ext) => `${name}${ext}`)];
}

export async function findOnPath(
  name: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Promise<string | undefined> {
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  const pathValue = env[pathKey] ?? process.env[pathKey] ?? "";
  const names = candidateExecutableNames(name, platform);
  for (const entry of pathValue.split(delimiter)) {
    const trimmed = entry.trim().replace(/^"|"$/gu, "");
    if (!trimmed) continue;
    for (const candidateName of names) {
      const candidate = join(trimmed, candidateName);
      if (await fileExists(candidate)) return candidate;
    }
  }
  return undefined;
}

export function parsePidFile(
  text: string,
): { readonly pid: number | null; readonly port: number | undefined } {
  const trimmed = text.trim();
  if (!trimmed) return { pid: null, port: undefined };
  if (trimmed.startsWith("{")) {
    try {
      const parsed = asRecord(JSON.parse(trimmed));
      return {
        pid: asPositiveInteger(parsed?.pid) ?? null,
        port: normalizePort(parsed?.port ?? parsed?.workerPort),
      };
    } catch {
      // fall through to plain text parsing
    }
  }
  const numbers = trimmed.match(/\d+/gu)?.map((item) => Number(item)) ?? [];
  const first = numbers[0];
  if (first === undefined) return { pid: null, port: undefined };
  if (numbers.length >= 2) {
    return { pid: asPositiveInteger(first) ?? null, port: normalizePort(numbers[1]) };
  }
  // `worker.pid` has historically stored either the pid or the worker port
  // depending on how the worker was launched. Keep both interpretations and
  // probe candidates until one responds.
  return { pid: asPositiveInteger(first) ?? null, port: normalizePort(first) };
}

export function extractErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function findPluginDirectory(
  rootDir: string,
  maxDepth: number,
): Promise<string | undefined> {
  if (!(await directoryExists(rootDir))) return undefined;
  const queue: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];
  let visited = 0;
  while (queue.length > 0 && visited < 300) {
    const current = queue.shift();
    if (!current) break;
    visited += 1;
    let entries;
    try {
      entries = await readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const path = join(current.dir, entry.name);
      if (entry.name.toLowerCase() === "claude-mem") return path;
      if (current.depth < maxDepth) queue.push({ dir: path, depth: current.depth + 1 });
    }
  }
  return undefined;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

export function sleepMs(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    const timer = setTimeout(resolvePromise, ms);
    timer.unref?.();
  });
}
