# 通用审阅确认卡片（原 EnterPlanMode / ExitPlanMode）

> 本规格同步 [Native / Intent 双模式治理与通用审阅确认边界](../../../../../../docs/plan-mode-approval-boundary.md)。原 `EnterPlanMode` 自动切换已退役；`ExitPlanMode` 保留工具名与 V4 协议通道作为方法论中立的通用审阅与意图确认卡片。

## 目标

提供一个与方法论解耦的通用审阅与意图确认工具，在 `Native` 与 `Intent` 两种模式下均可使用：

- 展示方案总结、用户自定义工作流产物（如 Spec、PRD、Design、Tickets 等）及关联磁盘文件；
- 在 `Intent` 模式下承接主 Agent 主动发起的意图级授权申请与可写执行层 Worker 派发确认；
- 复用既有可回收胶囊、草稿保留、`/side` 只读核对、`artifactVersion` 产物哈希重校与桌面/手机双端收敛。

## 工具契约

### `EnterPlanMode`（退役）

- `Native` / `Intent` 模式切换严格由用户在输入框控制，不再由模型通过工具自动切换。
- 默认主会话 `tools` 列表不再注册 `EnterPlanMode`；如历史会话或旧脚本调用，稳定返回已退役提示，请用户在输入框手动切换 `Native` / `Intent`。

### `ExitPlanMode`（通用审阅 / 意图确认卡片）

- 名称：`ExitPlanMode`（保留既有工具名以兼容 V4 协议投影、历史记录、压缩续传与审阅交互壳）。
- 输入：
  - `plan: string`（必填）：向用户呈现的完整摘要、方案或工作流产物正文。
  - `label?: string`（可选）：自由卡片标签（如 `"Review"`、`"Spec"`、`"Tickets"`、`"PRD"`、`"Intent"`），缺省按兼容 `stage` 推导或回退 `"Review"`。
  - `hasNextStage?: boolean`（可选）：为 `true` 时卡片额外提供中性的 `approveContinue`（确认并继续下一步），不硬编码“拆票”。
  - `artifacts?: string[]`（可选）：关联的可审阅产物文件路径，支持独立实验目录、会话 Gen UI 目录与已配置的规划文档目录（逐路径 realpath 校验，越界/不可读在审批前直接返回工具错误）。
  - `intentGrant?: { scope: "experiment_exec" | "source_files" | "worker_dispatch" | "implementation"; summary: string; targetPaths?: string[] }`（可选）：在 `Intent` 模式下主动申请本 turn 有界意图租约。
  - `stage?: "plan" | "spec" | "tickets"`（可选，向后兼容）：`spec` 兼容映射为 `label="Spec", hasNextStage=true`；`tickets` 兼容映射为 `label="Tickets"`；`plan` 兼容映射为 `label="Plan"`。
  - `allowedPrompts?: { tool: "Bash"; prompt: string }[]`（可选，向后兼容）。
- 归一化载荷：
  - 附带 `reviewGate = { stage, label?, hasNextStage?, view: "document" | "task_graph", artifacts: [{ path, contentHash }], intentGrant? }`。
  - `view` 不再写死仅 `stage === "tickets"` 才为 `task_graph`；内容含可识别任务/依赖结构或兼容 `stage="tickets"` 时呈现结构化任务视图，解析失败回退 `document`。
  - 模型入参中伪造的 `reviewAction` / `reviewGate` 一律丢弃。
- 可用模式：**`Native` 与 `Intent` 均可直接调用**（移除原非 Plan 态 `mode.plan.exitOnly` 拒绝）。
- 权限：始终请求用户确认，**包括执行权限策略为 `YOLO` 的场景**（统一消除旧文档自相矛盾）。
- 出口决议（`reviewAction`）：
  - `approveImplement`（确认执行 / 缺省旧批准）：批准方案；若在 `Intent` 模式且携带或隐含实施/派发意图，授予本 turn 对应的 `IntentGrant`（不强制切离 `Intent` 模式）；在 `Native` 模式直接允许继续实施。
  - `approveContinue`（确认并继续下一步，仅 `hasNextStage === true` 或兼容 `stage="spec"` 允许）：批准当前阶段并继续停留在当前对齐流程，不授予越界源码写入权限。
  - `saveOnly`（仅保存）：保存记录并带 `plan_review_save_only` turn control 收口本轮，不授予越界写入权限。
  - `refine`（退回修改）：拒绝并把用户意见通过 `reasonSource: "plan_approval_feedback"` 持久化为真实 `user` message 供模型修订，不授予越界写入权限。
- 产物版本复验：沿用 `computeInteractionArtifactVersion` 计算 `artifactVersion`，挂起期间产物内容变更时以 `fault.interaction.artifactChanged` 拒绝旧批准并透传最新版本号供用户重审确认。
- 压缩续传：批准通过后仍将正文写入会话关联记录（优先写入实验目录或既有 `.zcode/plans/plan-${sanitizedSessionId}.md` 兼容路径），保持 compact 后 `plan_file_reference` 续传能力。

## 模型可见说明规范（严格遵循 ZCode 原生提示词风格）

所有 provider-visible 提示保持全英文、克制、短判据 + GOOD/BAD 正反例 + 互斥边界：

- 明确 `ExitPlanMode` 可在 `Native` 与 `Intent` 两种模式下直接呈现总结、工作流产物或意图授权请求，不需要“先进入 Plan 模式”。
- 明确 **不调用反例**：简单单行修复、明确小改动、纯查仓问答、实验目录内小实验/原型直接完成，不要滥用确认卡片。
- 明确 **调用正例**：中大型改动动手前需要对齐方案、用户自定义工作流/Skill 产出待确认文档或任务清单、在 `Intent` 模式下申请源码改动/跨界实验/派发可写执行层 Worker 授权。
- 明确与 `AskUserQuestion` 互斥：短澄清问句用 `AskUserQuestion`，完整方案/产物确认与意图授权必须用 `ExitPlanMode`，不要用纯文本或 `AskUserQuestion` 询问“方案是否可以开始”。
- 严禁强推 `Spec → Tickets` 两段方法论或保留 `err on the side of planning`。

## `Intent` 模式轮内提醒（缓存安全）

- **三层缓存严隔离**：`Native` / `Intent` 状态与独立实验目录路径**绝不写入冻结的 `system[0..2]`**，一律通过尾部 `<system-reminder>` / MCS 注入，保证切换模式前后主模型 `system + tools` 请求前缀逐字节一致。
- **主会话 `Intent` 提醒**（沿用原生 5 轮间隔、每 5 次完整一次与 compact 重发机制）：
  - **Full reminder**：简明英文说明当前处于 `Intent` 模式（意图层）——只读操作与独立实验目录 `<experimentsDir>`（及会话 Gen UI 目录）内任意文件的写/改/删免审批，适合小实验、原型、示意图与方案草稿且不污染 Git；触碰项目源码、非只读跨界命令或派发可写执行层 Worker 时，用一次意图/派发确认获得授权而非逐条打断；派发只读 `Explore` 免确认。
  - **Sparse reminder**：2–3 句极简提醒（保持实验目录路径、源码需意图确认、可写 Worker 需派发确认）。
  - **Exit reminder**（从 `Intent` 切回 `Native` 时注入一次）：告知已切回 `Native` 模式，按会话执行权限策略直接运行。
- **子会话不接收 `Intent` 主会话提醒**：已获批派发的执行层 Worker 按执行层权限与精简 Worker 系统提示独立工作；只读 `Explore` 保持原有只读提醒。

## Runtime 与事件

- `SessionModePort` 与 `SessionModeChanged` 事件扩展支持 `governanceMode: "native" | "intent"`（`planEnabled` 保持派生兼容 `governanceMode === "intent"`）。
- `AgentRuntime` 持有本 turn 的 `IntentGrant` 内存表，并在 turn 完成、取消或切回 `Native` 时清空。
- 桌面 continuous 与手机 replayable 均消费同一权威 `SessionProjection` 与 `pendingInteractions`。

## 回归测试矩阵

- `contracts`：新 `ExitPlanMode` 输入字段（`label`、`hasNextStage`、`intentGrant`）与旧 `stage` 兼容校验。
- `core`：`EnterPlanMode` 默认不再注册；`ExitPlanMode` 在 `Native` 与 `Intent` 下均可调用且在 `YOLO` 下仍请求确认；`Intent` 模式下实验目录任意扩展名写/改/删放行、越界路径走 `ask`、批准 `allowIntent` 后同 turn 免重复弹窗、危险命令仍 `user-once`、turn 结束清空租约；跨 `Native ↔ Intent` 切换 `system + tools` 前缀逐字节一致。
- `runtime-reminders`：`Intent` Full / Sparse / Exit 提醒注入与子会话隔离测试；无 `planReviewRhythm` 残留。
