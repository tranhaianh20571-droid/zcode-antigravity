# Native / Intent 双模式治理与方案展示 / 授权浮层边界

> 本规格取代原 Plan Mode 单层收紧与固定 `Spec → Tickets` 审批闸门规格；保留文件原路径以维持仓库既有引用稳定。

## 背景与目标

为同时满足「直接高效执行」与「讨论想法、看代码、画示意图/原型、做小实验时不误改项目源码」两类真实场景，同时不以平台内置方法论限制用户自有工作流，ZCode 收口为两层解耦的治理与交互模型：

1. **会话入口模式（Composer 2 档切换）**：`Native`（默认）与 `Intent`。
2. **执行权限策略（Settings 统一管理）**：`Build` / `Guarded` / `YOLO`，不再在输入框频繁切换；新会话始终读取最新 Settings，不再被项目级 `Recent.mode` 覆盖。
3. **方案展示与问答/授权彻底解耦**：
   - **方案 / 计划 / 任务拆分**：在对话流内作为**非阻塞、默认完整展开的突显文档卡片**呈现（不挂审批按钮、不用正则猜测拆票、不产生待审批横条），交还控制权给用户自然回复（或配合后续 Ticket 07 画笔 ✓/✗）；
   - **问答（`AskUserQuestion`）与授权（权限 / 意图确认 / 危险命令 / 动态工作流确认）**：维持阻塞弹浮层方案及 Ticket 02 可回收胶囊、草稿保留、倒计时暂停、只读核对旁路与 T4 并发排队。

取消旧的前台 Plan 模式复选框、**Plan 规划节奏（`planReviewRhythm`）**、**允许模型自动进入计划模式（`planAutoEnterEnabled`）**与**规划文档目录（`planArtifactDirectories`）**设置。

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
- 小任务与明确指令直接执行；中大改动动手前或运行自定义工作流 Skill 时，可调用非阻塞方案展示块（`ExitPlanMode`）向用户呈现方案并结束本轮等待自然回复。
- 子代理权限：默认继承 Settings 执行权限策略；**用户在 Settings「子智能体」或用户级 profile 亲手配置的权限优先**（允许相对全局策略放宽或收紧，不再因父为 `guarded` 而强压用户显式配置的 `yolo`）；**外部插件与项目仓库自带的 subagent profile 保持 `restrictOnly`**（只能收紧，绝不能提权）。

### 2. `Intent` 模式（意图层 / 执行层分开治理）

主 Agent 充当**意图层**，负责阅读代码、讨论方案、画示意图/原型与做隔离小实验；项目源码写改、跨界命令与可写 Worker / CUA 属于**执行层**，须经按意图统一确认后放行：

```text
Intent 模式工具判定顺序：
  1. 非阻塞方案展示工具（ExitPlanMode）                                  → 直接执行展示并收口本轮（disallowedTools / readOnlyVerify 仍禁用）
  2. 阻塞交互工具（AskUserQuestion 等）                                  → 走问答/授权浮层
  3. alwaysAsk 工具 / disallowedTools / 项目 deny / 项目 ask             → 维持既有优先顺序
  4. 危险命令硬底线（matchDangerousCommand）                             → 强制 user-once 单次确认（不提供始终允许、跳 Hook、不可被任何意图租约豁免）
  5. 意图层免审批范围：
     - 纯只读工具（Read / Glob / Grep / WebSearch / 只读 AST Bash / TodoWrite / Skill）→ 放行
     - 只读子代理（内置 Explore 或严格只读 profile）                                  → 放行
     - 目标路径全部落在独立实验目录或会话 Gen UI 目录内的写/改/删文件操作              → 放行
  6. 命中当前 turn 有效的 IntentGrant（且目标在已批准作用域内）                     → 放行（不重复弹窗）
  7. 其余越界操作（修改/删除实验目录外文件、非只读跨界命令、派发可写执行层 Worker、
     SendMessage 恢复可写 Worker、授予 CUA 独占输入租约）                           → 询问（ask，绝非硬 deny），弹出意图授权 / 派发确认浮层
```

### 3. 非阻塞方案展示与授权浮层的事件时序

方案展示不再依赖阻塞审批按钮兜底；`Intent` 模式的安全性由意图层权限防火墙与实际越界/派发触发的**授权浮层**统一保障：

```mermaid
sequenceDiagram
  autonumber
  participant U as 用户 (Desktop / Mobile)
  participant RT as CLI AgentRuntime (唯一状态所有者)
  participant PR as PermissionService + IntentGrant 表
  participant WK as 执行层 Worker

  Note over RT,U: 阶段 A：方案 / 计划 / 拆票呈现（非阻塞）
  RT->>U: ExitPlanMode（非阻塞展示，默认完整展开 Markdown + 可选只读 artifacts）
  RT-->>RT: 持久化计划摘要供 compact 续传，并经 turn control 结束本轮（不偷跑写操作）
  Note over U: 主对话区无「待审批 / 核对提问模式」横条；用户直接回复或画 ✓/✗

  U->>RT: 下一轮自然回复（"可以，按第 2 步开始" / "修改某处"）

  alt 阶段 B：Intent 模式下实际发起越界写改删 / 非只读跨界命令 / 派发可写 Worker
    RT->>PR: evaluate(toolCall)
    PR-->>RT: ask (intentAuthorization / workerDispatch)
    RT->>U: 弹出可回收授权浮层（支持收起胶囊、草稿保留、/side 核对、并发队列 1 / N）

    alt 用户点击「批准本次意图 / 确认派发」（allowIntent）
      U->>RT: resolveInteraction(allowIntent)
      RT->>PR: 写入本 turn 有界 IntentGrant（不豁免 matchDangerousCommand）
      opt 派发可写执行层 Worker
        RT->>WK: 启动/恢复执行层 Worker（采用 Settings 执行权限，用户自配优先）
        Note over WK: Worker 在任务范围内自主执行，不再逐行打断
      end
    else 用户点击「仅允许这一次」（allowOnce）
      U->>RT: resolveInteraction(allowOnce)
      RT-->>RT: 仅放行本次调用，不写入 IntentGrant
    else 用户点击「拒绝 / 取消」
      U->>RT: resolveInteraction(deny)
      RT-->>RT: 保持无越界租约，把反馈传回模型
    end
  end

  Note over RT,PR: Turn 结束 / 切回 Native / 用户取消 → 自动清空本 turn IntentGrant
```

- **双端一致**：桌面走 `desktop-continuous` 实时流，手机走 `web-remote-replayable` snapshot + gap 恢复；折叠态仅本地，任一端决议后双端自动收敛，问答与授权浮层继续保留 Ticket 02 的收起胶囊、草稿保留、`/side` 只读核对与 T4 并发排队。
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
- **移除「规划文档目录（`planArtifactDirectories`）」设置**：不再在 Settings、协议和 `PermissionService` 中维护该配置（读取旧 `setting.json` 中残留字段时静默兼容忽略）。

## 方法论中立的方案 / 产物突显展示块（非阻塞）

`ExitPlanMode` 工具保留既有工具名与会话历史兼容，但其产品角色从「阻塞审批弹窗」收口为**对话流内的非阻塞突显展示块**：

- **双模式可用**：`Native` 与 `Intent` 模式下均可直接调用（不再触发 `requires user interaction` 弹窗，也不因非 Plan 态拒绝）。
- **单源美化呈现（消息流内唯一界面）**：
  - 在消息流中以柔和边框与底色突显为一张独立文档卡片，**默认完整展开**；
  - 头部极简：仅展示单一自由 `label` 标签（模型未填时取兼容 `stage` 映射或默认 `"Plan"`），不叠加硬编码 `[需要权限]` / `实施计划` / `< 1 / 1 >`；
  - 头部右侧提供：**「收起 / 展开」**切换、低调的**「在侧边栏打开」**小图标（仅按需打开侧边栏对照）与**「复制」**按钮；
  - 正文统一复用 `MessageResponse` 做完整美化 Markdown 渲染，不再出现第二份未渲染的原始文本弹窗；
  - **移除前端正则硬拆任务票**：删除 `parsePlanReviewTickets` 对普通 Markdown 列表按「依赖」等关键字猜测拆票并上下叠放的逻辑；拆票与否完全由大模型和用户自有工作流决定，前端忠实呈现。
- **只读关联文件（`artifacts`）**：
  - 若方案关联磁盘文件，卡片底部以紧凑可点击列表展示（点击打开文件预览）；
  - 因属于只读展示且不再承担审批哈希重校门禁，允许关联**工作区内任意已存在的合法文件 + 独立实验目录 + 会话 Gen UI 目录**，保留 `realpath` 防逃逸（覆盖 `..`、符号链接、Windows 联接点）与目录排除，仍拒绝子代理提交。
- **无审批按钮、不阻塞对话**：
  - 卡片底部不再渲染 `批准并开始实施`、`批准本次意图`、`确认并继续`、`仅保存`、`退回修改`、`忽略` 等按钮，也不再产生底部「待审批 / 核对提问模式」横条；
  - 工具执行后立刻持久化计划文本（保持 compact 后 `plan_file_reference` 续传），并通过 turn control 结束本轮交还控制权，防止模型在同一轮内不等用户反馈就擅自继续施工；
  - 用户直接在主对话框回复（“可以 / 第 2 步改一下 / 先问个细节”）或使用后续 Ticket 07 画笔（✓ / ✗）反馈；旧方案卡片天然作为历史记录，彻底消灭“追问新消息后旧方案按钮还能不能点”的死结。

## 问答与授权浮层的轻量打磨

仅真正需要选择或安全放行的交互（`AskUserQuestion`、普通权限确认、意图授权 / Worker 派发确认、危险命令单次确认、动态工作流确认）保留底部阻塞浮层及 Ticket 02 / T4 全部能力，并修复以下体验细节：

1. **单题隐藏翻页器**：`questions.length <= 1` 时不再显示无意义的 `< 1 / 1 >`。
2. **清理残留「忽略」文案**：10 个语言包中 `chat.elicitation.dismiss` 统一为明确的取消语义（不再使用含糊的「忽略」）。
3. **收起胶囊去英文内部句**：不再把 `Tool <name> requires user interaction` 之类内部英文原因暴露给用户，改用简洁可读的本地化摘要与工具名。
4. **精简核对提示横条**：收起态下移除单独占一整行的常驻「核对提问模式（不打断挂起项）」空提示横条，改为在输入框 placeholder 中轻提示；仅在核对被禁用、请求进行中、请求失败或已有回答时展示紧凑状态/结果区域。

## 规划 Skill 的 `review_gate` 桥接（去枚举化）

Skill frontmatter 支持 `review_gate` 声明：
- 允许布尔 `true` 或任意非空阶段标签字符串（如 `spec` / `tickets` / `prd` / `design`，旧值 `plan | spec | tickets` 无缝兼容）；可选 `review_gate_has_next_stage` 仅作兼容解析，不再生成额外审批按钮。
- 加载带该声明的 Skill 时，在 `<skill_content>` 末尾追加中立英文桥接句，要求通过 `ExitPlanMode` 非阻塞展示可审阅产出与关联 `artifacts` 后结束本轮等待用户自然回复确认；**不再要求模型先调用 `EnterPlanMode`**，也不提点击审批按钮，不修改静态 `system`、`tools` 或请求前缀。

## 验收场景

1. **Settings 与 T1 优先级**：Settings 移除 `planArtifactDirectories`（「规划文档目录」），读取旧 `setting.json` 残留字段不报错；在已有 `Recent` 记录的项目下修改 Settings「执行权限策略」与「新会话默认模式」，新建任务严格采用最新 Settings；修改执行权限策略后活跃会话的下一次工具判定立即生效。
2. **双模式切换与前缀缓存**：输入框仅显示 `Native` / `Intent`（附当前执行策略提示）；跨模式切换前后主模型 `system + tools` 请求前缀逐字节一致，`Intent` 约束与实验目录路径仅经尾部 `<system-reminder>` / MCS 注入。
3. **独立实验目录与右侧栏管理**：`Intent` 模式下写入/编辑/删除 `<dataBaseDir>/.zcode/experiments/<workspace-key>/` 内任意扩展名文件免审批；`..`/符号链接/Windows 联接点逃逸被拦截；项目 Git 状态与 `.gitignore` 零改动；右侧栏「实验区」可直接查看、预览、编辑与删除。
4. **非阻塞方案展示块**：`Native`（含 `YOLO`）与 `Intent` 下调用 `ExitPlanMode` 均在对话流中以**默认完整展开**的突显 Markdown 卡片呈现，单一自由 `label`、无正则硬拆任务票、无审批按钮、无底部「待审批 / 核对提问模式」横条；支持收起/展开、复制、低调的侧边栏打开与点击打开任意合法只读 `artifacts`（拒绝工作区外逃逸/目录/子代理）；同轮调用后模型交还控制权等用户自然回复。
5. **意图级授权与 Worker 派发闸门**：`Intent` 模式下派发只读 `Explore` 免审批；用户回复确认后实际越界改源码、非只读命令或派发可写执行层 Worker 时触发授权浮层（支持收起胶囊与 `/side` 核对）；批准 `allowIntent` 后同任务范围内顺畅完成不重复弹窗；危险命令始终强制 `user-once`；turn 结束租约清零。
6. **子代理权限边界**：全局 `Guarded` 时，用户在 Settings 亲手为某子代理配置的 `YOLO` 生效；外部插件/仓库 profile 声明 `bypassPermissions` 仍被 `restrictOnly` 收紧；`Intent` 下 `SendMessage` 恢复已结束执行层 Worker 经确认后按执行层权限恢复。
7. **问答与授权浮层打磨及旧会话兼容**：单题隐藏 `< 1 / 1 >`、无残留「忽略」文案、收起胶囊无 `Tool ... requires user interaction` 英文内部句、核对提示改为 placeholder 轻提示（禁用/进行中/失败/有回答时仍正常显示）；历史持久化 `mode="plan"` 会话冷恢复自动映射为 `Intent`。
