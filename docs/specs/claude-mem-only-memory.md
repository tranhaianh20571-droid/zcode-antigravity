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
5. **Windows Bun 内存泄漏风险一键升级**
   - 当本机桌面检测到 `bunLeakWarning === true`（Windows 且 Bun 版本 `< 1.4.5`）时，记忆设置页的警告横幅右侧提供「一键升级」按钮（`TID_CLAUDE_MEM_UPGRADE_BUN`），仅在本机桌面且 Host 暴露 `upgradeClaudeMemBun` 时展示；远程设备与只读态不执行升级。
   - 状态与动作唯一所有者：`ClaudeMemService.upgradeBun()`（经 `IMemoryService.upgradeClaudeMemBun()` 暴露给 UI），内部按单飞（single-flight）去重，并发点击共享同一升级任务，不并行启动多次 `bun upgrade`。
   - 升级顺序与 Windows 文件锁安全边界：
     1. 若当前尚未检测到 Bun，则复用 `#ensureBunInstalled()` 安装最新版本；
     2. 若当前已配置、已启用且 Worker 正在运行（健康或 PID 存活），先停止 Worker 并轮询等待旧进程退出（最多 2 秒），避免 Windows 锁定 `bun.exe` 导致覆写失败或升级后旧进程继续泄漏内存；
     3. 对检测到的同一 `bun.path` 执行 `bun upgrade`（超时复用 `installTimeoutMs`，默认 120 秒）；失败时尽力恢复原先运行中的 Worker，再抛出带命令输出摘要的 `CLAUDE_MEM_BUN_UPGRADE_FAILED`；
     4. 重新探测 `bun.path` 与 `--version`；若升级后仍不存在或仍低于 Windows 安全下限 `1.4.5`（例如被 PATH 中旧副本遮蔽或源未更新），恢复原先运行中的 Worker 并抛出明确诊断错误，不静默吞掉；
     5. 升级达标后，若升级前 Worker 处于运行态则用新版本 Bun 重新启动 Worker，并返回最新 `ClaudeMemStatus`（`bunLeakWarning: false`）。
   - UI 反馈：升级期间按钮进入禁用态并展示「升级中…」；成功后立即刷新状态消除警告横幅并弹出完成提示；失败时在当前视图错误区展示失败原因并保持警告横幅以便重试。
6. **统一托管新版 `claude-mem`（>= 17.5.0）、彻底移除 Chroma 并支持检查更新与受控自动更新**
   - **托管源唯一化**：`detectClaudeMemPlugin` 仅识别显式配置路径或 Zeno 独立托管目录 `<zcodeHome>/v2/claude-mem`（通过 `bun add claude-mem@latest --production` 安装），不再回退复用 `~/.claude/plugins` 下的旧版缓存（例如仍依赖 Chroma 的 `17.2.4`）。
   - **彻底移除 Chroma、默认开启本地语义检索**：
     - 共享契约、配置生成与服务状态中移除 `chromaEnabled` / `CLAUDE_MEM_CHROMA_ENABLED` / `setChromaEnabled`；改写已有 `settings.json` 时同步清理顶层与 `env` 中残留的 Chroma 键。
     - 新版内置基于 SQLite + `embedding-host.cjs` 的本地多语言向量检索 `searchByMeaning`（`CLAUDE_MEM_SEARCH_BY_MEANING`）**默认开启（`true`）**，仍保留在设置抽屉中可随时关闭/开启。
   - **检查更新与原子一键更新**：
     - `ClaudeMemService.checkPluginUpdate({ force?: boolean })`（经 `IMemoryService.checkClaudeMemPluginUpdate` 暴露）：读取托管目录 `node_modules/claude-mem/package.json`（或 `<pluginRoot>/package.json` / 运行中 Worker `/api/health`）获取当前版本，并查询 npm registry `latest` 元数据（默认 12 小时内存缓存，`force: true` 强制刷新），计算 `updateAvailable`、`isMajorUpgrade` 与 `canAutoUpdate`（仅同主版本可静默自动更新，跨主版本提示手动确认）。
     - `ClaudeMemService.upgradePlugin()`（经 `IMemoryService.upgradeClaudeMemPlugin` 暴露，单飞去重 `#pluginUpgradeFlight`）：
       1. 先在临时 staging 目录执行 `bun add claude-mem@latest --production` 并校验 `worker-service.cjs` 存在与版本号有效（失败直接清理 staging，不中断当前运行中的 Worker）；
       2. 停旧 Worker 并轮询等待旧 PID 退出（最多 2 秒），在切换前将现有 `claude-mem.db` 备份至 `<dataDir>/backups/`（仅保留最近 3 份，防止备份堆积）；
       3. 原子将原托管目录重命名为 `.prev-<ts>`，再将 staging 重命名为正式托管目录；任一步失败立即回滚并恢复旧 Worker；
       4. 清理旧配置中的 Chroma 残留字段、按升级前状态重启新版本 Worker，返回最新 `ClaudeMemStatus`。
   - **Zeno 托管层受控后台自动更新（默认开启）**：
     - 保持写入插件环境的 `CLAUDE_MEM_AUTO_UPDATE="false"`，禁止插件自行运行面向 Claude Code 的外部更新器；
     - 在 Zeno 托管配置中持久化 `autoUpdateEnabled`（**默认 `true`**，设置抽屉可开关），由 `ClaudeMemService` 调度：Host 启动延迟检查（30 秒后首次，之后按 24 小时持久化节流 `<dataDir>/update-state.json`），且启动时顺带清扫历史异常残留的 `.claude-mem-staging-*` / `.prev-*` 临时目录；
     - 仅在已配置、已启用、`autoUpdateEnabled !== false` 且检测到**同主版本更新**（`canAutoUpdate === true`）时静默执行 `upgradePlugin()`；跨主版本仅更新状态供 UI 提示手动升级；Host `dispose` 时彻底销毁调度定时器。

## 3. 状态所有者

- **记忆存储与配置唯一所有者**：`ClaudeMemService`（落盘于 `<zenoDataRoot>/claude-mem/`），同时拥有 `upgradeBun()`、`checkPluginUpdate()`、`upgradePlugin()` 的单飞生命周期、托管目录原子切换、DB 升级前备份与后台自动更新定时器。
- **运行时注入唯一所有者**：CLI Core `initializeClaudeMemContext` / `refreshClaudeMemAfterCompaction` / `fetchClaudeMemRulesEntry` 与 Antigravity `AntigravityClaudeMemClient`，均只消费 `CLAUDE_MEM_MEMORY_PROMPT` 和 Worker HTTP API，不存在任何回退到原生 `MEMORY.md` 的分支。

## 4. 验收场景

1. 原生对话与 Antigravity 对话在关闭 `claude-mem` 时，系统提示词中不再出现 `# Memory` 或 `# Memory, notes and feedback`，也不会在磁盘创建或读取 `memories/projects/` 或 `MEMORY.md`。
2. 开启 `claude-mem` 后，原生对话与 Antigravity 对话正常注入 `CLAUDE_MEM_MEMORY_PROMPT`、启动时间线与 5 个记忆工具。
3. 调用 `claudeMemService.uninstall({ deleteData: false })` 保留 `claude-mem.db`；调用 `claudeMemService.uninstall({ deleteData: true })` 彻底删除 `claude-mem.db` 与伴生 WAL/SHM 文件。
4. Windows 检测到 Bun `< 1.4.5` 时：
   - 设置页警告横幅展示「一键升级」按钮；
   - 点击后服务层按「停止旧 Worker → 执行 `bun upgrade` → 复测版本 >= 1.4.5 → 重启 Worker」完成升级，状态刷新后 `bunLeakWarning` 变为 `false`、横幅消失；
   - 并发调用 `upgradeBun()` 仅执行一次底层升级命令；
   - 升级失败或升级后版本仍 `< 1.4.5` 时，原有运行中的 Worker 会被尽力恢复，且错误消息透传到 UI 供重试。
5. 新版托管、去 Chroma 与检查/自动更新：
   - 新装或重写配置默认 `searchByMeaning: true`、`autoUpdateEnabled: true`，生成配置不含 `chromaEnabled` / `CLAUDE_MEM_CHROMA_ENABLED`，且 `CLAUDE_MEM_AUTO_UPDATE` 始终为 `"false"`；
   - 仅识别 Zeno 托管目录 `<zcodeHome>/v2/claude-mem`，不再回退加载 `~/.claude/plugins` 下的旧版插件；
   - `checkPluginUpdate` 正确识别同主版本可自动更新与跨主版本需手动确认；
   - `upgradePlugin` 通过 staging 安装校验、备份 `claude-mem.db`（最多留 3 份）、停启切换并支持 staging 失败零中断与切换失败回滚；
   - `runAutoUpdateCheckIfDue` 在同主版本有更新且开启自动更新时静默升级，跨主版本或关闭自动更新时仅记录提示不自动升级；
   - 设置抽屉展示当前版本、检查更新按钮、默认开启的「本地语义检索」与「自动更新记忆引擎」开关，发现更新时展示一键更新横幅。
6. 全仓 `pnpm typecheck`、`pnpm lint`、`pnpm architecture:check --changed` 及 `claude-mem-unified-memory` / `claude-mem-settings-drawer-ui` / `antigravity-claude-mem-direct` 回归测试通过。
