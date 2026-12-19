import { mkdir, readFile, realpath, stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  gitBashPathToWindowsPath,
  type ExecutionCommand,
  type ExecutionRequest,
  type ExecutionShellDialect,
  windowsPathToGitBashPath,
} from "@zcode/contracts";
import { decodeExecutionOutputBuffer } from "./outputEncoding.js";

export interface CwdCapturePlan {
  command: ExecutionCommand;
  cwdFilePath?: string;
}

export async function createCwdCapturePlan(
  request: ExecutionRequest,
  options: {
    dialect: ExecutionShellDialect;
    platform: NodeJS.Platform;
  },
): Promise<CwdCapturePlan> {
  if (request.captureCwdAfterSuccess !== true || request.command.mode !== "shell") {
    return { command: request.command };
  }

  const cwdCaptureDir = tmpdir();
  await mkdir(cwdCaptureDir, { recursive: true });
  const cwdFilePath = join(cwdCaptureDir, `zcode-${crypto.randomUUID()}-cwd`);

  // 每次 Bash 仍启动新 shell；成功后只把最终 pwd -P 写回主进程，不能持久化 env/alias/function。
  // 默认 shell、hooks、background command 不走这个分支，避免改变其它执行面。
  const wrappedCommand =
    options.dialect === "cmd"
      ? createWindowsCmdCwdCaptureCommand(request.command.command, cwdFilePath)
      : createPosixCwdCaptureCommand(
          request.command.command,
          options.dialect === "git-bash" ? windowsPathToGitBashPath(cwdFilePath) : cwdFilePath,
        );

  return {
    command: {
      ...request.command,
      command: wrappedCommand,
    },
    cwdFilePath,
  };
}

function createPosixCwdCaptureCommand(command: string, cwdFilePath: string): string {
  return [
    command,
    "__zcode_status=$?",
    `if [ "$__zcode_status" -eq 0 ]; then pwd -P > ${shellQuote(cwdFilePath)}; fi`,
    'exit "$__zcode_status"',
  ].join("\n");
}

function createWindowsCmdCwdCaptureCommand(command: string, cwdFilePath: string): string {
  // cmd /c 只执行首行，%ERRORLEVEL% 又会提前展开。失败时用 exit /b 原样返回，
  // 成功后独立采集，避免用户的「cd 目录 || 备用命令」短路掉末尾的 && cd。
  // 连接符前不加空格（echo 会输出它），采集失败也不能改变原命令的成功状态。
  return `${command}|| exit /b & (cd > ${cmdQuote(cwdFilePath)} || exit /b 0) 2>nul`;
}

export async function readCapturedCwd(
  cwdFilePath: string | undefined,
  options: { dialect: ExecutionShellDialect; legacyOutputEncoding: string | null },
): Promise<string | undefined> {
  if (!cwdFilePath) return undefined;
  try {
    // CMD 重定向的目录名可能使用系统代码页，复用当前命令已解析的编码。
    const value = decodeExecutionOutputBuffer(
      await readFile(cwdFilePath),
      options.dialect === "cmd" ? options.legacyOutputEncoding : null,
    ).replace(/\r?\n$/u, "");
    if (!value) return undefined;
    const hostValue = normalizeCapturedCwdForHost(value, options.dialect);
    const stats = await stat(hostValue);
    if (!stats.isDirectory()) return undefined;
    return await realpath(hostValue);
  } catch {
    return undefined;
  } finally {
    try {
      await unlink(cwdFilePath);
    } catch {
      // cwd 捕获只影响内部会话状态，清理失败不能影响工具结果。
    }
  }
}

export function normalizeCapturedCwdForHost(value: string, dialect: ExecutionShellDialect): string {
  return dialect === "git-bash" ? gitBashPathToWindowsPath(value) : value;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function cmdQuote(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}
