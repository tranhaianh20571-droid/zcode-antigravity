// 旧默认值与模型常用的 30 秒页面等待相同，发送等副作用成功后会在结果读取前被中止。
// 执行层和模型可见文案共用该常量，避免真实超时与 tools/list 描述漂移。
export const NODE_REPL_DEFAULT_TIMEOUT_MS = 60_000;

// MCP serverInfo 曾长期硬编码为 0.1.0，与插件发布版本分叉，导致宿主无法据此判断
// 实际加载的 Browser Use runtime。版本升级时该值应与 package.json 同步。
// 宿主自己的版本，不是 browser-use 插件的版本。把宿主抽成 @zcode/node-repl-host
// 时保留了这个数字：它一直就是 node_repl server 对外宣告的版本，换个数字等于无谓地改协议。
// 从此它随宿主契约（bridge 成员、工具面）变化，与两个插件各自的版本解耦。
// 升到 0.5.0：本次宿主契约本身变了（node_repl 从 browser-use 抽出成独立 seed 单元、
// 工具面随 CUA 的 node_repl SDK 重建调整），按上面这条规则该动。数字与 browser-use 0.5.0 相同
// 只是同源历史的巧合，不构成耦合——两者仍各自独立升版。
// 升到 0.6.0：工具面收敛到只剩 `js`，`js_reset` 与 `js_add_node_module_dir` 连同
// moduleDirs 能力一起删除。前者自 fresh-kernel 改造起就是固定返回成功的空操作，且"永不失败"
// 会让模型连续重复调用（重复调用会持续消耗预算）；后者
// 是把宿主职责推给模型——模型无法自行知道该传哪个 node_modules，能告诉它的只有 skill 文档，
// 而文档知道的路径宿主自己就能注入。两者实测调用量均为 0。宿主协议变了就得让 serverInfo 能被
// 据此识别，否则宿主无法区分自己连上的是哪一代工具面。
// 升到 0.6.1：browser bridge 不再按 runtime_scope 拒绝 subagent，subagent 也能使用 Browser Use；
// 已装用户必须换到新缓存目录才能拿到新 server.js。
// 升到 0.6.2：js 结果按 turn 追加无进展提示（同码、同结果、调用量），同样需要换缓存目录生效；0.7.1 撤销。
// 升到 0.7.2：js 结果在未 bootstrap 的句柄引用错误后追加裸引用提醒，工具描述补“绑定不跨调用”事实句。
// 升到 0.8.0：带浏览器 broker 的 js 调用由宿主在模型代码执行前预注入浏览器客户端，
// 调用开始时 agent.browsers 已就绪；工具描述与裸引用提醒随预注入重新措辞，js 结果与宿主行为变了就升版。
// 与撤销提示升到 0.7.1 同理，js 结果的行为变了就升版。
export const NODE_REPL_SERVER_VERSION = "0.8.0";

/**
 * MCP 结果 `_meta` 里记录宿主侧浏览器客户端预注入诊断的键（耗时 / 状态 / 挂载次数）。
 * 供排障与 A/B 基准单独计入宿主固定开销；不是账本可信事实，不进入模型可见 content。
 */
export const BROWSER_PRELOAD_META_KEY = "zcode/nodeReplBrowserPreload";

export type BrowserPreloadStatus = "ready" | "unavailable" | "failed";

/** 一次 js 调用宿主侧浏览器客户端预注入的测量结果（docs/mcp-stateless-node-repl.md「浏览器客户端预注入」）。 */
export interface BrowserPreloadTelemetry {
  status: BrowserPreloadStatus;
  /** 本次调用宿主侧预注入总耗时（import + 每次 setup，含 kernel reset 后再次挂载）。 */
  durationMs: number;
  importMs: number;
  setupMs: number;
  /** setupBrowserRuntime 应用到新 context 的次数；>1 表示调用内发生过 kernel reset。 */
  applications: number;
  error?: string;
}

// 裸引用提醒（docs/mcp-stateless-node-repl.md「裸引用提醒」）：只在 js 结果以未声明句柄的 ReferenceError 结束时追加。
// 文案能力中立。js 由 Browser Use 与 Computer Use 共用，未 bootstrap 的调用没有能力归属，宿主无法分流，
// 所以只陈述“绑定不跨调用”并指向官方 skill，不写任何一方的 bootstrap 函数、句柄获取代码或 tab 选择步骤。
// 2026-12-19：浏览器客户端改为宿主预注入后，提醒同步说明带浏览器运行时无需重写浏览器 bootstrap，
// 但句柄仍不跨调用；其余情况仍从官方 skill 的 bootstrap 开始。
export const BARE_REFERENCE_REMINDER =
  "[REMINDER before your next js call] Nothing carries over between `js` calls: tab, browser, and app handles " +
  "exist only within the call that created them. When the browser runtime is available, the host preloads its " +
  "client and `agent` at the start of every call, so browser calls need no per-call bootstrap; otherwise start " +
  "the next call with the official skill's bootstrap. Get the handle again as that skill describes.";

// node_repl 的底层能力是通用 JS，旧文案却没有声明模型路由边界，导致非浏览器任务
// 也会误选这个高权限工具。Browser Use 与 Computer Use 是合法入口，因此 server 与 tool 文案都要显式限域。
// 旧文案的 "Import only" 被读成受限运行时，加载 node:child_process 因而被判为沙箱逃逸，所以如实写明不是沙箱。
// 路由禁令不能随之放宽：js 不经过 Bash 的 guarded 危险命令确认，模型把它当 shell 用就绕过了确认。
const NODE_REPL_CAPABILITY_AND_ROUTING =
  "The code runs unsandboxed with the Zeno agent's privileges and skips Bash's dangerous-command approval, " +
  "so never use it for shell, file, package inspection, or data processing work; use the dedicated tools. ";

export const NODE_REPL_SERVER_INSTRUCTIONS =
  "Browser Use and Computer Use only. Use `js` to run JavaScript in a fresh Node.js kernel when " +
  "the corresponding official skill instructs you to control a browser or computer. " +
  NODE_REPL_CAPABILITY_AND_ROUTING +
  `Calls default to a ${NODE_REPL_DEFAULT_TIMEOUT_MS} ms timeout. ` +
  "Always provide `title` as a short user-facing description in the user's language. " +
  "Every `js` call starts fresh.";

export const JS_TOOL_DESCRIPTION =
  "Browser Use and Computer Use only. Run JavaScript in a fresh Node.js kernel with top-level await as " +
  "instructed by the corresponding official skill to control a browser or computer. " +
  NODE_REPL_CAPABILITY_AND_ROUTING +
  "Always provide the required `title` as a short " +
  "user-facing description in the user's language without implementation terms. If `timeout_ms` is omitted, execution times out " +
  `after ${NODE_REPL_DEFAULT_TIMEOUT_MS} ms. If the code may take more than 30000 ms including all awaited operations, you MUST set \`timeout_ms\` to at least the estimated total runtime plus 15000 ms; split the work into multiple calls if that exceeds the 120000 ms maximum. ` +
  "Use `nodeRepl.write(value)` for text and `await nodeRepl.emitImage(imageLike)` for images. " +
  // 2026-12-19：带浏览器 broker 的调用由宿主预注入浏览器客户端与 agent，浏览器调用不再需要每轮重写
  // bootstrap；js 与 Computer Use 共用，其余情况仍要求每次调用 bootstrap。只写跨 skill 事实，不写 API 名、bootstrap 函数名或句柄获取步骤。
  "When the browser runtime is available, the host preloads its client and `agent` at the start of every call, " +
  "so browser calls need no per-call bootstrap; otherwise bootstrap the requested official capability in every call. " +
  // 绑定不跨调用是跨 skill 的事实：agent 与 tab / app 句柄都只在本次调用内存在。
  // 只写这一句，句柄怎么取仍由 skill 负责；server instructions 不重复它。
  "Bindings do not carry over between `js` calls: `agent` and the tab or app handles exist only within the " +
  "call, so a bare reference to a missing binding throws.";
