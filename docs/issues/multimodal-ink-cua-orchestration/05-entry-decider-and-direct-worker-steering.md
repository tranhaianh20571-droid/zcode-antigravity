# 05 — 入口单次 Decider 分流与运行中 Worker 直接纠偏（含长耗时精准取消重点验证）

Status: done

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

## Pass 5A-3c 设计（CLI / 协议：Worker 侧精准取消接入、未确认安全收尾与协议结果）

> 范围：V4/入口分流、父 AgentRuntime、Subagent runner/registry、child AgentRuntime/执行器接线；修正执行器在精准取消期间的提前推进；协议结果与 `sendText` 不误投主模型。不做 Settings/UI 与 Desktop E2E（5B），不改工具 schema/描述或权限顺序（tools 段字节不变）。

### 偏好门控与 Host 实时刷新

- 父 runtime 在每次 `steerWorker` 调用开始时通过 `AgentRuntimeDeps.readWorkerToolCancellationEnabled`（Host 经既有 `session/requestRuntimePreferences` 的 `user-execution` scope 实时读取，不缓存、不写回物化期配置）取得当前偏好：仅严格 `=== true` 启用；缺省/关闭时不向 `SubagentPort.steerWorker` 传 `cancelRunningTool`（沿用既有安全边界热注入），开启时本次请求传 `cancelRunningTool: true`。
- **异步偏好读取前同步锁定目标**：父 runtime 在等待 `readWorkerToolCancellationEnabled` 之前，同步从与 runner 共享的 `runtimeTaskRegistry` 读取当前任务与 `listActiveToolCalls()`，按显式 `toolCallId` 或唯一在途调用绑定确切调用身份（`toolCallId`、`toolName`、`startedAt`、`preciseStop`，以及由 `ActiveToolCallRegistry` 登记时唯一分配、进程内不复用的内部 `registrationId`；旧 mock/四字段快照缺省 `registrationId` 时按兼容匹配且不向取消通道伪造）。无匹配（无在途、多个并行、显式目标不在途）绑定为「无目标」；绑定期取消通道异常绑定为失败。绑定结果随请求传给 runner；等待偏好期间 A→B、无→单（idle→B）、多→单、同 ID 新调用（即使 `startedAt` 同毫秒或仅注册实例变化）、代次变化或 runtime 关闭都不得让后续取消重新猜测目标。`registrationId` 只在进程内登记表→快照→绑定→取消选项传递，不进入模型可见内容、持久化事件或 V4 协议。
- 读取失败、超时、旧 Host（`-32601`/`-32020`）或宿主未提供读取回调且启动期未开启时，一律安全按 `false` 处理，不阻塞纠偏、不把失败抛给调用方；异步读取结果只绑定本次 `steerWorker` 请求（按 `sessionId`/`workspaceIdentity`/代次隔离），不取消、不混淆更晚发起的调用。
- 偏好读取返回后、调用 port 前复核 runtime 仍活跃：若等待期间已进入关闭（`shuttingDown`），不调用 `SubagentPort.steerWorker`、不发起取消，返回 `status: "noReceiver"`、`reason: "session_closed"`。
- **等待中刷新开关的安全收尾**：已发起的取消不会因开关随后变为关闭而中途放弃或提前放行；它仍等待确认停止，确认后按原请求投递；开关关闭只影响之后新发起的纠偏，不产生并发替代动作。
- 同一活跃 runtime 上从 `true` 变为 `false` 后，后续新 `steerWorker` 请求必须按新值不传 `cancelRunningTool`；测试通过公开接线/host 回调切换，不修改 runtime 私有配置。

### 目标与代次（绝不误停其他调用）

- 目标绑定与解析：父 runtime 在异步偏好读取前同步绑定取消目标并随请求传给 runner（`cancelTargetBinding`）；绑定对象精确到单次调用登记实例（`toolCallId`、`toolName`、`startedAt`、`preciseStop` 与内部 `registrationId`；四字段快照/ mock 缺省 `registrationId` 时保持兼容），`target: null` 表示开始时刻没有可取消的唯一目标（无在途、多个并行、显式 `toolCallId` 不在当前在途快照），绑定期 `listActiveToolCalls` 异常记绑定失败。省略绑定的直接 `SubagentPort.steerWorker` 调用者沿用 runner 内显式 `toolCallId` 优先、否则仅唯一在途调用的兼容选择；父 runtime 路径绝不走该重新猜测。直接 port 路径也把命中快照的 `registrationId` 透传给取消选项。
- 登记身份与最终原子校验（唯一 owner：`ActiveToolCallRegistry`）：`register` 每次分配唯一且进程内不复用的内部 `registrationId`；`list()` 投影原四字段加该内部身份，绑定/runner 将期望 `registrationId` 随 `cancelToolCall(toolCallId, { timeoutMs?, registrationId? })` 传回。`cancel` 必须在同一个同步段内先读取当前句柄并核对期望身份，再决定共享在途取消或调用 `requestCancel`；不匹配（旧快照、同 ID 同毫秒/不同时间替换、快照后微任务替换、已注销）返回 `notRunning`，绝不触碰新登记。在途取消按 `registrationId` 隔离，旧登记注销、settle 或取消完成只清理自己的条目，不得影响同 ID 新登记的登记与取消，也不得把旧在途取消共享给新登记。不通过额外 runner 读取或更细时间戳规避竞态；真实登记路径不新增异步间隙。
- 绑定复核与安全投递：runner 对绑定目标先校验任务类型/父会话/代次/终态/sink，等待后再次调用 `listActiveToolCalls()` 并以四字段全等且（目标携带 `registrationId` 时）登记身份全等匹配；目标消失、身份变化（含同 ID 新调用）或 `target: null` 时一律不调用 `cancelToolCall`，沿既有安全边界正常投递且不带 `cancellation`；若绑定快照仍匹配但取消调用之间发生同 ID 替换，由 registry 的最终原子校验拒绝并返回 `notRunning`，不取消新调用。绑定失败在启用取消时返回结构化 `cancellationUnconfirmed`（不投递、不自动整体停止）。
- 取消前校验 registry 的 `type === "local_agent"`、父会话 `parentSessionId`、`executionId`、终态与 `messageSink`；`listActiveToolCalls()` 等待结束后、发起 `cancelToolCall` 前再次复核这些字段，变化分别返回 `staleGeneration` / `noReceiver` / `completed` 且不发起取消、不投递；取消等待结束后再复核一次，变化不投递，绝不投给新执行或复活终态任务。
- 只取消目标登记实例对应的调用；未声明 `preciseStop` 的工具返回 `unsupported`（调用不被 abort，继续等待安全边界热注入）。并行或相邻的其它工具调用、以及同 `toolCallId` 的替代登记不受影响。`registrationId` 不出现在 `PreciseToolCallCancellationResult`、`WorkerToolCancellationResult`、模型消息、持久化或 V4 事件中。

### 执行器确认时序（修正 5A-3b 提前推进）

- 5A-3b 的 `executeWithTimeout` 在 abort 时立即 reject，使 `ToolCancelled` 结果与错误事件在 handler 尚未 settle 时就回到 turn loop，模型可推进下一步或启动替代工具。5A-3c 修正：`preciseCancelRequested` 且 handler 已启动时，`call-runner` 在 `handlerSettled` 之前不结算本次调用、不发出结果/错误事件；`executeSchedule` 不进入下一并行组、turn 不回模型。handler 确认 settle 后才以 `ToolCancelled` 结果续行（turn signal 不受影响，Worker 会话与上下文保留）。
- 普通 turn 取消、超时、输出上限与 adapter 关闭路径不等待 handler（既有行为不变）。handler 尚未启动的调用不被等待（避免虚假挂起）。

### 未确认安全收尾（不自动整体停止）与协议/入口结果

- `steerWorkerToRunningAgent` 遇到 `unconfirmed` 或取消通道（`listActiveToolCalls` / `cancelToolCall` 及目标解析）抛出/拒绝时，一律返回 `status: "cancellationUnconfirmed"` 与可选 `cancellation`，绝不调用 `messageSink` 投递纠偏、不写父会话尾注、不返回已接纳、不唤醒父模型，也不在未获用户选择时自动整体停止 Worker；Worker 保持运行/等待，由用户决定是否整体停止。
- `createExploreSubagentPort().steerWorker` 收到 `cancellationUnconfirmed` 后直接返回该结构化结果，不调用 `port.stopTask`。只有用户显式选择整体停止时，才复用既有唯一 strict 停止路径 `stopTask(agentId, { expectedExecutionId, initiator: "user" })`（V4 `stopSubagent` → `runtime.stopBackgroundTask`，`expectedExecutionId` 不匹配时拒绝），不经由取消确认路径旁路触发。
- 未确认期间目标运行中若代次变化/任务结束，随后返回 `staleGeneration`/`completed`，不得把未确认状态误投给新执行；延迟确认到达时按当前代次/父会话/终态/sink 复核后再决定是否投递（原始请求已走未确认路径时，不补投、不写尾注）。
- V4 `steerWorker` 结果映射 `status: "cancellationUnconfirmed"` 与可选 `cancellation: { toolCallId, status, toolName? }`（协议 schema 已定义），其它状态也透传实际发起过的 `cancellation`。
- 入口分流：`EntrySubmitRouter` 收到 `cancellationUnconfirmed` 返回 `{ kind: "workerStopping", agentId, executionId, reason: "cancellationUnconfirmed" }` 且不调用 `recordExternalUserPrompt`、不回落主模型；`sendText` 以领域错误 `reasonCode: "fault.command.steerWorkerCancellationUnconfirmed"` 拒绝本次提交，不调用 `startPromptTurn`、不唤醒主模型、不把用户正文误投父模型。取消端口异常路径同样得到结构化 `cancellationUnconfirmed`，不落入 router `steer_error` 回落主模型。

### 所有者与唯一路径

- **Child AgentRuntime**：暴露 `cancelToolCall(toolCallId, { timeoutMs?, registrationId? })` / `listActiveToolCalls()` 委托其唯一 executor（内部登记身份只经这条进程内通道透传，不投影给模型/持久化/V4）；`methods/subagent.ts` 在 child 首轮启动前通过 `request.registerToolCancellation` 交出绑定到该 child executor 的这两个方法；runner 写入 registry 的 `toolCancellation`，终态快照经 `withoutRunningState` 剥离。
- **Subagent runner/registry**：继续唯一持有执行代次、运行态、messageSink 与精准取消通道；`resolveToolCancellationTarget` 只做显式/唯一在途选择，不复制登记表。
- **整体停止**：唯一路径仍是 `SubagentPort.stopTask`（由用户显式触发的 `runtime.stopBackgroundTask` / V4 `stopSubagent` 使用），runner 的未确认收口不自动停止，不新建停止队列或旁路。
- **入口与 V4**：`EntrySubmitRouter` / `sendText` / `steerWorker` handler 只消费 5A-1/5A-3c 结果并映射状态；不另做 Worker 代次校验或消息投递。

### 事件顺序图

```mermaid
sequenceDiagram
  autonumber
  participant U as 用户 / V4 客户端
  participant GW as V4 Gateway / CommandInbox
  participant SH as sendText / 入口路由
  participant RT as 父 AgentRuntime
  participant SR as Subagent runner / registry
  participant CH as Child AgentRuntime
  participant EX as ToolExecutor / Bash 进程树

  U->>GW: sendText / steerWorker { agentId, executionId, toolCallId? }
  GW->>RT: runtime.steerWorker
  RT->>SR: 同步从共享 registry 绑定取消目标确切身份（四字段 + 内部 registrationId；A / 无目标；绑定期异常记失败）
  RT->>HOST: 实时读取 user-execution 偏好（不缓存；失败/旧 Host 按 false）
  alt 等待期间 runtime 关闭
    RT-->>GW: noReceiver { reason: "session_closed" }（不调用 port、不取消、不投递）
  else 开关关闭
    RT->>SR: steerWorker（不传 cancelRunningTool）
    SR->>CH: 既有 messageSink → steerTurn 安全边界热注入
  else 开关开启
    RT->>SR: steerWorker { cancelRunningTool: true, cancelTargetBinding, toolCallId? }
    SR->>SR: 校验父会话/type/executionId/终态/sink
    alt 绑定具体目标
      SR->>CH: listActiveToolCalls() 复核：字段全等且登记身份全等才进入取消
      Note over SR: A→B、同 ID 新调用（含同毫秒/快照后替换）、A 消失、list 等待期间换代/收尾：不取消
      SR->>CH: cancelToolCall(target.toolCallId, { timeoutMs?, registrationId })
      CH->>EX: registry 同步核对期望登记身份 === 当前句柄后才 requestCancel；不匹配返回 notRunning，绝不触碰新调用
      Note over EX: 同 ID 旧在途取消不共享给新登记；旧注销/settle 不影响新登记
      CH->>EX: 仅 abort 本次调用的 executionAbortController（PreciseToolCancellationReason）
      Note over EX: handler 确认进程树消失并 settle 之前<br/>不返回 ToolCancelled 结果、不推进下一工具组/模型步骤
      EX-->>CH: handler settle → 本次调用以 ToolCancelled 结算
      CH-->>SR: cancelled / completed / failed
    else 绑定无目标 / 目标新鲜快照不匹配
      Note over SR: 不猜测、不调用取消（无→单、多→单也不误停新调用），沿安全边界投递
    else 目标绑定失败且启用取消
      SR-->>RT: cancellationUnconfirmed（不投递、不写尾注、不自动整体停止）
    end
    alt 确认停止
      SR->>SR: 再次复核 registry executionId / 运行态 / sink
      SR->>CH: messageSink.send(user_direct_steer)
      CH-->>SR: steered / queued（Worker 上下文保留）
      SR-->>RT: accepted { messageId, delivery, cancellation? }
      RT->>RT: 仅 accepted 写父会话静默尾注
    else 窗口内未确认 / 取消通道异常
      CH-->>SR: unconfirmed / reject（结果未放行，Worker 仍运行等待）
      SR-->>RT: cancellationUnconfirmed { cancellation? }（不投递、不写尾注、不唤醒父模型、不自动整体停止）
      Note over SR: 不误投父模型；V4 result status=cancellationUnconfirmed<br/>入口 sendText 返回 fault.command.steerWorkerCancellationUnconfirmed<br/>仅用户显式选择整体停止时才走 strict stopTask(expectedExecutionId)
    end
  end
```

### 5A-3c 验收场景

- 偏好缺省/关闭：`steerWorker` 不传 `cancelRunningTool`，不调用取消，既有安全边界投递与 Worker 上下文保留不变；开启时传 `cancelRunningTool: true`，等待确认后才投递。
- Host 偏好实时刷新：同一活跃 runtime 上 Host 返回值从 `true` 变为 `false` 后，新 `steerWorker` 不传 `cancelRunningTool`；旧的异步读取结果不取消或误判更新的请求；`sessionId`/`workspaceIdentity`/代次隔离不变；读取失败或旧 Host（`-32601`/`-32020`）按 `false` 安全禁用。
- 偏好读取期间不误取消（先同步绑定目标）：开始时有唯一在途调用 A 且未显式指定时，读取期间保持 A→A 则确认后仍取消 A；读取期间 A→B、A 消失或换成同 ID 新调用（`startedAt` 不同）时不调用取消，沿安全边界投递且无 `cancellation`，B/新调用不被停止；开始时无在途→B 或多个在途→唯一 B 时绑定为空，不猜测、不取消新出现调用。偏好读取或 `listActiveToolCalls` 等待期间代次变化/任务收尾返回 `staleGeneration`/`completed`，不发起取消、不投递给新代次；偏好读取期间 runtime 关闭返回 `noReceiver`（`reason: "session_closed"`）且不调用 port。
- 显式 `toolCallId` 只取消该调用，不误停并行其他调用；无显式且多个在途调用不猜、不调用取消；无显式且仅一个在途调用取它；显式目标不在当前在途快照时不猜测取消，安全投递。
- `executionId` 不匹配、取消等待后目标换代次/结束、缺失 sink/父会话不符：返回 `staleGeneration` / `completed` / `noReceiver`，取消或 sink 调用次数符合边界，绝不投给新执行。
- 声明 `preciseStop` 的调用：取消后结果事件与 `execute()` 在 handler settle 之前不结算，后续调度组/模型步骤不启动；handler settle 后才返回 `ToolCancelled`，turn signal 不受影响，并发取消共享同一次 abort，`cancelToolCall` 报告 `cancelled`。
- 窗口内未确认/取消通道 reject 或 throw：`steerWorker` 返回 `cancellationUnconfirmed` 且不投递、不写尾注、不返回已接纳、不自动调用 `stopTask`/`stopBackgroundTask`；用户随后显式选择整体停止时以同一 `expectedExecutionId` 走既有 strict `stopTask`；V4 结果透传 `cancellation`，入口 `sendText` 不调用 `startPromptTurn`/回显、不回落主模型，返回 `fault.command.steerWorkerCancellationUnconfirmed`。
- 未确认期间代次变化或任务结束：返回 `staleGeneration` / `completed`，后续延迟确认不补投给新执行、不写尾注。
- 运行中关闭开关：已发起的取消仍等确认后按原请求投递（未确认则保持结构化未确认，不自动整体停止），不提前放行、不并发替代；之后的新纠偏不再请求取消。
- child runtime 的 `cancelToolCall` / `listActiveToolCalls` 委托其 executor 并经 `registerToolCancellation` 注册到 registry 快照；终态快照不带该通道。

## Pass 5B-2 设计（运行中 Worker 直达纠偏交互、正在停止/未确认展示与 E2E 首测）

> 范围：Desktop/Web 共享 UI 交互、SessionPane V4 命令接线、运行中 Worker 控制状态展示与 Desktop V4 E2E。沿用 5A-1/5A-2/5A-3c 的 CLI/协议语义与 CommandInbox，不新增 CLI 队列、不复制投递逻辑、不改变模型可见工具 schema 或入口 Decider 规则；`sendText.selectedWorkerId` 保持 5A-2 契约，用于普通入口路由的显式目标本地事实。

### 产品规则与唯一交互路径

- **入口复用**：现有 Activity 状态面板的运行中 Worker 行增加「直达纠偏」选择按钮（只读、runtime 离线或存在挂起阻塞交互时不提供）。选中时由 UI 捕获并展示绑定目标 `{ sessionId, childSessionId, agentId, executionId, title }`（`agentId`/`executionId` 来自当前权威投影与 `stopControl`），在 Composer 显示目标横幅；切换会话、退出只读或用户点击清除即释放选择。UI 不缓存第二份运行中 Worker 列表。
- **直达提交**：目标已选中时，用户从 Composer 提交纯文本由 `SessionPane` 直接 `dispatchCommand("steerWorker", ...)`（`createCommandEnvelope` 负责令载荷 `sessionId`/`commandId` 与信封严格相等），不调用 `sendText`、不触发入口 Decider、失败也绝不回落主模型。未选目标或普通/歧义提交仍走原 `sendText` 路径与现有 entry 路由（含 `selectedWorkerId` / `@agentId` / Decider）；不新增第二条入口分流。
- **目标与代次绑定**：命令固定发送选中时捕获的 `agentId` 与 `executionId`，不在发送前按当前列表重新绑定。选中后 Worker 收尾或换代仍按旧代次发给 CLI，由 registry 返回 `completed` / `staleGeneration`，UI 明示状态并保留草稿，不投给新运行、不冷恢复终态任务。UI 不把父会话 `runningSubagentSummary.toolCallId`（父 Agent 工具调用锚点）伪作 Worker 内部目标工具调用；`toolCallId` 仅在 UI 确有可信的 Worker 在途调用标识时透传，否则省略，由父 runtime 5A-3c 在偏好读取前同步绑定「当前唯一在途调用」（多调用/无在途不猜）。`registrationId` 不进入 UI/协议。
- **纯文本边界**：`steerWorker` 只承载正文；目标选中且本次提交带协议附件、共享上下文、会话引用、选区/网页/代码上下文或其他非正文输入时阻止提交并本地化提示，不静默丢掉上下文，也不自动改投主模型。需要携带上下文时先清除目标走普通 Composer。
- **审批、只读与权限**：只读会话、runtime 离线、挂起阻塞交互或工作区不可用时不可选择/提交直达纠偏；CLI 侧仍执行原有父会话/workspace/代次/消息接收校验，Worker 工具审批与只读约束不被绕过。远端链路完全沿用现有 V4 信封携带的 `workspaceIdentity`、`remoteSessionId` 与 Host owner/lease 路由；UI 不手写远端身份。

### 结果处理、幂等与断线对账

- **唯一权威**：`CommandInbox` 仍是 `{sessionId, commandId}` 串行接纳、去重与查询唯一 owner；`RuntimeTaskRegistry` / `messageSink` 仍是代次与投递唯一权威；`workerToolCancellationEnabled` 仍由父 runtime 每次经 Host 实时读取，UI 不读取/写入该开关、不传 `cancelRunningTool`，入口 Decider 与该开关保持独立。
- **结果映射**：`steerWorker` ACK 以 `ack.result`（`type: "steerWorker"`）的业务状态为准，不把传输层 `ack.status=accepted` 当作已送达：
  - `accepted` + `delivery:"steered"`：清空本次 Composer 提交并展示「已送达」；`delivery:"queued"` 展示「已排队」；
  - `staleGeneration` / `noReceiver` / `completed`：不投递、不回落主模型、不自动重试；保留草稿并展示对应本地化状态（代次失效/暂不可接收/已结束）；
  - `cancellationUnconfirmed`：展示「正在停止（未确认）」与已发起取消的 `cancellation` 摘要（`toolName`/`toolCallId`，提示该调用可能已产生副作用）；纠偏未投递、草稿保留、**不自动停止整个 Worker、未确认前不启动替代纠偏或任何替代动作**。仅用户显式点击该状态的「停止整个 Worker」时复用既有 `stopSubagent`（`{ taskId: agentId, executionId }`，strict + expectedExecutionId）按代次停止；Worker 行与 Composer 目标横幅都展示该显式入口（目标已结束/无运行行时不提供），同一执行代次的停止请求去重只发一次，等待期间两处均展示「正在停止…」并随权威投影移除；旧代次/其他执行代次不得被误停；
  - `duplicate`（ACK status=duplicate 回放首次结果）：按首次业务结果显示，不再次投递；
  - 领域拒绝/错误（如能力不支持、workspaceMismatch）：展示本地化失败，保留草稿。
- **结果校验（身份/目标/代次匹配）**：账本只在 ACK/查询结果的 `commandId` 与记录一致、且 `result.type === "steerWorker"` 的 `agentId`/`executionId` 与登记目标完全一致时才消费业务结果。命令身份、目标 Worker 或执行代次任一不匹配的 `accepted`（经 `applyAck` 或 `applyQueryResult`）都不得伪造送达、不得解锁、不得覆盖首次权威结果（含 `cancellationUnconfirmed` 与取消详情）；按弱信号处理（`pending`→`unknown`，终态保持不变）。合法 `duplicate` 回放（`commandId`/目标/代次匹配且带首次 `result`）仍按首次业务结果显示并标记 `replayed`。
- **客户端幂等账本（只做对账，不排队）**：新 UI 模块只保存本窗口发起的 `steerWorker` 命令对账线索（`commandId`、session、绑定目标、业务结果/取消摘要，不保存正文；最多保留有界最近条目），在发送前登记，绝不自动重放。同一绑定目标存在 `pending` / `unknown` / `cancellationUnconfirmed` 条目时阻止再次提交（不制造替代动作）。
- **作用域隔离**：账本所有读写（目标选择/绑定、发送登记、迟到 ACK、查询与查询结果、`latestForTarget` 最新结果、断线/重订阅恢复标记与清理 `clearScope`）都贯穿统一三元组作用域 key `workspaceIdentity?.trim() || workspacePath` + `remoteSessionId` + `sessionId`（`directWorkerSteerScopeKey`）。同一路径下不同工作区或不同远端会话的命令互不读写、互不查询、互不阻塞；同一 `commandId` 在不同作用域也可各自独立存在。SessionPane 的选中目标随作用域切换释放，避免旧作用域目标在新作用域发送。
- **账本结果单向收敛（防降级）**：账本中的业务结果一旦从权威 ACK/`commands/query` 回放为终态（`accepted`/`staleGeneration`/`noReceiver`/`completed`/`cancellationUnconfirmed`/`rejected`），随后任何弱信号都不得把它抹回 `unknown`，也不得抹掉已记录的 `cancellation` 详情与 `cancellationUnconfirmed`（显式整体停止入口）状态。晚到的传输失败/上行异常（`markTransportUnknown`）、无 `steerWorker` 结果的无结果 ACK（`status=accepted/duplicate` 但缺 `result`）、查询未命中（`"unknown"`）、查询不可用（`fault.command.queryUnavailable`）以及过时/重复/不匹配 ACK，只把 `pending` 推向 `unknown` 或保留现有终态，绝不把已知结果降级。`unknown` 仍可再次查询并正确收敛 `querying`；无结果 ACK 绝不虚报「已送达」。终态首次权威业务结果一经写入即锁定：后续即使 `commandId`/目标/代次匹配但业务状态不同的 ACK/查询结果也不得覆盖首次状态或混入旧取消详情（合法 `duplicate` 同结果回放仅标记 `replayed`），终态上晚到传输失败也同步清理 `querying`；`commandId` 或结果身份不匹配的 `rejected` ACK 同样只按弱信号处理（`pending`→`unknown`），不得误判为权威拒绝。
- **账本容量与阻塞态保护**：`directWorkerSteerLedger` 有界保留最近条目；`pending`/`unknown`/`cancellationUnconfirmed` 是阻塞态（`isDirectWorkerSteerBlocking`），绝不能被静默淘汰，否则会把已知结果/取消详情/显式停止选择抹掉并使 `isDirectWorkerSteerBlocking` 误判为 `false`，从而错误放行重复提交并制造替代动作。淘汰仅作用于可淘汰的终态历史（`accepted`/`staleGeneration`/`noReceiver`/`completed`/`rejected`），保持容量边界；阻塞条目在状态解除（经 ACK/查询/回放收敛为终态）时，在该次 `applyAck`/`applyQueryResult` 的 prune 中及时安全回收，不再等到下一次 `recordPending`。刚结算的当前条目在同一次 prune 中受保护，确保发送者立即回读自身记录（`get`）不因被淘汰而误判为 blocked；查询路径与 ACK 路径同规则。不得靠无限提高上限或禁用清理来规避。
- **Worker 已结束时的可达查询入口**：Worker 收尾后其运行行从状态面板消失，仅剩 Composer 目标横幅；横幅在目标存在 `pending`/`unknown` 未决条目时提供「查询结果」按钮（禁用态显示「查询中…」），按原 `commandId` 调 `commands/query` 对账，绝不盲重发。`cancellationUnconfirmed` 仍只提供显式「停止整个 Worker」入口，不因查询按钮被误触发。
- **查询恢复送达的草稿结算**：传输失败或 ACK 丢失后正文已恢复回草稿；按原命令查询恢复 `accepted` 时，复用 `composerSubmissionSettlement` 的冻结原文机制：只清掉当前草稿仍等于本次提交原文的正文，用户随后改写的新草稿（文本不同）保持不动；不清空附件/新上下文，不重发命令。直达纠偏账本不保存正文，正文只在提交账本中冻结。直达纠偏的草稿结算登记与认领必须同时精确绑定三元组作用域 `workspaceIdentity?.trim() || workspacePath` + `remoteSessionId` + `sessionId` 与 `commandId`：只消费账本中同一 `scopeKey` 且同一 `commandId` 的首次 accepted 结果，其他工作区或远端会话中相同 `commandId` 的 accepted 不得结算本地草稿；普通 `sendText` 的既有恢复键与同草稿 revision 保护保持不变。传输失败（throw/ACK 丢失）与无结果 ACK 进入 `unknown` 后查询成功两条路径都在发起查询前登记结算；若查询/重连结果先到 `accepted`、原发送随后迟到失败再登记（或账本此前已收敛为 accepted 而不再产生新事件），登记时读取账本当前状态立即按 accepted 结算一次，不依赖新事件；结算投递与草稿恢复按顺序协调：草稿事务尚未恢复/编辑器尚未回填时先暂存，恢复完成后仍仅在当前草稿等于冻结原文时清空，避免先到结果被草稿隐藏或尚未回填时误判丢失，也避免清掉用户新编辑的草稿或产生二次提交，不使用延时/轮询。直达结算订阅在投递、被同作用域新登记替换或账本进入明确非接收终态/记录被清理时必须释放，避免监听泄漏。
- **网络中断**：上行前生成并登记 `commandId`；传输异常不等于 CLI 未执行。UI 保留草稿、将该条目记为「结果未确认」并立即尝试按原 `{sessionId, commandId}` 调用 `commands/query`（不可用/`unknown` 保持未确认）；连接恢复（desktop-continuous 重连或 web-remote-replayable 订阅恢复）时再次只查询原命令结果，回放首次终态，禁止生成新 `commandId` 盲重发。用户可显式点击「查询结果」重查；对账确认后才按该结果收口。同一订阅重新 live 或 `remoteAvailable` 恢复时清除已对账资格，按原 `commandId` 对 `pending`/`unknown` 未决命令再查一次；同一 `scopeKey` + `subscriptionId` 持续 live 期间只查一次，避免重复查询风暴，查询结果只用于对账收口，绝不自动重发。desktop-continuous 与 web-remote-replayable 共享同一对账规则，不依赖流式帧猜测投递。

### 状态所有者与事件顺序图

- **SessionPane**：选中目标、每次提交的绑定身份与 Composer 纯文本拦截；只发一个 V4 `steerWorker` 命令；不保存 CLI accepted 队列。所有账本读写使用 `workspaceIdentity?.trim() || workspacePath` + `remoteSessionId` + `sessionId` 三元组作用域；选中目标随作用域切换释放；传输失败或无结果 ACK 进入 `unknown` 时先登记按三元组+`commandId` 绑定的草稿结算，再按原 `commandId` 查询；连接/订阅对账在离线或非 live 时清除已对账标记，同一订阅恢复后只对 `pending`/`unknown` 再查一次，不重发；Worker 收尾后仍通过 Composer 横幅提供手动查询入口。
- **directWorkerSteerLedger（UI 对账账本）**：本窗口直达纠偏命令 ID → 作用域/目标/结果/取消/查询状态；只读投影，不是业务事实源，不重放；按作用域隔离读写/查询/阻塞/清理，结果只在命令身份、目标与执行代次匹配时收敛；阻塞解除时立即回收可淘汰历史并保护刚结算条目。
- **ConversationStatusPanel / Composer**：运行中 Worker 行展示选择、正在停止/未确认与停止整个 Worker 入口；Composer 展示目标横幅与提交反馈，不自行推断投递成功；Composer 以三元组作用域认领直达纠偏草稿结算，在草稿恢复完成前暂存先到结果、恢复后仅清仍等于冻结原文的草稿并保护用户新编辑，结算/替换/明确终态时释放订阅。
- **CLI/Core**：5A-1/5A-3c 的 `steerWorker` 命令、CommandInbox、父 runtime 实时偏好与静默尾注、Subagent registry/messageSink、精准取消与 strict stop 语义全部不变。

```mermaid
sequenceDiagram
  autonumber
  participant U as 用户
  participant UI as SessionPane / Composer / Worker 行
  participant L as directWorkerSteerLedger
  participant GW as V4 Gateway / CommandInbox
  participant RT as 父 AgentRuntime
  participant SR as Subagent registry / messageSink
  participant CH as Child AgentRuntime / ToolExecutor

  U->>UI: 在 Activity 运行中 Worker 行点击「直达纠偏」并提交纯文本
  UI->>UI: 捕获绑定目标 sessionId/agentId/executionId（不重新绑定）
  UI->>UI: createCommandEnvelope 生成 commandId（payload 身份与信封一致）
  UI->>L: 登记 pending(commandId, target)
  Note over L: 结果单向收敛：终态结果不被晚到传输失败/无结果 ACK/过时查询抹回 unknown；<br/>容量淘汰只作用于终态历史，pending/unknown/cancellationUnconfirmed 不被静默淘汰
  UI->>GW: v4/command steerWorker { sessionId, commandId, payload }
  alt 传输失败 / ACK 丢失 / 无结果 ACK 进入 unknown
    UI->>L: unknown（保留草稿，阻止重复提交）
    UI->>UI: 登记草稿结算（三元组作用域 + commandId 精确绑定）
    UI->>GW: commands/query { sessionId, commandId }（立即及连接恢复后仅查询）
    Note over UI,L: 查询先到 accepted 或原发送迟到失败时按账本当前 accepted 立即结算一次；<br/>草稿恢复前暂存、恢复后仅清仍等于冻结原文的草稿（保护新编辑）；<br/>同订阅重新 live/remoteAvailable 恢复再查一次未决命令，绝不自动重发
    alt 查询结果终态
      GW-->>L: 首次 ACK/result 原样回放
      UI-->>U: 按首次业务结果/未确认展示（不重发）
    else unknown / queryUnavailable
      UI-->>U: 结果未确认，提供「查询结果」；不盲重发
    end
  else ACK accepted/duplicate
    GW->>RT: runtime.steerWorker(绑定目标)
    RT->>RT: 同步绑定可用取消目标 + 实时读 workerToolCancellationEnabled
    alt 开关开启且目标可取消
      RT->>SR: steerWorker(cancelRunningTool, cancelTargetBinding)
      SR->>CH: cancelToolCall → 等确认
      CH-->>SR: cancelled/completed/failed 或 unconfirmed
    else 安全边界 / 无可用取消目标
      SR->>CH: messageSink → steerTurn(user_direct_steer) 安全边界热注入
    end
    SR-->>RT: accepted(delivery) / staleGeneration / noReceiver / completed / cancellationUnconfirmed
    RT-->>GW: CommandResult { type: "steerWorker", status, ... }
    GW-->>L: ACK + result（duplicate 保留首次 result）
    alt accepted
      L-->>UI: 展示已送达/已排队（含已确认取消摘要）
      UI-->>U: 清空本次提交；父会话静默尾注由父 runtime 维护
    else staleGeneration/noReceiver/completed
      L-->>UI: 展示明确失败并保留草稿；不回落主模型
    else cancellationUnconfirmed
      L-->>UI: 展示「正在停止（未确认）」+取消摘要+副作用提示
      UI-->>U: 不投递、不自动整体停止、无替代动作；草稿保留
      opt 用户显式点击「停止整个 Worker」
        UI->>GW: stopSubagent { taskId: agentId, executionId }（strict，按代次）
        UI-->>U: 「正在停止…」→ 权威投影移除/结束
      end
    end
  end
```

### 5B-2 验收场景

- 运行中 Worker 选中后提交纯文本：走 V4 `steerWorker`（不调用 Decider、不走 `sendText`），真实绑定父会话/Worker/代次；Worker 在下一安全边界收到 `user_direct_steer`，父会话不因本次纠偏额外唤醒主模型；精准取消开关关闭/开启均由 CLI 实时偏好决定，开关独立于入口 Decider。
- 结果状态：`accepted`(steered/queued)、`duplicate`(首次结果)、`staleGeneration`、`noReceiver`、`completed` 均正确展示；非接收结果不投递、不回落主模型、不冷恢复/复活，保留用户草稿；旧代次/同 agentId 新运行绝不接收旧纠偏。
- 精准取消：开关开启且存在可取消单调用时，确认结束后才投递并展示已确认取消；`cancellationUnconfirmed` 展示「正在停止」、取消工具/调用摘要及可能副作用，未确认前不投递、不自动整体停止、不启动替代动作；仅用户显式选择「停止整个 Worker」时以同一 `executionId` 走 strict `stopSubagent`，等待/结束期间展示正在停止状态。
- 断线/重连：传输失败或 ACK 丢失时保留草稿、记录原 `commandId` 并只查询 `commands/query` 结果，绝不自动换新命令重发；连接恢复对账回放首次结果；`unknown`/查询不可用保持未确认并允许用户手动查结果；同一订阅重新 live 或 `remoteAvailable` 恢复后清除已对账标记，按原命令 ID 对未决命令再查一次且持续 live 期间不重复查询风暴、不盲重发；查询恢复 `accepted` 后只清仍是本次提交原文的草稿（用户改写的新草稿保留）；无结果 ACK 进入 `unknown` 后查询恢复 `accepted` 同样结算原文草稿；查询先到 `accepted`、原发送迟到失败/后登记时按账本当前结果立即结算一次，草稿恢复顺序不丢结算也不误清新编辑。
- 作用域隔离：同一路径不同 `workspaceIdentity` 或不同 `remoteSessionId` 下的选中目标、发送、迟到 ACK、查询、最新结果、断线恢复标记、草稿结算登记/认领与清理互不读写/查询/阻塞；不同作用域同 `commandId` 互不影响，其他作用域同 `commandId` 的 accepted 不得清掉本作用域草稿。
- 结果校验：`commandId`、`steerWorker.agentId` 或 `executionId` 与记录不匹配的 `accepted`（ACK 或查询结果）不得伪造送达、误解锁或覆盖首次权威结果；合法 `duplicate` 回放仍按首次结果显示。
- 边界：只读/挂起阻塞交互/runtime 离线不可直达；带附件或上下文阻止提交并提示；纯文本以外不静默降级主模型；Credential/用户正文不进入日志或对账账本存储。
- C 批受控 UI 验收（真实渲染器 + E2E-only 传输层 seam，证据分层）：
  - **受控合成 ACK（模拟，不是真实 CLI 投递）**：仅 `shouldExposeE2EStoreBridge()` 下在真实上行前截断匹配命令并返回结构符合协议 schema 的合成 ACK，记录被截断命令的 `type`/`commandId`/绑定目标（不调用真实 `send()`，CLI 不执行、不投递、不引入生产旁路），用于在真实渲染组件上受控触发 `cancellationUnconfirmed`、`duplicate`（回放首次 `accepted/queued`）、`noReceiver`、领域 `rejected` 状态并断言 UI 展示、草稿行为、无自动重发/自动整体停止/主模型回落；Worker 下一请求与父模型请求均不得出现被截断正文。
  - **真实 CLI stop 链路**：`cancellationUnconfirmed` 后仅用户显式点击「停止整个 Worker」才发送一次真实 `stopSubagent`；用 E2E-only 发送前保持/放行观察行与横幅的「正在停止…」中间态，再放行真实 strict stop 并断言 ACK accepted、目标执行退出运行列表、横幅 stale、其他运行中 Worker 不受影响；旧代次 strict 防护由 CLI 回归覆盖。
  - **DWS07 输入边界**：运行中 Worker 目标选中后，带图片附件、会话引用/上下文提交均被本地化提示阻止，正文草稿、附件/引用均保留，不产生 `steerWorker`/`sendText` 主模型请求；挂起阻塞交互（子代理 `AskUserQuestion` 代理到父会话）期间直达纠偏选择控件不可用、Composer 隐藏但保留草稿与目标选择、不产生命令；回答交互后草稿与目标仍在，提交可正常直达该 Worker 且父模型不收到正文。只读/远端身份与 owner/lease 不串用由 CLI/账本回归与既有 envelope 约束覆盖；真实手机/远端 `web-remote-replayable` 断线重连与只读会话运行时仍按未覆盖风险单列。
- 真实 Desktop V4 E2E（离线回放、隔离 HOME、pending 人工评审不转正）覆盖直接纠偏送达、安全边界/精准取消与用户显式整体停止、旧代次/完成后不误投主模型、C 批受控状态/输入边界以及桌面/390px 与主题/语言可读性（按实际可执行范围记录）；CLI 回归覆盖 duplicate/旧代次/未确认/断线与精准取消边界；`pnpm typecheck`、`pnpm typecheck:e2e`、`pnpm lint`、专项 React Hooks 复核与 `pnpm architecture:check --changed` 通过。

### 产品决策与冲突说明

- **直达纠偏不走 `sendText.selectedWorkerId`**：`sendText` 只有 `inputAccepted`、失败会按 5A-2 回落主模型且不带逐调用取消/取消未确认详情，无法满足 5B-2 的 per-command 查询、未确认等待与只由用户停止整个 Worker 的硬要求；因此显式选中的直达纠偏改走既有 V4 `steerWorker`，无选中的普通/歧义提交仍走 `sendText` 原 entry 路由。`selectedWorkerId` 字段保留给现有 5A-2 入口分流事实，不删除、不改其语义。
- **直达纠偏不写父会话用户回显**：5A-1 `steerWorker` 只写父会话静默尾注；5A-2 control-only 用户回显只属于 `sendText` 入口路由。5B-2 保持该边界，采用 Worker 行/Composer 目标横幅与结果状态作为直达纠偏回执，不额外调用 `recordExternalUserPrompt` 改变主会话时间线或缓存前缀。
- **UI 不传父 Agent 的 `toolCallId`**：投影中的 `runningSubagentSummary.toolCallId` 是父 Agent 调用锚点，不是 Worker 内部在途工具调用；传给 5A-3c 会错误绑定取消目标。UI 省略该字段，由父 runtime 按既有 5A-3c 规则在偏好读取前同步绑定当前唯一在途调用；显式目标工具调用仅在确有可信内部调用标识时才发送。

## Pass 5B-1 设计（Settings：模型与协作——入口 Decider 配置与独立精准取消开关）

> 范围：Settings 新增「模型与协作」分区，仅承载入口 Decider 配置与长耗时工具精准取消独立开关；运行中 Worker 直达纠偏交互、「正在停止」展示、整体停止确认与 05 收官验收留待 5B-2。不改 CLI/Core 工具执行路径，不新增配置字段或第二真相源，不提前关闭 05。

### 产品规则与状态所有者

- **唯一配置真相源**：Host `AppSettings`（`ISettingService`，落盘 `setting.json`）。继续使用既有字段，不新增 schema 字段：
  - `entryDecider?: EntryDeciderSettings`：默认 `enabled=false`、`timeoutMs=1500`、`confidenceThreshold=0.75`，`providerId` / `model` / `endpointPath` 缺省省略；
  - `workerToolCancellationEnabled?: boolean`：默认 `false`，仅严格 `=== true` 启用，与 `entryDecider` 互不联动。
- **Provider/model 候选唯一来源**：本地 Host `IProviderSettingsService` 已生效视图（`provider.enabled && provider.executable`，模型同理）；不手写供应商列表，不读取/展示/持久化 API key、baseUrl 或 headers。凭据始终由 CLI 适配器从既有 Provider Registry 读取。
- **唯一写路径**：Settings 组件只通过既有 `useSettings({ services: localHostServices }).update` → `ISettingService.update` 写盘；Host 既有 `resolveSessionRuntimePreferences` 继续作为 CLI 偏好的唯一出口：
  - `entryDecider` 在会话新建/冷恢复物化时读取（fork / side child 继承父 record，已有会话保持物化期配置，与 5A-2 一致）；
  - `workerToolCancellationEnabled` 保持 5A-3a/3c：会话物化读取默认值；父 runtime 每次 `steerWorker` 经 `session/requestRuntimePreferences` 的 `user-execution` scope 实时读取，仅 `=== true` 启用；等待中关闭不放弃已发起取消。UI 只写 `AppSettings`，不缓存已接受配置、不创建第二条读取或写入路径。
- **表单草稿**：仅 UI 未保存输入属于组件局部状态；保存成功后以设置快照回读收敛，不把草稿当作已生效事实。保存失败保留草稿并显示本地化错误；日志只记录错误类别/消息，不记录配置值或凭据。

### Settings「模型与协作」界面与校验

- **导航入口**：新增 Settings 分区 `modelCollaboration`（标题「模型与协作」），归属「Agent 能力」分组，复用既有 `SettingsPage` 导航、最近访问与设置搜索定位；桌面与手机（`compact-web`）共用同一响应式布局，不新增专用平台判断。
- **入口 Decider 卡片**：
  - 「启用入口 Decider」开关，默认关闭。说明本地事实优先：明确目标、普通问答、只读核对、挂起交互与急停 0 次调用；仅在多目标、参考/执行意图或纠偏归属存在歧义且已配置启用时最多调用 1 次；无可用服务、低置信（低于阈值）、超时、无效结果、参考意图或目标变化一律回落主模型；Decider 无权授予租约、跳过审批或独自决定破坏性动作；凭据复用已配置供应商，本页不保存/显示/记录；新建或冷恢复会话生效，当前运行会话保持原设置。
  - 供应商与模型选择器（复用共享 `Select` 组件与 Provider 视图）：选择供应商后只列出该供应商可用模型；已保存但当前不可用的 provider/model 显示为不可用并提示重选；启用前必须选择可用供应商与模型，否则阻止保存并显示本地化错误。
  - 决策接口路径（可选，默认占位 `/api/v1/decisions`）：与适配器同源校验一致，仅接受同源相对路径（以 `/` 开头、非 `//`、无 scheme、无 `\`、无用户名/密码、解析后同源）；空值保存时省略该字段以清除旧值；非法值阻止保存并显示错误。适配器既有同源校验与禁止重定向继续作为运行时兜底。
  - 超时（毫秒，整数 100–30000，默认 1500）与置信度阈值（0–1，默认 0.75）：越界/非整数/非数字阻止保存并显示范围；界面明确说明超时取消本次请求并回落主模型、低于阈值回落主模型。
  - 单个「保存」按钮提交完整 `entryDecider` 对象（含当前 timeoutMs/confidenceThreshold；未填 endpointPath 省略），避免 SettingService 浅合并残留旧字段；保存中禁用控件；失败显示错误并保留草稿。
- **长耗时工具精准取消卡片**：
  - 独立开关，默认关闭，立即保存，不与 Decider 启用状态或保存联动；说明仅支持单调用取消且可确认结束的工具（当前 Bash）生效，取消后确认进程/动作完全结束后保留 Worker 上下文转向，未确认时展示「正在停止」且不并发替代动作、不自动整体停止；运行中后续纠偏实时读取该开关（5A-3c）。保存失败显示错误并保持设置快照实际值。
- **视觉与国际化**：复用 `SettingsGroupCard` / `SettingsRow` / `Input` / `Switch` / `Select` / `Button` 与语义颜色/圆角/`text-ui-*` token；十种语言包补齐新 key；1200px / 390px、Zai Light / Zai Dark、zh-CN / en-US 可读且不横向溢出。

### 事件顺序图

```mermaid
sequenceDiagram
  autonumber
  participant U as 用户
  participant UI as ModelCollaborationSection（Settings）
  participant SS as ISettingService（Host AppSettings 唯一真相源）
  participant H as resolveSessionRuntimePreferences
  participant CLI as CLI 会话 / 父 runtime

  U->>UI: 编辑入口 Decider 字段并点击保存
  UI->>UI: 校验 provider/model（启用时）、endpointPath 同源路径、timeout 100–30000、threshold 0–1
  alt 校验失败
    UI-->>U: 显示本地化错误，不调用 update，草稿保留
  else 校验通过
    UI->>SS: update({ entryDecider: { enabled, providerId?, model?, endpointPath?, timeoutMs, confidenceThreshold } })
    SS-->>UI: 设置快照刷新（回读收敛草稿）
    Note over H,CLI: 新建/冷恢复会话物化时读取 entryDecider（已有会话保持旧值）
  end

  U->>UI: 切换长耗时工具精准取消开关
  UI->>SS: update({ workerToolCancellationEnabled: true|false })
  SS-->>UI: 设置快照刷新（回读收敛开关；不改 entryDecider）
  Note over H,CLI: 下一次 steerWorker 经 session/requestRuntimePreferences<br/>user-execution scope 实时读取该开关（5A-3c）
```

### 5B-1 验收场景

- 默认关闭：首次打开「模型与协作」，入口 Decider 与长耗时工具精准取消开关均为关；未保存前不写盘。
- 安全校验：启用 Decider 但未选供应商/模型、端点路径为绝对地址/`//`/反斜杠/跨域、超时越界或非整数、阈值越界均阻止保存并显示对应错误，`setting.json` 不产生新配置。
- 保存与回读：有效配置成功写入 `setting.json` 的 `entryDecider`（`enabled`、`providerId`、`model`、`endpointPath`、`timeoutMs`、`confidenceThreshold` 精确值），离开重开与刷新后控件恢复到已保存值；清空 endpointPath 保存后字段被移除；`entryDecider` 中不出现任何凭据字段，界面不展示 API key。
- 独立开关：切换 `workerToolCancellationEnabled` 只改变该布尔值，不改变 `entryDecider`（含 `enabled` 与其余字段）；反向修改 Decider 不改变精准取消开关；重开/刷新后保持。
- 链路核对：AppSettings→Host→CLI 仍走既有唯一偏好链路（5A-2 物化、5A-3c 实时读取），无第二真相源；本 Pass 不改工具执行路径与工具 schema。
- 桌面/手机布局、主题与语言：本批 pending E2E 覆盖 1200px 桌面、390px 窄屏 Web CSS 条件、Zai Light/Zai Dark、zh-CN/en-US 下导航、表单与开关可读且无横向溢出；真实手机实机另列未验证风险。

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
- 2026-12-19 Pass 5A-3c（CLI/协议 Worker 侧接入）：追加「Pass 5A-3c 设计」；父 runtime 按 `workerToolCancellationEnabled`（默认关闭，仅 `true` 启用，等待中关闭不改变已发起请求）向 `SubagentPort.steerWorker` 传 `cancelRunningTool`；`methods/subagent.ts` 通过 `registerToolCancellation` 把 child executor 的 `cancelToolCall` / `listActiveToolCalls` 交给 registry 快照（只绑定本代次运行中任务，终态剥离）；runner 显式 `toolCallId` 优先、否则仅唯一在途调用（多调用不猜、绝不误停其他调用），取消确认后复核父会话/代次/终态/sink 再投递，`unconfirmed` 与取消端口异常均返回 `cancellationUnconfirmed` 且不投递，不自动整体停止；V4 结果映射 `cancellation` 详情；`EntrySubmitRouter` 收到 `cancellationUnconfirmed` 返回 `workerStopping` 不回落主模型，`sendText` 抛 `fault.command.steerWorkerCancellationUnconfirmed` 不启动主 turn/不回显；修正 5A-3b 执行器提前推进：精准取消后 `call-runner` 等 handler settle 才结算结果/发错误事件，后续调度组/模型步骤不提前启动，普通取消路径不变。
  - 验证：core `precise-tool-cancellation` + `direct-worker-steering` 29 passed、`subagent-explore` 61 passed（`subagent-parked` 在合并回归中通过）；bootstrap `entry-decider-gate`/`entry-decider-routing`/`entry-decider-send-text`/`steer-worker-command` 45 passed，加 `command-inbox`/`v4-native-commands` 共 148 passed；adapters `precise-stop-confirm` 3 passed；contracts/core/bootstrap/adapters 各自 `typecheck` 通过；根 `pnpm typecheck`、`pnpm lint`（0 errors，522 warnings）、`pnpm architecture:check --changed`（0 violations）、`pnpm --dir apps/zcode-cli lint`（0 errors，94 warnings）通过。`pnpm --dir apps/zcode-cli typecheck` 因该目录下找不到 `turbo` 可执行文件失败（工具环境问题，已改用各包 typecheck 覆盖全部改动包）。
  - 未覆盖/既有失败：未做真实模型/Desktop E2E 与 Settings UI（5B）；core 扩大回归（`bash-handler`/`background-task-control`/`runtime-tool-loop`）出现 17 个失败（路径分隔符/工作区路径断言、`runtime-tool-loop` 5 个 in-flight file IO 超时及 rewind 相关断言），与本次触及逻辑无关但未单独复跑基线，待主会话复核是否纯环境既有失败。
  - 退修（首轮复核阻塞点）：① 去掉未确认/取消通道异常时的自动 `stopTask`/`stopBackgroundTask` 整体停止，保留结构化 `cancellationUnconfirmed` 不投递/不写尾注/不唤醒父模型；仅用户显式选择整体停止时复用既有 strict `stopTask(expectedExecutionId)`；② 父 runtime 改为每次 `steerWorker` 经 Host `session/requestRuntimePreferences`（`user-execution`）实时刷新偏好，读取失败/旧 Host 安全关闭，同一活跃 runtime 的 `true→false` 生效且不修改私有配置；③ 取消通道抛错/reject 不再落入 router `steer_error` 回落主模型，统一返回结构化未确认。
  - 退修验证（TDD：先取得 red 后实现）：CLI vitest 初始 red 为 `direct-worker-steering` 13 failed/20 passed、新增 `preference-reader` 4/4 failed、`zcode-protocol` live reader 1 failed；实现后 `direct-worker-steering` + `preference-reader` 37/37 passed，`entry-decider-routing` + `entry-decider-send-text` + `steer-worker-command` + core `precise-tool-cancellation` 39/39 passed，`zcode-protocol` live reader 1 passed，`subagent-explore` + `subagent-explore-permission-mode` + adapters `precise-stop-confirm` 74 passed/3 failed（3 个失败均为 `subagent-explore-permission-mode` 在 Windows 创建含 `{"mode":...}` 非法路径目录的既有 ENOENT 基线失败），`zcode-protocol.test.ts` 全量 122 passed/1 failed（失败为 Windows 集成终端 shell 初始化既有基线用例，与本次改动无关）。typecheck：core（实现后 build）、bootstrap、contracts、adapters 各包通过；根 `pnpm typecheck` 通过；根 `pnpm lint` 0 errors/522 warnings；CLI `pnpm --dir apps/zcode-cli lint` 0 errors/94 warnings（3 项上游 max-lines 存量）；`pnpm architecture:check --changed` 0 violations。core/bootstrap 各自 lint 均 0 errors（仅既有 warning）。未执行 commit/push。
  - 二次退修（复核复现偏好读取等待期间误取消新调用）：根因是父 runtime `steerWorker` 先 `await readLiveWorkerToolCancellationEnabled`，runner 在偏好返回后才 `listActiveToolCalls` 选「唯一在途」，等待期间 A→B 或 idle→B 会把新调用 B 当目标精准取消。修复：先更新 spec 设计/时序/验收与 `00-tool-change-chain`；`contracts` 新增 `WorkerToolCancellationTarget` / `SubagentCancelTargetBinding` 并在 `SubagentSteerWorkerRequest` 增加可选 `cancelTargetBinding`；父 runtime 在任意异步偏好读取前同步从共享 registry 读取 `listActiveToolCalls` 锁定四字段（`toolCallId`/`toolName`/`startedAt`/`preciseStop`）单次调用身份（显式 `toolCallId` 必须在当前活跃快照中；无在途/多在途/显式未命中绑定 `target: null`；`listActiveToolCalls` 同步异常或非数组记 `failed`），等待偏好后若 `shuttingDown` 则不调用 port 返回 `noReceiver`/`session_closed`；runner 绑定路径绝不重新猜测：`failed` 在启用取消时返回结构化 `cancellationUnconfirmed`（不投递/不写尾注/不自动整体停止），`target: null` 直接安全投递，绑定具体目标须等待后重读 `listActiveToolCalls` 并在取消前/后复核父会话/代次/终态/sink，四字段全等才取消，消失/身份变化（含同 ID 新调用）不取消且安全投递无 `cancellation`；取消通道异常仍结构化未确认；省略 `cancelTargetBinding` 的直接 port 调用沿用原兼容选择。永久回归（`direct-worker-steering.test.ts`，复用 `runningWorker` + `createPort` + 真实 `port.steerWorker` 绑定与延迟偏好读取）：偏好等待期间 A→A 正常取消、A→B / idle→B / many→B / 同 ID 新调用不误取消且安全投递；偏好等待期间代次变化/任务收尾返回 `staleGeneration`/`completed`；偏好等待期间 runtime 关闭返回 `noReceiver`/`session_closed` 且不调 port；绑定期 `listActiveToolCalls` 失败返回结构化未确认且不投递；取消前等待 `listActiveToolCalls` 时代次变化返回 `staleGeneration`；显式 `toolCallId` 多在途命中只取消指定调用、未命中或同 ID 新调用不取消。先按新增回归取得 red（等待期间 A→B/idle→B/同 ID 新调用等误取消断言失败），实现后复验：core `direct-worker-steering` 44 passed、`precise-tool-cancellation` 8 passed；bootstrap `preference-reader` + `entry-decider-routing` + `entry-decider-send-text` + `steer-worker-command` 35 passed、`entry-decider-gate` 14 passed；adapters `precise-stop-confirm` 3 passed；contracts/core `build` 与 contracts/core/bootstrap/adapters `typecheck` 通过；根 `pnpm typecheck`、`pnpm lint`（0 errors，522 warnings）、CLI `pnpm --dir apps/zcode-cli lint`（0 errors，94 warnings，3 项上游 max-lines 存量）、`pnpm architecture:check --changed`（0 violations）通过。未执行 commit/push，未触碰 UI/5B 或其他工单。
  - 三次退修（复核复现「同 ID 同毫秒替换」与「第二次快照后微任务替换」仍误取消新调用）：根因是 `ActiveToolCallRegistry` 仅以 `toolCallId` 为键管理在途调用与取消共享，`startedAt` 为毫秒级 `Date.now()` 可重复，四字段无法区分旧/新登记实例；runner 在第二次 `list()` 命中旧快照后、调用 `cancelToolCall` 前仍可能发生同 ID 替换。修复：先更新 spec 设计/时序/验收与 `00-tool-change-chain`，明确 `ActiveToolCallRegistry` 是登记身份唯一 owner：`register` 每次原子分配进程内唯一且不复用的 `registrationId`（忽略调用方自带值），`list()` 投影原四字段 + 该身份；绑定与被取消选项携带 `registrationId?`（`WorkerToolCancellationTarget`、`PreciseToolCallCancellationOptions`、`cancelToolCall` / `runtime` / executor 签名同步），四字段旧 mock/快照缺省该字段时兼容省略且不伪造；`cancel` 在同一同步段先核对当前句柄与期望 `registrationId`，不匹配立即返回 `notRunning` 且不共享在途取消/不调用 `requestCancel`，在途取消按 `registrationId` 隔离；旧登记注销仅删除自身条目与自身取消，不影响同 ID 新登记；旧在途取消不共享给新登记；父 runtime `bindToolCancellationTarget` 同步绑定携带 `registrationId`，runner 绑定路径以四字段 + 身份全等复核后随取消选项回传；直接 port 路径从 `resolveToolCancellationTarget` 命中快照透传 `registrationId`，省略身份/超时时保持既有 `cancelToolCall` 实参兼容；内部身份不进入结果、模型、持久化或 V4。永久回归（`direct-worker-steering.test.ts`，复用既有 `runningWorker`/`createPort`/`createLiveSteerRuntime`）：保留 `it.each(["same-millisecond","after-snapshot","unchanged","later"])` 真实登记表 + 真实 runner/port + 父 runtime 偏好等待场景（仅 `unchanged` 取消旧调用，其余不误停新登记且 `accepted`）；直接 port 快照后微任务替换不误停且回传 `registrationId`；登记表 `registrationId` 不复用、旧快照 `cancel` 返回 `notRunning` 后正确身份可取消新登记；旧登记注销/settle/在途取消不清理或共享新登记取消。实现前 red 证据：`same-millisecond`/`after-snapshot` 断言失败（`stopped` 为 `["new"]` 而非 `[]`），登记表 `registrationId` 与隔离两例失败。实现后复验：core `direct-worker-steering` + `precise-tool-cancellation` + `subagent-explore` 3 文件 120 passed；bootstrap `preference-reader` + `entry-decider-routing` + `entry-decider-send-text` + `entry-decider-gate` + `steer-worker-command` 5 文件 49 passed；adapters `precise-stop-confirm` 1 文件 3 passed；contracts/core/adapters/bootstrap 各包 `typecheck` 与 `contracts`/`core` `build` 通过；根 `pnpm typecheck`、`pnpm lint`（0 errors，522 warnings）、CLI `pnpm --dir apps/zcode-cli lint`（0 errors，94 warnings，3 项上游 max-lines 存量）、`pnpm architecture:check --changed`（0 violations）通过；`pnpm --dir apps/zcode-cli typecheck` 仍因该目录下找不到 `turbo` 失败（既有环境问题，已由各包 typecheck 覆盖）。未执行 commit/push，未触碰 UI/5B 或其他工单。
- 2026-12-19 Pass 5B-1（Settings：模型与协作——入口 Decider 配置与独立精准取消开关；pending 人工评审，未转正）：
  - 实现：追加「Pass 5B-1 设计」；新增 `packages/ui/src/settings/ModelCollaborationSection.tsx`（入口 Decider 开关、供应商/模型选择器、可选决策接口路径、超时、置信度阈值、单个保存按钮与独立「长耗时工具精准取消」开关），复用 `SettingsGroupCard`/`SettingsRow`/`Input`/`Switch`/`Select`/`Button` 与语义 token；`packages/ui/src/SettingsPage.tsx` 接入 `modelCollaboration` 分区并归入「Agent 能力」分组；`packages/shared/src/test-ids.ts` 新增 SMC test-ids；10 个语言包补齐 `modelCollaboration` 键（36 键一致）。唯一写路径为 `useSettings.update` → `ISettingService.update` 写 Host `AppSettings`（`entryDecider` / `workerToolCancellationEnabled`），不新增 schema 字段、不缓存已接受配置、不创建第二真相源；Provider/model 候选取自 Host `IProviderSettingsService` 生效视图，界面不读取/展示/持久化 API key、baseUrl 或 headers；endpointPath 校验与适配器同源规则一致（仅同源相对路径，空值省略字段），timeout 100–30000 整数、threshold 0–1，非法值阻止保存并本地化报错且保留草稿；两开关互不联动。
  - 验证：新增 pending E2E spec `packages/desktop/test/e2e/settings/agent/manual-review/pending/settings-model-collaboration.test.ts` 与 case-local fixture（`providerRequestPolicy: "none"`，无模型/网络请求）；`pnpm typecheck`、`pnpm lint`（0 errors，522 warnings；改动文件无相关 Hooks 诊断）、`pnpm architecture:check --changed`（0 violations）、`pnpm --filter @zcode/desktop typecheck:e2e` 通过；CLI bootstrap/core 定向回归与既有结果一致（`preference-reader` + `entry-decider-*` + `steer-worker-command` 49 passed 等，未新增失败）。`pnpm --filter @zcode/desktop e2e:fixture:check -- --spec .../settings-model-collaboration.test.ts` 退出码 1：脚本仅支持 conversation-session/plugins 分类，会拒绝 settings spec（既有工具限制，manifest/fixture 合同已人工核对与其他 settings 用例同形）。
  - Desktop E2E（隔离 HOME + 离线 fixture 回放 + `ZCODE_E2E_MANUAL_REVIEW=1`，保留 pending 人工评审状态）：首轮因运行 shell 继承 `ELECTRON_RUN_AS_NODE=1` 导致 Electron 崩溃（环境问题，0 tests）后清除该变量重跑；本轮预装入口 shim 构建又因本机 Windows SDK 10.0.26100 缺头文件失败，复用临时目录 C# CMake 包装器经 `$env:CMAKE` 注入 `-DCMAKE_SYSTEM_VERSION=10.0.22621.0`（调用本机完整 SDK，不改系统 SDK/用户配置/仓库脚本）后构建通过。runId `desktop-e2e-20261219145813439-p25616-baa752517af6b6c7`：exitCode 0、SMC01–05 全 passed（5 passing，无重试），artifact 目录 `packages/desktop/.e2e-artifacts/desktop-e2e-20261219145813439-p25616-baa752517af6b6c7`，含 `summary.json`/`summary.md`/`manifest.json`/`lifecycle-events.ndjson`/`test-results.ndjson` 及 8 张 `model-collaboration-{1200,390}-zai-{light,dark}-{zh-CN,en-US}.png` 截图（已抽查 390 深色中文与 1200 浅色英文；SMC05 内断言控件不横向溢出）。覆盖矩阵见 `docs/testing/model-collaboration-settings-e2e-coverage-matrix.md`。
  - 未覆盖/风险：真实手机实机、运行中 Worker 直达纠偏交互与整体停止确认留待 5B-2；pending spec 未转正，未提交/推送。
- 2026-12-19/20 Pass 5B-2（运行中 Worker 直达纠偏、正在停止/整体停止展示与端到端首测；pending 人工评审，未转正）：
  - 设计/目录：追加「Pass 5B-2 设计」（产品规则、唯一权威与幂等、结果映射、状态所有者与事件顺序图、验收场景、决策）；`docs/conversation-session-case-catalog.md` 增加 DWS 组；新建 `docs/testing/direct-worker-steer-e2e-coverage-matrix.md`。
  - 实现：新增 `packages/ui/src/v4/directWorkerSteerLedger.ts`（renderer 对账账本：只存 `commandId`/绑定目标/业务结果与取消摘要，不存正文/不保存 CLI 队列/绝不自动重放；`pending`/`unknown`/`cancellationUnconfirmed` 阻止重复提交；`applyQueryResult` 仅按 `{sessionId, commandId}` 回放首次结果，`unknown`/`queryUnavailable` 保持未确认）；新增 `packages/ui/src/v4/directWorkerSteerView.ts` 共享只读视图类型；`SessionPane.tsx` 实现 Activity 行选中目标（捕获 `{sessionId, taskId, agentId, executionId, childSessionId, title}`）、仅纯文本直达提交拦截 `handleSendText`、直接 `dispatchCommand("steerWorker")`（不调 Decider/不走 `sendText`/失败不回落主模型）、省略父 Agent `toolCallId` 交由 CLI 5A-3c 同步绑定、传输失败记 `unknown` 并只按原 commandId `commands/query`（重连/用户点击查询对账）、结果状态映射、只读/离线/挂起交互禁选；`ConversationStatusPanel.tsx` 增加行内「直达纠偏」选择按钮、`正在停止（未确认）`/取消工具摘要/副作用提示、`停止整个 Worker`（复用 strict `stopSubagent({taskId: agentId, executionId})`，等待期间「正在停止…」）、`查询结果`、`已送达/已排队/旧代次/暂不可接收/已结束/被拒绝` 状态；`ConversationComposer.tsx` 增加目标横幅（目标标题、stale 提示、结果状态、清除）与直达占位符；`commandFactory.ts` 回填 `steerWorker` payload `sessionId`/`commandId` 与信封严格相等；`commandAckObservability.ts` 在 ack 调试缓冲记录 `steerWorker` 业务结果（含 `cancellation`）；`packages/shared/src/test-ids.ts` 新增 DWS test-ids；10 个语言包补齐 30 个 `chat.directWorkerSteer.*` 键；`architecture-policy.yaml` 登记新增 UI 文件例外 `ticket-05-direct-worker-steer-ui-new-files`。
  - 首测（pending Desktop V4 E2E，离线回放 + 隔离 HOME + 清除 `ELECTRON_RUN_AS_NODE` + `CMAKE=$env:TEMP\opencode\cmake-wrapper.exe` + `ZCODE_E2E_MANUAL_REVIEW=1`）：新增 pending spec `packages/desktop/test/e2e/conversation-session/subagents/manual-review/pending/conversation-session-direct-worker-steer.test.ts`、case-local fixture 合同（14 个 synthetic fixtures + common.json，`e2e:fixture:check` exit 0）与 helper `subagent-direct-steer.ts`。最终通过 run `desktop-e2e-20261219165414409-p63368-34940aac73baf310`（exit 0，1 passing，spec reporter 30.7s；summary duration 64266ms；artifact 目录含 8 张 `direct-worker-steer-{1200,390}-zai-{light,dark}-{zh-CN,en-US}.png` 截图与网络/运行日志）；实测覆盖：DWS01 直达纠偏 accepted/steered 且不新增父模型请求、Worker A 安全边界后下一请求收到 `user_direct_steer` 正文且保留 `E2E_DWS_A_RUNNING`、父会话仍不含纠偏并仅写静默尾注；DWS03 Worker B 完成后选中横幅 stale、旧代次 `steerWorker` 返回 `completed`、草稿保留、timeline 行与主模型请求均无旧纠偏、不复活；DWS02 设置页开启 `workerToolCancellationEnabled`（`entryDecider.enabled !== true`）、Worker C 长 Bash 精准取消确认 `cancelled`/`Bash` 后转向 accepted/steered、下一请求含纠偏正文与 `toolu_e2e_dws_c_long_bash`、两开关保持独立；DWS08 1200px/390px × Zai Light/Dark × zh-CN/en-US 横幅与文案/边界/`scrollWidth` 断言通过；显式整体停止 Worker D（capsule Stop → `stopSubagent` accepted → 运行中列表移除）。最终运行复用未变更源码的既有构建（`ZCODE_E2E_SKIP_BUILD=1`、`ZCODE_E2E_SKIP_AGENT_BUILD=1`；此前多轮完整 prepare 构建/运行已验证当前 UI 源码）。首测中修正均属测试资产：受控流 fixture `message_start` JSON 缺 `}` 致 provider 500 重试；`dws-launch-*`/`*-continue` 误用 `bodyExcludes` 排除历史 `<task-notification>` 改为 `lastUserMessageExcludes`；旧代次不误投断言由含 Composer 草稿的 `timelineText` 改为仅 timeline rows；390px 断言等待桌面 shell 自动收起侧栏 300ms 防抖与宽度过渡收敛。中间失败 artifact 均保留于 `.e2e-artifacts`。
  - 回归/门禁：bootstrap `vitest` 定向 6 文件（`steer-worker-command`、`entry-decider-send-text`、`entry-decider-routing`、`entry-decider-gate`、`preference-reader`、`command-inbox`）87/87 passed；core `direct-worker-steering.test.ts` 51/51 passed（覆盖 duplicate/FIFO/query、旧代次/无接收端/已结束、偏好等待与绑定竞态、精准取消确认、`cancellationUnconfirmed` 不投递/不自动整体停止、仅显式 strict stop）；`pnpm --filter @zcode/desktop typecheck:e2e` exit 0；`pnpm typecheck` exit 0；`pnpm lint` exit 0（0 errors，522 warnings）；专项 React Hooks 扫描（仅 `react/exhaustive-deps` + `react/rules-of-hooks`，`--no-ignore --disable-nested-config`）exit 0，445 条诊断均为既有代码，改动/新增文件 0 条新增诊断；`pnpm architecture:check --changed` exit 0（0 violations）；`git diff --check` exit 0；`node scripts/check-workspace-freshness.mjs` exit 0。
  - 未覆盖/风险（如实记录，未写成通过）：`cancellationUnconfirmed` 的真实触发与「正在停止（未确认）」/取消摘要/副作用提示/「停止整个 Worker」按钮/「正在停止…」中间态的 UI 运行时验收；UI `duplicate`/`noReceiver`/`rejected`/`unknown` 查询与断线重连对账的独立浏览器/E2E 验收（仅 CLI 回归与实现复核）；只读/挂起交互/附件与上下文阻止提交（DWS07 输入边界）未写入 E2E；真实手机与远端 `web-remote-replayable` 断线重连、桌面 `desktop-continuous` 传输故障注入未验证；无真实模型/真实 Decider 端点。pending spec 未转正、Ticket 05 未关闭、未提交/推送。
- 2026-12-20 Pass 5B-2 退修 A（`directWorkerSteerLedger` 状态模块两处确定缺陷；pending 人工评审，未转正）：
  - 范围：仅 `packages/ui/src/v4/directWorkerSteerLedger.ts` 状态模块，不触及 scope/SessionPane/Composer/交互（另批）。spec 先行：在「Pass 5B-2 设计 · 结果处理、幂等与断线对账」补「账本结果单向收敛（防降级）」与「账本容量与阻塞态保护」两条规则，并在 5B-2 时序图 ledger 处加收敛/淘汰注解；`docs/testing/direct-worker-steer-e2e-coverage-matrix.md` DWS04/DWS06 验收补充状态模块探针回归证据。
  - 缺陷①（结果被降级为 unknown / 终态被覆盖）：`markTransportUnknown` 与 `mapAckToEntry` 弱信号分支（无 `steerWorker` 结果、`queryUnavailable`、过时/重复/不匹配 ACK）原会把已确认终态结果（`accepted`/`cancellationUnconfirmed` 等）抹回 `unknown`，并连带抹掉 `cancellation` 详情与显式整体停止状态。修复：新增 `isTerminalResult`（非 `pending`/`unknown` 即终态）；终态首次权威结果锁定，`markTransportUnknown`/弱信号/匹配但业务状态不同的过期结果均不改写首次状态与取消详情，仅收敛 `querying`；合法 `duplicate` 同结果回放仅标记 `replayed`；`commandId` 或结果身份不匹配的 `rejected` ACK 按弱信号处理（`pending`→`unknown`），不误判权威拒绝；`unknown` 仍可再次查询，无结果 ACK 仍不虚报「已送达」。
  - 缺陷②（prune 无条件淘汰全局最旧）：`prune` 原先无条件淘汰 Map 最旧条目，旧 `pending` 会被另一会话的 129 个 `accepted` 挤掉，使 `isDirectWorkerSteerBlocking` 误判为 `false`。修复：只淘汰最旧的可淘汰（非阻塞，`!isDirectWorkerSteerBlocking`）条目，`pending`/`unknown`/`cancellationUnconfirmed` 受保护；容量边界仍作用于可淘汰终态历史，阻塞态解除后随后续 `prune` 安全回收，不靠提高上限或禁用清理。
  - 验证（TDD 先红后绿，实跑）：用 PowerShell here-string 管道 `node --input-type=module -` 直接 `import` 该 `.ts`（Node v24.19.0 原生类型剥离，不用 Vite、不新增退役 App 单测），`node:assert/strict` 探针。复核确认工作树已有退修 A 部分修改，原两组场景（已知结果抗降级、旧 pending 抗 prune）通过；针对本轮发现并修复的①残余缺口取得红：终态 `cancellationUnconfirmed` 被后续匹配 `accepted` 结果覆盖、终态 `markTransportUnknown` 未清理 `querying`、不匹配 `commandId`/不匹配结果的 `rejected` ACK 被误判权威拒绝，共 4 失败；修复后绿 13/13（含 1a–1g 结果单向收敛/未知可查询/不虚报成功/合法 duplicate 仅标 replayed，2a–2f 阻塞态抗 129 历史淘汰/全阻塞不淘汰/结算安全回收/容量 ≤128/作用域隔离）。临时探针不算 E2E，界面验收后续另派。
  - 门禁（实跑）：`pnpm typecheck` exit 0；`pnpm lint` exit 0（0 errors，522 warnings 既有基线）；`pnpm architecture:check --changed` 仍报 1 条既有/并行批次文件 `packages/ui/src/v4/conversationTransportDelayE2E.ts` 的 `unmanaged-new-file`（不在本轮范围，未改 SessionPane/Composer/architecture-policy），本文件 `directWorkerSteerLedger.ts` 已登记 `ticket-05-direct-worker-steer-ui-new-files` 例外且 0 违规；`node scripts/check-workspace-freshness.mjs` exit 0（相对 origin/main ahead 11 / behind 0）。未提交/推送、未触碰其他文件、未改全局设置。
- 2026-12-20 Pass 5B-2 退修 B（作用域贯穿 + ACK/结果校验 + 结算即回收 + 横幅查询入口 + 查询恢复草稿结算；pending 人工评审，未转正）：
  - 设计/spec 先行：更新「Pass 5B-2 设计」的结果处理/幂等/断线对账规则与验收场景——新增「结果校验（身份/目标/代次匹配）」「作用域隔离」「Worker 已结束时的可达查询入口」「查询恢复送达的草稿结算」；账本容量规则改为「解除阻塞时在本次 `applyAck`/`applyQueryResult` 立即回收并保护刚结算条目」；状态所有者/验收补三元组作用域与两种流语义说明。
  - 缺陷①（不匹配 ACK/查询结果误解锁）：`mapAckToEntry` 优先消费 `result` 时未校验 `ack.commandId` 与 `steerWorker.agentId`/`executionId`；不匹配的 `accepted` 经 `applyAck`/`applyQueryResult` 能把 `cancellationUnconfirmed` 改为 `accepted` 并解锁。修复：新增 `isMatchingSteerResult` 校验命令身份、目标 Worker 与执行代次完全匹配后才消费业务结果；不匹配按弱信号处理（`pending`→`unknown`，终态保持不变），不伪造送达、不误解锁、不覆盖首次权威结果；合法 `duplicate` 回放仍按首次结果显示并标 `replayed`。
  - 缺陷②（结算后未及时回收）：`recordPending` 才调用 `prune`，160 条 pending 逐条 `applyAck` 为 `accepted` 后 `list` 仍 160。修复：`applyAck`/`applyQueryResult` 结算后立即 `prune(protectKey)` 回收最旧可淘汰终态历史至 ≤128；保护 `pending`/`unknown`/`cancellationUnconfirmed`；同一次 `prune` 保护刚结算条目，避免发送者随后 `get` 读不到自身而误判；查询路径与 ACK 路径同规则。
  - 作用域贯穿（B 主工作）：`directWorkerSteerLedger` 新增 `DirectWorkerSteerScope`/`directWorkerSteerScopeKey`（`workspaceIdentity?.trim() || workspacePath` + `remoteSessionId` + `sessionId`），条目按三元组作用域复合键存储，`list`/`get`/`latestForTarget`/`recordPending`/`markQuerying`/`markTransportUnknown`/`applyAck`/`applyQueryResult`/`clearScope` 全部作用域化（`clearSession` 改为 `clearScope`）；`SessionPane` 计算 `directSteerScope` 并贯穿目标选择/释放、发送登记、迟到 ACK、查询与查询结果、最新结果、断线/重订阅恢复标记（ref key 含作用域）与清理；选中目标随作用域切换释放；同路径不同工作区/远端会话的命令互不读写、查询或阻塞。
  - 手动查询入口：Worker 已结束不在运行列表时，Composer 横幅在目标存在 `pending`/`unknown` 条目时提供「查询结果」按钮（`TID_V4_DIRECT_WORKER_STEER_QUERY`，查询中禁用），按原 `commandId` 调 `commands/query`，绝不盲重发；`cancellationUnconfirmed` 仍只提供显式整体停止入口。
  - 查询恢复草稿结算：新增 `trackUnsettledDirectWorkerSteerSubmission`（`composerSubmissionSettlement` 复用冻结原文与投递机制，桥接账本 `subscribeSettled` 仅首次 accepted 事件）；传输失败后正文已恢复回草稿，查询恢复 `accepted` 时仅清掉当前草稿仍等于本次提交原文的正文，用户随后改写的新草稿保持不动；账本不保存正文，不重发命令。
  - 真实 UI 验收（DWS04/06，pending Desktop E2E 命令层故障注入）：`conversationTransportDelayE2E.ts` 新增仅 `shouldExposeE2EStoreBridge()` 下生效的 `sendWithCommandFaultE2E`（真实发送后丢弃 ACK）/`queryWithCommandFaultE2E`（前 N 次原命令查询返回 `unknown`），`agentConversationTransport.ts` 接线；pending spec 追加 Worker E 故障对账场景与 `dws-launch-e`/`dws-launch-e-continue`/`dws-e-held`/`dws-e-steered` 离线 synthetic fixtures（`e2e:fixture:check` exit 0），helper 增加横幅查询读取/点击与故障计划读写。首轮失败 artifact `desktop-e2e-20261219192646112-p7872-6a3d5583c28dd848`（exit 1：新场景前未清除上一段 Worker D 的 stale 目标，普通提示被当作直达纠偏），补齐清除步骤后通过 run `desktop-e2e-20261219193617734-p62648-3befe50566494de3`（exit 0，1 passing，spec reporter 33s；summary duration 112570ms；UI 改动经 `build:no-runtime-assets` 重建并在 `out/renderer` 校验含 `v4-direct-worker-steer-query`；隔离 HOME、清除 `ELECTRON_RUN_AS_NODE`、`ZCODE_E2E_MANUAL_REVIEW=1`、离线回放 common.json + conversation-session-direct-worker-steer.json）。实测覆盖：ACK 丢失→草稿保留/横幅 `unknown`+查询按钮；`unknown` 阻塞重复提交（无新 steerWorker ACK）；改写草稿后按原 commandId 手动查询恢复 `accepted` 且新草稿保留；再次故障→Worker 完成退出运行列表（`targetStale`）→横幅仍可达查询按钮→恢复 `accepted` 后未改写草稿清空；Worker 下一请求仅各收到 E1/E2 一次，父模型请求不含纠偏。
  - 验证（TDD 先红后绿）：临时 Node 探针（`node --input-type=module -`，不写入仓库、不新增 App 单测）在退修 B 前实现红 7 项（`command`/`agent`/`generation` × `applyAck`/`applyQueryResult` 共 6 项误解锁 + `settled history <=128` 得 160），实现后同断言（仅适配新增 scope 调用形式、不放宽断言）绿 20/20，含跨 `workspaceKey`/`remoteSessionId` 同 `sessionId` 的 get/list/latestForTarget/阻塞/结算/清理隔离与 `subscribeSettled` 仅首次 accepted 一次。
  - 门禁（实跑）：`pnpm typecheck` exit 0；`pnpm --filter @zcode/desktop typecheck:e2e` exit 0；`pnpm lint` exit 0（0 errors，522 warnings 既有基线）；专项 React Hooks 扫描 exit 0（445 条诊断与基线一致，改动区间 0 条新增）；`pnpm architecture:check --changed` exit 0（violations 0/baseline 0/new 0）；`e2e:fixture:check` exit 0；`node scripts/check-workspace-freshness.mjs` exit 0（相对 origin/main ahead 11 / behind 0）。未执行 commit/push，未改全局配置，pending spec 未转正，Ticket 05 未关闭。
  - 未覆盖/风险：`cancellationUnconfirmed` 真实触发与「正在停止（未确认）」/取消摘要/「停止整个 Worker」按钮 UI 运行时验收；UI `duplicate`/`noReceiver`/`rejected` 展示独立运行时验收；DWS07 输入边界；真实手机/远端 `web-remote-replayable` 断线重连（本轮仅桌面 `desktop-continuous` 命令层故障注入）；无真实模型/真实 Decider 端点。DWS05、07 其余 UI 场景列入 C 批。
- 2026-12-20 Pass 5B-2 退修 B2（草稿结算作用域隔离、先到 accepted/无结果 ACK 恢复、同订阅重新 live 对账；pending 人工评审，未转正）：
  - 设计/spec 先行：更新「Pass 5B-2 设计」的「查询恢复送达的草稿结算」「网络中断」「状态所有者与事件顺序图」「5B-2 验收场景」，明确直达草稿结算登记/认领精确绑定三元组作用域 + `commandId`、无结果 ACK→`unknown`→查询成功与先到 accepted 后迟到失败均立即结算一次、草稿恢复前暂存恢复后仅清冻结原文并保护新编辑、结算订阅释放；同订阅重新 live/`remoteAvailable` 恢复清除已对账标记再查一次未决命令且不重复查询风暴、绝不重发。同步更新覆盖矩阵 DWS06 与 case catalog DWS06 验收。
  - 修复：① `composerSubmissionSettlement.ts` 直达纠偏结算改为按 `DirectWorkerSteerScope` 三元组 key 存储并匹配 `event.scopeKey` + `commandId`；登记时读取账本当前状态，已 accepted 立即投递一次；订阅账本首次 accepted 与账本变化，明确非接收终态/记录清理/被替换/投递后释放订阅避免泄漏；普通 `sendText` 既有两段 scope 恢复与同草稿 revision 保护保持不变。② `SessionPane.tsx` 无结果 ACK 进入 `unknown` 与传输失败 catch 均在发起原命令查询前用 `directSteerScope` 登记草稿结算；`ConversationComposer.tsx` 认领键改用 `directWorkerSteerScopeKey` 三元组，草稿事务尚未恢复或编辑器尚未回填时暂存先到结算，`restore`/`applyDraft` 完成后按冻结原文校验清除并保护用户改写，成功结算清空暂存。③ `directWorkerSteerLedger.ts` 新增 `resolveDirectWorkerSteerReconcile`，SessionPane 在离线/非 live/远端不可用时清除已对账标记（置 `null`），同一订阅恢复或 `remoteAvailable` 恢复后按原 `commandId` 对 `pending`/`unknown` 再查一次，持续 live 同订阅不重复查询，绝不重发。
  - 验证（先红后绿，实跑）：主会话复现探针（临时 `node --input-type=module -` + esbuild，不写入仓库/不新增 App 单测）：退修前原样运行红 3 失败——`otherWorkspace expected 0 received 1`、`otherRemote expected 0 received 1`、`earlyAccepted expected 1 received 0`（`normal` 通过）；实现后按新 API（`track(scope, ...)`、三元组 `subscribeComposerSubmissionSettled` 键，断言不变）绿 4/4。扩展探针 18/18：无结果 ACK→`unknown`→查询 accepted 仅结算一次并释放订阅、明确非接收终态不结算且释放、覆盖登记仅保留最新且释放、先 accepted 后登记无监听时保留待认领并只投递一次、`resolveDirectWorkerSteerReconcile` 首次 live 查/同订阅不风暴/离线清 key/同订阅 relive 再查一次/新订阅查。
  - 真实 UI（pending Desktop V4 E2E，离线 synthetic 回放 `common.json` + `conversation-session-direct-worker-steer.json`，隔离 HOME `.e2e-home-desktop-e2e-20261220023549260-p63452-ce732ac7680c1b8c`，进程级清除 `ELECTRON_RUN_AS_NODE`，`ZCODE_E2E_MANUAL_REVIEW=1`，`CMAKE=$env:TEMP\opencode\cmake-wrapper.exe`，UI 改动经 prepare 重建 renderer/agent）：`conversationTransportDelayE2E.ts` 新增仅 E2E build 的 `stripAckResult`（真实发送后保留传输 ACK 但剥离业务结果，模拟无结果 ACK 弱信号）与 `holdAckThrow`/`releaseAckThrow`（真实发送后保持不抛，测试先完成横幅查询再显式放行迟到失败，不靠固定延时）；pending spec 追加故障②③④：无结果 ACK→自动查询 accepted 清空原文草稿且 `steerWorker` ACK 数仅 +1；先到 accepted→迟到失败后草稿恢复并清空且 ACK 数仅 +1/最新 `transport-error`；先到 accepted→用户改写草稿→迟到失败后新草稿保留且不重发；保留原改写保护场景。通过 run `desktop-e2e-20261220023549260-p63452-ce732ac7680c1b8c`，exit 0，1 passing（spec reporter 29.4s；summary duration 329098ms；prepare desktop-build 97293ms / agent-build 116678ms / plugin-cache 27913ms；worker 75124ms），artifact 含 `summary.md`/`summary.json`/`manifest.json`/`test-results.ndjson`/`lifecycle-events.ndjson`/`network-capture/upstream-provider.json`/`runtime-logs` 与 8 张 `direct-worker-steer-{1200,390}-zai-{light,dark}-{zh-CN,en-US}.png`；network capture 显示 Worker E 下一请求含 E1–E5 各一次，`REWRITE_E1`/`REWRITE_E5` 在 Worker 与父模型请求中均为 0，父模型不含任何纠偏。`e2e:fixture:check` passed（仅既有/新增 marker 覆盖 warning）。
  - 门禁（实跑）：`pnpm typecheck` exit 0；`pnpm --filter @zcode/desktop typecheck:e2e` exit 0；`pnpm lint` exit 0（0 errors，522 warnings 既有基线）；专项 React Hooks 扫描（临时配置仅 `react/exhaustive-deps` + `react/rules-of-hooks`，`--no-ignore --disable-nested-config`）exit 0：445 条（427 deps + 18 rules-of-hooks）与基线一致，改动区间无新增诊断；`pnpm architecture:check --changed` exit 0（violations 0 / baseline 0 / new 0）；`git diff --check` exit 0（仅 CRLF 提示）；`node scripts/check-workspace-freshness.mjs` exit 0（相对 origin/main ahead 11 / behind 0）。
  - 未覆盖/风险：同订阅离线→恢复再查一次由纯函数探针与代码复核覆盖，未在真实手机/远端 `web-remote-replayable` 网络断开重连环境实跑（桌面 E2E 仍为 `desktop-continuous` 命令层故障注入）；草稿结算三元组隔离的 UI 跨工作区/远端切换未做真实 E2E（模块探针覆盖注册/认领键与账本事件过滤）；`cancellationUnconfirmed` UI、DWS05/07 等仍留 C 批；pending spec 未转正、Ticket 05 未关闭、未提交/推送。
- 2026-12-20 Pass 5B-2 C 批（DWS05 取消未确认显式停止、DWS04/06 受控状态回执、DWS07 输入边界；pending 人工评审，未转正）：
  - 设计/spec 先行：Ticket 05「Pass 5B-2 设计 · 5B-2 验收场景」已写明 C 批受控 UI 验收与证据分层（合成 ACK 仅 `shouldExposeE2EStoreBridge()` 下在真实上行前截断、不调用真实 `send()`；真实 `stopSubagent` 链路为真实命令）；`docs/conversation-session-case-catalog.md` DWS04/05/07 同步 C 批语义。
  - 实现补齐：① `packages/ui/src/v4/ConversationComposer.tsx` 目标横幅在 `canStopWhole && onStopWhole` 时渲染「停止整个 Worker」按钮，`stopWholePending` 时禁用并显示「正在停止…」，与运行行状态一致；② `packages/ui/src/v4/SessionPane.tsx` 的 `cancellationUnconfirmed` 摘要补充 `toolCallId`，横幅按目标行与 `pendingSubagentStops` 计算 `stopWholePending`/`canStopWhole`/`onStopWhole`，目标 stale/只读/远端不可用/非 live 时隐藏停止入口；③ 10 个语言包 `chat.directWorkerSteer.cancellationUnconfirmedToolDetail` 增加 `{toolCallId}`。
  - 测试资产修复（不放宽产品断言）：① DWS08 首条用例 390px 检查结束后恢复原始视口宽度并点击真实侧栏切换按钮重新展开侧栏（`docs/ui/workspace-resize-auto-collapse.md` 确认产品策略在变宽后不自动展开，跨 `it` 泄漏曾使第二条用例 `startDraftFromProject` 找不到可见项目）；② G 段 `stopSubagent` ACK 断言改为相对 `stopsBeforeG` 基线（首条用例 Worker D 已产生一次 ACK）；③ 发送/查询点击会关闭 Activity 浮层，读取运行行前重新打开浮层；E/H 结束收口改用 `openStatusCapsule("activity")` 读取真实列表（Worker 可能已完成无 Stop 控件，避免空列表假通过）；④ 会话引用边界改用当前会话实际提供的选区注释入口（输入评论后加入引用）。
  - 真实 UI 验收（pending Desktop V4 E2E，离线 synthetic 回放 `common.json` + `conversation-session-direct-worker-steer.json`，隔离 HOME `.e2e-home-desktop-e2e-20261220033207099-p58672-5f7d8cabe0e7a064`，进程级清除 `ELECTRON_RUN_AS_NODE`，`ZCODE_E2E_MANUAL_REVIEW=1`；UI 改动已在 run `desktop-e2e-20261220032035810-p60592-e142387486ebeb3b` 的 prepare 完整重建 desktop/agent，后续仅改测试资产并复用构建）：最终通过 runId `desktop-e2e-20261220033207099-p58672-5f7d8cabe0e7a064`，exit 0，2 passing（spec reporter 51.1s；summary duration 80137ms；artifact 含 `summary.md`/`summary.json`/`manifest.json`/`test-results.ndjson`/`lifecycle-events.ndjson`/`network-capture/upstream-provider.json`/`runtime-logs` 与 8 张 `direct-worker-steer-{1200,390}-zai-{light,dark}-{zh-CN,en-US}.png`）。实测覆盖：DWS05 受控 `cancellationUnconfirmed`（`Bash`/`toolu_e2e_dws_g_unconfirmed`）在 Worker 行与横幅均展示「正在停止（未确认）」+工具/调用摘要+「可能已产生副作用」+「停止整个 Worker」，草稿保留、重复提交被阻止并提示、无第二条 `steerWorker` ACK、无自动整体停止/无主模型与 Worker 请求；仅显式点击行内「停止整个 Worker」后发送一次真实 strict `stopSubagent`，发送前保持期间行/横幅均展示禁用的「正在停止…」且 Worker F 仍可直达，放行后 ACK accepted、Worker G 退出运行列表、横幅 stale 未确认且隐藏停止按钮、Worker F 仍运行；DWS04/06 `duplicate` 回放首次 `accepted/queued` 清空本次草稿、`noReceiver` 展示并保留草稿、领域 `rejected` 展示 reasonCode 并保留草稿，三条被截断命令 `intercepted=true` 且 Worker/父模型请求不含正文、无自动重试；DWS07 附件与会话引用阻止提交并保留草稿/附件/引用、挂起 `AskUserQuestion` 期间 Composer 隐藏但保留草稿与目标且无可见选择控件/无命令、解答后提交可直达 Worker I 且父模型与 timeline 不含正文。历史失败 artifact 均保留未删除：`desktop-e2e-20261220030051134-p47872-0814643884c58759`（用户报告侧栏收起）、`desktop-e2e-20261220031216701-p51720-e688d51521ca14da`（复现）、`desktop-e2e-20261220032035810-p60592-e142387486ebeb3b`（划词动作不可用）、`desktop-e2e-20261220032550133-p60272-46e908c63e3b5f44`（浮层关闭导致行列表为空）、`desktop-e2e-20261220032921602-p61084-affd7a8b95463b78`（收口误用要求 Stop 控件的 helper）。覆盖矩阵与未覆盖风险已同步更新于 `docs/testing/direct-worker-steer-e2e-coverage-matrix.md`。
  - 门禁（实跑）：`pnpm --filter @zcode/desktop e2e:fixture:check -- --spec .../pending/conversation-session-direct-worker-steer.test.ts` exit 0（仅既有 marker 覆盖 warning）；`pnpm --filter @zcode/desktop typecheck:e2e` exit 0；`pnpm typecheck` exit 0；`pnpm lint` exit 0（0 errors，522 warnings 既有基线）；专项 React Hooks 扫描（临时配置仅 `react/exhaustive-deps` + `react/rules-of-hooks`，`--no-ignore --disable-nested-config`）exit 0：445 条（427 deps + 18 rules-of-hooks）与基线一致，改动/新增 UI 文件改动行 0 条新增诊断；`pnpm architecture:check --changed` exit 0（violations 0 / baseline 0 / new 0）；`git diff --check` exit 0（仅 CRLF 提示）；`node scripts/check-workspace-freshness.mjs` exit 0（相对 origin/main ahead 11 / behind 0）。
  - 未覆盖/风险：C 批 `cancellationUnconfirmed`/`duplicate`/`noReceiver`/`rejected` 为 E2E-only 合成 ACK（真实上行前截断，CLI 不执行、不投递），不等于真实 CLI 投递；真实 CLI 语义由 CLI 回归覆盖，真实 `stopSubagent` 链路为真实命令；只读会话/runtime 离线时 UI 不可直达的真实 E2E 未覆盖（由 CLI/账本回归与代码复核覆盖）；真实手机/远端 `web-remote-replayable` 断线重连与跨工作区/远端切换真实 UI E2E 未验证；无真实模型/真实 Decider 端点联调。pending spec 未转正、Ticket 05 未关闭、未提交/推送。
- 2026-12-21 验收收口（据以上实跑证据，无新增产品改动）：
  - 口径：以 CLI Core/Bootstrap 定向回归覆盖 Decider 0/1 次门控、回落语义、并发与偏好竞态、精准取消确认、静默尾注及前缀稳定；以已通过的 pending Desktop V4 E2E（`desktop-e2e-20261219193617734-p62648-3befe50566494de3`、`desktop-e2e-20261220023549260-p63452-ce732ac7680c1b8c`、`desktop-e2e-20261220033207099-p58672-5f7d8cabe0e7a064`）覆盖直达纠偏、故障对账、取消未确认显式整体停止、受控状态回执与输入边界；Settings 由 `settings-model-collaboration.test.ts` 覆盖（pending）。
  - 保留风险与未验证范围：全部新增 spec 仍在 `manual-review/pending`，需人工评审后另行转正；C 批 `cancellationUnconfirmed`/`duplicate`/`noReceiver`/`rejected` 为 E2E-only 合成 ACK，真实 CLI 语义由 CLI 回归与真实 `stopSubagent` 链路补证；未接入真实手机/远端 `web-remote-replayable` 断线重连、只读/离线 UI E2E 及真实模型/Decider 端点联调。以上不阻塞本票验收勾选，保留为后续高风险回归项。

## Acceptance criteria

- [x] 普通文本提问、明确目标、只读核对与急停触发 **0 次** Decider 请求；歧义输入入口最多 **1 次**，内部多步工具循环 **0 次**；远端决策接口（含 `choice`/`noul` 校准概率）不可用、低置信或超时均安全回落主模型。
- [x] 运行中 1 跳直达纠偏正确走 `CommandInbox` 串行接纳与代次校验；短写入安全落盘后热 Steer，旧代次、无接收端、已收尾与断线重试均无重复执行或误复活。
- [x] **重点验证门禁（长耗时工具精准取消）**：验证开关开/关、支持与不支持取消的工具、取消失败/超时进入结构化未确认等待且仅由用户显式选择整体停止、运行中关闭开关安全收尾；确认子进程/动作彻底结束前绝不并发启动替代动作，无孤儿进程与半截脏写，取消后 Worker 上下文保留。
- [x] 直达纠偏只写 1 行静默尾注到父会话，不额外唤醒主模型且主模型既有请求前缀保持逐字节不变。
- [x] 通过 CLI Core 运行时测试（含假决策端点与并发竞态用例）及 Desktop V4 E2E 验证；`pnpm typecheck`、`pnpm lint` 与 `pnpm architecture:check --changed` 通过。

## Blocked by

- [04 — 动态自由职责 Worker、模型解析链与主/子代理提示词适配](04-dynamic-worker-model-resolution-and-prompts.md)
