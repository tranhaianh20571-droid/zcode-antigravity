import { useLayoutEffect, useRef } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { FileSummaryFixture } from "./file-summary.js";
import { GenUiMessageResponse } from "../../../ui/src/gen-ui/components/GenUiMessageResponse.js";
import { useGenUi } from "../../../ui/src/hooks/useGenUi.js";
import { ServiceProvider } from "../../../ui/src/hooks/useServices.js";
import { PlatformProvider } from "../../../ui/src/hooks/usePlatform.js";
import { TabStoreProvider } from "../../../ui/src/store/TabStoreProvider.js";
import { ZCodeIntlProvider } from "../../../ui/src/i18n/IntlProvider.js";
import { buildRemoteWorkspaceIdentity } from "@zcode/shared";
import { useRemoteWorkspaceSessionStore } from "../../../ui/src/store/remoteWorkspaceSessionStore.js";
import { registerPluginUiSessionActions } from "../../../ui/src/plugin-ui/hostPrimitives.js";
import type { IServiceAccessor } from "@zcode/services";
import type { GenUiStateChange } from "@zcode/shared/gen-ui";
import type { PluginSandboxPortsEvent } from "@zcode/shared/mcp-apps";
import { buildRemoteWorkspaceSessionServicesForRegistration } from "@desktop/renderer/src/remoteWorkspaceSessionServices.js";
const harness = (window as any).harness;
const ports = new Set<(event: PluginSandboxPortsEvent) => void>();
const states = new Set<(event: GenUiStateChange) => void>();
let reads = 0,
  preparations = 0;
const messages: unknown[] = [];
const opened: string[] = [];
let gestureGate: ReturnType<typeof Promise.withResolvers<void>> | undefined;
let gesturePending = false;
let rejectOpen = false;
const taskListeners = new Set<(event: unknown) => void>();
let activeSession = "fixture";
let documentGate: ReturnType<typeof Promise.withResolvers<void>> | undefined;
let viewTitle = "Gen UI test";
const deadlines = new Set<() => void>();
const nativeSetTimeout = window.setTimeout.bind(window);
window.setTimeout = ((run: () => void, ms?: number, ...args: unknown[]) => {
  if (ms === 300000) deadlines.add(run);
  return nativeSetTimeout(run, ms, ...args);
}) as typeof window.setTimeout;
window.addEventListener("message", (event) => {
  if (event.data?.type === "zcode:plugin-sandbox-ports")
    for (const handler of ports) handler({ ...event.data, port: event.ports[0] });
  if (event.data?.type === "fixture-notification")
    for (const handler of states) handler(event.data.payload);
});
void (async () => {
  const config = await harness.config(true);
  const target = {
    workspacePath: config.root,
    workspaceIdentity: "ssh:fixture:/workspace",
    remoteSessionId: "remote-1",
    sessionId: "fixture",
    path: config.path,
    instanceKey: "react:0",
  };
  const service = new Proxy(
    {},
    {
      get: (_, method) => {
        if (method === "onStateChanged")
          return (handler: (event: GenUiStateChange) => void) => {
            states.add(handler);
            return { dispose: () => states.delete(handler) };
          };
        return (input: unknown) => {
          if (method === "prepareSandbox") preparations++;
          return harness.bridge(method, input);
        };
      },
    },
  );
  const base = {
    genUiService: service,
    zcodeTaskService: {
      onDynamicWorkspaceEvent: () => (listener: (event: unknown) => void) => {
        taskListeners.add(listener);
        return { dispose: () => taskListeners.delete(listener) };
      },
    },
    projectService: {
      async resolveSessionDirectories({ workspacePath }: { workspacePath: string }) {
        return { cwd: workspacePath, workspacePath, additionalDirectories: [], projectId: null };
      },
      async readTree() {
        return { tasks: [] };
      },
    },
  } as unknown as IServiceAccessor;
  const remoteServices = {
    fileService: {
      async checkFilesExist({ paths }: { paths: string[] }) {
        return paths.map((path) => ({ path, exists: true }));
      },
    },
    genUiService: {
      async readDocument(input: unknown) {
        reads++;
        await documentGate?.promise;
        return harness.remoteRead(input);
      },
    },
    gitService: {
      async getRepositorySummary({ workspacePath }: { workspacePath: string }) {
        return { isRepository: false, repoRoot: workspacePath };
      },
    },
  } as unknown as IServiceAccessor;
  const remote = buildRemoteWorkspaceSessionServicesForRegistration({
    baseServices: base,
    remoteServices,
    targetKind: "ssh",
    sourceServerId: new URLSearchParams(location.search).has("source")
      ? "fixture-source"
      : undefined,
  });
  useRemoteWorkspaceSessionStore.setState({
    baseServices: base,
    sessionsById: { "remote-1": { sessionId: "remote-1", services: remote } },
    sessionIdByWorkspaceIdentity: { [target.workspaceIdentity]: "remote-1" },
  });
  const unregister = registerPluginUiSessionActions(target, {
    async sendFollowUp(message) {
      messages.push(message);
    },
  });
  const platform = {
    openExternal(url: string) {
      if (rejectOpen) throw new Error("Fixture opener failed");
      opened.push(url);
    },
    pluginSandbox: {
      supportsRetainedMove: window.zcodePluginSandbox?.supportsRetainedMove,
      copyImage: (request) => window.zcodePluginSandbox!.copyImage!(request),
      getOwnerWebContentsId: () => harness.owner(),
      disposeSandbox: (id: string, init: number) => harness.dispose(id, init),
      async consumeUserGesture(sandboxId: string) {
        const allowed = await window.zcodePluginSandbox!.consumeUserGesture(sandboxId);
        gesturePending = true;
        await gestureGate?.promise;
        gesturePending = false;
        return allowed;
      },
      onPorts(handler: (event: PluginSandboxPortsEvent) => void) {
        ports.add(handler);
        return () => {
          ports.delete(handler);
        };
      },
    },
  };
  const reactRoot = createRoot(document.getElementById("root")!);
  const mobilePlatform = { ...platform, pluginSandbox: undefined };
  let mobile = false;
  // 回归真实模型输出：从正文解析进入卡片，直接挂 GenUiCard 无法发现 directive 未识别。
  let mode: "normal" | "wide" = "wide";
  let summaryMode: import("./file-summary.js").FileSummaryMode | null = null;
  let compact = false;
  const renderReply = (phase: "streaming" | "complete" | "hidden") =>
    reactRoot.render(
      <ZCodeIntlProvider initialLocale="en-US">
        <TabStoreProvider>
          <ServiceProvider services={remote}>
            <PlatformProvider platform={(mobile ? mobilePlatform : platform) as never}>
              <div id="gen-ui-scroll" style={{ height: 650, overflow: "auto" }}>
                <div className="w-full" style={{ padding: 5 }} data-conversation-selectable="true">
                  {phase !== "hidden" && (
                    <GenUiMessageResponse
                      completed={phase === "complete"}
                      streaming={phase === "streaming"}
                      messageKey="react"
                      workspacePath={target.workspacePath}
                      workspaceIdentity={target.workspaceIdentity}
                      workspaceRemoteSessionId={target.remoteSessionId}
                      sessionId={activeSession}
                    >
                      {`Before view\n\n::visualize${JSON.stringify({ path: config.paths[activeSession], title: viewTitle, ...(mode === "wide" ? { mode } : {}) })}\n\nAfter view`}
                    </GenUiMessageResponse>
                  )}
                  {summaryMode && (
                    <FileSummaryFixture
                      key={summaryMode}
                      path={config.path}
                      root={config.root}
                      mode={summaryMode}
                      compact={compact}
                    />
                  )}
                  <div style={{ height: 1000 }} />
                </div>
              </div>
            </PlatformProvider>
          </ServiceProvider>
        </TabStoreProvider>
      </ZCodeIntlProvider>,
    );
  flushSync(() => renderReply("streaming"));
  Object.assign(window, {
    showMobile: () => {
      mobile = true;
      flushSync(() => renderReply("complete"));
    },
    holdDocument: () => {
      documentGate = Promise.withResolvers<void>();
    },
    releaseDocument: () => {
      documentGate?.resolve();
      documentGate = undefined;
    },
    setViewTitle: (value: string) => {
      viewTitle = value;
      flushSync(() => renderReply("complete"));
    },
    showFileSummary: (value: typeof summaryMode, mobile = false) => {
      summaryMode = value;
      compact = mobile;
      // 文件摘要夹具不需要同时挂载 Gen UI 卡片，避免远端文档读取失败干扰断言。
      flushSync(() => renderReply("hidden"));
    },
    holdGesture: () => {
      gestureGate = Promise.withResolvers<void>();
    },
    releaseGesture: () => {
      gestureGate?.resolve();
      gestureGate = undefined;
    },
    rejectExternalOpen: (value: boolean) => {
      rejectOpen = value;
    },
    setInlineMode: (value: "normal" | "wide") => {
      mode = value;
      flushSync(() => renderReply("complete"));
    },
    showReply: (phase: "streaming" | "complete" | "hidden") => flushSync(() => renderReply(phase)),
    disableSession: unregister,
    showTask: (session: string) => {
      activeSession = session;
      flushSync(() => renderReply("complete"));
    },
    expireOffscreen: () => {
      for (const run of deadlines) run();
      deadlines.clear();
    },
    deleteTask: (session: string) => {
      for (const listener of taskListeners)
        listener({ type: "workspace_task_list_changed", reason: "task_deleted", taskId: session });
    },
    inspectReact: () => ({
      reads,
      preparations,
      messages,
      opened,
      gesturePending,
      ports: ports.size,
      states: states.size,
      tasks: taskListeners.size,
    }),
    runUseGenUiGroupingChecks: async () => {
      // 验证真实 useGenUi Hook 的 unassigned/project/fallback 分组与 task_archived 立即释放链路。
      const capturedGroups = new Map<string, string>();
      const disposedIds: string[] = [];
      const localListeners = new Set<(event: unknown) => void>();
      let seq = 0;
      let shouldRejectTree = false;
      const stubGenUiService = {
        onStateChanged: () => ({ dispose: () => {} }),
        readDocument: async (input: { path: string }) => ({
          path: input.path,
          html: "<div>ok</div>",
        }),
        getState: async () => null,
        setState: async () => {},
        prepareSandbox: async (input: { sessionId: string; processGroupKey?: string }) => {
          if (input.processGroupKey) capturedGroups.set(input.sessionId, input.processGroupKey);
          return {
            sandboxId: `sb-${input.sessionId}-${++seq}`,
            initId: seq,
            shellUrl: "about:blank",
          };
        },
      };
      const remoteIdentity = buildRemoteWorkspaceIdentity("/workspace", {
        kind: "ssh",
        host: "fixture",
        port: 22,
        username: "user",
      });
      const remoteHostId = "remote:ssh:fixture:22:user";
      const stubBase = {
        genUiService: stubGenUiService,
        zcodeTaskService: {
          onDynamicWorkspaceEvent: () => (listener: (event: unknown) => void) => {
            localListeners.add(listener);
            return { dispose: () => localListeners.delete(listener) };
          },
        },
        projectService: {
          async readTree() {
            if (shouldRejectTree) throw new Error("tree unavailable");
            return {
              projects: [],
              tasks: [
                { taskId: "local-draft", hostId: "local", projectId: null },
                { taskId: "remote-draft", hostId: remoteHostId, projectId: null },
                { taskId: "proj-task", hostId: "local", projectId: "p-42" },
              ],
            };
          },
        },
      } as unknown as IServiceAccessor;
      const stubPlatform = {
        openExternal: () => {},
        genUiSandbox: {
          getOwnerWebContentsId: async () => 1,
          disposeSandbox: async (sandboxId: string) => {
            disposedIds.push(sandboxId);
          },
          consumeUserGesture: async () => false,
        },
      };
      const noopConfirm = async () => null;
      const waitUntil = async (predicate: () => boolean) => {
        const end = Date.now() + 4000;
        while (Date.now() < end) {
          if (predicate()) return;
          await new Promise((r) => nativeSetTimeout(r, 15));
        }
        throw new Error("useGenUi grouping check timed out");
      };
      const probeRoot = document.createElement("div");
      document.body.append(probeRoot);
      const probeReactRoot = createRoot(probeRoot);
      const Probe = ({
        sessionId,
        workspaceIdentity,
        remoteSessionId,
      }: {
        sessionId: string;
        workspaceIdentity?: string;
        remoteSessionId?: string;
      }) => {
        const anchorRef = useRef<HTMLDivElement>(null);
        const state = useGenUi(
          {
            workspacePath: config.root,
            workspaceIdentity,
            remoteSessionId,
            sessionId,
            path: config.path,
            instanceKey: `probe:${sessionId}`,
          },
          noopConfirm,
          0,
        );
        const page = state.page;
        useLayoutEffect(() => {
          if (!anchorRef.current || !page) return;
          return page.bind(anchorRef.current);
        }, [page]);
        return <div ref={anchorRef} style={{ width: 40, height: 40 }} />;
      };
      const runCase = async (props: {
        sessionId: string;
        workspaceIdentity?: string;
        remoteSessionId?: string;
      }) => {
        useRemoteWorkspaceSessionStore.setState({
          baseServices: stubBase,
          sessionsById: props.remoteSessionId
            ? {
                [props.remoteSessionId]: {
                  sessionId: props.remoteSessionId,
                  services: {
                    ...stubBase,
                    genUiService: stubGenUiService,
                  } as unknown as IServiceAccessor,
                },
              }
            : {},
          sessionIdByWorkspaceIdentity:
            props.workspaceIdentity && props.remoteSessionId
              ? { [props.workspaceIdentity]: props.remoteSessionId }
              : {},
        });
        flushSync(() => {
          probeReactRoot.render(
            <TabStoreProvider>
              <ServiceProvider services={stubBase}>
                <PlatformProvider platform={stubPlatform as never}>
                  <Probe key={props.sessionId} {...props} />
                </PlatformProvider>
              </ServiceProvider>
            </TabStoreProvider>,
          );
        });
        await waitUntil(() => capturedGroups.has(props.sessionId));
        return capturedGroups.get(props.sessionId)!;
      };
      try {
        const localDraft = await runCase({ sessionId: "local-draft" });
        const remoteDraft = await runCase({
          sessionId: "remote-draft",
          workspaceIdentity: remoteIdentity,
          remoteSessionId: "remote-probe",
        });
        const projectTask = await runCase({ sessionId: "proj-task" });
        shouldRejectTree = true;
        const fallbackOnError = await runCase({ sessionId: "fallback-task" });
        // 卸载后发 task_archived，应立刻释放刚挂载的 fallback-task 沙箱。
        flushSync(() => probeReactRoot.render(null));
        await waitUntil(() => localListeners.size > 0);
        for (const listener of localListeners) {
          listener({
            type: "workspace_task_list_changed",
            reason: "task_archived",
            taskId: "fallback-task",
          });
        }
        await waitUntil(() => disposedIds.some((id) => id.includes("fallback-task")));
        return {
          localDraft,
          remoteDraft,
          projectTask,
          fallbackOnError,
          archivedDisposed: disposedIds.some((id) => id.includes("fallback-task")),
        };
      } finally {
        for (const listener of localListeners) {
          for (const taskId of ["local-draft", "remote-draft", "proj-task", "fallback-task"]) {
            listener({
              type: "workspace_task_list_changed",
              reason: "task_deleted",
              taskId,
            });
          }
        }
        probeReactRoot.unmount();
        probeRoot.remove();
        useRemoteWorkspaceSessionStore.setState({
          baseServices: base,
          sessionsById: { "remote-1": { sessionId: "remote-1", services: remote } },
          sessionIdByWorkspaceIdentity: { [target.workspaceIdentity]: "remote-1" },
        });
      }
    },
  });
})().catch((error) => {
  console.error("[react fixture] init failed", error);
  document.body.textContent = `INIT_FAILED ${String(error)}`;
});
