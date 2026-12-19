// 基准运行器：每个 (profile, task, run) 在独立临时 home/storage/workspace 中运行真实 CLI 子进程，
// 然后只读采集会话用量与 model-io 指标并判分（规格 §3.4）。
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { collectRunMetrics } from "./metrics.ts";
import type {
  BrowserUseProfileName,
  GradeResult,
  PreloadProbeResult,
  RunRecord,
  TaskDefinition,
  TaskFixtureServerLike,
} from "./types.ts";

/** 只继承运行系统必需的变量；不把父进程的 ZCODE_*、API Key 或代理凭据带进隔离运行。 */
const SYSTEM_ENV_KEYS = [
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "WINDIR",
  "COMSPEC",
  "TEMP",
  "TMP",
  "TMPDIR",
  "USERNAME",
  "USERDOMAIN",
  "OS",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PROGRAMW6432",
  "PROGRAMDATA",
  "COMMONPROGRAMFILES",
  "APPDATA",
  "LOCALAPPDATA",
  "HOMEDRIVE",
  "HOMEPATH",
  "XDG_RUNTIME_DIR",
  "DISPLAY",
  "WAYLAND_DISPLAY",
] as const;

export interface SpawnRunInput {
  cliPath: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
}

export interface SpawnRunResult {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  wallMs: number;
  spawnError?: string;
}

export interface RunnerOptions {
  cliPath: string;
  model: string;
  profiles: readonly BrowserUseProfileName[];
  tasks: readonly TaskDefinition[];
  runs: number;
  fixture: TaskFixtureServerLike;
  providerConfigPath?: string;
  browserExecutable?: string;
  timeoutMs: number;
  keepRuns?: boolean;
  preloadProbe: PreloadProbeResult;
  /** 注入点（测试/嵌入）；默认 spawn 真正的 CLI。 */
  spawnRun?: (input: SpawnRunInput) => Promise<SpawnRunResult>;
  onProgress?: (message: string) => void;
  onRun?: (record: RunRecord) => void;
  /** 断点续跑：返回 true 的场次不执行，也不产生 onRun。 */
  skipRun?: (taskId: string, profile: BrowserUseProfileName, runIndex: number) => boolean;
}

export function buildIsolatedEnv(input: {
  homeDir: string;
  profile: BrowserUseProfileName;
  providerConfigPath?: string;
  baseEnv?: NodeJS.ProcessEnv;
}): NodeJS.ProcessEnv {
  const base = input.baseEnv ?? process.env;
  const env: NodeJS.ProcessEnv = {};
  const lowerToKey = new Map(Object.keys(base).map((key) => [key.toLowerCase(), key]));
  for (const wanted of SYSTEM_ENV_KEYS) {
    const actual = lowerToKey.get(wanted.toLowerCase());
    const value = actual ? base[actual] : undefined;
    // 保留父进程里的真实键名大小写（Windows 上变量名大小写不敏感，但 Node 在 POSIX 上区分）。
    if (value !== undefined) env[actual ?? wanted] = value;
  }
  env.HOME = input.homeDir;
  env.USERPROFILE = input.homeDir;
  env.ZCODE_STORAGE_DIR = join(input.homeDir, ".zcode");
  env.ZCODE_BROWSER_USE_PROFILE = input.profile;
  if (input.providerConfigPath) {
    env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = resolve(input.providerConfigPath);
  }
  return env;
}

export function buildCliArgs(input: {
  prompt: string;
  workspace: string;
  model: string;
  browserExecutable?: string;
}): string[] {
  return [
    "--prompt",
    input.prompt,
    "--browser-use=headless",
    "--model",
    input.model,
    "--output-format",
    "json",
    "--no-color",
    "--mode",
    "yolo",
    "--cwd",
    input.workspace,
    ...(input.browserExecutable ? ["--browser-executable", input.browserExecutable] : []),
  ];
}

export function parseCliJsonOutput(stdout: string): {
  sessionId?: string;
  response?: string;
  parseError?: string;
} {
  const trimmed = stdout.trim();
  if (!trimmed) return { parseError: "empty stdout" };
  const candidates = [
    trimmed,
    ...trimmed
      .split(/\r?\n/)
      .reverse()
      .filter((line) => line.trim()),
  ];
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return {
          ...(typeof parsed.sessionId === "string" ? { sessionId: parsed.sessionId } : {}),
          ...(typeof parsed.response === "string" ? { response: parsed.response } : {}),
        };
      }
    } catch {
      // 继续尝试最后一行。
    }
  }
  return { parseError: "stdout is not a single JSON object" };
}

function killProcessTree(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
    } catch {
      child.kill();
    }
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // 进程可能已退出。
    }
  }
}

export function spawnCliProcess(input: SpawnRunInput): Promise<SpawnRunResult> {
  return new Promise((resolveResult) => {
    const startedAt = performance.now();
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    const finish = (exitCode: number | null, signal: string | null, spawnError?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveResult({
        exitCode,
        signal,
        timedOut,
        stdout,
        stderr,
        wallMs: performance.now() - startedAt,
        ...(spawnError ? { spawnError } : {}),
      });
    };
    const child = spawn(process.execPath, [input.cliPath, ...input.args], {
      cwd: input.cwd,
      env: input.env,
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
      // 给 killed 进程一点时间退出；仍未退出时返回超时结果，避免 harness 永久挂起。
      setTimeout(
        () => finish(null, "SIGKILL", `timed out after ${input.timeoutMs}ms`),
        5_000,
      ).unref?.();
    }, input.timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout += chunk.toString();
      if (stdout.length > 2 * 1024 * 1024) stdout = stdout.slice(-2 * 1024 * 1024);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr += chunk.toString();
      if (stderr.length > 64 * 1024) stderr = stderr.slice(-64 * 1024);
    });
    child.once("error", (error) => finish(null, null, error.message));
    child.once("close", (code, signal) => finish(code, signal));
  });
}

async function removeWithRetry(path: string): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      await rm(path, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt === 3) {
        // 清理失败不覆盖运行结论；保留目录路径便于排查（不写入报告中的临时路径之外的信息）。
        void error;
        return;
      }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 250 * (attempt + 1)));
    }
  }
}

export async function runOneTask(input: {
  options: RunnerOptions;
  task: TaskDefinition;
  profile: BrowserUseProfileName;
  runIndex: number;
}): Promise<RunRecord> {
  const { options, task, profile, runIndex } = input;
  const runId = `${profile}-${task.id}-r${runIndex + 1}-${randomUUID().slice(0, 8)}`;
  const startedAt = new Date().toISOString();
  const runDir = await mkdtemp(join(tmpdir(), "zcode-browser-ab-"));
  const homeDir = join(runDir, "home");
  const workspace = join(runDir, "workspace");
  const storageDir = join(homeDir, ".zcode");
  await mkdir(homeDir, { recursive: true });
  // 修复原因：Windows 上把 USERPROFILE 指向全新隔离目录时，Chrome 启动需要 `%USERPROFILE%\AppData\Local`
  // 存在，否则 headless 启动直接退出（"DevTools remote debugging requires a non-default data directory"）。
  if (process.platform === "win32") {
    await mkdir(join(homeDir, "AppData", "Local"), { recursive: true });
  }
  await mkdir(workspace, { recursive: true });
  const url = `${options.fixture.origin}${task.startPath(runId)}`;
  const prompt = task.prompt(url);
  const env = buildIsolatedEnv({
    homeDir,
    profile,
    ...(options.providerConfigPath ? { providerConfigPath: options.providerConfigPath } : {}),
  });
  const args = buildCliArgs({
    prompt,
    workspace,
    model: options.model,
    ...(options.browserExecutable ? { browserExecutable: options.browserExecutable } : {}),
  });
  const spawnRun = options.spawnRun ?? spawnCliProcess;
  let result: SpawnRunResult;
  try {
    result = await spawnRun({
      cliPath: options.cliPath,
      args,
      cwd: workspace,
      env,
      timeoutMs: options.timeoutMs,
    });
  } catch (error) {
    result = {
      exitCode: null,
      signal: null,
      timedOut: false,
      stdout: "",
      stderr: "",
      wallMs: 0,
      spawnError: error instanceof Error ? error.message : String(error),
    };
  }

  const parsed = parseCliJsonOutput(result.stdout);
  const baseRecord: RunRecord = {
    taskId: task.id,
    taskCode: task.code,
    profile,
    runIndex,
    status: "failed",
    passed: false,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    wallMs: Math.round(result.wallMs),
    startedAt,
    ...(parsed.response !== undefined ? { response: parsed.response } : {}),
    ...(parsed.sessionId !== undefined ? { sessionId: parsed.sessionId } : {}),
    ...(result.stderr.trim() ? { stderrTail: result.stderr.trim().slice(-4000) } : {}),
  };

  const errorReason = result.spawnError
    ? `spawn failed: ${result.spawnError}`
    : result.timedOut
      ? `timed out after ${options.timeoutMs}ms`
      : result.exitCode !== 0
        ? `CLI exited with code ${String(result.exitCode)}`
        : parsed.parseError
          ? parsed.parseError
          : !parsed.sessionId
            ? "CLI output is missing sessionId"
            : undefined;

  let grade: GradeResult | undefined;
  if (!errorReason && parsed.response !== undefined) {
    try {
      grade = task.grade({ response: parsed.response, state: options.fixture.stateFor(runId) });
    } catch (error) {
      grade = {
        passed: false,
        checks: [],
        reason: `grading threw: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  if (errorReason) {
    baseRecord.status = "error";
    baseRecord.passed = false;
    baseRecord.error = errorReason;
    baseRecord.reason = errorReason;
  } else if (grade) {
    baseRecord.status = grade.passed ? "passed" : "failed";
    baseRecord.passed = grade.passed;
    baseRecord.checks = grade.checks;
    if (grade.reason) baseRecord.reason = grade.reason;
  }

  if (parsed.sessionId) {
    const preloadPerCall =
      options.preloadProbe.status === "ready" && options.preloadProbe.medianMs !== undefined
        ? options.preloadProbe.medianMs
        : null;
    try {
      baseRecord.metrics = await collectRunMetrics({
        storageDir,
        sessionId: parsed.sessionId,
        wallMs: Math.round(result.wallMs),
        hostPreloadPerCallMs: preloadPerCall,
        hostPreloadEstimated: preloadPerCall !== null,
      });
    } catch (error) {
      baseRecord.metrics = undefined;
      baseRecord.error = `metrics collection failed: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  if (!options.keepRuns) await removeWithRetry(runDir);
  return baseRecord;
}

export async function runBenchmark(options: RunnerOptions): Promise<RunRecord[]> {
  const records: RunRecord[] = [];
  for (const profile of options.profiles) {
    for (const task of options.tasks) {
      for (let runIndex = 0; runIndex < options.runs; runIndex += 1) {
        if (options.skipRun?.(task.id, profile, runIndex)) {
          options.onProgress?.(
            `[ab] ${profile} ${task.code} run ${runIndex + 1}/${options.runs}: skipped (resume)`,
          );
          continue;
        }
        options.onProgress?.(`[ab] ${profile} ${task.code} run ${runIndex + 1}/${options.runs}`);
        const record = await runOneTask({ options, task, profile, runIndex });
        records.push(record);
        options.onRun?.(record);
        options.onProgress?.(
          `[ab] ${profile} ${task.code} run ${runIndex + 1}: ${record.status}` +
            ` wall=${record.wallMs}ms` +
            (record.metrics
              ? ` model=${Math.round(record.metrics.modelMs)}ms browser=${Math.round(record.metrics.browserMs)}ms rounds=${record.metrics.rounds} calls=${record.metrics.browserCalls} tokens=${record.metrics.totalTokens}`
              : ""),
        );
      }
    }
  }
  return records;
}
