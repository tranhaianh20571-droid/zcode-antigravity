import { contextBridge, ipcRenderer } from "electron";
import { PlatformChannels } from "@zcode/shared";
import { installPluginSandboxHostBridge } from "../../src/preload/pluginSandbox/hostBridge.js";
installPluginSandboxHostBridge();
contextBridge.exposeInMainWorld("harness", {
  config: (remote = false) => ipcRenderer.invoke("fixture-config", remote),
  remoteRead: (input: unknown) => ipcRenderer.invoke("fixture-remote-read", input),
  bridge: (method: string, input: unknown) => ipcRenderer.invoke("fixture-service", method, input),
  owner: () => ipcRenderer.invoke(PlatformChannels.GenUiIframeOwnerWebContentsId),
  dispose: (id: string, init?: number) =>
    ipcRenderer.invoke(PlatformChannels.GenUiIframeDispose, id, init),
  openExternal: (url: string) => ipcRenderer.invoke("fixture-open-external", url),
});
ipcRenderer.on("fixture-state", (_, payload) =>
  window.postMessage({ type: "fixture-notification", payload }, "*"),
);
