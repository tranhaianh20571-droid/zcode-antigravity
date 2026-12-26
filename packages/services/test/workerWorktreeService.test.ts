import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createWorkerWorktreeHostService,
} from "../src/managed-worktree-tasks/index.js";
import { createWorkerWorktreeGitOps } from "../src/git/managed-worktree/index.js";
import { createGitCommandProvider } from "../src/git/providers/gitCommandProvider.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

async function makeRepo(): Promise<string> {
  const repo = await makeTempDir("zcode-worker-wt-repo-");
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "test@example.invalid"]);
  git(repo, ["config", "user.name", "Test"]);
  await writeFile(join(repo, "a.txt"), "line-1\nline-2\n");
  await writeFile(join(repo, "s.txt"), "staged-original\n");
  await writeFile(join(repo, ".gitignore"), "node_modules/\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-q", "-m", "initial"]);
  return repo;
}

async function makeBaselineDirty(repo: string): Promise<void> {
  await writeFile(join(repo, "s.txt"), "staged-change\n");
  git(repo, ["add", "s.txt"]);
  await writeFile(join(repo, "a.txt"), "line-1\nline-2-unstaged\n");
  await writeFile(join(repo, "u.txt"), "untracked\n");
}

async function waitForTempCleanup(): Promise<void> {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)),
  );
}

describe("Worker worktree Host service（真实临时 Git 仓库）", () => {
  afterEach(async () => {
    await waitForTempCleanup();
  });

  it("共享脏基线 + 合入 A + 复用热槽位 + 丢弃 C + 再合入 B，并保留用户真实暂存区", async () => {
    const repo = await makeRepo();
    const dataBaseDir = await makeTempDir("zcode-worker-wt-data-");
    await makeBaselineDirty(repo);
    const ops = createWorkerWorktreeGitOps({
      commandProvider: createGitCommandProvider(),
      dataBaseDir: () => dataBaseDir,
    });
    const service = createWorkerWorktreeHostService({ git: ops });
    const workspace = { workspaceKey: repo, workspacePath: repo, sessionId: "sess_1" };

    const a = await service.acquire({
      ...workspace,
      agentId: "agent_a",
      executionId: "exec_a",
      batchId: "batch_1",
    });
    expect(a.ok).toBe(true);
    if (!a.ok) return;
    const b = await service.acquire({
      ...workspace,
      agentId: "agent_b",
      executionId: "exec_b",
      batchId: "batch_1",
    });
    expect(b.ok).toBe(true);
    if (!b.ok) return;
    expect(a.baselineTreeOid).toBe(b.baselineTreeOid);
    expect(a.carriedCount).toBe(3);
    expect(a.hasDependencies).toBe(false);

    // 被忽略的依赖目录不进入净变更，并在热槽位重置后保留。
    await mkdir(join(a.worktreeRoot, "node_modules", "pkg"), { recursive: true });
    await writeFile(join(a.worktreeRoot, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
    await writeFile(join(a.worktreeRoot, "feature-a.txt"), "feature A\n");

    const aInspect = await service.inspect({
      sessionId: "sess_1",
      agentId: "agent_a",
      executionId: "exec_a",
      includePatch: true,
    });
    expect(aInspect.status).toBe("has_changes");
    expect(aInspect.files.map((f) => f.path)).toEqual(["feature-a.txt"]);

    const aMerge = await service.merge({
      sessionId: "sess_1",
      agentId: "agent_a",
      executionId: "exec_a",
      operationId: "op_a",
    });
    expect(aMerge).toMatchObject({
      status: "merged",
      operationId: "op_a",
      appliedFiles: ["feature-a.txt"],
      cleaned: true,
    });
    expect(await readFile(join(repo, "feature-a.txt"), "utf8")).toBe("feature A\n");
    // 用户真实 index 与暂存内容保持原样。
    expect(git(repo, ["diff", "--cached", "--name-only"]).trim()).toBe("s.txt");
    expect(await readFile(join(repo, "a.txt"), "utf8")).toBe("line-1\nline-2-unstaged\n");
    expect(git(repo, ["stash", "list"]).trim()).toBe("");
    // 幂等重放不重复应用。
    expect(
      await service.merge({
        sessionId: "sess_1",
        agentId: "agent_a",
        executionId: "exec_a",
        operationId: "op_a",
      }),
    ).toMatchObject({ status: "merged", appliedFiles: ["feature-a.txt"] });
    expect(service.listWarmSlots()).toHaveLength(1);
    expect(await readFile(join(a.worktreeRoot, "node_modules", "pkg", "index.js"), "utf8")).toContain(
      "module.exports",
    );

    const c = await service.acquire({
      ...workspace,
      agentId: "agent_c",
      executionId: "exec_c",
    });
    expect(c.ok).toBe(true);
    if (!c.ok) return;
    expect(c.warmReused).toBe(true);
    expect(c.worktreeRoot).toBe(a.worktreeRoot);
    expect(c.hasDependencies).toBe(true);
    expect(service.listWarmSlots()).toHaveLength(0);
    await writeFile(join(c.worktreeRoot, "discard-me.txt"), "discard\n");
    const discarded = await service.discard({
      sessionId: "sess_1",
      agentId: "agent_c",
      executionId: "exec_c",
    });
    expect(discarded.status).toBe("discarded");
    expect(await readFile(join(repo, "a.txt"), "utf8")).not.toContain("discard-me");

    await writeFile(join(b.worktreeRoot, "feature-b.txt"), "feature B\n");
    const bMerge = await service.merge({
      sessionId: "sess_1",
      agentId: "agent_b",
      executionId: "exec_b",
      operationId: "op_b",
    });
    expect(bMerge).toMatchObject({ status: "merged", appliedFiles: ["feature-b.txt"] });
    expect(await readFile(join(repo, "feature-b.txt"), "utf8")).toBe("feature B\n");
  });

  it("真实冲突：主工作区零改动、worktree 保留，再次合并仍可走冲突返回", async () => {
    const repo = await makeRepo();
    const dataBaseDir = await makeTempDir("zcode-worker-wt-data-");
    const ops = createWorkerWorktreeGitOps({
      commandProvider: createGitCommandProvider(),
      dataBaseDir: () => dataBaseDir,
    });
    const service = createWorkerWorktreeHostService({ git: ops });
    const base = { workspaceKey: repo, workspacePath: repo, sessionId: "sess_2" };
    const a = await service.acquire({ ...base, agentId: "agent_a", executionId: "exec_a", batchId: "b" });
    const b = await service.acquire({ ...base, agentId: "agent_b", executionId: "exec_b", batchId: "b" });
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    await writeFile(join(a.worktreeRoot, "a.txt"), "line-1\nfrom-A\n");
    await writeFile(join(b.worktreeRoot, "a.txt"), "line-1\nfrom-B\n");
    expect(
      await service.merge({ sessionId: "sess_2", agentId: "agent_a", executionId: "exec_a", operationId: "op_a" }),
    ).toMatchObject({ status: "merged" });
    const before = await readFile(join(repo, "a.txt"), "utf8");
    const conflict = await service.merge({
      sessionId: "sess_2",
      agentId: "agent_b",
      executionId: "exec_b",
      operationId: "op_b1",
    });
    expect(conflict.status).toBe("conflict");
    expect(await readFile(join(repo, "a.txt"), "utf8")).toBe(before);
    expect(before).not.toContain("<<<<<<<");
    expect(service.listWarmSlots()).toHaveLength(1); // 仅 A 进热槽位，B 保持 pinned
    const stillThere = await service.inspect({
      sessionId: "sess_2",
      agentId: "agent_b",
      executionId: "exec_b",
    });
    expect(stillThere.status).toBe("has_changes");
    // 忙时 releaseSessionsUnder 报告 busy 会阻止 discard；释放后再次 discard 幂等成功。
    let busyOnce = true;
    const releaseService = createWorkerWorktreeHostService({
      git: ops,
      releaseSessionsUnder: async (dir) => {
        expect(dir).toBe(b.worktreeRoot);
        if (busyOnce) {
          busyOnce = false;
          return { released: [], busy: ["sess_2"] };
        }
        return { released: ["sess_2"], busy: [] };
      },
    });
    await releaseService.hydrate();
    const busyDiscard = await releaseService.discard({
      sessionId: "sess_2",
      agentId: "agent_b",
      executionId: "exec_b",
    });
    expect(busyDiscard.status).toBe("busy");
    // 原服务实例不受上面新实例影响，直接验证其 discard。
    const discard = await service.discard({
      sessionId: "sess_2",
      agentId: "agent_b",
      executionId: "exec_b",
    });
    expect(discard.status).toBe("discarded");
  });

  it("commitMode=commit 生成隔离提交且不污染用户暂存区；依赖指纹变化时仅增量离线安装", async () => {
    const repo = await makeRepo();
    const dataBaseDir = await makeTempDir("zcode-worker-wt-data-");
    await makeBaselineDirty(repo);
    const ops = createWorkerWorktreeGitOps({
      commandProvider: createGitCommandProvider(),
      dataBaseDir: () => dataBaseDir,
    });
    const installDependencies = vi.fn(async ({ worktreeRoot }: { worktreeRoot: string }) => {
      await mkdir(join(worktreeRoot, "node_modules"), { recursive: true });
      return { ok: true as const };
    });
    const service = createWorkerWorktreeHostService({
      git: ops,
      installDependencies,
      releaseSessionsUnder: async () => ({ busy: [], released: [] }),
    });
    const base = { workspaceKey: repo, workspacePath: repo, sessionId: "sess_3" };
    const a = await service.acquire({ ...base, agentId: "agent_a", executionId: "exec_a" });
    expect(a.ok).toBe(true);
    if (!a.ok) return;
    await writeFile(join(a.worktreeRoot, "commit-feature.txt"), "committed by worker\n");
    const merged = await service.merge({
      sessionId: "sess_3",
      agentId: "agent_a",
      executionId: "exec_a",
      operationId: "op_commit",
      commitMode: "commit",
      commitMessage: "worker commit feature",
    });
    expect(merged.status).toBe("merged");
    if (merged.status !== "merged") return;
    expect(merged.commitSha).toBeTruthy();
    expect(git(repo, ["log", "-1", "--pretty=%s"]).trim()).toBe("worker commit feature");
    // 用户原有暂存的 s.txt 与未暂存的 a.txt / u.txt 保持分离；commit-feature.txt 已随独立提交落盘，不被重复暂存。
    expect(git(repo, ["diff", "--cached", "--name-only"]).trim()).toBe("s.txt");
    expect(await readFile(join(repo, "a.txt"), "utf8")).toBe("line-1\nline-2-unstaged\n");
    expect(await readFile(join(repo, "u.txt"), "utf8")).toBe("untracked\n");

    // 下一轮 lockfile 指纹变化（提交到 HEAD，避免被 reset --hard 回退）→ Warm 复用时只安装一次。
    await writeFile(join(repo, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    git(repo, ["add", "pnpm-lock.yaml"]);
    git(repo, ["commit", "-q", "-m", "update lockfile"]);
    const b = await service.acquire({ ...base, agentId: "agent_b", executionId: "exec_b" });
    expect(b.ok).toBe(true);
    if (!b.ok) return;
    expect(b.warmReused).toBe(true);
    expect(b.dependencyStatus).toBe("installed");
    expect(installDependencies).toHaveBeenCalledTimes(1);
    // 第二次 Warm 复用：同一 lockfile 指纹且依赖已就绪，不重跑安装。
    await service.discard({ sessionId: "sess_3", agentId: "agent_b", executionId: "exec_b" });
    expect(service.listWarmSlots()).toHaveLength(1);
    const c = await service.acquire({ ...base, agentId: "agent_c", executionId: "exec_c" });
    expect(c.ok).toBe(true);
    if (!c.ok) return;
    expect(c.dependencyStatus).toBe("unchanged");
    expect(installDependencies).toHaveBeenCalledTimes(1);
  });

  it("跨 Worker 同文件不同行三方合并成功；同行冲突零落盘 + 1 轮自动返工预算 / 主目录新合入重置 / 用户授权 + 原位解决后合入", async () => {
    const repo = await makeRepo();
    await writeFile(
      join(repo, "lines.txt"),
      ["orig1", "orig2", "orig3", "orig4", "orig5", "orig6", ""].join("\n"),
    );
    git(repo, ["add", "lines.txt"]);
    git(repo, ["commit", "-q", "-m", "add lines.txt"]);
    await makeBaselineDirty(repo);
    const dataBaseDir = await makeTempDir("zcode-worker-wt-data-");
    const ops = createWorkerWorktreeGitOps({
      commandProvider: createGitCommandProvider(),
      dataBaseDir: () => dataBaseDir,
    });
    const service = createWorkerWorktreeHostService({ git: ops });
    const base = { workspaceKey: repo, workspacePath: repo, sessionId: "sess_3way" };

    const a = await service.acquire({ ...base, agentId: "a", executionId: "ex_a", batchId: "g1" });
    const b = await service.acquire({ ...base, agentId: "b", executionId: "ex_b", batchId: "g1" });
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(a.baselineTreeOid).toBe(b.baselineTreeOid);
    // 脏基线完整带入隔离 worktree（u.txt 未跟踪文件与 a.txt 未暂存修改都在），且未触碰 git stash。
    expect(await readFile(join(a.worktreeRoot, "u.txt"), "utf8")).toBe("untracked\n");
    expect(git(repo, ["stash", "list"]).trim()).toBe("");

    const aText = (await readFile(join(a.worktreeRoot, "lines.txt"), "utf8"))
      .replace(/\r\n/gu, "\n")
      .split("\n");
    aText[0] = "from-A-1";
    await writeFile(join(a.worktreeRoot, "lines.txt"), aText.join("\n"));
    const aMerge = await service.merge({
      sessionId: "sess_3way",
      agentId: "a",
      executionId: "ex_a",
      operationId: "m_a",
    });
    expect(aMerge.status).toBe("merged");

    const bText = (await readFile(join(b.worktreeRoot, "lines.txt"), "utf8"))
      .replace(/\r\n/gu, "\n")
      .split("\n");
    bText[4] = "from-B-5";
    await writeFile(join(b.worktreeRoot, "lines.txt"), bText.join("\n"));
    const bMerge = await service.merge({
      sessionId: "sess_3way",
      agentId: "b",
      executionId: "ex_b",
      operationId: "m_b",
    });
    expect(bMerge.status).toBe("merged");
    const mergedMainText = (await readFile(join(repo, "lines.txt"), "utf8")).replace(/\r\n/gu, "\n");
    expect(mergedMainText).toContain("from-A-1");
    expect(mergedMainText).toContain("from-B-5");
    expect(mergedMainText).not.toContain("<<<<<<<");
    // 用户原有 s.txt 暂存状态始终保留，且 A/B 的改动不进入暂存区。
    expect(git(repo, ["diff", "--cached", "--name-only"]).trim()).toBe("s.txt");

    // 构造同一行真实冲突：C 与 D 同时改第 3 行。
    const c = await service.acquire({ ...base, agentId: "c", executionId: "ex_c" });
    const d = await service.acquire({ ...base, agentId: "d", executionId: "ex_d" });
    expect(c.ok && d.ok).toBe(true);
    if (!c.ok || !d.ok) return;
    for (const wt of [c.worktreeRoot, d.worktreeRoot]) {
      const lines = (await readFile(join(wt, "lines.txt"), "utf8"))
        .replace(/\r\n/gu, "\n")
        .split("\n");
      lines[2] = wt === c.worktreeRoot ? "C-line3" : "D-line3";
      await writeFile(join(wt, "lines.txt"), lines.join("\n"));
    }
    expect(
      (
        await service.merge({
          sessionId: "sess_3way",
          agentId: "c",
          executionId: "ex_c",
          operationId: "m_c",
        })
      ).status,
    ).toBe("merged");
    const mainBeforeConflict = await readFile(join(repo, "lines.txt"), "utf8");

    // 第 1 次冲突：自动返工额度 1 轮可用，主目录零改动，worktree 保持 pinned 不进热池。
    const conflict1 = await service.merge({
      sessionId: "sess_3way",
      agentId: "d",
      executionId: "ex_d",
      operationId: "m_d_conf1",
    });
    expect(conflict1).toMatchObject({
      status: "conflict",
      autoReworkAvailable: true,
      requiresUserDecision: false,
      reworkRoundsUsed: 0,
    });
    if (conflict1.status !== "conflict") return;
    expect(conflict1.conflicts[0]?.path).toBe("lines.txt");
    expect(conflict1.conflicts[0]?.hunks?.[0]).toContain("<<<<<<<");
    expect(conflict1.conflicts[0]?.hunks?.[0]).toContain("C-line3");
    expect(conflict1.conflicts[0]?.hunks?.[0]).toContain("D-line3");
    expect(await readFile(join(repo, "lines.txt"), "utf8")).toBe(mainBeforeConflict);
    expect(service.isWorktreePinned(d.worktreeRoot)).toBe(true);
    expect(service.listWarmSlots().map((s) => s.worktreeRoot)).not.toContain(d.worktreeRoot);

    // 相同 operationId 重放返回缓存结果且不额外消耗冲突额度。
    expect(
      await service.merge({
        sessionId: "sess_3way",
        agentId: "d",
        executionId: "ex_d",
        operationId: "m_d_conf1",
      }),
    ).toEqual(conflict1);

    // 自动返工 1 轮后仍冲突（同主工作区状态）→ 停止自动返工并升级用户。
    await writeFile(join(d.worktreeRoot, "d-extra.txt"), "still conflicting on lines.txt\n");
    const conflict2 = await service.merge({
      sessionId: "sess_3way",
      agentId: "d",
      executionId: "ex_d",
      operationId: "m_d_conf2",
    });
    expect(conflict2).toMatchObject({
      status: "conflict",
      autoReworkAvailable: false,
      requiresUserDecision: true,
      reworkRoundsUsed: 1,
    });
    expect(service.isWorktreePinned(d.worktreeRoot)).toBe(true);

    // 主工作区发生新合入（另一个 Worker E 合入新文件）→ 主工作区状态变化，D 的冲突视为新事件重获 1 轮额度。
    const e = await service.acquire({ ...base, agentId: "e", executionId: "ex_e" });
    expect(e.ok).toBe(true);
    if (!e.ok) return;
    await writeFile(join(e.worktreeRoot, "from-e.txt"), "new merge in main\n");
    expect(
      (
        await service.merge({
          sessionId: "sess_3way",
          agentId: "e",
          executionId: "ex_e",
          operationId: "m_e",
        })
      ).status,
    ).toBe("merged");
    const conflict3 = await service.merge({
      sessionId: "sess_3way",
      agentId: "d",
      executionId: "ex_d",
      operationId: "m_d_conf3",
    });
    expect(conflict3).toMatchObject({ status: "conflict", autoReworkAvailable: true });
    // 同状态再次冲突又回到升级态。
    const conflict4 = await service.merge({
      sessionId: "sess_3way",
      agentId: "d",
      executionId: "ex_d",
      operationId: "m_d_conf4",
    });
    expect(conflict4).toMatchObject({ status: "conflict", requiresUserDecision: true });
    // 用户显式再授权 1 轮（本次 merge 携带 userAuthorizedRework: true）：当次即消费该额度，不白送下一轮自动额度。
    const conflict5 = await service.merge({
      sessionId: "sess_3way",
      agentId: "d",
      executionId: "ex_d",
      operationId: "m_d_conf5",
      userAuthorizedRework: true,
    });
    expect(conflict5).toMatchObject({ status: "conflict", requiresUserDecision: true });

    // 原 Worker 在 worktree 内基于主目录最新内容原位解决冲突：冲突行与主目录达成一致（保留 C-line3），
    // D 自身的补充改动放到文件末尾未变更区域（避免 xdiff 将紧邻插入与替换并成同一变更块）。
    const currentMain = await readFile(join(repo, "lines.txt"), "utf8");
    const resolvedLines = currentMain.replace(/\r\n/gu, "\n").trimEnd().split("\n");
    resolvedLines.push("D-added-line-after-C");
    await writeFile(join(d.worktreeRoot, "lines.txt"), `${resolvedLines.join("\n")}\n`);
    const finalMerge = await service.merge({
      sessionId: "sess_3way",
      agentId: "d",
      executionId: "ex_d",
      operationId: "m_d_ok",
    });
    expect(finalMerge).toMatchObject({ status: "merged" });
    const finalMain = (await readFile(join(repo, "lines.txt"), "utf8")).replace(/\r\n/gu, "\n");
    expect(finalMain).toContain("C-line3");
    expect(finalMain).toContain("D-added-line-after-C");
    expect(finalMain).toContain("from-A-1");
    expect(finalMain).toContain("from-B-5");
    expect(finalMain).not.toContain("<<<<<<<");
    expect(service.isWorktreePinned(d.worktreeRoot)).toBe(false);
  }, 120_000);

  it("二进制脏基线带入与二进制净变更合入字节级无损；discard busy 保护、幂等与 removal-leftover 不进热池且重启不复活", async () => {
    const repo = await makeRepo();
    const dataBaseDir = await makeTempDir("zcode-worker-wt-data-");
    const baseBin = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0x80, 0x01, 0x00]);
    await writeFile(join(repo, "bin.bin"), baseBin);
    git(repo, ["add", "bin.bin"]);
    git(repo, ["commit", "-q", "-m", "add binary"]);
    const dirtyBin = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xc3, 0x28, 0xa0, 0xa1, 0x00, 0xfe]);
    await writeFile(join(repo, "bin.bin"), dirtyBin); // 主目录未暂存的二进制脏改动

    const ops = createWorkerWorktreeGitOps({
      commandProvider: createGitCommandProvider(),
      dataBaseDir: () => dataBaseDir,
    });
    let busy = false;
    const releaseSessionsUnder = vi.fn(async () =>
      busy ? { released: [], busy: ["sess_bin"] } : { released: ["sess_bin"], busy: [] },
    );
    const service = createWorkerWorktreeHostService({ git: ops, releaseSessionsUnder });
    const a = await service.acquire({
      workspaceKey: repo,
      workspacePath: repo,
      sessionId: "sess_bin",
      agentId: "ab",
      executionId: "ex_ab",
    });
    expect(a.ok).toBe(true);
    if (!a.ok) return;
    expect(Buffer.compare(await readFile(join(a.worktreeRoot, "bin.bin")), dirtyBin)).toBe(0);

    // Worker 修改 bin.bin（主目录 bin.bin 与 baselineTreeOid 相同 → 直接写入 Worker 二进制字节）并新建二进制。
    const workerBin = Buffer.from([0x00, 0x01, 0xff, 0x00, 0xfe, 0xfd, 0xfc, 0x00, 0x80, 0x81]);
    const extraBin = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00, 0x7f, 0x80, 0xff]);
    await writeFile(join(a.worktreeRoot, "bin.bin"), workerBin);
    await writeFile(join(a.worktreeRoot, "extra.bin"), extraBin);
    const merged = await service.merge({
      sessionId: "sess_bin",
      agentId: "ab",
      executionId: "ex_ab",
      operationId: "op_bin",
    });
    expect(merged.status).toBe("merged");
    expect(Buffer.compare(await readFile(join(repo, "bin.bin")), workerBin)).toBe(0);
    expect(Buffer.compare(await readFile(join(repo, "extra.bin")), extraBin)).toBe(0);

    // discard 时子会话/进程 busy → 返回 busy 不动目录；释放后 discard 成功；重复 discard 返回 already_absent。
    const b = await service.acquire({
      workspaceKey: repo,
      workspacePath: repo,
      sessionId: "sess_bin",
      agentId: "bb",
      executionId: "ex_bb",
    });
    expect(b.ok).toBe(true);
    if (!b.ok) return;
    await writeFile(join(b.worktreeRoot, "will-discard.txt"), "keep until free");
    busy = true;
    const busyDiscard = await service.discard({
      sessionId: "sess_bin",
      agentId: "bb",
      executionId: "ex_bb",
    });
    expect(busyDiscard.status).toBe("busy");
    expect(await readFile(join(b.worktreeRoot, "will-discard.txt"), "utf8")).toBe("keep until free");
    // B 复用了 A 合入后进入热池的那个槽位（B 活跃期间热池为 0）；busy discard 不回收也不进热池。
    expect(b.worktreeRoot).toBe(a.worktreeRoot);
    expect(service.listWarmSlots()).toHaveLength(0);
    expect(service.isWorktreePinned(b.worktreeRoot)).toBe(true);
    busy = false;
    expect(
      await service.discard({
        sessionId: "sess_bin",
        agentId: "bb",
        executionId: "ex_bb",
      }),
    ).toEqual({ status: "discarded" });
    expect(service.listWarmSlots()).toHaveLength(1);
    expect(service.isWorktreePinned(b.worktreeRoot)).toBe(false);
    expect(
      await service.discard({
        sessionId: "sess_bin",
        agentId: "bb",
        executionId: "ex_bb",
      }),
    ).toEqual({ status: "already_absent" });

    // 模拟 Windows 外部文件锁导致 reset 与 remove 均失败 → removal_leftover，退出热池且重启 hydrate 不复活为热/活跃。
    const brokenGit = {
      ...ops,
      resetWorktreeToWarm: async () => {
        throw new Error("EBUSY locked by external process");
      },
    };
    const lockedService = createWorkerWorktreeHostService({
      git: brokenGit,
      removeWarmSlot: async () => {
        throw new Error("EACCES directory locked");
      },
      releaseSessionsUnder: async () => ({ released: [], busy: [] }),
    });
    const lockedBase = {
      workspaceKey: "ws_lock",
      workspacePath: repo,
      sessionId: "sess_lock",
    };
    const lockedAcq = await lockedService.acquire({
      ...lockedBase,
      agentId: "lk",
      executionId: "ex_lk",
    });
    expect(lockedAcq.ok).toBe(true);
    if (!lockedAcq.ok) return;
    const leftoverResult = await lockedService.discard({
      ...lockedBase,
      agentId: "lk",
      executionId: "ex_lk",
    });
    expect(leftoverResult.status).toBe("removal_leftover");
    expect(lockedService.listWarmSlots().map((s) => s.worktreeRoot)).not.toContain(
      lockedAcq.worktreeRoot,
    );
    expect(lockedService.isWorktreePinned(lockedAcq.worktreeRoot)).toBe(false);

    const restarted = createWorkerWorktreeHostService({ git: ops });
    await restarted.hydrate();
    expect(restarted.listWarmSlots().map((s) => s.worktreeRoot)).not.toContain(
      lockedAcq.worktreeRoot,
    );
    expect(restarted.isWorktreePinned(lockedAcq.worktreeRoot)).toBe(false);
    // 磁盘目录仍存在，留给 Settings 延迟/手动清理。
    expect((await statOrNull(lockedAcq.worktreeRoot))?.isDirectory()).toBe(true);
  }, 120_000);

  it("Warm 池单仓上限 2 / 全机 LRU 上限 / 注入时钟 TTL / workspaceKey 隔离 / 非 Git fail-closed", async () => {
    const repo1 = await makeRepo();
    const repo2 = await makeRepo();
    const nonGit = await makeTempDir("zcode-worker-nongit-");
    const dataBaseDir = await makeTempDir("zcode-worker-wt-data-");
    const ops = createWorkerWorktreeGitOps({
      commandProvider: createGitCommandProvider(),
      dataBaseDir: () => dataBaseDir,
    });
    let clock = 1_000_000;
    const service = createWorkerWorktreeHostService({
      git: ops,
      maxPerRepo: 2,
      maxGlobal: 3,
      idleTtlMs: 1_000,
      now: () => clock,
    });

    // 非 Git 目录 fail-closed：明确 not-repository，不创建任何受管目录。
    const nonGitRes = await service.acquire({
      workspaceKey: nonGit,
      workspacePath: nonGit,
      sessionId: "s",
      agentId: "ng",
      executionId: "ex_ng",
    });
    expect(nonGitRes).toEqual({ ok: false, code: "not-repository" });

    // workspaceKey 不同（即便同源路径）不串用槽位。
    const s1 = await service.acquire({
      workspaceKey: "ws-one",
      workspacePath: repo1,
      sessionId: "s",
      agentId: "w1",
      executionId: "e1",
    });
    expect(s1.ok).toBe(true);
    if (!s1.ok) return;
    await service.discard({
      workspaceKey: "ws-one",
      sessionId: "s",
      agentId: "w1",
      executionId: "e1",
    });
    expect(service.listWarmSlots()).toHaveLength(1);
    const s2 = await service.acquire({
      workspaceKey: "ws-two",
      workspacePath: repo1,
      sessionId: "s",
      agentId: "w2",
      executionId: "e2",
    });
    expect(s2.ok && s2.warmReused === undefined).toBe(true); // 未复用 ws-one 的热槽位
    await service.discard({
      workspaceKey: "ws-two",
      sessionId: "s",
      agentId: "w2",
      executionId: "e2",
    });
    // ws-one 与 ws-two 在 poolKey 上分开记账，但受本服务 maxPerRepo 分组键（workspaceKey+sourceRoot）与全局容量约束。

    // 单仓上限（同一 workspaceKey）只留 2 个：连续造 3 个 ws-one 的热槽位。
    for (const id of [3, 4, 5]) {
      clock += 10;
      const acq = await service.acquire({
        workspaceKey: "ws-one",
        workspacePath: repo1,
        sessionId: "s",
        agentId: `w${id}`,
        executionId: `e${id}`,
      });
      expect(acq.ok).toBe(true);
      await service.discard({
        workspaceKey: "ws-one",
        sessionId: "s",
        agentId: `w${id}`,
        executionId: `e${id}`,
      });
    }
    const warmAfterRepoCap = service.listWarmSlots();
    const repo1Warm = warmAfterRepoCap.filter((slot) => slot.sourceRoot !== repo2);
    expect(repo1Warm.filter((slot) => slot.key.includes("ws-one")).length).toBeLessThanOrEqual(2);

    // TTL 注入时钟：推进超过 idleTtlMs 后，下次 acquire 触发 evict，过期空闲热槽位全部淘汰并删除目录。
    const beforeTtl = service.listWarmSlots();
    expect(beforeTtl.length).toBeGreaterThan(0);
    clock += 10_000;
    const trigger = await service.acquire({
      workspaceKey: "ws-one",
      workspacePath: repo2,
      sessionId: "s",
      agentId: "ttl_check",
      executionId: "e_ttl",
    });
    expect(trigger.ok).toBe(true);
    if (!trigger.ok) return;
    const beforeTtlSet = new Set(beforeTtl.map((slot) => slot.worktreeRoot));
    expect(beforeTtlSet.has(trigger.worktreeRoot)).toBe(false);
    const remainingWarm = service.listWarmSlots().map((slot) => slot.worktreeRoot);
    for (const expiredRoot of beforeTtlSet) {
      expect(remainingWarm).not.toContain(expiredRoot);
      expect(await statOrNull(expiredRoot)).toBeNull();
    }
    expect(service.isWorktreePinned(trigger.worktreeRoot)).toBe(true);
  }, 120_000);

  it("Host 重启后从槽位标记重建 active WorkerRecord（仍可 inspect 与 merge）；commitMode=commit 遇用户暂存重叠拒绝且不破坏暂存区", async () => {
    const repo = await makeRepo();
    await makeBaselineDirty(repo); // s.txt 已暂存
    const dataBaseDir = await makeTempDir("zcode-worker-wt-data-");
    const ops = createWorkerWorktreeGitOps({
      commandProvider: createGitCommandProvider(),
      dataBaseDir: () => dataBaseDir,
    });
    const service = createWorkerWorktreeHostService({ git: ops });
    const acq = await service.acquire({
      workspaceKey: repo,
      workspacePath: repo,
      sessionId: "sess_pre_restart",
      agentId: "agent_persist",
      executionId: "exec_persist_1",
    });
    expect(acq.ok).toBe(true);
    if (!acq.ok) return;
    await writeFile(join(acq.worktreeRoot, "persisted.txt"), "survives host restart\n");

    // 模拟 Host 进程重启：新建服务实例，从磁盘 marker 重建。
    const restarted = createWorkerWorktreeHostService({ git: ops });
    await restarted.hydrate();
    expect(restarted.isWorktreePinned(acq.worktreeRoot)).toBe(true);
    expect(
      await restarted.inspect({
        sessionId: "sess_pre_restart",
        agentId: "agent_persist",
        executionId: "exec_persist_1",
      }),
    ).toMatchObject({ status: "has_changes" });
    expect(
      await restarted.merge({
        sessionId: "sess_pre_restart",
        agentId: "agent_persist",
        executionId: "exec_persist_1",
        operationId: "op_post_restart",
      }),
    ).toMatchObject({ status: "merged", appliedFiles: ["persisted.txt"] });
    expect(await readFile(join(repo, "persisted.txt"), "utf8")).toBe("survives host restart\n");
    expect(git(repo, ["diff", "--cached", "--name-only"]).trim()).toBe("s.txt");

    // commitMode=commit 遇到 Worker 净变更与用户已暂存路径重叠（s.txt）→ 结构化失败，主 HEAD 与暂存区不变。
    const headBefore = git(repo, ["rev-parse", "HEAD"]).trim();
    const stagedBefore = git(repo, ["diff", "--cached"]).trim();
    const cm = await restarted.acquire({
      workspaceKey: repo,
      workspacePath: repo,
      sessionId: "sess_cm",
      agentId: "agent_cm",
      executionId: "exec_cm",
    });
    expect(cm.ok).toBe(true);
    if (!cm.ok) return;
    await writeFile(join(cm.worktreeRoot, "s.txt"), "staged-change\nworker also edits s\n");
    const rejected = await restarted.merge({
      sessionId: "sess_cm",
      agentId: "agent_cm",
      executionId: "exec_cm",
      operationId: "op_cm_overlap",
      commitMode: "commit",
    });
    expect(rejected.status).toBe("failed");
    if (rejected.status !== "failed") return;
    expect(["staged-overlap", "dirty-overlap"]).toContain(rejected.code);
    expect(git(repo, ["rev-parse", "HEAD"]).trim()).toBe(headBefore);
    expect(git(repo, ["diff", "--cached"]).trim()).toBe(stagedBefore);
  }, 120_000);
});

async function statOrNull(path: string) {
  const { stat } = await import("node:fs/promises");
  return stat(path).catch(() => null);
}
