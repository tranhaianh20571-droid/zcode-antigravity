import {
  acquireGenUiPage,
  genUiAutoFixCoordinator,
  genUiProjectPool,
  type RetainedGenUiPage,
} from "../../../ui/src/gen-ui/host.js";
import { registerPluginUiSessionActions } from "../../../ui/src/plugin-ui/hostPrimitives.js";
import type { GenUiPage } from "../../../ui/src/gen-ui/contract.js";
import type { IGenUiService } from "@zcode/services";
import type { GenUiStateChange, GenUiSandboxPlatformPort } from "@zcode/shared/gen-ui";
const harness = (window as any).harness;
const stateListeners = new Set<(event: GenUiStateChange) => void>();
window.addEventListener("message", (event) => {
  if (event.data?.type === "fixture-notification")
    for (const listener of stateListeners) listener(event.data.payload);
});
const service = new Proxy(
  {},
  {
    get: (_, key) =>
      key === "onStateChanged"
        ? (fn: (event: GenUiStateChange) => void) => {
            stateListeners.add(fn);
            return { dispose: () => stateListeners.delete(fn) };
          }
        : (input: unknown) => harness.bridge(key, input),
  },
) as IGenUiService;
const platform: GenUiSandboxPlatformPort = {
  ...(window.zcodeGenUiSandbox?.copyImage
    ? {
        copyImage: (request) => window.zcodeGenUiSandbox!.copyImage!(request),
      }
    : {}),
  getOwnerWebContentsId: () => window.zcodeGenUiSandbox!.getOwnerWebContentsId(),
  disposeSandbox: (id, init) => window.zcodeGenUiSandbox!.disposeSandbox(id, init),
  consumeUserGesture: (id) => window.zcodeGenUiSandbox!.consumeUserGesture(id),
  ...(window.zcodeGenUiSandbox?.reportBounds
    ? {
        reportBounds: (input) => window.zcodeGenUiSandbox!.reportBounds!(input),
      }
    : {}),
};
// 拦截 4h 过夜回收计时器与虚拟时钟，由 E2E 显式推进并触发（真实计时器仍运行）。
const retentionTimers = new Set<() => void>();
const nativeSetTimeout = window.setTimeout.bind(window);
const realDateNow = Date.now.bind(Date);
let clockOffset = 0;
Date.now = () => realDateNow() + clockOffset;
window.setTimeout = ((run: () => void, ms?: number, ...args: unknown[]) => {
  if (ms === 4 * 60 * 60 * 1000) {
    retentionTimers.add(run);
    return nativeSetTimeout(run, ms, ...args);
  }
  return nativeSetTimeout(run, ms, ...args);
}) as typeof window.setTimeout;

void (async () => {
  const config = await harness.config();
  let page: RetainedGenUiPage,
    off: (() => void) | undefined,
    confirmOff: (() => void) | undefined,
    confirmations = 0,
    messages: unknown[] = [],
    bound = true;
  let target = {
    workspacePath: config.root,
    sessionId: "fixture",
    path: config.path,
    instanceKey: "row:0",
    workspaceIdentity: "ssh:fixture:/workspace",
    processGroupKey: "project:local:fixture-project",
  };
  let canAutoFix = true;
  let unregister = registerPluginUiSessionActions(target, {
    async sendFollowUp(message) {
      messages.push(message);
    },
    canAutoFixGenUi: () => canAutoFix,
  });
  const taskRemovedListeners = new Map<string, Set<() => void>>();
  const watchTaskRemoved = (sessionId: string) => (run: () => void) => {
    const set = taskRemovedListeners.get(sessionId) ?? new Set<() => void>();
    set.add(run);
    taskRemovedListeners.set(sessionId, set);
    return () => set.delete(run);
  };
  const confirm = async (prompt: string) => {
    confirmations++;
    return prompt;
  };
  const waitReady = (targetPage: GenUiPage, requireTweaks = false) =>
    new Promise<void>((resolve, reject) => {
      const read = () => {
        const s = targetPage.getSnapshot();
        if (
          s.phase === "ready" &&
          (!requireTweaks ||
            (s.groups.length === 2 &&
              s.groups[0]?.controls.length === 4 &&
              s.groups[1]?.controls.length === 2))
        ) {
          stop();
          resolve();
        }
        if (s.phase === "error") {
          stop();
          reject(new Error(s.error));
        }
      };
      const stop = targetPage.subscribe(read);
      read();
    });
  async function start() {
    unregister = registerPluginUiSessionActions(target, {
      async sendFollowUp(message) {
        messages.push(message);
      },
      canAutoFixGenUi: () => canAutoFix,
    });
    page = await acquireGenUiPage({
      target,
      files: service,
      state: service,
      platform,
      openExternal: (url) => harness.openExternal(url),
      watchTaskRemoved: watchTaskRemoved(target.sessionId),
    });
    confirmOff?.();
    confirmOff = page.attachConfirmation(confirm);
    off = page.bind(document.getElementById("inline")!, false);
    await waitReady(page, true);
  }
  const extras = new Map<
    string,
    {
      page: RetainedGenUiPage;
      off: () => void;
      anchor: HTMLElement;
      groupKey: string;
    }
  >();
  Object.assign(window, {
    harnessReady: start().catch((error) => {
      console.error("[fixture] start failed", String(error), error?.stack);
      throw error;
    }),
    stop: async () => {
      confirmOff?.();
      confirmOff = undefined;
      off?.();
      off = undefined;
      await page.dispose();
    },
    copy: () => page.copyImage(),
    switchPage: async (expanded: boolean) => {
      off?.();
      off = page.bind(document.getElementById(expanded ? "expanded" : "inline")!, expanded);
      await new Promise((resolve) => setTimeout(resolve, 20));
      return page.getSnapshot();
    },
    restore: async () => {
      off?.();
      off = undefined;
      confirmOff?.();
      confirmOff = undefined;
      await page.dispose();
      await start();
    },
    useSession: async (sessionId: string, processGroupKey?: string) => {
      off?.();
      off = undefined;
      confirmOff?.();
      confirmOff = undefined;
      await page.dispose();
      unregister();
      target = {
        ...target,
        sessionId,
        path: config.paths[sessionId] ?? config.path,
        processGroupKey: processGroupKey ?? target.processGroupKey,
      };
      bound = true;
      await start();
    },
    inspect: () => ({
      confirmations,
      messages,
      bound,
      snapshot: page.getSnapshot(),
    }),
    setProbeTweaks: (values: Record<string, number>) => page.setTweaks(values),
    unbind: () => {
      unregister();
      bound = false;
    },
    adjust: () =>
      page.setTweaks(
        Object.fromEntries(
          page
            .getSnapshot()
            .groups[0]!.controls.map((control, index) => [
              control.id,
              [35, "#ff0000", false, "compact"][index]!,
            ]),
        ),
      ),
    submit: () => page.submitTweaks({ [page.getSnapshot().groups[0]!.controls[0]!.id]: 35 }),
    mountExtra: async (input: {
      id: string;
      sessionId: string;
      processGroupKey: string;
      path?: string;
      hideAfterReady?: boolean;
      allowAutoFix?: boolean;
    }) => {
      const anchor = document.createElement("div");
      anchor.id = `extra-anchor-${input.id}`;
      anchor.style.cssText = "width:160px;height:120px;display:block";
      document.getElementById("extras")!.append(anchor);
      const extraTarget = {
        workspacePath: config.root,
        workspaceIdentity: "ssh:fixture:/workspace",
        sessionId: input.sessionId,
        path: input.path ?? config.paths[input.sessionId] ?? config.path,
        instanceKey: `extra:${input.id}`,
        processGroupKey: input.processGroupKey,
        ...(input.allowAutoFix ? { allowAutoFix: true } : {}),
      };
      const extraPage = await acquireGenUiPage({
        target: extraTarget,
        files: service,
        state: service,
        platform,
        openExternal: (url) => harness.openExternal(url),
        watchTaskRemoved: watchTaskRemoved(input.sessionId),
      });
      extraPage.attachConfirmation(confirm);
      const extraOff = extraPage.bind(anchor);
      await waitReady(extraPage, false);
      extras.set(input.id, {
        page: extraPage,
        off: extraOff,
        anchor,
        groupKey: input.processGroupKey,
      });
      if (input.hideAfterReady) anchor.style.display = "none";
      await new Promise((resolve) => setTimeout(resolve, 20));
      return extraPage.getSnapshot();
    },
    hideAnchor: (id: string, hidden: boolean) => {
      const anchor =
        id === "main" ? document.getElementById("inline")! : extras.get(id)?.anchor;
      if (anchor) anchor.style.display = hidden ? "none" : "block";
    },
    inspectExact: (id: string) => extras.get(id)?.page.getSnapshot(),
    deleteTask: (sessionId: string) => {
      for (const run of Array.from(taskRemovedListeners.get(sessionId) ?? [])) run();
    },
    setPoolMax: (max: number) => genUiProjectPool.setMaxRetainedProjects(max),
    activeGroupKeys: () => genUiProjectPool.activeGroupKeys(),
    fireRetentionTimers: () => {
      clockOffset += 4 * 60 * 60 * 1000 + 1000;
      for (const run of retentionTimers) run();
      retentionTimers.clear();
    },
    setCanAutoFix: (value: boolean) => {
      canAutoFix = value;
    },
    advanceClockMs: (ms: number) => {
      clockOffset += ms;
    },
    resetAutoFix: () => genUiAutoFixCoordinator.reset(),
    extraCount: () => extras.size,
  });
})();
