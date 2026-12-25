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
  - 若当前会话为未归类自由任务（`task.projectId == null`）：回退 `workspace:${workspaceIdentity?.trim() || workspacePath}`；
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

#### 2.5.4 按项目回收策略与可配置上限

- **同项目内永不单卡回收**：同一项目下（含其所有受管 worktree、主会话、侧边会话、分屏）所有卡片共用 1 个沙箱进程，滚动出视口或同项目切会话时只停放 iframe，**绝不按单卡 5 分钟销毁**。
- **跨项目常驻上限（设置可调，默认 8）**：
  - 新增本机桌面设置项 `genUiMaxRetainedProjects`：
    - Schema：`packages/shared/src/validationAppSettings.ts` 中 `z.number().int().min(1).max(32).catch(8).default(8)`（update schema 为可选 `z.number().int().min(1).max(32)`），同步加入 `packages/shared/src/protocol.ts`；向前兼容旧版本 `setting.json`；
    - UI 入口：放于设置页「系统设置（`general`）」中（读写 base host 本机设置，参考 `FileTreeHtmlOpenSetting.tsx`，提供 1–32 数值/步进输入与清晰说明「交互视图常驻项目数上限，默认 8；同一项目及 worktree 共用 1 个渲染进程」），支持全部 10 套 locale；
    - 仅统计**实际挂载过 Gen UI 卡片的活跃项目组**（纯文字/纯代码项目不占名额）。
  - **超出上限淘汰（LRU）**：当活跃带图项目数超过 `genUiMaxRetainedProjects`（含打开新带图项目，或用户在设置里调小上限后），按最久未可见顺序整组 `suspend` 后台项目（移除该项目组全部 `<iframe>` 与 Main 注册 → Chromium 立刻销毁该沙箱进程释放 ~125 MB）：
    - 当前屏幕可见项目（含主窗格、分屏、展开中的侧边会话）与 `busy` 项目**永不淘汰**。
- **过夜级后台闲置释放（4 小时）**：
  - 仅当整个项目组**没有任何可见卡片**时启动 4 小时（`4 * 60 * 60 * 1000 ms`）计时器；
  - 4 小时内切回该项目任一会话/worktree，立刻取消计时器并 **0ms 瞬显**；
  - 满 4 小时仍不可见且非 `busy`，整组释放该项目沙箱进程（保留卡片高度、磁盘 HTML 与 `widgetState`）；再次切回时自动按当前视口重建（实测 ~100–200ms）。
- **立即释放**：
  - 某会话被删除时销毁该会话名下卡片；若所属项目组已无任何存活卡片，立刻释放该项目组与进程；
  - 窗口关闭或崩溃时由 `disposeOwner` 全量释放；
  - 单卡或项目沙箱崩溃/无响应时，点「重试」可重建当前项目组/卡片。

```text
[用户打开项目 P 内会话 S 的 Gen UI 卡片]
   │
   ▼
[Renderer GenUiProjectPool]
   ├─ 查 processGroupKey (projectId 优先，worktree 同项目同键；无项目回退 workspaceKey)
   ├─ 命中已存活项目组 → 取消 4h 定时器 → 同进程建/迁 <iframe sandbox="allow-scripts"> (0ms~20ms)
   └─ 新建项目组 → 若存活项目组数 >= genUiMaxRetainedProjects(默认8)
                    └─ LRU 整组释放最久未碰、不可见且非 busy 的后台项目组（进程立即退出）
   │
   ▼
[切走整个项目 P（P 内所有卡片不可见）]
   ├─ 停放 iframe（不销毁进程），启动 4 小时过夜计时器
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
   - 第三方 MCP App 既有 `<webview>` 沙箱与 E2E 回归不受影响。
7. **门禁验证**：
   - `pnpm architecture:check --changed`、`pnpm lint`（重点复核 Oxlint React Hooks 规则）、`pnpm typecheck`、CLI 相关 Vitest 套件、`node packages/desktop/scripts/gen-ui-e2e.mjs`、重建 `apps/zcode-cli/packages/cli/dist/zcode.cjs` 并桌面端实机复测。
