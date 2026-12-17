# desktop-wallpaper-protocol

桌面壁纸的跨进程纯合同（Main、preload、Renderer 共用），spec 见 `docs/ui/desktop-wallpaper.md`。

不变量：

- 设置与协议只认库内平面文件名 `<16 位内容哈希>.<png|jpg|webp|avif|gif|svg>`；设置里从不出现绝对路径。
- `desktopWallpaper` 为 `null` 表示用户已移除；读取历史设置遇到坏值只丢弃该字段，写入 patch 严格校验。
- 启动快照（窗口查询参数）只是 `setting.json` 的投影，权威值读到后必须以权威值为准。
- 透明度公式：外框 `o × 0.7`，主区按两层叠加等于 `o` 反推；`o = 1` 时两层都不透明。
