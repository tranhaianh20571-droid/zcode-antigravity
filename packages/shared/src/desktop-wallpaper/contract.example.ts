/**
 * desktop-wallpaper-protocol 标准用法：设置页写入前校验，壁纸层按公式计算两层透明度。
 */
import {
  DESKTOP_WALLPAPER_DEFAULTS,
  buildDesktopWallpaperUrl,
  desktopWallpaperSettingsSchema,
  desktopWallpaperSurfaceAlphas,
  type DesktopWallpaperSettings,
} from "./contract.js";

export function exampleDesktopWallpaperProtocol(): {
  url: string;
  alphas: { frame: number; main: number };
} {
  const settings: DesktopWallpaperSettings = desktopWallpaperSettingsSchema.parse({
    ...DESKTOP_WALLPAPER_DEFAULTS,
    fileId: "0123456789abcdef.png",
    name: "aurora.png",
    animated: false,
  });
  return {
    url: buildDesktopWallpaperUrl(settings.fileId),
    alphas: desktopWallpaperSurfaceAlphas(settings.surfaceOpacity),
  };
}
