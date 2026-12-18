/**
 * desktop-wallpaper-ui 标准用法：Root 渲染壁纸层，外观设置页渲染壁纸卡片；两者都不需要 props。
 */
import type { DesktopWallpaperUiContract } from "./contract.js";

export function exampleDesktopWallpaperUi(contract: DesktopWallpaperUiContract) {
  return {
    rootBackground: contract.AppWallpaperLayer,
    appearanceCard: contract.DesktopWallpaperSettingsCard,
  };
}
