# claude-mem 运行时直连模块

进程内直连本地 `claude-mem` Worker HTTP API 的共享模块，不启动任何子进程，不引入外部 Hook 或 MCP 进程。Core 与 Antigravity adapter 都通过 `@zcode/contracts/claude-mem` 复用同一份实现。

## 配置与端口

`ClaudeMemRuntimeClient.resolveSettings()` 每次按当前磁盘状态解析隔离目录 `<zcodeHome>/claude-mem/settings.json`（`zcodeHome` 默认 `~/.zcode`），返回 `enabled`、`rulesInjectMode`、`workerPort`、`dataDir` 与 `settingsPath`。设置文件不存在或 `enabled: false` 时视为未启用。

Worker 端口优先级：数据目录下的 `worker.port` / `worker.pid` → 设置顶层 `CLAUDE_MEM_WORKER_PORT` → 设置 `env.CLAUDE_MEM_WORKER_PORT` → `workerPort` → 默认 `37877`。`rulesInjectMode` 读取顶层 `CLAUDE_MEM_RULES_INJECT_MODE` / `env.CLAUDE_MEM_RULES_INJECT_MODE` / `rulesInjectMode`，缺省 `"file"`，仅 `"smart"` 启用规则请求。

## 端点

- `getContextInject(input)` → `GET /api/context/inject`，`1,500 ms` 超时，`25,000` 字符安全上限并附截断提示；超时、离线或未启用返回 `null`。
- `getSmartRules(input)` → 仅 `rulesInjectMode === "smart"` 时 `POST /api/context/rules`，`500 ms` 超时、`10,000` 字符上限；按会话去重，`resetSession(sessionId)` 清空指定会话的去重集。`"file"` 模式零网络请求。
- `captureSessionInit` / `captureObservation` / `captureSummarize` / `captureSessionEnd` → 同步返回、后台 `POST /api/sessions/*`，`3,000 ms` 超时；observation 的 `tool_input` / `tool_response` 内字符串截断至 `16,000` 字符；错误只写 debug 日志并吞掉。`flushPendingCaptures()` 仅供测试与关闭流程等待在途请求。
- `memorySearch` / `memoryTimeline` / `memoryGetObservations` / `memoryTranscriptSegment` / `memorySave` → 五个记忆工具后端，响应统一应用 `32 KB` UTF-8 记录感知上限：只丢弃整条记录，附 `N more omitted, narrow query / paginate` 提示，不切半条记录或多字节字符。`memory_get_observations` 单次最多 20 个 ID，多余 ID 不发送并在结果附提示。

## 共享提示词

`buildMemoryPromptContent` 支持 `"native-files"`（与既有目录记忆文案逐字节一致）与 `"claude-mem"`（约 200 词：启动时间线 → `memory_search` → `memory_get_observations` / `memory_timeline` / `memory_transcript_segment` 渐进检索、克制的 `memory_save` 保存条件、历史记忆需按当前工作区核实）。`CLAUDE_MEM_MEMORY_PROMPT` 供 Core 与 Antigravity adapter 直接复用。

不变量：所有方法不抛出未捕获异常；离线/超时静默降级为 `null`、空或友好提示文本。

## Antigravity ACP 适配

- `systemPrompt.append` 在 `claude-mem` 启用时追加共享 `# Memory` 段（保留 Antigravity 原生提示词与 `learn` 屏蔽）；启动时间线来自 `GET /api/context/inject`，仅在 `session/new`（含压缩后重建）附加，`session/resume` 不请求、不注入、不改动时间线。
- `zcode-host` 宿主 MCP Server 仅在 `claude-mem` 启用时挂载 5 个 `memory_*` 工具，复用 `ClaudeMemRuntimeClient` 的 32 KB 记录感知上限；浏览器与 Handoff 工具保持 8 KB；5 个工具加入严格 provenance 校验的免审批白名单（精确 `zcode-host` + 精确工具名）。
- `smart` 模式在 `session/prompt` 前通过同一客户端查询 `/api/context/rules`（500 ms、按会话去重、携带上一轮触达文件），命中时前置极短 `<system-reminder>`；`file` 模式零请求且 prompt 原样发送；压缩重建时重置会话去重集。
- ACP 事件流中的非只读工具（Edit/Write/Bash 等，归一化 ZCode 工具名并在差异时上报 `native_tool_name`）、最终助手正文统一异步上报，跳过只读工具、子代理/swarm 侧边栏、`<private>` 轮次、取消/失败轮次与少于 3 个有效词的短轮次；两侧共用 `platformSource: "zcode"`、ZCode `sessionId` 与解析后的仓库项目名，保证 Native ↔ 账号 A ↔ 账号 B 同一时间线，并以 `observedModel` 区分模型。
