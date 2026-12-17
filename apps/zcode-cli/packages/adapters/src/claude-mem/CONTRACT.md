# claude-mem I/O 适配器

进程内直连本地 `claude-mem` Worker 的 HTTP/文件系统 I/O 适配器。纯逻辑（端口接口、常量、截断、提示词、过滤与捕获桥）留在 `@zcode/contracts/claude-mem`；本模块只实现 `ClaudeMemRuntimePort` 的 I/O 细节，并由 bootstrap 构造一次注入 Core 与 Antigravity 执行器。

不变量：

- 每次 `resolveSettings()` 读取 `<zcodeHome>/claude-mem/settings.json` 与端口文件，不启动子进程。
- 连接失败/超时对工具返回离线降级文案；HTTP 4xx/5xx 返回带 `status` 与有界 `error` 文本的结构化结果。
- 后台捕获按会话串行发送，所有异常只写 debug 日志。
