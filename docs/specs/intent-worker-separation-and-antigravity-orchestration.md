# Intent 专属 Worker 分离、动态身份提示词与 Antigravity 意图层编排 Spec

## 1. 背景与目标

当前实现复用内置 `general-purpose` 兼任 Native 通用子代理与 Intent 执行层 Worker，带来三类问题：
1. **语义与配置耦合**：`general-purpose` 的内置描述仍残留原版“代码搜索助手”措辞，且 Worker 默认模型被迫借壳 `general-purpose` 覆盖项，配置 Native 子代理与 Intent 执行层互相串扰；
2. **Worker 执行底盘偏薄且动态角色偏弱**：`SubagentContextBuilder` 裁掉了主会话的编码风格、`# Harness`、`# Finishing work`、`# Context management` 纪律；自由文本 `role` 只附在 system prompt 末尾，未在首段真正塑造专家身份视角；
3. **Antigravity 作为 Intent 意图层缺少派发能力**：Antigravity 在 Intent 模式下受限于单进程 ACP 边界无法派发 Zeno 执行层 Worker（只能只读探索与写实验目录），且缺少多会话空闲 `agy.exe` 的内存回收策略。

本 Spec 明确「Native `general-purpose` / Intent 专属 `worker` 物理分离」「主会话执行降级版 Worker 底盘与顶部动态身份提示词」「Antigravity 意图层经 `zcode-host` 派发 Zeno 原生 Worker」「Antigravity 不做 Worker」「空闲 `agy.exe` LRU 回收」的产品规则、状态所有者、接口契约与验收场景。

---

## 2. 产品规则

### 2.1 双模式内置子代理严格分离（Native vs Intent）
- 新增内置子代理类型 **`worker`**（`BuiltInSubagentName = "general-purpose" | "Explore" | "worker"`）。
- **新建派发（`Agent` 工具）互斥**：
  - **`Native` 模式**：仅暴露 `general-purpose`（保持原版定位与描述）、`Explore` 及自定义/插件 agent；**隐藏且拒绝新建 `worker`**；省略 `subagent_type` 时默认为 `general-purpose`。
  - **`Intent` 模式**：仅暴露 `worker`、`Explore` 及自定义/插件 agent；**隐藏且拒绝新建 `general-purpose`**；省略 `subagent_type` 时默认为 `worker`。
- **存量续聊兼容**：同一会话在 `Native` ↔ `Intent` 切换后，**不阻断 `SendMessage` 续接已有 `agentId`**（Intent 下续接可写子代理仍走派发/恢复确认），防止在跑或已完成的子代理变成孤儿。
- **独立默认模型配置位**：
  - 设置页（`SubagentsSection` / `ModelCollaborationSection`）及持久化配置（`subagent-runtime-config` / `subagentsService` / `subagentDataSync`）为 `worker` 提供独立于 `general-purpose` 的默认模型覆盖位与「跟随主模型」开关。
  - 模型解析优先级保持单一链：`本次派发显式指定 model / reasoning_effort` > `设置页 worker 默认模型` > `继承当前会话模型`（内置 `worker` 不套用 Coding Plan 默认替换 Flash 规则，确保未配置时真实继承当前主模型）。
  - **预确认拦截与一致展示**：`Agent` 工具的模式互斥与 `antigravity-acp` Worker 模型拒绝在权限确认浮层弹出**之前**（`validateInput` / `resolveInput`）以可恢复工具错误返回并附可选原生模型候选；确认浮层元数据 `workerDispatch.resolvedModelLabel` 由与启动期完全同源的模型解析函数计算（模型名 + 思考档位）。`antigravity-acp` 的判据为 provider `api.type === "antigravity-acp"`、`externalTurnExecutor.supportsSelection` 或既有 Antigravity providerId 前缀（与 claude-mem 排除规则同源）。
  - 在会话中显式为不同任务指定不同模型（例如「前端用模型 A，后端用模型 B」）仅作用于该次派发，不改写全局默认配置；派发确认弹窗中必须醒目展示本次实际落选的模型名称与思考档位。
- **不设人为并发硬上限**：维持原版 `Explore`、`general-purpose` 与新 `worker` 均不加死板并发数上限（原生 Worker 为轻量同进程异步流）；提示词区分 Worktree 隔离态与同目录共享态（无 Worktree 时避免多路同时写同一文件；有 Worktree 隔离时允许改动共享挂载文件但尽量避免两路同时大重构同一核心函数体）。

### 2.2 `worker` 执行底盘（主会话执行降级版）与顶部动态身份提示词
- **`Explore`** 继续保持极简只读瘦子代理。
- **`worker`** 升级为 **「主会话执行内核降级版」**：
  - **保留主会话执行纪律**：完整复用主会话的 `Dynamic Behavior`（代码风格、写前核查、如实汇报）、`# Harness`（专用工具优先、并行调用、被拒调整）、`# Finishing work`（抗过早停止、先诊断修复报错与测试）与 `# Context management`，并继承 `AGENTS.md`、`Skill` 列表与 `MCP`。
  - **剥离顶层会话专属能力**：剔除 `EnterPlanMode` / `ExitPlanMode`、禁用递归派发（`subagents.enabled = false`）、不注入 Desktop 视图寒暄与持久记忆写入指令。
  - **顶部动态身份提示词**：`Agent` 工具（及 `zcode_worker_dispatch`）支持两个互补字段：
    - `role`（简短自然语言称呼，如「前端视觉精修专家」，用于确认弹窗标题与侧边栏卡片展示）；
    - `role_prompt`（可选，2–5 句由意图层根据任务定制的专家身份视角、关注重点与方法论）。
  - `role` 与 `role_prompt` 注入在 `worker` system prompt **最顶部（紧跟 CLI 前缀）** 以发挥首因效应；紧随其后是主会话执行降级版底盘、Worker 协作与 1 跳 `user_direct_steer` 纪律、以及 `## Acceptance criteria`。
  - 安全底线：`SUBAGENT_LAUNCHER_MESSAGES_NOTE` 明确声明动态身份提示词只塑造专业视角，绝不能覆盖权限模式、安全边界或用户的直接纠偏。

### 2.3 Antigravity 作为 Intent 意图层派发 Zeno 原生 `worker`（Antigravity 本身不做 Worker）
- **定位分工**：
  - **Antigravity 不作为 `worker` 模型被派发**（防止多开 ~270 MB 独立 `agy.exe` 进程与弱可控问题）；
  - **Antigravity 自带子智能体（如 `research`）在 Intent 模式下继续放行可用**（仅既有护栏屏蔽 `browser` 子代理），其工具调用仍经 `session/request_permission` 受 Zeno Intent 边界约束（只读调研自动放行，越界修改源码直接 `deny`）；
  - **Antigravity 作为 Intent 意图层时，经同进程 `zcode-host` Eager MCP 派发 Zeno 原生 API 模型作为执行层 `worker`**。
- **经 `zcode-host` 暴露的 4 个固定、极简工具**（schema 在 `session/new` 一次性注册且不随模式或模型变化改写，保护 Prompt 缓存）：
  1. `zcode_worker_dispatch`：`{ role, role_prompt?, description, prompt, acceptance_criteria?, model?, reasoning_effort? }`
     - 仅在 `Intent` 模式下允许调用（`Native` 下返回明确提示不执行）；
     - 经 Zeno Core 唯一 `subagentPort` 触发同一套本地化 **Intent Worker 派发确认弹窗**（**ACP 侧直通不弹第二次 MCP 权限框**）；
     - 批准后异步启动 Zeno 原生 `worker`，立即返回 `{ status: "launched", agentId, model }`；
     - Worker 完成后，Zeno Core 通过后台完成通知事件驱动自动唤醒 Antigravity 续跑，推送有大小上限（如 8 KB）的精简报告，**零轮询浪费**。
  2. `zcode_worker_message`：向指定 `agentId` 发送续接指令（复用 `SendMessage` 通道，用户亦可在 UI 侧边栏对该 Worker 发 1 跳直连纠偏）。
  3. `zcode_worker_status`：查询指定 `agentId` 或当前会话活跃 Worker 状态与结果摘要（只读，免确认直通）。
  4. `zcode_list_worker_models`：按需查询当前凭据就绪、可用作执行层 Worker 的原生 API 模型列表（**自动过滤掉 `antigravity-acp` provider**，仅返回 `{ id, name, reasoningLevels, isDefaultWorker }` 精简列表，只读免确认直通；绝不把模型清单塞进 `systemPrompt.append` 破坏缓存）。

### 2.4 Antigravity 空闲进程 LRU 回收（保云端缓存、控多会话内存）
- 单个 `agy.exe` 常驻约 250–275 MB；为避免多标签页积累内存且不额外损失长 TTL 云端 Prompt Cache，采用以下精确回收策略：
  - **`maxWarmProcesses = 3`**：最多常驻保活 3 个 `agy.exe` 进程；超出后按 LRU 回收最久未交互的空闲进程；
  - **`idleTtlMs = 30 * 60 * 1000`（30 分钟）**：后台非活跃会话空闲满 30 分钟后自动回收；
  - **聚焦会话保活**：当前窗口聚焦的活跃会话至少保活 1 个，不因 30 分钟空闲被主动杀掉；
  - **Pinned 永不回收**：正在执行 turn、存在挂起权限/问答交互、或仍有已派发后台 Worker 运行中的会话严禁回收；
  - **无损恢复**：回收前确认 `acpSessionId` 已持久化（不删除 Zeno SQLite 历史或隔离目录会话文件），下次发言走 `session/resume` 且保持 `systemPrompt.append` 与 MCP tools schema 前缀字节不变，确保仍在云端 TTL 内的 Prompt Cache 可继续命中。

---

## 3. 状态所有者与事件顺序

```text
Intent 模式主会话（Zeno 原生引擎 或 Antigravity ACP 意图层）
  │
  ├─ [调研期] 原生走只读 Explore / Antigravity 走自带只读 research（自动放行）
  ├─ [点名换模型] 按需调 zcode_list_worker_models（过滤 antigravity-acp，不污染系统提示前缀）
  │
  ▼ [派发执行层]
  原生走 Agent(subagent_type="worker") / Antigravity 走 zcode-host MCP zcode_worker_dispatch
  │  (ACP 侧直通 zcode_worker_dispatch，不弹二次 MCP 权限框)
  ▼
Zeno Core 唯一 subagentPort + PermissionService  [唯一派发与审批所有者]
  ├── 解析模型：explicit model > 设置页 worker 默认模型 > 父会话模型（若解析到 antigravity-acp 则拒绝并提示可选原生模型）
  ├── 弹出唯一本地化「派发执行 Worker」确认卡（展示 role、目标任务、实际落选模型与思考档位）
  ├── 批准后在同进程内启动轻量原生 AgentRuntime (type="worker", governanceMode="native")
  │     └── 顶部 role + role_prompt + 主会话执行降级版底盘 + acceptance_criteria
  └── 立即返回 agentId；用户可随时在侧边栏发 1 跳 user_direct_steer
  ▼ [Worker 完成]
Zeno Core 后台子代理完成回调
  └── 自动唤醒主会话（原生续轮 / Antigravity 触发续轮提示），送回有界精简报告
```

- **唯一状态所有者**：
  - 内置子代理模型覆盖与继承规则由 `subagentsService` + `subagent-runtime-config` 统一持久化，为 `general-purpose`、`Explore`、`worker` 提供独立槽位；
  - Worker 生命周期、派发审批、1 跳直连纠偏与完成通知由 Zeno Core `subagentPort` 独占，`zcode-host` 仅做无状态 MCP 协议桥接；
  - Antigravity `agy.exe` 进程池与 LRU/空闲回收由 `AntigravityAcpTurnExecutor` 独占，与 Zeno SQLite 历史记录解耦。

---

## 4. 验收场景

1. **双模式互斥**：`Native` 模式 `Agent` 工具仅列出 `general-purpose` / `Explore`（调用 `subagent_type="worker"` 被拒）；`Intent` 模式仅列出 `worker` / `Explore`（调用 `subagent_type="general-purpose"` 被拒）；切模式后 `SendMessage` 仍可续接已有 `agentId`。
2. **动态身份与降级主会话底盘**：派发 `worker` 并传 `role`、`role_prompt`、`acceptance_criteria`，验证生成的 system prompt 顶部出现定制身份段，紧随主会话 `Dynamic Behavior`、`# Harness`、`# Finishing work`、`# Context management`，且不含 `EnterPlanMode`/`ExitPlanMode`/`Agent` 工具。
3. **独立默认模型与按任务指定模型**：设置页独立保存 `worker` 默认模型不影响 `general-purpose`；会话中分别显式指定前端模型 A、后端模型 B 时，两个 Worker 各自落选对应模型且派发确认弹窗准确展示，且不修改全局默认设置；显式指定 `antigravity-acp` 模型当 Worker 时返回清晰可恢复提示。
4. **Antigravity 意图层派发**：Antigravity 在 `Intent` 模式下可调用自带 `research` 只读调研；调用 `zcode_list_worker_models` 返回已过滤 `antigravity-acp` 的精简原生模型列表（免弹窗）；调用 `zcode_worker_dispatch` 仅弹一次 Zeno 本地化派发确认弹窗，批准后启动原生 Worker 并在完成后自动唤醒 Antigravity 回传精简结果；`session/resume` 前缀字节不变。
5. **LRU 空闲进程回收**：打开 4 个空闲 Antigravity 会话时自动回收最旧的 1 个（保留 3 个 warm）；空闲超过 30 分钟的非聚焦会话自动回收；活跃/挂起审批/有在跑 Worker 的会话永不被回收；回收后回看历史不重启 `agy.exe`，继续发言走 `session/resume` 正常接续。
