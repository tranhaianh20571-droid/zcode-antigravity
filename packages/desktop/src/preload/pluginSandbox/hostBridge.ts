import { contextBridge, ipcRenderer } from "electron";
import { InternalChannels, PlatformChannels } from "@zcode/shared";
import type { PluginSandboxCaptureRequest } from "@zcode/shared/mcp-apps";
import type { GenUiIframeBounds, GenUiSandboxCaptureRequest } from "@zcode/shared/gen-ui";
import { enableSandboxRetainedMoves } from "./retainedMoves.js";

export function installPluginSandboxHostBridge(): void {
  const supportsRetainedMove =
    contextBridge.executeInMainWorld({ func: enableSandboxRetainedMoves }) === true;
  /**
   * 插件 UI 沙箱：独立命名空间，不进 window.zcode。只暴露明确的沙箱操作；
   * 端口不能过 contextBridge，走下面的 window.postMessage transfer。
   */
  contextBridge.exposeInMainWorld("zcodePluginSandbox", {
    supportsRetainedMove,
    setExecutionActive: (sandboxId: string, initId: number, active: boolean) =>
      ipcRenderer.invoke(
        PlatformChannels.PluginSandboxExecutionActive,
        sandboxId,
        initId,
        active,
      ) as Promise<void>,
    copyImage: (input: PluginSandboxCaptureRequest) =>
      ipcRenderer.invoke(PlatformChannels.PluginSandboxCopyImage, input) as Promise<void>,
    getOwnerWebContentsId: () =>
      ipcRenderer.invoke(PlatformChannels.PluginSandboxOwnerWebContentsId) as Promise<number>,
    disposeSandbox: (sandboxId: string, initId?: number) =>
      ipcRenderer.invoke(PlatformChannels.PluginSandboxDispose, sandboxId, initId) as Promise<void>,
    consumeUserGesture: (sandboxId: string) =>
      ipcRenderer.invoke(
        PlatformChannels.PluginSandboxConsumeUserGesture,
        sandboxId,
      ) as Promise<boolean>,
  });

  /** Gen UI 轻量共进程 iframe 沙箱：独立命名空间，只暴露 owner 校验后的轻量操作。 */
  contextBridge.exposeInMainWorld("zcodeGenUiSandbox", {
    copyImage: (input: GenUiSandboxCaptureRequest) =>
      ipcRenderer.invoke(PlatformChannels.GenUiIframeCopyImage, input) as Promise<void>,
    getOwnerWebContentsId: () =>
      ipcRenderer.invoke(PlatformChannels.GenUiIframeOwnerWebContentsId) as Promise<number>,
    disposeSandbox: (sandboxId: string, initId?: number) =>
      ipcRenderer.invoke(PlatformChannels.GenUiIframeDispose, sandboxId, initId) as Promise<void>,
    consumeUserGesture: (sandboxId: string) =>
      ipcRenderer.invoke(
        PlatformChannels.GenUiIframeConsumeUserGesture,
        sandboxId,
      ) as Promise<boolean>,
    reportBounds: (input: {
      sandboxId: string;
      initId: number;
      bounds: GenUiIframeBounds | null;
      focused?: boolean;
    }) => ipcRenderer.invoke(PlatformChannels.GenUiIframeReportBounds, input) as Promise<void>,
  });

  ipcRenderer.on(
    InternalChannels.PluginSandboxPorts,
    (event, payload: { sandboxId?: unknown; initId?: unknown }) => {
      if (typeof payload?.sandboxId !== "string" || typeof payload?.initId !== "number") {
        return;
      }
      window.postMessage(
        {
          type: InternalChannels.PluginSandboxPorts,
          sandboxId: payload.sandboxId,
          initId: payload.initId,
        },
        "*",
        event.ports,
      );
    },
  );
}
