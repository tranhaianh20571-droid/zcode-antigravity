# 桌面壁纸（Desktop Wallpaper）

> 状态：第一期实现中。参考了社区项目 zcode-canvas（MIT）的效果与分区透明度公式，
> 但不复用其 asar 注入与选择器覆盖方式：本功能在官方源码里以 token 和组件原生支持。

## 1. 目标

在设置 → 外观里为桌面端提供一张背景图片（含 GIF），窗口外框与主内容区按用户选择的不透明度
透出壁纸。功能关闭时，界面与没有此功能时逐像素一致。

## 2. 产品规则

- **范围**：只在桌面端（Windows / macOS / Linux）提供。Web 与手机远控不显示设置项，也不渲染壁纸；
  壁纸是本机呈现偏好，不随远端 Host 或手机同步。
- **格式**：png、jpg/jpeg、webp、avif、gif、svg。按文件头校验真实格式，不信任扩展名；单文件上限 64 MiB。
  不支持视频、Wallpaper Engine 场景或网页壁纸，不执行任何导入内容。
- **一张壁纸对应浅色和深色两种主题**。压暗层颜色跟随主题：深色叠黑，浅色叠白。
- **可调项**（下拉预设，选中即生效，不提供拖动滑杆）：
  - 铺放方式：填充裁切 `cover`（默认）/ 完整显示 `contain` / 拉伸 `fill` / 居中原尺寸 `center`；
  - 界面不透明度：100%–40%，默认 80%；
  - 壁纸模糊：0–32px，默认 0；
  - 压暗：0%–60%，默认 0%。
- **透出范围**：只有窗口外框（含侧栏）和主内容区（`background` / `panel` / `header` / `tab` 表面）变为半透明。
  卡片、输入框、弹层、菜单、对话框保持不透明，保证文字可读。
  外框不透明度 = `o × 0.7`；主区按 `1 - (1-o)/(1-外框)` 反推，使两层叠加后正好等于 `o`。
- **GIF**：正常播放。下列情况显示当前帧静图，恢复后继续播放：
  - 窗口失去系统焦点（由 Main 转发 BrowserWindow 的 focus/blur，焦点进入内嵌 webview 不算失焦）；
  - 系统开启「减少动态效果」（`prefers-reduced-motion: reduce`）。

  窗口最小化或被完全遮挡时，由 Chromium 自行停止绘制，App 不另外处理。

- **无障碍**：系统开启「减少透明度」（`prefers-reduced-transparency: reduce`）时界面保持不透明，
  壁纸只在不透明表面以外的区域可见。
- **移除**：「移除壁纸」写入 `desktopWallpaper: null`，立即恢复默认外观。

## 3. 状态所有者与接口

| 状态                                    | 唯一所有者                                                                  | 读取方                                         |
| --------------------------------------- | --------------------------------------------------------------------------- | ---------------------------------------------- |
| 壁纸配置 `AppSettings.desktopWallpaper` | 本机 Host 的 `setting.json`，只由设置页通过 `useSettings().update` 写入     | 设置页、`AppWallpaperLayer`、Main 启动快照     |
| 壁纸文件                                | Main 的壁纸库 `{appConfigDir}/wallpapers/`，文件名为 `<内容哈希16位>.<ext>` | 只通过 `zcode-wallpaper://image/<fileId>` 读取 |
| 窗口焦点                                | Main 的 BrowserWindow                                                       | `AppWallpaperLayer`（只用于 GIF 暂停）         |

- `AppSettings.desktopWallpaper?: DesktopWallpaperSettings | null`
  ```ts
  {
    (fileId, name, animated, fit, surfaceOpacity, blur, dim);
  }
  ```
  配置里只存 `fileId`，不存绝对路径。数据目录迁移会复制整个 `v2`，壁纸库随之迁移，不需要改写路径。
- `IPlatformService.importDesktopWallpaper?(): Promise<DesktopWallpaperImportResult | null>`：
  Main 打开带图片过滤器的原生选择器，校验后写入壁纸库，返回 `{ fileId, name, animated }`；用户取消返回 `null`。
  Main **不写设置**，由调用方随后写 `desktopWallpaper`，保证设置只有一个写入者。
- `IPlatformService.onWindowFocusChanged?(cb)`：Main 转发本窗口的 focus/blur。
- 协议 `zcode-wallpaper://image/<fileId>`：只接受符合 `^[0-9a-f]{16}\.(png|jpg|webp|avif|gif|svg)$` 的平面文件名，
  只从壁纸库解析，拒绝其他 host、路径分隔符和逃逸出库的符号链接。渲染层无法借此读取任意文件。
- **跨窗口同步**：复用现有链路 `useSettings.update → platform.syncAppSettings → Main 广播 SettingsChanged → 各窗口 useSettings 刷新`。
- **壁纸库清理**：每次导入成功后，Main 删除库中既不是新文件、也不是当前设置引用的文件。导入后设置写入失败时，
  孤儿文件会在下一次导入时清除。

```mermaid
sequenceDiagram
  participant S as 设置页
  participant M as Main
  participant L as 壁纸库 + setting.json
  participant W as 各主窗口 AppWallpaperLayer
  S->>M: importDesktopWallpaper()
  M->>M: 原生选择器 → 校验文件头/大小 → 静态大图按显示器缩放
  M->>L: 原子写入 <hash>.<ext>，清理未引用文件
  M-->>S: { fileId, name, animated }
  S->>L: settingService.update({ desktopWallpaper })
  S->>M: syncAppSettings(patch)
  M->>M: 更新启动快照 currentDesktopWallpaper
  M->>W: SettingsChanged
  W->>L: settingService.get()
  W->>W: 预解码新图 → 同一帧切换图片与 data-app-wallpaper
```

## 4. 首屏与性能

- **启动快照**：Main 启动时已读取 `setting.json`，并通过 `syncAppSettings` 保持 `currentDesktopWallpaper` 最新。
  `loadWindow` 把它作为 `wallpaper` 查询参数（JSON）传给主窗口；更新状态窗口不传。
  它只是 `setting.json` 的启动投影，`useSettings` 读到权威值后以权威值为准。
  窗口内刷新（reload）沿用创建窗口时的查询参数，快照可能过期；过期只影响预取，壁纸层在权威设置读到后切换到正确状态。
- **预取**：`index.html` 的内联脚本在业务 bundle 解析前读取 `wallpaper` 参数，用 `Image.decode()` 预解码。
  它不写 DOM 状态，也不参与 `zcode-startup-ready` 判定。
- **切换时机**：`AppWallpaperLayer` 渲染在 `#root` 内。`#root` 在 `zcode-startup-ready` 之前透明，
  所以启动画面阶段不显示壁纸，壁纸随界面一起淡入。图片解码完成之前不设 `html[data-app-wallpaper]`，
  外框保持不透明，不会先透出系统材质再闪成壁纸。
- **图片尺寸**：静态 png/jpeg 导入时用 `nativeImage` 缩放到不超过「最大显示器长边 × 缩放倍数」（上限 5120px）。
  其他格式（webp/avif/gif/svg）或无法解码的文件原样保存。运行时只加载库内文件。
- **绘制成本**：壁纸是 `position: fixed` 的独立合成层（`contain: strict`），滚动和流式输出不会重绘它。
  模糊用壁纸层自身的 `filter: blur()`，界面表面不加 `backdrop-filter`，避免流式输出时逐帧重新采样背景。
- **未开启时**：不渲染壁纸元素，不设置 html 属性，CSS 规则全部以 `html[data-app-wallpaper]` 为前提。

## 5. 兼容边界

- 透明 token 只在 `[data-desktop-window-frame]` 子树内重声明。挂在 `body` 下的弹层、菜单、Toast 继承原始不透明值。
- `#root` 内的全屏覆盖层 `coding-plan-upgrade-surface` 恢复原始不透明 token。
- 设置页盖住工作区时，工作区本就是 `opacity-0`；插件页的 webview 停放层 `[data-sandbox-page-parking]` 挂在 `body` 下，
  打开设置页且有壁纸时隐藏，避免透过半透明的设置页露出来。
- 壁纸元素自带原始外框底色，`contain` / `center` 留白和带透明通道的图片不会透出桌面（Linux 透明窗口）或系统材质。
- 终端、代码与 Diff 视图使用独立 token（`terminal-bg` 等），不参与透明。
- 透出范围依赖 `bg-background*` 等 Tailwind 工具类读取 `--color-*` 变量（Tailwind v4 默认行为）。

## 6. 验收场景

E2E：`packages/desktop/test/e2e/settings/appearance/desktop-wallpaper.test.ts`

1. 默认无壁纸：`html` 没有 `data-app-wallpaper`，不存在 `[data-testid="app-wallpaper-layer"]`，外框背景不透明。
2. 设置 → 外观 → 选择图片（Main 端 `dialog.showOpenDialog` 回放 fixture PNG）后：
   - 预览缩略图出现，`setting.json` 写入 `desktopWallpaper.fileId`；
   - `html[data-app-wallpaper]` 出现；
   - 外框计算背景的 alpha 小于 1；
   - `zcode-wallpaper://image/<fileId>` 图片加载成功（`naturalWidth > 0`）。
3. 修改界面不透明度为 100% 后外框 alpha 回到 1；修改压暗、模糊后，壁纸层的计算样式随之变化。
4. 重载窗口后壁纸仍在（`html[data-app-wallpaper]` 恢复）。
5. 协议拒绝非法 fileId：`zcode-wallpaper://image/..%2Fsetting.json` 加载失败。
6. 移除壁纸后回到场景 1 的状态。

人工验收（三平台）：深浅主题、GIF 失焦暂停、`contain` 留白、打开设置页时的插件页面、Windows acrylic 与 macOS vibrancy 下的观感。
