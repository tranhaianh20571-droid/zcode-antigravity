/**
 * desktop-wallpaper-ui 对外契约。spec：docs/ui/desktop-wallpaper.md
 *
 * - AppWallpaperLayer：挂在 Root 的主界面与设置页分支；平台不提供 desktopWallpaperUrl 时渲染 null。
 *   读本机 Host 设置，设置读到前用平台启动快照；图片解码完成后才设置 html[data-app-wallpaper]。
 * - DesktopWallpaperSettingsCard：设置 → 外观里的壁纸卡片；平台不提供导入能力时渲染 null。
 *   它是 AppSettings.desktopWallpaper 的唯一写入者。
 */
import type { ComponentType } from "react";

export interface DesktopWallpaperUiContract {
  AppWallpaperLayer: ComponentType;
  DesktopWallpaperSettingsCard: ComponentType;
}
