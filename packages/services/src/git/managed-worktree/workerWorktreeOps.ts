// Worker 按需受管 Worktree 的底层 Git 操作（docs/specs/worker-optional-worktree-isolation.md）。
// 只做受管目录内的只读预检、隔离目录重置与字节级脏基线带入；净变更三方合并见 workerWorktreeMerge.ts，
// 依赖指纹与离线安装见 workerWorktreeDeps.ts。目录记录、容量/LRU 与租约由上层 Host 服务持有。
import { constants as fsConstants } from "node:fs";
import { randomBytes } from "node:crypto";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  isManagedWorktreeBucket,
  isSamePath,
  managedWorktreeDirectoryName,
  resolveManagedWorktreeRoot,
} from "@zcode/shared/managed-worktree";
import { DEFAULT_GIT_COMMAND_TIMEOUT_MS, DEFAULT_GIT_OUTPUT_BYTES } from "../config.js";
import type {
  GitCommandExecutionResult,
  GitCommandProvider,
} from "../providers/gitCommandProvider.js";
import {
  computeDependencyStateAt,
  type DependencyManagerKind,
  type DependencyState,
} from "./workerWorktreeDeps.js";
import {
  createWorkerWorktreeMergeRunner,
  type WorkerWorktreeConflict,
  type WorkerWorktreeMergeOutcome,
} from "./workerWorktreeMerge.js";

export type { DependencyManagerKind, DependencyState } from "./workerWorktreeDeps.js";
export type { WorkerWorktreeConflict, WorkerWorktreeMergeOutcome } from "./workerWorktreeMerge.js";

const WORKTREE_ADD_TIMEOUT_MS = 10 * 60_000;
const WORKTREE_REMOVE_TIMEOUT_MS = 5 * 60_000;
const FILE_LIST_OUTPUT_BYTES = 32 * 1024 * 1024;
const FILE_LIST_TIMEOUT_MS = 2 * 60_000;
const MAX_PATCH_BYTES = 256 * 1024;
const COPY_MODE = fsConstants.COPYFILE_EXCL | fsConstants.COPYFILE_FICLONE;
const WORKTREE_INCLUDE_FILE = ".worktreeinclude";
const GIT_INDEX_ENV = "GIT_INDEX_FILE";
const CHECK_IGNORE_BATCH = 100;
const HEAD_REF = "HEAD";
const WORKER_SLOT_MARKER_NAME = "zcode-worker-warm";

export interface WorkerWorktreeSlotMarker {
  kind: "warm" | "active" | "leftover";
  workspaceKey: string;
  sourceRoot: string;
  lastUsedAt: number;
  dependencyFingerprint?: string | null;
  sessionId?: string;
  agentId?: string;
  executionId?: string;
  /** active 槽位用于重启后无损重建 WorkerRecord（继续支持 inspect/merge/discard 与冲突返工）。 */
  baselineTreeOid?: string;
  baselineHead?: string;
  workspacePath?: string;
  relativeCwd?: string;
}

export interface DiscoveredWorkerSlot {
  worktreeRoot: string;
  bucketDir: string;
  sourceRoot: string;
  marker: WorkerWorktreeSlotMarker;
  hasDependencies: boolean;
}

export interface WorkerWorktreeSource {
  checkoutRoot: string;
  sourceRoot: string;
  relativeCwd: string;
}

export interface WorkerWorktreeCarriedChanges {
  /** git diff --binary 的原始字节（Buffer），避免二进制补丁经 UTF-8 字符串损坏。 */
  staged: Buffer;
  unstaged: Buffer;
  untracked: string[];
  count: number;
}

export interface WorkerWorktreeFileChange {
  path: string;
  additions?: number;
  deletions?: number;
}

export interface WorkerWorktreeGitOps {
  managedRoot(): string;
  resolveSource(sourcePath: string): Promise<WorkerWorktreeSource | null>;
  resolveHead(checkoutRoot: string): Promise<string | null>;
  allocateLocation(sourceRoot: string): Promise<{ worktreeRoot: string; bucketDir: string }>;
  createDetachedWorktree(
    source: WorkerWorktreeSource,
    worktreeRoot: string,
    commit: string,
  ): Promise<{ ok: boolean; detail?: string }>;
  rollbackCreate(sourceRoot: string, bucketDir: string, worktreeRoot: string): Promise<void>;
  readDirtyChanges(
    checkoutRoot: string,
    commit: string,
  ): Promise<WorkerWorktreeCarriedChanges>;
  applyDirtyChanges(
    checkoutRoot: string,
    bucketDir: string,
    worktreeRoot: string,
    changes: WorkerWorktreeCarriedChanges,
  ): Promise<void>;
  copyIncludedFiles(sourceRoot: string, worktreeRoot: string): Promise<number>;
  computeTreeOid(worktreeRoot: string): Promise<string>;
  listNetChanges(
    worktreeRoot: string,
    baselineTreeOid: string,
    currentTreeOid: string,
    options?: { includePatch?: boolean; maxBytes?: number },
  ): Promise<{ files: WorkerWorktreeFileChange[]; patch?: string }>;
  mergeIntoMain(
    source: WorkerWorktreeSource,
    input: {
      baselineTreeOid: string;
      workerTreeOid: string;
      commitMode?: "patch" | "commit";
      commitMessage?: string;
    },
  ): Promise<WorkerWorktreeMergeOutcome>;
  resetWorktreeToWarm(worktreeRoot: string, sourceRoot: string, targetHead?: string): Promise<void>;
  removeWorktreeDirectory(sourceRoot: string, worktreeRoot: string): Promise<void>;
  hasDependencies(worktreeRoot: string): Promise<boolean>;
  isRemovalLeftover(worktreeRoot: string): Promise<boolean>;
  computeDependencyState(worktreeRoot: string): Promise<DependencyState>;
  writeSlotMarker(worktreeRoot: string, marker: WorkerWorktreeSlotMarker): Promise<void>;
  readSlotMarker(worktreeRoot: string): Promise<WorkerWorktreeSlotMarker | null>;
  listWorkerSlotDirectories(): Promise<DiscoveredWorkerSlot[]>;
}

function stderrDetail(result: GitCommandExecutionResult, limit = 500): string {
  return (result.stderr || result.stdout).trim().slice(0, limit);
}

function isRepoRelativePath(path: string): boolean {
  return (
    path.length > 0 &&
    !isAbsolute(path) &&
    !path.split(/[\\/]/u).includes("..") &&
    path !== ".git" &&
    !path.startsWith(".git/")
  );
}

export function createWorkerWorktreeGitOps(options: {
  commandProvider: GitCommandProvider;
  dataBaseDir: () => string;
}): WorkerWorktreeGitOps {
  const { commandProvider } = options;

  function run(
    cwd: string,
    args: string[],
    extra: {
      timeoutMs?: number;
      maxOutputBytes?: number;
      env?: NodeJS.ProcessEnv;
    } = {},
  ) {
    return commandProvider.run({
      cwd,
      args,
      timeoutMs: extra.timeoutMs ?? DEFAULT_GIT_COMMAND_TIMEOUT_MS,
      maxOutputBytes: extra.maxOutputBytes ?? DEFAULT_GIT_OUTPUT_BYTES,
      ...(extra.env ? { env: extra.env } : {}),
    });
  }

  async function realpathOr(path: string): Promise<string> {
    try {
      return await realpath(path);
    } catch {
      return resolve(path);
    }
  }

  function managedRoot(): string {
    return resolveManagedWorktreeRoot(options.dataBaseDir());
  }

  async function ensureManagedRoot(): Promise<string> {
    const root = managedRoot();
    await mkdir(root, { recursive: true });
    return realpathOr(root);
  }

  async function resolveSource(sourcePath: string): Promise<WorkerWorktreeSource | null> {
    const realSource = await realpathOr(sourcePath);
    const result = await run(realSource, [
      "rev-parse",
      "--path-format=absolute",
      "--show-toplevel",
      "--git-common-dir",
    ]);
    if (result.exitCode !== 0) return null;
    const [toplevel, commonDir] = result.stdout.split(/\r?\n/u).filter(Boolean);
    if (!toplevel || !commonDir) return null;
    const checkoutRoot = await realpathOr(toplevel);
    const realCommon = await realpathOr(commonDir);
    if (basename(realCommon) !== ".git") return null;
    return {
      checkoutRoot,
      sourceRoot: dirname(realCommon),
      relativeCwd: relative(checkoutRoot, realSource),
    };
  }

  async function resolveHead(checkoutRoot: string): Promise<string | null> {
    const result = await run(checkoutRoot, [
      "rev-parse",
      "--verify",
      "--quiet",
      `${HEAD_REF}^{commit}`,
    ]);
    const commit = result.stdout.trim();
    return result.exitCode === 0 && commit ? commit : null;
  }

  async function allocateLocation(
    sourceRoot: string,
  ): Promise<{ worktreeRoot: string; bucketDir: string }> {
    const root = await ensureManagedRoot();
    for (let attempt = 0; attempt < 64; attempt += 1) {
      const bucketDir = join(root, randomBytes(2).toString("hex"));
      try {
        await mkdir(bucketDir);
        return {
          bucketDir,
          worktreeRoot: join(bucketDir, managedWorktreeDirectoryName(sourceRoot)),
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    throw new Error("worktree.bucket-exhausted");
  }

  async function createDetachedWorktree(
    source: WorkerWorktreeSource,
    worktreeRoot: string,
    commit: string,
  ): Promise<{ ok: boolean; detail?: string }> {
    const added = await run(
      source.checkoutRoot,
      ["worktree", "add", "--detach", worktreeRoot, commit],
      { timeoutMs: WORKTREE_ADD_TIMEOUT_MS },
    );
    if (added.exitCode !== 0 || added.timedOut) {
      return { ok: false, detail: stderrDetail(added) };
    }
    return { ok: true };
  }

  async function rollbackCreate(
    sourceRoot: string,
    bucketDir: string,
    worktreeRoot: string,
  ): Promise<void> {
    await run(sourceRoot, ["worktree", "remove", "--force", worktreeRoot], {
      timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS,
    });
    await rm(bucketDir, { recursive: true, force: true });
    await run(sourceRoot, ["worktree", "prune"]);
  }

  async function readDirtyChanges(
    checkoutRoot: string,
    commit: string,
  ): Promise<WorkerWorktreeCarriedChanges> {
    // --output=<file> 让 git 自己把字节原样写盘（不经过 Node UTF-8 stdout 解码），
    // 同时保留 commandProvider 的 filter 禁用与 --no-ext-diff/--no-textconv 防护。
    const tempDir = await mkdtemp(join(tmpdir(), "zcode-worker-dirty-"));
    try {
      const stagedFile = join(tempDir, "staged.patch");
      const unstagedFile = join(tempDir, "unstaged.patch");
      const readDiffToFile = async (args: string[]) => {
        const result = await run(checkoutRoot, args, {
          timeoutMs: FILE_LIST_TIMEOUT_MS,
          maxOutputBytes: DEFAULT_GIT_OUTPUT_BYTES,
        });
        if (result.exitCode !== 0 || result.timedOut) {
          throw new Error(`git diff failed: ${stderrDetail(result) || result.exitCode}`);
        }
      };
      await readDiffToFile(["diff", "--cached", "--binary", `--output=${stagedFile}`, commit]);
      await readDiffToFile(["diff", "--binary", `--output=${unstagedFile}`]);
      const [staged, unstaged, stagedNames, unstagedNames, untrackedRaw] = await Promise.all([
        readFile(stagedFile),
        readFile(unstagedFile),
        run(checkoutRoot, ["diff", "--cached", "--name-only", "-z", commit], {
          timeoutMs: FILE_LIST_TIMEOUT_MS,
          maxOutputBytes: FILE_LIST_OUTPUT_BYTES,
        }),
        run(checkoutRoot, ["diff", "--name-only", "-z"], {
          timeoutMs: FILE_LIST_TIMEOUT_MS,
          maxOutputBytes: FILE_LIST_OUTPUT_BYTES,
        }),
        run(checkoutRoot, ["ls-files", "--others", "--exclude-standard", "-z"], {
          timeoutMs: FILE_LIST_TIMEOUT_MS,
          maxOutputBytes: FILE_LIST_OUTPUT_BYTES,
        }),
      ]);
      for (const list of [stagedNames, unstagedNames, untrackedRaw]) {
        if (list.exitCode !== 0 || list.outputTruncated) {
          throw new Error(`git file list failed: ${stderrDetail(list) || "output too large"}`);
        }
      }
      const untracked = untrackedRaw.stdout.split("\0").filter(Boolean);
      const changed = new Set([
        ...stagedNames.stdout.split("\0"),
        ...unstagedNames.stdout.split("\0"),
        ...untracked,
      ]);
      changed.delete("");
      return { staged, unstaged, untracked, count: changed.size };
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async function copyIncludedFile(sourceRoot: string, worktreeRoot: string, relativePath: string) {
    try {
      const info = await lstat(join(sourceRoot, relativePath));
      if (!info.isFile()) return false;
      const target = join(worktreeRoot, relativePath);
      await mkdir(dirname(target), { recursive: true });
      await copyFile(join(sourceRoot, relativePath), target, COPY_MODE);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  }

  async function copyIncludedFiles(sourceRoot: string, worktreeRoot: string): Promise<number> {
    const includePath = join(sourceRoot, WORKTREE_INCLUDE_FILE);
    const exists = await stat(includePath).then(
      (info) => info.isFile(),
      () => false,
    );
    if (!exists) return 0;
    const candidates = await run(
      sourceRoot,
      ["ls-files", "--others", "--ignored", `--exclude-from=${WORKTREE_INCLUDE_FILE}`, "-z"],
      { timeoutMs: FILE_LIST_TIMEOUT_MS, maxOutputBytes: FILE_LIST_OUTPUT_BYTES },
    );
    if (candidates.exitCode !== 0 || candidates.outputTruncated) {
      throw new Error(stderrDetail(candidates) || "worktreeinclude-list-failed");
    }
    const paths = candidates.stdout.split("\0").filter(Boolean);
    const ignored: string[] = [];
    for (let index = 0; index < paths.length; index += CHECK_IGNORE_BATCH) {
      const batch = paths.slice(index, index + CHECK_IGNORE_BATCH);
      const checked = await run(sourceRoot, ["check-ignore", "-z", "--", ...batch]);
      if (checked.exitCode === 1) continue;
      if (checked.exitCode !== 0) throw new Error(stderrDetail(checked));
      ignored.push(...checked.stdout.split("\0").filter(Boolean));
    }
    let copied = 0;
    for (const relativePath of ignored) {
      if (await copyIncludedFile(sourceRoot, worktreeRoot, relativePath)) copied += 1;
    }
    return copied;
  }

  async function applyDirtyChanges(
    _checkoutRoot: string,
    bucketDir: string,
    worktreeRoot: string,
    changes: WorkerWorktreeCarriedChanges,
  ): Promise<void> {
    const apply = async (name: string, patch: Buffer, args: string[]) => {
      if (patch.length === 0) return;
      const file = join(bucketDir, name);
      await writeFile(file, patch);
      try {
        const applied = await run(worktreeRoot, ["apply", ...args, "--binary", file], {
          timeoutMs: FILE_LIST_TIMEOUT_MS,
        });
        if (applied.exitCode !== 0) {
          throw new Error(`git apply failed: ${stderrDetail(applied) || applied.exitCode}`);
        }
      } finally {
        await rm(file, { force: true }).catch(() => undefined);
      }
    };
    await apply(".zcode-worker-carry-staged.patch", changes.staged, ["--index"]);
    await apply(".zcode-worker-carry-unstaged.patch", changes.unstaged, []);
    for (const relativePath of changes.untracked) {
      if (!isRepoRelativePath(relativePath)) continue;
      // 未跟踪文件可能已被加入忽略规则变化，直接字节复制（不经过 COPYFILE_EXCL 跳过已有文件时先 unlink 目标）。
      const sourcePath = join(_checkoutRoot, relativePath);
      const target = join(worktreeRoot, relativePath);
      await mkdir(dirname(target), { recursive: true });
      await copyFile(sourcePath, target);
    }
  }

  async function gitPath(worktreeRoot: string, path: string): Promise<string> {
    const result = await run(worktreeRoot, ["rev-parse", "--git-path", path]);
    const raw = result.stdout.trim();
    return isAbsolute(raw) ? raw : resolve(worktreeRoot, raw);
  }

  async function computeTreeOid(worktreeRoot: string): Promise<string> {
    const indexPath = await gitPath(worktreeRoot, "index");
    const tempRoot = await gitPath(worktreeRoot, "worker-index");
    const tempIndex = `${tempRoot}-${randomBytes(4).toString("hex")}`;
    const env = { [GIT_INDEX_ENV]: tempIndex };
    try {
      await copyFile(indexPath, tempIndex, COPY_MODE).catch(async (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") {
          await writeFile(tempIndex, "");
          return;
        }
        throw error;
      });
      const added = await run(worktreeRoot, ["add", "-A"], {
        env,
        timeoutMs: FILE_LIST_TIMEOUT_MS,
        maxOutputBytes: FILE_LIST_OUTPUT_BYTES,
      });
      if (added.exitCode !== 0) throw new Error(stderrDetail(added) || "worker-index-add-failed");
      const written = await run(worktreeRoot, ["write-tree"], { env });
      const tree = written.stdout.trim();
      if (written.exitCode !== 0 || !tree) {
        throw new Error(stderrDetail(written) || "worker-index-write-tree-failed");
      }
      return tree;
    } finally {
      await rm(tempIndex, { force: true }).catch(() => undefined);
    }
  }

  async function listNetChanges(
    worktreeRoot: string,
    baselineTreeOid: string,
    currentTreeOid: string,
    listOptions: { includePatch?: boolean; maxBytes?: number } = {},
  ): Promise<{ files: WorkerWorktreeFileChange[]; patch?: string }> {
    const stats = await run(
      worktreeRoot,
      ["diff", "--no-renames", "--numstat", "-z", baselineTreeOid, currentTreeOid],
      { timeoutMs: FILE_LIST_TIMEOUT_MS, maxOutputBytes: FILE_LIST_OUTPUT_BYTES },
    );
    if (stats.exitCode !== 0) throw new Error(stderrDetail(stats) || "worker-numstat-failed");
    const files: WorkerWorktreeFileChange[] = [];
    for (const token of stats.stdout.split("\0")) {
      if (!token) continue;
      const [additions, deletions, path] = token.split("\t");
      if (!path) continue;
      files.push({
        path,
        ...(additions && additions !== "-" ? { additions: Number(additions) } : {}),
        ...(deletions && deletions !== "-" ? { deletions: Number(deletions) } : {}),
      });
    }
    let patch: string | undefined;
    if (listOptions.includePatch) {
      const maxBytes = Math.min(listOptions.maxBytes ?? MAX_PATCH_BYTES, MAX_PATCH_BYTES);
      const diff = await run(
        worktreeRoot,
        ["diff", "--binary", "--no-ext-diff", "--no-textconv", baselineTreeOid, currentTreeOid],
        { timeoutMs: FILE_LIST_TIMEOUT_MS, maxOutputBytes: maxBytes },
      );
      if (diff.exitCode !== 0) throw new Error(stderrDetail(diff) || "worker-diff-failed");
      patch = diff.stdout.slice(0, maxBytes);
    }
    return { files, ...(patch !== undefined ? { patch } : {}) };
  }

  async function resetWorktreeToWarm(
    worktreeRoot: string,
    sourceRoot: string,
    targetHead?: string,
  ): Promise<void> {
    const head = targetHead ?? (await resolveHead(sourceRoot));
    if (!head) throw new Error("worktree.head-unavailable");
    const detached = await run(
      worktreeRoot,
      ["checkout", "--detach", "--force", head],
      { timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS },
    );
    if (detached.exitCode !== 0) throw new Error(stderrDetail(detached) || "worktree.reset-failed");
    const reset = await run(worktreeRoot, ["reset", "--hard"]);
    if (reset.exitCode !== 0) throw new Error(stderrDetail(reset) || "worktree.reset-failed");
    // 绝不加 -x / -ff：保留被 .gitignore 忽略的 node_modules、dist、.tsbuildinfo 等热依赖。
    const cleaned = await run(worktreeRoot, ["clean", "-fd"], {
      timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS,
    });
    if (cleaned.exitCode !== 0) throw new Error(stderrDetail(cleaned) || "worktree.clean-failed");
  }

  async function removeWorktreeDirectory(sourceRoot: string, worktreeRoot: string): Promise<void> {
    const removed = await run(sourceRoot, ["worktree", "remove", "--force", worktreeRoot], {
      timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS,
    });
    if (removed.exitCode !== 0) {
      // Windows 外部句柄锁偶发导致 git worktree remove 部分成功（登记已删但目录残留）：
      // 确认 .git 指针已失效后再直接删目录，避免把残留误报为可用 worktree。
      if (await isRemovalLeftover(worktreeRoot)) {
        await rm(worktreeRoot, { recursive: true, force: true });
      } else {
        throw new Error(stderrDetail(removed) || "worktree.remove-failed");
      }
    }
    await rmdir(dirname(worktreeRoot)).catch(() => undefined);
  }

  async function hasDependencies(worktreeRoot: string): Promise<boolean> {
    const hasNodeModules = await stat(join(worktreeRoot, "node_modules")).then(
      (info) => info.isDirectory(),
      () => false,
    );
    if (hasNodeModules) return true;
    return stat(join(worktreeRoot, ".venv")).then(
      (info) => info.isDirectory(),
      () => false,
    );
  }

  async function isRemovalLeftover(worktreeRoot: string): Promise<boolean> {
    try {
      await lstat(join(worktreeRoot, ".git"));
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
  }

  async function writeSlotMarker(
    worktreeRoot: string,
    marker: WorkerWorktreeSlotMarker,
  ): Promise<void> {
    // 写入 git worktree 私有 admin 目录（随 git worktree remove 自动清理，不污染工作树也不引入第二份全局状态文件）。
    const markerPath = await gitPath(worktreeRoot, WORKER_SLOT_MARKER_NAME);
    await writeFile(markerPath, JSON.stringify(marker), "utf8");
  }

  async function readSlotMarker(worktreeRoot: string): Promise<WorkerWorktreeSlotMarker | null> {
    if (await isRemovalLeftover(worktreeRoot)) return null;
    try {
      const markerPath = await gitPath(worktreeRoot, WORKER_SLOT_MARKER_NAME);
      const raw = await readFile(markerPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<WorkerWorktreeSlotMarker>;
      if (
        (parsed.kind !== "warm" && parsed.kind !== "active" && parsed.kind !== "leftover") ||
        typeof parsed.workspaceKey !== "string" ||
        !parsed.workspaceKey ||
        typeof parsed.sourceRoot !== "string" ||
        !parsed.sourceRoot ||
        typeof parsed.lastUsedAt !== "number"
      ) {
        return null;
      }
      const str = (v: unknown): string | undefined =>
        typeof v === "string" && v.length > 0 ? v : undefined;
      return {
        kind: parsed.kind,
        workspaceKey: parsed.workspaceKey,
        sourceRoot: parsed.sourceRoot,
        lastUsedAt: parsed.lastUsedAt,
        ...(parsed.dependencyFingerprint !== undefined
          ? { dependencyFingerprint: parsed.dependencyFingerprint }
          : {}),
        ...(str(parsed.sessionId) ? { sessionId: str(parsed.sessionId)! } : {}),
        ...(str(parsed.agentId) ? { agentId: str(parsed.agentId)! } : {}),
        ...(str(parsed.executionId) ? { executionId: str(parsed.executionId)! } : {}),
        ...(str(parsed.baselineTreeOid) ? { baselineTreeOid: str(parsed.baselineTreeOid)! } : {}),
        ...(str(parsed.baselineHead) ? { baselineHead: str(parsed.baselineHead)! } : {}),
        ...(str(parsed.workspacePath) ? { workspacePath: str(parsed.workspacePath)! } : {}),
        ...(typeof parsed.relativeCwd === "string" ? { relativeCwd: parsed.relativeCwd } : {}),
      };
    } catch {
      return null;
    }
  }

  async function listWorkerSlotDirectories(): Promise<DiscoveredWorkerSlot[]> {
    const root = await realpath(managedRoot()).catch(() => null);
    if (!root) return [];
    const buckets = await readdir(root, { withFileTypes: true }).catch(() => []);
    const discovered: DiscoveredWorkerSlot[] = [];
    for (const bucket of buckets) {
      if (!bucket.isDirectory() || !isManagedWorktreeBucket(bucket.name)) continue;
      const bucketDir = join(root, bucket.name);
      const entries = await readdir(bucketDir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const worktreeRoot = join(bucketDir, entry.name);
        if (await isRemovalLeftover(worktreeRoot)) continue;
        const marker = await readSlotMarker(worktreeRoot);
        if (!marker) continue;
        const source = await resolveSource(worktreeRoot);
        if (!source || !isSamePath(source.checkoutRoot, worktreeRoot)) continue;
        discovered.push({
          worktreeRoot,
          bucketDir,
          sourceRoot: source.sourceRoot,
          marker,
          hasDependencies: await hasDependencies(worktreeRoot),
        });
      }
    }
    return discovered;
  }

  const mergeIntoMain = createWorkerWorktreeMergeRunner({
    commandProvider,
    managedRoot,
    resolveHead,
    computeTreeOid,
  });

  return {
    managedRoot,
    resolveSource,
    resolveHead,
    allocateLocation,
    createDetachedWorktree,
    rollbackCreate,
    readDirtyChanges,
    applyDirtyChanges,
    copyIncludedFiles,
    computeTreeOid,
    listNetChanges,
    mergeIntoMain,
    resetWorktreeToWarm,
    removeWorktreeDirectory,
    hasDependencies,
    isRemovalLeftover,
    computeDependencyState: computeDependencyStateAt,
    writeSlotMarker,
    readSlotMarker,
    listWorkerSlotDirectories,
  };
}

/** 判定路径是否属于受管 Worker worktree（<managedRoot>/<bucket>/<name>）。 */
export async function isManagedWorkerWorktreePath(
  dataBaseDir: string,
  candidatePath: string,
): Promise<boolean> {
  const root = await realpath(resolveManagedWorktreeRoot(dataBaseDir)).catch(() => null);
  const target = await realpath(candidatePath).catch(() => null);
  if (!root || !target) return false;
  const rel = relative(root, target);
  const parts = rel.split(/[\\/]/u).filter(Boolean);
  return parts.length === 2 && isManagedWorktreeBucket(parts[0]!) && parts[1]!.length > 0;
}

export function sameWorkerWorktreePath(left: string, right: string): boolean {
  return isSamePath(left, right);
}
