# 移除 ZCode 原生文件记忆、统一 `claude-mem` 记忆体系 Spec

## 1. 背景与目标

ZCode 原生文件型记忆体系（`~/.zcode/cli/memories/projects/` + `MEMORY.md` 索引 + 后台提取 `extraction` + 梦境整理 `dream` + 语义召回子代理 `recall` + 子代理 `persistent-memory` + 原生 `Memory Notes` / `native-files` 提示词）与本项目的统一 `claude-mem` 长期记忆体系语义冲突且维护两套机制容易产生冗余文件和牵强兼容提示词。

本 Spec 明确彻底移除原生文件记忆代码与不兼容提示词，仅保留契合 `claude-mem` 机制的单一路径，并支持卸载 `claude-mem` 时由用户显式选择是否同时删除数据库文件。

## 2. 产品规则与清理范围

1. **删除 ZCode 原生文件记忆实现（CLI Core）**
   - 删除 `apps/zcode-cli/packages/core/src/memory/` 下全部原生文件记忆目录与算法（`directory.ts`、`dream.ts`、`extraction.ts`、`index-content.ts`、`memory-agent-loop.ts`、`memory-file-path.ts`、`origin-session.ts`、`project-memory-retrieval-branch.ts`、`project-root.ts`、`recall/*`）。
   - 删除 `apps/zcode-cli/packages/core/src/runtime/helpers/project-memory-dream.ts`、`project-memory-extraction.ts`、`project-memory-recall.ts`。
   - 删除 `apps/zcode-cli/packages/core/src/subagent/persistent-memory.ts` 与 `persistent-memory-prompt.ts`（子代理 `MEMORY.md` 文件记忆与提示词）。
   - 删除原生 `MEMORY.md` 的上下文索引注入、rewind 保留特判、Write/Edit 权限放行特判与 `memoryRoot` 传递。
2. **删除不兼容的原生记忆提示词，仅保留 `claude-mem` 提示词**
   - 从 `apps/zcode-cli/packages/contracts/src/claude-mem/memoryPrompt.ts` 移除 `buildNativeFilesMemoryContent` 与 `native-files` 模式，仅保留面向 `claude-mem` 渐进披露工具链（`memory_search` / `memory_get_observations` / `memory_timeline` / `memory_transcript_segment` / `memory_save`）的 `CLAUDE_MEM_MEMORY_PROMPT`。
   - 从 `apps/zcode-cli/packages/core/src/context/dynamic-sections.ts` 移除面向目录型记忆的 `buildMemoryNotesSection` / `MEMORY_NOTES_PROMPT`，不再向模型注入「仅当存在记忆目录时保存」的旧版提示词。
   - 从 `apps/zcode-cli/packages/core/src/context/sections/request-user-context.ts` 移除 `buildProjectMemoryIndexFile`（`MEMORY.md` 注入），仅保留用户/工作区指令文件与 `claude-mem` 时间线快照（`claudeMemTimeline`）。
3. **Host / Service / UI 收口为纯 `claude-mem`**
   - 从 `packages/services/src/memory/memoryService.ts` 移除旧版 `~/.claude/memory/MEMORY.md` 与 `~/.zcode/cli/memories/projects/` 的文件读写代码及 `projectMemoryStableRead.ts`。
   - 移除仅服务于旧版文件记忆浏览器的未用组件 `packages/ui/src/settings/MemorySettingsViewer.tsx`。
   - 保留必要的对外协议/配置 schema 字段向后兼容（例如读到历史 `setting.json` 含 `memoryEnabled` 时不再报错崩溃），但运行时完全忽略原生文件记忆路径，唯一生效的记忆开关为 `claudeMemEnabled`。
4. **`claude-mem` 卸载支持显式选择是否删除记忆数据文件**
   - `ClaudeMemService.uninstall(options?: { deleteData?: boolean })` 默认 `deleteData: false`（仅删 `settings.json` 与托管插件，保留 `claude-mem.db` 以便重装恢复）；当 `deleteData: true` 时，同步删除 `claude-mem.db`（及 `-wal`/`-shm` 伴生文件）和整个 `dataDir`，彻底释放磁盘空间。
   - 设置抽屉中提供明确的卸载/彻底清除数据操作，避免用户疑惑为何卸载后仍保留数据库文件。
5. **Windows Bun 内存泄漏风险一键升级（Zeno 独立托管 + 代理透传）**
   - 当本机桌面检测到 `bunLeakWarning === true`（Windows 且当前生效 Bun 版本 `< 1.4.5`）时，记忆设置页的警告横幅右侧提供「一键升级」按钮（`TID_CLAUDE_MEM_UPGRADE_BUN`），仅在本机桌面且 Host 暴露 `upgradeClaudeMemBun` 时展示；远程设备与只读态不执行升级。
   - **独立托管与探测优先级**：`detectBunBinary` 优先探测 Zeno 独立托管目录 `<zcodeHome>/v2/bun/bin/bun(.exe)`，未安装时再回退系统 `PATH` / `BUN_INSTALL` / `~/.bun/bin`。
   - **代理透传与无锁升级**：Host 构造 `ClaudeMemService` 时注入与 Antigravity 同源的 `resolveEffectiveProxyConfig`（Zeno 代理设置 > 环境变量 > OS 系统代理 > 直连），透传到动态代理 `fetch` 与子进程环境变量（`HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY`）。
   - **升级流程**（`ClaudeMemService.upgradeBun()`，单飞去重 `#bunUpgradeFlight`）：
     1. 绝不覆写 WinGet / Scoop / 系统 PATH 上的外部 `bun.exe`（避免外部无关进程如 Claude Code worker 占用文件锁或软链权限导致卡死超时）；
     2. 生产环境下直接经动态代理 `fetch` 从官方 GitHub Releases 下载当前平台对应的 `bun-<os>-<arch>.zip`（超时 5 分钟）到临时 staging 目录，用系统解压工具（Windows 优先 `tar.exe -xf` 并兜底 PowerShell `Expand-Archive`，POSIX 用 `unzip`/`tar`）解出 `bun(.exe)` 并校验 `--version` 达标（Windows `>= 1.4.5`）；若仅在托管路径内或测试显式注入外部 runner，则兼容走 `bun upgrade`；
     3. 若 Zeno 自身的 Worker 正在运行，先停止并等待旧 PID 退出（最多 2 秒），再原子切换 `<zcodeHome>/v2/bun/bin/bun(.exe)`，随后用新版托管 Bun 重启 Worker；失败时清理 staging 并尽力恢复原运行中的 Worker；
     4. UI 反馈：升级期间按钮禁用显示「升级中…」；失败时**直接在警告横幅内联展示错误原因**以便立刻发现与重试；成功后警告条消失并弹 Toast。
6. **统一托管新版 `claude-mem`（>= 17.5.0）、彻底移除 Chroma 并支持检查更新与受控自动更新**
   - **托管源唯一化**：`detectClaudeMemPlugin` 仅识别显式配置路径或 Zeno 独立托管目录 `<zcodeHome>/v2/claude-mem`（通过 `bun add claude-mem@latest --production` 安装），不再回退复用 `~/.claude/plugins` 下的旧版缓存（例如仍依赖 Chroma 的 `17.2.4`）。
   - **彻底移除 Chroma、默认开启本地语义检索**：
     - 共享契约、配置生成与服务状态中移除 `chromaEnabled` / `CLAUDE_MEM_CHROMA_ENABLED` / `setChromaEnabled`；改写已有 `settings.json` 时同步清理顶层与 `env` 中残留的 Chroma 键。
     - 新版内置基于 SQLite + `embedding-host.cjs` 的本地多语言向量检索 `searchByMeaning`（`CLAUDE_MEM_SEARCH_BY_MEANING`）**默认开启（`true`）**，仍保留在设置抽屉中可随时关闭/开启。
   - **检查更新与原子一键更新**：
     - `ClaudeMemService.checkPluginUpdate({ force?: boolean })`（经 `IMemoryService.checkClaudeMemPluginUpdate` 暴露）：读取托管目录 `node_modules/claude-mem/package.json`（或 `<pluginRoot>/package.json` / 运行中 Worker `/api/health`）获取当前版本，并经 Zeno 动态代理查询 npm registry `latest` 元数据（默认 12 小时内存缓存，`force: true` 强制刷新），计算 `updateAvailable`、`isMajorUpgrade` 与 `canAutoUpdate`（仅同主版本可静默自动更新，跨主版本提示手动确认）。
     - `ClaudeMemService.upgradePlugin()`（经 `IMemoryService.upgradeClaudeMemPlugin` 暴露，单飞去重 `#pluginUpgradeFlight`）：
       1. 先在临时 staging 目录执行 `bun add claude-mem@latest --production` 并校验 `worker-service.cjs` 存在与版本号有效（失败直接清理 staging，不中断当前运行中的 Worker）；
       2. 停旧 Worker 并轮询等待旧 PID 退出（最多 2 秒），在切换前将现有 `claude-mem.db` 备份至 `<dataDir>/backups/`（仅保留最近 3 份，防止备份堆积）；
       3. 原子将原托管目录重命名为 `.prev-<ts>`，再将 staging 重命名为正式托管目录；任一步失败立即回滚并恢复旧 Worker；
       4. 清理旧配置中的 Chroma 残留字段、按升级前状态重启新版本 Worker，返回最新 `ClaudeMemStatus`。
   - **Zeno 托管层受控后台自动更新（默认开启）**：
     - 保持写入插件环境的 `CLAUDE_MEM_AUTO_UPDATE="false"`，禁止插件自行运行面向 Claude Code 的外部更新器；
     - 在 Zeno 托管配置中持久化 `autoUpdateEnabled`（**默认 `true`**，设置抽屉可开关），由 `ClaudeMemService` 调度：Host 启动延迟检查（30 秒后首次，之后按 24 小时持久化节流 `<dataDir>/update-state.json`），且启动时顺带清扫历史异常残留的 `.claude-mem-staging-*` / `.prev-*` 临时目录；
     - 仅在已配置、已启用、`autoUpdateEnabled !== false` 且检测到**同主版本更新**（`canAutoUpdate === true`）时静默执行 `upgradePlugin()`；跨主版本仅更新状态供 UI 提示手动升级；Host `dispose` 时彻底销毁调度定时器。
7. **记忆空间回收、裁剪后自动 `VACUUM` 缩容与 `tool_uses` 原始日志搜索开关**
   - **默认保留上限与配置项（设置抽屉可调）**：
     - `observationRetentionDays`（`observations` 保留天数）：默认 **`90`** 天（支持 `0` 不限）；判定过期依据最近活跃时间 `MAX(created_at_epoch, last_reinforced_epoch)`，近期被召回或去重强化的核心记忆自动续命。
     - `maxObservationsPerProject`（单项目 `observations` 条目上限）：默认 **`1500`** 条（支持 `0` 不限）；按项目分组，优先保留最近活跃且 `relevance_count` / `occurrence_count` 更高的记录，淘汰最旧低活跃溢出条目。
     - `toolUsesRetentionDays`（`tool_uses` 原始工具明细保留天数）：默认从 30 天收紧至 **`7`** 天（同步写入 `CLAUDE_MEM_TOOL_USES_RETENTION_DAYS`，支持 `0` 不限）。
     - `toolUsesSearchEnabled`（原始工具日志搜索）：默认 **`false`**（同步写入 `CLAUDE_MEM_TOOL_USES_SEARCH_ENABLED`）；开启后由 `claude-mem` 维护 `tool_uses_fts` 全文索引，关闭后自动删除索引表并可通过压缩回收空间。
     - `session_summaries` 摘要表体积轻量，不随 90 天规则自动删除，仅在「按项目清空」或「彻底卸载」时清理。
   - **裁剪后自动 `VACUUM` 缩容（安全无锁冲突）**：
     - `ClaudeMemService.pruneStorage({ forceVacuum?: boolean })`（经 `IMemoryService.pruneClaudeMemStorage` 暴露）与 `ClaudeMemService.clearProjectMemories(project)`（经 `IMemoryService.clearClaudeMemProject` 暴露）均走单飞互斥：
       1. 若 Worker 正在运行，先停 Worker 并等待旧 PID 退出（最多 2 秒），避免与 Bun 抢 SQLite 独占写锁撞 `SQLITE_BUSY`；
       2. 在事务内执行 `observations` 过期与单项目超限裁剪、孤立关联记录（`observation_files` / `committed_observation_tool_uses` / `observation_dedup_candidates`）与过期 `tool_uses` 清理（按项目清空模式同时删除该项目的 `observations` / `session_summaries` / `user_prompts` / `tool_uses`）；
       3. 若本次实际删除了记录（`deletedObservations + deletedToolUses > 0`）、或 `forceVacuum === true`、或 SQLite 空闲页 `freelist >= 4 MB`，立即执行 `PRAGMA wal_checkpoint(TRUNCATE)` 与 `VACUUM` 真正缩小磁盘文件体积；否则跳过 `VACUUM`；
       4. 无论成功或失败均尽力恢复原运行中的 Worker，并返回清理前后字节数与删除计数（`ClaudeMemStorageMaintenanceResult`）。
     - 后台调度复用 24 小时维护周期（`<dataDir>/update-state.json` 记录 `lastPruneAt`），自动静默执行 `pruneStorage({ forceVacuum: false })`。
   - **UI 展示**：设置抽屉显示当前 `claude-mem.db`（含 `-wal`/`-shm`）实时磁盘体积，提供保留天数 / 单项目上限 / 原始工具日志保留天数 / 原始工具日志搜索开关、「立即清理并压缩」按钮与「按项目清空」操作。
8. **本地 Worker 直连隔离、托管 `--daemon` 启动与 `worker.pid` 所有权**
   - **内外网 `fetch` 严格分离（绝不把 loopback 拐进代理）**：
     - `ClaudeMemServiceOptions` 区分 `fetch`（本地 `127.0.0.1` Worker HTTP 通信，缺省直连 `globalThis.fetch`）与 `networkFetch`（外网请求：托管 Bun GitHub Releases 下载与 npm registry 检查更新，缺省回退 `fetch`）。
     - `packages/services/src/node.ts` 中 `claudeMemProxyFetch.fetch` **仅注入 `networkFetch`**，绝不传给 `ClaudeMemWorkerClient`（`resolveHostProxyForUrl` 不会自动豁免 `127.0.0.1`，若共用代理 `fetch` 会导致未配 `NO_PROXY=127.0.0.1` 的机器把健康检查发给系统代理而永远报 `worker_unreachable`）。
   - **直接以 `--daemon` 启动 Zeno 托管脚本（彻底杜绝被 `~/.claude/plugins/installed_plugins.json` 劫持旧版）**：
     - `ClaudeMemService.startWorker()` 必须直接以 `["--no-install", workerScript, "--daemon"]` 启动托管目录内的 `worker-service.cjs`（端口与数据目录已通过 `CLAUDE_MEM_WORKER_PORT`、`CLAUDE_MEM_DATA_DIR` 传入 `env`），**禁止使用 `start` 子命令**（`claude-mem` 的 `start` 子命令会读 `~/.claude/plugins/installed_plugins.json` 并误拉外部 Claude Code 缓存里的旧版 `17.2.4` + Chroma）。
     - 若启动前探测到目标端口上已有旧版（`< 17.5.0`）或指向非托管目录的 `claude-mem` 进程，且 `worker.pid` 指向该进程，先停止并清理旧 PID 文件后再启动托管新版。
   - **`worker.pid` 唯一写入所有权（消除自锁 60 秒竞态）**：
     - `startWorker()` 启动前若发现陈旧 `worker.pid`（对应进程不健康或已退出），先删除 `worker.pid`；
     - `spawnWorker(...)` 返回后**禁止抢在 `worker-service.cjs` 前面立即写 `worker.pid`**（否则 `worker-service.cjs --daemon` 启动后读到自身活 PID 会误判重复启动直接退出）；
     - 由真实 `worker-service.cjs --daemon` 自行维护 `worker.pid`；仅当轮询 `probeHealth` 已经返回 `healthy === true` 且磁盘上仍无 `worker.pid`（例如轻量测试 double）时，才在健康就绪后补写兜底 `worker.pid`。
   - **健康探活顺序与接口路由对齐新版 `claude-mem`（>= 17.5.0）**：
     - `probeHealth` 优先探测 `/api/health`（获取 `version`、`initialized`/`initPhase` 等完整字段），失败再回退 `/health`；
     - `searchObservations` 在无 `query` 且无 `project` 筛选时请求 `GET /api/observations?limit=...&offset=...`（避免新版 `/api/search` 无条件报 `400 INVALID_SEARCH_REQUEST`），有关键词或项目筛选时走 `/api/search`；
     - 单条读写与删除优先请求 `/api/observation/:id`（单数路由），再回退旧版复数路由与本地只读/可写 SQLite 兜底，并兼容整数与字符串型 `id`。
9. **Host → CLI `claudeMemEnabled` 完整透传与方案 2（随 Zeno 常驻启停）**
   - **协议透传（唯一开关事实）**：
     - `zcodeSessionRuntimePreferencesResultSchema`（`packages/shared/src/zcode-protocol/index.ts`）新增 `claudeMemEnabled: z.boolean().default(false)`；
     - Host 的 `resolveSessionRuntimePreferences`（`packages/services/src/node.ts`）同时返回 `claudeMemEnabled: settings.claudeMemEnabled === true` 与抑制后的原生 `memoryEnabled`；
     - CLI Bootstrap（`server-operations.ts`、`server-types.ts`）将其写入 `SessionStartupPreferences` 与 `ZCodeProtocolSessionRecord`，并透传至 `createApp({ claudeMemEnabled })`（`fork` / 派生会话沿 `parent.claudeMemEnabled` 继承），使桌面端与远端会话正确激活 `memoryPromptMode = "claude-mem"`、注入 `# Memory`、注册 5 个记忆工具并捕获对话观察。
   - **方案 2：Zeno 运行期间常驻、退出时自动停止**：
     - 托管默认 `idleSleepEnabled: false`、`idleExitSec: 0`（`embedding-host.cjs` 本身自带空闲退回 `standby` 释放向量模型内存，Worker 本体保持常驻以保证首轮零延迟命中）；`startWorker()` 启动超时默认值放宽至 `15_000ms` 覆盖 Windows 首次冷启动耗时；
     - Host 初始化时若 `claudeMemEnabled === true`，后台非阻塞调用单飞去重的 `ensureWorkerRunning()` 拉起 Worker；会话物化（`runtime-materialization`）时若 `claudeMemEnabled === true` 且 Worker 意外退出，同样后台非阻塞兜底拉起；
     - Host 退出（`disposeServiceResources` / `disposeServiceResourcesAndWait`）时主动调用 `stopWorker()`，避免关闭 Zeno 后遗留后台常驻进程；
     - 切换摘要模型（Observer Model）走 `updateClaudeMemSettings({ providerId, modelId })`（且 `installAndConfigure` 在检测到配置变更时重启运行中的 Worker），同时将 `CLAUDE_MEM_OPENAI_COMPAT_*` 同步写入顶层与 `env`，确保新模型即时生效。
10. **常驻「检测」按钮与端到端无痕自检（`diagnoseClaudeMem`）**
    - 服务层新增 `ClaudeMemService.diagnose()` / `IMemoryService.diagnoseClaudeMem()`，一次点击顺序执行 4 项有界诊断并返回结构化 `ClaudeMemDiagnosticsResult`：
      1. **`config`（开关与配置）**：检查 Host `claudeMemEnabled`、配置文件完整性、托管 Bun 与托管插件可用性及版本；
      2. **`worker`（本地 Worker 状态与版本）**：直连 `127.0.0.1:<port>/api/health` 校验存活、就绪与版本 `>= 17.5.0`；
      3. **`storage_roundtrip`（读写删无痕闭环）**：校验 `GET /api/observations?limit=1` 可读；当 Worker 在线时执行 `POST /api/memory/save` 写入带随机 nonce 标记的探针记录 → `GET /api/observation/:id` 查回核验内容一致 → 在 `finally` 中必调 `DELETE /api/observation/:id`（并兜底 SQLite 删除）彻底清理零残留；
      4. **`observer_model`（摘要模型真实连通性）**：解析当前配置的 Observer 模型凭据与端点，按协议（`openai-compatible` / `claude` / `gemini`）发送极轻量探测请求（`max_tokens: 4`，`127.0.0.1`/`localhost` 直连，外网走动态代理），验证返回 2xx 并记录耗时，失败时返回脱敏状态与原因（绝不泄露 API Key）。
    - UI 层的「统一长期记忆」主卡片右上角（齿轮按钮旁）常驻「检测」按钮（`TID_CLAUDE_MEM_DIAGNOSE`），点击后展示分项诊断卡片（`TID_CLAUDE_MEM_DIAGNOSTICS_PANEL`，绿/黄/红状态 + 耗时 + 错误详情），正常与异常态随时可用。
11. **多项目二级目录浏览、全类型分类筛选（含计数）与直达按项目清理缩容（2026-12-26）**
    - **问题与目标**：旧版 `ClaudeMemMemoryBrowser` 存在三项体验短板：① `localProjects` 使用 `useState(() => projects ?? [])` 冻结初始空数组，未响应父组件异步加载后的 `projects` 更新，导致顶部项目筛选框不显示；② 多项目平铺混排，缺少「先看项目清单、点进去看该项目记忆」的二级结构与直达按项目清理按钮（按项目清理深藏在齿轮抽屉里）；③ `listProjects()` 在 Worker 在线时被 `/api/projects` 字符串数组覆写为 `observationCount: 0`；④ 缺少类似 claude-mem Dashboard 的全类型分类筛选（提示词 / 摘要 / 发现 / 错误修复 / 变更 / 功能 / 决策 / 重构）与各类型精确数量统计。
    - **服务与存储层精确聚合（`packages/shared` + `packages/services/src/memory/`）**：
      - **类型与字段扩展（向后兼容 additive）**：
        - `ClaudeMemRecordKind = "observation" | "prompt" | "summary"`；
        - `ClaudeMemProjectSummary` additive 增加可选 `promptCount?: number`、`summaryCount?: number`、`totalCount?: number`（兼容旧结构时 `totalCount` 回退 `observationCount`）；
        - `ClaudeMemObservation` additive 增加可选 `recordKind?: ClaudeMemRecordKind`（缺省视为 `"observation"`）；
        - `ClaudeMemSearchInput` additive 增加可选 `type?: string`（`undefined` 或 `"all"` 表示全部类型；`"prompt"` 筛 `user_prompts`；`"summary"` 筛 `session_summaries`；其余字符串按大小写不敏感匹配 `observations.type`，如 `"discovery"` / `"bugfix"` / `"change"` / `"feature"` / `"decision"` / `"refactor"`）；
        - `ClaudeMemSearchResult` additive 增加可选 `typeCounts?: Readonly<Record<string, number>>` 与 `allTypesTotal?: number`（按当前 `project` + `query` 条件统计全部类型各自条数与总数，**不受当前选中的 `type` 筛选项缩减**，确保类型下拉菜单始终展示全部分类计数）。
      - **精确项目计数**：`ClaudeMemWorkerClient.listProjects()` 在本地 `claude-mem.db` 可读时，合并只读 SQLite 的真实聚合结果（统计 `observations`、`user_prompts`、`session_summaries` 各项目条数与最新 `updatedAt`，排除 `__zeno_self_check__`），解决 Worker `/api/projects` 仅返回项目名字符串数组导致条数全显示 `0` 的问题；仅在本地 DB 不可读时回退 Worker `/api/projects`。
      - **统一三表浏览与按类型筛选**：`claudeMemSqlite.ts` 新增统一读取 `observations` + `user_prompts` + `session_summaries`（按表存在性与动态列探测安全读取，绝不因某表/列缺失报错）：
        - `user_prompts` 归一为 `recordKind: "prompt"`, `type: "prompt"`, `title: prompt 摘要首行`, `text: prompt_text`；
        - `session_summaries` 归一为 `recordKind: "summary"`, `type: "summary"`, `title: request 或摘要首行`, `text: request / investigated / learned / completed / next_steps 拼接`；
        - `observations` 归一为 `recordKind: "observation"`, `type: observation.type || "observation"`。
        - 当本地 DB 可读且 `query` 为空（浏览/按项目/按类型分页）或显式指定了 `type` 筛选时，优先走只读 SQLite 精确过滤、分页并产出 `typeCounts` / `allTypesTotal`；当仅有 `query` 且 `type` 为全部时，仍保留 Worker 语义搜索优先并在本地 DB 可读时补齐 `typeCounts`（Worker 不可达时自动回退 SQLite 关键词搜索）。
      - **防跨表撞 ID 的精准单条读取与删除**：
        - `getClaudeMemObservation(id, options?: { recordKind?: ClaudeMemRecordKind })` 与 `deleteClaudeMemObservation(id, options?: { recordKind?: ClaudeMemRecordKind })`（`options` 可选，缺省 `"observation"` 完全向后兼容）：
        - `recordKind === "observation"` 保持既有 `/api/observation/:id` + SQLite `observations` 路径；
        - `recordKind === "prompt"` 与 `"summary"` 直接精准操作 SQLite 对应表（`user_prompts` / `session_summaries`，按表真实主键列删除，绝不误删 `observations` 同号主键记录），并在删除后按既有规则处理关联清理。
    - **UI 二级项目浏览、类型下拉与直达清理（`packages/ui/src/settings/ClaudeMemMemoryBrowser.tsx`）**：
      - **状态同步根治**：删除冻结的 `useState` `localProjects`，直接派生消费父组件传入的受控 `projects`（兼顾 `initialProjects` 测试桩）。
      - **一级视图（项目目录总览，默认视图）**：
        - 每个项目呈现一行可点击项目卡：项目名（`draft-*` 草稿会话追加轻标签「草稿会话」）、总条数（如 `150 条`，以及副信息展示观察/摘要/提示词简要计数或最近更新时间）、右侧直接提供**「清理」按钮**（点击弹出 `AlertDialog` 二次确认，明确说明将清空该项目全部记忆并压缩数据库释放空间；确认后调用 `onClearProject(project)`，成功后 Toast 反馈删除条数与回收字节数，并即时刷新项目列表与 DB 大小）；
        - 顶部提供**全局跨项目搜索框**（输入关键词时直接切入跨项目搜索结果列表，清空后回到项目总览）与刷新按钮；若当前只有 0 个项目则显示空态。
      - **二级视图（点进某个项目后的项目明细）**：
        - 顶部栏：`← 所有项目` 返回按钮 + 当前项目名 + **类型分类下拉框**（对齐设计：顶部显示 `当前总数`，选项依次为 `所有类型` 及当前有数据的各类型与其计数：`提示词`、`摘要`、`发现`、`错误修复`、`变更`、`功能`、`决策`、`重构` 以及其他未知 `type` 原名兜底；点击切换即时按类型筛选）+ 项目内搜索框 + 「清理本项目」（带 `AlertDialog` 二次确认，清空后自动返回项目总览并刷新）+ 刷新按钮；
        - 内容区保持左右双栏（左侧记忆列表：每条展示本地化**类型徽章**、标题、预览、时间与单条删除按钮；右侧详情面板：展示类型徽章、时间、标题与完整正文/关联信息）；底部保留分页控件。
      - **抽屉同步**：高级设置抽屉内的「按项目清空」与「存储管理」保持可用且与主浏览区共享同一 `projects`、`status` 和刷新回调，任一处清理后双向即时同步。
      - **10 套语言包全量本地化**，遵守 `DESIGN.md`（`text-ui-*` 字号、`min-w-0` 响应式防溢出）与 Oxlint React Hooks 规则零新增警告。

## 3. 状态所有者

- **记忆存储、配置、Worker 生命周期与诊断唯一所有者**：`ClaudeMemService`（落盘于 `<zenoDataRoot>/claude-mem/`），同时拥有托管 Bun 下载切换、托管插件检查与原子升级、DB 备份、空间裁剪与 `VACUUM` 缩容、随 Host 启停与 `ensureWorkerRunning()` 单飞拉起、端到端无痕诊断及 24 小时后台调度生命周期。
- **运行时注入唯一所有者**：CLI Core `initializeClaudeMemContext` / `refreshClaudeMemAfterCompaction` / `fetchClaudeMemRulesEntry` 与 Antigravity `AntigravityClaudeMemClient`，均只消费 `CLAUDE_MEM_MEMORY_PROMPT` 和 Worker HTTP API，不存在任何回退到原生 `MEMORY.md` 的分支。

## 4. 验收场景

1. 原生对话与 Antigravity 对话在关闭 `claude-mem` 时，系统提示词中不再出现 `# Memory` 或 `# Memory, notes and feedback`，也不会在磁盘创建或读取 `memories/projects/` 或 `MEMORY.md`。
2. 开启 `claude-mem` 后，原生对话与 Antigravity 对话正常注入 `CLAUDE_MEM_MEMORY_PROMPT`、启动时间线与 5 个记忆工具。
3. 调用 `claudeMemService.uninstall({ deleteData: false })` 保留 `claude-mem.db`；调用 `claudeMemService.uninstall({ deleteData: true })` 彻底删除 `claude-mem.db` 与伴生 WAL/SHM 文件。
4. Windows 检测到外部 Bun `< 1.4.5`（例如 WinGet 安装且正被外部进程占用）时：
   - 设置页警告横幅展示「一键升级」按钮；失败时在警告横幅内联显示错误原因；
   - 点击后服务层走 Zeno 代理直下官方 release zip 到 `<zcodeHome>/v2/bun/bin/bun.exe`，校验 `>= 1.4.5` 并原子切换，不触碰外部 WinGet 文件也不受外部进程锁影响；
   - 升级后 `detectBunBinary` 优先命中托管 Bun，`bunLeakWarning` 变为 `false`、警告横幅消失；
   - 并发调用 `upgradeBun()` 仅执行一次下载/升级，失败时恢复原有运行中的 Worker。
5. 新版托管、去 Chroma 与检查/自动更新：
   - 新装或重写配置默认 `searchByMeaning: true`、`autoUpdateEnabled: true`、`toolUsesSearchEnabled: false`、`toolUsesRetentionDays: 7`、`observationRetentionDays: 90`、`maxObservationsPerProject: 1500`，生成配置不含 `chromaEnabled` / `CLAUDE_MEM_CHROMA_ENABLED`，且 `CLAUDE_MEM_AUTO_UPDATE` 始终为 `"false"`；
   - 仅识别 Zeno 托管目录 `<zcodeHome>/v2/claude-mem`，不再回退加载 `~/.claude/plugins` 下的旧版插件；
   - `checkPluginUpdate` 正确识别同主版本可自动更新与跨主版本需手动确认；
   - `upgradePlugin` 通过 staging 安装校验、备份 `claude-mem.db`（最多留 3 份）、停启切换并支持 staging 失败零中断与切换失败回滚；
   - `runAutoUpdateCheckIfDue` 在同主版本有更新且开启自动更新时静默升级，跨主版本或关闭自动更新时仅记录提示不自动升级。
6. 空间回收、裁剪后自动缩容与 `tool_uses` 搜索开关：
   - `pruneClaudeMemDatabase` 正确按 `MAX(created_at_epoch, last_reinforced)` 保留活跃记忆、按单项目上限裁剪最旧低活跃条目、清理过期 `tool_uses`，并在有实际删除时自动执行 `VACUUM` 真实缩小 DB 文件体积，无删除且空闲页未超限时跳过 `VACUUM`；
   - `clearProjectMemories(project)` 仅清理目标项目数据并自动 `VACUUM`，保留其他项目记忆；
   - 设置抽屉展示 DB 占用体积、保留策略选择器、「原始工具日志搜索」开关、「立即清理并压缩」与「按项目清空」按钮。
7. 本地 Worker 直连、`--daemon` 托管启动与 PID 防自锁：
   - 注入不同 `fetch`（本地 `127.0.0.1`）与 `networkFetch`（外网代理）时，`probeHealth` / 记忆查询只走 `fetch`、Bun 下载与 npm 检查更新只走 `networkFetch`；
   - `startWorker()` 使用 `["--no-install", workerScript, "--daemon"]` 启动，且 `spawnWorker` 期间不抢写 `worker.pid`（仅健康后若无 PID 文件才兜底补写）；
   - 桌面实机在系统代理开启且未配置 `NO_PROXY=127.0.0.1` 时，启动的 Worker 进程为 `<zenoDataRoot>/v2/bun/bin/bun.exe --no-install <zenoDataRoot>/v2/claude-mem/.../worker-service.cjs --daemon`，`GET http://127.0.0.1:37877/api/health` 返回 `version: "17.20.5"`，设置页进入 `ready` 绿态无「Worker 未响应」告警。
8. 协议透传与方案 2 随 Zeno 常驻启停：
   - Host `resolveSessionRuntimePreferences` 下发 `claudeMemEnabled: true` 后，CLI protocol `session/create` 经 `server-operations` 透传给 `createApp`，`fork` 会话同步继承；实测原生会话与 Antigravity 会话均正常注入 `# Memory`、注册 5 个记忆工具并将对话写入 `claude-mem.db`；
   - 新装/默认配置的 `idleSleepEnabled` 为 `false`、`idleExitSec` 为 `0`；Host 启动且 `claudeMemEnabled === true` 时后台自动拉起 Worker，Host `dispose` 时主动停止 Worker；启动等待超时放宽至 `15_000ms`；
   - 抽屉切换摘要模型走 `updateClaudeMemSettings` 并重启运行中 Worker，顶层与 `env` 同步写入 `CLAUDE_MEM_OPENAI_COMPAT_*`；无筛选条件浏览记忆请求 `GET /api/observations`（不再刷 `400 INVALID_SEARCH_REQUEST`），单条详情与删除优先 `/api/observation/:id`。
9. 常驻「检测」按钮与无痕端到端自检：
   - 调用 `diagnoseClaudeMem()` 依次校验 `config`、`worker`、`storage_roundtrip`（写入探针 → 查回核验 → `finally` 必删零残留）与 `observer_model`（发极轻量真实请求并脱敏报告状态），返回结构化 `ClaudeMemDiagnosticsResult`；
   - 记忆设置页主卡片右上角常驻「检测」按钮，正常与异常态均可点击并内联展示分项诊断面板。
10. 全仓 `pnpm typecheck`、`pnpm lint`、`pnpm architecture:check --changed` 及 `claude-mem-unified-memory` / `claude-mem-settings-drawer-ui` / `zcode-protocol` 回归测试通过。
11. 多项目二级目录、全类型分类筛选与直达按项目清理缩容（§2.11）：
    - 异步加载 `projects` 到达后，项目记忆浏览区立即渲染项目列表（不再冻结空数组），且每个项目准确显示来自 SQLite 的总条数（`observations + prompts + summaries`）而非 Worker 字符串数组导致的 `0`；
    - 一级视图显示每个项目一行 + 右侧「清理」按钮（带 `AlertDialog` 二次确认），确认清理后仅清空目标项目并 `VACUUM` 缩容，刷新列表与 DB 大小；点击项目行进入二级明细视图，顶部显示 `← 所有项目` 面包屑、类型分类筛选下拉框（含 `所有类型` 及 `提示词`/`摘要`/`发现`/`错误修复`/`变更`/`功能` 等各类型实时精确计数，切换某一类型后其余类型计数不归零）、项目内搜索与「清理本项目」；
    - 每条记忆带类型徽章，点击删除单条 `prompt` / `summary` / `observation` 时按 `recordKind` 精准删除对应表记录，绝不误删其他表同数字 ID 记录；
    - 10 套语言包全补齐，修改 React 组件后 Oxlint（含 `react/exhaustive-deps` 与 `react/rules-of-hooks`）零新增告警。
