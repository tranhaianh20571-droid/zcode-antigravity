# claude-mem 运行时直连模块

纯逻辑与共享契约模块（不触碰 fs / fetch / process.env）。端口接口 `ClaudeMemRuntimePort`、常量、截断、提示词、过滤规则与捕获桥 `ClaudeMemRuntimeBridge` 在这里；真实 HTTP/fs I/O 适配器位于 `@zcode/adapters/claude-mem`，由 bootstrap 构造一次注入 Core 与 Antigravity adapter。Core 与 Antigravity adapter 都通过 `@zcode/contracts/claude-mem` 复用同一份纯逻辑。

## 配置与端口

`ClaudeMemRuntimeClient`（`@zcode/adapters/claude-mem`）的 `resolveSettings()` 每次按当前磁盘状态解析隔离目录 `<zcodeHome>/claude-mem/settings.json`（`zcodeHome` 默认 `~/.zcode`），返回 `enabled`、`rulesInjectMode`、`workerPort`、`dataDir` 与 `settingsPath`。设置文件不存在或 `enabled: false` 时视为未启用。

Worker 端口优先级：数据目录下的 `worker.port` / `worker.pid` → 设置顶层 `CLAUDE_MEM_WORKER_PORT` → 设置 `env.CLAUDE_MEM_WORKER_PORT` → `workerPort` → 默认 `37877`。`rulesInjectMode` 读取顶层 `CLAUDE_MEM_RULES_INJECT_MODE` / `env.CLAUDE_MEM_RULES_INJECT_MODE` / `rulesInjectMode`，缺省 `"file"`，仅 `"smart"` 启用规则请求。

## 端点

- `getContextInject(input)` → `GET /api/context/inject`，`1,500 ms` 超时，`25,000` 字符安全上限并附截断提示；超时、离线或未启用返回 `null`。
- `getSmartRules(input)` → 仅 `rulesInjectMode === "smart"` 时 `POST /api/context/rules`，`500 ms` 超时、`10,000` 字符上限；按会话去重，`resetSession(sessionId)` 清空指定会话的去重集。`"file"` 模式零网络请求。
- `captureSessionInit` / `captureObservation` / `captureSummarize` / `captureSessionEnd` → 同步返回、后台 `POST /api/sessions/*`，`3,000 ms` 超时；observation 的 `tool_input` / `tool_response` 内字符串截断至 `16,000` 字符；错误只写 debug 日志并吞掉。`flushPendingCaptures()` 仅供测试与关闭流程等待在途请求。
- `memorySearch` / `memoryTimeline` / `memoryGetObservations` / `memoryTranscriptSegment` / `memorySave` → 五个记忆工具后端，响应统一应用 `32 KB` UTF-8 记录感知上限：只丢弃整条记录，附 `N more omitted, narrow query / paginate` 提示，不切半条记录或多字节字符。`memory_get_observations` 单次最多 20 个 ID，多余 ID 不发送并在结果附提示。`memoryTranscriptSegment` 按真实 17.13 wire body 只发送 `observation_id`（正整数）/ `query` / `project` / `projects` / `platformSource`；连接失败/超时返回离线降级文案，HTTP 4xx/5xx 返回带 `status` 与有界 `error` 文本的结构化错误；禁用时返回 `claude-mem is disabled.`。

## 共享提示词

`buildMemoryPromptContent` 仅在 `mode: "claude-mem"` 时返回共享提示词（约 200 词：启动时间线 → `memory_search` → `memory_get_observations` / `memory_timeline` / `memory_transcript_segment` 渐进检索、克制的 `memory_save` 保存条件、历史记忆需按当前工作区核实）；缺少或其它模式返回 `null`。`CLAUDE_MEM_MEMORY_PROMPT` 供 Core 与 Antigravity adapter 直接复用；原生文件记忆模式已彻底移除。

不变量：所有方法不抛出未捕获异常；离线/超时静默降级为 `null`、空或友好提示文本。

## Antigravity ACP 适配

- `systemPrompt.append` 在 `claude-mem` 统一门控（主记忆任务类型 + 宿主 `claude-mem` 模式 + 设置启用）通过时追加共享 `# Memory` 段（保留 Antigravity 原生提示词与 `learn` 屏蔽）；启动时间线来自 `GET /api/context/inject`，仅在 `session/new`（含压缩后重建）附加并持久化精确 append 文本（host + custom 合并后整段），`session/resume` 原样复用已存字节、不再拼接 custom append、不请求、不注入、不改动时间线。子代理/工作流任务类型不挂载任何记忆面；会话中途禁用后已挂载的 `memory_*` 工具返回短禁用文案且零 HTTP 请求。
- `zcode-host` 宿主 MCP Server 仅在 `claude-mem` 启用时挂载 5 个 `memory_*` 工具，复用 `ClaudeMemRuntimeClient` 的 32 KB 记录感知上限；浏览器与 Handoff 工具保持 8 KB；5 个工具加入严格 provenance 校验的免审批白名单（精确 `zcode-host` + 精确工具名）。
- `smart` 模式在 `session/prompt` 前通过同一客户端查询 `/api/context/rules`（500 ms、按会话去重、携带上一轮触达文件），命中时前置极短 `<system-reminder>`；`file` 模式零请求且 prompt 原样发送；压缩重建时重置会话去重集。
- ACP 事件流中的非只读工具（归一化由 adapter 一处完成，桥只接收归一化后的 ZCode 工具名；原始名不同时上报 `native_tool_name`，`kind: "think"` 的 ACP 事件在 adapter 跳过）、最终助手正文统一经共享 `ClaudeMemRuntimeBridge` 异步上报。只读过滤采用显式白名单（原生 ZCode 只读工具、Antigravity 只读 ACP 工具、5 个 `memory_*` 工具精确名、子代理/Web 跳过集），不做名称前缀/包含猜测；同时跳过子代理/swarm 侧边栏、`<private>` 轮次（未闭合 `<private>` 视为私密到文本末尾）、取消/失败轮次；trivial 提示（CJK 感知 < 3 单元）仅在未捕获任何观察时跳过 init/summarize，捕获到编辑等观察时照常记忆。两侧共用 `platformSource: "zcode"`、ZCode `sessionId` 与同一纯项目名解析器，保证 Native ↔ 账号 A ↔ 账号 B 同一时间线，并以 `observedModel` 区分模型；仅在统一门控通过的会话关闭（含 Antigravity `closeSession`/`close`、原生 `session/close`）、删除或运行时 dispose 时发送一次 `/api/sessions/session-end`，门控关闭的子代理/工作流会话零请求。
