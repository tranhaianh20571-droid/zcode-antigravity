/**
 * desktop-wallpaper-main 对外契约：Main 侧壁纸库、zcode-wallpaper:// 协议与焦点转发。
 * spec：docs/ui/desktop-wallpaper.md
 */
import type {
  BrowserWindow,
  Dialog,
  IpcMain,
  NativeImage,
  Protocol,
  Screen,
  WebContents,
} from "electron";

export interface DesktopWallpaperLogger {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
}

export interface DesktopWallpaperIpcOptions {
  ipcMain: Pick<IpcMain, "handle">;
  fromWebContents: (webContents: WebContents) => BrowserWindow | null;
  dialog: Pick<Dialog, "showOpenDialog">;
  screen: Pick<Screen, "getAllDisplays">;
  createImageFromBuffer: (buffer: Buffer) => NativeImage;
  /** 调用时解析，跟随数据目录设置。 */
  getStoreDir: () => string;
  /** 当前设置引用的 fileId；导入后清理壁纸库时保留它。 */
  getReferencedFileId: () => Promise<string | null>;
  logger: DesktopWallpaperLogger;
}

export interface DesktopWallpaperMainContract {
  /** app ready 前随其他 privileged scheme 一起注册（registerSchemesAsPrivileged 只能调用一次）。 */
  readonly privilegedScheme: { scheme: string; privileges: { standard: boolean; secure: boolean } };
  /** 壁纸库目录：`{appConfigDir}/wallpapers`。 */
  getStoreDir(appConfigDir: string): string;
  /** 只读协议：只解析库内平面文件名，其余一律 404。幂等：同一 protocol 只应安装一次。 */
  installProtocol(protocol: Pick<Protocol, "handle">, getStoreDir: () => string): void;
  /** 注册导入 IPC；Main 只写壁纸库，不写设置。 */
  registerIpc(options: DesktopWallpaperIpcOptions): void;
  /** 把 BrowserWindow 的 focus/blur 转发给该窗口 renderer，仅用于暂停动图。 */
  forwardWindowFocus(win: BrowserWindow): void;
}
