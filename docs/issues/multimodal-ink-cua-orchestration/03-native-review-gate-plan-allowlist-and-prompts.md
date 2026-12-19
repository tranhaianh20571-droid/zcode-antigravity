# 03 — 原生通用审阅闸门（Review Gate）、Plan 专用非源码写入与提示词适配

Status: in-progress

## Parent

[01 — 多模型协同、跨应用画笔 × CUA 编排、Worktree 分开合并与可回收阻塞交互](01-multimodal-ink-cua-and-collapsible-interactions.md)

## What to build

将 Plan 审批与规划 Skill 的阶段确认收口为原生通用审阅闸门（Review Gate），打通「构思 / Spec → 拆 Tickets → 批准实施」两段规划流与非源码白名单保护（覆盖故事 39–41）：

- **原生通用审阅闸门（不绑死方法论）**：保留 `ExitPlanMode`、计划文件压缩续传与 `CreateWorkflow` 既有协议兼容；审阅闸门按数据结构渲染三类载荷——`document`（Spec/设计稿/单页 Plan，关联磁盘文件与全文/Diff 抽屉）、`task_graph`（Tickets 垂直切片、`blockedBy` 依赖边与首批可执行 frontier）与 `workflow`（复用动态工作流时间线）。复用 #02 的可回收交互壳，审批卡片只返回产物版本、动作、意见与交互 ID，不直接启动任务。
- **阶段出口与保持 Plan 态**：Spec 审阅提供「批准并继续拆票」「批准并直接实施」「仅保存」「退回修改」；Tickets 审阅提供「按依赖开始实施」「仅保存」「退回修改」。只有明确批准实施才退出 Plan 恢复底层权限模式；保持规划或仅保存绝不授予源码写入权限。
- **权限结构精简与 Plan 自动切入开关**：保留原生「Plan 复选开关 + `build` / `guarded` / `yolo` 三档单选」，在 Settings 增加「新会话默认权限模式」「允许模型自动进入计划模式（`EnterPlanMode`）」「Plan 规划节奏（自适应 / 经典单段 / 严格两段）」与规划白名单目录配置。
- **Plan 专用非源码产物写入与防越权校验**：在 Plan 态下通过专门的产物写入能力放行规划文档白名单（内置 plans、项目 issue/spec、指定 `.scratch` 或自选 tracker 目录）、会话隔离的 Gen UI 可视化输出目录与生图工具；对目标路径做规范化并校验实际父目录、符号链接与 Windows 联接点，严格拒绝源码、可执行配置、任意命令、MCP 或子代理越权写入。
- **三层触发机制**：① 支持 Skill frontmatter 显式声明审阅闸门类型并零侵入桥接第三方规划 Skill（如 `/to-spec`、`/to-tickets`、OpenSpec）；② Plan Mode 按复杂度自适应单段/两段；③ 按 Settings 规划节奏运行。保持跨模式主模型 `tools` 静态不变，不破坏 Prompt Cache。
- **原生提示词同步适配（严守英文精炼与缓存分层规范）**：更新行为收尾与行动指令（明确不覆盖探讨对齐与规划审阅断点）、修正 `EnterPlanMode` 过期审批句并补齐轻改/前端/生图/小实验反例、更新完整与简短 Plan 轮内提醒（声明专用产物写入与两段 Review Gate）、更新 `AskUserQuestion` 互斥边界与 Session Skill 引导桥接句。

## Acceptance criteria

- [ ] 单段 Plan 审批、两段（批准 Spec 后留在 Plan 态拆 Tickets → 批准 Tickets 后退出 Plan 实施）、仅保存、直接实施、Refine 退回修改与 Skill 桥接全部端到端跑通。
- [ ] Plan 态允许通过专用能力写入白名单规划文档、会话 Gen UI 目录与生图输出；通过路径遍历、符号链接、Windows 联接点、Shell 命令、MCP 或子代理尝试修改项目源码均被明确拒绝。
- [ ] 关闭「允许模型自动进入计划模式」开关后，模型无法自动切入 Plan，只能由用户手动切换；跨模式切换前后主模型 `system + tools` 请求前缀逐字节不变。
- [ ] 审阅卡片完整复用 #02 的收起胶囊、草稿保留、只读核对旁路与批准前产物版本重校。
- [ ] 通过 CLI Core 运行时测试与 Desktop V4 E2E 验证；`pnpm typecheck`、`pnpm lint` 与 `pnpm architecture:check --changed` 通过。

## Blocked by

- [02 — 阻塞弹窗可回收胶囊、语音恢复与只读核对旁路](02-collapsible-blocking-interactions-and-readonly-verify.md)

## Progress

- 2026-12-19 Pass 3A-1（CLI）：Plan 态白名单写入（`.zcode/plans/`、`docs/issues/`、`.scratch/`、会话偏好 `planArtifactDirectories`、会话 Gen UI 目录；realpath 包含判定覆盖 `..`、符号链接与联接点，仅文档/数据扩展名，子代理/Bash/MCP 不放宽，白名单内仍按底层 build/guarded/yolo 判定）；`planAutoEnterEnabled` 开关（false 时拒绝 EnterPlanMode，tools 不变）；Finishing/ACT、EnterPlanMode、Plan 提醒、AskUserQuestion、Skill 引导提示词适配。
  - 复验修正：初版提醒要求「每个审阅点调用 ExitPlanMode」，但当前 ExitPlanMode 批准即退出 Plan，会导致批准 Spec 后直接实施；已改为把 Spec 与 Tickets 写成规划产物并在同一次审阅提交，两段审阅措辞由 3A-2 随阶段出口一起恢复。
  - 验证：core 相关测试 144/144；`context-builder` 3 个 Memory fixture（CRLF）失败在 HEAD 上同样失败；`pnpm typecheck`、`pnpm lint`（0 error）、`pnpm architecture:check --changed`、bootstrap tsc 通过。
- 2026-12-19 Pass 3A-2（CLI 运行时 + V4 协议 + 回归测试）：`ExitPlanMode` 新增可选 `stage`（plan/spec/tickets）与 `artifacts`（按 3A-1 白名单校验，越界/不可读在审批前报工具错误）；归一化入参附带 `reviewGate = { stage, view: "document"|"task_graph", artifacts: [{ path, contentHash }] }`；V4 plan approval pending payload 增加可选 `reviewGate`、`resolveInteraction.answer` / legacy user input response 增加 `reviewAction`；`artifactVersion` 由计划正文与产物内容哈希组合计算，registry 对 ExitPlanMode 动态复算当前版本并拒绝旧 `expectedArtifactVersion`，handler 执行前再次核对产物哈希；stage × action 出口按设计落地（仅 `approveImplement`/旧批准退出 Plan；`approveContinue`/`saveOnly`/`refine` 保持 Plan，`saveOnly` 收口本轮）；ExitPlanMode 描述与 FULL/SPARSE Plan 提醒恢复两段审阅措辞；在 `00-tool-change-chain.md`、`16-plan-mode.md`、`docs/plan-mode-approval-boundary.md` 同步规则与 stage × action 表。
  - 验证见本轮报告；待做不变：3B（UI 渲染、Settings 开关与目录、E2E）。
- 2026-12-19 Pass 3A-2（CLI + V4 协议）：`ExitPlanMode` 新增 `stage`（plan/spec/tickets）与 `artifacts`；审阅载荷 `reviewGate { stage, view: document|task_graph, artifacts[{ path, contentHash }] }`；用户动作 `approveContinue` / `approveImplement` / `saveOnly` / `refine`，只有 `approveImplement` 退出 Plan；批准前按产物内容哈希复验；模型自报的 `reviewAction` / `reviewGate` 在入参解析阶段丢弃；Plan 提醒恢复两段审阅措辞。
  - 复验修正：未携带 `reviewAction` 的批准原先一律按 `approveImplement` 处理，3B 之前桌面端只有「批准」按钮，会导致批准 Spec 即退出 Plan 实施；已改为 `stage="spec"` 默认 `approveContinue` 并补测试。opencode 本轮未输出最终报告即退出，验证由复验方补跑。
  - 验证：core 相关 202 个测试中 199 通过；3 个失败分别为 `tool-contracts` 中 2 个此前已记录的失败，以及 `plan-mode-tool` 中写死 POSIX 计划文件路径的用例（`resolveApprovedPlanFilePath` 使用 `node:path` join，在 Windows 上得到反斜杠，本轮未改动该逻辑，CI 平台上预期通过，本机未能在 HEAD 上对照复跑）。bootstrap 510 个中 509 通过（唯一失败为已知的 Windows 集成终端 shell 用例）；`pnpm typecheck`、`pnpm lint`（0 error）、`pnpm architecture:check --changed`、bootstrap tsc 通过。
- 待做：在可构建 Desktop E2E 的环境中运行 `conversation-session-plan-review-gate-stages` 后关闭本 ticket。
- 2026-12-19 Pass 3B（UI + Settings + E2E）：`ElicitationDialog` 按 `reviewGate` 渲染阶段审阅卡片（阶段标签、计划正文、可点击打开的 artifacts 列表、`task_graph` 的 Markdown 标题/列表票与 `Blocked by` 依赖解析，解析失败退回 `document`）、阶段出口按钮（spec：批准并继续拆票 / 批准并直接实施 / 仅保存 / 退回修改；tickets：按依赖开始实施 / 仅保存 / 退回修改；plan：保持现有批准/拒绝并追加仅保存），并复用 #02 的收起胶囊、草稿保留、只读核对结论带入与 `artifactChanged` 提示；`V4InteractionDialogs` 经平台编辑器服务工作流打开 artifacts，并把 `reviewAction` 随 `resolveInteraction.answer` 发送。Settings 行为分组新增自动进入 Plan 开关与规划文档目录列表编辑（绝对路径、`..`、根目录就地提示且不保存），字段写入 AppSettings schema 并由 `resolveSessionRuntimePreferences` 下发 CLI。新增 Desktop E2E 用例覆盖 spec 批准继续仍保持 Plan、tickets 按依赖开始实施后退出 Plan。
  - 复验修正：普通提交路径原先按「有无反馈」推导 `reviewAction`，stage=plan 时空答案会被映射为 `approveImplement`（协议中空答案表示拒绝）；已改为 `reviewAction` 只由显式阶段按钮携带，普通提交沿用 approve/反馈兼容语义。偏好与 `nativeSearchEnhancementsEnabled` 相同，在会话物化时读取，已运行的会话不热更新。
  - 验证：`pnpm typecheck` 通过；`pnpm lint` 0 error（存量警告未新增本次改动诊断）；`pnpm architecture:check --changed` 通过（0 violations）；E2E 用例与 case-local fixture 已新增，按约束未在本机运行。
