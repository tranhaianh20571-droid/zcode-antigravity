# Native / Intent 双模式治理与方案展示 / 授权浮层边界

> 本规格取代原 Plan Mode 单层收紧与固定 `Spec → Tickets` 审批闸门规格；保留文件原路径以维持仓库既有引用稳定。

## 背景与目标

为同时满足「直接高效执行」与「讨论想法、看代码、画示意图/原型、做小实验时不误改项目源码」两类真实场景，同时不以平台内置方法论限制用户自有工作流，ZCode 收口为两层解耦的治理与交互模型：

1. **会话入口模式（Composer 2 档切换）**：`Native`（原生单层模式，默认）与 `Intent`（意图层 / 执行层物理分离模式）。
2. **执行权限策略（Settings 统一管理）**：`Build` / `Guarded` / `YOLO`，不再在输入框频繁切换；新会话始终读取最新 Settings，不再被项目级 `Recent.mode` 覆盖。**执行策略职责独立**：仅 `Guarded` 对内置危险命令触发 `user-once` 单次确认，`YOLO` 完全放行不再强弹，`Build` 照常修改前询问。
3. **方案展示与问答/授权彻底解耦**：
   - **方案 / 计划 / 任务拆分**：在对话流内作为**非阻塞、默认完整展开的突显文档卡片**呈现（不挂审批按钮、不用正则猜测拆票、不产生待审批横条），交还控制权给用户自然回复（或配合后续 Ticket 07 画笔 ✓/✗）；
   - **问答（`AskUserQuestion`）与授权（普通权限 / 执行层 Worker 派发确认 / Guarded 危险命令 / 动态工作流确认）**：维持阻塞弹浮层方案及可回收胶囊、草稿保留、倒计时暂停、T4 并发排队；挂起期间主输入框发普通新消息直接抢占取消挂起项并交主会话处理，`/side` / `/btw` 与自行打开的侧边栏对话保留不打断挂起项的只读旁路（详见下文挂起交互抢占规则），**全量按界面语言本地化（10 语言包）**，绝不向用户暴露英文协议诊断句或后端枚举字段。

取消旧的前台 Plan 模式复选框、**Plan 规划节奏（`planReviewRhythm`）**、**允许模型自动进入计划模式（`planAutoEnterEnabled`）**与**规划文档目录（`planArtifactDirectories`）**设置。

## 状态所有者与单一路径

| 状态 | 唯一所有者 | 读写边界与恢复语义 |
| --- | --- | --- |
| 执行权限策略 `defaultPermissionMode`（`build` \| `guarded` \| `yolo`，默认 `build`） | `AppSettings`（`setting.json`） | Settings 修改后写入 `AppSettings`，经 Host 偏好广播/下发同步至新会话与已连接的活跃本地/远端 Host 会话（下一次工具判定或 Worker 派发实时生效），避免移除输入框三档后旧会话被锁死。 |
| 默认入口模式 `defaultGovernanceMode`（`native` \| `intent`，默认 `native`） | `AppSettings`（`setting.json`） | 仅决定新会话草稿与新建会话的初始入口模式；新建任务永远优先采用最新 Settings，不被同项目历史 `Recent.mode` 顶掉。已有会话保持各自当前入口模式。 |
| 会话当前入口模式 `governanceMode`（`native` \| `intent`） | CLI `AgentRuntime`（`SessionModeChanged` / `SessionProjection`） | UI 经 `setConfig` 变更；`planEnabled` 仅作为兼容旧投影读取方的派生镜像（`governanceMode === "intent"`）。历史已落盘的 `mode === "plan"` 会话恢复时自动映射为 `governanceMode = "intent"` + `mode = prePlanMode ?? defaultPermissionMode`。 |
| 临时计划持久化目录（`ExitPlanMode`） | 确定性纯函数（`@zcode/shared`）+ CLI Core `plan-file-continuity.ts` | 路径为 `<dataBaseDir>/.zcode/plans/<workspace-slug>-<hash12>/plan-<sessionId>.md`，身份键严格遵循 `workspaceIdentity?.trim() || workspacePath`，绝不写入 `workspaceRoot` 污染 Git；读取时向后兼容旧 `<workspaceRoot>/.zcode/plans/` 路径（只读不新写）。原外部实验区（`<dataBaseDir>/.zcode/experiments/`）与右侧栏「实验区」面板已正式移除（详见 [intent-doc-edit-gate-and-remove-experiments.md](specs/intent-doc-edit-gate-and-remove-experiments.md)）。 |
| 本轮已批准文档路径集合 `intentApprovedDocPaths` | CLI `AgentRuntime`（`execution-state.ts` 纯内存） | 仅存通过「文档修改总卡」（`RequestDocEdit` / `zcode_request_doc_edit`）获批的 `create`/`modify` 精确 `realpath` 路径（严格位于 `workspaceRoot` 内且扩展名 ∈ `.md`/`.mdx`/`.txt`/`.mmd`/`.mermaid`）；同轮累加合并，本轮结束 / 中止 / 切模式立即清零，绝不落盘、绝不传给子代理；获批 `delete` 项由 Core 直接物理删除不进入白名单。 |
| 执行层 Worker 派发确认 | CLI `AgentRuntime` + `PermissionService` | `Intent` 模式下每次派发/恢复可写执行层 Worker 走本地化确认（支持单轮 `allowTurn` 内存授权与批量 `workers[]` 合并卡）；多并行 Worker 经 `pendingInteractions` 原生进入 T4 `1 / N` 队列。 |

## 两模式权限矩阵

### 1. `Native` 模式（原生单层模式，默认）

- 主 Agent 与原生 ZCode 体验一致（不做意图层/执行层物理拆分）：直接按 Settings 的执行权限策略运行，可原生免审批派发 `Explore`、自由职责 Worker 与 `CreateWorkflow` 动态工作流。
  - **`Build`**：非只读文件修改与非只读命令逐项询问确认。
  - **`Guarded`**：常规文件修改与普通命令自动放行；命中内置 `matchDangerousCommand` 规则的破坏性命令强制 `user-once` 单次确认（不提供始终允许、跳过 PreToolUse/PermissionRequest Hook 自动代批、拒绝持久规则更新）。
  - **`YOLO`**：全部工具与命令直接放行（除显式 `alwaysAsk` 工具与项目显式 `deny`/`ask` 规则），**不再对危险命令强弹单次确认**。
- 小任务与明确指令直接执行；中大改动动手前或运行自定义工作流 Skill 时，可调用非阻塞方案展示块（`ExitPlanMode`）向用户呈现方案并结束本轮等待自然回复。
- 子代理权限：默认继承 Settings 执行权限策略；**用户在 Settings「子智能体」或用户级 profile 亲手配置的权限优先**（允许相对全局策略放宽或收紧，不再因父为 `guarded` 而强压用户显式配置的 `yolo`）；**外部插件与项目仓库自带的 subagent profile 保持 `restrictOnly`**（只能收紧，绝不能提权）。

### 2. `Intent` 模式（意图层 / 执行层严格物理分离）

`Intent` 模式的核心目的是把**意图层（主 Agent）**与**执行层（派发出去的 Worker）**物理分开，彻底杜绝“聊着想法突然跑去改代码”的问题：

- **主 Agent 永远处于意图层（讨论期 0 静默落盘）**：负责读代码、讨论方案、画免审 Gen UI 示意图（`::visualize`）、派只读 `Explore` / `read_only` Worker 调研审阅，以及在**经用户总卡批准后**维护仓库内的纯文档文件（详见 [intent-doc-edit-gate-and-remove-experiments.md](specs/intent-doc-edit-gate-and-remove-experiments.md)）；**严禁直接修改业务源码或工程配置**（会话 Gen UI 目录与本轮已批文档路径之外的 `Write` / `Edit` / `ApplyPatch` 在权限层直接 `deny`：未批先写纯文档引导先走文档总卡 `RequestDocEdit` / `zcode_request_doc_edit`，其余代码/HTML/配置文件直接引导派发执行层 Worker）。外部独立实验区（`.zcode/experiments/`）与右侧栏「实验区」已移除。
- **主 Agent 运行命令确认（可只放行单条，或授予本轮运行命令）**：为支持讨论排查期必要的一次性诊断、检查或 Worker 合入后的按需复验（绝不借命令修改项目文件，且绝不为构建/测试命令开免审白名单），主 Agent 的非只读 `Bash` 不再直接拒绝：
  - **一次运行任务 = 当前这一轮**（用户发出一条消息到模型回复完停下）。系统无法从命令本身判断任务边界，因此只用轮次这一机械边界。
  - 本轮未获整轮命令授权时运行非只读命令，弹出本地化「允许本轮运行命令」浮层（卡面展示用途、单行风险/原因与命令代码块；工作目录、策略说明与原因片段详情收进标题旁 `?` 浮层；无持久化「始终允许」；PreToolUse / PermissionRequest Hook 不能代批）。浮层固定提供**三个选项**（v4 `optionsPolicy: "command-run-turn-allow"`）：
    1. **「只允许这一条」（`allowOnce`，第一项、默认选中）**：只放行当前这一条命令，**不授予整轮**；下一条非只读命令仍会弹窗确认。
    2. **「允许本轮运行命令」（`allowTurn`，第二项）**：授予本轮运行命令授权；本轮其余非只读命令不再因 `Intent` 询问，改按 Settings 执行策略运行（`YOLO` 直接运行，`Guarded` 仅危险命令再单次确认，`Build` 逐条询问）。若本次确认的这条命令本身是危险命令，浮层追加风险提示，批准即同时放行该条，不再叠加第二次确认。
    3. **「拒绝」（`deny`）**：仅拒绝该条命令并把原因交回模型；本轮再次尝试运行命令时会重新弹出。
  - **两类单轮授权互不串权**：命令授权只认 broker 按 `command-run-turn-allow` 合成的 `grantTurnCommandRun`，Worker 派发授权只认 `worker-dispatch-turn-allow` 合成的 `grantTurnWorkerDispatch`；点「只允许这一条」或「允许本轮运行命令」都不会放开 Worker 派发。v3 legacy 客户端降级为 `no-always-allow`（只有「允许一次/拒绝」，允许一次也不授予整轮）。
  - **本轮结束、用户中止或切换模式时立即收回**（仅指 `allowTurn` 授予的整轮授权），下一轮需重新确认。授权仅存于主会话运行时内存（`execution-state` 唯一所有者），不持久化、不跨轮、不传给子代理。
  - 风险说明：命令可读写的范围无法按所在目录限制，放行后本轮命令理论上也能改到项目文件，这次确认是唯一把关；需要修改项目时仍应派发执行层 Worker。
  - 非只读 MCP 与直接 CUA 仍直接 `deny`。
- **执行层 = 派发出去的 Worker**：落地项目修改、针对项目的构建/测试或操控 CUA 一律经 `Agent` / `SendMessage` 派发或恢复可写执行层 Worker，由用户通过本地化的**执行层派发确认浮层**逐次放行。
- **废除 4 类伪意图 `scope`（`source_files` / `experiment_exec` / `worker_dispatch` / `implementation`）与本 turn `IntentGrant` 租约表**：不靠事前猜测精确文件白名单卡脖子；Worker 获批启动后，按其生效的执行权限策略（Settings `Build` / `Guarded` / `YOLO`，用户自配子代理权限优先、外部插件 `restrictOnly`）自主处理任务及过程中顺带需要修改的类型、辅助文件、测试和检查命令；范围隔离与验收由 Ticket 06 独立 Worktree + 逐 Worker 验收合入/返工/丢弃兜底。

```text
Intent 模式主 Agent 工具判定顺序：
  1. 非阻塞方案展示工具（ExitPlanMode）                                  → 直接执行展示并收口本轮（disallowedTools / readOnlyVerify 仍禁用）
  2. 阻塞问答工具（AskUserQuestion 等）                                  → 走问答浮层
  3. alwaysAsk 工具 / disallowedTools / 项目 deny / 项目 ask             → 维持既有优先顺序
  4. 意图层免审批范围：
     - 原会话回复（ReplyToChannel）                                       → 放行
     - 只读子代理（内置 Explore 或严格内置只读白名单 profile）             → 放行
     - 纯只读工具（Read / Glob / Grep / WebSearch / 只读 AST Bash / TodoWrite / Skill）→ 放行
     - 显式非破坏性 session 控制能力（allowedInPlanMode && session）      → 放行
     - 目标路径全部落在会话 Gen UI 目录内、或全部命中本轮「文档修改总卡」已批准的精确文档路径（`intentApprovedDocPaths`，且仍须满足 `workspaceRoot` 内 `realpath` + `.md`/`.mdx`/`.txt`/`.mmd`/`.mermaid` 复核）的写/改文件操作 → 放行
  5. 唯一跨层与文档闸门：
     - 派发 / 恢复可写执行层 Worker（`Agent` / `SendMessage`）          → ask（user-once，支持单轮 `allowTurn`），弹出本地化执行层派发确认浮层
     - 申请新建/修改/删除仓库纯文档（`RequestDocEdit` / `zcode_request_doc_edit`）→ 预检全通过后 ask（user-once，`optionsPolicy: doc-edit-batch`，无 `allowTurn`），弹本地化文档修改总卡（支持部分勾选；获批删除项由 Core 直接物理删除，写改项累加写入 `intentApprovedDocPaths`）
  6. 只读网络读取（WebFetch）                                             → 走常规 WebFetch 预批 / 项目规则 / 单次询问（不涉及项目写改）
  7. 主 Agent 非只读 Bash                                                 → 纯文件操作且目标全部落在会话 Gen UI 目录内：放行（`mode.intent.genUiShellWrite`）；
                                                                            本轮未授权：ask（mode.intent.commandRun，optionsPolicy: command-run-turn-allow，无持久始终允许），弹本地化「允许本轮运行命令」浮层（三选项：只允许这一条 allowOnce / 允许本轮运行命令 allowTurn / 拒绝 deny）；
                                                                            本轮已授权（用户选了 allowTurn）：按 Settings 执行策略裁决（YOLO 放行 / Guarded 仅危险命令单次确认 / Build 逐条询问）
  8. 主 Agent 未批先写纯文档（`workspaceRoot` 内 `.md`/`.mdx`/`.txt`/`.mmd`/`.mermaid` 但未在 `intentApprovedDocPaths`）→ 严格 deny（`mode.intent.docEditApprovalRequired`，引导先调用文档总卡工具，不降级单文件弹窗）；
     主 Agent 直接改项目源码/HTML/工程配置（Gen UI 与白名单文档之外的 Write/Edit/ApplyPatch）、
     非只读 MCP 或直接 CUA 等其余执行层副作用                             → 严格 deny（`mode.intent.directProjectMutationDenied`，引导经 Agent / `zcode_worker_dispatch` 派发执行层 Worker 确认）
```

> **子会话（执行层 Worker）工具判定**：获批启动/恢复的可写执行层 Worker 处于执行层（`governanceMode = "native"`），完全按其生效的执行权限策略裁决——`YOLO` Worker 畅通无阻、`Guarded` Worker 仅对命中 `matchDangerousCommand` 的危险命令触发 `user-once` 单次确认、`Build` Worker 按修改前询问规则执行。

### 3. 非阻塞方案展示与执行层 Worker 派发确认的事件时序

方案展示不再依赖阻塞审批按钮兜底；`Intent` 模式的安全性由「主 Agent 意图层硬阻断直接改项目」+「派发执行层 Worker 本地化确认浮层」统一保障：

```mermaid
sequenceDiagram
  autonumber
  participant U as 用户 (Desktop / Mobile)
  participant RT as 主 Agent 意图层 (AgentRuntime)
  participant PR as PermissionService
  participant WK as 执行层 Worker (Child Runtime)

  Note over RT,U: 阶段 A：聊想法 / 画 Gen UI / 经总卡改纯文档 / 呈现方案（纯意图层，讨论期 0 静默落盘）
  RT->>U: ExitPlanMode（非阻塞展示，默认完整展开 Markdown + 可选只读 artifacts；持久化于 <dataBaseDir>/.zcode/plans/）
  RT-->>RT: 持久化计划摘要供 compact 续传，并经 turn control 结束本轮
  Note over U: 主对话区无「待审批 / 核对提问模式」横条；未批先写文档直接 deny 引导总卡，直接改代码/HTML/配置直接 deny 引导派 Worker
  Note over RT,U: 本轮未授权运行非只读命令（如必要的一次性诊断/验收复跑）→ PR ask (mode.intent.commandRun) → 「允许本轮运行命令」；选「只允许这一条」仅放行本条，选「允许本轮运行命令」(allowTurn) 后本轮其余命令按执行策略运行且本轮结束收回

  U->>RT: 下一轮自然回复（"可以，按这个方案落地" / "先改第 2 步"）

  alt 阶段 B：主 Agent 发起派发 / 恢复可写执行层 Worker（Agent / SendMessage）
    RT->>PR: evaluate(Agent / SendMessage)
    PR-->>RT: ask (mode.intent.workerDispatch, user-once, 携带 Worker 角色/任务/生效执行策略)
    RT->>U: 弹出本地化「确认派发执行子代理」浮层（支持收起胶囊、/side 核对、T4 多 Worker 1 / N 队列）

    alt 用户点击「批准派发 / 批准恢复」
      U->>RT: resolveInteraction(allow_once)
      RT->>WK: 启动 / 恢复执行层 Worker（生效策略 = Settings 或用户自配优先，外部插件 restrictOnly）
      Note over WK: Worker 自主修改项目与顺带辅助文件/测试：YOLO 畅通 / Guarded 仅危险命令单次确认 / Build 逐项问
    else 用户点击「拒绝」（可附反馈）
      U->>RT: resolveInteraction(deny, feedback?)
      RT-->>RT: 不启动 Worker，将反馈交回主 Agent 留在意图层继续对齐
    end
  end
```

- **双端一致**：桌面走 `desktop-continuous` 实时流，手机走 `web-remote-replayable` snapshot + gap 恢复；折叠态仅本地，任一端决议后双端自动收敛，问答与授权浮层继续保留 Ticket 02 的收起胶囊、草稿保留、`/side` 只读核对与 T4 并发排队。
- **危险命令归回策略**：在 `Native` 主会话与执行层 Worker 中，仅当生效策略为 `Guarded` 时，命中 `matchDangerousCommand` 的破坏性命令触发 `user-once` 单次确认（不显示「始终允许」、跳过 PreToolUse / PermissionRequest Hook 自动代批）；`YOLO` 下不再强弹危险命令单次确认。`Intent` 主 Agent 通过「允许本轮运行命令」（`allowTurn`）获得本轮运行命令授权后同样按此规则处理危险命令；触发授权的那条若本身是危险命令，只确认一次并带风险提示；若只选「只允许这一条」（`allowOnce`），下一条危险命令仍走该次确认。

## Intent 纯文档总卡与移除外部实验区（2026-12-26 收口）

原独立固定实验目录（`<dataBaseDir>/.zcode/experiments/<workspace-key>/`）及右侧栏 `WorkspaceFileTree`「实验区」面板已正式移除，避免主 Agent 在纯讨论期经免审任意写盘口子偷跑写代码；可视化交互原型统一由会话私有、免审的 Gen UI（`::visualize`）承担。完整设计契约见 [docs/specs/intent-doc-edit-gate-and-remove-experiments.md](specs/intent-doc-edit-gate-and-remove-experiments.md)，核心规则摘要如下：

- **白名单与路径边界**：仅允许工作区（`workspaceRoot`）内的 `.md` / `.mdx` / `.txt` / `.mmd` / `.mermaid` 文件（不含 `.html`、`.svg`、`.json`/`.yaml`/`.toml` 及任何业务源码），逐目标执行 `realpath` 防穿越/符号链接/Windows 联接点逃逸。
- **先报总卡 → 获批 → 双轨执行**：原生 `RequestDocEdit` 与 Antigravity `zcode-host` 静态工具 `zcode_request_doc_edit` 统一提交顶层 `reason`（why）与 1–20 项文件清单（含逐项 `summary` / 可选 `details`）；后端查磁盘客观判定 `create` / `modify` / `delete` 并弹出唯一本地化总卡（`optionsPolicy: "doc-edit-batch"`，无 `allowTurn`，≥2 项支持勾选部分批准，已有文件支持点击只读预览）。获批的 `delete` 项由 Core 直接物理删除（不放行 Shell 删命令）；获批的 `create`/`modify` 项累加记入本轮纯内存白名单 `intentApprovedDocPaths`，本轮结束/中止/切模式立刻清零。
- **未批先写零捷径**：跳过总卡直接对仓库纯文档调 `Write`/`Edit` 一律直接 `deny`（`mode.intent.docEditApprovalRequired`）引导先走总卡，绝不降级单文件弹窗。
- **Worker 验收闭环**：Worker 完工前自跑常规 `typecheck`/`lint`/测试自证；主模型用只读工具 / `WorkerWorktree(action="diff")` / 免审 `read_only` Worker 审代码与打回返工或合入；仅在多路合入总验或不信任报告时通过现有三选项命令确认卡手动放行复跑。
- **移除「规划文档目录（`planArtifactDirectories`）」设置**：继续保持移除状态（读取旧 `setting.json` 残留字段静默兼容忽略）。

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
  - 因属于只读展示且不再承担审批哈希重校门禁，允许关联**工作区内任意已存在的合法文件 + 会话 Gen UI 目录**（已移除原实验目录根），保留 `realpath` 防逃逸（覆盖 `..`、符号链接、Windows 联接点）与目录排除，仍拒绝子代理提交。
- **触发分工与外迁止血（2026-12-26）**：
  - `ExitPlanMode` 仅用于规划 Skill `review_gate` 或用户明确要求“不出仓库 `.md`、先在对话流呈现完整方案卡片”的场景；日常讨论、短对比及**刚经文档总卡落盘仓库 `.md` 之后**直接普通回复，禁止把刚落盘的文档重复塞进 `ExitPlanMode`；
  - 持久化路径由 `<workspaceRoot>/.zcode/plans/` 外迁至 `<dataBaseDir>/.zcode/plans/<workspace-key>/plan-<sessionId>.md`（不污染项目 Git；compact 读取向后兼容只读回退旧路径）。
- **无审批按钮、不阻塞对话**：
  - 卡片底部不再渲染 `批准并开始实施`、`批准本次意图`、`确认并继续`、`仅保存`、`退回修改`、`忽略` 等按钮，也不再产生底部「待审批 / 核对提问模式」横条；
  - 工具执行后立刻持久化计划文本（保持 compact 后 `plan_file_reference` 续传），并通过 turn control 结束本轮交还控制权，防止模型在同一轮内不等用户反馈就擅自继续施工；
  - 用户直接在主对话框回复（“可以 / 第 2 步改一下 / 先问个细节”）或使用后续 Ticket 07 画笔（✓ / ✗）反馈；旧方案卡片天然作为历史记录，彻底消灭“追问新消息后旧方案按钮还能不能点”的死结。

## 问答、执行层派发与权限浮层的本地化及打磨

仅真正需要选择或安全放行的交互（`AskUserQuestion`、普通权限确认、执行层 Worker 派发/恢复确认、`Guarded` 危险命令单次确认、动态工作流确认）保留底部阻塞浮层及 Ticket 02 / T4 全部能力，并满足以下契约：

1. **单题隐藏翻页器**：`questions.length <= 1` 时不再显示无意义的 `< 1 / 1 >`。
2. **清理残留「忽略」文案**：10 个语言包中 `chat.elicitation.dismiss` 统一为明确的取消语义（不再使用含糊的「忽略」）。
3. **收起胶囊与队列摘要全本地化**：不再把 `Tool <name> requires user interaction`、`Dangerous command requires your approval for this execution`、`Intent mode requires ...` 等英文协议诊断句或 `source_files` / `worker_dispatch` 等后端代码枚举暴露给用户，统一按当前界面语言（10 语言包）映射为简洁可读的本地化标题与动作摘要。
4. **挂起期间输入框轻提示与抢占说明**：输入框在弹窗展开或收起时均保持挂载与可见（渲染在弹窗下方），不再 `display:none` 隐藏；只要存在非 `workspaceHookReview` 的阻塞交互（`blockingInteractionId` 非空），placeholder 用 10 语言包统一轻提示「直接发送将取消待处理确认并立即处理；输入 `/side` 或 `/btw` 可只读核对（不打断挂起项）」，不再显示「核对提问模式」或「挂起期间暂停发送」。`Esc` 规则不变：展开态 `Esc` 只收起为胶囊，收起态 `Esc` 只清空输入框文字，均不停止本轮也不拒绝挂起项。
5. **专用执行层 Worker 派发 / 恢复确认视图（`WorkerDispatchPermissionBlock`）**：
   - `Intent` 模式下派发/恢复可写执行层 Worker（`Agent` / `SendMessage`）不再落回 `FallbackToolCallBlock` 裸贴 JSON，也不展示英文诊断句或 `范围：worker_dispatch` 枚举；
   - 由后端传递结构化派发上下文（动作类型 `dispatch | resume`、Worker 角色/类型/目标名、短描述与任务指令、以及获批后将生效的执行权限策略与来源），前端按 10 语言包渲染：
     - **本地化标题**（如「确认派发执行子代理」/「确认恢复执行子代理」）；
     - **Worker 身份与具体任务**（角色 + 本地化类型 + 任务标题 + 可展开查看的完整任务说明）：模型入参 `role` 与 `description` 按 `Agent` 工具 schema / 工具描述约束**跟随用户当前对话语言**（中文对话用中文、英文对话用英文）书写，用于面向用户的确认展示；内置 `agentType`（`general-purpose`、`Explore`）由前端按当前界面语言映射为本地化名称（如中文 `general-purpose` →「通用执行子代理」），不原样拼接英文内置标识，重复角色标签去重；自定义 profile 名回退保留原名；`prompt`/`message` 仍作为任务指令在「展开完整指令」中查看；
     - **获批后生效的执行策略人话说明**（明确说明批准后按 `YOLO` / `Guarded` / `Build` 或子代理自定义权限执行）；
     - **明确按钮**：「批准派发」（或「批准恢复」）/「拒绝」（支持拒绝附带修改意见、收起胶囊与 `/side` 核对）。
6. **命令确认用途说明、确认原因与三选项展示（Bash `description` / `risk_note` / agy `toolSummary`）**：
   - `BashInputSchema` 的 `description` 静态描述：用与用户本人聊天消息一致的自然语言写简短用途说明（中文对话写中文、英文对话写英文；**忽略 `<system-reminder>` 等系统提醒、命令文本、路径与工具输出的语言**，语言规则置于示例之前；保留官方两档规则与 6 个场景示例，按中文组/英文组分块对照展示，不用同行斜杠混排以免标签或 `/` 混入取值；不写 `complex`/`risk` 等评价词，风险归 `risk_note`）。纯静态文案不注入动态 UI locale，同一会话 `tools` 段字节恒定（代码升级后首轮一次性刷新前缀缓存，之后持续命中）；
   - `BashInputSchema` 末尾可选 `risk_note: string`（strict schema 正式字段，排在最后）：**仅当命令对本地文件、Git 状态、依赖、系统配置或远端服务存在真实、具体副作用/风险时**，用用户对话语言写 1 句直白提示（同样忽略系统提醒/命令/工具输出语言）；**无真实风险（常规只读打印、无副作用示例脚本）必须留空或不传，禁止编造低概率意外**；
   - **Antigravity `toolSummary` 回退与「模型说明」标注**：外部 `run_command` 的 `rawInput` 携带 `toolSummary`（模型摘要，如 `"Verify workspace files after README"`）。`evaluateExternalPermission` 在 `intentCommandRun.description` 上优先取 `input.description`，缺失时取 `toolSummary` 并同时写 `descriptionSource: "tool_summary"`（若 `request_permission` `rawInput` 未带 `toolSummary`，由 ACP 桥按 `toolCallId` 从 `tool_call` 更新缓存补齐）。界面在 `descriptionSource === "tool_summary"` 时于用途文字上方标注本地化「模型说明」（`chat.permission.commandRun.modelSummaryLabel`）。
   - `PermissionIntentCommandRunContext`（`permissionIntentCommandRunContextSchema`）additive 增加可选 `description` / `riskNote` / `descriptionSource` / `confirmReason`（兼容旧快照无这些字段），`description`/`riskNote` 由 `buildIntentCommandRunContext` 与外部执行器权限评估 trim 后非空透传（空白忽略）；
   - **「需要确认的原因」（`confirmReason`）**：形状 `{ kind, segment? }`，`kind` 为 `delete` / `write` / `install` / `script` / `unknown_command` / `unsupported_syntax` 六选一；由判定只读的**同一次解析**给出（Bash `assessBashCommandReadOnly`、CMD `assessCmdShellReadOnly`、PowerShell `analyzePowerShellCommand`），原生与外部两条路径都填写；前端按 `kind` 在 10 套语言包中本地化显示原因文案，具体命中片段 `segment` 收进标题旁 `?` 补充说明浮层（不在卡面单占一块代码框）；文案只说明为什么没判为只读，**不能暗示命令其余部分安全**。
   - **`Intent` 未授权运行非只读命令确认视图（`IntentCommandRunPermissionBlock`）采用「三层重点 + 标题旁单个 `?`」分层排版**（2026-12-24 实机验收收口，取代旧「灰底原因框 + segment 代码块 + 危险条 + 底部 cwd/策略说明」的平铺排版）：
     1. **卡面只留三类核心信息（不铺说明书与次要元信息）**：① 用途一句话（有 `context.description` 时展示，`descriptionSource === "tool_summary"` 时上方保留「模型说明」轻标签以区分模型陈述与系统判定）；② **合并成单行的非只读/风险行**（互斥二选一：`riskNote` trim 非空或 `context.dangerous === true` 时显示警示行——优先 `riskNote` 原文、无则回退 `chat.permission.commandRun.dangerHint`，带 `AlertTriangleIcon`，危险时 `text-destructive`、仅模型 `riskNote` 时 `text-warning`；否则有 `confirmReason` 时显示一行 `chat.permission.commandRun.confirmReason.{kind}` 本地化原因，中性色 `text-foreground-subtle` 带 `Info` 小图标；均**不用灰底大框、不叠双横幅**）；③ 命令代码块（`CodeBlock` `wrapLongLines`、正文 `max-h-40` 内滚动、`enableSyntaxHighlighting` 语言仍为 `bash` 但**不渲染 `CodeBlockHeader`/`bash` 标签行**，只保留内部右上角悬浮 `CodeBlockCopyButton` 复制按钮，正文顶部留白避免遮挡第一行命令）；
     2. **标题旁单个 `?` 补充说明浮层**：在 `PermissionDialog` 标题「允许本轮运行命令」右侧放一个小圆圈问号图标按钮（`CircleHelpIcon`，复用 `components/ui/popover` 的 `Popover`，交互模式同 `ModelConfigHelp`：鼠标悬停、键盘聚焦或点击打开，`aria-label` 取新增 10 语言键 `chat.permission.commandRun.infoHelp`，`Escape` 只关浮层不触发卡片收起）。浮层内集中展示：批准后策略说明（按 `executionMode` 映射 `effect.*` 长文案，说明只描述「允许本轮运行命令」效果、「只允许这一条」不授整轮）、完整工作目录（`context.cwd`）、非只读原因详情及命中的 `segment` 片段（`<code>` 等宽可折行）；这些内容**不再直接铺在卡面上**；
     3. **底部选项与反馈区完全不变**：下方三选项（顺序固定、默认第一项 `allowOnce`）、第 4 行反馈输入与「收起/确认」栏保持原样；
     4. **限高与滚动**：`PermissionDialog` 对 `IntentCommandRunPermissionBlock` 与 `WorkerDispatchPermissionBlock` 同保存确认窗一样启用 bounded 限高布局（标记 `data-permission-dialog-bounded="true"`）：屏幕够高时选项以上内容区（标题、`?`、用途/模型说明、单行风险或原因、命令代码块）是唯一纵向滚动区（`data-permission-dialog-scroll="true"`，支持滚轮与滚动条拖动），三个选项固定在下；矮屏时整窗单滚动区，避免展开后顶部内容被视口裁掉且无法滚动回看。**上限分档（2026-12-24 实机验收调整）**：保存确认窗（`saveWorkflow`）维持 `max-h-[min(72dvh,42rem)]`；Intent 命令卡与 Worker 派发卡位于时间线 `sticky bottom-0` 的 bottom dock 内，若沿用 `42rem` 会把卡片顶边与标题顶进上方聊天吸顶栏后被裁，且 sticky 定位使滚动聊天也无法露出卡顶上方上下文、中间滚动区被挤得半行截断——这两类决策卡单独收敛为 `max-h-[min(56dvh,32rem)]`（上限 32rem/512px），保证卡顶圆角、标题完整可见，并在卡顶上方留出可见的对话上下文空间；
     - **三个按钮（顺序固定、默认选中第一项）**：「只允许这一条」（`allowOnce`，只放行本条）/「允许本轮运行命令」（`allowTurn`，授予本轮）/「拒绝」（`deny`，支持附带反馈、收起胶囊），不显示持久化「始终允许」；按钮文案在 `PermissionDialog` 按 `shouldUseIntentCommandRunBlock` 与稳定 `optionId` 分支本地化（`allowTurn` 在此卡片下显示「允许本轮运行命令」，在 Worker 派发卡片下仍显示「批准并允许本轮后续派发」）；
   - **普通 `Bash` 权限弹窗（`Build`/`Guarded` 等 `blockKind === "execute"`）**：保留执行块 `ExecuteToolCallBlock` 与既有原因/危险命令提示逻辑；入参带非空 `risk_note` 时额外展示一条 `risk_note` 风险提示条，无则不占位；`Guarded` 危险命令（`reasonCode === "dangerousCommand"` 或 `safety.*` 规则）硬提示兜底始终可见（即使 `description` 遮蔽了 `displayReason` 也不丢失、不重复渲染）。

## 挂起阻塞交互期间主输入框普通新消息抢占（取代 Ticket 02「收起态仅核对旁路」规则）

- **取代边界**：本规则取代 02 工单原先「收起态主输入框普通文字一律转 `askSideQuestion` 无工具快问、关闭核对开关时禁止发送」的规则。后端 `askSideQuestion` 命令能力保留兼容，但主输入框不再因挂起弹窗把普通新消息截胡为 `askSideQuestion`。
- **主输入框分流（`SessionPane.handleSendText` 单点）**：`blockingInteractionId`（非 `workspaceHookReview` 的挂起交互）非空时——无论弹窗处于展开还是收起态、无论 `readOnlyVerifyEnabled` 开关开启还是关闭——
  - 输入 `parseSelectionSideSlashCommand` 命中的 `/side <问题>` 或 `/btw <问题>`（无附件/无上下文附件计数）：走 `handleOpenSelectionSideConversationWithPrompt` 创建/复用 **`readOnlyVerify: true` 的只读辅助对话**，保留不打断挂起项；只要存在 `blockingInteractionId`，挂起期间创建的侧边栏辅助对话（含用户自行打开的侧边栏对话）同样以 `readOnlyVerify: true` 创建，运行时只读许可清单保证不写文件、不代批、不派发、不打断挂起项；主输入框旁的辅助对话入口在挂起期间不被拦截；
  - 其余普通新消息（含普通文字、带附件消息、`options` 缺省的普通主会话文本发送）：**不被 `verifyModeSendBlocked` / `readOnlyVerifyEnabled` / `dispatchSendText` 收起态拦截**，也不被 composer 编辑态或 Worker 直达纠偏（`directSteerTarget`）截胡，统一以 `requestedDelivery: "startNow"` 走 `sendComposerText` 交主会话处理；`inputRouting.mode === "choice"` 的暂停队列二次确认在挂起抢占时不再弹窗卡队列。
- **CLI 原子抢占与挂起项清理（`session-flow.ts` `sendText` 单点）**：
  - 触发条件：`payload.requestedDelivery === "startNow"`（`forceStartNow`）且当前 session 存在非 `workspaceHookReview` 的待处理阻塞交互（以权威快照 `host.getPendingInteractions` 与 `host.interactions.hasPendingForSession` 判定）。
  - **状态唯一所有者**：前台 turn 与取消域归 `AgentRuntime`（复用 `acquireForegroundPromotionLease` + `preemptActiveTurnAndWait` + 既有 `waitForSessionIdle`）；broker 应答 deferred 归 `V4InteractionRegistry`；面向客户端的 `pendingInteractions` 展示状态唯一归 `ProductProjection`（`ConversationTopicPublisher` / `v4Gateway` 发布）。禁止在 handler 维护第二份 pending 状态表，禁止新增 `setTimeout` 延时凑时序（只复用 `preemptActiveTurnAndWait` 内既有 `waitForSessionIdle`）。
  - **事件顺序（在持有 `foregroundPromotionLease` 的同一 `try` 内原子完成，lease 在 `startPromptTurn` 接纳后才释放）**：
    1. 抢占前记录当前非 `workspaceHookReview` 挂起交互 id 集合并判定 `shouldPreemptPendingInteraction`；为 `true` 时跳过 `routeEntrySubmit` 的 Worker 分流/纠偏副作用，确保新消息交主会话；
    2. 复用既有 `applyHeldQueueDisposition` + `preemptActiveTurnAndWait`（`preserveQueueAutoDrainOnCancel: true`，前台以 input-preemption 原因停止，保留原队列授权并等待 runtime/bootstrap/Core turn 全部 idle；工具权限 `catch` 发 `PermissionResolved`、pluginInstall `finally` 发 `PluginInstallResolved`、turn 终态 `TurnComplete`/`TurnError` 经 `settlePermission` / `closeOpenToolRows` 同步收口真实投影）；
    3. idle 后兜底清理残余挂起项：调用 `V4InteractionRegistry.cancelPendingForSession`（以 `{ action: "cancel" }` 投递仍未注销的 broker deferred，含 `pluginInstall`，permission/userInput/plan 映射为 deny、pluginInstall 映射为不安装，绝不投递 allow；`fullAccessPending` 事务项不触碰）使迟到响应方收口注销；让出一个微任务让上述 cancel 应答优先走真实事件进入投影后，对快照中仍残留的非 `workspaceHookReview` 项调用 `host.dismissPendingInteractions`（绑定在 `v4-bridge.ts`），以 live-only（`sequenceNumber: 0`，不持久化、由 gateway 分配 transport 序号）合成 `PermissionResolved`（`decision: "deny"`）经 `v4Gateway.ingest` 走唯一权威归约 `ProductProjection.onPermissionResolved → settlePermission`（与 `interaction-broker` `ingestSynthetic` 同一模式；不受 `acceptsActiveModelEvent` 迟到闸丢弃影响），按 `toolCallId` 移除 permission/userInput/pluginInstall 挂起项、将残留 `pendingApproval` 行收口为 `cancelled` 并清除 `approvalInteractionId`，经 `applyEventInternal` 既有后处理自动重算 `availability`/`revision` 并由 gateway 既有 `scheduleFlush` 管线推送双端订阅（`workspaceHookReview` 永不移除）；
    4. 紧接 `startPromptTurn(..., { requireIdle: true })` 立即开启新 turn 处理新消息，不落入 `queue`。
  - **双端收敛**：`desktop-continuous` 订阅通过增量帧（`state.updated.pendingInteractions`）清除弹窗，手机 `web-remote-replayable` 订阅同样先收增量、断线重订阅时以同一权威 `publisher.getSnapshot()` 快照对齐；两端既有 `clearStaleCollapsedInteractions` effect 随 `pendingInteractions` 清空自动回收本地胶囊、收起标记与旧核对结论。仅有 `workspaceHookReview` 且 broker 无挂起 deferred 时不触发本抢占清理分支；无挂起交互的普通 `startNow` 行为保持原样。

## Intent 提醒中的 `Native` 模式命名与切换指引

- 输入框两档模式名称固定为 **`Native`**（原生模式：主代理直接按会话执行策略 `Build / Guarded / YOLO` 运行）与 **`Intent`**（意图层模式：主代理做只读探索、Gen UI 交互图与经总卡授权后的仓库纯文档维护，业务代码改动经 `Agent` 派发 Worker）。
- `runtime-reminders.ts` 的 `buildIntentFullReminderBody` 与 `buildIntentSparseReminderBody` 用英文稳定文案明确上述两档命名与职责区分；当用户希望主代理直接修改项目业务文件而不派发 Worker 时，提醒模型引导用户切换到输入框的 **`Native`** 模式，并明确 `Build / Guarded / YOLO` 是执行权限策略而非与 `Intent` 并列的输入框模式——禁止编造「切换到 Build 模式 / 执行模式」之类不存在的输入框档位。
- 只改尾部轮内 `<system-reminder>` 正文，不改冻结的 `system[0..2]` 或 `INTENT_MODE_EXIT_REMINDER`（Exit 提醒已是 `Native` 口径）；`Native ↔ Intent` 来回切换在工具 schema 不变的前提下保持 `system[0..2] + tools` 前缀逐字节一致（严守 `apps/zcode-cli/docs/design/v2/loop/system-prompt-contract.md`）。
- **禁止试探性写文件碰壁（2026-12-23 强化，2026-12-26 同步文档总卡，Full 与 Sparse 均写入）**：
  - 目标为仓库内纯文档（`.md`/`.mdx`/`.txt`/`.mmd`/`.mermaid`）且尚未经本轮文档总卡批准时，**绝对不要先试探性调用 `Write` / `Edit` 碰壁**——第一步必须先调用 `RequestDocEdit` 提交 `why` 与文件清单经用户批准；
  - 目标为业务源码/HTML/工程配置（会话 Gen UI 目录与纯文档白名单之外）时，**绝对不要先试探性调用 `Write` / `Edit` / `MultiEdit` / `ApplyPatch` 碰壁制造失败记录**——第一步必须直接调用 `Agent` 派发执行层 Worker 交用户确认；
  - 若用户**显式要求「不派子代理 / Worker、主代理直接改业务代码文件」**，同样**不要先试调一次 `Write`/`Edit`/`MultiEdit`/`ApplyPatch` 触发失败**，而是直接向用户说明 `Intent` 模式禁止主代理直写业务代码，并引导用户把输入框切到 **`Native`** 模式（或允许改用 `Agent` 派发 Worker）；
  - 不修改 `write.ts` 未读保护规则，仅在尾部 reminder 提示层预防无效工具调用与失败噪声。

## 规划 Skill 的 `review_gate` 桥接（去枚举化）

Skill frontmatter 支持 `review_gate` 声明：
- 允许布尔 `true` 或任意非空阶段标签字符串（如 `spec` / `tickets` / `prd` / `design`，旧值 `plan | spec | tickets` 无缝兼容）；可选 `review_gate_has_next_stage` 仅作兼容解析，不再生成额外审批按钮。
- 加载带该声明的 Skill 时，在 `<skill_content>` 末尾追加中立英文桥接句，要求通过 `ExitPlanMode` 非阻塞展示可审阅产出与关联 `artifacts` 后结束本轮等待用户自然回复确认；**不再要求模型先调用 `EnterPlanMode`**，也不提点击审批按钮，不修改静态 `system`、`tools` 或请求前缀。

## 验收场景

1. **Settings 与 T1 优先级**：Settings 移除 `planArtifactDirectories`（「规划文档目录」），读取旧 `setting.json` 残留字段不报错；在已有 `Recent` 记录的项目下修改 Settings「执行权限策略」与「新会话默认模式」，新建任务严格采用最新 Settings；修改执行权限策略后活跃会话的下一次工具判定立即生效。
2. **双模式切换与前缀缓存**：输入框仅显示 `Native` / `Intent`（附当前执行策略提示）；跨模式切换前后主模型 `system + tools` 请求前缀逐字节一致，`Intent` 约束仅经尾部 `<system-reminder>` / MCS 注入。
3. **移除外部实验区与文档修改总卡**：右侧栏无「实验区」tab、无实验区免审写/Shell 放行；仓库内纯文档（`.md`/`.mdx`/`.txt`/`.mmd`/`.mermaid`）经总卡（`RequestDocEdit` / `zcode_request_doc_edit`）申报 `why` + 磁盘核验 `create`/`modify`/`delete` + 逐项 `how` 后放行（支持部分勾选、Core 物理删文件、本轮累加清零、未批先写硬拒绝）；详细验收项见 [intent-doc-edit-gate-and-remove-experiments.md §6](specs/intent-doc-edit-gate-and-remove-experiments.md#6-验收场景与回归矩阵)。
4. **非阻塞方案展示块与外迁止血**：`Native`（含 `YOLO`）与 `Intent` 下调用 `ExitPlanMode` 均在对话流中以**默认完整展开**的突显 Markdown 卡片呈现，单一自由 `label`、无正则硬拆任务票、无审批按钮、无底部「待审批 / 核对提问模式」横条；持久化文件落盘于 `<dataBaseDir>/.zcode/plans/<workspace-key>/plan-<sessionId>.md` 不污染仓库 Git；只读 `artifacts` 仅接受工作区内合法文件与会话 Gen UI 目录；同轮调用后模型交还控制权等用户自然回复。
5. **严格意图层 / 执行层物理分层与危险命令解耦**：
   - `Intent` 模式下主 Agent 派发只读 `Explore` / `read_only` Worker 与写入会话 Gen UI 目录免审批；仓库内纯文档（`.md`/`.mdx`/`.txt`/`.mmd`/`.mermaid`）未批先写直接 `deny`（`mode.intent.docEditApprovalRequired`）引导先调总卡，经总卡批准后写改项放行、删除项由 Core 物理删除；主 Agent 试图直接修改业务源码/HTML/配置时权限层直接 `deny`（`mode.intent.directProjectMutationDenied`）并引导改由执行层 Worker 落地；主 Agent 本轮未授权运行非只读命令（如必要的一次性诊断/复验）时弹本地化「允许本轮运行命令」浮层（展示命令、工作目录、用途/模型说明与确认原因，无持久始终允许，`YOLO` 下同样询问），提供「只允许这一条 / 允许本轮运行命令 / 拒绝」三个选项；点「只允许这一条」（`allowOnce`）仅放行本条、下一条非只读命令仍弹窗，点「允许本轮运行命令」（`allowTurn`）后本轮其余命令按执行策略运行（`YOLO` 不再询问），下一轮首次运行命令重新弹出；两类 `allowTurn`（命令与 Worker 派发）授权互不串权，文档总卡不提供 `allowTurn`；
   - 主 Agent 派发/恢复可写执行层 Worker 时触发本地化「确认派发执行子代理」浮层（清晰展示 Worker 角色、具体任务说明与获批后生效的 `YOLO`/`Guarded`/`Build` 执行策略，支持收起胶囊、`/side` 核对与 T4 多 Worker `1 / N` 排队）；批准后 Worker 按执行层策略自主完成任务及顺带辅助文件修改，不再受事前文件白名单限制；
   - `Native` 主会话与执行层 Worker 中，危险命令单次确认（`matchDangerousCommand` → `user-once`）仅在 `Guarded` 策略生效，`YOLO` 下不再强弹；`Intent` 主 Agent 本轮授权后的危险命令同样按执行策略处理，触发授权的那条危险命令只确认一次并带风险提示。
6. **子代理权限边界**：全局 `Guarded` 时，用户在 Settings 亲手为某子代理配置的 `YOLO` 生效；外部插件/仓库 profile 声明 `bypassPermissions` 仍被 `restrictOnly` 收紧；`Intent` 下 `SendMessage` 恢复已结束执行层 Worker 经确认后按执行层权限恢复。
7. **问答 / 权限浮层全本地化与旧会话兼容**：10 语言包下无英文协议诊断句与 `source_files`/`worker_dispatch` 枚举泄露（中文界面全中文、英文界面全英文）；单题隐藏 `< 1 / 1 >`、无残留「忽略」文案、挂起输入提示改为 placeholder 轻提示；历史持久化 `mode="plan"` 会话冷恢复自动映射为 `Intent`，旧快照无 `intentCommandRun.description`/`riskNote`/`descriptionSource`/`confirmReason` 字段仍可正常解析，旧快照残留 `intentGrant*` 字段静默兼容不崩溃。
8. **`Native` / `Intent` 模式名指引与防试探写**：`Intent` Full 与 Sparse 轮内 reminder 均明确输入框双模式为 `Native`（按 `Build` / `Guarded` / `YOLO` 执行策略直接运行）与 `Intent`；当用户希望主代理不派 Worker 直接改项目文件时引导切换到 `Native`，不出现「Build 模式」「执行模式」作为输入框模式的编造说法；Full 与 Sparse 均明确禁止先试探调 `Write`/`Edit`/`MultiEdit`/`ApplyPatch` 改项目文件碰壁，要求第一步直接 `Agent` 派 Worker；用户显式要求不派子代理直接改项目文件时，reminder 明确要求不试调 `Write`、直接说明 `Intent` 禁止直写并引导切 `Native`；`Native ↔ Intent` 切换不改 `system[0..2]` 与 `tools` 段字节。
9. **命令用途、合并风险行、`?` 补充说明与默认换行**：模型给 Bash 传入中文对话的 `description` 与具体 `risk_note` 时，「允许本轮运行命令」浮层卡面只显示用途、单行风险/原因提示与一个默认换行（`wrapLongLines`）、保留 `max-h-40` 纵向滚动、右上角带悬浮复制按钮（无 `bash` 标签头）的命令代码块；`confirmReason` 非危险时按 `kind` 本地化以一行中性色原因显示（文案不暗示其余部分安全），`segment` 不单独占块；无 `description` 而有 `toolSummary` 时展示 `toolSummary` 并标明「模型说明」；无 `riskNote` 且非危险时风险条不占位（有 `confirmReason` 则显示原因行），`context.dangerous = true` 无 `riskNote` 时回退显示既有危险提示并与原因行互斥；普通 `Build`/`Guarded` Bash 弹窗传非空 `risk_note` 时显示该风险条，`Guarded` 危险命令硬提示兜底保留；完整 `context.cwd`、命中的 `segment` 详情与策略效果说明（`effect.*`，只描述「允许本轮运行命令」选项效果）统一收进标题右侧 `?` 图标浮层（悬停/聚焦/点击打开），不在卡面铺出。
10. **Worker 派发内容语言与内置类型本地化**：中文对话派发 Worker 时工具描述/schema 引导 `role` 与 `description` 用中文；确认卡片中 `agentType = "general-purpose"` 显示「通用执行子代理」（`Explore` 显示本地化只读探索名称），自定义 `agentType` 原样展示，不再拼接英文 `general-purpose`。
11. **挂起弹窗普通新消息抢占与只读旁路**：存在权限/问答阻塞浮层（展开或收起、`readOnlyVerifyEnabled` 开或关）时，在主输入框发送普通新消息：旧前台轮被终止、关联挂起交互与 broker deferred 被取消、双端权威 snapshot 与增量帧清空 `pendingInteractions`（本地胶囊与收起状态同步回收）、新消息立即以 `startNow` 进入主会话新 turn 而不进 `queue` 或 Worker；输入 `/side <问题>` 或 `/btw <问题>`（或自行打开侧边栏对话）则保留挂起项、不打断旧轮并打开 `readOnlyVerify: true` 只读辅助对话；仅存在 `workspaceHookReview` 时不触发抢占清理。
