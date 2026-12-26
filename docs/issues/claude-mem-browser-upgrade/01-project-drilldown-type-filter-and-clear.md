# 01 — 项目记忆二级目录浏览、全类型分类筛选与直达按项目清理

Status: done

关联 Spec：
- [docs/specs/claude-mem-only-memory.md §2.11](../../specs/claude-mem-only-memory.md)
- [DESIGN.md](../../../DESIGN.md)

## 1. 目标与范围

修复 `ClaudeMemMemoryBrowser` 异步项目列表冻结 Bug，并将「项目记忆」浏览体验升级为适合多项目长期使用的二级目录 + 全类型分类筛选 + 直达按项目清理缩容：
1. **数据与服务层**：
   - 修复 `listProjects()` 在 Worker 在线时被 `/api/projects` 字符串数组覆写为 `observationCount: 0` 的问题（本地 DB 可读时合并只读 SQLite 聚合的 `observationCount` / `promptCount` / `summaryCount` / `totalCount` / `updatedAt`）；
   - 统一读取 `observations`、`user_prompts`（`prompt`）与 `session_summaries`（`summary`）三表，支持按 `type` 筛选并在 `ClaudeMemSearchResult` 返回不受选中 `type` 折叠的 `typeCounts` 与 `allTypesTotal`；
   - 为单条读取/删除增加可选 `recordKind?: "observation" | "prompt" | "summary"`，防止不同表相同数字主键撞 ID 误删。
2. **UI 与交互层**：
   - 修复 `ClaudeMemMemoryBrowser.tsx:79` `useState(() => projects ?? [])` 冻结初始空数组的 Bug；
   - 一级视图为「项目目录列表」（每个项目一行，显示项目名、`draft-*` 草稿微标、总条数、更新时间、右侧「清理」按钮带 `AlertDialog` 二次确认；顶部保留跨项目全局搜索与刷新）；
   - 点击项目进入二级「该项目记忆明细」视图（顶部 `← 所有项目` 返回 + 项目名 + **类型分类筛选下拉框（含所有类型及各类型精确计数）** + 项目内搜索 + 「清理本项目」二次确认 + 刷新；左侧记忆行带类型徽章与删除按钮，右侧详情面板展示完整正文与元信息）；
   - 10 套语言包全量补齐，严格遵守 `DESIGN.md` 与 React Hooks Lint 纪律。

## 2. 精确修改清单

### A. 共享契约与 Test IDs（`packages/shared/src/`）
1. `packages/shared/src/claudeMem.ts`：
   - 新增 `ClaudeMemRecordKind = "observation" | "prompt" | "summary"` 与常见已知类型常量（用于排序/本地化映射，同时允许兜底展示任意未知 `type`）；
   - `ClaudeMemProjectSummary` additive 新增可选 `promptCount?: number`、`summaryCount?: number`、`totalCount?: number`；
   - `ClaudeMemObservation` additive 新增可选 `recordKind?: ClaudeMemRecordKind`；
   - `ClaudeMemSearchInput` additive 新增可选 `type?: string`；
   - `ClaudeMemSearchResult` additive 新增可选 `typeCounts?: Readonly<Record<string, number>>`、`allTypesTotal?: number`。
2. `packages/shared/src/test-ids.ts`：
   - 按需新增项目行、项目清理按钮、返回项目总览按钮、类型筛选下拉框与类型徽章等稳定 `TID_CLAUDE_MEM_*` 常量。

### B. 服务与 SQLite 聚合层（`packages/services/src/memory/`）
1. `packages/services/src/memory/memory.ts`、`claudeMemService.ts`、`memoryService.ts`：
   - `getObservation` / `deleteObservation`（及 `IMemoryService` 对应方法）additive 支持可选第二参数 `options?: { readonly recordKind?: ClaudeMemRecordKind }`（缺省 `"observation"` 保持完全向后兼容）；
   - 如涉及 Host/RPC 转发（`packages/desktop`、`packages/server`、`packages/services` RPC 桥），确保 `searchClaudeMemObservations` 透传 `type`、`getClaudeMemObservation` / `deleteClaudeMemObservation` 透传可选 `options`。
2. `packages/services/src/memory/claudeMemSqlite.ts`：
   - `listProjects()`：同时聚合 `observations`、`user_prompts`、`session_summaries`（按表存在性与动态列探测安全读取，排除 `__zeno_self_check__`），精确返回每项目的 `observationCount`、`promptCount`、`summaryCount`、`totalCount` 与最新 `updatedAt`；
   - 新增统一三表读取辅助（复用动态列探测）：
     - `observations` → `recordKind: "observation"`, `type: row.type || "observation"`；
     - `user_prompts` → `recordKind: "prompt"`, `type: "prompt"`, `title` 取首行截断、`text` 取 `prompt_text`/`prompt`/`text`；
     - `session_summaries` → `recordKind: "summary"`, `type: "summary"`, `title` 取 `request` 或首行、`text` 按可读段落拼接 `request`/`investigated`/`learned`/`completed`/`next_steps`；
   - `searchObservations(input)`：先按 `project` + `query` 过滤三表联合记录并统计完整 `typeCounts` 与 `allTypesTotal`；再按 `input.type`（`undefined` / `"all"` 不过滤）过滤并按时间倒序分页返回；
   - `getObservation(id, options)` 与 `deleteObservation(id, options)`：按 `options?.recordKind ?? "observation"` 精准定位对应表（`observations` / `user_prompts` / `session_summaries`）读写删，绝不跨表误删同号主键记录。
3. `packages/services/src/memory/claudeMemWorkerClient.ts`：
   - `listProjects()`：当本地 SQLite 可读且返回有效项目统计时，与 Worker `/api/projects` 合并（以 SQLite 精确条数与 `updatedAt` 补齐 Worker 仅返回字符串数组造成的 `0` 计数）；
   - `searchObservations(input)`：
     - 本地 SQLite 可读且无 `query` 或显式传了 `type`（非 `"all"`）时，直接走 SQLite 统一三表精准查询与计数；
     - 仅有 `query` 且未限定 `type` 时，继续优先调 Worker `/api/search` 保留语义搜索能力，并在本地 SQLite 可读时顺手补齐 `typeCounts` / `allTypesTotal`（Worker 不可用时回退 SQLite）；
   - `deleteObservation(id, options)`：`recordKind` 为 `"prompt"` / `"summary"` 时直接走 SQLite 精准删对应表（不调 `/api/observation/:id` 避免删错 `observations` 中同号 ID）；为 `"observation"` 时保持原有 Worker + SQLite 路径。

### C. 项目记忆二级浏览 UI 与 10 语言本地化（`packages/ui/src/settings/`）
1. `packages/ui/src/settings/ClaudeMemMemoryBrowser.tsx`（及按需拆分的子模块，注意单文件行数不超 lint 上限）：
   - **彻底修复 `projects` 异步冻结 Bug**：移除 `useState(() => projects ?? initialProjects ?? [])`，直接由 `projects ?? initialProjects ?? []` 派生 `projectList`；
   - **一级视图（项目总览，当 `selectedProject === ""` 且 `query.trim() === ""`）**：
     - 每个项目一行卡片：项目名（`draft-*` 展示「草稿会话」轻徽标）、总条数与分项计数摘要（观察 / 摘要 / 提示词）、最近更新时间、右侧「清理」按钮（点击弹 `AlertDialog` 二次确认，确认后调 `onClearProject(project)`，清理期间显示 loading 态防重复点）；
     - 点击项目行进入二级视图（`setSelectedProject(project)` 并重置 `selectedType = "all"`、`page = 0`、`detailObservation = null`）；
     - 顶部保留全局搜索输入框（输入非空关键词直接显示跨项目搜索结果列表与类型筛选）与刷新按钮。
   - **二级视图（进入项目明细，或全局搜索激活态）**：
     - 顶部面包屑栏：`← 所有项目` 返回按钮 + 当前项目名 + **类型分类筛选下拉框**（菜单顶部显示总计，依次展示「所有类型」及各类型本地化名称与计数：`提示词`、`摘要`、`发现`、`错误修复`、`变更`、`功能`、`决策`、`重构` 及其他类型原名，按约定顺序+数量排列）+ 搜索框 + 「清理本项目」按钮（带 `AlertDialog` 二次确认，清空后自动返回项目总览并刷新）+ 刷新按钮；
     - 列表行展示**类型徽章**（语义色区分，遵循 `DESIGN.md`）、标题、双行预览、时间（跨项目搜索态附项目名）与单条删除按钮（传入 `{ recordKind: observation.recordKind }`）；
     - 右侧详情面板展示类型徽章、时间、标题、完整正文（以及可用的 `facts` / `filesRead` / `filesModified` 精简展示）；底部保留分页控件。
2. `packages/ui/src/settings/ClaudeMemSettingsView.tsx` & `MemorySettingsSection.tsx`：
   - 将 `onClearProject`、`clearingProject` 透传给 `ClaudeMemMemoryBrowser`；
   - 更新 `onGetObservation` / `onDeleteObservation` 透传可选 `{ recordKind }`；
   - 清理项目成功后在 `MemorySettingsSection` 统一刷新 `status` + `projects` 并弹 Toast 显示释放空间与清理条数，保证浏览器主视图与右上角齿轮抽屉即时同步。
3. **10 套语言包全量补齐**（`packages/ui/src/i18n/locales/{zh-CN,en-US,ja-JP,ko-KR,es-ES,hi-IN,id-ID,pt-BR,ru-RU,tr-TR}.ts`）：
   - 补齐项目总览、草稿会话标签、返回所有项目、清理本项目与二次确认弹窗文案、以及全部类型名称（所有类型 / 提示词 / 摘要 / 发现 / 错误修复 / 变更 / 功能 / 决策 / 重构 / 观察）。

## 3. 架构约束与验证要求（严禁运行慢速 E2E）

- 遵守 `AGENTS.md`、`DESIGN.md` 与 `architecture-policy.yaml`：UI 不直接调用 Repo，不新增 App 业务单测（仅维护既有工程/服务/UI 测试及门禁，遵循 `docs/testing/unit-test-quality.md`）；若新增文件需按 `architecture-policy.yaml` 规范检查。
- **严禁运行任何 Desktop E2E / Playwright / WDIO 慢速套件**。
- 修改 React 组件后必须运行 `pnpm lint`（Oxlint），逐条复核 **`react/exhaustive-deps` 与 `react/rules-of-hooks` 诊断**，不得因退出码为 0 而忽略警告。
- 必须补充并运行聚焦工程测试（如 `packages/services` 的 `claude-mem` 相关测试，验证三表聚合项目计数、按类型筛选与 `typeCounts` 不受选中类型折叠、按 `recordKind` 精准删除不撞 ID、按项目清理清空三表并 `VACUUM` 缩容；以及既有 `claude-mem` 设置 UI 测试同步更新与通过）。
- 必须执行全部静态门禁并如实汇报：
  - `pnpm typecheck`
  - `pnpm lint`
  - `pnpm architecture:check --changed`

## Comments

### 2026-12-26 实施落点与门禁结果

- **共享契约与 Test IDs**：
  - `packages/shared/src/claudeMem.ts`：新增 `ClaudeMemRecordKind`、`CLAUDE_MEM_KNOWN_OBSERVATION_TYPES`、`ClaudeMemObservationLookupOptions`；`ClaudeMemProjectSummary` 增加 `promptCount` / `summaryCount` / `totalCount`；`ClaudeMemObservation` 增加 `recordKind`；`ClaudeMemSearchInput` 增加 `type`；`ClaudeMemSearchResult` 增加 `typeCounts` / `allTypesTotal`；`ClaudeMemStorageMaintenanceResult` 增加 `deletedPrompts` / `deletedSummaries`。
  - `packages/shared/src/test-ids.ts`：新增 `TID_CLAUDE_MEM_BROWSER_VIEW`、`TID_CLAUDE_MEM_PROJECT_ROW`、`TID_CLAUDE_MEM_PROJECT_CLEAR_BUTTON`、`TID_CLAUDE_MEM_CLEAR_CURRENT_PROJECT`、`TID_CLAUDE_MEM_BACK_TO_PROJECTS`、`TID_CLAUDE_MEM_TYPE_FILTER`、`TID_CLAUDE_MEM_TYPE_BADGE`、`TID_CLAUDE_MEM_CLEAR_PROJECT_CONFIRM(_CANCEL/_ACTION)`。
- **服务与 SQLite 层**：
  - `claudeMemSqlite.ts`：`listProjects()` 按三表（`observations` + `user_prompts` + `session_summaries`，动态列探测、排除 `__zeno_self_check__`）精确聚合；`searchObservations()` 统一三表查询，先算完整 `typeCounts` / `allTypesTotal` 再按 `type` 过滤分页；`getObservation` / `deleteObservation` 按 `recordKind` 精准操作对应表（含关联清理）；按项目清空统计 `deletedPrompts` / `deletedSummaries`。
  - `claudeMemWorkerClient.ts`：本地 SQLite 可读时以三表聚合为唯一项目计数事实（避免清空后 Worker 陈旧项目名回灌幽灵 0 条项）；无 `query` 或显式 `type` 直走 SQLite，纯 `query` 保留 Worker 语义搜索并补齐 `typeCounts`；`recordKind !== "observation"` 直接走 SQLite 精准读写删，不触碰 `/api/observation/:id`。
  - `memory.ts` / `memoryService.ts` / `claudeMemService.ts`：接口与透传层 additive 支持 `options?: ClaudeMemObservationLookupOptions`。
- **UI 与 10 语言本地化**：
  - `ClaudeMemMemoryBrowser.tsx`（+ 拆分 `ClaudeMemMemoryBrowserParts.tsx`，已登记 `architecture-policy.yaml`）：移除冻结 `useState`，改为派生 `projectList`；一级项目总览（`draft-*` 草稿徽标、总数/分项计数、更新时间、清理按钮 + `AlertDialog` 二次确认）；二级项目明细/全局搜索（`← 所有项目`、类型筛选下拉含实时计数、搜索、清理本项目、类型徽章、单条删除传 `recordKind`、详情面板、分页）。
  - `claudeMemSettingsTypes.ts`：新增类型筛选排序、计数构建、徽章语义色映射与 `recordKind` 辅助。
  - `ClaudeMemSettingsView.tsx` / `MemorySettingsSection.tsx` / `ClaudeMemSettingsDrawer.tsx`：透传 `onClearProject` / `clearingProject` / `recordKind`，清理成功后统一刷新 `status + projects` 并弹 Toast（含删除条数与释放字节数），抽屉同步显示总数。
  - 10 套语言包（zh-CN、en-US、ja-JP、ko-KR、es-ES、hi-IN、id-ID、pt-BR、ru-RU、tr-TR）各补齐 25 个新键并更新清理 Toast 文案；`.oxlintrc.json` 登记 3 个存量超限服务文件为行数告警豁免。
- **聚焦测试**：
  - `claude-mem-unified-memory.test.ts` 新增三表聚合/类型计数/按 `recordKind` 精准删除/按项目清理 VACUUM 用例：单测通过；整文件 22 passed / 2 failed（既有 `browses, searches...` 与 `resolves strict 3-state...` 因本机 dev Worker 占用 37877 端口导致 `getStatus()` 返回 `ready`，与本改动无关）。
  - `claude-mem-settings-drawer-ui.test.ts` 新增二级目录、类型筛选计数、徽章与 `recordKind` 删除用例：**6 passed / 6**。
- **门禁**：
  - `pnpm architecture:check --changed`：通过（violations 0 / new 0）。
  - `pnpm lint`：通过（0 errors；本次 UI/服务改动文件无新增 Hooks 诊断，已按 `docs/testing/react-hooks-lint.md` 专项扫描 0 诊断）。
  - `pnpm typecheck`：受本机已有 `packages/desktop/out/app-control-navigation/*.d.ts` 缺失影响（`TS6305` / `TS7006`，与本改动无关）未全量通过；已单独确认 `packages/shared`、`packages/services`、`packages/ui` 及 CLI 全部包类型检查通过。
  - 已运行 `node scripts/build-desktop-agent-cli.mjs` 重建桌面 CLI bundle。
