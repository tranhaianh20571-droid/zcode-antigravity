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
- 待做：3A-2（Review Gate 协议、`document` / `task_graph` 载荷、阶段出口与保持 Plan 态）、3B（UI 渲染、Settings 开关与目录、E2E）。
