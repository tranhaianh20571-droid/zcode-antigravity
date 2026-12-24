# Antigravity ACP 权限控制兼容规格（T3）

## 背景与核心边界

Antigravity 经本地 stdio ACP 接入 ZCode，复用与原生工具统一的安全架构边界（不将 Antigravity 设为底层免拦截，也不依赖每次拉起外部 Hook 进程）：

- 保持 `agy acp` 经本地 stdio 向 ZCode 发起 `session/request_permission`（纯本地内存仲裁，约 1 ms 级延迟）；
- 由 **ZCode Core 复用与原生工具完全同一套判定规则统一裁决**（遵守 `adapters` 不依赖 `core` 的分层边界，通过 `ExternalTurnHost` / `contracts` 契约把裁决结果与策略选项传回 ACP 桥接层）。

## 状态所有者与事件顺序

```mermaid
sequenceDiagram
  autonumber
  participant AGY as Antigravity ACP 进程
  participant BR as acp-interaction-bridge (adapters)
  participant ET as external-turn (core)
  participant PS as ZCode 统一规则 (Guarded DangerousCmd / ExperimentDir / Intent Boundary)
  participant UI as V4InteractionDialogs (本地化浮层 / 收起胶囊 / 队列)

  AGY->>BR: session/request_permission(toolCall, options)
  BR->>ET: host.requestPermission(normalizedRequest)
  ET->>PS: evaluateExternalPermission(mode, governanceMode, experimentDir, request)

  alt 自动放行（Native+YOLO / Native+Guarded 普通操作 / Intent 只读或实验目录内）
    PS-->>ET: allow_once (不弹 UI)
    ET-->>BR: decision=allow, persistPolicy=once_only
    BR-->>AGY: selected option = allow_once（绝不回传 allow_always）
  else Intent 本轮首次运行非只读命令
    PS-->>ET: ask_user_once (skipHooks=true, hideAlwaysAllow=true)
    ET->>UI: PermissionRequested (本地化「允许本轮运行命令」，危险命令追加风险提示；批准后本轮其余命令按 Native 同款执行策略裁决，本轮结束收回)
    UI-->>ET: allow_once / deny
    ET-->>BR: decision, persistPolicy=once_only
    BR-->>AGY: allow_once / reject_once
  else Intent 越界（直接修改项目源码、非只读 MCP 等）
    PS-->>ET: deny（外部单 Agent 无执行层 Worker，引导写入实验目录或切回 Native）
    ET-->>BR: decision=deny, persistPolicy=once_only
    BR-->>AGY: reject_once
  else Native+Guarded 命中危险命令（matchDangerousCommand）
    PS-->>ET: ask_user_once (skipHooks=true, hideAlwaysAllow=true)
    ET->>UI: PermissionRequested (optionsPolicy: forbidAlwaysAllow, 本地化危险命令提示)
    UI-->>ET: allow / deny
    ET-->>BR: decision=allow|deny, persistPolicy=once_only
    BR-->>AGY: allow_once 或 reject_once（绝不回传 allow_always）
  else Native+Build 普通确认或项目 ask 规则
    PS-->>ET: ask
    ET->>UI: PermissionRequested（复用 #02 收起胶囊、核对旁路与 T4 排队）
    UI-->>ET: allowOnce / deny
    ET-->>BR: decision=allow|deny, persistPolicy=once_only
    BR-->>AGY: allow_once 或 reject_once（绝不回传 allow_always）
  end
```

## 模式裁决规则

### 1. `Native` 模式（原生单层模式）

- **`Build`**：沿用既有按工具/路径请求用户确认；批准回传给 ACP 时仍受 `once_only` 约束以防 Antigravity 私自记住永久放行绕过 ZCode。
- **`Guarded`**：
  - 普通文件读写与普通命令：ZCode 内存判定直接放行，向 ACP 回传 `allow_once`（无弹窗）。
  - 命中原生 `matchDangerousCommand` 规则的命令：强制 `user-once` 单次确认：
    - 透传 `optionsPolicy` 隐藏「以后都允许 / 始终允许」按钮；
    - 跳过 `PreToolUse` / `PermissionRequest` Hook 自动代批（禁止 Hook 悄悄放行危险命令）；
    - 用户批准后仅向 Antigravity 回传 `allow_once`，**绝不回传 `allow_always`**，并拒绝持久规则更新。
- **`YOLO`**：ZCode 内存判定直接回传 `allow_once`（除显式 `alwaysAsk` / 项目 `deny` / 项目 `ask`），**不再对危险命令强弹单次确认**。

### 2. `Intent` 模式（严格意图层边界 + 经 `zcode-host` 派发原生 Worker）

- Antigravity 本身不作为执行层 Worker 被派发；在 `Intent` 模式下担任严格意图层，可继续使用自带只读子智能体（如 `research`）调研，并通过同进程 `zcode-host` Eager MCP 派发 Zeno 原生 API 模型作为执行层 `worker`（详见 `docs/specs/intent-worker-separation-and-antigravity-orchestration.md`）：
  - **自动放行（回传 `allow_once`）**：只读操作、Antigravity 自带只读子代理调研、`zcode_list_worker_models` / `zcode_worker_status` 只读查询，以及写/改/删目标路径经 realpath 校验全部落在独立实验目录 `<dataBaseDir>/.zcode/experiments/<workspace-key>/` 或会话 Gen UI 目录内的操作。
  - **派发执行层 Worker（唯一一次确认）**：调用 `zcode_worker_dispatch` / `zcode_worker_message` 时在 ACP 侧直通给 `zcode-host`，统一交由 Zeno Core 弹出唯一一次本地化 Intent Worker 派发确认卡（不重复弹 MCP 权限框）；批准后在 Zeno 同进程内异步运行原生模型 `worker`，完成后事件驱动自动唤醒 Antigravity 回传有界精简报告。
  - **非只读命令（每轮首次确认一次）**：与原生主 Agent 一致，本轮首次运行时弹本地化「允许本轮运行命令」浮层（跳过 Hook、无始终允许）；批准后本轮其余命令按执行策略裁决（`YOLO` 放行、`Guarded` 仅危险命令单次确认、`Build` 逐条询问），每次仅向 ACP 回传 `allow_once`；本轮结束或中止即收回（授权由 ZCode 外部 turn 宿主持有，不交给 Antigravity）。
  - **越界操作（直接 `deny` → 回传 `reject_once`）**：尝试直接写/改/删实验/Gen UI 目录之外的项目源码时，直接拒绝并在返回原因中提示：当前处于 `Intent` 意图层，原型请写入独立实验目录，修改项目源码请通过 `zcode_worker_dispatch` 派发执行层 Worker 或切回 `Native` 原生模式。
  - **空闲进程回收**：`AntigravityAcpTurnExecutor` 按 `maxWarmProcesses = 3`、`idleTtlMs = 30min` 与当前聚焦会话保活 1 个策略回收空闲 `agy.exe`（活跃 turn、挂起交互或存在运行中 Worker 时 pinned 绝不回收），恢复时走 `session/resume` 且保持前缀字节不变。

## 系统提示同步（`system-prompt-append.ts`）

- 严格遵循 ZCode 精简英文提示风格，在 `apps/zcode-cli/packages/adapters/src/antigravity/system-prompt-append.ts` 同步当前 `Native`（`Build` / `Guarded` 仅危险命令单次确认 / `YOLO` 全放行）与 `Intent`（严格只读 + 独立实验目录路径 + 不直接改项目源码；改项目源码用 `zcode_worker_dispatch` 派发执行层 Worker 或请用户切回 `Native`；可用自带只读子代理如 `research` 调研；仅当用户点名模型时才调 `zcode_list_worker_models` 并传 `model`；非只读命令每轮首次需用户确认一次；Worker 完成后自动唤醒回传精简报告，不要轮询 `zcode_worker_status`）规则；`system-prompt-append` 绝不嵌入模型列表。
- 保持 `session/resume` 复用持久化 append 文本、绝不重复拼接。

## 交互复用与已知边界

- Antigravity 发起的 `requestPermission` / `requestUserInput` 完整复用 Ticket 02 的收起胶囊、草稿保留、拆分「收起 / 拒绝」、`optionsPolicy`（隐藏始终允许）与收起态只读核对，并接入 T4 的并发审批排队，且权限提示全量本地化。
- 受外部 Antigravity ACP 进程本身协议限制，不对其强行接管原生 `steerWorker`、单 Bash `registrationId` 精准取消或 `entryDecider`。

## 验收与回归测试

- `core`（`external-turn` / `external-permission` 权限仲裁单测）：覆盖 `Native+Guarded` 普通写自动 `allow_once`、危险命令强制 `user-once` + 跳 Hook + `optionsPolicy` 禁始终允许；`Native+YOLO` 危险命令自动放行（不再强弹）；`Intent` 下实验目录/Gen UI 放行、非只读命令每轮首次确认一次、批准后按执行策略、轮末收回、越界项目写改直接 `deny`。
- `adapters`（`acp-interaction-bridge`、`system-prompt-append` 回归）：验证绝不向 ACP 回传 `allow_always`、正确映射 `allow_once` / `reject_once`、`system-prompt-append` 输出准确且 resume 不重复拼接。
