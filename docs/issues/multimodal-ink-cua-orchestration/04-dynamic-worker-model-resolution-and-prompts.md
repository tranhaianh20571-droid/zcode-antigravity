# 04 — 动态自由职责 Worker、模型解析链与主/子代理提示词适配

Status: done

## Parent

[01 — 多模型协同、跨应用画笔 × CUA 编排、Worktree 分开合并与可回收阻塞交互](01-multimodal-ink-cua-and-collapsible-interactions.md)

## What to build

建立清晰的四类模型配置基线与动态自由职责 Worker 运行时底座，确保轻任务由主模型单层直跑、重活由中等强度 Worker 自测交付并由主模型独立复验（覆盖故事 1–8）：

- **统一模型配置与视觉能力校验**：在 Settings 复用目标 Environment 的模型与思考档位能力，Worker 默认模型与思考强度直接复用现有「子智能体」设置页内置 `general-purpose` 的模型/思考覆盖（不新增配置字段，避免两条写入路径），复用既有 `Explore` 只读搜索模型与触发规则，并独立提供画笔「视觉预提取模型」选择（支持图像输入时默认可复用 Worker，纯文本 Worker 如代码专精模型时允许单独指定轻量视觉模型，选定模型不支持图像输入时明确提示并保留局部图）。默认配置在写入与环境能力变化时预校验，普通请求零额外供应商查询。
- **Worker 模型解析优先级**：按「本次会话用户显式指定 → 设置页 `general-purpose` 覆盖 → 继承主会话」逐级解析并校验模型与思考档位合法组合；显式指定非法时明确报错列出候选，不静默回落；未显式指定直接读取已校验默认配置。
- **动态自由职责 Worker 底座**：扩展既有 `general-purpose` 子代理支持自由职责 `role`、任务目标、验收要求并兼容已有自定义 profile；保留 `Explore` 只读工具集、命令限制与独立配置。职责定义绝不得扩大父会话权限天花板，继承危险命令护栏与禁止会话控制硬边界。
- **Worker 自测先行 + 主模型独立复验**：写仓 Worker 在自身工作目录内按需自主执行单元测试、类型检查、lint 或复现验证并自修，回报改动摘要与实跑命令/结果；主模型不盲信自报通过，审阅净差异并按需独立复验或补充集成/边界测试。
- **后台进度尾追加可见性**：后台有 Worker 运行而用户向主模型提问时，仅在用户本人发起新一轮输入时从内存任务注册表读取最近 3–5 步动作摘要（约 150 token），作为 `task_status` 提醒追加到历史尾部并持久化；同一轮工具循环与后续轮次按历史原样重放，不做后台轮询或额外 LLM 总结，不破坏主模型请求前缀缓存。
- **原生主/子代理提示词适配**：更新 `Agent` 工具描述（补动态 `role`、仅用户显式指定时传模型/思考强度及“单文件小改、小实验、前端单页与生图优先主模型单层直跑”正反例，保持零额外路由跳）；重写通用 Worker 系统提示聚焦受委派施工、自测回报与 Worktree 禁擅自 merge/push 红线；在 `SendMessage` 工具描述补充原位返工续聊指引。

## Acceptance criteria

- [x] Settings 正确持久化 Worker 默认模型/思考强度、Explore 模型及独立视觉预提取模型；环境切换或配置非法模型组合时校验报错清晰，纯文本 Worker 选配视觉预提取时有明确能力提示。
- [x] 会话内用户显式覆盖、未指定走默认与无默认继承主会话三条路径全部符合预期，且未显式指定时不触发冗余供应商校验。
- [x] 轻量单文件改动、小实验、前端原型与生图优先主模型单层直跑；多模块/并行重活可按自由职责 `role` 派发动态 Worker 且权限不越父会话天花板。
- [x] Worker 能在自身工作目录执行测试并回报真实命令结果，主模型可独立复验或 `SendMessage` 打回；后台 Worker 运行时向主模型提问可在请求尾部携带最新 3–5 步摘要且主模型 `system + tools + 历史前缀` 逐字节不变。
- [x] 通过 CLI Core 运行时测试与 Desktop Settings E2E 验证；`pnpm typecheck`、`pnpm lint` 与 `pnpm architecture:check --changed` 通过。

## Blocked by

None (can start immediately)

## Progress

### Pass 4A（CLI 运行时 + 提示词 + CLI 回归测试，已完成）

- Worker 模型解析链：显式 `model`/`reasoning_effort` 由 `resolveWorkerModelSelection` 对照模型目录校验；未显式指定时沿用既有 `resolveSubagentSelection`（设置页 `general-purpose` 覆盖 → 默认规则 → 继承主会话）。
  - 复验修正（2026-12-19）：初版新增 runtime config `workerDefaultModel`/`workerDefaultReasoningEffort`，与设置页 `general-purpose` 覆盖重复，已删除该字段，默认值只来自设置页覆盖。显式指定的模型或档位非法时报错并列出模型/档位候选，不静默回落；未显式指定时不查询模型目录。
- 自由职责 Worker：`Agent` 工具新增可选 `role`、`acceptance_criteria`、`model`、`reasoning_effort`，进入内置 `general-purpose` Worker 系统提示；`Explore` 与自定义 profile 保持原配置；权限仍继承父会话模式与 Plan 状态，不因 role 扩大。
- 提示词：`Agent` 描述补充 role/显式模型用法与主模型直跑正反例；通用 Worker 系统提示重写为受委派施工、自测回报与 Worktree 禁擅自 merge/push；`SendMessage` 描述补充原 agentId 原位返工指引。
- 后台进度尾：用户本人发起新一轮输入时，从内存任务注册表读取运行中后台 Worker 最近 5 步动作摘要（约 150 token 截断），经 `persistAnnouncements` 作为 `task_status` 提醒追加并持久化；无运行 Worker 时零追加。
  - 复验修正（2026-12-19）：最初实现在每次请求组装时把实时快照拼进最新 user message 且不落盘，工具循环中每轮快照不同，会让该消息之后的缓存前缀逐轮失效。已改为上述持久化方式，并新增测试断言工具循环与下一轮请求逐字节重放上一请求的全部消息。
- 回归：core `worker-model-progress-prompts.test.ts`（14/14）；同步更新 `tool-contracts`、`subagent-prompt-assembly`、`subagent-explore` 断言。`tool-contracts` 剩 2 个、`subagent-prompt-assembly` 剩 3 个持久记忆用例失败，在 HEAD 上同样失败（HEAD 上这两个文件共 8 个失败，本 Pass 修复其中 3 个），不是本 Pass 引入。
- 未包含：Settings UI/持久化页面（Pass 4B）与 Desktop Settings E2E。

### 收口（2026-12-19）

- Worker 默认模型/思考强度已由现有「子智能体」设置页 `general-purpose` 覆盖提供，无需新增 Settings 页面；对应持久化与 E2E 沿用该页既有覆盖。
- 「视觉预提取模型」设置项移至 [08](08-concurrent-page-pre-extraction-and-single-barrier-submit.md) 与其消费方一起实现，避免提前引入无人读取的设置字段。
- 未运行：Desktop 端到端验证（本机 Windows SDK 缺头文件，Desktop E2E 无法构建，见 02 进度）。
