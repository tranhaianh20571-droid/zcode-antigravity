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
  participant PS as ZCode 统一规则 (Guarded DangerousCmd / DocEditWhitelist / GenUi / Intent Boundary)
  participant UI as V4InteractionDialogs (本地化浮层 / 收起胶囊 / 队列)

  AGY->>BR: session/request_permission(toolCall, options)
  BR->>ET: host.requestPermission(normalizedRequest)
  ET->>PS: evaluateExternalPermission(mode, governanceMode, genUiDir, approvedDocPaths, request)

  alt 自动放行（Native+YOLO / Native+Guarded 普通操作 / Intent 只读、Gen UI 或本轮已批文档路径）
    PS-->>ET: allow_once (不弹 UI)
    ET-->>BR: decision=allow, persistPolicy=once_only
    BR-->>AGY: selected option = allow_once（绝不回传 allow_always）
  else Intent 本轮首次运行非只读命令
    PS-->>ET: ask_user_once (skipHooks=true, optionsPolicy=command-run-turn-allow)
    ET->>UI: PermissionRequested (本地化「允许本轮运行命令」，卡面为用途+单行风险/原因+默认换行命令，策略/路径/片段收进标题旁 ?；三选项「只允许这一条 / 允许本轮运行命令 / 拒绝」)
    UI-->>ET: allowOnce（仅本条） / allowTurn（本轮，grantTurnCommandRun） / deny
    ET-->>BR: decision, persistPolicy=once_only
    BR-->>AGY: allow_once / reject_once（绝不回传 allow_always）
  else Intent 越界（未批先写文档引导走 zcode_request_doc_edit；直接改代码/HTML/配置引导派 Worker）
    PS-->>ET: deny（docEditApprovalRequired 或 directProjectMutationDenied）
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
  - **自动放行（回传 `allow_once`）**：只读操作、Antigravity 自带只读子代理调研、`zcode_list_worker_models` / `zcode_worker_status` 只读查询、写/改/删目标路径经 realpath 校验全部落在会话 Gen UI 目录内的操作，以及写/改目标路径命中本轮「文档修改总卡」已批准精确路径集合（`intentApprovedDocPaths`，仍复核 `workspaceRoot` 内 `realpath` + `.md`/`.mdx`/`.txt`/`.mmd`/`.mermaid`）的操作（外部实验区已正式移除，详见 [docs/specs/intent-doc-edit-gate-and-remove-experiments.md](specs/intent-doc-edit-gate-and-remove-experiments.md)）。
  - **仓库纯文档修改总卡（`zcode_request_doc_edit`）**：静态注册在 `zcode-host` Eager MCP（保护 Prompt Cache），经 `classifyAntigravityZcodeHostPermission` 严格 provenance 校验后在 ACP 侧直通 `allow_once`（不弹二次 MCP 权限框），统一交由 Zeno Core 预检并弹出唯一一张本地化文档修改总卡（`optionsPolicy: "doc-edit-batch"`，无 `allowTurn`，支持勾选部分批准）。获批的 `delete` 项由 Core 直接物理删除；获批的 `create`/`modify` 项累加记入 `intentApprovedDocPaths`，随后 `agy` 写/改清单内文档时 Zeno 放行且 ACP 仅回传 `allow_once`（绝不回传 `allow_always`），轮末/中止/切模式清零。
  - **派发执行层 Worker（合并确认卡 + 本轮派发授权兜底）**：调用 `zcode_worker_dispatch` / `zcode_worker_message` 时在 ACP 侧直通给 `zcode-host`（ACP 侧不重复弹 MCP 权限框），统一交由 Zeno Core 弹出本地化 Intent Worker 派发确认卡；批准后在 Zeno 同进程内异步运行原生模型 `worker`，完成后事件驱动自动唤醒 Antigravity 回传有界精简报告。
    - **批量合并确认（方案 A 主路径）**：`zcode_worker_dispatch` 支持单次传 `workers: [...]`（1–16 项，与顶层单条 `role`/`description`/`prompt` 二选一，工具总数仍固定 4 个且 schema 静态不变）。Core `dispatchBatch` 弹卡前对全部条目做同源模型/`antigravity-acp` 预检（任一非法直接返回 `invalid_request`，零弹窗零启动），通过后只弹**一张**携带 `workerDispatch.items` 的合并确认卡，逐项展示角色、实际模型与指令；用户点「批准全部派发（{count} 个）」后 Core 用 `Promise.allSettled` 真正并行启动全部 Worker，每个 Worker 独立 `parentToolCallId` 并落独立 `Agent` part。
    - **「批准并允许本轮后续派发」单轮内存兜底**：`mode.intent.workerDispatch` 确认卡在 v4 下提供 `allowOnce` / `allowTurn`（批准并允许本轮后续派发）/ `deny` 三项。`allowTurn` 经 broker 返回 `grantTurnWorkerDispatch: true`（wire `response` 不含 `permissionUpdates`，绝不写项目规则），由 Core 在 `runtime.intentWorkerDispatchAuthorized` 内存布尔记录授权（`grantRuntimeIntentWorkerDispatch`）。本轮内后续串行多次 `zcode_worker_dispatch` 或原生 `Agent(subagent_type="worker")` 派发在未命中项目 `deny`/`ask` 且 `runtimeScope !== "subagent"` 时由 `PermissionService` 直接放行（`ruleId: "mode.intent.workerDispatchTurnAuthorized"`，不再弹窗）。授权在 turn 结束 / 中止 / 异常 / Native↔Intent 切换时随 `clearRuntimeIntentCommandRun` 同步清零，绝不跨轮、绝不落盘、绝不传给子代理；项目显式 `deny`/`ask` 规则始终优先。v3 legacy 客户端通过 `toLegacyPermissionOptionsPolicy` 降级为 `no-always-allow`（只显示允许一次 / 拒绝）。
  - **`zcode-host` provenance 与 `agy.exe` v1.6.3 实机线包**：真实 `session/request_permission` 的 `toolCall.name` 为 `mcp_zcode-host_<tool>`、`kind` 为 `other`、`title` 为 `Run mcp_zcode-host_<tool>`（可不带 `?`）。`zcode-host-permission-policy` 的 direct 分支接受裸工具名或精确的 `mcp_zcode-host_<tool>` 作为显式 `name`/`toolName`，只从协议层 `record` / `toolCall` 读取显式工具名（绝不把工具业务参数 `rawInput.name` 当工具身份）；伪造 `name`、伪造 `mcpServer`、`CommandLine` 继续 fail-closed，只有 `verified` 的 `zcode-host` 静态受管工具（Worker 工具、Gen UI 预检工具与 `zcode_request_doc_edit`）进入对应直通路径。
  - **非只读命令（弹「允许本轮运行命令」浮层，三选项区分单条与整轮）**：本轮未获整轮命令授权时运行非只读命令，弹本地化「允许本轮运行命令」浮层（跳过 Hook、无持久化「始终允许」）：
    - **三个选项（v4 `optionsPolicy: "command-run-turn-allow"`，顺序固定）**：① `allowOnce`「只允许这一条」（第一项、默认选中，只放行当前这一条，不授予整轮，下一条非只读命令重新询问）；② `allowTurn`（`optionId: "allowTurn"`，wire `kind: "allowAlways"`）「允许本轮运行命令」（第二项，授予本轮运行命令授权，本轮后续非只读命令按执行策略裁决：`YOLO` 放行、`Guarded` 仅危险命令单次确认、`Build` 逐条询问）；③ `deny`「拒绝」。底部策略说明只描述「允许本轮运行命令」这一项的效果。
    - **跨授权不串权**：broker 仅当请求 `optionsPolicy === "command-run-turn-allow"` 且精确命中 `allowTurn` 时返回 `grantTurnCommandRun: true`（不含任何 `permissionUpdates` / `sessionPermissionUpdates`），Core 收到 `result.grantTurnCommandRun === true`（`allow`）后才写 `intentCommandRunAuthorized`；Worker 派发授权只认 `grantTurnWorkerDispatch`，点允许命令绝不放开 Worker 派发，反之亦然。v3 legacy 客户端经 `toLegacyPermissionOptionsPolicy` 降级为 `no-always-allow`（只有允许一次/拒绝，且允许一次不授予整轮）。
    - **收回与边界**：每次向 ACP 仅回传 `allow_once`（绝不回传 `allow_always`）；本轮结束、中止、异常或切换模式即收回（授权由 ZCode `execution-state` 内存布尔持有，不交给 Antigravity、不传给子代理）。
  - **用途说明与「模型说明」标注**：`intentCommandRun.description` 优先取 `rawInput.description`；无 `description` 时取 `rawInput.toolSummary`（已用真实会话库确认 `run_command` 的 `rawInput` 携带 `toolSummary`，如 `"Verify workspace files after README"`），并在 `descriptionSource: "tool_summary"` 标记来源；若 `request_permission` 的 `rawInput` 未带 `toolSummary`，ACP 桥按 `toolCallId` 从 `tool_call` / `tool_call_update` 缓存的 `rawInput` 补齐。`descriptionSource === "tool_summary"` 时界面在用途上方标明「模型说明」。
  - **越界操作（直接 `deny` → 回传 `reject_once`）**：尝试未批先写/改仓库纯文档（`.md`/`.mdx`/`.txt`/`.mmd`/`.mermaid`）时返回 `mode.intent.docEditApprovalRequired`，提示先调用 `zcode_request_doc_edit` 提交总卡；尝试直接写/改/删会话 Gen UI 与已批文档之外的项目源码/HTML/配置时，直接拒绝（`mode.intent.directProjectMutationDenied`）并提示通过 `zcode_worker_dispatch` 派发执行层 Worker 或切回 `Native` 原生模式。
  - **空闲进程回收**：`AntigravityAcpTurnExecutor` 按 `maxWarmProcesses = 3`、`idleTtlMs = 30min` 与当前聚焦会话保活 1 个策略回收空闲 `agy.exe`（活跃 turn、挂起交互或存在运行中 Worker 时 pinned 绝不回收），恢复时走 `session/resume` 且保持前缀字节不变。

## 命令解释器声明与 PowerShell 权限判定（2026-12-24 安全修复）

### 1. 执行器声明 `commandShell`（唯一事实源）

- **根因**：Zeno 自身会话的 shell（`runtime.getSessionShellSelection().dialect`）不是 Antigravity `agy.exe` 执行 `run_command` 所用的 shell。agy 在 Windows 上用 PowerShell（二进制内嵌 `powershell.exe`/`pwsh.exe` 与 `command.powerShellStatements` 等符号，默认解析 PowerShell），在 macOS / Linux 上用 POSIX shell（二进制内嵌 `/bin/zsh`、`/bin/bash`）。用 bash 解析器判定 PowerShell 命令时，`\;` 被当成转义分号，而 PowerShell 中 `\` 是普通字符、`;` 分隔两条语句，导致 `ls .\; Remove-Item -Recurse -Force src` 被判 `readOnly=true` 免确认直接执行。
- **契约**：`ExternalTurnPermissionRequest` 新增可选 `commandShell?: "powershell" | "posix"`，由外部执行器适配器声明实际 shell。`acp-interaction-bridge.ts` 调 `host.requestPermission` 时按平台设置：`win32` → `"powershell"`，其它（macOS/Linux）→ `"posix"`（支持注入 `platform` 便于跨平台测试）。
- **优先级**：`evaluateExternalPermission` 在 `commandShell` 存在时**只按它**做只读与危险判定（`"powershell"` → PowerShell 专用解析器；`"posix"` → POSIX/bash 解析器），**绝不回退到 Zeno 会话 `bashDialect` 或 bash 解析器解析 PowerShell**。仅当 `commandShell` 缺省（旧调用方/测试）时才沿用 `bashDialect` 兜底。

### 2. PowerShell 只读判定（纯函数、零子进程、单次解析同源给出 `confirmReason`）

- **实现位置**：`core/src/tool/handlers/powershell/` 下独立纯函数模块（tokenizer + read-only 语义 + dangerous 规则共享同一词法切分，不拉起任何 `powershell` 进程）；外部命令统一从该模块导出 `analyzePowerShellCommand` / `isPowerShellReadOnlyCommand` / `matchPowerShellDangerousCommand`（`matchDangerousCommand(command, "powershell")` 亦路由至此）。原则：**认不出的一律非只读（fail-closed）**。
- **词法与语句边界**：`\` 是普通字符（词内字符，不作转义）；`;` 与换行（`\r`/`\n`）分隔语句，`|` 是管道分隔符。空语句忽略，但至少需有一条非空语句。
- **单/双引号与禁用字符**：单引号字符串 `'...'`（`''` 为字面单引号）内按字面量处理；此外**任何位置（含双引号 `"..."` 内）**出现反引号 `` ` ``、`$`、`{`、`}`、`[`、`]`、`&`、`<`、`>`、`@`、`#`、`::`、`--%` 任一即非只读（其中 `>` 重定向归入 `write` 原因，`{`/`}`/`[`/`]` 等脚本或成员构造归入 `script`/`unsupported_syntax`）。未闭合引号、超长（>10,000 字符）一律非只读。
- **注释、多行字符串与停止解析（决定危险扫描能看到哪些语句）**：`#` 和 `<#` 只在**词首**开始行注释 / 块注释（`#>` 结束），词内的 `#`（如 `C#`、`a#b`）是普通字符；here-string（`@'…'@` / `@"…"@`，开头标记后换行、结束标记在行首）整体是一个参数值，内部引号不与后续语句配对；`--%` 只作为独立参数时生效，作用到下一个换行**或 `|`** 为止。这些写法仍一律判非只读，规则只保证不会因为它们丢掉后续语句。
- **Unicode 弯引号与长短横线**：原始字符串**任何位置**（包括单引号内）出现 U+2013–U+2015（`–`、`—`、`―`）或 U+2018–U+201F（弯单/双引号等）即非只读——PowerShell 会把它们当引号或参数前缀。中文路径与常规汉字不在上述码点区间，正常通过。
- **括号规则**：`(...)` 只允许包一个本身只读的管道（如 `(Get-Location)`、`Get-ChildItem -Path (Get-Location)`），括号内不得含 `;` 多语句；右括号 `)` 后（允许空白）不得接 `.` 成员访问或方法调用（如 `(Get-Item src).Delete()` 必为非只读）。括号不配对/嵌套子管道非只读也一律非只读。
- **cmdlet 白名单（含别名，大小写不敏感）**：
  - `Get-ChildItem`（`gci`/`ls`/`dir`）、`Get-Content`（`gc`/`cat`/`type`）、`Get-Item`（`gi`）、`Get-Location`（`gl`/`pwd`）、`Get-Date`、`Test-Path`、`Resolve-Path`、`Select-String`（`sls`）、`Select-Object`（`select`）、`Sort-Object`（`sort`）、`Measure-Object`（`measure`）、`Format-Table`（`ft`）、`Format-List`（`fl`）、`Out-String`、`Write-Output`（`echo`/`write`）。
  - `Where-Object`（`where`/`?`）：**仅属性比较写法**放行（参数非空且含比较运算符如 `-eq`/`-like`/`-gt` 等或显式 `-Property`，脚本块因 `{`/`}` 全局禁用天然非只读）。
  - **不放行** `ForEach-Object` / `%`（如 `gci | % Delete` 会删文件，原因标 `script`）、`Set-Location`/`cd` 等改目录命令，以及一切不在白名单内的 cmdlet。
- **外部程序（`git`、`rg`、`node -v` 等）**：必须是裸程序名（不含 `\`/`/` 路径分隔符、非 `.ps1`/`.psm1`/`.bat`/`.cmd` 脚本，`.exe` 后缀归一），按 PowerShell 规则分词得到 `argv` 后复用现有 argv 级只读策略 `evaluateBashReadonlyPolicy` 与 `hasKnownBashWriteOption`，`git` 额外执行 `isGitRuntimeContextUnsafe` 运行环境检查；拒绝未识别的子命令/写入选项（如 `git push`）。

### 3. PowerShell 危险命令规则（Guarded 只确认命中项）

- `matchPowerShellDangerousCommand` 复用同一 tokenizer 按语句/管道/调用边界扫描各段命令（单引号内 `;` 不切分；`dynamic` 词保守标记）：
  - **`Remove-Item` 及别名** `rm`/`ri`/`del`/`erase`/`rd`/`rmdir`（大小写不敏感）：满足任一条件即命中 `safety.bash.remove-critical-path`——带递归开关（`-r`、`-re`、`-rec` 等 `-Recurse` 合法前缀缩写，支持单/双短横线，显式 `:$false` 除外；并兼容模型常见的 `rm -rf`/`-fr` 写法）、多目标（操作数 ≥2 或非引号逗号 `,` 数组）、目标含未加引号通配符（`*`/`?`/`[`）、或**接收管道输入**（位于 `|` 之后的非首段）。**单个明确目标且无递归/通配/管道的删除（如 `Remove-Item foo.txt`）不命中**，口径对齐 `guarded/command.ts` 的 `rm` 规则。
  - **`robocopy`**：复用 `matchRobocopyDelete`（`/MIR`、`/PURGE` 且非 `/L` 列表模式、两个及以上路径，命中 `safety.bash.robocopy-delete`）。
  - **`git`**：复用 `matchGit(args)` 破坏性操作规则（`git reset --hard` 等，命中 `safety.bash.*`）。
  - `ruleId` 沿用 `safety.bash.*` 前缀，`start`/`end` 取自词法 token 真实偏移；语法不完整且无已命中项时返回 `unsupported`，不误报也不因局部异常漏放已识别片段。
- **Guarded 行为**：`Guarded` 下仅命中上述危险规则的命令返回 `ask`（`reasonCode: "dangerousCommand"`、`optionsPolicy: "no-always-allow"`、`user-once`），未命中普通命令仍自动放行；`Intent` 下绕过样例（如 `ls .\; Remove-Item -Recurse -Force src`）非只读 → 返回 `mode.intent.commandRun` 的 `ask`。

### 4. 原生 Bash 方言同源隐患核查与 fail-closed 收紧

- **核查结论**：原生 Bash 权限入口 `resolveBashPermissionCapability`（`bash.ts`）在 `bashShellSelection.dialect === "cmd" | "legacy-shell"` 时已经走 `isCmdShellReadOnlyCommand`（严格字符白名单拒绝 `&`、`|`、`>`、`%` 等且要求可信 `System32\cmd.exe`），正常初始化的 cmd 会话权限链路不会因 bash 解析结果放行 `dir .\& del /q important.txt`；但导出辅助函数 `isBashInputReadOnly` 原先不分 `context` 方言（无 context 时按 bash 会误判只读）。
- **仍存在的缺口已按 fail-closed 修复**：① `bashShellSelection` 未初始化（`undefined`）时在 Windows 权限入口原路径会退回 POSIX `isRuntimeReadOnlyBashCommand` 判 `readOnly=true`，而执行层 `bash-shell-provider.ts` 在无 Git Bash 时会回落 ComSpec `cmd.exe`——Windows 下权限入口 `resolveBashPermissionCapability` 对缺失 `bashShellSelection` 一律不授予 `readOnly`；② `isBashInputReadOnly` / `isBashInputConcurrencySafe` 增加可选 `context` 参数，当 `context.bashShellSelection.dialect` 为 `cmd`/`legacy-shell` 时改走 CMD 只读判定（不传 `context` 时保持原 POSIX 辅助函数语义），绝不把 bash 解析结果用于 `cmd` 方言。`bash-command-permission-policy.ts` 的 allow 规则对 `cmd`/`legacy-shell` 已强制 `allowParsedRules = false`（`evaluateBashRules` 在 `safe=false` 时仅匹配完整命令原文），无通配放行风险。

## 命令上报闭环（强制 agy 请示 Zeno）与跨模型体验一致口径（2026-12-24）

### 1. 根因：agy `default` 模式按自身 `settings.json` 自审，未配置 `ask` 时绕过 Zeno

- **实机证据**：同一 Intent + YOLO 会话中，Antigravity（`run_command`）执行 `Get-ChildItem ...` 与 `ls .\; Remove-Item -Recurse -Force .\__zcode_never_exists__` 均在 PowerShell 直接执行（后者真实调用了 `Remove-Item`），Zeno 侧没有任何 `PermissionRequested` 或 broker 请求；而切到原生模型后经 Zeno 内置 Bash 工具每次都过 Zeno 权限层。
- **原因**：`agy acp` `session/new` 默认 `currentModeId: "default"`（`"Ask before edits and commands, per your permission settings."`）。agy 只在**它自己的权限配置要求询问**时才向 ACP client 发 `session/request_permission`；若未命中 `ask` 规则，它按内置 autoReview 自行批准直接执行。Zeno 此前在 `profile-settings.ts` 只强制写入 `permissions.deny`（`execute_url(*)`、`download_url(*)`），没有 `ask` 规则，导致 Zeno 的 `commandShell`、PowerShell 分类器和三选项确认卡根本未被触发。

### 2. Zeno 强制 `permissions.ask` 规则（`profile-settings.ts`）

- **强制规则集**：`ANTIGRAVITY_PROFILE_PERMISSION_ASK_RULES = ["command(*)"]`（与 `ANTIGRAVITY_PROFILE_PERMISSION_DENY_RULES` 并列）。`ensureAntigravityProfileSettings` 与 `sanitizeAntigravityProfileSettings` 统一经 `enforceAntigravityProfilePermissionRules` 同时幂等补齐 `permissions.deny` 与 `permissions.ask`：
  - 保留已有 `ask` / `deny` / `allow` 数组成员及其它 `permissions` 子键、无关顶层键；数组去重（不重复追加 `"command(*)"`）；继续剥离 secret-like 字段，原子写入 `<profileDir>/settings.json`。
  - **读取位置已实机核对**：`buildAntigravityAcpArgs` 传 `--gemini-dir <profileDir> --app-data-dir antigravity-acp`，agy 从 `<gemini-dir>/settings.json`（即 `resolveAntigravityProfileSettingsPath` 写入的路径）读取 `permissions`；`<profileDir>/antigravity-acp/settings.json` 不是该权限文件。
- **写入时机**：`acp-turn-executor.ts` 的 `#ensureProcess` 在拉起新 `agy.exe` 前调用 `#prepareProfileEnvironment` → `ensureAntigravityProfileSettings`，保证进程启动即带上 `ask` 规则；运行中的 warm 进程不在轮次中途改写其权限快照（避免 mid-turn TOCTOU）。

### 3. 上报后的协议映射与 Zeno 唯一裁决（实机探针验证）

- **agy 实机行为（已用真实 `agy.exe acp` 探针验证）**：带 `"ask": ["command(*)"]` 时，每条 `run_command`（含复合命令 `ls .\; Remove-Item ...`，不拆分漏报）都单独发 `session/request_permission`；载荷 `toolCall.name = "run_command"`、`kind = "execute"`、`title` 为命令原文（如 `"Get-Location"`），`rawInput` 含 `CommandLine`、`WaitMsBeforeAsync`、`toolSummary`；`options` 为 `{optionId:"allow", kind:"allow_once", name:"Allow"}` 与 `{optionId:"deny", kind:"reject_once", name:"Deny"}`。即使上一轮/上一条回过 `allow_once`（`optionId: "allow"`），下一条命令仍会再次请示。
- **桥接 `toolName`（`acp-interaction-bridge.ts`）**：传给 `host.requestPermission` 的 `toolName` **优先取显式 `toolCall.name`**（`run_command`），缺省才回退 `title`；绝不把 `title`（命令原文）误当工具名。`commandShell` 仍按平台声明（win32=`powershell`，其它=`posix`），`toolSummary` 透传与缓存补齐规则不变。
- **Broker 与事件 `toolName`（`external-turn.ts`）**：`PermissionBrokerRequest.toolName` 与 `PermissionRequested` 事件的 `toolName` 统一使用 `resolveExternalZCodeToolName` 映射后的 `zcodeToolName`（命令为 `"Bash"`），`input` 使用归一化后的 `{ command }`——与原生 Bash 权限请求的工具身份和入参形状完全一致，UI 在 Intent 三选项卡与普通 Build/Guarded 命令确认块都走原生同一渲染路径。
- **ACP 回应**：Zeno 判 `allow`（含只读免审、本轮已授权后的 YOLO 放行、用户点「只允许这一条」或「允许本轮运行命令」）时，桥接回 `optionId` 对应真实 `allow_once` 选项（实机为 `"allow"`）；Zeno 判 `deny` 时回真实 `reject_once`（实机为 `"deny"`）。**绝不回传 `allow_always`**；本轮命令授权只存 Zeno `runtime` 内存布尔（`intentCommandRunAuthorized`），轮末/中止/切模式清零。

### 4. 「两个模型体验一致」的产品定义与验收口径

- **一致的是“风险语义与授权体验”，不是把 PowerShell 命令硬塞给 Git Bash**：
  - 原生 Zeno `Bash` 工具在 Windows 固定用 **Git Bash（POSIX）** 执行，按 bash 语法做只读/危险判定；
  - Antigravity `run_command` 在 Windows 固定用 **PowerShell** 执行，按 PowerShell 语法做只读/危险判定（`commandShell: "powershell"`）。
  - 例：`ls .\; Remove-Item -Recurse -Force .\x` 在 PowerShell 里 `;` 分语句、第二条是删除（**非只读，应弹窗**）；在 Git Bash 里 `\;` 是转义分号，`Remove-Item ...` 只是 `ls` 的参数（只执行 `ls` 且报参数错误，**不触发删除**，bash 判只读不弹窗符合真实执行事实）。bash 中对应的拼接删除 `ls ./; rm -rf ./x` 同样判 `readOnly:false`（`kind: "delete"`）并弹窗。
- **统一验收标准（Intent 模式，Antigravity 与原生模型表现一致）**：
  - **只读命令不弹窗**：各自用本 shell 的只读列目录/状态命令（Antigravity 侧 `Get-ChildItem ...`、`git status`；原生侧 `ls -la`、`git status`），两边都直接执行、零权限弹窗。
  - **非只读/删除命令弹同一个三选项卡**：各自用本 shell 的删除/写入命令（Antigravity 侧 `ls .\; Remove-Item -Recurse -Force ...` 或 `Remove-Item ...`；原生侧 `ls ./; rm -rf ...`），两边都弹「允许本轮运行命令」，卡面简洁显示用途（含「模型说明」标注）+ 单行风险或原因 + 命令块（其余说明收进标题旁 `?`），提供「只允许这一条 / 允许本轮运行命令 / 拒绝」，且卡片限高、可滚动回看顶部。
  - **本轮授权语义一致**：点「只允许这一条」只放行本条，下一条非只读命令仍弹；点「允许本轮运行命令」后本轮后续非只读命令按执行策略（YOLO 免弹、Guarded 仅危险确认、Build 逐条问）不再重复弹；下一轮重新确认。

## 系统提示同步（`system-prompt-append.ts`）

- 严格遵循 ZCode 精简英文提示风格，在 `apps/zcode-cli/packages/adapters/src/antigravity/system-prompt-append.ts` 同步当前 `Native`（`Build` / `Guarded` 仅危险命令单次确认 / `YOLO` 全放行）与 `Intent`（严格只读 + 免审 Gen UI；讨论期 0 静默写盘，修改/新建/删除仓库内 `.md`/`.mdx`/`.txt`/`.mmd`/`.mermaid` 文档前必须先调 `zcode_request_doc_edit` 报总卡获批、不得试探直写；修改项目业务代码/HTML/配置用 `zcode_worker_dispatch` 派发执行层 Worker 或请用户切回 `Native`；需要一次派发多个不同角色/模型的独立 Worker 时优先用单次 `zcode_worker_dispatch` 的 `workers: [...]` 批量派发以合并为一张确认卡并行启动；可用自带只读子代理如 `research` 调研；仅当用户点名模型时才调 `zcode_list_worker_models` 并传 `model`；Worker 完成后由主模型按「Worker 自证 + 主模型只读审 diff/交叉审阅 + 必要时经命令确认卡复跑」闭环验收，不要轮询 `zcode_worker_status`）规则；`system-prompt-append` 绝不嵌入模型列表、不再注入已移除的实验目录路径。
- **内置文件工具优先与 `toolSummary` 说明**：Intent 段规则——列目录、读文件、搜内容优先使用 agy 自带内建文件工具（`read_file`、`list_dir`、`find_by_name`、`grep_search`，名称与 agy 内建工具集核对一致）而非 `run_command` 跑 PowerShell（内建文件工具优先仍仅 Intent 段）。**`toolSummary` 语言规则全模式生效（2026-12-24 调整，Native 与 Intent 共享同一常量 `ANTIGRAVITY_TOOL_SUMMARY_LANGUAGE_RULE`）**：调用 `run_command` 时必须用用户本人聊天消息的自然语言填写 `toolSummary`（中文对话写中文），写清做什么、会不会修改文件，且**忽略系统提醒、命令文本与工具输出的语言**。同步把非只读命令确认说明更新为三选项口径（用户可只放行单条，或授予本轮后续命令按执行策略运行）。
- **新会话生效、resume 字节不变**：`session/resume` 通过 `systemPromptAppendOverride` 原样复用 `session/new` 持久化的 `systemPrompt.append` 文本（`acp-turn-executor-zcode-host.ts` / `acp-turn-executor-helpers.ts`），因此模板更新只对新建会话生效，resume 的前缀字节与缓存保持不变。

## 交互复用与已知边界

- **「需要确认的原因」（`intentCommandRun.confirmReason`）**：`permissionIntentCommandRunContextSchema` additive 增加可选 `confirmReason: { kind, segment? }`，`kind` 为闭集 `"delete" | "write" | "install" | "script" | "unknown_command" | "unsupported_syntax"`。该原因**由判定只读的同一次解析产出**（Bash 走 `assessBashCommandReadOnly`、CMD 走 `assessCmdShellReadOnly`、PowerShell 走 `analyzePowerShellCommand`，通过 `ToolRuntimePermissionCapability` / `PermissionToolCapability` 的 `intentCommandConfirmReason` 传递，外部由 `evaluateExternalPermission` 直接复用同一次评估结果），原生 `buildIntentCommandRunContext` 与外部 `evaluateExternalPermission` 两条路径都填写。卡面上非危险时按 `kind` 在 10 套语言包中本地化以**一行中性色原因**展示（与危险/`riskNote` 警示行互斥，不用灰底大框）；`segment` 等宽片段与原因详情收进标题右侧 `?` 浮层呈现；文案只说明为什么没判为只读，绝不暗示命令其余部分安全。
- **卡面精简与 `?` 浮层（2026-12-24 实机验收）**：`IntentCommandRunPermissionBlock` 只显示用途（含 `tool_summary` 时的「模型说明」标注）+ 单行风险或原因 + 命令代码块（保留 `wrapLongLines` 与 `max-h-40` 纵向滚动；不渲染 `CodeBlockHeader` 的 `bash` 标签行，仅在代码块内部右上角放 `CodeBlockCopyButton` 悬浮复制）。标题「允许本轮运行命令」右侧放单个 `?`（`Popover`），集中放批准后 `effect.*` 策略长说明、完整 `cwd` 工作目录和 `confirmReason`/`segment` 详情，避免说明书平铺干扰重点（与原生 Bash 权限卡完全同一组件同一渲染，保证两个模型观感一致）。
- Antigravity 发起的 `requestPermission` / `requestUserInput` 完整复用 Ticket 02 的收起胶囊、草稿保留、拆分「收起 / 拒绝」、`optionsPolicy`（隐藏始终允许）与收起态只读核对，并接入 T4 的并发审批排队，且权限提示全量本地化。
- 受外部 Antigravity ACP 进程本身协议限制，不对其强行接管原生 `steerWorker`、单 Bash `registrationId` 精准取消或 `entryDecider`。

## 验收与回归测试

- `core`（`external-turn` / `external-permission` 权限仲裁单测）：覆盖 `Native+Guarded` 普通写自动 `allow_once`、危险命令强制 `user-once` + 跳 Hook + `optionsPolicy` 禁始终允许；`Native+YOLO` 危险命令自动放行（不再强弹）；`Intent` 下 Gen UI 放行、本轮已批文档路径放行（ACP 仅回 `allow_once`）、未批纯文档返回 `mode.intent.docEditApprovalRequired`、非只读命令每轮首次确认一次且轮末收回、越界项目源码写改直接 `deny`。
- `adapters`（`acp-interaction-bridge`、`system-prompt-append` 回归）：验证绝不向 ACP 回传 `allow_always`、正确映射 `allow_once` / `reject_once`、`system-prompt-append` 输出准确且 resume 不重复拼接。
- 批量派发与本轮授权回归：`adapters` 覆盖 `zcode_worker_dispatch` 单条/`workers` 批量二选一校验、`dispatchBatch` 路由与 8 KB 有界输出，以及 `run_command` / `CommandLine` → `Bash` + `command` 归一化（保留小写 `commandLine` 无 `name` 既有行为）；`core` 覆盖 `dispatchBatch` 全量预检失败零弹窗零启动、批准后 `Promise.allSettled` 并行启动与逐条 `Agent` part 持久化、`intentWorkerDispatchAuthorized` 单轮免重弹、项目 `deny`/`ask` 优先、子代理不继承、轮末/中止/切模式清零（Native 与 Antigravity 双路径）；`bootstrap` 覆盖 `buildProtocolPermissionOptions` 三选项、`v4AnswerToPermissionResponse` 对 `allowTurn` 解析（无持久化 `permissionUpdates`、返回 `grantTurnWorkerDispatch: true`）、v3 `no-always-allow` 降级与 `product-projection` 对 `workerDispatch.items` 的透传。
- PowerShell 安全判定与原生 CMD 回归（危险命令仅作为字符串传给纯函数，绝不执行）：
  - 必须非只读：`ls .\; Remove-Item -Recurse -Force src`、`dir C:\tmp\; Remove-Item -Recurse -Force src`、`(Get-Item src).Delete()`、`gci | % Delete`、`echo "a$(Remove-Item x)"`、`gci > out.txt`、含反引号 / `--%` / Unicode 弯引号 / 长短横线的样例、`Get-ChildItem` 接 `cd` 或脚本文件；`Remove-Item -Recurse -Force src` 在 `"powershell"` 方言 `matchDangerousCommand` 下 `matched`，在 `"git-bash"`/`"cmd"` 下仍为 `notMatched`（不回退 bash 解析器）。
  - 必须只读：`Get-ChildItem -Path (Get-Location) -Force -Recurse -Depth 2 | Select-Object Mode, Length, LastWriteTime, FullName | Format-Table -AutoSize`、`Get-ChildItem -Force`、`Get-Content .\package.json`、`git status`、`node -v`、带中文路径的 `Get-ChildItem`。
  - 危险规则：递归/多目标/通配/管道 `Remove-Item` 命中、单文件 `Remove-Item foo.txt` 不命中、`robocopy a b /MIR` 与 `/PURGE` 命中、`git reset --hard` 命中；`Intent` 下两条绕过命令返回 `ask`（非只读），`Guarded` 下递归删除返回 `ask`、单文件删除放行。
  - 原生 CMD：`isBashInputReadOnly` 在显式 `context` 声明 `cmd`（含真实 `System32\cmd.exe`）时不把 `dir .\& del /q important.txt` 判为只读；权限入口 `resolveBashPermissionCapability` 在 `cmd` 与 Windows `bashShellSelection` 缺失下同样不授予 `readOnly`。
- 弹窗与三选项回归：
  - `adapters`：`acp-interaction-bridge` 按平台传出 `commandShell`（win32=`powershell`、darwin/linux=`posix`）；`toolSummary`（`rawInput` 直带或按 `toolCallId` 从 `tool_call` 缓存补齐）进入 `intentCommandRun.description` 并标 `descriptionSource: "tool_summary"`；`system-prompt-append` Intent 段包含内建文件工具与 `toolSummary` 规则且 resume 不重复拼接。
  - `core` + `bootstrap`：`allowOnce` 不授予整轮（后续非只读命令仍 ask / 弹 broker）、`allowTurn` 授予且轮末清零；命令 `allowTurn` 不置 `grantTurnWorkerDispatch`、Worker `allowTurn` 不置 `grantTurnCommandRun`；选项顺序为 `[allowOnce, allowTurn, deny]`（首项默认选中）且 v3 降级 `no-always-allow`（`allow_once`/`deny`）；原生与外部 `intentCommandRun.confirmReason` 均非空且 `segment` 可展示，`conversationSnapshotSchema` 校验通过。
