export type {
  DesktopWallpaperIpcOptions,
  DesktopWallpaperLogger,
  DesktopWallpaperMainContract,
} from "./contract.js";
export {
  DESKTOP_WALLPAPER_PRIVILEGED_SCHEME,
  forwardWindowFocusToRenderer,
  getDesktopWallpaperStoreDir,
  installDesktopWallpaperProtocol,
  registerDesktopWallpaperIpc,
} from "./store.js";
