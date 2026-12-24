# 方案 / 产物突显展示块（原 EnterPlanMode / ExitPlanMode）

> 本规格同步 [Native / Intent 双模式治理与方案展示 / 授权浮层边界](../../../../../../docs/plan-mode-approval-boundary.md)。原 `EnterPlanMode` 自动切换已退役；`ExitPlanMode` 保留工具名与会话历史兼容，收口为对话流内**非阻塞、默认完整展开**的突显方案展示工具（不再触发阻塞审批弹窗）。

## 目标

提供一个与方法论解耦的非阻塞方案 / 产物展示工具，在 `Native` 与 `Intent` 两种模式下均可使用：

- 在对话流内以单源美化 Markdown 突显呈现方案总结、用户自定义工作流产物（如 Spec、PRD、Design、Tickets 等）及关联只读磁盘文件；
- 展示后即结束本轮交还控制权，由用户在主对话框自然回复（或配合后续 Ticket 07 画笔 ✓/✗）；
- 不再弹出重复的审批弹窗、不再用正则猜测拆分任务票、不再产生底部「待审批 / 核对提问模式」横条；
- 权限把关完全收敛到 `Intent` 模式的意图层物理隔离（主 Agent 禁止直接修改项目源码；未获本轮授权运行非只读命令时弹本地化「允许本轮运行命令」浮层，提供三选项「只允许这一条（`allowOnce`，仅放行本条）/ 允许本轮运行命令（`allowTurn`，批准后本轮其余命令按 Settings 执行策略运行、本轮结束自动收回）/ 拒绝」）与派发可写执行层 Worker 触发的**本地化派发确认浮层**。

## 工具契约

### `EnterPlanMode`（退役）

- `Native` / `Intent` 模式切换严格由用户在输入框控制，不再由模型通过工具自动切换。
- 默认主会话 `tools` 列表不再注册 `EnterPlanMode`；如历史会话或旧脚本调用，稳定返回已退役提示，请用户在输入框手动切换 `Native` / `Intent`。

### `ExitPlanMode`（非阻塞方案 / 产物突显展示工具）

- 名称：`ExitPlanMode`（保留既有工具名以兼容会话历史、压缩续传与消息流渲染映射）。
- 输入：
  - `plan: string`（必填）：向用户呈现的完整摘要、方案或工作流产物正文（Markdown）。
  - `label?: string`（可选）：单一自由卡片标签（如 `"Plan"`、`"Spec"`、`"Tickets"`、`"PRD"`、`"Design"`），缺省按兼容 `stage` 推导或回退 `"Plan"`。
  - `artifacts?: string[]`（可选）：关联的只读磁盘文件路径，允许**工作区内任意已存在的合法文件 + 独立实验目录 + 会话 Gen UI 目录**（逐路径 `realpath` 校验防 `..`/符号链接/联接点逃逸、排除目录、拒绝子代理提交）。不再依赖已移除的 `planArtifactDirectories` 设置。
  - `stage?: "plan" | "spec" | "tickets"`、`hasNextStage?: boolean`、`intentGrant?: ...`、`allowedPrompts?: ...`（可选，静默向后兼容解析）：不再用于驱动审批弹窗按钮分叉，也不再产生任何意图租约。
- 可用模式：**`Native` 与 `Intent` 均可直接调用**（`disallowedTools` 与 `readOnlyVerify` 只读核对态仍按既有规则禁用）。
- 权限与阻塞性：
  - **`requiresUserInteraction: false`、`needsApproval: false`**（非阻塞展示，绝不进入 `pendingInteractions`，绝不产生 `Tool ExitPlanMode requires user interaction`）。
  - 执行时不再进行 `artifactVersion` 审批前哈希拒批（因已无批准按钮；只读引用校验仍在 `resolveInput` 阶段完成）。
- 收口与持久化语义：
  - 展示前/执行中仍将正文持久化至会话关联记录（兼容 compact 后 `plan_file_reference` 续传）。
  - 返回 `approved: false` / `presented: true`（保持既有输出 schema 兼容性或扩展 `presented: true`，并避免向模型伪造“用户已批准”），同时携带明确的工具结果文本与 turn control（结束本轮），确保模型**在同一轮内绝不继续擅自写源码或派发可写 Worker**，而是等待用户下一轮自然回复。
  - 如旧历史记录中存在已完成的 `ExitPlanMode` 调用，UI 直接按同一非阻塞突显文档卡片渲染。

## 模型可见说明规范（严格遵循 ZCode 原生提示词风格）

所有 provider-visible 提示保持全英文、克制、短判据 + GOOD/BAD 正反例 + 互斥边界：

- 明确 `ExitPlanMode` 可在 `Native` 与 `Intent` 两种模式下直接以突显卡片呈现方案、总结或工作流产物，**调用后立即结束本轮等待用户在对话中自然回复**（不要告诉用户“点击批准按钮”）。
- 明确 **不调用反例**：简单单行修复、明确小改动、纯查仓问答、实验目录内小实验/原型直接完成，不要滥用展示卡片。
- 明确 **调用正例**：中大型改动动手前需要呈现方案对齐、用户自定义工作流/Skill 产出待查看文档或任务清单。
- 明确与 `AskUserQuestion` 互斥：需要用户做选项澄清的短问句用 `AskUserQuestion`；完整方案/产物展示用 `ExitPlanMode`。
- 严禁强推 `Spec → Tickets` 两段方法论或保留 `err on the side of planning`。

## `Intent` 模式轮内提醒（缓存安全）

- **三层缓存严隔离**：`Native` / `Intent` 状态与独立实验目录路径**绝不写入冻结的 `system[0..2]`**，一律通过尾部 `<system-reminder>` / MCS 注入，保证切换模式前后主模型 `system + tools` 请求前缀逐字节一致。
- **主会话 `Intent` 提醒**（沿用原生 5 轮间隔、每 5 次完整一次与 compact 重发机制）：
  - **双模式命名与切换指引（2026-12-23）**：Full 与 Sparse reminder 均明确输入框两档模式为 **`Native`**（原生模式，主代理直接按会话执行策略 `Build / Guarded / YOLO` 运行）与 **`Intent`**（意图层模式）；用户希望主代理直接改项目文件而不派 Worker 时，引导用户切到输入框 **`Native`** 模式，并说明 `Build / Guarded / YOLO` 是执行权限策略、不是与 `Intent` 并列的输入框模式名，禁止编造「Build 模式 / 执行模式」档位。
  - **禁止试探性写项目文件（2026-12-23）**：Full 与 Sparse 均明确强调——目标是项目文件（独立实验目录与会话 Gen UI 目录之外）时，绝不先试探性调用 `Write` / `Edit` / `MultiEdit` / `ApplyPatch` 碰壁制造失败记录，第一步就直接调 `Agent` 派发执行层 Worker 交用户确认；若用户显式要求「不派子代理直接改项目文件」，同样不先试调 `Write`，直接说明 `Intent` 禁止主代理直写项目文件并引导切到输入框 `Native` 模式（仅改尾部 reminder，严守 `system-prompt-contract.md` 冻结前缀契约，不动 `write.ts` 未读保护规则）。
  - **Full reminder**：简明英文说明当前处于 `Intent` 模式（严格意图层 / 执行层物理分离）——主 Agent 属于意图层，只读操作、只读 `Explore` 子代理与独立实验目录 `<experimentsDir>`（及会话 Gen UI 目录）内任意文件的写/改/删免审批，适合小实验、原型、示意图与方案草稿且不污染 Git；需要呈现方案时调用 `ExitPlanMode`（非阻塞展示并结束本轮等用户自然回复）；**主 Agent 严禁直接修改实验/Gen UI 目录之外的项目文件（会被直接拒绝）**；每轮首次运行非只读命令（如运行实验目录里的原型）需用户确认一次本轮运行命令授权，之后本轮命令按执行策略运行，只用于小实验验证，不得借命令修改项目；当用户明确同意落地项目改动时，通过 `Agent`（或 `SendMessage`）派发/恢复可写执行层 Worker，由用户确认后交由执行层按其执行策略完成；若用户要求主代理亲自直接改文件则提示切换 `Native`。
  - **Sparse reminder**：极简提醒（保持 `Native`/`Intent` 命名与切 `Native` 指引、实验目录路径、方案展示后等自然回复、主 Agent 禁止直接改项目源码、本轮首次运行非只读命令需用户确认一次，落地项目改动须经 `Agent` 派发可写执行层 Worker 由用户确认）。
  - **Exit reminder**（从 `Intent` 切回 `Native` 时注入一次）：告知已切回 `Native` 模式，按会话执行权限策略直接运行。
- **子会话不接收 `Intent` 主会话提醒**：已获批派发的执行层 Worker 按执行层权限与精简 Worker 系统提示独立工作；只读 `Explore` 保持原有只读提醒。

## UI 呈现契约

- 单源渲染组件：`packages/ui/src/ToolCallBlocks/renderers/switch-mode.tsx`（`SwitchModeToolCallBlock`），`ElicitationDialog.tsx` 不再渲染计划审批分支。
- **默认完整展开**：方案卡片进入消息流时默认显示完整美化 Markdown 正文（复用 `MessageResponse`）；卡片右上角提供「收起 / 展开」切换、低调的「在侧边栏打开」图标按钮（按需打开侧边栏对照）与「复制」按钮。
- **头部极简**：仅展示单一自由 `label` 标签；不再叠加硬编码 `[需要权限]` / `实施计划` / `< 1 / 1 >`。
- **只读关联文件**：若存在 `artifacts`，卡片底部以可点击行展示文件路径（点击打开预览）。
- **无任务票正则猜测**：移除 `parsePlanReviewTickets` 及上下叠放的任务票区块。
- **无审批底部区**：不渲染任何审批/仅保存/退回修改/忽略按钮。

## 回归测试矩阵

- `core`：
  - `EnterPlanMode` 默认不再注册；
  - `ExitPlanMode` 为非阻塞（`requiresUserInteraction: false`、`needsApproval: false`），在 `Native` 与 `Intent`（含 `YOLO`）下均直接执行展示并触发结束本轮控制信号，不进入 `pendingInteractions`；
  - `ExitPlanMode` 的 `artifacts` 允许只读引用工作区内任意已存在合法文件 + 实验目录 + Gen UI 目录，拒绝 `..`/符号链接/联接点逃逸、目录与子代理；无需 `planArtifactDirectories` 配置；
  - `disallowedTools` 与 `readOnlyVerify` 仍禁用 `ExitPlanMode`；
  - `Intent` 模式主 Agent 严格物理隔离（直接改项目源码 `deny`，非只读命令本轮首次确认一次、批准后按执行策略运行并在本轮结束收回，可写执行层 Worker 派发/恢复走本地化单次确认）、`Native` 与 Worker 中危险命令仅 `Guarded` 触发 `user-once`（`YOLO` 放行）、跨 `Native ↔ Intent` 前缀逐字节一致保持全通过。
- `runtime-reminders`：`Intent` Full / Sparse / Exit 提醒口径同步且子会话隔离。
- `Desktop V4 E2E`：非阻塞方案卡片默认完整展开美化 Markdown、单一自由 `label`、无任务票误切、无审批按钮与底部横条、可收起/展开/复制/侧边栏打开、可打开关联 `artifacts`、下一轮自然回复正常接续；R3 问答/授权浮层 4 项打磨验证。
