# Native / Intent 双模式治理与通用审阅确认边界

> 本规格取代原 Plan Mode 单层收紧与固定 `Spec → Tickets` 节奏规格；保留文件原路径以维持仓库既有引用稳定。

## 背景与目标

为同时满足「直接高效执行」与「讨论想法、看代码、画示意图/原型、做小实验时不误改项目源码」两类真实场景，同时不以平台内置方法论限制用户自有工作流，ZCode 收口为两层解耦的治理与权限模型：

1. **会话入口模式（Composer 2 档切换）**：`Native`（默认）与 `Intent`。
2. **执行权限策略（Settings 统一管理）**：`Build` / `Guarded` / `YOLO`，不再在输入框频繁切换；新会话始终读取最新 Settings，不再被项目级 `Recent.mode` 覆盖。
3. **方法论中立的通用审阅与确认卡片**：解绑旧 Plan 模式，在 `Native` 与 `Intent` 下均可直接呈现方案总结、工作流产物或意图授权申请。

取消旧的前台 Plan 模式复选框、**Plan 规划节奏（`planReviewRhythm`）**与**允许模型自动进入计划模式（`planAutoEnterEnabled`）**。

## 状态所有者与单一路径

| 状态 | 唯一所有者 | 读写边界与恢复语义 |
| --- | --- | --- |
| 执行权限策略 `defaultPermissionMode`（`build` \| `guarded` \| `yolo`，默认 `build`） | `AppSettings`（`setting.json`） | Settings 修改后写入 `AppSettings`，经 Host 偏好广播/下发同步至新会话与已连接的活跃本地/远端 Host 会话（下一次工具判定或 Worker 派发实时生效），避免移除输入框三档后旧会话被锁死。 |
| 默认入口模式 `defaultGovernanceMode`（`native` \| `intent`，默认 `native`） | `AppSettings`（`setting.json`） | 仅决定新会话草稿与新建会话的初始入口模式；新建任务永远优先采用最新 Settings，不被同项目历史 `Recent.mode` 顶掉。已有会话保持各自当前入口模式。 |
| 会话当前入口模式 `governanceMode`（`native` \| `intent`） | CLI `AgentRuntime`（`SessionModeChanged` / `SessionProjection`） | UI 经 `setConfig` 变更；`planEnabled` 仅作为兼容旧投影读取方的派生镜像（`governanceMode === "intent"`）。历史已落盘的 `mode === "plan"` 会话恢复时自动映射为 `governanceMode = "intent"` + `mode = prePlanMode ?? defaultPermissionMode`。 |
| 独立固定实验目录路径 | 确定性纯函数（`@zcode/shared`）+ Host/CLI 文件系统按需建目录 | 路径为 `<dataBaseDir>/.zcode/experiments/<workspace-slug>-<hash12>/`，其中身份键严格遵循 `workspaceIdentity?.trim() || workspacePath`；存在则复用、不存在按需创建。 |
| 意图级授权租约（`IntentGrant`） | CLI `AgentRuntime` 内存态 | 作用域限定为当前 turn/任务生命周期；turn 结束、会话切换模式或用户中止时自动清空，绝不跨任务永久免审。 |

## 两模式权限矩阵

### 1. `Native` 模式（原生模式，默认）

- 主 Agent 与原生 ZCode 体验一致：直接按 Settings 的执行权限策略（`Build` / `Guarded` / `YOLO`）运行，可原生派发 `Explore`、自由职责 Worker 与 `CreateWorkflow` 动态工作流。
- 小任务与明确指令直接执行；中大改动动手前或运行自定义工作流 Skill 时，可随时调用通用审阅卡片对齐确认。
- 子代理权限：默认继承 Settings 执行权限策略；**用户在 Settings「子智能体」或用户级 profile 亲手配置的权限优先**（允许相对全局策略放宽或收紧，不再因父为 `guarded` 而强压用户显式配置的 `yolo`）；**外部插件与项目仓库自带的 subagent profile 保持 `restrictOnly`**（只能收紧，绝不能提权）。

### 2. `Intent` 模式（意图层 / 执行层分开治理）

主 Agent 充当**意图层**，负责阅读代码、讨论方案、画示意图/原型与做隔离小实验；项目源码写改、跨界命令与可写 Worker / CUA 属于**执行层**，须经按意图统一确认后放行：

```text
Intent 模式工具判定顺序：
  1. 通用审阅/确认工具（ExitPlanMode）与交互工具（AskUserQuestion 等） → 走用户交互确认
  2. alwaysAsk 工具 / disallowedTools / 项目 deny / 项目 ask               → 维持既有优先顺序
  3. 危险命令硬底线（matchDangerousCommand）                               → 强制 user-once 单次确认（不提供始终允许、跳 Hook、不可被任何意图租约豁免）
  4. 意图层免审批范围：
     - 纯只读工具（Read / Glob / Grep / WebSearch / 只读 AST Bash / TodoWrite / Skill）→ 放行
     - 只读子代理（内置 Explore 或严格只读 profile）                                  → 放行
     - 目标路径全部落在独立实验目录或会话 Gen UI 目录内的写/改/删文件操作              → 放行
  5. 命中当前 turn 有效的 IntentGrant（且目标在已批准作用域内）                       → 放行（不重复弹窗）
  6. 其余越界操作（修改/删除实验目录外文件、非只读跨界命令、派发可写执行层 Worker、
     SendMessage 恢复可写 Worker、授予 CUA 独占输入租约）                             → 询问（ask，绝非硬 deny），弹出意图授权 / 派发确认
```

### 3. 意图级授权（Intent-Scoped Grant）与事件时序

为了避免像 `Build` 那样每条命令、每次编辑反复弹窗打断，同时彻底防止意图层未确认就擅自改源码或“借可写 Worker 洗白权限”：

```mermaid
sequenceDiagram
  autonumber
  participant U as 用户 (Desktop / Mobile)
  participant RT as CLI AgentRuntime (唯一状态所有者)
  participant PR as PermissionService + IntentGrant 表
  participant WK as 执行层 Worker

  alt 主动路径：主 Agent 声明任务/实验意图或准备派发可写 Worker
    RT->>U: 通用确认/意图授权卡片（含意图说明、关联产物、范围 scope）
  else 被动兜底：主 Agent 直接尝试越界写源码/跨界命令/派发可写 Worker
    RT->>PR: evaluate(toolCall)
    PR-->>RT: ask (intentAuthorization / workerDispatch)
    RT->>U: 弹出同一套可回收意图/派发确认卡片
  end

  alt 用户点击「批准本次意图 / 确认派发」（allowIntent / approveImplement）
    U->>RT: resolveInteraction(allowIntent / approveImplement)
    RT->>PR: 写入本 turn 有界 IntentGrant（不豁免 matchDangerousCommand）
    opt 派发可写执行层 Worker
      RT->>WK: 启动/恢复执行层 Worker（采用 Settings 执行权限，用户自配优先）
      Note over WK: Worker 在任务范围内自主执行，不再逐行打断
    end
  else 用户点击「仅允许这一次」（allowOnce）
    U->>RT: resolveInteraction(allowOnce)
    RT-->>RT: 仅放行本次调用，不写入 IntentGrant
  else 用户点击「退回修改 / 拒绝」（refine / deny）
    U->>RT: resolveInteraction(refine / deny)
    RT-->>RT: 保持无越界租约；有反馈时持久化为真实用户消息
  end

  Note over RT,PR: Turn 结束 / 切回 Native / 用户取消 → 自动清空本 turn IntentGrant
```

- **双端一致**：桌面走 `desktop-continuous` 实时流，手机走 `web-remote-replayable` snapshot + gap 恢复；折叠态仅本地，任一端决议后双端自动收敛，且保留 #02 的收起胶囊、草稿保留、`/side` 只读核对与 `artifactVersion` 批准前复验。
- **危险命令永不豁免**：即便用户批准了某个 `IntentGrant`（或处于 `Guarded` 模式），凡命中 `matchDangerousCommand` 的破坏性命令仍强制单次确认（`user-once`，不显示“始终允许”、跳过 PreToolUse Hook 自动代批）。

## 独立固定实验目录（替代工作区内 `.scratch/` 复用）

- **路径规则**：`<dataBaseDir>/.zcode/experiments/<workspace-slug>-<hash12>/`。
  - `<dataBaseDir>` 复用 ZCode 既有「数据存储路径」（`ZCODE_DATA_BASE_DIR` / `setting.json.dataBaseDir`，默认用户主目录，可随用户迁移出 C 盘）。
  - 身份键严格取 `workspaceIdentity?.trim() || workspacePath` 计算哈希，同工作区永远复用同一固定目录，不存在则按需新建。
  - 与 Ticket 06 Host 受管 Worktree（`<dataBaseDir>/.zcode/worktrees/`）分属不同根路径与生命周期，互不覆盖或误删。
- **不污染代码管理**：目录位于工作区外，绝不进入 Git 管理、绝不改写仓库 `.gitignore`、绝不触发项目内 Vite / TypeScript / ESLint 文件监听，且对非 Git 项目天然适用。
- **安全与扩展名边界**：
  - 每次写入/编辑/删除逐目标路径规范化并执行 `realpath` 包含校验（覆盖 `..`、符号链接与 Windows 联接点，悬空链接或无法解析按 fail-closed 拒绝）。
  - 因为完全隔离在源码树外，实验目录内允许**任意文件扩展名**的写、改、删（支持 `.ts` / `.js` / `.py` / `.html` / `.css` / `.svg` / `.md` / `.json` / 图片等小实验、原型与示意图）。
- **右侧栏文件管理原生挂载**：项目右侧栏 `WorkspaceFileTree` 顶部提供「项目文件 / 实验区（Files / Experiments）」切换入口，复用既有 `fileService` 与 `temporaryExternalDirectory` 能力，支持直接浏览、预览原型 HTML/示意图、编辑、删除、复制路径与系统资源管理器打开。
- **规划文档目录（`planArtifactDirectories`）**：保留为审阅卡片允许关联与预览的工作区相对目录配置（及传统规划产物兼容），不再用于放宽 `Intent` 模式对项目源码树的免审写入；只有独立实验目录与会话 Gen UI 目录在 `Intent` 模式下免审批可写。

## 方法论中立的通用审阅与确认卡片

`ExitPlanMode` 工具作为底层统一的审阅与确认卡片通道继续复用现有 V4 协议、收起胶囊、产物哈希重校与双端收敛，但解除旧 Plan 模式绑定与 `Spec → Tickets` 硬编码：

- **双模式可用**：`Native` 与 `Intent` 模式下均可直接调用，不再因非 Plan 态拒绝（移除 `mode.plan.exitOnly` 拦截）。
- **去 `plan | spec | tickets` 硬编码**：
  - 支持自由阶段/卡片标签 `label?: string`（默认 `"Review"` / `"Plan"`），支持 `hasNextStage?: boolean` 表达当前是否处于用户多步工作流的中间步骤，支持可选 `intentGrant` 表达主动意图/派发授权申请。
  - 保留旧字段 `stage?: "plan" | "spec" | "tickets"` 仅作向后兼容映射：`stage="spec"` 等价 `label="Spec", hasNextStage=true`；`stage="tickets"` 等价 `label="Tickets"`；`stage="plan"` 等价 `label="Plan"`。
- **按内容自适应展示优化**：UI 不再写死仅 `stage === "tickets"` 才渲染任务图；只要审阅正文被 `parsePlanReviewTickets` 识别出结构化任务与依赖边，即自动提供结构化任务视图（与文档视图互补），并列出可点击打开预览的 `artifacts`。
- **中性出口动作**：
  - 默认：`确认执行`（`approveImplement`）、`仅保存`（`saveOnly`）、`退回修改`（`refine`）；
  - 当 `hasNextStage === true`（如用户自有工作流的中间产物）时，额外提供中性的 `确认并继续下一步`（`approveContinue`，不硬编码“拆票”）。
  - **统一确认边界**：无论当前执行策略是否为 `YOLO`，显式调用审阅卡片始终等待用户确认（同时消除原文档与 `16-plan-mode.md` 对 `yolo` 下退出审批的自相矛盾）。
  - `saveOnly` 结束本轮不继续开工；`refine` 将用户意见持久化为真实 `user` message 供模型修订；`approveImplement` 在 `Intent` 模式下按声明范围授予本 turn `IntentGrant`（不强迫用户切离 `Intent` 模式），在 `Native` 模式下直接进入实施。

## 规划 Skill 的审阅闸门桥接（去枚举化）

Skill frontmatter 支持 `review_gate` 声明：
- 允许布尔 `true` 或任意非空阶段标签字符串（如 `spec` / `tickets` / `prd` / `design`，旧值 `plan | spec | tickets` 无缝兼容）；可选 `review_gate_has_next_stage: true` 标记中间阶段（`stage="spec"` 兼容默认 `hasNextStage=true`）。
- 加载带该声明的 Skill 时，在 `<skill_content>` 末尾追加中立英文桥接句，要求通过审阅确认卡片提交可审阅产出与关联 `artifacts`、等待用户确认后再修改源码；**不再要求模型先调用 `EnterPlanMode`**，也不修改静态 `system`、`tools` 或请求前缀。

## 验收场景

1. **Settings 与 T1 优先级**：在已有 `Recent` 记录的项目下修改 Settings「执行权限策略」与「新会话默认模式」，新建任务严格采用最新 Settings，不被项目旧 `Recent` 顶掉；修改执行权限策略后活跃会话的下一次工具判定立即生效。
2. **双模式切换与前缀缓存**：输入框仅显示 `Native` / `Intent`（附当前执行策略提示）；跨模式切换前后主模型 `system + tools` 请求前缀逐字节一致，`Intent` 约束与实验目录路径仅经尾部 `<system-reminder>` / MCS 注入。
3. **独立实验目录与右侧栏管理**：`Intent` 模式下写入/编辑/删除 `<dataBaseDir>/.zcode/experiments/<workspace-key>/` 内任意扩展名文件免审批；`..`/符号链接/Windows 联接点逃逸被拦截；项目 Git 状态与 `.gitignore` 零改动；右侧栏「实验区」可直接查看、预览、编辑与删除。
4. **意图级授权与 Worker 派发闸门**：`Intent` 模式下派发只读 `Explore` 免审批；越界改源码、非只读命令或派发可写执行层 Worker 触发意图/派发确认（支持收起胶囊与 `/side` 核对）；批准 `allowIntent` 后同任务范围内顺畅完成不重复弹窗；危险命令始终强制 `user-once`；turn 结束租约清零。
5. **子代理权限边界**：全局 `Guarded` 时，用户在 Settings 亲手为某子代理配置的 `YOLO` 生效；外部插件/仓库 profile 声明 `bypassPermissions` 仍被 `restrictOnly` 收紧；`Intent` 下 `SendMessage` 恢复已结束执行层 Worker 经确认后按执行层权限恢复。
6. **通用审阅卡片与旧会话兼容**：`Native` 与 `Intent` 均可直接调用审阅卡片，自由标签与内容自适应任务图正常渲染，产物变化重校正常；历史持久化 `mode="plan"` 会话冷恢复自动映射为 `Intent`。
