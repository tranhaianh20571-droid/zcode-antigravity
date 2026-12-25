import type { BrowserWindow, WebFrameMain } from "electron";
import assert from "node:assert/strict";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getGenUiOutputDirectory } from "@zcode/shared/node";

interface PoolLifecycleCheckDeps {
  win: BrowserWindow;
  outputRoot: string;
  workspacePath: string;
  frames: () => WebFrameMain[];
  waitFor: <T>(run: () => T | Promise<T>, timeoutMs?: number) => Promise<T>;
  hasRecord: (sandboxId: string) => boolean;
  sandboxIdOf: (sessionId: string) => string | undefined;
  mountExtraFrame: (
    id: string,
    sessionId: string,
    groupKey: string,
    path?: string,
  ) => Promise<WebFrameMain>;
  setExtraHidden: (id: string, hidden: boolean) => Promise<void>;
}

const processIdOf = (frame: WebFrameMain | undefined): number | undefined => {
  try {
    return frame?.processId;
  } catch {
    return undefined;
  }
};

export async function checkPoolLifecycle(deps: PoolLifecycleCheckDeps): Promise<void> {
  const { win, outputRoot, workspacePath, frames, waitFor, hasRecord, sandboxIdOf } = deps;
  const { mountExtraFrame, setExtraHidden } = deps;
  const frameWithProcess = (pid: number | undefined) =>
    pid === undefined ? undefined : frames().find((frame) => processIdOf(frame) === pid);
  const frameBySandboxId = (sandboxId: string | undefined) =>
    sandboxId ? frames().find((frame) => frame.url.includes(`/instance/${sandboxId}/`)) : undefined;
  const preparePoolCard = async (sessionId: string, label: string) => {
    const dir = getGenUiOutputDirectory(outputRoot, {
      workspacePath,
      workspaceIdentity: "ssh:fixture:/workspace",
      sessionId,
    });
    await mkdir(dir, { recursive: true });
    const filePath = join(dir, "pool-card.html");
    await writeFile(filePath, `<div id="card-${label}">${label}</div>`);
    return filePath;
  };
  const activeGroupKeys = () =>
    win.webContents.executeJavaScript("window.activeGroupKeys()") as Promise<string[]>;
  const poolStats = () =>
    win.webContents.executeJavaScript("window.poolStats()") as Promise<{
      maxRetainedProjects: number;
      maxParkedCardsPerGroup: number;
      activeGroupKeys: string[];
    }>;

  // 1) 无项目草稿会话统一归入 unassigned:<hostId>：共享 1 个进程且仅占 1 个常驻名额。
  const stats = await poolStats();
  assert.equal(stats.maxParkedCardsPerGroup, 16);
  const draftAPath = await preparePoolCard("draft-a", "draft-a");
  const draftBPath = await preparePoolCard("draft-b", "draft-b");
  const quotaP1Path = await preparePoolCard("quota-p1", "quota-p1");
  const quotaP2Path = await preparePoolCard("quota-p2", "quota-p2");
  await win.webContents.executeJavaScript("window.setPoolMax(8)");
  const baseGroups = (await activeGroupKeys()).length;
  const draftAFrame = await mountExtraFrame("draft-a", "draft-a", "unassigned:local", draftAPath);
  const draftAPid = processIdOf(draftAFrame);
  assert.ok(draftAPid !== undefined);
  const draftBFrame = await mountExtraFrame("draft-b", "draft-b", "unassigned:local", draftBPath);
  assert.equal(processIdOf(draftBFrame), draftAPid, "Draft sessions must share unassigned process");
  const groupsWithDrafts = await activeGroupKeys();
  assert.equal(
    groupsWithDrafts.filter((key) => key === "unassigned:local").length,
    1,
    "Multiple unassigned sessions must occupy only one slot",
  );
  assert.equal(
    groupsWithDrafts.length,
    baseGroups + 1,
    "Multiple unassigned sessions must add only one group slot",
  );
  await setExtraHidden("draft-a", true);
  await setExtraHidden("draft-b", true);
  await win.webContents.executeJavaScript("window.advanceClockMs(100)");
  await win.webContents.executeJavaScript(`window.setPoolMax(${baseGroups + 2})`);
  const quotaP1Frame = await mountExtraFrame(
    "quota-p1",
    "quota-p1",
    "project:local:quota-p1",
    quotaP1Path,
  );
  assert.notEqual(processIdOf(quotaP1Frame), draftAPid);
  const groupsAtMax = await activeGroupKeys();
  assert.equal(groupsAtMax.includes("unassigned:local"), true);
  assert.equal(groupsAtMax.includes("project:local:quota-p1"), true);
  await setExtraHidden("quota-p1", true);
  await win.webContents.executeJavaScript("window.advanceClockMs(100)");
  await mountExtraFrame("quota-p2", "quota-p2", "project:local:quota-p2", quotaP2Path);
  await waitFor(() => !frameWithProcess(draftAPid));
  const groupsAfterUnassignedEvict = await activeGroupKeys();
  assert.equal(groupsAfterUnassignedEvict.includes("unassigned:local"), false);
  await win.webContents.executeJavaScript("window.deleteTask('quota-p1')");
  await win.webContents.executeJavaScript("window.deleteTask('quota-p2')");
  await win.webContents.executeJavaScript("window.deleteTask('draft-a')");
  await win.webContents.executeJavaScript("window.deleteTask('draft-b')");
  await waitFor(async () => !(await activeGroupKeys()).includes("project:local:quota-p2"));

  // 2) 单组内不可见停放卡片上限 16 张：LRU 淘汰最旧不可见非 busy 单卡，可见/busy 永不淘汰，settled 补跑上限。
  await win.webContents.executeJavaScript("window.setPoolMax(8)");
  const capGroup = "project:local:park-cap";
  const capPaths: string[] = [];
  for (let i = 0; i < 19; i++) {
    capPaths.push(await preparePoolCard(`cap-${i}`, `cap-${i}`));
  }
  const capSandboxIds = new Map<number, string>();
  const capFrames = new Map<number, WebFrameMain>();
  for (let i = 0; i < 18; i++) {
    const frame = await mountExtraFrame(`cap-${i}`, `cap-${i}`, capGroup, capPaths[i]);
    const id = sandboxIdOf(`cap-${i}`);
    assert.ok(id, `cap-${i} must register a sandboxId`);
    capSandboxIds.set(i, id);
    capFrames.set(i, frame);
  }
  const capProcess = processIdOf(capFrames.get(0));
  assert.ok(capProcess !== undefined);
  for (let i = 1; i < 18; i++) {
    assert.equal(processIdOf(capFrames.get(i)), capProcess, `cap-${i} must share group process`);
  }
  for (let i = 0; i < 16; i++) {
    await win.webContents.executeJavaScript("window.advanceClockMs(100)");
    await setExtraHidden(`cap-${i}`, true);
  }
  // 16 张停放 + 2 张可见（cap-16、cap-17）：全部存活。
  for (let i = 0; i < 18; i++) {
    assert.equal(hasRecord(capSandboxIds.get(i)!), true, `cap-${i} should remain alive at cap=16`);
  }
  // 隐藏第 17 张（cap-16）：最旧非 busy 的 cap-0 立即淘汰，磁盘 HTML 保留。
  await win.webContents.executeJavaScript("window.advanceClockMs(100)");
  await setExtraHidden("cap-16", true);
  await waitFor(() => !hasRecord(capSandboxIds.get(0)!));
  for (let i = 1; i < 18; i++) {
    assert.equal(hasRecord(capSandboxIds.get(i)!), true, `cap-${i} must survive cap-0 eviction`);
  }
  await stat(capPaths[0]!);

  // 切回已淘汰的 cap-0：自动重建且 DOM 就绪。
  await setExtraHidden("cap-0", false);
  await waitFor(() =>
    win.webContents.executeJavaScript(
      "window.inspectExact('cap-0')?.phase === 'ready' && document.querySelector('#extra-anchor-cap-0 iframe') !== null",
    ),
  );
  const cap0RebuiltId = sandboxIdOf("cap-0");
  assert.ok(cap0RebuiltId && cap0RebuiltId !== capSandboxIds.get(0));
  assert.equal(hasRecord(cap0RebuiltId), true);
  capSandboxIds.set(0, cap0RebuiltId);

  // 保护 busy 卡片：让最旧停放卡 cap-1 处于 setState 忙碌中，隐藏 cap-17 时应跳过 cap-1 转而淘汰 cap-2。
  await win.webContents.executeJavaScript("window.holdSetState('cap-1')");
  const cap1Frame = frameBySandboxId(capSandboxIds.get(1));
  assert.ok(cap1Frame, "cap-1 frame must exist before busy check");
  void cap1Frame.executeJavaScript(
    "window.zcode.setWidgetState({modelContent:{busy:true}}); void 0;",
  );
  await win.webContents.executeJavaScript("window.waitSetStateEntered('cap-1')");
  const cap18Frame = await mountExtraFrame("cap-18", "cap-18", capGroup, capPaths[18]);
  assert.equal(processIdOf(cap18Frame), capProcess);
  const cap18Id = sandboxIdOf("cap-18");
  assert.ok(cap18Id);
  capSandboxIds.set(18, cap18Id);
  await win.webContents.executeJavaScript("window.advanceClockMs(100)");
  await setExtraHidden("cap-17", true);
  await waitFor(() => !hasRecord(capSandboxIds.get(2)!));
  assert.equal(
    hasRecord(capSandboxIds.get(1)!),
    true,
    "Busy hidden card cap-1 must not be evicted",
  );
  assert.equal(hasRecord(capSandboxIds.get(0)!), true, "Visible card cap-0 must not be evicted");
  assert.equal(hasRecord(capSandboxIds.get(18)!), true, "Visible card cap-18 must not be evicted");

  // 验证 settled 补跑上限：让全部 17 张隐藏卡（cap-1、cap-3..cap-17、cap-0）同时忙碌，
  // 隐藏 cap-0 时允许暂时超额（17 张均 busy），释放 cap-1 后 settled 立即淘汰最旧的 cap-1。
  const busyHiddenIndices = [0, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17];
  for (const idx of busyHiddenIndices) {
    await win.webContents.executeJavaScript(`window.holdSetState(${JSON.stringify(`cap-${idx}`)})`);
    const frame = frameBySandboxId(capSandboxIds.get(idx));
    assert.ok(frame, `cap-${idx} frame must exist before settled check`);
    void frame.executeJavaScript(
      `window.zcode.setWidgetState({modelContent:{busy:${idx}}}); void 0;`,
    );
    await win.webContents.executeJavaScript(
      `window.waitSetStateEntered(${JSON.stringify(`cap-${idx}`)})`,
    );
  }
  await win.webContents.executeJavaScript("window.advanceClockMs(100)");
  await setExtraHidden("cap-0", true);
  for (const idx of [1, ...busyHiddenIndices]) {
    assert.equal(
      hasRecord(capSandboxIds.get(idx)!),
      true,
      `cap-${idx} must stay alive while all 17 hidden cards are busy`,
    );
  }
  await win.webContents.executeJavaScript("window.releaseSetState('cap-1')");
  await waitFor(() => !hasRecord(capSandboxIds.get(1)!));
  assert.equal(hasRecord(capSandboxIds.get(18)!), true, "Visible card cap-18 must remain alive");
  for (const idx of busyHiddenIndices) {
    await win.webContents.executeJavaScript(
      `window.releaseSetState(${JSON.stringify(`cap-${idx}`)})`,
    );
  }
  await new Promise((resolve) => setTimeout(resolve, 60));
  for (let i = 0; i < 19; i++) {
    await win.webContents.executeJavaScript(`window.deleteTask(${JSON.stringify(`cap-${i}`)})`);
  }
  await waitFor(async () => !(await activeGroupKeys()).includes(capGroup));

  // 3) 归档会话立即释放内存 iframe（后台立即释放、可见延后到卸载释放、取消归档不误释放），保留磁盘 HTML。
  const archBgPath = await preparePoolCard("arch-bg", "arch-bg");
  const archBgFrame = await mountExtraFrame(
    "arch-bg",
    "arch-bg",
    "project:local:arch-bg",
    archBgPath,
  );
  const archBgPid = processIdOf(archBgFrame);
  const archBgId = sandboxIdOf("arch-bg");
  assert.ok(archBgPid !== undefined && archBgId);
  await setExtraHidden("arch-bg", true);
  await win.webContents.executeJavaScript("window.archiveTask('arch-bg')");
  await waitFor(() => !hasRecord(archBgId));
  await waitFor(() => !frameWithProcess(archBgPid));
  assert.equal((await activeGroupKeys()).includes("project:local:arch-bg"), false);
  await stat(archBgPath);

  // 重开已归档会话：自动从磁盘 HTML 重建。
  await mountExtraFrame("arch-bg", "arch-bg", "project:local:arch-bg", archBgPath);
  const archBgReopenedId = sandboxIdOf("arch-bg");
  assert.ok(archBgReopenedId && archBgReopenedId !== archBgId);
  assert.equal(hasRecord(archBgReopenedId), true);
  await win.webContents.executeJavaScript("window.deleteTask('arch-bg')");
  await waitFor(async () => !(await activeGroupKeys()).includes("project:local:arch-bg"));

  // 可见状态下归档：不闪烁，等到锚点卸载后立即释放。
  const archVisPath = await preparePoolCard("arch-vis", "arch-vis");
  const archVisFrame = await mountExtraFrame(
    "arch-vis",
    "arch-vis",
    "project:local:arch-vis",
    archVisPath,
  );
  const archVisPid = processIdOf(archVisFrame);
  const archVisId = sandboxIdOf("arch-vis");
  assert.ok(archVisPid !== undefined && archVisId);
  await win.webContents.executeJavaScript("window.archiveTask('arch-vis')");
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(hasRecord(archVisId), true, "Visible archived card must not flash-dispose");
  assert.equal((await activeGroupKeys()).includes("project:local:arch-vis"), true);
  await win.webContents.executeJavaScript("window.unmountExtra('arch-vis')");
  await waitFor(() => !hasRecord(archVisId));
  await waitFor(() => !frameWithProcess(archVisPid));
  assert.equal((await activeGroupKeys()).includes("project:local:arch-vis"), false);
  await stat(archVisPath);

  // 可见状态下归档后又取消归档：卸载锚点后不得误释放。
  const archUnarchPath = await preparePoolCard("arch-unarch", "arch-unarch");
  await mountExtraFrame("arch-unarch", "arch-unarch", "project:local:arch-unarch", archUnarchPath);
  const archUnarchId = sandboxIdOf("arch-unarch");
  assert.ok(archUnarchId);
  await win.webContents.executeJavaScript(
    "window.archiveTask('arch-unarch'); window.unarchiveTask('arch-unarch')",
  );
  await win.webContents.executeJavaScript("window.unmountExtra('arch-unarch')");
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(hasRecord(archUnarchId), true, "Unarchived session must not dispose on unmount");
  assert.equal((await activeGroupKeys()).includes("project:local:arch-unarch"), true);
  await win.webContents.executeJavaScript("window.deleteTask('arch-unarch')");
  await waitFor(async () => !(await activeGroupKeys()).includes("project:local:arch-unarch"));
}
