# Gen UI 原生可视化、路径根治与按项目共进程沙箱方案

## 1. 背景与目标

当前内置交互视图（Visualize / Gen UI）存在五个已确认痛点：

1. **自动触发弱且仍有“插件壳”**：桌面引导过于保守且必须先调 `Skill` 工具再写文件，模型常退回纯文字；同时插件商店仍展示停用/卸载/下载，`/` 与 `$` 面板仍列出 `visualize`，用户体感像“必须手动触发的外部插件”。
2. **耗时与 Token 消耗高**：首次触发需整包加载 35.8 KB `SKILL.md`（实测 `+7,840` 输入 tokens，并长期拖尾后续每轮对话），且模型易在写完 HTML 后额外执行多轮 Bash/Python 自检（实测快排 553 行耗时 96.3s、10 轮往返、输出 17,759 tokens，其中思考 9,031 tokens、6 次 Bash + 1 次 Edit 占 28.4s）。
3. **路径手抄易错**：模型需把 100+ 字符、含 `.zeno-dev\.zcode` 双隐藏点目录、64 位 SHA-256 与 Windows 反斜杠的绝对路径手抄并 JSON 转义进 `::visualize{"path":"..."}`，一旦漏点（如 `.zcode` → `zcode`）或漏转义 `\\`，即被 Host 校验拒绝或解析为无效卡片，且历史坏消息点击「重试」无法自愈。
4. **生成过程缺乏原生反馈**：写 HTML 期间暴露底层 `Write C:\...\visualizations\...` 工具详情，或静默等待 30–60s 后突兀弹图。
5. **单卡重沙箱资源开销过大**：Gen UI 复用了为第三方 MCP App 设计的 `<webview>` + 独立 `partition`（`gen-ui-<hash(scope+path)>`）+ 双跨源（`shell` + `plugin`）容器，导致**每张卡片独占 1–2 个 Chromium 进程**（~40–100 MB/卡），共用 64 并发槽位与 5 分钟离屏强杀，无法支撑同一会话多卡片及多项目并行（如 8 项目 × 3 会话）场景。

本方案将上述五点合并收口为统一的原生架构，同时补齐被 `oxfmt` 重排破坏的 Gen UI 随包资产 SHA-256 完整性。

---

## 2. 产品规则与关键裁决

### 2.1 纯原生内置能力（无插件壳、无启停开关）

- **原生启用边界**：
  - 桌面呈现面（`presentationSurface === "zcode_desktop"`）下，对**可写主会话**与**普通可写侧边会话**（未开启 `readOnlyVerify` 的 `/side`、`/btw`）原生启用交互视图能力；
  - **不再受**历史 `enabledPlugins["visualize@zcode-plugins-official"]` 或 `suppressedBuiltins` 配置开关控制，设置页**不保留** Visualize 启停开关；
  - 以下入口**不注入**主动交互视图契约与 Gen UI 输出目录（保留静态 Mermaid 能力）：
    - 非协议普通终端入口（TUI、`-p`/`--prompt`、`skills list/inspect`）；
    - 只读核对侧边会话（`selection_side_chat` 且 `readOnlyVerify === true`，见 `apps/zcode-cli/packages/core/src/runtime/helpers/tool-allowlist.ts` 无 `Write/Edit`）；
    - 子代理会话（`taskType` 为 `subagent_child`、`workflow_child`、`nested_workflow_child`）。
- **UI 彻底隐藏官方插件入口**：
  - 插件商店（Public/市场目录、插件管理已安装列表、可恢复内置列表）彻底隐藏 `visualize@zcode-plugins-official`；
  - 输入框 `/` 与 `$` 建议面板彻底隐藏官方 `visualize@zcode-plugins-official` 技能条目；
  - **不误伤**用户或项目自定义的同名 `visualize` 技能及其他内置插件；
  - 底层静态资源包（`apps/zcode-cli/packages/visualize-plugin/skills/visualize/assets/` 与参考文档）作为随包内置资产继续随 Desktop / CLI SEA / Server 远程包分发。

### 2.2 方案 X：克制自动触发 + 静态极简契约 + 参考文档拆瘦

- **克制的三层视觉分工**（原生与 Antigravity 共用同一份静态文本，写入稳定前缀以保护 KV / Prompt Cache，**不**在每轮动态注入关键词 reminder）：
  1. **纯文字 / Markdown 表格**：概念说明、结论、普通数据对比；
  2. **Mermaid（优先用于静态图，0 额外进程）**：架构关系、模块依赖、调用链、状态机、时序图 → 遇到即可主动绘制；
  3. **交互式视图（Visualize，主动按需触发）**：当用户需要**单步演进、参数调优（what-if）、动态模拟、多维数据交互探索、UI/布局方案预览或日程视图**，且可操作界面明显优于纯文字/静态图时，**无需等待用户显式说“画图/可视化”**，主动生成。
- **方案 X 极简内嵌契约（~500–700 tokens）**：
  - 由 Core 单一辅助函数生成，同时注入：
    - 原生会话：`apps/zcode-cli/packages/core/src/context/sections/desktop.ts`（位于环境块的 Desktop 段，静态稳定走 Prompt Cache）；
    - Antigravity 会话：`apps/zcode-cli/packages/bootstrap/src/app/create-app.ts` → `apps/zcode-cli/packages/adapters/src/antigravity/system-prompt-append.ts`（`session/resume` 维持既有持久化 append 复用，不打穿老会话缓存）。
  - 极简契约内直接写明：
    - 三层视觉分工与克制原则；
    - HTML 片段硬规则（无 `<!doctype>/<html>/<head>/<body>`、使用唯一根 ID、兼容暗亮主题变量、响应式适配 320px 窄屏/侧边会话、克制使用 `"mode":"wide"`）；
    - 常用宿主内置样式类速查（`.card`、`.btn`/`.btn-primary`、`.viz-controls`、`.viz-grid`、`.viz-row`、`.nav.nav-pills`、`.table`、`[data-tooltip]`、`data-lucide`）；
    - 写入目标目录与简化引用格式（允许仅写文件名 `::visualize{"path":"<title>.html"}`）；
    - **一次成型与禁无谓自检规则**：简单/中等交互视图直接一次 `Write`（Antigravity 用 `write_to_file`）写完紧凑片段并输出引用，**禁止**常规场景下再起 Bash / Python / Playwright 循环静态校验（仅用户要求导出独立网页或排查实际报错时才调用脚本）；
    - **按需参考索引**：指向本机已打包的专题参考文件目录，仅在绘制复杂 **D3 多系列图 / 地理地图 / UI Mockup + Tweak / `<viz-calendar>` 日历 / `window.zcode` 状态与追问 API** 时按需用 `Read` / `read_file` 读取对应单份子文档。
- **参考文档拆分瘦身**（位于 `apps/zcode-cli/packages/visualize-plugin/skills/visualize/`）：
  - 原 35.8 KB `SKILL.md` 拆瘦为核心概要（~1.5k–2k tokens）+ 专题子文档：
    - `references/charts.md`（D3 统计图、多子图、hover 联动、密度网格等）
    - `references/maps.md`（`d3-geo`、TopoJSON 底图规范）
    - `references/mockups.md`（UI 原型规则、Contained/Full-page、联动现有 `tweak.md`）
    - 保留现有 `tweak.md`、`widgets/calendar.md`、`references/api.md`、`references/styles.md`；
  - 同步更新 Desktop / CLI SEA / Server 资产打包清单（`official-plugin-definitions.ts`、`sea-official-plugin-assets.mjs`、`prepare-agent-node-bundle.mjs`、`zcodeAgentOfficialPluginAssets.ts`）以包含新增专题文件。
- **兼容性约束**：
  - **模型切换**：同一会话内 Native ↔ Native、Native ↔ Antigravity 切换共享同一 `genUiOutputDirectory` 与同一契约语义，历史图可直接展示与继续编辑；
  - **侧边会话**：普通可写 `selection-side-chat` 与 Fork 分屏均支持，且极简契约强调窄屏自适应；`readOnlyVerify` 只读侧边会话、Subagent 与 Workflow Actor 不注入主动绘图契约；
  - **不拆独立绘图模型**：保持主模型直画，充分利用主会话上下文与 Prompt Cache。

### 2.3 路径错误三层根治（兼容 Fork / 远端 / 去重 / 历史坏消息）

1. **注入路径正斜杠化（防 Windows JSON 转义错）**：
   - 在环境公告（`env-info.ts`）、Intent 提醒（`runtime-reminders.ts`）与 Antigravity host prompt（`system-prompt-append.ts`）中向模型展示 `genUiOutputDirectory` 时，Windows 路径统一规范为正斜杠 `C:/Users/.../.zcode/v2/visualizations/<hash>`（不改变文件权限校验与磁盘操作规范化）。
2. **协议与 CLI/Runtime 落盘前原地展开（治本）**：
   - 模型在最终回复中可写相对文件名 `::visualize{"path":"quicksort-steps.html"}`（也继续兼容绝对路径与历史格式）；
   - **唯一规范化所有者**：CLI / Runtime 在本轮 assistant 文本落盘与最终事件收敛前（同时覆盖原生 `turn-loop` 与 Antigravity `external-turn` 两条出口），识别非代码区内的 `::visualize{...}` 引用：
     - 若 `path` 是合法相对文件名（`^[a-z0-9]+(?:-[a-z0-9]+)*\.html$`），且 `<genUiOutputDirectory>/<path>` 在当前执行端存在为普通文件，原地替换为规范绝对路径；
     - 若 `path` 是绝对路径但不在 `genUiOutputDirectory` 内（如漏了 `.zcode` 的点），提取合法 basename 后若 `<genUiOutputDirectory>/<basename>` 存在为普通文件，原地修正为规范绝对路径；
     - 同步处理因 Windows 单反斜杠导致的 JSON 轻度转义错误（仅限 `::visualize{...}` 指令内部且目标文件命中本会话目录时修正）。
   - **关键收益**：持久化到 `db.sqlite` 与流向 Renderer 的最终正文仍是**标准绝对路径**，完整保留：
     - Fork 子会话直接读取父会话 HTML（不需改写历史或复制文件）；
     - SSH / WSL / Docker 远端绝对路径语义；
     - `ConversationFileSummaryPanel` 与 `assistantPreviewCards` 的 `matchesGenUiSourcePath` 全路径去重；
     - `widgetState` 键 `[scopeKey, path]` 不变。
3. **执行端 Host `readGenUiDocument` 保守兜底（救活历史坏消息与防漏网）**：
   - 修改 `packages/services/src/gen-ui/adapters/files.ts` 的 `readGenUiDocument(raw, outputRoot)`：
     - 当 `input.path` 落在 `outputRoot` 之外时，**绝不放宽 `outputRoot` 安全边界**；
     - 依次在 `outputRoot` 内查找候选文件（文件名已通过 `genUiPathSchema` 严格限定为 `^[a-z0-9]+(?:-[a-z0-9]+)*\.html$`）：
       1. 当前会话目录：`join(getGenUiOutputDirectory(outputRoot, input), basename)`；
       2. Fork 兼容目录：若原路径倒数第二段为合法 64 位小写 hex（`^[0-9a-f]{64}$`），查 `join(root, hashSegment, basename)`；
     - 候选存在时继续执行完整原有安全链路（`realpath`、逐级 `lstat` 禁符号链接、`O_NOFOLLOW`、`dev/ino` 核对、≤5 MB、UTF-8、`assertGenUiFragment`），并返回 `{ path: canonicalFile, html }`；
     - `packages/ui/src/gen-ui/adapters/page.ts` 已在读取后以 `document.path` 更新 `stateTarget.path`，因此后续状态保存与 Tweak 回写自动对齐规范路径；历史报错卡片点击「重试」即可恢复。

```text
模型输出 ::visualize{"path":"demo.html"} 或拼错前缀的绝对路径
   │
   ▼
[CLI / Runtime 出口：turn-loop & external-turn]
   ├─ 校验本会话 genUiOutputDirectory/<basename> 存在 → 原地规范化为绝对路径落盘并下发
   └─ 未命中 → 保持原文（不猜测工作区其他文件）
   │
   ▼
[Renderer GenUiMessageResponse → gen-ui.readDocument (执行端 Host)]
   ├─ 命中 outputRoot 内文件 → 逐级防符号链接 + 大小 + fragment 校验 → 返回 { path, html }
   └─ 路径在 outputRoot 外（历史坏消息/异常）→ 保守查 sessionDir/<basename> 或 outputRoot/<hash64>/<basename>
        ├─ 命中 → 走完同一安全校验 → 返回规范 document.path（不越出 outputRoot）
        └─ 未命中 → 报错 Gen UI file is outside the host output directory
```

### 2.4 生成过程原生加载态替换

- **适用范围**：对话时间线中的工具调用渲染层（覆盖原生 `Write` / `Edit` 与 Antigravity 归一后的写文件工具调用）。
- **识别条件（纯展示投影，不改协议与持久化）**：
  - 工具目标文件路径位于 Gen UI 可视化输出路径下（匹配 `.../visualizations/<64位hex>/<lowercase-hyphen>.html`）且操作为写入/更新 HTML 片段。
- **展示规则（遵循 `DESIGN.md`，使用 `text-ui-*` 与语义 token）**：
  - **执行中（running/pending）**：折叠底层文件路径与 diff 细节，显示安静的原生状态行（如带轻量微动效的「正在绘制交互视图…」及可选友好标题）；
  - **成功后（completed）**：
    - 当本轮已渲染对应的 `GenUiCard` 时，保持极简静默（不展开源码与本地路径；如需排错可折叠展开或在错误态展示）；
    - 若写入失败/被拒绝/被取消：回退显示明确错误态，不掩盖真实失败原因。
  - **移动端 / Web 远控**：无 Gen UI 沙箱时沿用既有降级提示，不破坏既有文件摘要去重（`docs/specs/gen-ui-file-summary.md`）。

### 2.5 Gen UI 按项目（含 Worktree）共进程跨源沙箱 `<iframe>`

> **Electron 44 实测依据（Windows 本机已验证）**：
>
> - `<iframe sandbox="allow-scripts">` 指向 `zcode-gen-ui://g-<groupHash>/instance/<id>/index.html`：
>   - 同组 10 张卡片合并至 **1 个独立沙箱渲染进程**（130 MB；对比同条件下 2 张卡 124 MB，单卡增量 ~1–5 MB）；12 张卡总加载 215 ms；
>   - 主窗口独立进程、`origin === "null"`、`canAccessParent === false`、`canAccessSibling === false`、`canUseLocalStorage === false`、`hasRequire === false`、`hasProcess === false`；
>   - `MessagePort` 直连与 `Element.prototype.moveBefore` 原子迁移均通过（`statePreserved: true`），内联 ↔ 全屏预览零重载。

#### 2.5.1 与第三方 MCP App 的边界拆离

- **第三方 MCP App** 与 **Extension View** 继续沿用既有 `pluginSandbox` `<webview>` 沙箱与 `64` 配额，**不做改动**。
- **Gen UI** 使用独立的轻量共进程跨源 `<iframe>` 通道（`zcode-gen-ui://` 协议，在 `packages/desktop/src/main/index.ts` 与 `zcode-media`、`zcode-sandbox` 同一次 `registerSchemesAsPrivileged` 调用中注册，带 `standard: true, secure: true, supportFetchAPI: true, corsEnabled: true`）。

#### 2.5.2 按项目（含受管 Worktree）分组规则与状态所有者

遵循 `.agents/skills/session-management/SKILL.md` 不变量（**CLI 不感知项目**，`projectId` 归属仅用于桌面 UI/沙箱承载分组，不改变 CLI 路径或 `widgetState` 键）：

- **分组键 `processGroupKey`（在 Renderer 侧计算，传入沙箱注册）**：
  - 若当前会话在任务组织态中归属某个虚拟项目（`task.projectId != null`）：`project:${task.hostId}:${task.projectId}`（同一项目下的主目录会话与所有受管 worktree 会话共享同一 `projectId`，自然落入同一沙箱进程）；
  - 若当前会话为未归类自由/默认工作区任务（`task.projectId == null`，例如 `draft-<uuid>` 临时目录）：**统一收口到按主机隔离的共享组 `unassigned:${hostId}`**（本地为 `unassigned:local`，远端按 `remoteHostIdFromWorkspaceIdentity` 区分），使所有无项目临时对话共用 **1 个**沙箱进程、最多只占 **1 个**常驻名额，绝不挤占主力项目的 `genUiMaxRetainedProjects` 配额（仅当 `projectService` 不可用或查询失败时才回退 `workspace:${workspaceIdentity?.trim() || workspacePath}`）；
  - Main 进程对 `processGroupKey` 做 SHA-256 截断（32 位 hex）派生沙箱 host：`zcode-gen-ui://g-<hash32>/instance/<sandboxId>/index.html`。
- **单向所有权划分**：
  - **Renderer `GenUiProjectPool`（唯一生命周期所有者，位于 `packages/ui/src/gen-ui/`）**：管理窗口级按 `processGroupKey` 聚合的活跃带图项目组、LRU 顺序、4 小时过夜计时器、会话删除清理与配置上限同步；
  - **Main `GenUiIframeHost`（唯一内容与安全所有者，位于 `packages/desktop/src/main/pluginSandbox/` 或独立子模块）**：管理 `sandboxId` 注册表、`zcode-gen-ui://` 协议响应、CSP、导航拦截、服务端本地 vendor URL 改写、主窗口区域截图（`copyImage`）与用户手势校验；
  - **Host `IGenUiService`（唯一文件与状态所有者，不变）**：继续负责 `readDocument`、`getState`/`setState`/`listState`（键仍为 `[workspaceKey, sessionId, path]`）与 `prepareSandbox`。

#### 2.5.3 安全模型与运行时适配

- **隔离属性**：每张卡片渲染为 `<iframe sandbox="allow-scripts">`（**不授予** `allow-same-origin`、`allow-top-navigation`、`allow-popups`、`allow-forms`、`allow-downloads`）。
- **CSP 与导航护栏**：
  - HTTP 响应头强制 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`；
  - `Content-Security-Policy`：`default-src 'none'; script-src 'unsafe-inline' zcode-gen-ui://g-<hash32> <GEN_UI_STATIC_DOMAINS>; style-src 'unsafe-inline' <GEN_UI_STATIC_DOMAINS>; img-src data: blob: <GEN_UI_STATIC_DOMAINS>; font-src data: <GEN_UI_STATIC_DOMAINS>; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors <hostOrigin>`；
  - Main 进程在 `ownerWebContents` 上通过 `will-frame-navigate` 拦截来自 `zcode-gen-ui://` 子 frame 的任意跨文档导航（拒绝跳出沙箱），`setWindowOpenHandler` 拒绝弹窗。
- **离线 Vendor 注入（不再依赖独立 partition `webRequest`）**：
  - Main 进程在响应 `zcode-gen-ui://g-<hash32>/instance/<sandboxId>/index.html` 时，按 `vendor/manifest.json` 精确匹配 `<script src="https://...">`（D3 7.9.0、Lucide 1.17.0、Floating UI Core/DOM），**在服务端直接改写为同源本地路径** `zcode-gen-ui://g-<hash32>/instance/<sandboxId>/__zcode__/vendor/<file>`，并附加 `Access-Control-Allow-Origin: *` 供不透明源脚本加载；
  - `visualize.css`、`gen-ui.js`、`visualize.html` 与按需 `calendar.js` 注入顺序保持与现行契约完全一致。
- **通信与无重载迁移**：
  - 移除中间 `plugin-sandbox.html` 双层 relay；Renderer 创建 `MessageChannel`，监听 iframe 发出的带一次性 `handshakeToken` 的就绪消息（校验 `event.source === iframe.contentWindow`），随后将 `port2` 经 `iframe.contentWindow.postMessage(..., "*", [port2])` 交给 `gen-ui.js`，`port1` 接现有 `AppBridge`；
  - 内联卡片 ↔ 放大预览弹窗切换、切会话停放（parking）与切回，全部使用原生 `moveBefore` 原子迁移容器节点，保持 DOM 与 JS 运行态零重载。
- **`copyImage` 与用户手势校验适配**：
  - `copyImage`：Renderer 计算当前可见 iframe 的 viewport 边界（扣 5px paint gutter）发给 Main；Main 校验 `sender === ownerWebContents`、对应 `sandboxId` 有效且边界合法后，对 `ownerWebContents.capturePage(rect)` 截图并写入剪贴板（行为与既有 `CONTRACT.md` 一致）；
  - `consumeUserGesture`：Main 在 `ownerWebContents` 监听真实 `input-event`（`mouseDown`/`keyDown`/`rawKeyDown`），若事件发生于 5 秒有效窗口内（且对鼠标事件坐标命中或焦点在目标 iframe 区域内）则放行一次性手势 token；未命中手势时，`sendFollowUpMessage` 继续走现有确认弹窗兜底，`openExternal` 拒绝打开。

#### 2.5.4 按项目回收策略、组内防堆积上限与归档释放

- **同项目共进程 + 组内停放上限（16 张）**：
  - 同一项目下（含其所有受管 worktree、主会话、侧边会话、分屏）及统一收口后的无项目组 `unassigned:${hostId}` 各自共用 1 个沙箱进程；滚动出视口或切会话时优先停放 iframe（不按 5 分钟定时器销毁），保证近期来回切换 **0ms 瞬显**；
  - 为防止单个长期活跃的项目组或默认无项目组持续堆积大量历史会话的后台 `<iframe>`，`GenUiProjectPool` 对**每个活跃组内的不可见停放卡片**设置硬上限 `GEN_UI_MAX_PARKED_CARDS_PER_GROUP = 16`（可注入覆盖便于测试）：
    - 仅统计当前组内不可见（`visible === false`）的活卡片；**当前屏幕可见卡片与 `busy` 卡片永不淘汰**；
    - 当组内不可见停放卡片超过 16 张时（在开新卡 `activate`、旧卡切隐 `setVisible(false)`、后台卡忙完 `settled` 时触发），按单卡最久未见顺序（`memberLastUsedAt` LRU）逐张释放最旧的不可见非 busy 卡片（销毁其 `<iframe>` 与 Main 注册，归零该卡 CPU 与堆内存，保留高度骨架与磁盘 HTML/`widgetState`；下次切回时 ~100–200ms 自动重建），不影响同组进程和其他近期卡片。
- **跨项目常驻上限（设置可调，默认 8）**：
  - 新增本机桌面设置项 `genUiMaxRetainedProjects`：
    - Schema：`packages/shared/src/validationAppSettings.ts` 中 `z.number().int().min(1).max(32).catch(8).default(8)`（update schema 为可选 `z.number().int().min(1).max(32)`），同步加入 `packages/shared/src/protocol.ts`；向前兼容旧版本 `setting.json`；
    - UI 入口：放于设置页「系统设置（`general`）」中（读写 base host 本机设置，参考 `FileTreeHtmlOpenSetting.tsx`，提供 1–32 数值/步进输入与清晰说明「交互视图常驻项目数上限，默认 8；同一项目及 worktree 共用 1 个渲染进程」），支持全部 10 套 locale；
    - 仅统计**实际挂载过 Gen UI 卡片的活跃项目组**（纯文字/纯代码项目不占名额；所有无项目临时目录合计最多占 1 个名额）。
  - **超出上限淘汰（LRU）**：当活跃带图项目数超过 `genUiMaxRetainedProjects`（含打开新带图项目，或用户在设置里调小上限后），按最久未可见顺序整组 `suspend` 后台项目（移除该项目组全部 `<iframe>` 与 Main 注册 → Chromium 立刻销毁该沙箱进程释放 ~125 MB）：
    - 当前屏幕可见项目（含主窗格、分屏、展开中的侧边会话）与 `busy` 项目**永不淘汰**。
- **过夜级后台闲置释放（4 小时）**：
  - 仅当整个项目组**没有任何可见卡片**时启动 4 小时（`4 * 60 * 60 * 1000 ms`）计时器；
  - 4 小时内切回该项目任一会话/worktree，立刻取消计时器并 **0ms 瞬显**；
  - 满 4 小时仍不可见且非 `busy`，整组释放该项目沙箱进程（保留卡片高度、磁盘 HTML 与 `widgetState`）；再次切回时自动按当前视口重建（实测 ~100–200ms）。
- **立即释放（删除 & 归档）**：
  - **删除会话（`task_deleted`）**：立刻销毁该会话名下卡片并移出 `pages`；若所属项目组已无任何存活卡片，立刻释放该项目组与进程；_注：不直接删除磁盘上的 `visualizations/<hash>` 目录，避免破坏 fork 继承该路径的子会话_；
  - **归档会话（`task_archived`）**：
    - 后台会话被归档（含手动归档与自动归档）且当前无可见挂载锚点时，立刻销毁其内存 `<iframe>` 并退出 `GenUiProjectPool`（若所属项目组已无存活卡片，进程同步退出）；
    - 若归档瞬间会话卡片仍在屏幕上可见，则标记为归档待释放，等视图切离卸载锚点后立刻释放，避免画面闪烁；
    - 归档释放**绝不删除**磁盘 `.html` 与 `widgetState`，日后重新打开该归档会话时自动重建渲染；
  - 窗口关闭或崩溃时由 `disposeOwner` 全量释放；
  - 单卡或项目沙箱崩溃/无响应时，点「重试」可重建当前项目组/卡片。

```text
[用户打开项目 P 内会话 S 的 Gen UI 卡片]
   │
   ▼
[Renderer GenUiProjectPool]
   ├─ 查 processGroupKey (project:<host>:<projectId> 优先，worktree 同项目同键；无项目统一归入 unassigned:<host>)
   ├─ 命中已存活项目组 → 取消 4h 定时器 → 同进程建/迁 <iframe sandbox="allow-scripts"> (0ms~20ms)
   │                   └─ 若组内不可见停放卡 > 16 张 → 组内 LRU 释放最久未见的不可见非 busy 单卡
   └─ 新建项目组 → 若存活项目组数 > genUiMaxRetainedProjects(默认8)
                    └─ LRU 整组释放最久未碰、不可见且非 busy 的后台项目组（进程立即退出）
   │
   ▼
[切走整个项目 P（P 内所有卡片不可见） / 归档或删除会话]
   ├─ 删除(task_deleted) / 归档(task_archived) → 立刻释放该会话内存 iframe（组空则进程立即退出；保留磁盘 HTML）
   ├─ 仅切走项目 → 停放 iframe（不销毁进程），启动 4 小时过夜计时器
   ├─ 4 小时内切回 P 任意会话/worktree → 取消计时器 + moveBefore 原子迁回（0ms 瞬显）
   └─ 满 4 小时仍不可见且非 busy → 整组移除 P 全部 iframe + dispose 注册 → 进程退出释放内存
```

### 2.6 随包资源 SHA-256 完整性修复（前置清理）

提交 `2a3c2e20`（全仓 `oxfmt`）误格式化了 8 个受 SHA-256 清单锁定的运行时与离线依赖文件，导致 `packages/desktop/scripts/gen-ui-runtime-assets.test.ts` 与 `copyGenUiRuntimeAssets` 哈希校验失败：

- `apps/zcode-cli/packages/visualize-plugin/skills/visualize/assets/visualize.css`
- `apps/zcode-cli/packages/visualize-plugin/skills/visualize/assets/visualize.html`
- `apps/zcode-cli/packages/visualize-plugin/skills/visualize/assets/calendar.js`
- `apps/zcode-cli/packages/visualize-plugin/skills/visualize/assets/vendor/d3-7.9.0.min.js`
- `apps/zcode-cli/packages/visualize-plugin/skills/visualize/assets/vendor/floating-ui-core-1.7.3.min.js`
- `apps/zcode-cli/packages/visualize-plugin/skills/visualize/assets/vendor/floating-ui-dom-1.7.4.min.js`
- `apps/zcode-cli/packages/visualize-plugin/skills/visualize/assets/vendor/lucide-1.17.0.js`
- `packages/desktop/src/renderer/src/plugin-sandbox/genUiTweakRuntime.js`

实施第一步应将上述 8 个文件从 `2a3c2e20~1` 恢复原字节（并在 `.oxfmtrc*` 或格式化排除规则中排除 `visualize-plugin/skills/visualize/assets/**` 与 `genUiTweakRuntime.js`，防止后续再次被格式化漂移）。

---

### 2.7 写入即静态体检、Native+Build 免审、实验区/Gen UI 纯文件 Bash 免审与有界运行时自动修复

为消除模型写完可视化 HTML 后惯性调 `Bash` 自检（以及在实验区/Gen UI 做纯文件操作）引发的授权弹窗，同时守住「不放宽任意脚本执行边界」与「零 UI 噪音」原则，建立四项配套机制：

1. **写入即静态体检 + 提示词收口（原生 `Write` / `Edit`）**
   - 当原生 `Write` / `Edit` 写入会话 `genUiOutputDirectory` 内的 `.html` 文件时，CLI Core 在落盘后执行 **< 2ms、零代码执行** 的纯静态校验（`validateGenUiHtmlFragment`）：
     - HTML 片段契约与大小（≤ 1 MB、排除注释/`<template>`/`<script>`/`<style>` 后不含 `<!doctype>`/`<html>`/`<head>`/`<body>`、无未闭合 `<script>`）；
     - 经典内联 `<script>` 的 V8 语法编译校验（`new vm.Script(code)`，仅解析语法绝不执行代码，报告具体 HTML 行号的 `SyntaxError`；跳过 `type="module"` 与非 JS 脚本块）；
     - 保守静态 DOM `id` 核对（核对字面量 `document.getElementById('...')` 是否存在对应 `id`，对文件内存在动态前缀拼接的 `id` 豁免以保证零误报）；
     - 外链 `<script src>` / `<link href>` 对照 `GEN_UI_STATIC_DOMAINS` CSP 白名单告警。
   - 校验结果通过 `WriteOutput` / `EditOutput` 的可选字段 `genUiValidation` 附在 `formatWriteModelContent` / `formatEditModelContent` 末尾，并同步更新 `desktop.ts` 与 `SKILL.md`：
     - **禁止写会过时的环境假设**（绝不写“本机无 Playwright”）；只陈述恒成立的架构事实——桌面宿主直接在隔离沙箱渲染该视图，常规内联视图无需无头浏览器/Playwright 截图验证；
     - 明确告知 `node`/`python` 等脚本解释器在 Intent 模式下**不属于**只读命令，会弹确认框打断用户，静态体检已通过时直接输出 `::visualize{"path":"<basename>"}` 即可。

2. **Native + Build 下 `gen_ui` 写入免审批**
   - 在 `PermissionService.checkPermission`（位于 `readOnlyVerify`/`disallowedTools`/`project deny`/`project ask`/`checkIntentMode` 之后、`checkBuildMode` 之前）与 `evaluateExternalPermission` 的 Native 分支中，对目标全部落在会话 `genUiOutputDirectory` 内的文件写/改/删直接放行（`ruleId: "tool.genUiWrite.preapproved"`），仍严格受 `realpath` 防逃逸与 `runtimeScope !== "subagent"` 约束。

3. **Intent 下 `Bash` / PowerShell 纯文件操作命中 `gen-ui` 或 `experiments` 免审批（fail-closed）**
   - 新增纯确定性判定 `classifyIntentAllowedSandboxShellCommand`（复用 `plan-mode-policy.ts` 同源 `realpath` 防逃逸检查与 `experiments` 必须在工作区之外的不变量），接入原生 `PermissionService.checkIntentMode` 与外部 `evaluateExternalPermission`：
     - **POSIX Bash**（复用 `analyzeBashCommand` + `isBashCommandPermissionSafe`，禁止任何解析错误、背景执行、子 shell、`$()`/反引号命令替换、变量展开、brace 展开、动态重定向、目录切换 `cd`/`pushd`/`popd`、环境变量前置赋值、目标未引号通配符）：
       - 允许由确定性只读命令与受控纯文件命令（`mkdir`/`touch`/`rm`/`rmdir`/`cp`/`mv`/`tee`）及安全输出重定向（`>`/`>>`/`>|`/`&>`/`&>>`，目标在允许根目录内或 `/dev/null`）组成的复合命令；
       - 所有写/改/删目标经 `realpath` 证明 100% 落在 `genUiOutputDirectory` 或 `experimentsDirectory` 内（仅 `mkdir` 允许创建根目录本身，其余操作均须严格位于根目录内部，`mv` 源与目标均须在根目录内）；
     - **Windows PowerShell**（复用 `tokenizePowerShellCommand`，禁止任何禁用字符、动态展开、未闭合引号、括号子表达式、通配符、调用符 `&`）：
       - 允许确定性只读管道段与受控纯文件 cmdlet（`New-Item`/`ni`/`mkdir`/`md`、`Set-Content`/`sc`、`Add-Content`/`ac`、`Out-File`、`Remove-Item`/`ri`/`del`/`erase`/`rd`/`rmdir`/`rm`、`Copy-Item`/`cpi`/`cp`、`Move-Item`/`mi`/`mv`），全部写/改/删路径参数经 `realpath` 证明落在 `genUiOutputDirectory` 或 `experimentsDirectory` 内；
     - 命中返回 `allow`（`ruleId: "mode.intent.genUiShellWrite"` 或 `"mode.intent.experimentShellWrite"`）；
     - `node`/`python`/`sh`/`pwsh` 等任意脚本解释器、或任何越界/无法静态证明的命令一律 fail-closed，继续走既有三选项确认窗（仍保留复杂算法需要时由用户手动批准的能力，且不引入概率型 Decider 越权放行）。

4. **iframe 运行时报错捕获 + 五道硬闸门有界自动修复（方案 C，无弹窗/无报错条/无警示图标）**
   - **Guest 侧（`packages/desktop/src/renderer/src/plugin-sandbox/genUi.ts`）**：在 `<head>` 同步阶段立即注册 `window.addEventListener("error")` 与 `window.addEventListener("unhandledrejection")`，捕获同步初始化及后续异常（去重、单条 ≤ 400 字符、单页最多上报 3 条；握手前暂存，就绪后经现有 `GEN_UI_PRESENTATION_METHOD` 可选字段 `runtimeError` 上报宿主；不赋予 guest 新权限）。
   - **Host 侧（`packages/ui/src/gen-ui/app/autoFix.ts` + `adapters/page.ts` + `components/GenUiMessageResponse.tsx` + `plugin-ui`）**：
     - `GenUiPageSnapshot` 新增只读观测字段 `runtimeErrors: readonly string[]`；`GenUiCard` **不渲染**任何报错横幅、弹窗或警示图标；
     - 自动修复由纯应用层控制器 `GenUiAutoFixCoordinator` 统一把关 **5 道硬闸门 + 300ms 合并防抖**：
       1. **新鲜度闸门**：仅当消息在本轮实时流式完成（`GenUiMessageResponse` 观察到 `completed: false → true` 跃迁，历史会话/切会话/重载/4h 回收重建/Fork 一律 `allowAutoFix = false`）且报错发生在 `phase === "ready"` 后 **3 秒初始加载窗口内**；
       2. **终身最多 1 次**：窗口级 LRU 幂等集合按 `[scopeKey, canonicalPath]` 记账（修完后新消息仍指向同一路径绝不再触发第 2 次，杜绝死循环）；
       3. **会话严格空闲**：经 `PluginUiSessionActions.canAutoFixGenUi()` 查权威 `ConversationProjectionStore`——必须 `status === "live"`、`optimisticCommands` 为空、`phase === "completedSuccess"`、`activeWorks` 为空、`pendingInteractions` 为空、`pendingCommands` 为空、`queue.items` 为空，绝不打断或抢占用户操作与挂起审批；
       4. **不可信数据围栏**：报错清理闭合标签、单行截断 ≤ 200 字符、最多 3 条，包裹在 `<untrusted_gen_ui_runtime_error>` 内，明确限定仅用 `Edit` 修复该 `.html` 文件并重新输出 `::visualize`，不运行 Bash/Playwright；
       5. **跨窗格幂等 + 300ms 合并防抖**：同加载波次多条错合并为 1 条 `followUp(..., hostGesture: true)`，分屏多挂载点共享同一窗口级锁定键不双发。

```text
[Write/Edit 落盘 gen-ui/*.html] ──▶ 零执行静态体检 (vm.Script + 契约 + DOM ID + CSP) ──▶ 直接附于工具返回值
[Intent 下 Bash/PowerShell 写 gen-ui/experiments]
   ├─ 纯文件/目录操作且全目标 realpath 落在允许目录内 ──▶ 直接 allow（0 弹窗，fail-closed）
   └─ 脚本解释器 (node/python) 或越界命令 ──▶ 照常走三选项确认窗（绝不越权放行）
[iframe 首次加载期 (≤3s) 抛出 JS 异常]
   ──▶ genUi.ts (≤3 条去重) ──▶ GEN_UI_PRESENTATION_METHOD.runtimeError
   ──▶ 300ms 防抖 + 5 道硬闸门全部通过 ──▶ 静默发起最多 1 次 fenced followUp 修复（无多余 UI 提示条/按钮）
```

5. **内置免审批真沙箱预检工具（档位二：原生 `InspectGenUi` + Antigravity `zcode_inspect_gen_ui`）**
   - **定位与价值**：替代盲写与不安全的 Bash 自检；模型在向用户输出 `::visualize` 之前，可在同一轮内调用只读免审批工具在真实 Chromium 沙箱中渲染该 HTML 片段，获取**真实 JS 运行时错 + DOM/CSS 健康体检 +（支持视觉的模型自动附带）渲染截图**，当场用 `Edit` 修好再交付成品。
   - **主题配色修复（宿主根因）**：`packages/ui/src/gen-ui/adapters/theme.ts` 不再把 Zai 主题单色 `--color-brand` 透传到 `--color-text-info`（避免覆盖 `visualize.css` 中 `--viz-series-1` 导致暗色主题下默认主色沦为灰白色），让 `--viz-series-1` 回归 `visualize.css` 校准的 `light-dark(rgb(51 156 255), rgb(131 195 255))` 蓝色系（不影响第三方 MCP App 标准样式映射，不改 SHA-256 锁定资产）。
   - **静态体检补充**：`validateGenUiHtmlFragment` 增加未定义无回退 CSS 自定义属性（`var(--xxx)`）静态检测。
   - **双向协议与唯一所有者**（复用现有 `interaction/browserExecute` 同构 5 跳通道）：
     - 协议定义：`packages/shared/src/gen-ui/inspectProtocol.ts` + `packages/shared/src/zcode-protocol/index.ts`（`interaction/genUiInspect`）+ `packages/shared/src/channels.ts`/`validation.ts`（`HostResponseTypes.GenUiInspectRequest` / `HostMessageTypes.GenUiInspectResult`）；
     - 唯一渲染执行所有者：Electron Main `packages/desktop/src/main/pluginSandbox/genUiInspector.ts`，维护单个惰性创建的离屏隐藏 `BrowserWindow`（`show: false`, `offscreen: true`, `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`），串行排队执行、闲置 90s 自动销毁（0 常驻进程与内存）；复用 `genUiIframeHost` 同一份 `visualize.css`/`visualize.html`/`calendar.js`/离线 `vendor` 与 `zcode-gen-ui://` 严苛 CSP（`default-src 'none'; connect-src 'none'; frame-ancestors 'none'`）；
     - **真实 DOM/CSS 体检与只读交互冒烟探针**：
       - **默认视口宽度对齐桌面主栏（`960px`）**：`GEN_UI_INSPECT_DEFAULT_WIDTH` 设为 `960`（允许 `320–1400` 显式传参；各层错误回退统一复用该常量而非硬编码 `720`），避免默认落入常见 `@media (max-width: 760px)` 窄屏单栏断点而漏看桌面宽屏双栏排版缺陷；
       - 执行顺序严格保证：**① 初始 DOM/CSS 体检 → ② 截取干净初始态 JPEG 截图（宽 ≤ 960px，`includeScreenshot !== false` 时） → ③ 交互冒烟探针（约 80–120ms） → ④ 卸载至 `about:blank`**，绝不污染首屏截图；
       - 初始体检输出：`viewportWidth` / `contentWidth` / `contentHeight` / `horizontalOverflowPx`、`runtimeErrors`（同步+加载期）、`undefinedCssVars`（从真实 DOM/CSSOM 检查空计算值变量）、`invisibleVisualElements`（透明无边框无文案的可视色块）、`zeroSizeMediaCount`（0 尺寸 SVG/Canvas）、`layoutIssues`（顶/左右裁切、横向溢出、短标签异常折行、以及**多列 Grid 高度严重失衡/大面积空洞**——当 `display: grid` 且实测 ≥2 列、同一行内可见列高度差 > 180px 且短列高度 < 长列 65% 时告警提示调整布局）；
       - **只读交互冒烟探针**（可选增量协议字段 `interactionProbe?: { testedControls: number; errors: string[]; postOverflowPx: number }`，在已冻结空桩 `window.zcode` 与 `will-navigate` 拦截的离屏沙箱内执行，无副作用）：自动选取页面中最多 4 个可见且未禁用的交互控件（最多 2 个 `<button>`、1 个 `<select>`、1 个 `<input type="range" | "checkbox">`，跳过 `<a href>` 链接与禁用项），触发点击/切换并等待 `rAF + ~50ms`，收集交互新抛出的同步/异步 JS 异常及交互后新增的横向溢出（高于初始值与 2px 阈值时告警）；工具报告明确打印 `Interaction smoke probe: tested N control(s) — OK` 或具体报错，并把探针报错纳入硬缺陷判定。
     - **双引擎暴露与权限边界**：
       - **原生模型**：内置只读工具 `InspectGenUi`（`readOnly: true`, `needsApproval: false`, `sideEffectScope: "none"`），仅在桌面可写会话且有 `genUiOutputDirectory` 与 `genUiInspectPort` 时注册；纯文本模型（`supportsImage === false`）自动跳过截图仅返回结构化体检文本，视觉模型返回 `[text, image]`；
       - **Antigravity 主模型**：挂载于 `zcode-host` eager MCP server 的 `zcode_inspect_gen_ui`，纳入 `ZCODE_HOST_SAFE_TOOL_NAMES` 与 `isZcodeHostImmediateAcpAllow` 实现 ACP 0 弹窗直通，返回标准 MCP `[text, image]` 内容块；
     - **路径隔离、档位一提速与条件式收敛（不压功能丰富度、不硬卡 2 次死限）**：
       - 仅允许读取当前会话 `genUiOutputDirectory` 内的 `.html`（支持相对文件名或目录内绝对路径，经 `realpath` 防逃逸与 ≤ 1 MB 校验，绝不读取工作区或外部文件）；
       - **保留首稿完整度（档位一）**：不人为压低首稿行数/体积上限（仍维持 1 MB 硬上限），允许模型一次写出功能完整的交互视图；提速聚焦消除纯浪费往返：
         1. **内联样式速查免探索**：在 `desktop.ts` 与 `SKILL.md` 内联宿主常用 CSS 令牌与类名速查表，明确禁止写前执行 `ls`/`find`/`grep`/`Read visualize.css` 或探测可视化目录；并明确提醒自定义多行代码/伪代码行请用 `<span>` 或包裹 `<pre>`，不要直接用裸 `<code>`（避免触发 `visualize.css` 的 `code:not(pre code)` 行内药丸背景样式）；
         2. **静默 `Edit` 反馈**：仅 `Write` 首次写入通过静态检查后提示调用 `InspectGenUi`；`Edit` 通过静态检查后仅返回简短确认，不再每次小改反复催促重检；
         3. **按健康状态条件式收敛（严禁零碎串行 `Edit`）**：按 `[sessionId, turnId, path]` 记录预检次数（底层仅设防死循环安全熔断顶如 5 次，正常绝不卡人）：
            - 存在任何**硬缺陷**（静态校验错误 / `runtimeErrors` / `interactionProbe.errors` / `undefinedCssVars` / 透明块或 0 尺寸图 / `layoutIssues`）→ **允许继续修复并复检**，但要求将本轮发现的全部问题**合并进 1 次 `Edit` 或 1 次整文件 `Write`**，禁止逐行拆成十几轮串行 `Edit`；
            - 检查结果**全绿**（零报错、零布局问题、交互冒烟探针通过）→ 第 1 次全绿时，若截图存在**明显排版缺陷**（如大面积空洞/双栏高度严重失衡、样式冲突、元素错位或视觉杂乱），允许并引导在 1 次合并 `Edit`/`Write` 中修完再交付；若视觉整洁则立即输出 `::visualize`，不要做细微像素打磨；第 2 次及以上全绿强烈要求立即交付；
         4. **Antigravity 轻量复检（可选不强制）**：因 `agy.exe` 会将 MCP `ImageContent` 落盘并多触发一轮读图，仅当未改布局样式、只确认 JS/文字/变量修复时提示可传 `include_screenshot: false` 省去二次读图；动了布局或需视觉复核时照常带截图。
       - **文件变更排除**：会话私有 `genUiOutputDirectory` 的读写不进入工作区 `fileChanges` 与撤销 checkpoint，详见 `docs/specs/gen-ui-file-summary.md`。

```text
[Native: InspectGenUi] / [Antigravity: zcode-host zcode_inspect_gen_ui] (只读、0 弹窗)
   │ 校验路径严格位于 genUiOutputDirectory/*.html + 静态体检
   ▼
[CLI Protocol interaction/genUiInspect] ──▶ [Desktop Host parentPort] ──▶ [Electron Main GenUiInspector]
   │ 惰性离屏沙箱 BrowserWindow + zcode-gen-ui:// 同一份 visualize.css/离线 vendor/严苛 CSP
   │ 返回：JS 报错 + DOM/CSS 体检 (溢出/裁切/透明块/未定义 CSS 变量/折行/0 尺寸媒体) + JPEG 截图
   ▼
[模型当场合并修复（有硬缺陷才继续修并复检，全绿立即交付；安全熔断顶 5 次）] ──▶ 输出 ::visualize 交付成品
```

## 3. 模块边界与架构治理

- 改动跨 `gen-ui-protocol`、`gen-ui-service`、`gen-ui`、`plugin-sandbox`、`ui`、`desktop`、`zcode-cli`（`core` / `adapters` / `bootstrap`）。
- 严格遵守 `architecture-policy.yaml` 现有层级（`contract < domain < app < adapters < ui`）：
  - `packages/ui/src/gen-ui/app/` 放纯逻辑的 `GenUiProjectPool`（不直接碰 DOM/timer，注入时钟回调，类似 `PluginUiPageManager`）；
  - `packages/ui/src/gen-ui/adapters/` 放 `iframe` 承载、`MessageChannel` 接线与 `moveBefore` 迁移；
  - `packages/desktop/src/main/pluginSandbox/` 扩展或并行维护 Gen UI `iframe` 宿主，确保所有新增文件位于受管模块根目录内，执行 `pnpm architecture:check --changed` 零新增违规；
  - **不得**让 UI 直接调用 Repo，**不得**向 CLI 泄漏 `projectId`，**不得**破坏手机 `/remote` replayable 链路与桌面 continuous 链路边界（手机仍拒绝 Gen UI 沙箱并显示既有桌面专用提示）。

---

## 4. 验收场景与回归矩阵

1. **资源完整性与构建**：
   - `pnpm test:engineering packages/desktop/scripts/gen-ui-runtime-assets.test.ts` 通过（8 个文件哈希全部匹配）。
2. **纯原生隐藏与入口边界**：
   - 桌面设置 → 插件商店（公开/已安装/可恢复内置）均不出现 `visualize@zcode-plugins-official`；
   - 输入框 `/` 与 `$` 面板不出现官方 `visualize`；用户/项目自定义同名 `visualize` 技能仍正常发现；
   - 即使配置存在旧的 `enabledPlugins["visualize@zcode-plugins-official"]: false` 或 `suppressedBuiltins`，桌面可写会话仍原生可用；
   - 普通 CLI 终端、`readOnlyVerify: true` 侧边会话、`subagent_child`、`workflow_child` 不注入交互视图契约与目录。
3. **方案 X 自动触发、Antigravity 与模型切换**：
   - 原生模型与 Antigravity 模型在桌面会话收到算法演进/参数探索类问题（不显式说“可视化”），可免调 `Skill` 一跳写出紧凑 HTML 并内联渲染，无多余 Bash/Python 循环自检；
   - 静态架构类问题继续优先输出 Mermaid，普通对比输出 Markdown 表格；
   - 复杂 D3/地图/Mockup+Tweak/日历场景可按需读取拆分后的专题参考文件；
   - 同一会话内 Native ↔ Antigravity 切换后旧图照常渲染、新图写同一目录。
4. **路径错误三层根治**：
   - Windows 环境公告与 Antigravity prompt 均输出正斜杠路径；
   - 模型输出相对文件名 `::visualize{"path":"demo.html"}`、漏点前缀路径 `.zeno-dev/zcode/v2/visualizations/.../demo.html` 或未转义反斜杠路径时，CLI 落盘前（原生 + Antigravity 双出口）自动展开为规范绝对路径，Fork 子会话与文件变更去重均正常；
   - 直接以错误前缀路径请求 `gen-ui.readDocument`（模拟历史坏消息重试）在文件存在于当前会话目录或合法 `<hash64>/<basename>` 时成功读取并回传规范 `document.path`；越界任意本地文件、符号链接、超 5 MB、完整 `<html>` 仍严格拒绝；
   - SSH / WSL / Docker 远端 RPC 链路保持透传。
5. **原生加载态替换**：
   - 原生 `Write` 与 Antigravity 写文件工具向会话 `visualizations/` 写 `.html` 时，展示原生「正在绘制交互视图…」加载态并隐藏底层文件路径；失败/拒绝时显示明确错误。
6. **按项目共进程沙箱、设置上限与释放规则（真实 Electron 验证）**：
   - 同一项目（含受管 worktree 与多会话）打开 10 张卡片：`app.getAppMetrics()` 确认全部共享 **1 个**独立沙箱渲染进程（与主窗口隔离），且 `origin === "null"`、卡片间互不可访问 DOM/storage；
   - 打开项目 A 与项目 B 卡片：确认分别占各自 1 个独立沙箱进程；
   - 内联 ↔ 放大弹窗切换、同项目切会话/切 worktree：通过 `moveBefore` **0ms 瞬显且保留未持久化 JS 状态**；
   - `copyImage` 截图、`Tweak` 调参、`setWidgetState` 持久恢复、`sendFollowUpMessage` 与 `openExternal` 手势校验全部通过；
   - 设置页修改「交互视图常驻项目上限」（如调为 2）：打开第 3 个带图项目时 LRU 自动整组释放第 1 个不可见非 busy 项目进程；后台满 4 小时（单测用虚拟时钟）自动整组释放；删会话/关窗立即释放；
   - **无项目收口、组内停放上限与归档释放**：不同 `draft-<uuid>` 无项目会话（`projectId === null`）共享同一个 `unassigned:<hostId>` 进程组，仅占 1 个常驻名额；单组内不可见停放卡片超过 16 张时按 LRU 释放最久未见的不可见非 busy 单卡（可见与 busy 卡片永不淘汰，切回可重建）；收到 `task_archived` 时后台归档会话立刻释放内存 iframe（若当前可见则在卸载锚点后立刻释放），保留磁盘 HTML 以便重开归档会话时重建；
   - 第三方 MCP App 既有 `<webview>` 沙箱与 E2E 回归不受影响。
7. **写入即静态体检、Native+Build 免审、实验区/Gen UI 纯文件 Bash 免审与有界自动修复（方案 C）**：
   - CLI 单测验证：`validateGenUiHtmlFragment` 精准拦截语法错、`<!doctype>/<html>`、超 1 MB、未闭合 `<script>`、缺失 `getElementById` 目标 ID 与非白名单外链，且对动态前缀 ID 与 `type="module"` 0 误报；
   - `Write` / `Edit` 写入 `genUiOutputDirectory/*.html` 时模型可见输出附带体检结果（且不含“本机无 Playwright”等易过时假设），写入普通工作区文件不受影响；
   - Native + Build 模式下写入 `genUiOutputDirectory` 免审（仍受项目 `deny`/`ask`、`readOnlyVerify` 与子代理约束）；
   - Intent 模式下 POSIX Bash 与 Windows PowerShell 纯文件操作（`mkdir`/`touch`/`rm`/`cp`/`mv`/`tee`/`New-Item`/`Set-Content`/`Remove-Item`/`Copy-Item`/`Move-Item` 及只读命令输出重定向）全部写目标经 `realpath` 证明落在 `genUiOutputDirectory` 或 `experimentsDirectory` 内时免弹窗放行；包含越界路径、符号链接逃逸、通配符、`$(...)`、变量展开、`cd` 或 `node`/`python` 等脚本解释器时严格 fail-closed 走确认窗；
   - Electron Gen UI E2E 验证：iframe 运行时同步/异步报错被捕获去重上限 3 条；仅在 `allowAutoFix === true`、≤3s 初始加载窗口、会话 `canAutoFixGenUi() === true` 时经 300ms 合并防抖静默触发最多 1 次 fenced followUp（无确认弹窗、无额外 UI 横幅/按钮）；同一路径第 2 次、历史卡片（`allowAutoFix === false`）、超 3s 窗口、会话非空闲均不触发自动修复；同时验证 `GenUiInspector` 离屏沙箱预检可准确检出未定义 CSS 变量（如 `var(--qs-qs-idle)`）、透明柱子、短标签折行、运行时错并返回非空 JPEG 截图，且验证 Zai Dark 下 `--viz-series-1` 呈现蓝色强调色而非单色白。
8. **门禁验证**：
   - `pnpm architecture:check --changed`、`pnpm lint`（重点复核 Oxlint React Hooks 规则）、`pnpm typecheck`、CLI 相关 Vitest 套件、`node packages/desktop/scripts/gen-ui-e2e.mjs`、重建 `apps/zcode-cli/packages/cli/dist/zcode.cjs` 并桌面端实机复测。
