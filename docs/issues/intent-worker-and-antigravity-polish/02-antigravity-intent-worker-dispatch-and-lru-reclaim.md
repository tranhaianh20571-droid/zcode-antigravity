# 02 — Antigravity 意图层经 `zcode-host` 派发 Zeno `worker` 与空闲进程 LRU 回收

Status: ready-for-agent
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
