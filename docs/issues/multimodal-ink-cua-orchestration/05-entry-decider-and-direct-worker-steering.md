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

## Progress

- 2026-12-19 Pass 5A-1（CLI/协议）：`steerWorker` V4 命令、CommandInbox 串行接纳与 commandId 去重、`accepted`/`staleGeneration`/`noReceiver`/`completed`/`duplicate` 结果、与 SendMessage 同一 messageSink 投递（`user_direct_steer` 呈现）、父会话静默尾注（下一次用户 turn 以 task_status 原文持久化一次）、Worker 提示词区分 `coordinator_steer` 与 `user_direct_steer`。
  - 复验修正：① 主代理 SendMessage 给 parked 子代理开新一轮时原为 `coordinator_input`，实现把缺省值改成了 `coordinator_steer`，已改为只透传显式 `user_direct_steer`；② handler 原先逐字段精确比较 `workspacePath`，Windows 路径书写差异会误拒，改为仅远端链路按身份 key 与 `remoteSessionId` 校验并补测试；③ Ticket 02/03 使 `interaction-broker.ts` 超过 CLI max-lines（`pnpm --dir apps/zcode-cli lint` 1 error），已把 ExitPlanMode 审批问答归一原样拆到 `plan-approval-answer.ts` 并登记架构例外。
  - 验证：core 相关 9 个测试文件 194 通过；bootstrap 相关 350 个中仅已知 Windows 集成终端 shell 用例失败；根 `pnpm typecheck`、`pnpm lint`（0 error）、`pnpm architecture:check --changed`（0 violations）、CLI lint（0 error）通过。
- 待做：5A-2 Decider 适配器与门控；5A-3 长耗时工具精准取消；5B Settings/UI 与 Desktop E2E。

## Acceptance criteria

- [ ] 普通文本提问、明确目标、只读核对与急停触发 **0 次** Decider 请求；歧义输入入口最多 **1 次**，内部多步工具循环 **0 次**；远端决策接口（含 `choice`/`noul` 校准概率）不可用、低置信或超时均安全回落主模型。
- [ ] 运行中 1 跳直达纠偏正确走 `CommandInbox` 串行接纳与代次校验；短写入安全落盘后热 Steer，旧代次、无接收端、已收尾与断线重试均无重复执行或误复活。
- [ ] **重点验证门禁（长耗时工具精准取消）**：验证开关开/关、支持与不支持取消的工具、取消失败/超时转整体停止、运行中关闭开关安全收尾；确认子进程/动作彻底结束前绝不并发启动替代动作，无孤儿进程与半截脏写，取消后 Worker 上下文保留。
- [ ] 直达纠偏只写 1 行静默尾注到父会话，不额外唤醒主模型且主模型既有请求前缀保持逐字节不变。
- [ ] 通过 CLI Core 运行时测试（含假决策端点与并发竞态用例）及 Desktop V4 E2E 验证；`pnpm typecheck`、`pnpm lint` 与 `pnpm architecture:check --changed` 通过。

## Blocked by

- [04 — 动态自由职责 Worker、模型解析链与主/子代理提示词适配](04-dynamic-worker-model-resolution-and-prompts.md)
