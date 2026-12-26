// Worker 净变更三方合并到底层主工作区（docs/specs/worker-optional-worktree-isolation.md §2.6）。
// 安全约束：
// - 全部 blob / 工作树内容以 Buffer 读写，二进制与非 UTF-8 字节不经过字符串编解码；
// - 冲突只回传冲突块摘要，主工作区零写入；绝不执行 `git apply --3way` 到脏主工作区；
// - patch 模式不触碰真实 index；commit 模式用隔离 GIT_INDEX_FILE 提交并拒绝卷入用户已暂存/未暂存改动。
import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { DEFAULT_GIT_COMMAND_TIMEOUT_MS, DEFAULT_GIT_OUTPUT_BYTES } from "../config.js";
import type { GitCommandProvider } from "../providers/gitCommandProvider.js";
import { runGitToFile } from "./workerWorktreeGitRaw.js";

const FILE_LIST_TIMEOUT_MS = 2 * 60_000;
const MAX_CONFLICT_HUNKS = 8;
const MAX_CONFLICT_HUNK_CHARS = 2_000;
const GIT_INDEX_ENV = "GIT_INDEX_FILE";
const HEAD_REF = "HEAD";
const DEFAULT_COMMIT_MESSAGE = "Apply isolated worker changes";

export interface WorkerWorktreeConflict {
  path: string;
  hunks?: string[];
}

export type WorkerWorktreeMergeOutcome =
  | {
      status: "merged";
      appliedFiles: string[];
      commitSha?: string;
      unrecoveredPaths?: string[];
    }
  | {
      status: "conflict";
      conflicts: WorkerWorktreeConflict[];
      /** 冲突时主工作区树 OID（内部供 Host 判定「同一主工作区状态」是否变化，不直接作为 RPC 字段）。 */
      mainTreeOid: string;
    }
  | { status: "failed"; code: string; detail?: string; unrecoveredPaths?: string[] };

interface MergeSource {
  checkoutRoot: string;
  sourceRoot: string;
  relativeCwd: string;
}

interface PlannedEntry {
  path: string;
  content: Buffer | null;
  mode: string;
  blobOid?: string;
}

interface AppliedRecord {
  path: string;
  content: Buffer | null;
  previous: Buffer | null;
  mode: string;
}

function stderrDetail(result: { stderr: string; stdout?: string }, limit = 500): string {
  return (result.stderr || result.stdout || "").trim().slice(0, limit);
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

function looksBinaryBuffer(buf: Buffer): boolean {
  return buf.subarray(0, 8_000).includes(0);
}

function buffersEqual(left: Buffer | null, right: Buffer | null): boolean {
  if (left === null || right === null) return left === right;
  return left.equals(right);
}

/** 只提取 <<<<<<< 到 >>>>>>> 冲突块，避免把整段文件内容塞进冲突响应。 */
export function extractConflictHunks(text: string): string[] {
  const blocks =
    text.match(/^<<<<<<<[^\r\n]*\r?\n[\s\S]*?^>>>>>>>[^\r\n]*$/gmu) ?? [];
  const chosen = blocks.length > 0 ? blocks.slice(0, MAX_CONFLICT_HUNKS) : [text.slice(0, MAX_CONFLICT_HUNK_CHARS)];
  return chosen.map((block) =>
    block.length > MAX_CONFLICT_HUNK_CHARS
      ? `${block.slice(0, MAX_CONFLICT_HUNK_CHARS - 1)}…`
      : block,
  );
}

export function createWorkerWorktreeMergeRunner(deps: {
  commandProvider: GitCommandProvider;
  managedRoot: () => string;
  resolveHead: (checkoutRoot: string) => Promise<string | null>;
  computeTreeOid: (worktreeRoot: string) => Promise<string>;
}): (source: MergeSource, input: {
  baselineTreeOid: string;
  workerTreeOid: string;
  commitMode?: "patch" | "commit";
  commitMessage?: string;
}) => Promise<WorkerWorktreeMergeOutcome> {
  const { commandProvider } = deps;

  function run(cwd: string, args: string[], env?: NodeJS.ProcessEnv) {
    return commandProvider.run({
      cwd,
      args,
      timeoutMs: DEFAULT_GIT_COMMAND_TIMEOUT_MS,
      maxOutputBytes: DEFAULT_GIT_OUTPUT_BYTES,
      ...(env ? { env } : {}),
    });
  }

  async function listChangedPaths(
    cwd: string,
    fromTree: string,
    toTree: string,
  ): Promise<Array<{ status: string; path: string }>> {
    const result = await run(cwd, ["diff", "--no-renames", "--name-status", "-z", fromTree, toTree]);
    if (result.exitCode !== 0) throw new Error(stderrDetail(result) || "worker-diff-failed");
    const tokens = result.stdout.split("\0").filter(Boolean);
    const changes: Array<{ status: string; path: string }> = [];
    for (let index = 0; index + 1 < tokens.length; index += 2) {
      changes.push({ status: tokens[index]!.charAt(0), path: tokens[index + 1]! });
    }
    return changes;
  }

  async function readWorktreeBuffer(root: string, path: string): Promise<Buffer | null> {
    try {
      return await readFile(join(root, path));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async function readTreeBlobToBuffer(
    cwd: string,
    treeOid: string,
    path: string,
    outFile: string,
  ): Promise<Buffer | null> {
    const spec = `${treeOid}:${path}`;
    const exists = await run(cwd, ["cat-file", "-e", spec]);
    if (exists.exitCode !== 0) return null;
    const dumped = await runGitToFile(commandProvider, {
      cwd,
      args: ["cat-file", "blob", spec],
      outFile,
      timeoutMs: FILE_LIST_TIMEOUT_MS,
    });
    if (dumped.exitCode !== 0 || dumped.timedOut) {
      throw new Error(dumped.stderr.trim() || `cat-file-failed: ${spec}`);
    }
    return await readFile(outFile);
  }

  async function readTreeMode(cwd: string, treeOid: string, path: string): Promise<string> {
    const result = await run(cwd, ["ls-tree", "-z", treeOid, "--", path]);
    if (result.exitCode !== 0 || !result.stdout) return "100644";
    const mode = (result.stdout.split("\0")[0] ?? "").split(/\s+/u)[0];
    return mode === "100755" ? "100755" : "100644";
  }

  async function mergeTextBuffers(
    cwd: string,
    tempDir: string,
    base: Buffer,
    ours: Buffer,
    theirs: Buffer,
  ): Promise<{ merged: true; content: Buffer } | { merged: false; hunks: string[] }> {
    const baseFile = join(tempDir, "merge-base.bin");
    const oursFile = join(tempDir, "merge-ours.bin");
    const theirsFile = join(tempDir, "merge-theirs.bin");
    const outFile = join(tempDir, "merge-out.bin");
    await Promise.all([
      writeFile(baseFile, base),
      writeFile(oursFile, ours),
      writeFile(theirsFile, theirs),
    ]);
    const result = await runGitToFile(commandProvider, {
      cwd,
      args: [
        "merge-file",
        "-p",
        "--diff3",
        "-L",
        "main-workspace",
        "-L",
        "baseline",
        "-L",
        "worker",
        oursFile,
        baseFile,
        theirsFile,
      ],
      outFile,
      timeoutMs: FILE_LIST_TIMEOUT_MS,
    });
    if (result.exitCode === 0 && !result.timedOut) {
      return { merged: true, content: await readFile(outFile) };
    }
    if (!result.timedOut && result.exitCode !== null && result.exitCode > 0) {
      const mergedText = await readFile(outFile, "utf8");
      return { merged: false, hunks: extractConflictHunks(mergedText) };
    }
    throw new Error(result.stderr.trim() || "worker-merge-file-failed");
  }

  async function listStagedPaths(cwd: string, headCommit: string): Promise<Set<string>> {
    const result = await run(cwd, [
      "diff",
      "--cached",
      "--no-renames",
      "--name-only",
      "-z",
      headCommit,
    ]);
    if (result.exitCode !== 0) {
      throw new Error(stderrDetail(result) || "worker-staged-diff-failed");
    }
    return new Set(result.stdout.split("\0").filter(Boolean));
  }

  async function resolveCommitEnv(cwd: string): Promise<NodeJS.ProcessEnv> {
    const env: NodeJS.ProcessEnv = {};
    for (const role of ["AUTHOR", "COMMITTER"] as const) {
      const ident = await run(cwd, ["var", `GIT_${role}_IDENT`]);
      if (ident.exitCode === 0) continue;
      if (ident.exitCode !== 128 || ident.timedOut) {
        throw new Error(stderrDetail(ident) || `git var GIT_${role}_IDENT failed`);
      }
      env[`GIT_${role}_NAME`] = "ZCode";
      env[`GIT_${role}_EMAIL`] = "zcode@users.invalid";
    }
    return env;
  }

  async function hashBlobContent(
    cwd: string,
    tempDir: string,
    content: Buffer,
    index: number,
  ): Promise<string> {
    const tempFile = join(tempDir, `blob-${index}.bin`);
    await writeFile(tempFile, content);
    const hashed = await run(cwd, ["hash-object", "-w", "--no-filters", tempFile]);
    const oid = hashed.stdout.trim();
    if (hashed.exitCode !== 0 || !oid) {
      throw new Error(stderrDetail(hashed) || "worker-hash-object-failed");
    }
    return oid;
  }

  async function updateIndexEntries(
    cwd: string,
    entries: PlannedEntry[],
    indexEnv?: NodeJS.ProcessEnv,
  ): Promise<void> {
    for (const entry of entries) {
      // --cacheinfo 使用三参数形式（mode oid path，path 作为参数消费不被当作选项）；
      // --force-remove 走选项解析，必须用 -- 分隔路径。
      const args =
        entry.content === null
          ? ["update-index", "--force-remove", "--", entry.path]
          : ["update-index", "--add", "--cacheinfo", entry.mode, entry.blobOid!, entry.path];
      const updated = await run(cwd, args, indexEnv);
      if (updated.exitCode !== 0) {
        throw new Error(stderrDetail(updated) || `worker-update-index-failed: ${entry.path}`);
      }
    }
  }

  async function applyPlannedFiles(
    checkoutRoot: string,
    planned: PlannedEntry[],
  ): Promise<{ ok: true; applied: AppliedRecord[] } | { ok: false; applied: AppliedRecord[]; error: unknown }> {
    const applied: AppliedRecord[] = [];
    try {
      for (const entry of planned) {
        const target = join(checkoutRoot, entry.path);
        const previous = await readWorktreeBuffer(checkoutRoot, entry.path);
        if (entry.content === null) {
          await rm(target, { force: true });
        } else {
          await mkdir(dirname(target), { recursive: true });
          await writeFile(target, entry.content);
          if (process.platform !== "win32" && entry.mode === "100755") {
            await chmod(target, 0o755);
          }
        }
        applied.push({ path: entry.path, content: entry.content, previous, mode: entry.mode });
      }
      return { ok: true, applied };
    } catch (error) {
      return { ok: false, applied, error };
    }
  }

  async function rollbackAppliedFiles(
    checkoutRoot: string,
    applied: AppliedRecord[],
  ): Promise<string[]> {
    const unrecoveredPaths: string[] = [];
    for (const entry of [...applied].reverse()) {
      const target = join(checkoutRoot, entry.path);
      try {
        const current = await readWorktreeBuffer(checkoutRoot, entry.path);
        if (!buffersEqual(current, entry.content)) {
          unrecoveredPaths.push(entry.path);
          continue;
        }
        if (entry.previous === null) {
          await rm(target, { force: true });
        } else {
          await mkdir(dirname(target), { recursive: true });
          await writeFile(target, entry.previous);
        }
      } catch {
        unrecoveredPaths.push(entry.path);
      }
    }
    return unrecoveredPaths;
  }

  return async (source, input) => {
    const commitMode = input.commitMode ?? "patch";
    const checkout = source.checkoutRoot;
    let baseChanges: Array<{ status: string; path: string }>;
    try {
      baseChanges = await listChangedPaths(checkout, input.baselineTreeOid, input.workerTreeOid);
    } catch (error) {
      return {
        status: "failed",
        code: "worker-diff-failed",
        detail: error instanceof Error ? error.message : String(error),
      };
    }
    const tempDir = join(
      deps.managedRoot(),
      `.merge-${randomBytes(6).toString("hex")}`,
    );
    await mkdir(tempDir, { recursive: true });
    try {
      const headBefore = commitMode === "commit" ? await deps.resolveHead(checkout) : null;
      if (commitMode === "commit" && !headBefore) {
        return {
          status: "failed",
          code: "head-unavailable",
          detail: "Cannot create an isolated commit because HEAD is unborn or unavailable.",
        };
      }
      const mainBefore = await deps.computeTreeOid(checkout);
      const planned: PlannedEntry[] = [];
      const conflicts: WorkerWorktreeConflict[] = [];
      const stagedOverlap: string[] = [];
      const dirtyOverlap: string[] = [];
      const stagedPaths =
        commitMode === "commit" && headBefore
          ? await listStagedPaths(checkout, headBefore).catch(() => null)
          : null;
      if (commitMode === "commit" && stagedPaths === null) {
        return {
          status: "failed",
          code: "staged-check-failed",
          detail: "Could not inspect staged changes before creating an isolated commit.",
        };
      }
      const baseBlobFile = join(tempDir, "read-base.bin");
      const theirsBlobFile = join(tempDir, "read-theirs.bin");
      const oursBlobFile = join(tempDir, "read-ours.bin");
      const headBlobFile = join(tempDir, "read-head.bin");
      for (const change of baseChanges) {
        const path = change.path;
        if (!isRepoRelativePath(path)) continue;
        const base = await readTreeBlobToBuffer(checkout, input.baselineTreeOid, path, baseBlobFile);
        const theirs = await readTreeBlobToBuffer(
          checkout,
          input.workerTreeOid,
          path,
          theirsBlobFile,
        );
        // 三方合并输入全部取自 git tree blob（baselineTreeOid / mainBefore / workerTreeOid），
        // 保证与 `computeTreeOid`（git add 的 clean filter）处于同一换行/过滤器空间；否则 Windows
        // autocrlf 下磁盘原始 CRLF 会对 LF blob 产生假冲突或脏重叠误报。回滚备份仍读磁盘原始字节。
        const ours = await readTreeBlobToBuffer(checkout, mainBefore, path, oursBlobFile);
        if (buffersEqual(ours, theirs)) continue;
        if (base !== null && theirs !== null && base.equals(theirs)) continue;
        if (base === null && theirs === null) continue;
        if (commitMode === "commit" && headBefore && stagedPaths) {
          if (stagedPaths.has(path)) {
            stagedOverlap.push(path);
            continue;
          }
          const headBlob = await readTreeBlobToBuffer(checkout, headBefore, path, headBlobFile);
          if (!buffersEqual(ours, headBlob)) {
            dirtyOverlap.push(path);
            continue;
          }
        }
        const mode =
          theirs === null ? "100644" : await readTreeMode(checkout, input.workerTreeOid, path);
        if (base === null && ours === null && theirs !== null) {
          planned.push({ path, content: theirs, mode });
          continue;
        }
        if (base === null && ours !== null && theirs !== null) {
          conflicts.push({ path });
          continue;
        }
        if (ours !== null && base !== null && ours.equals(base)) {
          planned.push({ path, content: theirs, mode });
          continue;
        }
        if (ours === null || base === null || theirs === null) {
          conflicts.push({ path });
          continue;
        }
        if (looksBinaryBuffer(base) || looksBinaryBuffer(ours) || looksBinaryBuffer(theirs)) {
          conflicts.push({ path });
          continue;
        }
        const merged = await mergeTextBuffers(checkout, tempDir, base, ours, theirs);
        if (merged.merged) {
          planned.push({ path, content: merged.content, mode });
        } else {
          conflicts.push({ path, hunks: merged.hunks });
        }
      }
      if (stagedOverlap.length > 0) {
        return {
          status: "failed",
          code: "staged-overlap",
          detail: `Cannot create an isolated commit because staged changes overlap Worker files: ${stagedOverlap.join(", ")}. Use patch mode or unstage those files first.`,
        };
      }
      if (dirtyOverlap.length > 0) {
        return {
          status: "failed",
          code: "dirty-overlap",
          detail: `Cannot create an isolated commit without capturing existing uncommitted changes in: ${dirtyOverlap.join(", ")}. Use patch mode or commit those edits first.`,
        };
      }
      if (conflicts.length > 0) {
        return { status: "conflict", conflicts, mainTreeOid: mainBefore };
      }

      if (commitMode === "commit" && headBefore) {
        if (planned.length === 0) return { status: "merged", appliedFiles: [] };
        const tempIndex = join(tempDir, "index");
        const tempIndexEnv = { [GIT_INDEX_ENV]: tempIndex };
        let commitSha: string;
        let targetRef: string;
        try {
          const readTree = await run(checkout, ["read-tree", headBefore], tempIndexEnv);
          if (readTree.exitCode !== 0) {
            throw new Error(stderrDetail(readTree) || "worker-read-tree-failed");
          }
          for (let index = 0; index < planned.length; index += 1) {
            const entry = planned[index]!;
            if (entry.content !== null) {
              entry.blobOid = await hashBlobContent(checkout, tempDir, entry.content, index);
            }
          }
          await updateIndexEntries(checkout, planned, tempIndexEnv);
          const writtenTree = await run(checkout, ["write-tree"], tempIndexEnv);
          const commitTreeOid = writtenTree.stdout.trim();
          if (writtenTree.exitCode !== 0 || !commitTreeOid) {
            throw new Error(stderrDetail(writtenTree) || "worker-commit-write-tree-failed");
          }
          const commitEnv = await resolveCommitEnv(checkout);
          const messageFile = join(tempDir, "COMMIT_EDITMSG");
          await writeFile(messageFile, `${input.commitMessage?.trim() || DEFAULT_COMMIT_MESSAGE}\n`, "utf8");
          const committed = await run(
            checkout,
            ["commit-tree", commitTreeOid, "-p", headBefore, "-F", messageFile],
            commitEnv,
          );
          commitSha = committed.stdout.trim();
          if (committed.exitCode !== 0 || !commitSha) {
            throw new Error(stderrDetail(committed) || "worker-commit-tree-failed");
          }
          const symRef = await run(checkout, ["symbolic-ref", "--quiet", HEAD_REF]);
          const branchRef = symRef.stdout.trim();
          targetRef =
            symRef.exitCode === 0 && branchRef.startsWith("refs/heads/") ? branchRef : HEAD_REF;
        } catch (error) {
          return {
            status: "failed",
            code: "commit-failed",
            detail: error instanceof Error ? error.message : String(error),
          };
        }
        // TOCTOU 复核：确保 HEAD、工作树和目标路径暂存态在预检与落盘之间没有被并发改写。
        const [headAfter, mainAfter, stagedAfter] = await Promise.all([
          deps.resolveHead(checkout),
          deps.computeTreeOid(checkout),
          listStagedPaths(checkout, headBefore).catch(() => null),
        ]);
        if (headAfter !== headBefore || mainAfter !== mainBefore) {
          return {
            status: "failed",
            code: "workspace-changed",
            detail: "The main workspace or HEAD changed while preparing the isolated commit; retry merge.",
          };
        }
        if (!stagedAfter || planned.some((entry) => stagedAfter.has(entry.path))) {
          return {
            status: "failed",
            code: "staged-overlap",
            detail: "Staged changes changed concurrently before applying the isolated commit; retry merge.",
          };
        }
        const writeResult = await applyPlannedFiles(checkout, planned);
        if (!writeResult.ok) {
          const unrecoveredPaths = await rollbackAppliedFiles(checkout, writeResult.applied);
          return {
            status: "failed",
            code: "write-failed",
            detail:
              writeResult.error instanceof Error
                ? writeResult.error.message
                : String(writeResult.error),
            ...(unrecoveredPaths.length > 0 ? { unrecoveredPaths } : {}),
          };
        }
        const refUpdate = await run(checkout, [
          "update-ref",
          "-m",
          "Apply isolated worker commit",
          targetRef,
          commitSha,
          headBefore,
        ]);
        if (refUpdate.exitCode !== 0) {
          const unrecoveredPaths = await rollbackAppliedFiles(checkout, writeResult.applied);
          return {
            status: "failed",
            code: "head-changed",
            detail: stderrDetail(refUpdate) || "HEAD changed concurrently; rolled back working tree files.",
            ...(unrecoveredPaths.length > 0 ? { unrecoveredPaths } : {}),
          };
        }
        try {
          await updateIndexEntries(checkout, planned);
        } catch (error) {
          return {
            status: "failed",
            code: "index-update-failed",
            detail: error instanceof Error ? error.message : String(error),
          };
        }
        return {
          status: "merged",
          appliedFiles: writeResult.applied.map((entry) => entry.path),
          commitSha,
        };
      }

      const mainAfter = await deps.computeTreeOid(checkout);
      if (mainAfter !== mainBefore) {
        return {
          status: "failed",
          code: "workspace-changed",
          detail: "The main workspace changed while the merge was being pre-checked; retry merge.",
        };
      }
      const writeResult = await applyPlannedFiles(checkout, planned);
      if (!writeResult.ok) {
        const unrecoveredPaths = await rollbackAppliedFiles(checkout, writeResult.applied);
        return {
          status: "failed",
          code: "write-failed",
          detail: writeResult.error instanceof Error ? writeResult.error.message : String(writeResult.error),
          ...(unrecoveredPaths.length > 0 ? { unrecoveredPaths } : {}),
        };
      }
      return {
        status: "merged",
        appliedFiles: writeResult.applied.map((entry) => entry.path),
      };
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  };
}
