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

## 3. 状态所有者

- **记忆存储与配置唯一所有者**：`ClaudeMemService`（落盘于 `<zenoDataRoot>/claude-mem/`）。
- **运行时注入唯一所有者**：CLI Core `initializeClaudeMemContext` / `refreshClaudeMemAfterCompaction` / `fetchClaudeMemRulesEntry` 与 Antigravity `AntigravityClaudeMemClient`，均只消费 `CLAUDE_MEM_MEMORY_PROMPT` 和 Worker HTTP API，不存在任何回退到原生 `MEMORY.md` 的分支。

## 4. 验收场景

1. 原生对话与 Antigravity 对话在关闭 `claude-mem` 时，系统提示词中不再出现 `# Memory` 或 `# Memory, notes and feedback`，也不会在磁盘创建或读取 `memories/projects/` 或 `MEMORY.md`。
2. 开启 `claude-mem` 后，原生对话与 Antigravity 对话正常注入 `CLAUDE_MEM_MEMORY_PROMPT`、启动时间线与 5 个记忆工具。
3. 调用 `claudeMemService.uninstall({ deleteData: false })` 保留 `claude-mem.db`；调用 `claudeMemService.uninstall({ deleteData: true })` 彻底删除 `claude-mem.db` 与伴生 WAL/SHM 文件。
4. 全仓 `pnpm typecheck`、`pnpm lint`、`pnpm architecture:check --changed` 及 `claude-mem-unified-memory` / `antigravity-claude-mem-direct` 回归测试通过。
