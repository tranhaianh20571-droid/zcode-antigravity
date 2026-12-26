# Intent 专属 Worker 分离、动态身份提示词与 Antigravity 意图层编排 Spec

## 1. 背景与目标

当前实现复用内置 `general-purpose` 兼任 Native 通用子代理与 Intent 执行层 Worker，带来三类问题：
1. **语义与配置耦合**：`general-purpose` 的内置描述仍残留原版“代码搜索助手”措辞，且 Worker 默认模型被迫借壳 `general-purpose` 覆盖项，配置 Native 子代理与 Intent 执行层互相串扰；
2. **Worker 执行底盘偏薄且动态角色偏弱**：`SubagentContextBuilder` 裁掉了主会话的编码风格、`# Harness`、`# Finishing work`、`# Context management` 纪律；自由文本 `role` 只附在 system prompt 末尾，未在首段真正塑造专家身份视角；
3. **Antigravity 作为 Intent 意图层缺少派发能力**：Antigravity 在 Intent 模式下受限于单进程 ACP 边界无法派发 Zeno 执行层 Worker（只能只读探索与写实验目录），且缺少多会话空闲 `agy.exe` 的内存回收策略。

本 Spec 明确「Native `general-purpose` / Intent 专属 `worker` 物理分离」「主会话执行降级版 Worker 底盘与顶部动态身份提示词」「Antigravity 意图层经 `zcode-host` 派发 Zeno 原生 Worker」「Antigravity 不做 Worker」「空闲 `agy.exe` LRU 回收」「可选只读 Worker（`read_only`，供跨模型独立审阅，不替代 Explore / `research`）」的产品规则、状态所有者、接口契约与验收场景。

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
  1. `zcode_worker_dispatch`：单条 `{ role, role_prompt?, description, prompt, acceptance_criteria?, model?, reasoning_effort?, read_only? }`，或批量 `{ workers: [ <同单条字段>, ... ] }`（二选一，见 §2.3.3）
     - 仅在 `Intent` 模式下允许调用（`Native` 下返回明确提示不执行）；
     - 经 Zeno Core 唯一 `subagentPort` 触发同一套本地化 **Intent Worker 派发确认弹窗**（**ACP 侧直通不弹第二次 MCP 权限框**）；
     - 批准后异步启动 Zeno 原生 `worker`，立即返回 `{ status: "launched", agentId, model }`；
     - Worker 完成后，Zeno Core 通过后台完成通知事件驱动自动唤醒 Antigravity 续跑，推送有大小上限（如 8 KB）的精简报告，**零轮询浪费**。
  2. `zcode_worker_message`：向指定 `agentId` 发送续接指令（复用 `SendMessage` 通道，用户亦可在 UI 侧边栏对该 Worker 发 1 跳直连纠偏）。
  3. `zcode_worker_status`：查询指定 `agentId` 或当前会话活跃 Worker 状态与结果摘要（只读，免确认直通）。
  4. `zcode_list_worker_models`：按需查询当前凭据就绪、可用作执行层 Worker 的原生 API 模型列表（**自动过滤掉 `antigravity-acp` provider**，仅返回 `{ id, name, reasoningLevels, isDefaultWorker }` 精简列表，只读免确认直通；绝不把模型清单塞进 `systemPrompt.append` 破坏缓存）。

#### 2.3.1 契约与权限/唤醒实现细则（票 02 冻结）
- **跨层端口（`@zcode/contracts`）**：`ExternalTurnHost` 新增可选 `workers?: ExternalTurnWorkerHost`，由 Core `createExternalTurnHost` 实现并注入：
  - `listModels(): Promise<ExternalTurnWorkerModelInfo[]>`（`{ id: "providerId/modelId", name, reasoningLevels, isDefaultWorker }[]`）：现读 `modelCatalogPort.listModels()` 活视图，过滤 `disabledReason` 条目及所有 `antigravity-acp` 条目（判据同 §2.1：provider `api.type` / `providerApiType` / `externalTurnExecutor.supportsSelection` / providerId 兜底），`isDefaultWorker` 用同源 worker 模型解析链判定；按 `isDefaultWorker` 降序、`id` 升序稳定排序并整体裁剪至 ≤ 2 KB，绝不写入 `systemPrompt.append`。
  - `dispatch(input)` / `message(input)` / `status(input)`；另提供可选同步只读 `hasRunningWorkers?(): boolean` 供 adapters 进程回收 pinned 判定直接读取 Core `runtimeTaskRegistry` 活快照（事件触发时读取，非模型轮询）。
  - adapters 侧 `zcode-host` 服务器通过 `getWorkerHost: () => state.workerHost` 惰性读取当前会话最近一次 `executeTurn` 注入的 `host.workers`；`zcode-host` 始终静态注册全部 4 个工具（无 workerHost 时调用返回明确 unavailable 提示而非增删 schema）。
- **ACP 权限单次确认与直通**：
  - `zcode_list_worker_models`、`zcode_worker_status` 加入 `ZCODE_HOST_SAFE_TOOL_NAMES`，且在 `acp-interaction-bridge` 内对经 `classifyAntigravityZcodeHostPermission` 严格验证（`verified === true`）的这两个只读工具**直接在 ACP 内存返回 `allow_once`**，不调用 `host.requestPermission`（因此 Build/Guarded/YOLO/Intent 全策略零弹窗、不触发 UI broker）。
  - `zcode_worker_dispatch`、`zcode_worker_message` 经 `classifyAntigravityZcodeHostPermission` 验证为 `zcode-host` 本体工具后，在 ACP `session/request_permission` 侧**直通 `allow_once`**（不调用 `host.requestPermission`），交由 `agy` 发起实际 MCP HTTP `tools/call` 到 `zcode-host`；由 Core `ExternalTurnWorkerHost` 唯一执行权限与启动：
    - `dispatch`：先查 `runtime.getGovernanceMode() === "intent"`（非 Intent 直接返回说明、不弹窗不启动）→ 用同源 `previewSubagentWorkerModel` 做确认前模型/`antigravity-acp` 校验（失败直接返回含原生候选的可恢复 `message`，不弹窗）→ 构造与 `Agent(subagent_type="worker")` 完全相同的输入调用 `resolveRuntimeSubagentAction` 生成 `workerDispatch`（含 `role`、`resolvedModelLabel`）→ 经 `runtime.permissionService.checkPermission`（`intentSubagentAction: "worker_dispatch"`，`ruleId: "mode.intent.workerDispatch"`，`approvalMode: "user-once"`，`optionsPolicy: "worker-dispatch-turn-allow"`（见 §2.3.3，v3 客户端经 `toLegacyPermissionOptionsPolicy` 降级为 `no-always-allow` 单次确认），项目 deny/ask 规则同样生效）与 `runtime.permissionBroker.requestPermission` 弹出**唯一一张本地化 `WorkerDispatchPermissionBlock` 确认卡**，并落 `PermissionRequested` / `PermissionResolved` 事件 → 批准后调用 `runtime.subagentPort.launch({ agentType: "worker", alwaysBackground: true, ... })`（不把父 ACP turn 的 abortSignal 绑给后台 Worker），`readyGate` 就绪后立即返回 `{ status: "launched", agentId, role, model }`。
    - `message`：复用 Core `SendMessage` 权限语义（Intent 下经 `resolveRuntimeSubagentAction(..., "SendMessage")`：`read_only_ok` 免弹窗；可写目标生成 `action: "resume"` 的 `workerDispatch` 走唯一一次恢复确认卡；Native 下按 `SendMessage` 原生免确认语义放行），批准后调 `runtime.subagentPort.sendMessage(...)`（支持运行中投递、终态后台恢复与跨模式续接）。
    - `status`：只读汇总该会话经 `zcode-host` 派发的 Worker 在 `runtimeTaskRegistry` 中的最新状态与有界报告预览，整条工具响应严格 ≤ 8 KB。
- **侧边栏与 1 跳纠偏可见性**：派发获批并 `launch` 返回 `async_launched` 后，Core 在父会话当前 assistant 消息上经 `persistPart` 落一个规范 `tool: "Agent"`、`callID = parentToolCallId` 的 completed tool part，`part.metadata` 与 `state.metadata` 带结构化 `{ agentId, childSessionId, outputFile, background: true, agentType, description }`（满足 `hasStructuredSubagentFacts`），`state.input` 与 `state.output` 同原生后台 `Agent` 回执一致。配合 `runner` 既有的 `SubagentSpawned`/`SubagentStopped`（同 `parentToolCallId`），现有侧边栏子代理目录（`collectSubagentChildSessionIds`）、1 跳 `steerWorker`、冷恢复 `SendMessage` 无需任何特判即可找到该 Worker。
- **事件驱动自动唤醒（零轮询）**：后台 `worker` 完成沿用 `runner` → `enqueueBackgroundTaskNotification` → `runtimeCommandQueue`（`task-notification` 批次）→ `executeTurnCommand` 既有唤醒链。外部会话无活跃 turn 时立即开续轮；有活跃外部 turn 时命令留在队列中在当前 turn 收口后串行续跑（不与 ACP `session/prompt` 并发，不依赖 `steerTurn` 打断在跑 turn）。当本轮输入来自 `inputSource === "background_task"` 的唤醒时，`runExternalTurn` 仅对**发送给 Antigravity 的 prompt 文本**提取各 `<task-notification>` 的 `<status>`/`<summary>`/`<result>`（XML 反转义），将报告经共享 `formatSubagentHandback`（`[Subagent hand-back]` 框架、逐行两格缩进）包装并按 UTF-8 **总字节 ≤ 8192（8 KB）** 有界截断；Zeno 持久化的规范 `<task-notification>` 历史与 UI 任务卡保持原文不变（配套修复：原生 provider 2xx JSON 业务错误探测 `readLimitedResponseText` 超过 64,000 字符分支改为非阻塞 `reader.cancel()`，避免 `response.clone()` tee 对侧未读时 `await cancel()` 永久挂起导致长报告 Worker 不完成）。

#### 2.4 Antigravity 空闲进程 LRU 回收（保云端缓存、控多会话内存）
- 单个 `agy.exe` 常驻约 250–275 MB；为避免多标签页积累内存且不额外损失长 TTL 云端 Prompt Cache，采用以下精确回收策略：
  - **`maxWarmProcesses = 3`**：最多常驻保活 3 个 `agy.exe` 进程；超出后按 LRU 回收最久未交互的空闲进程；
  - **`idleTtlMs = 30 * 60 * 1000`（30 分钟）**：后台非活跃会话空闲满 30 分钟后自动回收；
  - **聚焦会话保活**：宿主通过 `AntigravityAcpTurnExecutor.setFocusedSession(sessionId | undefined)`（同时暴露为 `ExternalTurnExecutorPort.setFocusedSession?`）标记当前窗口聚焦会话；聚焦会话对 30 分钟 TTL 与 `maxWarmProcesses` LRU 均免主动回收，至少保活 1 个；
  - **Pinned 永不回收**：正在执行 turn（`state.activeTurn !== undefined`）、存在挂起权限/问答交互（`session/request_permission`、`elicitation/create`、`elicitation/request` 在途计数 > 0，或正在关闭/回收中）、或 `hasRunningWorkers()` 为真的会话严禁回收；
  - **触发与定时器**：进程池参数经 `AntigravityAcpTurnExecutorOptions.processPool` 注入（`enabled` 默认 `true`、`maxWarmProcesses` 默认 `3`、`idleTtlMs` 默认 `30 * 60 * 1000`、`checkIntervalMs` 默认 `60_000`、`now` 默认 `Date.now` 供虚拟时钟测试注入）。构造时启动 `setInterval` 周期检查并 `.unref()`，`close()` 时清除；每个 turn 结束 `finally` 也触发一次维护扫描，另外暴露 `runProcessPoolMaintenance()` 供宿主/测试确定性触发。纯选择函数 `selectIdleReclaimVictims` 统一计算 TTL 与 LRU 受害者，保证先 TTL 后容量、按 `lastUsedAt` 升序淘汰、同一批次同一策略唯一来源。
  - **无损恢复**：回收前确认持久化 binding 中存在非空 `acpSessionId` 且 `!broken`（未持久化绝不杀进程），并在真正 `terminate()` 前同步复核非 pinned、非聚焦、非回收中；只调用 `manager.terminate()` 停止 `agy.exe` 并清空 `state.manager`/`state.acpSessionId` 等 live 句柄（保留 `state.zcodeHost` MCP 句柄、SQLite 历史、`profileDir` 文件与 `sessionEntry` 绑定记录，不走 `closeSession`）。下次发言时 `#ensureProcess` 新建进程，`ensureAntigravityAcpSession` 走持久化 `existingBinding.acpSessionId` 的 `session/resume`，`systemPrompt.append` 原样复用 `existingBinding.systemPromptAppend` 保证逐字节不变（Handoff 按 `lastSyncedMessageId` 走 `delta`），确保仍在云端 TTL 内的 Prompt Cache 可继续命中。

#### 2.3.2 实机验收缺陷收口（`agy.exe` v1.6.3 线包实证，2026-12-24）

基于 `agy.exe` v1.6.3 真实 ACP 抓包与 V4 协议命令链路，冻结以下四条不变量：

- **A. Antigravity 账号/模型/档位切换首发即成功（`ModelSelected` 不依赖 AI SDK factory）**：
  - 背景根因：`switchModelConfig` / `applyRequestedSessionConfig` 在 `app.setModel` / `app.setThoughtLevel` 已成功落库后调用 `runtime.emitModelSelected`，而后者仅为读取 `contextWindow` 无条件调用 `createRuntimeModel` → AI SDK `modelFactory` → 对 `antigravity-acp` 抛错（`model-execution.ts`「Antigravity ACP Provider 不能通过 AI SDK model factory 执行」），导致命令返回 failed、`ModelSelected` 未发出；第二次点击因 `previousSelection` 已是目标值命中 `noop` 绕过该路径，表现为「首次必失败、再点才成功」。
  - 规则：Core 在 `runtime/model-selection.ts` 提供唯一外部执行器选型判据 `isExternalTurnModelSelection(runtime, selection)`（`isAntigravityAcpProvider(providerId)` → `externalTurnExecutor?.supportsSelection(selection)`（异常不致命）→ `modelCatalogPort.listModels()` 匹配项的 `providerApiType`），并禁止对上述外部执行器选型调用 AI SDK `createRuntimeModel` 仅做元数据/预演/旁路用途：
    - `emitModelSelected`：传入 `options.model` 时照旧取 `options.model.properties.contextWindow`；未传且目标选型属外部执行器时，不调用 `createRuntimeModel`，改从 `modelCatalogPort?.listModels()` 匹配条目读取 `contextWindow`（目录缺席、未命中或非正数时回退 `null`，V4 `product-projection` 已兼容 `number | null`）并正常落 `ModelSelected` 事件；原生选型保持原行为。
    - `getContextComposition`：目标选型属外部执行器且没有匹配的有效 request composition 时直接返回 `null`（不做 AI SDK `draft-preview` 抛错）。
    - `generateTitleCandidateImpl`：`requestedModelSelection` 属外部执行器时直接返回 `null`（标题由外部引擎自身机制处理，不走 AI SDK 标题 sidecar）。
- **B. `zcode-host` Eager MCP 权限桥 provenance 兼容真实 `agy.exe` v1.6.3 载荷**：
  - 实机 `session/request_permission` 载荷特征：`toolCall.sessionUpdate = "tool_call"`、`toolCall.name = "mcp_zcode-host_<tool>"`、`kind = "other"`、`title = "Run mcp_zcode-host_<tool>"`（**不带 `?`**；旧 mock 带 `?` 且未填 `name` 导致漏测）、`rawInput` 为工具参数对象（如 `{ "toolSummary": "..." }`），`options` 为 `{ optionId: "allow", kind: "allow_once" }` / `{ optionId: "deny", kind: "reject_once" }`。
  - 规则（`zcode-host-permission-policy.ts`）：`directMatch` 命中 title 后，`toolCall`/`record` 上的显式工具名允许为**裸工具名**或**精确 `mcp_${ZCODE_HOST_PERMISSION_SERVER_NAME}_${toolName}`**，二者之外一律 `rejected()`；显式 server 兜底分支（`explicit`）同样把精确的 `mcp_zcode-host_<tool>` 归一为裸工具名后再查 allowlist。
  - 参数与身份严格隔离：`readExplicitToolName` **只读协议字段 `record` 与 `toolCall`**，不再读 `rawInput`（防止工具业务参数 `rawInput.name` / `rawInput.toolName` 被误当工具身份造成误判或误拒）；proxied `MCP Tool` 分支仍按既有 `ServerName`/`ToolName` 精确校验；`CommandLine`/`commandLine` 与伪造 `name`（如 `mcp_evil_<tool>`）继续 fail-closed。
  - 效果：验证通过的 `zcode_list_worker_models` / `zcode_worker_status` 在 ACP 内存直接 `allow_once`（选项匹配 `kind: "allow_once"`，回传真实 `optionId: "allow"`），`zcode_worker_dispatch` / `zcode_worker_message` ACP 侧直通 `allow_once` 并进入 Core 唯一 `workerDispatch` 确认卡，全链路不再被 Core 通用权限仲裁以 `kind: "other"` 静默拒绝。
- **C. Worker 显式模型未命中时候选与发现工具指引纯净**：
  - 规则（`subagent-selection.ts` `resolveExplicit`）：先用全量目录解析，若精确解析到 `antigravity-acp` 条目则保留既有专属拒绝链路（`buildAntigravityWorkerModelMessage` 给出原生候选）；其余情况在**剔除所有 `antigravity-acp` 条目后的原生候选子集**上执行 `resolveModelReference` 匹配与失败文案生成。这样子集不含 Antigravity 会话的 `current` 条目，裸原生模型名不会再被 `other_provider` 以「不能离开 Antigravity 会话 provider」拒绝，`not_found` 候选清单也不再泄露不可作为 Worker 的 Antigravity 模型。
  - 发现工具命名：`zcode_worker_dispatch`（`external-turn-workers.ts`）返回的预检失败文案把 `call ListModels` 替换为 `call zcode_list_worker_models`（Antigravity 意图层只有 `zcode-host` MCP 工具，没有原生 `ListModels` 工具），与 `system-prompt-append` 指引一致。
- **D. Antigravity MCP 工具在 UI 渲染为 MCP 卡而非终端命令卡**：
  - 根因链：`agy.exe` 的 `session/update` `tool_call` 携带 `title = "Run mcp_zcode-host_<tool>"` 与 `name = "mcp_zcode-host_<tool>"`；`acp-event-translator` 原先直接把 `title` 存为 `part.tool` / `toolName` → V4 `ToolCallRow.toolName` → UI `toolCallRowAdapter` 把 `kind` 设为该 `toolName` → `toolIdentity.ts` `resolveLegacyKindFamily` 匹配 `run_` 前缀判为 `shell`（汇总为「已执行 N 命令」），且 `readLegacyMcpToolPresentation` 要求 `mcp__<server>__<tool>` 三段双下划线格式而命中失败，最终渲染成终端命令卡。
  - 规则（`acp-event-translator.ts` / `acp-event-translator-utils.ts`）：翻译器在 `ensureToolRecord` 识别 MCP 工具身份——优先取 `update.name`（`mcp_` 开头），其次解析 `title` 的 `Run mcp_<server>_<tool>?` 或裸 `mcp_...` 形态——规范化为标准 **`mcp__<server>__<tool>`** 写入 `record.toolName` / `part.tool` / `ToolCallScheduled.toolName`；server 段切分优先使用显式 `serverName`/`ServerName`/`mcpServer` 提示，其次精确匹配已知 `zcode-host_` 前缀，最后回退首个 `_`；`state.title` 保留原始可读标题，非 MCP 工具与 subagent/todo 投影优先级不变。规范化后 UI 既有 `readLegacyMcpToolPresentation` 命中 `mcp_tool` 展示并渲染 `McpToolCallBlock`，且 identity family 为 `unknown` 不再混入终端命令汇总组。
- **E. Antigravity 终端命令工具规范化与兜底工具卡超长标签截断**：
  - 根因：实机 `agy.exe` `run_command` 的 `tool_call` 里 `title` 是整条 shell 命令、`kind` 为 `execute`、`rawInput` 带大写 `CommandLine`（有时 `name` 为 `run_command`）。翻译器把 `title` 原样存成 `part.tool`，UI `resolveToolCallIdentity` 认不出是终端命令而落入 `FallbackToolCallBlock`；`FallbackToolCallBlock` 把超长 `toolCall.kind` 塞进 `whitespace-nowrap shrink-0` 的 `kindLabel`，把右侧 `secondaryText`（`已执行`）与 `primaryText`（`工具调用`）挤到 1 字宽竖向换行成 7 行。
  - ACP 规则：对非子代理投影、非 Todo、非 MCP 的 ACP 工具调用，当 `update.name === "run_command"` 或 `rawInput.CommandLine` 为非空字符串（大写 C 实机特征）时，`toolName` 规范化为 **`"Bash"`**，`input` 保留原 `rawInput` 全部字段并确保含 `command: rawInput.CommandLine`（若已有非空 `command` 则保留，`tool_call_update` 合入新 `CommandLine` 时同步刷新 `input.command`），`state.title` 保留原始标题。仅小写 `rawInput.commandLine` 且无 `name: "run_command"` 的旧式调用保持原行为（兼容既有 `title: "npm test"` 单测）。UI 命中 `"Bash"` → `ExecuteToolCallBlock`（标准终端命令卡 + 单行截断命令）。
  - UI 兜底规则（`FallbackToolCallBlock`）：当 `toolCall.title` 缺失或与 `toolCall.kind` 相同且 `toolCall.kind` 非空时，`kindLabel` 用短标签（`kindLabelOverride` ?? `chat.toolCall.toolCall`），`toolCall.kind` 放进带 `min-w-0 truncate` 的 `primaryText` 节点并开启 `prioritizePrimaryText`（超长单行省略号截断）；`secondaryText`（`statusLabel`）一律包成 `shrink-0 whitespace-nowrap`；`ToolSummaryRow` 的 `kindLabel` 容器在保留单行不换行的同时允许在有上限约束下截断（`min-w-0 max-w-full truncate` 由调用方/类名保护），杜绝任何长标签把右侧状态词压成竖排。

---

#### 2.3.3 多 Worker 批量派发合并确认与单轮派发授权（方案 A，2026-12-24）

- **背景根因**：实机 `agy.exe` 对非只读 MCP 工具是**串行逐个调用**的（第 1 个 `zcode_worker_dispatch` 批准返回后约 5ms 才发第 2 个调用）。用户在确认第 1 张卡时，第 2 个调用尚未发出，因此「纯 UI 合并同时挂起的弹窗」无法合并两次串行调用，一句话派发多个不同模型 Worker 会被迫逐个确认。
- **双路径方案（主路径批量合并卡 + 兜底路径单轮内存免重弹）**：
  - **主路径（批量合并确认卡）**：
    - `ExternalTurnWorkerHost` 契约新增可选 `dispatchBatch?(input: ExternalTurnWorkerBatchDispatchInput): Promise<ExternalTurnWorkerBatchDispatchResult>`；`ExternalTurnWorkerBatchDispatchInput = { workers: ExternalTurnWorkerDispatchInput[] }`；`ExternalTurnWorkerBatchDispatchResult = { status: "launched" | "denied" | "unavailable" | "invalid_request"; workers?: Array<{ agentId?: string; role: string; model?: string; status: "launched" | "failed"; message?: string }>; message?: string }`。
    - `zcode-host` **不新增第 5 个工具**，固定 4 工具静态注册不变；`zcode_worker_dispatch` 的 `DISPATCH_INPUT_SCHEMA` 仍为模块加载时创建的静态引用（运行期字节不随模式/模型变化），保留全部单条字段（含 §2.5 的可选 `read_only`），新增可选 `workers` 数组（`minItems: 1`、`maxItems: 16`、`items` 为含 `required: ["role", "description", "prompt"]` 的 `additionalProperties: false` 对象）。顶层移除强制 `required`，由 `execute` 严格校验**二选一**：单条参数齐全且不含非空 `workers`、或含 1–16 项非空 `workers` 且未混传顶层 `role`/`description`/`prompt`；混传、均缺失、`workers` 为空/超 16 项或某条目字段非法均直接返回 `{ status: "invalid_request", message }`（不抛裸异常、不调 host）。
    - `workers.length === 1` 复用 `host.dispatch`（返回原单条结果形状）；`workers.length > 1` 调 `host.dispatchBatch`（旧宿主未实现 `dispatchBatch` 时降级为 `Promise.all` 逐项 `host.dispatch` 并汇总为批量结果）。所有 `zcode_worker_dispatch` 响应经 UTF-8 预算保护（超 `MAX_TOOL_TEXT_BYTES` 时收紧条目 `message` 文本），MCP HTTP 响应整体仍受 8 KB 硬顶约束。
    - Core `dispatchBatch` 顺序不变量：校验 `governanceMode === "intent"`（否则 `unavailable`）与 `subagentPort` → 校验非空数组及全部条目必填字段 → **弹卡前全量预检**：逐项调用同源 `previewSubagentWorkerModel`，任一项失败（含显式/继承 `antigravity-acp`）立即返回 `{ status: "invalid_request", message }`（指明第几项序号与 `role`、过滤 `antigravity-acp` 的原生候选、把 `ListModels` 指引改写为 `zcode_list_worker_models`），**不弹确认卡、不启动任何 Worker** → 为每项 `resolveRuntimeSubagentAction` 生成条目上下文并组装带 `items` 的 `workerDispatch`（`action: "dispatch"`）→ 走唯一一次 `requestWorkerPermission`（若本轮已授权且未命中项目 `deny`/`ask`，`PermissionService` 直接 `allow`，`ruleId: "mode.intent.workerDispatchTurnAuthorized"`，不弹卡）→ 批准后用 `Promise.allSettled` **真正并行**调用 `subagentPort.launch`：每个 Worker 使用**独立** `parentToolCallId`、独立 `tracked` 记录、独立调用 `persistLaunchedWorkerToolPart` 落 `tool: "Agent"` part（侧边栏子代理目录与 1 跳 `steerWorker` 每个 Worker 均可见；后台 Worker 不绑父 ACP turn `abortSignal`）→ 汇总返回 `{ status: "launched", workers: [...] }`。
  - **兜底路径（「批准并允许本轮后续派发」单轮纯内存授权）**：
    - **协议选项策略**：`PermissionOptionsPolicy` 新增 `"worker-dispatch-turn-allow"`；`withIntentWorkerDispatch` 产出 `optionsPolicy: "worker-dispatch-turn-allow"` 且保留 `approvalMode: "user-once"`（继续跳过 PermissionRequest Hook 自动代批、`suggestedPermissionUpdates` 恒为空）。`buildProtocolPermissionOptions` 对该策略产出 3 个选项：
      1. `optionId: "allow_once"`（v4 wire `allowOnce`）、`response: { decision: "allow", reason: "Approved once" }`；
      2. `optionId: "allowTurn"`（常量 `PERMISSION_ALLOW_TURN_OPTION_ID`）、内部 `kind: TURN_ALLOW_PERMISSION_OPTION_KIND = "allow_turn"`，v4 wire 映为 `kind: "allowAlways"`、`optionId: "allowTurn"`；其 `response` **只含** `{ decision: "allow", reason: "Approved for this turn" }`，**绝不含 `permissionUpdates` 或 `sessionPermissionUpdates`**（因此不会写项目规则、不触发 `sessionPermissionUpdates` 会话规则、通过 strict `zcodePermissionResponseSchema` 与 Guarded `validatePermissionResponse` 校验）；
      3. `optionId: "deny"`（v4 wire `deny`）。
      `toLegacyPermissionOptionsPolicy("worker-dispatch-turn-allow")` 返回 `"no-always-allow"`，legacy v3 只拿到 `Allow once` / `Deny` 两个选项，完全向后兼容。
    - **Broker 应答（按 `optionsPolicy` 严格隔离命令与派发授权）**：`PermissionBrokerResult` 新增可选 `grantTurnWorkerDispatch?: boolean`；`interaction-broker.ts` `v4AnswerToPermissionResponse` 接收请求 `optionsPolicy`，仅当 `optionsPolicy === "worker-dispatch-turn-allow"` 且精确匹配到本次服务端构造的 `kind === TURN_ALLOW_PERMISSION_OPTION_KIND` 选项（`optionId === "allowTurn"`）时返回 `{ decision: "allow", reason: "Approved for this turn", grantTurnWorkerDispatch: true }`；对于命令确认的 `"command-run-turn-allow"` 策略只返回独立的 `grantTurnCommandRun: true`（绝不返回 `grantTurnWorkerDispatch`），其它 `optionId` 绝不会伪造出这两个字段。
    - **唯一状态所有者与生命周期（Core 内存态，对齐 `intentCommandRunAuthorized`）**：
      - `AgentRuntimeInternal` 新增 `intentWorkerDispatchAuthorized?: boolean`（单一布尔，**只在主 runtime 内存，绝不落盘**——不写 `SESSION_ENTRY_EXECUTION_STATE` 或任何 session entry / 设置文件）。
      - `execution-state.ts` 提供 `isRuntimeIntentWorkerDispatchAuthorized(runtime)`、`grantRuntimeIntentWorkerDispatch(runtime)`（仅 `getRuntimeGovernanceMode(runtime) === "intent"` 时置 `true`）、`clearRuntimeIntentWorkerDispatch(runtime)`。
      - **清零节点与 `clearRuntimeIntentCommandRun` 完全同步**：`applyRuntimeExecutionState` 治理模式切换、`updateConfig` 治理模式切换、`runtime.clearIntentCommandRun` 方法（原生 `turn.ts` `finally` 轮末/取消调用它）、`runExternalTurn` 起始 / catch 异常或中止 / 正常结束三处均同步调用 `clearRuntimeIntentWorkerDispatch`，确保**绝不跨轮泄漏**。
      - **绝不传给子代理**：子代理子会话拥有独立子 runtime 与独立 `sessionModePort`（读取子 runtime 自己的布尔，初始为 `false`）；`PermissionContext` 增加 `intentWorkerDispatchAuthorized?: boolean`，`PermissionService.checkIntentMode` 在 `capability.intentSubagentAction === "worker_dispatch"` 且 `context.intentWorkerDispatchAuthorized === true` 且 `context.runtimeScope !== "subagent"` 时直接返回 `allow`（`ruleId: "mode.intent.workerDispatchTurnAuthorized"`）。项目 `deny`/`ask` 规则在 `checkPermission` 顶部先于 `checkIntentMode` 判定，**项目规则永远优先**。原生路径经 `SessionModePort` 新增可选 `isIntentWorkerDispatchAuthorized?()` / `grantIntentWorkerDispatch?()` 贯通 `permission-flow.ts`（`checkStaticToolPermission` 传入布尔，`resolved.grantTurnWorkerDispatch === true` 且 `decision.ruleId === "mode.intent.workerDispatch"` 时调 `grantIntentWorkerDispatch`）与 `permission-input-recheck.ts`；Antigravity `external-turn-workers.ts` `requestWorkerPermission` 传入布尔并在 `result.grantTurnWorkerDispatch === true` 获批时直接调用 `grantRuntimeIntentWorkerDispatch(runtime)`（覆盖模型拆成多次串行 `zcode_worker_dispatch` 或原生 `Agent(subagent_type="worker")` 连续派发两种情况）。
    - **UI 合并卡与本地化**：
      - V4 `snapshot.ts` 新增 `permissionWorkerDispatchItemSchema`（`agentType?`、`role?`、`resolvedModelLabel?`、`description?`、`prompt?`、必填 `effectivePermissionMode`、`permissionSource`），`permissionWorkerDispatchContextSchema` additive 新增 `items: z.array(permissionWorkerDispatchItemSchema).optional()`。单条派发不传 `items` 完全向后兼容；`product-projection.ts` 与 `pendingInteractionAdapter.ts` 原样透传整个 `workerDispatch`（含 `items`）。
      - `WorkerDispatchPermissionBlock`：当 `dispatch.items && dispatch.items.length > 1` 时渲染批量清单（总数标题、逐项角色 + 醒目 `resolvedModelLabel` 模型行/徽章 + 任务摘要 + 各自独立可折叠完整指令 + 底部统一策略与本轮授权说明），单条保持原样。
      - `PermissionDialog` 与 `permissionPresentation.ts`：当 `workerDispatch.items.length > 1` 时标题显示「确认批量派发 {count} 个执行子代理」、主允许按钮显示「批准全部派发（{count} 个）」（收起胶囊/队列标题同步）；`optionId === "allowTurn"` 的选项本地化显示「批准并允许本轮后续派发」，且不渲染项目规则 scope badge。新增 key 在 10 套语言包（zh-CN、en-US、ja-JP、ko-KR、es-ES、hi-IN、id-ID、pt-BR、ru-RU、tr-TR）全部补齐，符合 `DESIGN.md`（`text-ui-*` 字号、`min-w-0` 响应式 flex 换行/截断）。
    - **提示词引导（静态追加一次，运行期不改写）**：`zcode_worker_dispatch` 工具描述与 `system-prompt-append.ts` Intent 权限规则明确引导：当一次请求需要派发多个独立 Worker（不同角色或不同模型）时，优先在单次 `zcode_worker_dispatch` 调用中通过 `workers: [...]` 批量派发，让用户在一张确认卡一次性审批并并行启动。

**批量派发与单轮授权事件顺序（所有者：Core `AgentRuntime` / `PermissionService`）**：

```text
用户一句话（「前端用模型 A，后端用模型 B」）
  → Antigravity agy.exe（意图层）
  ├─ 主路径：单次 tools/call zcode_worker_dispatch({ workers: [前端, 后端] })
  │    → zcode-host MCP（adapters，无状态桥接）→ Core host.dispatchBatch
  │    → Core 全量预检（全部通过才继续；任一 antigravity-acp / 非法 → invalid_request 直接返回模型，零弹窗零启动）
  │    → PermissionService.checkPermission（先查项目 deny/ask → 再查 intentWorkerDispatchAuthorized → 否则 ask）
  │    → broker 弹唯一一张合并 workerDispatch(items) 卡（allowOnce / allowTurn / deny）
  │    ├─ allowOnce → 不置布尔；Promise.allSettled 并行 launch N 个 Worker（各自 parentToolCallId + Agent part）→ 返回批量结果
  │    └─ allowTurn → grantRuntimeIntentWorkerDispatch 置本轮内存布尔=true → 同上并行启动
  └─ 兜底路径（模型仍串行多次 tools/call zcode_worker_dispatch 或原生连续 Agent(worker)）：
       第 1 次：ask → 用户点 allowTurn → 置 runtime.intentWorkerDispatchAuthorized=true → 放行第 1 个
       第 2..N 次（同一 user turn 内）：PermissionService 命中内存布尔（项目规则未命中 deny/ask）→ 直接 allow（ruleId: mode.intent.workerDispatchTurnAuthorized）免弹窗启动
  → turn 结束 / 中止 / 异常 / Native↔Intent 切换：clearRuntimeIntentWorkerDispatch 清零内存布尔 → 下一轮重新确认
```

#### 2.5 可选只读 Worker（`read_only`，2026-12-26）

- **定位（不替代 Explore / `research`）**：广撒网找代码、查调用链、定位实现仍优先使用内置 `Explore`（原生）或 Antigravity 自带只读 `research`。`read_only` 只用于需要**指定另一原生 API 模型**并配 **`role` / `role_prompt` / `acceptance_criteria`** 的独立只读任务（代码评审、安全审计、架构评估、方案对比、可续接追问的调研结论）。原因：Explore 的系统提示与人设是搜索定位（明确不承担 review/audit）且 `injectAgentsMd: false`；Antigravity 意图层只有 4 个 `zcode-host` 工具，调不到 Zeno `Explore`，自带 `research` 也只能跑 Antigravity 自身模型。
- **参数与互斥**：
  - 原生 `Agent`（`subagent_type: "worker"`）与 Antigravity `zcode_worker_dispatch`（单条及 `workers[]` 每项）新增可选 `read_only?: boolean`（默认 `false`）；`AgentInputSchema` 与 `WORKER_DISPATCH_ITEM_PROPERTIES` 同步 additive 加入该字段，`zcode-host` 仍固定 4 工具且 schema 在模块加载时静态构造、运行期冻结不变；
  - `read_only` 仅允许用于 Intent 内置 `worker`；对 `Explore`、`general-purpose`、自定义 profile 或 Native 模式传入时在预检阶段以清晰错误拒绝（不静默忽略）；
  - `read_only: true` 与 `isolation: "worktree"` 互斥：同时传入在派发预检阶段返回 `invalid_request`；只读 Worker 永不创建 worktree，也不计入「≥2 个可写 Worker」的自动隔离阈值（见 [worker-optional-worktree-isolation.md §2.2](worker-optional-worktree-isolation.md#22-按需触发与确认展示)）。
- **真实只读工具面（免审批的依据，fail-closed）**：
  - `read_only: true` 的 `worker` 是内置只读变体：工具面复用 Explore 的只读工具集（`Read` / `Glob` / `Grep` / `Bash`（仅只读命令，shell AST 判定，非只读命令拒绝）/ `WebFetch` / `WebSearch` / `TodoWrite`；无 `Write` / `Edit` / `ApplyPatch`，无 `Agent` / `SendMessage` 等派发与会话控制工具，无 MCP 写工具）；
  - `isReadOnlySubagentProfile` 明确识别该内置只读 Worker 变体（与内置 Explore 同分支）；不得仅凭调用方传入的标志跳过审批，也不得放宽自定义 profile 的严格只读白名单（该白名单不含 `Bash`）；
  - `resolveRuntimeSubagentAction` 对只读 Worker 的**新建派发与 `SendMessage` / `zcode_worker_message` 恢复**均返回 `read_only_ok`；`readOnly` 事实随子代理任务记录存入 Core `runtimeTaskRegistry`，续接同一 `agentId` 时按记录判定而非调用方重传。
- **保留 Worker 能力与模型链**：
  - 仍走同一条 Worker 模型解析链（显式 `model` / `reasoning_effort` > 设置页 worker 默认模型 > 继承主会话），同样拒绝 `antigravity-acp` 模型；
  - 支持 `role` / `role_prompt` / `acceptance_criteria`、`injectAgentsMd: true`、顶部动态身份与主会话执行降级版底盘，并追加只读安全段（明确只读审阅/报告，不改文件、不创建报告 `.md`）；
  - 进入 Worker 列表/侧栏并按实际模型与角色展示，支持单次 `workers[]` 批量并行、`SendMessage` / `zcode_worker_message` 续接追问与完成后事件驱动唤醒。
- **审批与批量语义**：
  - 纯只读 Worker 派发与续接免审批（`read_only_ok`，不弹派发确认卡，不写入 `intentWorkerDispatchAuthorized`）；
  - `workers[]` 混合只读与可写时保持**整批原子**：先全量预检（任一项非法则整批 `invalid_request`、零弹窗零启动）；确认卡只列出可写条目，只读条目不进卡；批准后可写与只读 Worker 一起并行启动，若可写部分被拒绝则整批不启动；全部只读时零弹窗直接启动；
  - `zcode_worker_status` / `zcode_worker_message` 等既有桥接不变。
- **提示词引导（静态）**：`Agent` 工具描述、`zcode_worker_dispatch` 工具描述与 `system-prompt-append.ts` Intent 段明确分工：搜索/定位优先 `Explore` / `research`；仅当需要另一模型独立审阅、明确角色/验收标准或可续接追问时，才传 `read_only: true` 派只读 Worker。

---

## 3. 状态所有者与事件顺序

```text
Intent 模式主会话（Zeno 原生引擎 或 Antigravity ACP 意图层）
  │
  ├─ [调研期] 原生走只读 Explore / Antigravity 走自带只读 research（自动放行）
  ├─ [跨模型只读审阅] 原生 Agent(worker, read_only: true) / Antigravity zcode_worker_dispatch(read_only: true)
  │     └── read_only_ok 免审批；真实只读工具面；不建 Worktree；结果随 Worker 完成通知回传，可续接追问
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
6. **Antigravity 账号/模型/档位切换首发成功（§2.3.2 A）**：在 Antigravity 账号 A → 账号 B、同账号 `gemini-3-pro` → 其他模型、同模型切思考档位、`createSession.config` 携带 Antigravity 选型时，`switchModelConfig` 与 `applyRequestedSessionConfig` 一次成功（非 failed、非仅靠 noop），发出 `ModelSelected` 且 `contextWindow` 取目录值或 `null`；`getContextComposition` 与标题 sidecar 对 `antigravity-acp` 返回 `null` 且不调用 AI SDK `modelFactory`。
7. **实机 `zcode-host` MCP 权限直通与防伪（§2.3.2 B）**：使用 v1.6.3 真实字段（`toolCall.name = "mcp_zcode-host_zcode_list_worker_models"`、`title` 无 `?`、`kind: "other"`、`rawInput: { toolSummary }`、`optionId: "allow"`）时，`classifyAntigravityZcodeHostPermission` 返回 `verified: true` 且桥接返回 `{ outcome: { outcome: "selected", optionId: "allow" } }` 且不调用 `host.requestPermission`；伪造 `toolCall.name = "mcp_other_<tool>"`、`mcpServer: "evil"`、`rawInput.CommandLine` 或与 title 不符的 `name` 均不直通；工具参数携带 `rawInput.name` 不干扰 provenance。
8. **Worker 模型未命中候选与指引（§2.3.2 C）**：Antigravity 会话中 `zcode_worker_dispatch` 传入不存在的 `model` 时返回 `invalid_request`，候选清单不含任何 `antigravity-acp` / `antigravity-profile-` 模型且包含原生模型，文案指引 `zcode_list_worker_models` 而非 `ListModels`；传裸原生模型名（如 `model-a`）不因父会话是 Antigravity 而报 `other_provider`；显式传 Antigravity 模型仍返回专属不可作 Worker 说明。
9. **MCP 工具规范化渲染（§2.3.2 D）**：给定实机形态的 `tool_call`（`name: "mcp_zcode-host_zcode_list_worker_models"`、`title: "Run mcp_zcode-host_zcode_list_worker_models"`、`kind: "other"`），翻译器持久化的 tool part 与 `ToolCallScheduled` 事件的 `tool`/`toolName` 为 `mcp__zcode-host__zcode_list_worker_models`，可被 UI `mcp__<server>__<tool>` 规则识别为 MCP 展示且不以 `Run` 开头落入 shell 家族。
10. **终端命令规范化与兜底卡不竖排（§2.3.2 E）**：实机 `run_command`（`name: "run_command"` 或大写 `rawInput.CommandLine`）被规范化为 `tool: "Bash"` 且 `input.command` 等于 `CommandLine`（保留原字段与 `title`），UI 渲染终端命令卡；未识别工具即使 `kind` 为 80+ 字符命令，`FallbackToolCallBlock` 也只显示短 `kindLabel` + 单行省略号 `primaryText` + 不换行 `statusLabel`，右侧「已执行」绝不竖排。
11. **批量派发合并确认卡（§2.3.3 主路径）**：Antigravity 在单次 `zcode_worker_dispatch` 传 `workers`（前端模型 A + 后端模型 B）：只弹 1 张合并卡且逐项展示角色与模型；点「批准全部派发（N 个）」后全部 Worker 并行启动、各自落独立 `Agent` part 并在侧边栏可见；任一项 `antigravity-acp` 或非法时不弹卡不启动任何 Worker 并返回含原生候选与 `zcode_list_worker_models` 指引的 `invalid_request`；`workers` 混传单条参数或均缺失返回 `invalid_request`；4 个 MCP 工具静态列表与 schema 引用在运行期保持不变。
12. **单轮后续派发免重弹（§2.3.3 兜底路径）**：选择「批准并允许本轮后续派发」（`allowTurn`）后，本轮内后续 `zcode_worker_dispatch`（含串行多次调用）与原生 `Agent(subagent_type="worker")` 不再弹窗（`ruleId: "mode.intent.workerDispatchTurnAuthorized"`）；项目 `deny`/`ask` 规则仍优先拦截或询问；子代理 `runtimeScope="subagent"` 不继承该布尔；turn 结束/中止/异常/切 Native↔Intent 后布尔立即清零，下一轮再次确认；`allowTurn` 应答不含 `permissionUpdates`/`sessionPermissionUpdates`，不写任何项目规则；v3 legacy 客户端只收到 `Allow once` / `Deny`。
13. **只读 Worker 派发免审批与真实只读边界（§2.5）**：原生 `Agent(subagent_type="worker", read_only: true)` 与 Antigravity `zcode_worker_dispatch({ ..., read_only: true })`（单条及 `workers[]`）均不弹派发确认卡并启动原生 Worker；其工具面不含 `Write` / `Edit` / `ApplyPatch` / 派发与会话控制工具，Bash 仅放行只读命令（非只读命令被拒绝，不放行不询问）；`SendMessage` / `zcode_worker_message` 续接该 `agentId` 仍走 `read_only_ok` 免弹；`read_only: true` 配 `isolation: "worktree"`、或对非内置 `worker` 传入 `read_only` 时预检返回明确错误且零启动；模型链仍拒绝 `antigravity-acp`。
14. **只读 Worker 混合批量与分工引导（§2.5）**：`workers[]` 同时含只读与可写项时只弹 1 张卡且卡内仅列可写项；批准后全部并行启动，可写部分被拒绝则整批不启动；全部只读时零弹窗直接启动；任一项预检失败整批不启动。`Agent` 工具描述、`zcode_worker_dispatch` 描述与 Intent 静态提示均明确「搜索/定位优先 Explore / research，跨模型独立审阅才用只读 Worker」。
