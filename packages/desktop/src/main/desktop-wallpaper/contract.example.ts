/**
 * desktop-wallpaper-main 标准装配：app ready 前登记 scheme，ready 后安装协议与 IPC，创建窗口时转发焦点。
 */
import type { DesktopWallpaperIpcOptions, DesktopWallpaperMainContract } from "./contract.js";

export function exampleDesktopWallpaperMain(
  contract: DesktopWallpaperMainContract,
  options: DesktopWallpaperIpcOptions & {
    appConfigDir: string;
    protocol: Parameters<DesktopWallpaperMainContract["installProtocol"]>[0];
  },
): void {
  const getStoreDir = () => contract.getStoreDir(options.appConfigDir);
  contract.installProtocol(options.protocol, getStoreDir);
  contract.registerIpc({ ...options, getStoreDir });
}
