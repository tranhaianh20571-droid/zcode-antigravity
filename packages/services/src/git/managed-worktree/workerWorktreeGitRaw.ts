// 字节级 Git stdout 落盘辅助：供 `cat-file blob` / `merge-file -p` 直接把原始字节写进临时文件，
// 避免 `GitCommandProvider.run` 的 UTF-8 字符串解码损坏非 UTF-8 文本或二进制内容。
// 命令与参数全部由内部常量构造（无外部 shell 拼接），继承 getGitCommandEnv 环境隔离与超时杀进程策略。
import { spawn } from "node:child_process";
import { open } from "node:fs/promises";
import { getGitCommandEnv, DEFAULT_GIT_COMMAND_TIMEOUT_MS } from "../config.js";
import {
  buildProductGitArgs,
  type GitCommandProvider,
} from "../providers/gitCommandProvider.js";

const STDERR_LIMIT_BYTES = 16 * 1024;
const KILL_GRACE_MS = 2_000;

function mergeEnv(override: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  const base = getGitCommandEnv();
  if (!override) return base;
  const overrideKeys = new Set(Object.keys(override).map((key) => key.toUpperCase()));
  const merged: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (!overrideKeys.has(key.toUpperCase())) merged[key] = value;
  }
  return { ...merged, ...override };
}

function killTree(pid: number | undefined, child: ReturnType<typeof spawn>): void {
  if (process.platform === "win32" && typeof pid === "number") {
    const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    killer.once("error", () => child.kill());
    killer.unref();
    return;
  }
  child.kill("SIGKILL");
}

export async function runGitToFile(
  commandProvider: GitCommandProvider,
  input: {
    cwd: string;
    args: string[];
    outFile: string;
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
  },
): Promise<{ exitCode: number | null; stderr: string; timedOut: boolean }> {
  const binaryPath = await commandProvider.resolveGitBinary();
  if (!binaryPath) throw new Error("git-binary-unavailable");
  const handle = await open(input.outFile, "w");
  const timeoutMs = input.timeoutMs ?? DEFAULT_GIT_COMMAND_TIMEOUT_MS;
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(binaryPath, buildProductGitArgs(input.args), {
        cwd: input.cwd,
        env: mergeEnv(input.env),
        stdio: ["ignore", handle.fd, "pipe"],
        windowsHide: true,
      });
      let stderr = "";
      let timedOut = false;
      let settled = false;
      const finish = (exitCode: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ exitCode, stderr, timedOut });
      };
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill();
        const grace = setTimeout(() => killTree(child.pid, child), KILL_GRACE_MS);
        grace.unref();
      }, timeoutMs);
      timer.unref?.();
      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderr.length < STDERR_LIMIT_BYTES) stderr += chunk.toString("utf8");
      });
      child.once("error", (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      });
      child.once("close", (exitCode) => finish(exitCode));
    });
  } finally {
    await handle.close().catch(() => undefined);
  }
}
