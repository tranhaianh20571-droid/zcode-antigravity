# desktop-wallpaper-main

Main 侧的桌面壁纸适配器：原生选择器、壁纸库文件读写、`zcode-wallpaper://` 只读协议、窗口焦点转发。
spec 见 `docs/ui/desktop-wallpaper.md`。

不变量：

- Main 不写 `setting.json` 的 `desktopWallpaper`；设置页是唯一写入者，Main 只返回库内 fileId。
- 导入按文件头识别格式（不信任扩展名），单文件上限 64 MiB；静态 png/jpeg 超出显示需要时缩小后保存。
- 写入用临时文件 + rename；同内容重复导入复用同名文件（幂等）。
- 每次导入后删除库中既不是新文件、也不是当前设置引用的文件。
- 协议拒绝非平面文件名、非 `image` host 与符号链接条目，渲染层无法借此读取库外文件。
