# Visualize 源文件的会话展示

## 行为

有效 visualize 引用的 HTML 以及落在当前会话私有 `genUiOutputDirectory`（`.zcode/v2/visualizations/<hash>/`）内的内联可视化源文件属于内置视图产物，不作为用户项目工作区文件变更呈现：
- **CLI 事实源排除**：严格位于当前会话 `genUiOutputDirectory` 内的文件写/改（涵盖原生 `Write`/`Edit` 与 Antigravity `recordFileCheckpoint`）不记入 `currentTurnFileChanges`，也不创建 `RewindScope.Workspace` 的撤销 checkpoint。
  - 纯画图轮次不产生 `fileChanges`，轮尾「N 个文件已更改（含撤销）」面板与输入框上方「N 个文件变更」胶囊天然不显示、零闪烁；
  - 混合修改轮次（同轮既改了项目代码又画了可视化图）仅统计与撤销项目工作区文件，点击「撤销」不会误删或破坏已渲染的可视化 HTML；
  - 绝不按普通目录名 `visualizations` 或 `.html` 扩展名一刀切，仅认 runtime 注入的会话专属 `genUiOutputDirectory`（并经 `realpath` 防符号链接逃逸校验）；用户工作区内的普通 HTML 与代码文件沿用原行为。
- **Antigravity 路径规范化**：`extractDiffFiles` 与 `recordFileCheckpoint` 剥离 Windows 盘符前导斜杠（如 `/C:/Users/...` → `C:/Users/...`），防止非法路径污染变更记录与匹配。
- **UI 历史与引用去重兜底**：对于已经落盘的历史会话，以及正文里通过 `::visualize` 有效引用的非输出目录 HTML：
  - 会话轮尾不再为同一文件显示 HTML 网站预览卡片，也不把它计入轮尾 `ConversationFileSummaryPanel` 与底部悬浮胶囊 `ChangesStatusCapsule` 的文件数、增删行数和展开列表；过滤后没有普通文件时，两处汇总（含撤销按钮与底部胶囊）均隐藏；混合修改时保留普通文件。
  - 识别复用 Gen UI 引用解析器，支持 Unicode、key=value 和 JSON 三种写法。路径按完整路径匹配，兼容 Windows 分隔符、盘符前导斜杠（`/C:/...`）与 Windows 盘符路径大小写归一，不按 basename 或目录名批量隐藏。

## 数据与时序

```text
CLI 写入/外置 checkpoint → 规范化 /C:/... → 判定是否严格位于 genUiOutputDirectory
   ├─ 命中会话私有 Gen UI 目录 ──────────→ 不记 currentTurnFileChanges，不建 Workspace checkpoint
   └─ 普通工作区文件 ───────────────────→ 正常记录 fileChanges / Workspace checkpoint / rewind

历史会话或非输出目录引用（UI 兜底）：
当前轮 assistant 正文 → 既有 Gen UI parser → HTML 源文件路径（含 /C:/... 与 Windows 大小写归一）
                                              ├→ 过滤轮尾预览卡片
CLI fileChanges → 既有详情读取与缓存 → UI 过滤 ┼→ 重算轮尾摘要（ConversationFileSummaryPanel）
                                              └→ 重算底部胶囊（ChangesStatusCapsule）
```

存在有效引用且为历史未排除数据时，折叠态与底部胶囊均按当前投影读取既有 `fileChanges` 详情；读取完成前暂不显示摘要与胶囊，避免先闪现源文件统计再消失。切换 turn、运行态转终态、摘要计数变化或撤销后，仅使用当前请求对应的详情；请求失败保留原摘要与重试读取入口，错误走 UI logger。

桌面和手机 Web 共用 CLI 事实源排除与 UI 过滤规则；手机仍遵守既有 HTML 预览限制，不新增 Gen UI 运行环境。`desktop-continuous` 与 `web-remote-replayable` 的传输、恢复、owner 和队列语义均不改变。远程路径在原 `workspaceIdentity` / `remoteSessionId` 上下文中匹配与读取。

## 验证

| 场景                                              | 断言                                                         |
| ------------------------------------------------- | ------------------------------------------------------------ |
| 纯 visualize 轮（Native + Antigravity）           | CLI 不产生 `fileChanges` 与 Workspace checkpoint，轮尾摘要与底部胶囊均不出现 |
| visualize 与项目源码混合修改                       | 仅统计并展示项目源码变更；撤销仅回滚项目源码，不误删可视化 HTML |
| Antigravity `/C:/...` 路径与历史已落盘会话         | `extractDiffFiles` 归一化路径；历史会话中轮尾摘要与底部胶囊均正确过滤隐藏 |
| 工作区内普通 HTML / 同名 `visualizations/` 目录   | 不被误排除，照常统计、展示与撤销                             |
| 三种引用、代码示例、无效/不完整引用、同名不同目录 | UI 去重只排除有效引用的完整路径                              |
| 异步详情、旧请求晚到、终态/撤销状态变化、读取失败 | 不闪回源文件统计，不使用旧详情；失败保留原入口               |
| 390px / 桌面、深浅主题、手机 compact 模式         | 过滤语义一致，普通文件仍可展开查看                           |

CLI 单测覆盖 `genUiOutputDirectory` 路径归属、Native/Antigravity 变更排除与混合轮保留；`node packages/desktop/scripts/gen-ui-e2e.mjs` 使用真实 Electron、Gen UI 沙箱与文件摘要/胶囊组件验证展示、历史兼容与展开行为。夹具不代表真实 SSH 或手机网络恢复验证。
