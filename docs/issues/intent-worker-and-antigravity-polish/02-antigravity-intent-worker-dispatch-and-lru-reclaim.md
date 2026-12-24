# 02 — Antigravity 意图层经 `zcode-host` 派发 Zeno `worker` 与空闲进程 LRU 回收

Status: done
Blocked by: 01

关联 Spec：
- [docs/specs/intent-worker-separation-and-antigravity-orchestration.md](../../specs/intent-worker-separation-and-antigravity-orchestration.md)
- [docs/antigravity-permission-governance.md](../../antigravity-permission-governance.md)

## 1. 目标与范围

在工单 01 确立独立 `worker` 执行层的基础上，打通 **Antigravity 作为 `Intent` 模式意图层** 的完整多模型协同能力，同时兼顾 Prompt 缓存保护与内存占用控制：
1. 在同进程 `zcode-host` Eager MCP 上暴露 4 个固定极简工具（`zcode_worker_dispatch`、`zcode_worker_message`、`zcode_worker_status`、`zcode_list_worker_models`），使 Antigravity 意图层可直接派发 Zeno 原生 API 模型 `worker`；
2. 保持 Antigravity 自带只读子智能体（如 `research`）在 `Intent` 模式下继续可用且受 Zeno Intent 边界保护；
3. 实现后台 Worker 完成后**事件驱动自动唤醒 Antigravity**（零轮询浪费）与**单次去重确认弹窗**；
4. 实现 Antigravity 空闲 `agy.exe` 进程 LRU 回收（`maxWarmProcesses = 3`、`idleTtlMs = 30min`、聚焦保活 1 个、活跃/挂起/有在跑 Worker 时 pinned 绝不回收）。

## 2. 精确修改清单

### A. `zcode-host` Eager MCP Worker 调度工具（`apps/zcode-cli/packages/adapters/src/antigravity/`）
1. **新增模块 `zcode-host-worker-tools.ts`**（遵守单文件行数限制，同步在 `architecture-policy.yaml` 的 Antigravity unmanaged 清单按既有规范登记）：
   - 固定暴露 4 个极简工具（**在 `session/new` 一次性静态注册，绝不随模式切换或模型刷新动态增删 schema，防止击穿云端 Prompt Cache**）：
     - `zcode_list_worker_models`：只读；调用 Zeno 提供的回调返回可用原生 Worker 模型精简列表 `[{ id: "providerId/modelId", name, reasoningLevels, isDefaultWorker }]`，**自动过滤 `antigravity-acp` provider**，体积控制在 ~1–2 KB，绝不把模型列表塞进 `systemPrompt.append`。
     - `zcode_worker_dispatch`：参数 `{ role, role_prompt?, description, prompt, acceptance_criteria?, model?, reasoning_effort? }`；仅在当前会话处于 `Intent` 模式时放行（`Native` 模式下直接返回说明提示）；透传给 Zeno Core 唯一 `subagentPort`，触发同一套本地化 Intent Worker 派发确认弹窗；批准后异步启动 Zeno 原生 `worker`，立即返回 `{ status: "launched", agentId, role, model }`。
     - `zcode_worker_message`：参数 `{ agentId, message, summary? }`；经 Zeno Core `SendMessage` 通道续接已派发 Worker。
     - `zcode_worker_status`：参数 `{ agentId? }`；只读查询指定或全部已派发 Worker 的状态与有界精简汇报（类似 `zcode_handoff_read_history` 设 8 KB 上限防灌爆上下文）。
2. **`zcode-host-mcp-server.ts` & `acp-turn-executor-zcode-host.ts` & `zcode-host-permission-policy.ts`**：
   - 将上述 4 个工具挂入 `zcode-host` server；
   - **去重弹窗策略**：
     - `zcode_list_worker_models`、`zcode_worker_status` 列入已验证只读安全白名单，ACP `session/request_permission` 内存直接 `allow_once`（无弹窗）；
     - `zcode_worker_dispatch`、`zcode_worker_message` 在 ACP 侧直通放行给 `zcode-host`，由 **Zeno Core 自己的 Intent Worker 派发确认弹窗**做唯一一次本地化确认，绝不先弹 MCP 权限框再弹 Worker 派发框；
   - 保持 `builtin-guardrail-hook.ts` 仅拦截 `browser` 子代理，**继续放行 Antigravity 自带 `research` 等子智能体**（其越界写源码仍由 `evaluateExternalPermission` 拒绝）。
3. **事件驱动自动唤醒 Antigravity（`apps/zcode-cli/packages/core/src/runtime/methods/external-turn.ts` & `subagent.ts`）**：
   - 当 Antigravity 意图层通过 `zcode_worker_dispatch` 启动的后台 Zeno Worker 完成时，复用 Zeno 现有的后台子代理完成通知队列，在当前无活跃 turn 时自动唤醒 `AntigravityAcpTurnExecutor` 执行续轮，将 Worker 精简报告（经 `[Subagent hand-back]` 框架与长度上限保护）投递给 Antigravity，避免模型循环调用 `zcode_worker_status` 轮询；
   - 同步更新 `system-prompt-append.ts` 中 `Intent` 模式提示（精简英文）：告知 Antigravity 可用自带只读子代理调研、用 `zcode_worker_dispatch` 派发执行层 Worker 改项目源码、仅当用户明确指定模型时调 `zcode_list_worker_models` 并传 `model`。保持 `session/resume` 复用持久化 append 文本、绝不重复拼接。

### B. Antigravity 空闲 `agy.exe` 进程 LRU 回收（`apps/zcode-cli/packages/adapters/src/antigravity/acp-turn-executor.ts` & `acp-process-manager.ts`）
1. 在 `AntigravityAcpTurnExecutor` 实现可配置的进程池空闲回收器（默认参数，支持测试注入自定义时钟与参数）：
   - `maxWarmProcesses = 3`（超过 3 个存活 `agy.exe` 时按 LRU 回收最久未交互的空闲进程）；
   - `idleTtlMs = 30 * 60 * 1000`（30 分钟空闲定时检查，timer 必须 `.unref()` 防阻止进程退出）；
   - **聚焦保活**：支持宿主标记当前活跃/聚焦的 `sessionId`，至少保活 1 个聚焦会话不因 30 分钟空闲被回收；
   - **Pinned 保护**：处于以下任一状态的会话绝不回收：
     1. 正在执行 ACP turn；
     2. 存在挂起的 `requestPermission` / `requestUserInput` 交互；
     3. 存在该会话派发出去且仍在运行中的 Zeno 后台 Worker；
   - **无损恢复**：仅在已持久化 `acpSessionId` 时执行进程停止；只关闭 `agy.exe` 释放内存，不删任何 SQLite 历史或隔离目录文件；下次向该会话发消息时自动重启 `agy.exe` 并走 `session/resume` 无缝接续，确保前缀字节不变以兼容长 TTL 云端 Prompt Cache。

## 3. 架构约束与验证要求（严禁运行慢速 E2E）

- 遵守 `adapters` 不直接依赖 `core` 的架构分层：经 `@zcode/contracts` 的 `ExternalTurnHost` 契约把 `worker` 调度与模型目录查询能力注入 `AntigravityAcpTurnExecutor`。
- **不要运行任何 Desktop E2E / Playwright / WDIO 测试**。
- 必须补充并运行聚焦单测：
  1. `zcode-host` Worker 工具单测：覆盖 `zcode_list_worker_models` 自动过滤 `antigravity-acp`、只读工具免弹窗、`zcode_worker_dispatch` 在 `Native` 被拒与在 `Intent` 下直通到 Zeno 唯一派发审批并异步启动原生 Worker、完成后事件驱动自动唤醒 Antigravity；
  2. `system-prompt-append` 回归：确认 `Intent` 下引导 `zcode_worker_dispatch`，且 `session/resume` 前缀字节严格不变；
  3. 空闲进程 LRU 回收单测（使用虚拟时钟）：覆盖超过 3 个进程淘汰最旧空闲、30 分钟空闲回收、聚焦会话保活 1 个、活跃 turn / 挂起交互 / 在跑 Worker 处于 pinned 绝不被回收、以及回收后再发消息走 `session/resume` 成功恢复；
  4. 回归 `antigravity-zcode-host-mcp.test.ts`、`antigravity-host-env-guardrails.test.ts`、`antigravity-acp-v4-turn.test.ts`（在 Windows 上加 `--no-file-parallelism --testTimeout=60000`）。
- 运行全部静态门禁并确保通过：
  - `pnpm typecheck`
  - `pnpm --filter "./apps/zcode-cli/packages/*" typecheck`
  - `pnpm lint`
  - `pnpm architecture:check --changed`

## Comments

- 2026-12-24 完成（未提交、未推送，未运行任何 Desktop E2E / Playwright / WDIO）：
  - 实现落点：
    - 契约：`@zcode/contracts` 新增 `ExternalTurnWorkerHost`（`listModels`/`dispatch`/`message`/`status` + 同步 `hasRunningWorkers`）挂到 `ExternalTurnHost.workers`，`ExternalTurnExecutorPort` 增加可选 `setFocusedSession`。Core 实现位于 `core/src/runtime/methods/external-turn-workers.ts`；唤醒 prompt 整形纯函数位于 `core/src/runtime/helpers/external-wake-prompt.ts`（≤ 8192 UTF-8 字节、`[Subagent hand-back]` 框架、XML 单次反转义、码点边界无 U+FFFD），在 `turn.ts` 对 `inputSource === "background_task"` 接入外部续轮输入；`agent.ts` 仅导出既有 `formatSubagentHandback` 复用。
    - `zcode-host`：新增 `adapters/src/antigravity/zcode-host-worker-tools.ts`，4 个工具静态挂载在 `session/new`（tools schema 跨模式/模型/宿主变化逐字节不变）；两个只读工具加入 `ZCODE_HOST_SAFE_TOOL_NAMES` 并在 `acp-interaction-bridge` 内存直接 `allow_once`（不调 `host.requestPermission`），`dispatch`/`message` 经 provenance 严格验证后 ACP 直通 `allow_once`，由 Core 弹唯一 `mode.intent.workerDispatch` 确认卡（`approvalMode: "user-once"`、`optionsPolicy: "no-always-allow"`）。批准后 `subagentPort.launch({ agentType: "worker", alwaysBackground: true })` 并持久化规范 `Agent` tool part 供侧边栏目录/1 跳纠偏直接索引。
    - LRU：`adapters/src/antigravity/acp-process-pool.ts` 提供纯选择函数 `selectIdleReclaimVictims` 与 `AntigravityProcessPoolController`（默认 `maxWarmProcesses=3`、`idleTtlMs=30min`、timer `.unref()`、`close()` 清理、`setFocusedSession` 聚焦保活、turn/挂起交互 `pendingInteractionCount`/在跑 Worker `hasRunningWorkers` pinned、仅在已持久化非 broken `acpSessionId` 时停止 `agy.exe`，回收互斥不计入自身 pinned 避免自锁）；恢复走既有 `session/resume` 原样复用 `existingBinding.systemPromptAppend`。新增源文件已登记 `architecture-policy.yaml` 对应 `antigravity-*` `unmanaged-new-file` 例外。
    - 配套根因修复（票 02 聚焦测试暴露的 HEAD 既有缺陷）：`adapters/src/model/model-execution.ts` `readLimitedResponseText` 在 2xx JSON 响应体超过 `MAX_BUSINESS_ERROR_BODY_CHARS`（64,000 字符）时对 `response.clone()` tee 分支执行 `await reader.cancel()`，在原响应分支未读时与 tee 内部队列永久互等（纯 Node 可复现 `CANCEL HUNG`），导致长报告原生 Worker 卡死不完成、不触发唤醒；改为非阻塞 `void reader.cancel().catch(...)` 让原分支正常排空，附中文根因注释与回归测试。
  - 新增单测（全部通过）：`core/tests/external-turn-workers.test.ts`（9/9）、`adapters/tests/antigravity-process-pool.test.ts`（9/9 虚拟时钟 LRU/TTL/聚焦/pinned/unref/resume 字节一致）、`adapters/tests/antigravity-intent-worker-bridge.test.ts`（9/9 4 工具 schema 固定/2KB/8KB/ACP 去重直通与伪造来源拒绝/提示词/guardrail `research` 放行 `browser` 拒绝）、`bootstrap/tests/antigravity-intent-worker-dispatch.test.ts`（4/4 真实 `createZCodeApp` + `MockAcpAgent` + 真实 `subagentPort` 端到端：唯一确认卡 + ACP 零额外弹窗 + 事件驱动自动唤醒与 8KB 截断、Native 拒与 Intent 拒绝不启动不唤醒、冷重开 `session/resume` append 逐字节一致）；`adapters/tests/model-execution.test.ts` 33/33（含新增 >64KB JSON 不挂起回归）。
  - 工单指定回归（`--no-file-parallelism --testTimeout=60000 --hookTimeout=30000`）：`antigravity-zcode-host-mcp.test.ts`（已更新无插件/无浏览器端口下的静态 tools 列表预期为 handoff + 4 Worker 工具）、`antigravity-host-env-guardrails.test.ts`、`antigravity-acp-v4-turn.test.ts` 共 **20/20 通过**。
  - 扩展回归：bootstrap `antigravity-claude-mem-direct.test.ts` + `antigravity-model-switch-handoff.test.ts` + `antigravity-subagents-steering.test.ts` 共 **24/24 通过**；adapters `antigravity-permission-governance.test.ts` + 两个新测试文件 **25/25 通过**；core `external-permission.test.ts` + `external-turn-workers.test.ts` + `subagent-worker-separation.test.ts` 共 **34/34 通过**。
  - 静态门禁：`pnpm typecheck`、`pnpm --filter "./apps/zcode-cli/packages/*" typecheck`、`pnpm lint`（0 errors，存量 warning 无新增）、`pnpm --dir apps/zcode-cli lint`（0 errors，本次新建源文件 0 error 0 warning）、`pnpm architecture:check --changed`（0 violations）全部通过。
  - 格式说明：`apps/zcode-cli` 全量 `format:check` 在基线即因两个非法 `for await` 测试 fixture（`.prettierignore` 已在根仓排除）解析报错及存量文件与 `oxfmt@0.47.0` 格式漂移失败；本次仅对 8 个全新 TS 文件运行 CLI 自带 `oxfmt@0.47.0 --write` 格式化，避免改写存量无关行。`architecture-policy.yaml` 在 HEAD 即不符合根 `oxfmt --check` 默认输出，按原有 YAML 风格最小修改未全文件重排。
