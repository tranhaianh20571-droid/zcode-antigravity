# desktop-wallpaper-ui

桌面壁纸的渲染层与设置卡片，spec 见 `docs/ui/desktop-wallpaper.md`。

不变量：

- 设置卡片是 `AppSettings.desktopWallpaper` 的唯一写入者，固定写本机 Host 设置（远端 workspace 下也不写远端）。
- 壁纸层只在新图片 decode 完成后切换图片和 `html[data-app-wallpaper]`，两者同一次提交生效。
- 所有透明规则以 `html[data-app-wallpaper]` 为前提（`styles.css`）；未开启时不渲染元素、不改 DOM。
- 动图在窗口失去系统焦点或 `prefers-reduced-motion: reduce` 时显示当前帧静图。
