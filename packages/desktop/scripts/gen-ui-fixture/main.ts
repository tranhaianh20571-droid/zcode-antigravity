import { app, BrowserWindow, ipcMain, protocol, session, type WebFrameMain } from "electron";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getGenUiOutputDirectory } from "@zcode/shared/node";
import {
  GEN_UI_IFRAME_PRIVILEGED_SCHEME,
  installGenUiIframeHost,
} from "../../src/main/pluginSandbox/index.js";
import { createGenUiService } from "../../../services/src/gen-ui/node.js";
import { checkStandalone } from "./standalone-checks.js";
import { checkFileSummary } from "./file-summary-checks.js";
import { checkInspector } from "./inspector-checks.js";
import { checkPoolLifecycle } from "./pool-lifecycle-checks.js";
import {
  checkRuntimeWidgets,
  checkCalendarAndCarousel,
  checkTweakLifecycle,
} from "./runtime-checks.js";
import { prepareOutputFiles } from "./output-files.js";
import { installOfflineChecks } from "./offline-checks.js";

const root = process.argv[2]!;
app.setPath("userData", join(root, "profile"));
const offline = installOfflineChecks();
protocol.registerSchemesAsPrivileged([GEN_UI_IFRAME_PRIVILEGED_SCHEME]);
app.on("window-all-closed", () => {});
app.on("web-contents-created", (_, contents) =>
  contents.on("console-message", (event) =>
    process.stderr.write(`[${contents.getType()}] ${event.message}\n`),
  ),
);
let stage = "init";
const deadline = setTimeout(() => {
  process.stderr.write(`Gen UI E2E deadline exceeded (stage=${stage})\n`);
  const win = BrowserWindow.getAllWindows()[0];
  if (win) {
    const frames = win.webContents.mainFrame.framesInSubtree.map((frame) => {
      try {
        return { url: frame.url, detached: frame.detached, processId: frame.processId };
      } catch (frameError) {
        return { error: String(frameError) };
      }
    });
    process.stderr.write(`frames: ${JSON.stringify(frames)}\n`);
    win.webContents
      .executeJavaScript(
        "JSON.stringify({frames: document.querySelectorAll('iframe').length, ready: Boolean(window.harnessReady)})",
      )
      .then((value) => process.stderr.write(`page: ${value}\n`))
      .catch((error) => process.stderr.write(`page error: ${String(error)}\n`))
      .finally(() => app.exit(1));
  } else {
    app.exit(1);
  }
}, 120_000);

async function clipboardPngSize() {
  const items = await (await import("electron")).clipboard.read();
  const image = items.find((item) => item.types.includes("image/png"));
  assert.ok(image, "Clipboard does not contain a PNG image");
  const { nativeImage } = await import("electron");
  const png = await image.getType("image/png");
  const decoded = nativeImage.createFromBuffer(Buffer.from(await png.arrayBuffer()));
  assert.equal(decoded.isEmpty(), false);
  return decoded.getSize();
}

void app
  .whenReady()
  .then(async () => {
    const genUiHost = installGenUiIframeHost({
      aliasDir: root,
      protocol: session.defaultSession.protocol,
      logger: { info() {}, warn: (...args) => process.stderr.write(JSON.stringify(args) + "\n") },
    });
    const win = new BrowserWindow({
      show: true,
      width: 1100,
      height: 820,
      webPreferences: {
        preload: join(root, "preload.cjs"),
        backgroundThrottling: false,
      },
    });
    const output = await prepareOutputFiles(root);
    const extraPaths: Record<string, string> = { ...output.paths };
    for (const sessionId of ["p1a", "p1b", "p2", "p3", "p4"]) {
      const directory = getGenUiOutputDirectory(output.outputRoot, {
        workspacePath: output.workspacePath,
        workspaceIdentity: "ssh:fixture:/workspace",
        sessionId,
      });
      await import("node:fs/promises").then(({ mkdir, copyFile }) =>
        mkdir(directory, { recursive: true }).then(() =>
          copyFile(output.paths.fixture!, join(directory, "demo.html")),
        ),
      );
      extraPaths[sessionId] = join(directory, "demo.html");
    }
    const service = createGenUiService({
      stateRoot: join(root, "state"),
      outputRoot: output.outputRoot,
      registerSandbox: async (input) => genUiHost.registerFromHost(input),
    });
    const remoteService = createGenUiService({
      stateRoot: join(root, "remote-state"),
      outputRoot: output.remoteOutputRoot,
    });
    ipcMain.handle("fixture-remote-read", (_, input) => remoteService.readDocument(input));
    service.onStateChanged((value) => win.webContents.send("fixture-state", value));
    let latestHandle: any;
    const sandboxIdsBySession = new Map<string, string>();
    ipcMain.handle("fixture-service", async (_, method: keyof typeof service, input: never) => {
      const result = await (service[method] as (input: unknown) => unknown)(input);
      if (method === "prepareSandbox") {
        latestHandle = result;
        const sessionId = (input as { sessionId?: string } | null)?.sessionId;
        const sandboxId = (result as { sandboxId?: string } | null)?.sandboxId;
        if (sessionId && sandboxId) sandboxIdsBySession.set(sessionId, sandboxId);
      }
      return result;
    });
    const opened: string[] = [];
    ipcMain.handle("fixture-open-external", (_, url: string) => {
      opened.push(url);
    });
    ipcMain.handle("fixture-config", () => ({
      root: output.workspacePath,
      path: output.paths.fixture,
      paths: extraPaths,
    }));
    await win.loadFile(join(root, "host.html"));
    stage = "harnessReady";
    await win.webContents.executeJavaScript("window.harnessReady");
    stage = "waitFrame";

    const frames = () =>
      win.webContents.mainFrame.framesInSubtree.filter((frame) => {
        try {
          return !frame.detached && frame.url.startsWith("zcode-gen-ui://");
        } catch {
          // 已销毁的旧 iframe 在 framesInSubtree 中短暂仍可枚举；按已移除处理。
          return false;
        }
      });
    const waitFor = async <T>(run: () => T | Promise<T>, timeoutMs = 8000): Promise<T> => {
      const end = Date.now() + timeoutMs;
      let lastError: unknown;
      while (Date.now() < end) {
        try {
          const value = await run();
          if (value) return value;
        } catch (error) {
          lastError = error;
        }
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      throw lastError ?? new Error("Gen UI E2E wait timed out");
    };
    const mainFrame = await waitFor<WebFrameMain>(() => {
      const frame = frames().find((item) => item.url.includes("/instance/"));
      return frame && !itemDetached(frame) ? frame : null;
    });
    const read = (code: string) => mainFrame.executeJavaScript(code);
    await waitFor(() => frames().length > 0);
    await read(
      "new Promise(resolve => document.readyState === 'loading' ? document.addEventListener('DOMContentLoaded', resolve, {once:true}) : resolve())",
    );
    await read(
      "new Promise(resolve => globalThis.lucide ? resolve() : document.getElementById('zcode-visualization-lucide').addEventListener('load', resolve, {once:true}))",
    );

    const iframeInfo = await win.webContents.executeJavaScript(`(() => {
      const frame=document.querySelector('iframe[data-testid="gen-ui-iframe"]');
      return {sandbox:frame.getAttribute('sandbox'), src:frame.getAttribute('src'), count:document.querySelectorAll('webview').length};
    })()`);
    assert.equal(iframeInfo.sandbox, "allow-scripts");
    assert.ok(iframeInfo.src.startsWith("zcode-gen-ui://g-"));
    assert.equal(iframeInfo.count, 0);
    assert.equal(await read("window.origin"), "null");
    assert.equal(await read("typeof window.openai"), "undefined");
    assert.equal(await read("typeof window.require"), "undefined");
    assert.equal(
      await read(
        "(() => { try { localStorage.getItem('x'); return false } catch { return true } })()",
      ),
      true,
    );
    assert.equal(
      await read("(() => { try { return Boolean(parent.document) } catch { return false } })()"),
      false,
    );
    assert.deepEqual(await read("Object.keys(window.zcode).sort()"), [
      "openExternal",
      "sendFollowUpMessage",
      "setWidgetState",
      "widgetState",
    ]);

    // State, theme, sizing, tweaks, calendar, runtime widgets.
    await read(
      "window.zcode.setWidgetState({modelContent:{count:7},privateContent:{secret:'local'}})",
    );
    // Service state notifications are asynchronous projection; wait for hostContext update to land.
    await waitFor(() =>
      read("window.zcode.widgetState?.modelContent?.count === 7").catch(() => false),
    );
    assert.equal(await read("window.zcode.widgetState.modelContent.count"), 7);
    stage = "basicState";
    const initialStarts = await read("window.starts");
    assert.equal(initialStarts, 1);
    for (let i = 0; i < 6; i++)
      await win.webContents.executeJavaScript(`window.switchPage(${i % 2 === 0})`);
    stage = "basicChecks";
    assert.equal(await read("window.starts"), 1);
    // Chromium snaps 1 CSS px borders to device pixels; at non-integer DPR the used value is fractional.
    assert.equal(
      await read("getComputedStyle(document.querySelector('.card')).borderStyle"),
      "solid",
    );
    assert.ok(
      parseFloat(await read("getComputedStyle(document.querySelector('.card')).borderWidth")) > 0.5,
    );
    win.focus();
    stage = "runtimeWidgets";
    await checkRuntimeWidgets(read);
    stage = "calendar";
    await checkCalendarAndCarousel(read);
    stage = "tweaks";
    await checkTweakLifecycle(read, win);
    stage = "offline";
    await offline.check(read);
    stage = "security";

    // CSP/offline isolation and sandbox popup/navigation guards.
    assert.equal(await read("fetch('https://example.invalid').then(()=>false,()=>true)"), true);
    assert.equal(await read("window.open('https://example.com/') === null"), true);
    const originalFrameUrl = mainFrame.url;
    // Navigation is synchronously blocked by Main's will-frame-navigate guard; do not await the
    // attempted navigation because Chromium may keep the execution promise of a cancelled load pending.
    void read("location.href='https://example.com/'").catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(mainFrame.url, originalFrameUrl);
    assert.equal(await read("document.querySelector('h1').textContent"), "Original heading");

    // Copy image capture and owner validation.
    stage = "copy";
    const { clipboard } = await import("electron");
    clipboard.clear();
    await win.webContents.executeJavaScript("window.copy()");
    const copiedSize = await clipboardPngSize();
    assert.ok(copiedSize.width > 100 && copiedSize.height > 100);

    // Follow-up: programmatic request requires confirmation; tweak submit is host-gesture trusted.
    await read("window.zcode.sendFollowUpMessage({prompt:'Explain count',title:'Demo'})");
    let inspected = await win.webContents.executeJavaScript("window.inspect()");
    assert.equal(inspected.confirmations, 1);
    assert.equal(inspected.messages.length, 1);
    assert.equal(inspected.messages[0].source.kind, "genUi");
    await win.webContents.executeJavaScript("window.adjust()");
    await read("new Promise(resolve=>setTimeout(resolve,30))");
    assert.equal(await read("document.querySelector('#preview').style.padding"), "35px");
    await win.webContents.executeJavaScript("window.submit()");
    inspected = await win.webContents.executeJavaScript("window.inspect()");
    assert.equal(inspected.messages.length, 2);

    // Theme sync from host: dark mode keeps --viz-series-1 vivid blue (not monochrome white).
    await win.webContents.executeJavaScript("document.documentElement.classList.add('dark')");
    await read("new Promise(resolve=>setTimeout(resolve,30))");
    assert.equal(await read("document.documentElement.dataset.theme"), "dark");
    const darkSeries1 = (await read(
      "(() => { const el=document.createElement('div'); el.style.color='var(--viz-series-1)'; document.body.append(el); const c=getComputedStyle(el).color; el.remove(); return c; })()",
    )) as string;
    assert.notEqual(
      darkSeries1,
      "rgb(255, 255, 255)",
      `Dark mode --viz-series-1 must not be monochrome white (got ${darkSeries1})`,
    );
    assert.ok(
      darkSeries1.includes("131") || darkSeries1.includes("195") || darkSeries1.includes("255"),
      `Expected blue --viz-series-1 in dark mode, got ${darkSeries1}`,
    );
    await win.webContents.executeJavaScript("document.documentElement.classList.remove('dark')");

    // Main user gesture validation: real input-event inside reported iframe bounds.
    const iframeRect = await win.webContents.executeJavaScript(
      "document.querySelector('iframe[data-testid=\"gen-ui-iframe\"]').getBoundingClientRect().toJSON()",
    );
    await new Promise((resolve) => setTimeout(resolve, 80));
    const sandboxId = latestHandle.sandboxId as string;
    const center = {
      x: Math.round(iframeRect.left + iframeRect.width / 2),
      y: Math.round(iframeRect.top + iframeRect.height / 2),
    };
    win.webContents.emit("input-event", {}, { type: "mouseDown", x: center.x, y: center.y });
    assert.equal(
      await win.webContents.executeJavaScript(
        `window.zcodeGenUiSandbox.consumeUserGesture(${JSON.stringify(sandboxId)})`,
      ),
      true,
    );
    assert.equal(
      await win.webContents.executeJavaScript(
        `window.zcodeGenUiSandbox.consumeUserGesture(${JSON.stringify(sandboxId)})`,
      ),
      false,
    );
    win.webContents.emit("input-event", {}, { type: "mouseDown", x: 1, y: 1 });
    assert.equal(
      await win.webContents.executeJavaScript(
        `window.zcodeGenUiSandbox.consumeUserGesture(${JSON.stringify(sandboxId)})`,
      ),
      false,
    );
    // External link: rejects without gesture, succeeds after a native gesture inside iframe.
    assert.match(
      await read(
        "window.zcode.openExternal({href:'https://example.com/no-gesture'}).then(()=>'',String)",
      ),
      /gesture/i,
    );
    win.webContents.emit("input-event", {}, { type: "mouseDown", x: center.x, y: center.y });
    await read("window.zcode.openExternal({href:'https://example.com/opened'})");
    assert.deepEqual(opened, ["https://example.com/opened"]);

    // Stale capture must not overwrite clipboard with an old page image.
    stage = "staleCopy";
    const nativeCapture = win.webContents.capturePage.bind(win.webContents);
    const captureStarted = Promise.withResolvers<void>();
    const captureGate = Promise.withResolvers<void>();
    (win.webContents as unknown as { capturePage: typeof nativeCapture }).capturePage = (async (
      ...args: Parameters<typeof nativeCapture>
    ) => {
      const image = await nativeCapture(...args);
      captureStarted.resolve();
      await captureGate.promise;
      return image;
    }) as typeof nativeCapture;
    await clipboard.writeText("capture-stale-sentinel");
    await win.webContents.executeJavaScript(
      "window.copyResult=window.copy().then(()=>'',String); 'pending'",
    );
    await captureStarted.promise;
    await win.webContents.executeJavaScript("window.stop()");
    captureGate.resolve();
    assert.match(
      await win.webContents.executeJavaScript("window.copyResult"),
      /no longer available/,
    );
    assert.equal(await clipboard.readText(), "capture-stale-sentinel");
    (win.webContents as unknown as { capturePage: typeof nativeCapture }).capturePage =
      nativeCapture;

    // Restore replay keeps persisted widget state.
    stage = "restore";
    await win.webContents.executeJavaScript("window.restore()");
    const restoredFrame = await waitFor<WebFrameMain>(() => {
      const frame = frames().find((item) => !itemDetached(item));
      return frame ?? null;
    });
    const mainRead = (code: string) => mainFrame.executeJavaScript(code);
    void mainRead;
    const readRestored = (code: string) => restoredFrame.executeJavaScript(code);
    await waitFor(() =>
      readRestored("Boolean(window.zcode && document.readyState === 'complete')").catch(
        () => false,
      ),
    );
    assert.deepEqual(await readRestored("window.zcode.widgetState"), {
      modelContent: { count: 7 },
      privateContent: { secret: "local" },
    });

    // Inherited output: second session referencing the same parent file loads updated content.
    stage = "inherited";
    const html = await readFile(output.paths.fixture!, "utf8");
    await writeFile(output.paths.fixture!, html.replace("Original heading", "Updated heading"));
    await win.webContents.executeJavaScript("window.useSession('second-task')");
    const secondFrame = await waitFor<WebFrameMain>(() => {
      const frame = frames().find((item) => !itemDetached(item));
      return frame ?? null;
    });
    await waitFor(() =>
      secondFrame
        .executeJavaScript("document.querySelector('h1')?.textContent === 'Updated heading'")
        .catch(() => false),
    );
    assert.equal(
      await secondFrame.executeJavaScript("document.querySelector('h1').textContent"),
      "Updated heading",
    );

    // Project grouping: same project (including managed worktree sessions) shares one process.
    stage = "projectGrouping";
    await win.webContents.executeJavaScript("window.setPoolMax(8)");
    const processIdOf = (frame: WebFrameMain | undefined): number | undefined => {
      try {
        return frame?.processId;
      } catch {
        return undefined;
      }
    };
    const frameWithProcess = (pid: number | undefined) =>
      pid === undefined ? undefined : frames().find((frame) => processIdOf(frame) === pid);
    const mountExtraFrame = async (
      id: string,
      sessionId: string,
      groupKey: string,
      path?: string,
    ) => {
      const before = new Set(frames());
      await win.webContents.executeJavaScript(
        `window.mountExtra(${JSON.stringify({
          id,
          sessionId,
          processGroupKey: groupKey,
          ...(path ? { path } : {}),
        })})`,
      );
      return waitFor(() => frames().find((frame) => !before.has(frame)));
    };
    const setExtraHidden = async (id: string, hidden: boolean) => {
      await win.webContents.executeJavaScript(
        `window.hideAnchor(${JSON.stringify(id)}, ${JSON.stringify(hidden)})`,
      );
      const anchorId = JSON.stringify(`extra-anchor-${id}`);
      await waitFor(() =>
        win.webContents.executeJavaScript(
          `(() => { const anchor=document.getElementById(${anchorId}); return Boolean(anchor) && ${hidden ? "anchor.querySelector('iframe') === null" : "anchor.querySelector('iframe') !== null"}; })()`,
        ),
      );
      await new Promise((resolve) => setTimeout(resolve, 60));
    };
    const baseCount = frames().length;
    const p1aFrame = await mountExtraFrame("p1a", "p1a", "project:local:p1");
    const p1aProcess = processIdOf(p1aFrame);
    assert.ok(p1aProcess !== undefined);
    const p1bFrame = await mountExtraFrame("p1b", "p1b", "project:local:p1");
    // Same project group shares a single Chromium sandbox renderer process.
    assert.equal(processIdOf(p1bFrame), p1aProcess);

    // Hide p1 then open p2 with max=2: LRU evicts the hidden p1 project group.
    await setExtraHidden("p1a", true);
    await setExtraHidden("p1b", true);
    await win.webContents.executeJavaScript("window.setPoolMax(2)");
    const p2Frame = await mountExtraFrame("p2", "p2", "project:local:p2");
    const p2Process = processIdOf(p2Frame);
    assert.notEqual(p2Process, p1aProcess);
    assert.equal(frames().length, baseCount + 1);
    await waitFor(() => frameWithProcess(p1aProcess) === undefined);
    assert.equal(frameWithProcess(p1aProcess), undefined);

    // Hide p2 then open p3: p2 becomes the LRU hidden group and is evicted.
    await setExtraHidden("p2", true);
    const p3Frame = await mountExtraFrame("p3", "p3", "project:local:p3");
    const p3Process = processIdOf(p3Frame);
    assert.notEqual(p3Process, p2Process);
    await waitFor(() => frameWithProcess(p2Process) === undefined);
    assert.equal(frameWithProcess(p2Process), undefined);
    assert.equal(frames().length, baseCount + 1);

    // 4h hidden retention releases a whole project group; switching back rebuilds it.
    await win.webContents.executeJavaScript("window.setPoolMax(8)");
    await setExtraHidden("p3", true);
    const framesBeforeTimer = frames().length;
    await win.webContents.executeJavaScript("window.fireRetentionTimers()");
    await waitFor(() => !frameWithProcess(p3Process));
    assert.equal(frames().length, framesBeforeTimer - 1);
    await setExtraHidden("p3", false);
    await waitFor(() =>
      win.webContents.executeJavaScript(
        "window.inspectExact('p3')?.phase === 'ready' && document.querySelector('#extra-anchor-p3 iframe') !== null",
      ),
    );
    await waitFor(() => frames().length === framesBeforeTimer);

    // Task deletion releases the session's card and sandbox registration.
    const framesBeforeDelete = frames().length;
    const p4Frame = await mountExtraFrame("p4", "p4", "project:local:p4");
    const p4Process = processIdOf(p4Frame);
    assert.equal(frames().length, framesBeforeDelete + 1);
    const p4RecordId = latestHandle?.sandboxId as string | undefined;
    await win.webContents.executeJavaScript("window.deleteTask('p4')");
    await waitFor(() => frames().length === framesBeforeDelete);
    assert.equal(frameWithProcess(p4Process), undefined);
    await waitFor(() => !p4RecordId || !genUiHost.getRecord(p4RecordId));
    const groupsAfterDelete = (await win.webContents.executeJavaScript(
      "window.activeGroupKeys()",
    )) as string[];
    assert.equal(
      groupsAfterDelete.includes("project:local:p4"),
      false,
      "Deleted session project group must be unregistered from genUiProjectPool",
    );

    stage = "poolLifecycle";
    await checkPoolLifecycle({
      win,
      outputRoot: output.outputRoot,
      workspacePath: output.workspacePath,
      frames,
      waitFor,
      hasRecord: (sandboxId) => Boolean(genUiHost.getRecord(sandboxId)),
      sandboxIdOf: (sessionId) => sandboxIdsBySession.get(sessionId),
      mountExtraFrame,
      setExtraHidden,
    });

    // Host conservative fallback: wrong prefix/relative path inside outputRoot recovers canonical path.
    const fallbackFile = join(
      getGenUiOutputDirectory(output.outputRoot, {
        workspacePath: output.workspacePath,
        workspaceIdentity: "ssh:fixture:/workspace",
        sessionId: "fixture",
      }),
      "fallback-demo.html",
    );
    await writeFile(fallbackFile, "<div>Fallback</div>");
    const wrongTarget = {
      workspacePath: output.workspacePath,
      workspaceIdentity: "ssh:fixture:/workspace",
      sessionId: "fixture",
      path: join(
        root,
        ".zeno-dev",
        "zcode",
        "v2",
        "visualizations",
        "0".repeat(64),
        "fallback-demo.html",
      ),
    };
    const fallbackDoc = await service.readDocument(wrongTarget);
    assert.equal(fallbackDoc.path, fallbackFile);
    assert.equal(fallbackDoc.html, "<div>Fallback</div>");
    await assert.rejects(
      service.readDocument({ ...wrongTarget, path: join(output.outputRoot, "..", "secret.html") }),
      /outside the host output directory/,
    );

    // Option C: iframe runtime error capture + 5-gate bounded auto-fix (no banner/button UI).
    // 当前激活并登记 session actions 的会话为 "second-task"（见上方 inherited 用例）。
    stage = "autoFix";
    const activeAutoFixSessionId = "second-task";
    const fixtureSessionDir = getGenUiOutputDirectory(output.outputRoot, {
      workspacePath: output.workspacePath,
      workspaceIdentity: "ssh:fixture:/workspace",
      sessionId: activeAutoFixSessionId,
    });
    await import("node:fs/promises").then(({ mkdir }) =>
      mkdir(fixtureSessionDir, { recursive: true }),
    );
    const brokenFile = join(fixtureSessionDir, "broken-autofix.html");
    const busyFile = join(fixtureSessionDir, "busy-autofix.html");
    const lateFile = join(fixtureSessionDir, "late-autofix.html");
    await writeFile(
      brokenFile,
      `<div id="broken-root">Broken</div><script>
        setTimeout(() => { throw new ReferenceError("brokenInitBoom"); }, 20);
        setTimeout(() => { throw new ReferenceError("brokenInitBoom"); }, 40);
        setTimeout(() => { Promise.reject(new TypeError("brokenAsyncBoom")); }, 60);
      </script>`,
    );
    await writeFile(
      busyFile,
      `<div id="busy-root">Busy</div><script>setTimeout(() => { throw new Error("busyBoom"); }, 20);</script>`,
    );
    await writeFile(lateFile, `<div id="late-root">Late</div>`);

    // 1) Historical card (allowAutoFix=false): captures runtimeErrors (deduped) with 0 auto-fix follow-ups.
    const beforeHistorical = await win.webContents.executeJavaScript("window.inspect()");
    await win.webContents.executeJavaScript(
      `window.mountExtra(${JSON.stringify({
        id: "hist-broken",
        sessionId: activeAutoFixSessionId,
        processGroupKey: "project:local:fixture-project",
        path: brokenFile,
        allowAutoFix: false,
      })})`,
    );
    await waitFor(async () => {
      const snap = (await win.webContents.executeJavaScript(
        "window.inspectExact('hist-broken')",
      )) as { runtimeErrors?: string[] };
      return (snap?.runtimeErrors?.length ?? 0) >= 2;
    });
    await new Promise((resolve) => setTimeout(resolve, 450));
    const afterHistorical = await win.webContents.executeJavaScript("window.inspect()");
    assert.equal(
      afterHistorical.messages.length,
      beforeHistorical.messages.length,
      "Historical card must never trigger auto-fix",
    );

    // 2) Fresh card (allowAutoFix=true) + idle session: 300ms batch debounce dispatches exactly 1 fenced follow-up with 0 confirmations.
    await win.webContents.executeJavaScript("window.resetAutoFix(); window.setCanAutoFix(true)");
    await win.webContents.executeJavaScript(
      `window.mountExtra(${JSON.stringify({
        id: "fresh-broken",
        sessionId: activeAutoFixSessionId,
        processGroupKey: "project:local:fixture-project",
        path: brokenFile,
        allowAutoFix: true,
      })})`,
    );
    await waitFor(async () => {
      const state = await win.webContents.executeJavaScript("window.inspect()");
      return state.messages.length === beforeHistorical.messages.length + 1;
    });
    const afterFresh = await win.webContents.executeJavaScript("window.inspect()");
    assert.equal(afterFresh.confirmations, beforeHistorical.confirmations);
    const autoFixMsg = afterFresh.messages.at(-1) as {
      prompt: string;
      source: { kind: string; path: string };
    };
    assert.equal(autoFixMsg.source.kind, "genUi");
    assert.equal(autoFixMsg.source.path, brokenFile);
    assert.ok(autoFixMsg.prompt.includes("<untrusted_gen_ui_runtime_error>"));
    assert.ok(autoFixMsg.prompt.includes("brokenInitBoom"));
    assert.ok(autoFixMsg.prompt.includes('::visualize{"path":"broken-autofix.html"}'));

    // 3) Lifetime max 1 cap per [scopeKey, path]: a second freshly completed card for the same path never fires again.
    await win.webContents.executeJavaScript(
      `window.mountExtra(${JSON.stringify({
        id: "fresh-broken-2",
        sessionId: activeAutoFixSessionId,
        processGroupKey: "project:local:fixture-project",
        path: brokenFile,
        allowAutoFix: true,
      })})`,
    );
    await new Promise((resolve) => setTimeout(resolve, 450));
    const afterSecond = await win.webContents.executeJavaScript("window.inspect()");
    assert.equal(
      afterSecond.messages.length,
      afterFresh.messages.length,
      "Same file must not auto-fix a second time",
    );

    // 4) Non-idle session gate (canAutoFix=false): 0 auto-fix follow-ups.
    await win.webContents.executeJavaScript("window.setCanAutoFix(false)");
    await win.webContents.executeJavaScript(
      `window.mountExtra(${JSON.stringify({
        id: "busy-broken",
        sessionId: activeAutoFixSessionId,
        processGroupKey: "project:local:fixture-project",
        path: busyFile,
        allowAutoFix: true,
      })})`,
    );
    await waitFor(async () => {
      const snap = (await win.webContents.executeJavaScript(
        "window.inspectExact('busy-broken')",
      )) as { runtimeErrors?: string[] };
      return (snap?.runtimeErrors?.length ?? 0) >= 1;
    });
    await new Promise((resolve) => setTimeout(resolve, 450));
    const afterBusy = await win.webContents.executeJavaScript("window.inspect()");
    assert.equal(
      afterBusy.messages.length,
      afterFresh.messages.length,
      "Busy/non-idle session must not trigger auto-fix",
    );

    // 5) >3s initial load window gate: errors thrown after 3s do not trigger auto-fix.
    await win.webContents.executeJavaScript("window.setCanAutoFix(true)");
    const beforeLateFrames = new Set(frames().map((f) => f.url));
    await win.webContents.executeJavaScript(
      `window.mountExtra(${JSON.stringify({
        id: "late-clean",
        sessionId: activeAutoFixSessionId,
        processGroupKey: "project:local:fixture-project",
        path: lateFile,
        allowAutoFix: true,
      })})`,
    );
    const lateFrame = await waitFor(
      () => frames().find((f) => !beforeLateFrames.has(f.url)) ?? null,
    );
    await win.webContents.executeJavaScript("window.advanceClockMs(4000)");
    await lateFrame.executeJavaScript(
      'setTimeout(() => { throw new Error("lateClickError"); }, 10)',
    );
    await waitFor(async () => {
      const snap = (await win.webContents.executeJavaScript(
        "window.inspectExact('late-clean')",
      )) as { runtimeErrors?: string[] };
      return (snap?.runtimeErrors?.length ?? 0) >= 1;
    });
    await new Promise((resolve) => setTimeout(resolve, 450));
    const afterLate = await win.webContents.executeJavaScript("window.inspect()");
    assert.equal(
      afterLate.messages.length,
      afterFresh.messages.length,
      "Errors after 3s initial load window must not trigger auto-fix",
    );

    stage = "offscreenInspector";
    await checkInspector(genUiHost);

    // React 夹具：验证历史 /C:/... 路径下轮尾文件摘要与底部胶囊均过滤 Gen UI 源文件。
    stage = "fileSummary";
    await win.loadFile(join(root, "react.html"), { query: { source: "1" } });
    await waitFor(() =>
      win.webContents.executeJavaScript("Boolean(window.showFileSummary)").catch(() => false),
    );
    await win.webContents.executeJavaScript("window.showReply('hidden')");
    const waitHost = (predicate: string) =>
      waitFor(async () => {
        const matched = await win.webContents
          .executeJavaScript(`Boolean(${predicate})`)
          .catch(() => false);
        return matched ? true : null;
      });
    await checkFileSummary(win, root, waitHost);

    stage = "useGenUiGrouping";
    const groupCheck = (await win.webContents.executeJavaScript(
      "window.runUseGenUiGroupingChecks()",
    )) as {
      localDraft: string;
      remoteDraft: string;
      projectTask: string;
      fallbackOnError: string;
      archivedDisposed: boolean;
    };
    assert.equal(groupCheck.localDraft, "unassigned:local");
    assert.equal(groupCheck.remoteDraft, "unassigned:remote:ssh:fixture:22:user");
    assert.equal(groupCheck.projectTask, "project:local:p-42");
    assert.equal(groupCheck.fallbackOnError, `workspace:${output.workspacePath}`);
    assert.equal(groupCheck.archivedDisposed, true);

    remoteService.dispose();
    service.dispose();
    win.destroy();
    await checkStandalone(root);
    offline.assertNoNetwork();
    clearTimeout(deadline);
    process.stdout.write(
      "Gen UI Electron E2E passed: iframe sandbox, state, tweaks, copy, gestures, inherited output, project process sharing, unassigned grouping, 16-card parked cap, archive release, LRU, 4h retention, task delete, host path fallback, 5-gate bounded auto-fix, interaction smoke probe and historical file-summary/capsule filtering\n",
    );
    app.exit(0);
  })
  .catch(async (error) => {
    process.stderr.write(String(error.stack ?? error));
    const win = BrowserWindow.getAllWindows()[0];
    if (win) {
      await writeFile(join(root, "failure.png"), (await win.webContents.capturePage()).toPNG());
      process.stderr.write(
        await win.webContents
          .executeJavaScript(
            `JSON.stringify({scrollY, frames:document.querySelectorAll('iframe').length})`,
          )
          .catch(() => ""),
      );
      const debugFrames = win.webContents.mainFrame.framesInSubtree.map((frame) => {
        try {
          return { url: frame.url, detached: frame.detached, pid: frame.processId };
        } catch (frameError) {
          return { error: String(frameError) };
        }
      });
      process.stderr.write(`\nframesDebug: ${JSON.stringify(debugFrames)}\n`);
    }
    app.exit(1);
  });

function itemDetached(frame: WebFrameMain) {
  return frame.detached;
}
