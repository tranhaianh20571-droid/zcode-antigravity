# 05 — 入口单次 Decider 分流与运行中 Worker 直接纠偏（含长耗时精准取消重点验证）

Status: in-progress

## Parent

[01 — 多模型协同、跨应用画笔 × CUA 编排、Worktree 分开合并与可回收阻塞交互](01-multimodal-ink-cua-and-collapsible-interactions.md)

## What to build

打通「入口单次非生成式决策分流 + 运行中 Worker 1 跳直达纠偏 + 静默父会话尾注 + 长耗时工具精准取消」端到端控制链（覆盖故事 9–13）：

- **协议无关的远端 Decider 适配器与严格限频**：
  - 在 Settings「模型与协作」分组提供远端 Decider 配置与独立开关（0 本地大模型内存占用）；适配器支持非生成式决策接口（如 OpenRouter `/api/v1/decisions` 的 `choice` + record `criteria` 与 `noul` + `instructions` 单次前向多问并行返回校准概率，亦兼容其他远端决策端点）。
  - **本地事实优先、零滥调**：本地先读取当前会话、挂起项、用户选中 Worker、画笔锚点用途与权限；明确请求、普通纯文本问答、只读核对、暂停与急停 **0 次**调用 Decider；仅在多目标、参考与执行意图或口头纠偏归属存在歧义且已配置启用时，用户提交入口最多触发 **1 次**，模型内部多步工具循环 **0 次**触发。无可用服务、低置信、超时或目标变化时保守交主模型或请用户指定；Decider 无权授予租约、跳过审批或独自决定破坏性动作。
- **1 跳直达 `CommandInbox` 与运行中控制**：
  - 直接纠偏沿用 V4 `CommandInbox` 的串行接纳、命令去重与查询；远端同时校验 `workspaceIdentity`、`remoteSessionId` 与 Host owner / lease。命令严格绑定父会话、Worker、执行代次与目标工具调用——旧执行、无接收端与已收尾分别返回明确状态，绝不投给新运行或自动复活已结束任务，断线重试先按原命令 ID 查询禁止盲重发。
  - 停止按钮、明确停止词与操作急停立即阻止下一步动作并清晰汇报已发生副作用；短原子写入或不支持精准取消的工具等待安全边界后热注入 Steer。
- **长耗时工具精准取消（设置独立开关 + 重点验证门禁）**：
  - 不单设实验室，归属 Settings「模型与协作」独立开关；仅对具备单调用取消且可确认进程/动作完全结束的工具生效，取消当前卡住的工具调用后保留 Worker 会话与上下文缓存立即转向执行 Steer。未确认停止前严禁并发启动替代动作，界面展示「正在停止」与已发生副作用，超时允许用户选择停止整个 Worker。
- **静默尾注与子代理直达语义**：1 跳直达纠偏接纳后向父会话内存尾缓冲写入 1 行极简事实记录，不额外唤醒主模型，待下次主模型请求时尾部追加以保护缓存前缀；同步更新子代理启动提示区分主代理转述（`coordinator_steer`）与用户 1 跳直达纠偏（`user_direct_steer`）。

## Pass 5A-1 设计（CLI / 协议：1 跳直达纠偏命令与静默尾注）

> 范围：仅共享协议与 CLI 运行时。入口 Decider、UI 入口、长耗时工具精准取消与 Worker 完整取消链在后续 Pass；本 Pass 不新建第二条消息投递路径，也不改变 `SendMessage` 的冷恢复语义。

### 命令与载荷

- 命令名：`steerWorker`（V4 `commandPayloadSchemas` + CLI `NATIVE_HANDLERS`）。
- 信封：`envelope.sessionId` 为父会话，`envelope.commandId` 为幂等键；与 `stopSubagent` / `cancelBackgroundWork` 同为非输入控制命令，不携带 `baseRevision`，不进入 conversation input admission、不产生 queue item 或 turn。
- 载荷（严格 zod schema，`strict()` 拒绝未知字段）：
  - `sessionId`: string，父会话 ID，必须等于 `envelope.sessionId`；
  - `agentId`: string，目标 Worker 的 task/agent id；
  - `executionId`: string，运行代次。直接复用 `RuntimeTaskSnapshot.executionId`（也是 `stopSubagent.executionId`），不新造平行代次字段；
  - `toolCallId?`: string，可选目标工具调用关联。5A-1 仅透传记录，不因工具已结束拒绝投递；精准取消在后续 Pass 使用；
  - `message`: string，用户直达纠偏正文（非空）；
  - `commandId`: string，必须等于 `envelope.commandId`。
- 远端链路：沿用 V4 信封的可选 `workspace`（内含 `workspaceIdentity` 与 `remoteSessionId`）与现有 Host owner/lease 路由和鉴权；CLI 不在本地另造 remote session 身份。handler 仅在远端链路（`envelope.workspace` 带 `workspaceIdentity` 或 `remoteSessionId`）按统一身份 key `workspaceIdentity?.trim() || workspacePath` 与 `remoteSessionId` 校验与父会话 record 一致；本地路由由 window-scoped Host 保证，不比较路径字符串，不一致以领域错误 `guard.workspaceMismatch` 拒绝。
- 结果载荷（`CommandResult` 新增 `type: "steerWorker"`）：
  - `status`: `"accepted" | "staleGeneration" | "noReceiver" | "completed" | "duplicate"`；
  - `agentId`、`executionId`：原样回传被校验的目标；
  - `messageId?`、`delivery?`（`"steered" | "queued"`）、`reasonCode?`：仅实际投递或领域说明存在。
  - 状态语义：
    - `accepted`：目标父子关系匹配、`executionId` 与当前运行一致、Worker 运行中且消息已进入其投递 sink；
    - `staleGeneration`：registry 中同 `agentId` 的运行代次不是所请求的 `executionId`（旧执行/新运行），绝不投给新运行；
    - `noReceiver`：Worker 不存在、不是 `local_agent`、不属于本父会话、运行中但尚无接收 sink，或 sink 当次无法接收（不排队）；
    - `completed`：同代次任务已收尾（completed/failed/killed/stopped/lost 等终态），不自动复活或恢复，区别于 `SendMessage` 对终态 agent 的冷恢复；
    - `duplicate`：`CommandInbox` 发现同 `{sessionId, commandId}` 已处理，ACK `status="duplicate"` 并返回首次结果；不再次投递。首次结果里的 `status` 保持首次执行结果。

### 状态所有者与唯一路径

- **CommandInbox**：父会话维度的唯一串行 admission、按 `commandId` 去重与查询入口。`commands/query` 可直接按 `{sessionId, commandId}` 读回终态；断线重试先查询，禁止盲重发。同 session 的不同 `steerWorker` 命令按 inbox FIFO 串行接纳。
- **Subagent runner registry (`RuntimeTaskSnapshot`)**：Worker 运行代次（`executionId`）、终态与 `messageSink` 的唯一权威。`SubagentPort.steerWorker` 只查本进程 registry，不读 `metadata.json`、不冷恢复、不登记新执行。消息经既有 `messageSink.send` / `createSubagentMessageSink` → child `steerTurn` → `turn-guide-drain` 在安全边界热注入；与 `SendMessage` 共用同一 sink，只新增 `inputPresentation: "user_direct_steer"` 区分来源。
- **Child AgentRuntime**：现存 guide 队列与安全边界消费仍由 `steerTurn` / `drainPendingGuideForNextRequest` 持有；`user_direct_steer` 作为新增 `mid_turn` 输入标记，由 `formatIncomingMessage` 包装为「用户本人直达纠偏」并说明优先于原任务冲突部分；不改写已有系统提示与请求前缀。
- **Parent AgentRuntime**：内存尾注缓冲（`pendingDirectWorkerSteerNotes`）的唯一所有者。`steerWorker` 仅在 `accepted` 时向父 runtime 追加 1 行极简事实（例如 `User sent a direct correction to worker <agentId>: <截断消息>`）；不调用 `enqueueRuntimeCommand`、不启动 turn、不唤醒主模型。下一次用户本人输入触发 `collectInputAttachments` 时，经 `persistAnnouncements(..., systemReminderAttachmentEntry("task_status", rawText))` 落盘一次原始正文（不预先 wrap），成功提交后只清空已消费项；后续请求与下一次用户 turn 按历史逐字节重放，不重复追加。

### 事件顺序图

```mermaid
sequenceDiagram
  autonumber
  participant UI as UI / 调用方
  participant GW as V4 gateway
  participant IN as CommandInbox
  participant RT as 父 AgentRuntime
  participant SR as Subagent runner / registry
  participant CH as Child AgentRuntime (Worker)
  participant TR as 父会话历史 / 请求前缀

  UI->>GW: v4/command { type: "steerWorker", sessionId: parent, commandId, payload { sessionId, agentId, executionId, toolCallId?, message, commandId } }
  GW->>GW: parseCommandEnvelope（strict schema + payload/envelope ID 一致）
  GW->>IN: handle(raw)
  IN->>IN: key gate（同 commandId 查 in-flight/settled/持久事实）
  alt 同 commandId 已处理
    IN-->>GW: ACK status=duplicate + 首次 result
    GW-->>UI: duplicate（不再次投递）
  else 新命令
    IN->>IN: per-session gate 串行 admission
    IN->>GW: outcome=execute（session gate 保持到 settle）
    GW->>RT: executeCommand steerWorker（校验父会话 record 与 workspace）
    RT->>SR: steerWorker({ sessionId, agentId, executionId, toolCallId?, message, commandId })
    SR->>SR: registry.get(agentId) 校验 parent/type/executionId/终态
    alt executionId 不一致
      SR-->>RT: staleGeneration（不投递）
    else 不存在 / 无 sink / 非 local_agent
      SR-->>RT: noReceiver（不投递、不排队）
    else 同代次已终态
      SR-->>RT: completed（不冷恢复、不复活）
    else 运行中且代次匹配
      SR->>CH: messageSink.send(user_direct_steer)
      CH->>CH: steerTurn(delivery=guide, inputPresentation=user_direct_steer)
      Note over CH: 等待当前工具批次 / model-step 安全边界；由 turn-guide-drain 热注入
      CH-->>SR: queued / parked new_turn
      SR-->>RT: accepted { messageId, delivery }
      RT->>RT: 父会话内存尾注缓冲追加 1 行事实（不唤醒主模型、不新开 turn）
    end
    RT-->>GW: CommandResult { type: "steerWorker", status, agentId, executionId, ... }
    GW->>IN: settle(final)；session gate FIFO 释放
    GW-->>UI: ACK accepted + result
  end

  Note over TR: 之后首个父会话用户 turn
  UI->>RT: 用户新输入（真实 user turn）
  RT->>RT: collectInputAttachments：读取尾注缓冲原文
  RT->>TR: persistAnnouncements(task_status 原始正文) 落盘一次
  RT->>RT: 清空已消费尾注
  TR-->>TR: 本次请求及后续请求/下一用户 turn 按历史重放（前缀逐字节稳定，尾注不再出现）
```

### 5A-1 验收场景

- `accepted`：running Worker 经 `messageSink` 收到 `user_direct_steer` 注入；
- `staleGeneration` / `noReceiver` / `completed`：各自返回明确状态，sink 不被调用，不复活终态任务；
- 同 `commandId` 重放返回 `duplicate` 且首次结果保留、只投递一次；同父会话两个不同命令按 `CommandInbox` 串行顺序接纳；
- 静默尾注只在下一个用户 turn 持久化一次，父模型不被唤醒，后续请求（去 cacheControl 后）前缀逐字节一致。

## Pass 5A-2 设计（CLI / 协议：入口单次 Decider 分流）

> 范围：共享契约、HTTP 远端适配器、CLI/boot 门控与 `sendText` 接纳接线、会话运行时偏好字段 `entryDecider`。不做 Settings UI、不做 Desktop E2E、不做长耗时工具精准取消；不新建第二条消息投递路径，路由到 Worker 复用 5A-1 的 `steerWorker` 与 `messageSink`。

### 端口与契约（contracts）

- `EntryDeciderPort`（`@zcode/contracts`）：`decide(request: EntryDeciderRequest): Promise<EntryDeciderOutput | undefined>`。
- `EntryDeciderRequest`：
  - 身份与配置引用：`commandId`、`sessionId`、`providerId`、`model`、可选 `endpointPath`、可选 `timeoutMs`、可选 `AbortSignal`；
  - 必要正文：`userText`（仅当前这次用户提交正文，发送前按适配器上限截断，不携带完整对话历史）；
  - 本地事实摘要 `facts`：`entry`（`user_submit | tool_loop | automation | system`）、`permissionMode`、`readOnlyVerify`、`pendingInteractions` 数量、可选 `selectedWorkerId`、可选 `inkAnchorPurpose`（`reference | target`）、运行中 Worker 摘要（仅 `agentId`、`executionId`、截断后的 `description?`、`parked?`）。
  - **禁止**：完整对话/文件内容、工具输出、历史消息、截图、系统提示、任何凭据（API key 只通过适配器从已配置 Provider 读取并放入请求头，绝不进入请求体、日志或契约输出）。
- `EntryDeciderOutput`：
  - `target`: `{ kind: "main" } | { kind: "worker", agentId }`；
  - `intent`: `reference | execute | correction`；
  - `confidence`: `0..1`（多问决策取目标、意图与行动必要性三项概率的最小值，作为保守分流阈值依据）；
  - 可选 `rationale`（仅调试参考，不驱动流程分支）。
- `EntryDeciderWorkerSnapshot` 是本地运行中 Worker 的唯一投影形状（`agentId`、`executionId` 来自 Core `RuntimeTaskRegistry`，不另造平行代次）。
- 凭据复用现有 Provider 配置：`entryDecider` 只保存 `providerId`、`model`、可选 `endpointPath`；API key / baseUrl / headers 由适配器从进程 Provider Registry 的同一 Provider 配置读取，不新增独立 key 字段。

### 协议无关 HTTP 适配器（adapters）

- 适配器通过 `HttpClientPort` 统一网络入口发 `POST`，复用现有代理/CA/超时基础设施；不直接调用 `fetch`。
- 默认遵循 [OpenRouter Decisions v1](https://openrouter.ai/docs/guides/features/decisions)。仅允许 Provider 同源路径（默认 `/api/v1/decisions`），禁止绝对地址、跨域路径与自动重定向。单次请求的 `state` 为本次事实摘要，`questions` 对象同时询问目标和意图（`choice` + 键值形式的 `criteria`）以及是否需要 Worker 行动（`noul` + `instructions`）。从 `answers` 读取两项 `choice` 对应的概率和 `noul`，缺失、越界、并列或选择与最高概率不一致均回落主模型。显式传入映射时可改用自定义题目列表协议。
- 兼容其他远端决策端点：适配器选项暴露请求字段映射矩阵（`modelField`、`questionsField`、`questionIdField`、`choiceField`、`criteriaField`、`instructionsField`、题目 id）与响应映射矩阵（`questionsPath`、`questionIdField`、`probabilitiesField`、`optionField`、`probabilityField`、`rationalePath`），所有未确认字段通过映射读取/写入，不写死在解析分支里。
- 硬超时默认 1500ms（`entryDecider.timeoutMs` 可配置，上限 30s）：适配器自行创建 AbortController + 计时器并把 signal 交给 `HttpClientPort`；即使底层请求不响应 abort，也由适配器在超时点返回 `undefined`；支持外部 `AbortSignal`。非 2xx、网络错误、JSON 解析失败、缺少必需题目/概率非法一律返回 `undefined`，不向上抛异常。

### 门控规则（纯函数 `decideEntryGate`）

本地事实优先，门控输出只有三种：`main`（0 次 Decider 调用，交主模型）、`worker(agentId, executionId)`（0 次 Decider 调用，直接走 5A-1 `steerWorker`）、`decider`（歧义且已启用，最多调用 1 次）。规则按顺序短路：

| 顺序 | 本地事实 / 输入 | 门控结果 | Decider 调用 |
| --- | --- | --- | --- |
| 1 | 非用户提交入口（`tool_loop` / `automation` / `system`） | `main`（`not_user_submit`） | 0 |
| 2 | 只读核对（`readOnlyVerify` 或对应只读旁路） | `main`（`read_only_verify`） | 0 |
| 3 | 存在挂起阻塞交互（挂起审批/提问/审阅不绕过） | `main`（`pending_interaction`） | 0 |
| 4 | 暂停 / 急停 / 明确停止词 | `main`（`stop_or_emergency`） | 0 |
| 5 | 带附件/共享上下文/选区引用/浏览器上下文或工具禁用限制（`steerWorker` 只承载正文） | `main`（`attachments_require_main`） | 0 |
| 6 | 没有运行中 `local_agent` Worker | `main`（`no_running_workers`） | 0 |
| 7 | 唯一明确目标：`selectedWorkerId` 或正文 `@<agentId>` 命中运行中 Worker | `worker`（`explicit_target`，直接路由） | 0 |
| 7b | 目标冲突或目标指向不存在/已结束 Worker | `main`（`explicit_target_unavailable`） | 0 |
| 8 | 多个运行中 Worker 且有指令归属歧义（普通问答不受 Worker 数量影响） | `decider`（`ambiguous_targets`） | ≤1 |
| 9 | 单一 Worker：指令/纠偏线索（改、换成、不要、继续、change/fix/use/instead/...）且无明确目标 | `decider`（`ambiguous_correction`） | ≤1 |
| 10 | 单一 Worker + 画笔锚点用途冲突（`reference` 配执行线索、`target` 配纯提问或未明确） | `decider`（`ambiguous_intent`） | ≤1 |
| 10b | 任意数量 Worker 下的普通问答（含询问如何修改、参考锚点提问） | `main`（`ordinary_text`） | 0 |
| 11 | 上列歧义成立但 `entryDecider.enabled !== true` 或缺 `providerId`/`model` | `main`（`decider_disabled` / `decider_unconfigured`） | 0 |

- `entryDecider.enabled` 默认 `false`，`timeoutMs` 默认 `1500`，`confidenceThreshold` 默认 `0.75`；未启用或未配置时明确目标仍可直接走 5A-1，歧义一律交主模型。
- 门控输入文本线索只做保守本地分类：stop/急停词与只读/明确目标优先；普通问答不调用；只有纠偏/指令归属或参考/执行意图存在歧义才请求 Decider。
- Decider 无权授予输入租约、跳过审批/权限或独自决定破坏性动作：其输出只用于在「主模型」与「经 5A-1 `steerWorker` 投给运行中 Worker」之间选择；审批、文件权限、CUA 租约与代次校验仍由既有权限层、Worker 与 `steerWorker` 执行。

### 回落规则

- 无可用适配器/Provider 配置、端口缺失、超时、网络异常、解析失败、决策返回 `undefined` → `main`（`no_decider_port` / `decider_no_result`）。
- `confidence < confidenceThreshold` → `main`（`decider_low_confidence`）；`intent === "reference"` → `main`（`decider_reference_intent`，参考提问不投 Worker）。
- 决策返回时若新增阻塞交互，回落主流程并保留审批。决策目标不是当前运行中 Worker，或决策后目标已结束/代次已变化 → `main`（`decider_target_unknown` / `decider_target_changed`），**不得猜测投给 Worker**，且不再调用 `steerWorker`。
- 调用 5A-1 `steerWorker` 返回 `staleGeneration | noReceiver | completed` 或抛错 → `main`（`steer_staleGeneration` / `steer_noReceiver` / `steer_completed` / `steer_error`），不重复投递、不复活终态任务。
- 所有结果（含回落原因）以 debug 级结构化日志记录（只含 `sessionId`、`commandId`、门控/回落 reason、目标 `agentId`/`executionId`、置信度、耗时、`steerWorker` 状态；不记录用户正文、模型正文或凭据）。

### 所有者与单一入口

- **入口门控/路由唯一入口**：bootstrap `sendText` 原生 handler（`session-flow.ts`）通过 `V4CommandCoreHost.routeEntrySubmit` 调入 `EntrySubmitRouter`，在 `sendText` 接纳路径内、启动主模型 turn/抢占之前完成一次判定；Core turn loop 与工具循环内部不调用 Decider。
- **幂等键所有者**：`CommandInbox` 的 `{sessionId, commandId}` 去重负责协议重放；`EntrySubmitRouter` 额外以同一 `commandId` 缓存判定/路由 Promise（有界 FIFO），保证同一提交即使直接重复进入路由也不产生第 2 次 Decider 请求或第 2 次 `steerWorker` 投递。
- **运行中 Worker 事实所有者**：Core `RuntimeTaskRegistry`；新增只读投影 `AgentRuntime.listRunningWorkerSnapshots()` 返回 `RuntimeTaskSnapshot` 中运行中 `local_agent` 的 `agentId`/`executionId`/描述摘要，不产生第二份注册表。
- **Worker 代次与接收端校验所有者**：沿用 5A-1 `SubagentPort.steerWorker` / `RuntimeTaskRegistry` / `messageSink`，入口层不做替代校验。
- **配置所有者**：AppSettings `entryDecider` 经既有会话运行时偏好链路下发：`packages/shared` AppSettings schema + `packages/services` `resolveSessionRuntimePreferences` → 共享 `zcodeSessionRuntimePreferencesResultSchema` → bootstrap `SessionStartupPreferences`/`ZCodeProtocolSessionRecord.entryDecider`（fork/side child 继承父 record；旧 Host 默认关闭）。不新增旁路配置读取。
- **端到端用户回显**：路由到 Worker 并 `steerWorker` 返回 `accepted` 后，经既有 `record.app.runtime.recordExternalUserPrompt(..., { intent, traceContext })` 写 control-only 用户轮（持久化 session_input 提升为可见 user 消息 + `TurnStarted{executionKind:"controlOnly"}`/`TurnComplete`），不唤醒主模型、不新开模型 turn；`sendText` 返回现有 `inputAccepted` ACK。消息 ID 仅引用父会话回显，回显失败则省略，禁止把已投递的指令交主模型重复执行。回落主模型时继续走原 `sendText` 路径，行为不变。

### 事件顺序图

```mermaid
sequenceDiagram
  autonumber
  participant U as 用户 Composer / V4 客户端
  participant GW as V4 Gateway + CommandInbox
  participant SH as sendText handler (唯一入口)
  participant RT as EntrySubmitRouter / 纯门控
  participant DP as EntryDeciderPort (HTTP 适配器)
  participant AR as 父 AgentRuntime
  participant SR as Subagent registry / messageSink
  participant MAIN as 主模型 turn/admission

  U->>GW: v4/command sendText { commandId, sessionId, text, 可选 selectedWorkerId / inkAnchorPurpose }
  GW->>GW: CommandInbox 去重 / 串行接纳 / durable input admission
  GW->>SH: handle(rawPayload, intent)
  SH->>RT: routeEntrySubmit({ commandId, text, local facts, intent })
  RT->>RT: 读取运行中 Worker 快照 / 挂起交互 / 只读与权限 / 本地门控
  alt 本地判定 main（普通文本、只读、急停、挂起、无 Worker、未启用）
    RT-->>SH: { kind: "main", reason }
    SH->>MAIN: 原 sendText 路径（startPromptTurn / queue）
  else 明确目标（选中 Worker / @agentId 命中）
    RT->>AR: steerWorker({ agentId, executionId, message, commandId })
    SR-->>AR: accepted / staleGeneration / noReceiver / completed
    alt accepted
      AR->>AR: 父会话静默尾注缓冲（5A-1）
      RT->>AR: recordExternalUserPrompt(controlOnly 回显，不唤醒主模型)
      RT-->>SH: { kind: "steeredWorker", agentId, executionId, messageId }
      SH-->>GW: ACK inputAccepted（沿用现有路径）
    else 非 accepted
      RT-->>SH: { kind: "main", reason: steer_<status> }（回落）
      SH->>MAIN: 原 sendText 路径
    end
  else 歧义且已启用且有 providerId/model
    RT->>DP: decide(最小事实摘要 + 当前 userText，timeout/AbortSignal)
    alt 无结果 / 超时 / 抛错 / 低置信 / reference / 新增阻塞交互 / 目标不存在或已变化
      DP-->>RT: undefined 或未通过校验
      RT-->>SH: { kind: "main", fallbackReason }（debug 日志）
      SH->>MAIN: 原 sendText 路径
    else 高置信 worker(execute|correction) 且无新增阻塞交互、代次仍一致
      RT->>AR: steerWorker({ agentId, executionId, message, commandId })
      SR-->>AR: accepted（或 staleGeneration / noReceiver / completed）
      alt accepted
        AR->>AR: 父会话静默尾注缓冲
        RT->>AR: recordExternalUserPrompt(controlOnly 回显)
        RT-->>SH: { kind: "steeredWorker", ... }
        SH-->>GW: ACK inputAccepted
      else 非 accepted
        RT-->>SH: { kind: "main", reason: steer_<status> }
        SH->>MAIN: 原 sendText 路径
      end
    end
  end
```

### 协议字段假设

- `sendText` 新增可选本地事实字段：`selectedWorkerId?: string`（用户当前选中的 Worker id）、`inkAnchorPurpose?: "reference" | "target"`（画笔锚点用途）。缺省/旧客户端不传时按未知处理，不影响原有发送语义；本 Pass 不做 UI 发送端接线。
- `entryDecider` 字段为对象：`{ enabled?: boolean, providerId?: string, model?: string, timeoutMs?: number, confidenceThreshold?: number, endpointPath?: string }`，缺省时 `enabled=false`、`timeoutMs=1500`、`confidenceThreshold=0.75`。

## Pass 5A-3a 设计（CLI / 协议：长耗时工具精准取消偏好字段）

> 范围：仅新增布尔运行时偏好 `workerToolCancellationEnabled`，从 AppSettings 贯通到 CLI `runtimeConfig`。取消机制、运行中关闭后的安全收尾、Steer 接管与 Settings UI 均由后续步骤实现；本 Pass 不宣称精准取消功能完成。

### 字段与极性

- `workerToolCancellationEnabled?: boolean`，默认 `false`，仅显式 `true` 启用（判定用 `=== true`，字段缺席或旧 Host 时默认关闭。Host 返回非法类型时协议校验拒绝该请求，不创建会话）。
- 不与 `entryDecider` 联动：5A-2 的入口 Decider 是否启用不影响该开关，该开关也不触发 Decider 调用。
- 路径与 `planAutoEnterEnabled` 同链路：`AppSettings` 完整 schema（默认 `false`）与 patch schema（`z.boolean().optional()`）→ `resolveSessionRuntimePreferences` → 共享 `zcodeSessionRuntimePreferencesResultSchema`（可选布尔）→ bootstrap `SessionStartupPreferences.workerToolCancellationEnabled` → `runtimeConfig.workerToolCancellationEnabled` 与 `ZCodeProtocolSessionRecord.workerToolCancellationEnabled`。
- 父会话物化：创建或冷恢复时读取一次 Host 运行时偏好；fork / side child（`source.kind === "inherit"`）继承父 record 的 `workerToolCancellationEnabled`，不重新向 Host 请求。
- 旧 Host 兼容：偏好请求返回方法不存在（`-32601` / `-32020`）或字段缺席时按 `false` 处理。
- 运行期变更：Settings 修改仅影响后续新建/冷恢复会话；已物化 Runtime 保持创建时值。运行中关闭开关后的安全收尾语义留待后续步骤实现，本 Pass 只保证偏好可下发与读取。

### 事件顺序图

```mermaid
sequenceDiagram
  autonumber
  participant S as AppSettings (Host)
  participant P as resolveSessionRuntimePreferences
  participant W as V4 运行时偏好协议
  participant B as bootstrap SessionStartupPreferences
  participant R as CLI runtimeConfig
  participant D as ZCodeProtocolSessionRecord

  S->>P: AppSettings.workerToolCancellationEnabled（缺省 false，仅 true 启用）
  P->>W: zcodeSessionRuntimePreferencesResult.workerToolCancellationEnabled
  alt 新建或冷恢复（Host 可达）
    W->>B: runtimePreferences.workerToolCancellationEnabled === true
  else 旧 Host（-32601 / -32020）或无 Host 客户端
    W->>B: 兼容回落 false
  else fork / side child（inherit）
    B->>B: 继承父 record.workerToolCancellationEnabled === true（不重发请求）
  end
  B->>R: runtimeConfig.workerToolCancellationEnabled（创建期固定）
  B->>D: record.workerToolCancellationEnabled（供 fork 继承）
  Note over R: 后续步骤才消费该字段执行精准取消；本 Pass 不改变工具/进程取消行为
```

## Pass 5A-3b 设计（CLI / 协议：单调用精准取消原语与确认停止）

> 范围：契约声明、core 执行器的在途调用登记与「确认停止」语义、Bash 执行适配器的进程树确认。不改 `steerWorker` 投递时序（5A-3c 接入），不做 Settings/UI（5B）；不改任何模型可见工具 schema、描述或权限顺序（tools 段字节不变）。

### 契约

- `ToolCancellationPolicy` 新增可选 `preciseStop?: boolean`：工具保证「收到单调用取消后，handler 只在自身动作/子进程确认完全结束之后才 settle」。缺省即不参与精准取消。`supported` / `cleanup` 语义不变（仍是描述性元数据）。
- 新增 abort 原因标记 `PreciseToolCancellationReason`（`createPreciseToolCancellationReason` / `isPreciseToolCancellationReason`），与 turn 取消、超时、输入抢占区分。

### 状态所有者与唯一路径

- **`ActiveToolCallRegistry`**（`tool/executor/active-tool-calls.ts`）：每个 `ToolExecutorImpl`（= 每个 runtime）唯一一份。call-runner 只在 handler 即将执行前登记（审批/hook 阶段的调用不登记），`settled` 后注销。
- **确认停止的唯一判据**：本次调用生命周期结束（结果/错误事件已发出、在途文件 IO 已结算）**且**（精准取消时）handler promise 已 settle。executor 在 abort 时立即 reject 不算确认。
- `ToolExecutor.cancelToolCall(toolCallId, { timeoutMs })` → `cancelled | completed | failed | unsupported | notRunning | unconfirmed`；`listActiveToolCalls()` 为只读投影。同一 `toolCallId` 的并发请求共享同一次取消；上一次结果为 `unconfirmed` 时可以再次等待。
- 取消只 abort 本次调用的 `executionAbortController`：turn signal 不受影响，本次调用以 `ToolCancelled` 错误结果结算，turn 继续、Worker 上下文保留。
- `unconfirmed` = 超过等待窗口仍未确认；调用方严禁据此放行替代动作。

### Bash 确认停止（adapters）

- 精准取消原因下，`NodeExecutionAdapter` 冻结退出结算，等进程树终止动作完成（Windows `taskkill /T /F`；POSIX SIGTERM→SIGKILL 升级）并经有界存活探测（root pid；POSIX 另含进程组）确认消失后才 `finishExit`，handler 随之 settle。
- 未确认时再杀一轮继续等（绝不提前放行）；adapter 关闭中不再阻塞 shutdown。
- 其它取消路径（turn 取消、超时、输出上限、adapter 关闭）行为不变；后台生命周期包装层透传外部 abort 原因，使精准取消能被执行层识别。

### 首批参与精准取消的工具

- `Bash`（`preciseStop: true`）。未声明的工具一律 `unsupported`。

### 事件顺序图

```mermaid
sequenceDiagram
  autonumber
  participant C as 调用方（5A-3c steerWorker）
  participant R as ActiveToolCallRegistry
  participant CR as call-runner / 本次调用
  participant H as Tool handler（Bash）
  participant A as 执行适配器 / 进程树

  C->>R: cancelToolCall(toolCallId, { timeoutMs })
  alt 登记表里没有
    R-->>C: notRunning
  else 未声明 preciseStop
    R-->>C: unsupported（不 abort）
  else 可取消
    R->>CR: requestCancel()（只 abort 本次调用，reason = PreciseToolCancellationReason）
    CR-->>C: 本次调用立即以 ToolCancelled 结算（turn 不受影响）
    CR->>H: handler 收到 abortSignal
    H->>A: 终止进程树并等待确认消失
    A-->>H: 确认结束后 handler 才 settle
    H-->>CR: handler settle
    CR-->>R: settled(outcome)
    alt 窗口内确认
      R-->>C: cancelled / completed / failed（已确认结束）
    else 窗口内未确认
      R-->>C: unconfirmed（调用方不得放行替代动作）
    end
  end
```

### 5A-3b 验收场景

- 未声明 `preciseStop` 的调用：`unsupported`，handler 不被 abort，调用正常完成。
- 声明 `preciseStop` 的长调用：取消后本次调用立即以 `ToolCancelled` 结算、turn signal 不受影响；handler 未 settle 前 `cancelToolCall` 不返回确认；handler settle 后返回 `cancelled`。
- 窗口内未确认返回 `unconfirmed` 且调用仍在登记表；handler 结束后可再次等待到 `cancelled`。
- 同一调用并发取消共享同一次 abort（handler 只观察到一次 abort）。
- 未知/已结束调用返回 `notRunning`；普通 turn 取消不等待 handler（既有行为不变）。

## Progress

- 2026-12-19 Pass 5A-1（CLI/协议）：`steerWorker` V4 命令、CommandInbox 串行接纳与 commandId 去重、`accepted`/`staleGeneration`/`noReceiver`/`completed`/`duplicate` 结果、与 SendMessage 同一 messageSink 投递（`user_direct_steer` 呈现）、父会话静默尾注（下一次用户 turn 以 task_status 原文持久化一次）、Worker 提示词区分 `coordinator_steer` 与 `user_direct_steer`。
  - 复验修正：① 主代理 SendMessage 给 parked 子代理开新一轮时原为 `coordinator_input`，实现把缺省值改成了 `coordinator_steer`，已改为只透传显式 `user_direct_steer`；② handler 原先逐字段精确比较 `workspacePath`，Windows 路径书写差异会误拒，改为仅远端链路按身份 key 与 `remoteSessionId` 校验并补测试；③ Ticket 02/03 使 `interaction-broker.ts` 超过 CLI max-lines（`pnpm --dir apps/zcode-cli lint` 1 error），已把 ExitPlanMode 审批问答归一原样拆到 `plan-approval-answer.ts` 并登记架构例外。
  - 验证：core 相关 9 个测试文件 194 通过；bootstrap 相关 350 个中仅已知 Windows 集成终端 shell 用例失败；根 `pnpm typecheck`、`pnpm lint`（0 error）、`pnpm architecture:check --changed`（0 violations）、CLI lint（0 error）通过。
- 2026-12-19 Pass 5A-2（CLI/协议）：追加「Pass 5A-2 设计」；`EntryDeciderPort` 契约与协议无关 HTTP 适配器（多问题 choice/criteria/instructions、可配置请求/响应 JSON 映射、复用已配置 Provider 凭据且 API key 仅进请求头、默认 1500ms 硬超时与 AbortSignal、异常一律返回 undefined）；纯函数本地门控（0 次调用规则、明确目标直接路由、多 Worker/纠偏归属/参考执行意图歧义才最多 1 次调用、停用/未配置保守回落）；`EntrySubmitRouter` 按 `{sessionId, commandId}` 幂等，高置信才经 5A-1 `steerWorker` 投递并复核目标结束/代次变化，全部结果以 debug 级日志记录回落原因；`sendText` 接纳路径单一入口接线，成功路由后经既有 `recordExternalUserPrompt` controlOnly 回显且不启动主模型 turn；`entryDecider` 配置（默认关闭、timeout 1500ms、threshold 0.75）经 AppSettings schema/patch → `resolveSessionRuntimePreferences` → 共享运行时偏好 schema → bootstrap record 物化与 fork/side child 继承；新增 `sendText.selectedWorkerId`/`inkAnchorPurpose` 可选本地事实字段；Core 新增 `listRunningWorkerSnapshots()` 只读投影。
  - 验证：contracts/adapters/core `build` 通过；bootstrap `npx tsc --noEmit -p .` 通过；新增测试 bootstrap gate/routing/send-text 22 passed、adapters 6 passed；相关回归 core `direct-worker-steering` 8 passed、bootstrap `steer-worker-command`/`v4-native-selection-side-chat`/`command-inbox`/`v4-native-commands` 共 124 passed；根 `pnpm typecheck`、`pnpm lint`（0 error）、`pnpm architecture:check --changed`（0 violations）、`pnpm --dir apps/zcode-cli lint`（0 errors）通过。
  - 复核修正：普通问答不因多个 Worker 正在运行而外发，多个显式目标冲突时不猜投。按 Decisions v1 修正默认请求和概率读取，限定 Provider 同源路径。阻塞审批在决策返回后复核。浏览器上下文与工具限制保留主流程，ACK 只关联父会话回显 ID。
  - Node 24.14.0 复验：适配器 10、bootstrap 154、core 8 个用例通过（模拟端点，未做真实模型联调）。根 typecheck、bootstrap tsc、adapters build 及架构检查通过，根与 CLI lint 均 0 errors，分别为 522 与 94 warnings。CLI 的 5 个新增源码文件按路径登记 unmanaged-new-file 例外。
- 2026-12-19 Pass 5A-3a（CLI/协议偏好字段）：追加「Pass 5A-3a 设计」；新增布尔偏好 `workerToolCancellationEnabled`（默认 `false`，仅 `true` 启用，不与 `entryDecider` 联动），经 AppSettings 完整/patch schema → `resolveSessionRuntimePreferences` → 共享运行时偏好协议 → bootstrap `SessionStartupPreferences` / `runtimeConfig` / `ZCodeProtocolSessionRecord`（父会话物化、fork/side child 继承、旧 Host 缺省关闭）。仅完成偏好下发与读取，未实现取消机制、运行中关闭安全收尾、Steer 接管与 Settings UI。
  - 验证：core `build` 通过；bootstrap `tsc --noEmit -p .` 通过；`zcode-protocol.test.ts` 4 个相关用例（`-t` 筛选）4 passed；根 `pnpm typecheck`、`pnpm lint`（0 errors，522 warnings）、`pnpm architecture:check --changed`（0 violations）、`pnpm --dir apps/zcode-cli lint`（0 errors，94 warnings）通过。
- 2026-12-19 Pass 5A-3b（CLI/协议原语）：追加「Pass 5A-3b 设计」；`ToolCancellationPolicy` 新增可选 `preciseStop`（缺省不参与精准取消）与 `PreciseToolCancellationReason` abort 原因；core 新增 `ActiveToolCallRegistry`（每个执行器一份，handler 即将执行时登记、`settled` 后注销）与 `ToolExecutor.cancelToolCall` / `listActiveToolCalls`——取消只 abort 本次调用（turn 继续、上下文保留），「确认停止」要求生命周期结束且 handler 已 settle，窗口内未确认返回 `unconfirmed`、并发请求共享同一次取消；Bash 声明 `preciseStop: true`，执行适配器在精准取消原因下等进程树终止动作完成并经存活探测确认消失后才结算退出（未确认再杀一轮继续等，adapter 关闭不阻塞），其它取消路径行为不变。
  - 验证：core `precise-tool-cancellation` 6 passed、adapters `precise-stop-confirm` 3 passed；core 全量与 adapters 全量与改动前基线一致（core 35 文件/88 用例、adapters 28-30 文件/53-54 用例为本机既有失败，未新增）；contracts `build`、adapters 与 core `typecheck` 通过。
- 待做：5A-3c Worker 侧接入（child runtime 暴露取消能力、registry 快照通道、`steerWorker` 先取消确认再投递、偏好门控与协议结果、运行中关闭开关的安全收尾）；5B Settings/UI 与 Desktop E2E。

## Acceptance criteria

- [ ] 普通文本提问、明确目标、只读核对与急停触发 **0 次** Decider 请求；歧义输入入口最多 **1 次**，内部多步工具循环 **0 次**；远端决策接口（含 `choice`/`noul` 校准概率）不可用、低置信或超时均安全回落主模型。
- [ ] 运行中 1 跳直达纠偏正确走 `CommandInbox` 串行接纳与代次校验；短写入安全落盘后热 Steer，旧代次、无接收端、已收尾与断线重试均无重复执行或误复活。
- [ ] **重点验证门禁（长耗时工具精准取消）**：验证开关开/关、支持与不支持取消的工具、取消失败/超时转整体停止、运行中关闭开关安全收尾；确认子进程/动作彻底结束前绝不并发启动替代动作，无孤儿进程与半截脏写，取消后 Worker 上下文保留。
- [ ] 直达纠偏只写 1 行静默尾注到父会话，不额外唤醒主模型且主模型既有请求前缀保持逐字节不变。
- [ ] 通过 CLI Core 运行时测试（含假决策端点与并发竞态用例）及 Desktop V4 E2E 验证；`pnpm typecheck`、`pnpm lint` 与 `pnpm architecture:check --changed` 通过。

## Blocked by

- [04 — 动态自由职责 Worker、模型解析链与主/子代理提示词适配](04-dynamic-worker-model-resolution-and-prompts.md)
