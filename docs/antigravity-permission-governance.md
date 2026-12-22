# Antigravity ACP 权限控制兼容规格（T3）

## 背景与核心边界

Antigravity 经本地 stdio ACP 接入 ZCode，此前未适配 `Guarded` 危险命令单次确认、`Intent` 模式独立实验目录放行与越界意图授权。

采用与 ZCode 统一的安全架构边界（不将 Antigravity 设为底层免拦截，也不依赖每次拉起外部 Hook 进程）：

- 保持 `agy acp` 经本地 stdio 向 ZCode 发起 `session/request_permission`（纯本地内存仲裁，约 1 ms 级延迟）；
- 由 **ZCode Core 复用与原生工具完全同一套判定规则统一裁决**（遵守 `adapters` 不依赖 `core` 的分层边界，通过 `ExternalTurnHost` / `contracts` 契约把裁决结果与策略选项传回 ACP 桥接层）。

## 状态所有者与事件顺序

```mermaid
sequenceDiagram
  autonumber
  participant AGY as Antigravity ACP 进程
  participant BR as acp-interaction-bridge (adapters)
  participant ET as external-turn (core)
  participant PS as ZCode 统一规则 (matchDangerousCommand / ExperimentDir / IntentGrant)
  participant UI as V4InteractionDialogs (收起胶囊 / 队列)

  AGY->>BR: session/request_permission(toolCall, options)
  BR->>ET: host.requestPermission(normalizedRequest)
  ET->>PS: evaluateExternalPermission(mode, governanceMode, experimentDir, intentGrants, request)

  alt 自动放行（如 Native+YOLO / Native+Guarded 普通操作 / Intent 只读或实验目录内）
    PS-->>ET: allow_once (不弹 UI)
    ET-->>BR: decision=allow, persistPolicy=once_only
    BR-->>AGY: selected option = allow_once（绝不回传 allow_always）
  else 命中危险命令（matchDangerousCommand）
    PS-->>ET: ask_user_once (skipHooks=true, hideAlwaysAllow=true)
    ET->>UI: PermissionRequested (optionsPolicy: forbidAlwaysAllow)
    UI-->>ET: allow / deny
    ET-->>BR: decision=allow|deny, persistPolicy=once_only
    BR-->>AGY: allow_once 或 reject_once（绝不回传 allow_always）
  else 需要普通确认或 Intent 越界意图授权
    PS-->>ET: ask (intentGrantEligible?)
    ET->>UI: PermissionRequested（复用 #02 收起胶囊、核对旁路与 T4 排队）
    UI-->>ET: allowIntent / allowOnce / deny
    opt allowIntent
      ET->>PS: 记录当前 turn 有界 IntentGrant
    end
    ET-->>BR: decision=allow|deny, persistPolicy=once_only
    BR-->>AGY: allow_once 或 reject_once（绝不回传 allow_always）
  end
```

## 模式裁决规则

### 1. `Native` 模式

- **`Build`**：沿用既有按工具/路径请求用户确认；批准回传给 ACP 时仍受 `once_only` 约束以防 Antigravity 私自记住永久放行绕过 ZCode。
- **`Guarded`**：
  - 普通文件读写与普通命令：ZCode 内存判定直接放行，向 ACP 回传 `allow_once`（无弹窗）。
  - 命中原生 `matchDangerousCommand` 规则的命令：强制 `user-once` 单次确认：
    - 透传 `optionsPolicy` 隐藏「以后都允许 / 始终允许」按钮；
    - 跳过 `PreToolUse` / `PermissionRequest` Hook 自动代批（禁止 Hook 悄悄放行危险命令）；
    - 用户批准后仅向 Antigravity 回传 `allow_once`，**绝不回传 `allow_always`**，并拒绝持久规则更新。
- **`YOLO`**：ZCode 内存判定直接回传 `allow_once`（除显式 `alwaysAsk` / 项目 `deny`）。

### 2. `Intent` 模式

- Antigravity 是外部单 Agent，不通过 ZCode `Agent` 工具派生 ZCode Worker；在 `Intent` 模式下直接按意图层边界裁决：
  - **自动放行（回传 `allow_once`）**：只读操作，以及写/改/删目标路径经 realpath 校验全部落在独立实验目录 `<dataBaseDir>/.zcode/experiments/<workspace-key>/` 或会话 Gen UI 目录内的操作。
  - **危险命令**：无论是否持有 `IntentGrant`，始终走 `user-once` 单次确认（跳 Hook、禁 `allow_always`）。
  - **越界操作**（写/改/删项目源码、非只读跨界命令）：若未命中当前 turn 有效 `IntentGrant`，走意图确认弹窗；批准 `allowIntent` 后写入本 turn `IntentGrant`，同 turn 后续范围内越界操作直接回传 `allow_once`。

## 系统提示同步（`system-prompt-append.ts`）

- 严格遵循 ZCode 精简英文提示风格，在 `apps/zcode-cli/packages/adapters/src/antigravity/system-prompt-append.ts` 同步当前 `Native`（`Build` / `Guarded` / `YOLO`）与 `Intent`（只读 + 独立实验目录路径 + 越界需用户意图确认）规则。
- 保持 `session/resume` 复用持久化 append 文本、绝不重复拼接。

## 交互复用与已知边界

- Antigravity 发起的 `requestPermission` / `requestUserInput` 完整复用 Ticket 02 的收起胶囊、草稿保留、拆分「收起 / 拒绝」、`optionsPolicy`（隐藏始终允许）与收起态只读核对，并接入 T4 的并发审批排队。
- 受外部 Antigravity ACP 进程本身协议限制，不对其强行接管原生 `steerWorker`、单 Bash `registrationId` 精准取消或 `entryDecider`。

## 验收与回归测试

- `core`（`external-turn` 权限仲裁单测）：覆盖 `Native+Guarded` 普通写自动 `allow_once`、危险命令强制 `user-once` + 跳 Hook + `optionsPolicy` 禁始终允许；`Intent` 下实验目录放行、越界路径走意图确认、`allowIntent` 本 turn 复核放行、危险命令不豁免、turn 结束清空租约。
- `adapters`（`acp-interaction-bridge`、`system-prompt-append` 回归）：验证绝不向 ACP 回传 `allow_always`、正确映射 `allow_once` / `reject_once`、`system-prompt-append` 输出准确且 resume 不重复拼接。
