# REPL 预注入浏览器客户端（免 bootstrap）规格

> 状态：实施中（Ticket 08）。
>
> 日期：2026-12-19。
>
> 上位规格：`.scratch/browser-use-ax-fast-path/spec.md`「REPL 预注入（免 bootstrap）」；
> 运行时合同以 `docs/mcp-stateless-node-repl.md` 为当前事实来源，
> 本文只定义 node-repl-host 在执行模型代码前预注入浏览器客户端的行为、契约与验收。

## 1. 问题与目标

每次 `mcp__node_repl__js` 调用都是一次性 Worker 与新 kernel，模型过去必须在每个调用开头重写约 10 行
bootstrap（从 `ZCODE_PLUGIN_ROOT` 构造 `scripts/browser-client.mjs` 的 file URL，再调用
`setupBrowserRuntime({ globals: globalThis })`）才能拿到 `agent.browsers`。

目标：当本次调用带有浏览器 broker 时，由 node-repl-host 在执行模型代码前完成同一份初始化，
让模型可以直接写 `await agent.browsers.get('cdp')`，同时保留既有显式 bootstrap 入口的幂等兼容。

## 2. 产品规则

1. **只在本次调用带浏览器 broker 时预注入**。`NodeReplExecuteInput.browserBroker` 存在（主线程浏览器代理
   broker 已创建，Worker 经 `workerData.browserBroker` 收到）才启用；没有 broker 的调用不加载插件产物、
   不挂任何浏览器全局、不产生预注入遥测，行为与改动前完全一致。
2. **运行时动态加载，不静态打包**。浏览器客户端产物位于 browser-use 插件的 `scripts/browser-client.mjs`。
   根目录只从 `ZCODE_PLUGIN_ROOT`（兼容 `CLAUDE_PLUGIN_ROOT`）读取，不猜测路径、不新增环境变量；
   用 `node:path.join` + `node:url.pathToFileURL` 计算 URL 后 `await import(url)`。
   不写静态 import 或字面量 specifier，否则 esbuild 会把 browser-client 及其 core/contracts 依赖打进
   node-repl-host bundle，破坏打包边界守卫。
3. **复用同一份 `setupBrowserRuntime`**。预注入直接调用产物导出的 `setupBrowserRuntime({ globals })`
   （内部走 browser bridge 的 `assertAvailable` 与 core 的 `setupCoreBrowserRuntime`），注入到模型代码
   看到的同一个 vm `globalThis` 对象上，得到 `agent.browsers` 与 `agent.documentation`。
4. **保留并保持显式 bootstrap 幂等**。产物继续导出 `setupBrowserRuntime()`；历史会话、旧 skill 与既有
   测试仍可在 cell 内显式调用它。重复调用覆盖同一 `agent.browsers`，不报错。
5. **调用内 kernel 重置后重新预注入**。`NodeReplSession` 在超时/取消后重建 vm context
   （错误消息带 `kernel reset, all previous bindings were cleared`）；每次创建或重建 context 都要重新
   应用预注入，使模型下一轮不会看到与错误提示矛盾的缺失对象。
6. **预注入是增量优化，失败不阻断模型代码**。根目录/产物缺失或导入、挂载失败只记录状态（`unavailable` /
   `failed`），模型代码仍按原路径执行（显式 bootstrap 或自然抛错），不新增兜底引导分支。
7. **工具描述与裸引用提醒重新措辞**。工具描述不再要求浏览器调用每次重写 bootstrap，改为陈述跨 skill 的
   运行时事实；裸引用提醒反映“浏览器客户端在带 broker 的调用开始时已预置、句柄仍不跨调用”。
   不写任何 Browser Use / Computer Use 的 bootstrap 函数名、句柄获取代码或 tab 选择步骤。
8. **宿主工具契约版本提升**。`NODE_REPL_SERVER_VERSION` 升到 `0.8.0`，五处事实源同步：
   `packages/node-repl-host/package.json`、`.zcode-plugin/plugin.json`、
   `bootstrap/src/app/official-plugin-definitions.ts`、`cli/scripts/sea-official-plugin-assets.mjs`、
   `src/tool-contract.ts`。`serverInfo.version` 继续由 `package.json` 测试比对。
9. **预注入耗时单独测量并记录**。成本从模型输出转移到宿主，并未消失：预注入耗时通过 MCP 结果
   `_meta["zcode/nodeReplBrowserPreload"]` 单独暴露（非安全事实、不进入模型可见 content），供排障与
   后续 A/B 基准单独计入宿主固定开销。

## 3. 状态所有者

| 状态 | 唯一所有者 | 生命周期 |
| --- | --- | --- |
| 本次调用是否预注入、加载的模块与累计耗时 | `createInProcessNodeReplExecutor` 的本次调用闭包 | 每次 `js` 调用一份；Worker 结束即销毁 |
| vm context 的创建与 kernel 重置重建 | `NodeReplSession`（`buildContext`） | 每次创建/重建同步触发 `onContextCreated`；run 前等待其 Promise |
| `agent.browsers` / `agent.documentation` 对象 | 预注入调用 `setupBrowserRuntime` 写入的 context `globalThis` | 随 context 销毁；重置后重建 |
| 浏览器 bridge（symbol 键） | `createBrowserBridgeGlobals` 注入的 `injectedGlobals` | 同 context；bridge 仍按 `activeCall` generation 校验 |
| 预注入遥测 | `toMcpRunResult` 只採信 `run.browserPreload`，并丢弃模型可写 `responseMeta` 同名键 | 单次工具结果 `_meta` |

不新增第二套 tab / session / 浏览器状态；预注入只是把原本由 cell 内 bootstrap 建立的 JS 包装对象
提前到模型代码执行前挂载。文档、tab、backend 等状态仍由既有 browser bridge / `BrowserControlPort` 管理。

## 4. 接口

### 4.1 core `NodeReplSessionOptions`

```ts
export interface NodeReplSessionOptions {
  injectedGlobals?: Record<PropertyKey, unknown> | (() => Record<PropertyKey, unknown>);
  /**
   * 每次创建或重建 vm context 后调用，入参是模型代码看到的 globalThis。
   * 返回 Promise 时 run() 在执行模型代码前等待其完成；kernel reset 重建后再次调用。
   */
  onContextCreated?: (globals: Record<PropertyKey, unknown>) => void | Promise<void>;
  protectProtocolStdio?: boolean;
}
```

- 初始 context 在构造函数中创建并立即调用钩子；`run()` 在进入 executor 前 `await` 本次 context 的准备 Promise。
- 超时/取消触发 kernel reset 时重建 context、再次调用钩子，并等待重建后的准备完成再返回错误；钩子错误
  不覆盖原始超时/取消错误。

### 4.2 node-repl-host 预注入

- `createInProcessNodeReplExecutor()`（生产 Worker 分支与测试/内嵌路径共用）在
  `input.browserBroker` 存在时，先异步加载 `scripts/browser-client.mjs`，再以
  `onContextCreated: (globals) => preload.apply(globals)` 创建 `NodeReplSession`。
- `activeCall` / `activeCuaCall` 在创建 session 之前就位，保证初始 context 的 `assertAvailable()` 通过。
- 加载结果：
  - `ready`：模块导入成功且至少一次 `setupBrowserRuntime` 挂载成功；
  - `unavailable`：未配置 `ZCODE_PLUGIN_ROOT` / `CLAUDE_PLUGIN_ROOT`，或产物文件不存在（`ERR_MODULE_NOT_FOUND`）；
  - `failed`：导入/导出形状异常或 `setupBrowserRuntime` 抛错（记录截断后的 `error`）。
- 路径解析：`join(root, "scripts", "browser-client.mjs")` → `pathToFileURL(...).href` → `await import(url)`。
  browser 文档根目录与当前调用一起按同一插件根懒解析（不再依赖模块加载时 env）。

### 4.3 遥测字段（`_meta["zcode/nodeReplBrowserPreload"]`）

```ts
export interface BrowserPreloadTelemetry {
  status: "ready" | "unavailable" | "failed";
  /** 本次 js 调用宿主侧预注入总耗时（import + 每次 setup，含 kernel reset 后再次挂载）。 */
  durationMs: number;
  importMs: number;
  setupMs: number;
  /** setupBrowserRuntime 被应用到新 context 的次数；>1 表示发生过调用内 kernel reset。 */
  applications: number;
  error?: string;
}
```

- 只有带浏览器 broker 的调用才写该键；无 broker 的调用 `_meta` 不含它。
- `toMcpRunResult` 先删除模型可写 `responseMeta` 里的同名键，再写入经形状校验的 `run.browserPreload`；
  它是诊断/基准观测数据，不是安全可信事实（与账本可信 key 区分）。
- 不进入模型可见 `content`，不改变 `isError`、图片顺序、V4/UI 投影。

### 4.4 模型可见文案

- `JS_TOOL_DESCRIPTION` 不再以 “Bootstrap the requested official capability in every call.” 作为对浏览器
  调用的无条件要求；改为说明：带浏览器运行时的调用由宿主在开始时预加载浏览器客户端与 `agent`，无需重复
  bootstrap；Computer Use 或没有浏览器运行时的调用仍按官方 skill 每次 bootstrap；绑定不跨调用。
- `NODE_REPL_SERVER_INSTRUCTIONS` 保持现状（仍以 “Every `js` call starts fresh.” 结尾），不重复工具描述。
- `BARE_REFERENCE_REMINDER` 改为：绑定不跨调用、tab/browser/app 句柄需在新调用重新取得；带浏览器运行时
  的调用已预置 `agent` 与浏览器客户端，无需重写浏览器 bootstrap；否则从官方 skill 的 bootstrap 开始。
  保持能力中立，不出现任何一方 bootstrap 函数名、句柄获取代码或 tab 选择步骤。

## 5. 事件顺序

```text
tools/call(js)
  → main: ledger.open → browserBrokerProxy? → executeJs({ browserBroker? })
  → Worker（或内嵌 executor）:
      browserBroker 存在?
        ├─ 否: 跳过预注入（保留原行为，无遥测）
        └─ 是: resolve ZCODE_PLUGIN_ROOT → pathToFileURL(join(root,'scripts','browser-client.mjs'))
               → await import(url)                       [计 importMs]
               → 建立 activeCall（generation 1）
               → new NodeReplSession({
                    injectedGlobals: bridge globals（symbol 键 + documentationRoot）,
                    onContextCreated: preload.apply
                  })
                   → buildContext → createContext → globalThis
                   → preload.apply(globalThis)
                        → setupBrowserRuntime({ globals })  [计 setupMs, applications++]
                   → run(): await contextPreparation
               → model code 直接使用 agent.browsers
               → 返回 { ...run, browserPreload: telemetry() }

调用内 kernel reset（AbortError / TimeoutError / vm timeout）:
  run() catch → cleanupContextResources → buildContext（重新注入 bridge globals）
              → onContextCreated 再次调用 preload.apply(新 globalThis)
              → applications=2, setupMs 累加 → 等待完成 → 返回带 kernel reset 的错误

main: toMcpRunResult(run, facts)
  → 丢弃 responseMeta 中的 zcode/nodeReplBrowserPreload
  → 校验并写入 run.browserPreload 到 _meta["zcode/nodeReplBrowserPreload"]
```

## 6. 验收场景

| 编号 | 场景 | 断言 |
| --- | --- | --- |
| PRE-01 | 带浏览器 broker 且插件根有效 | cell 不写 bootstrap 即可 `agent.browsers.get(...)`；`_meta` 遥测 `status: "ready"`、`applications: 1`、耗时为非负数 |
| PRE-02 | 不带浏览器 broker | `typeof agent === "undefined"`；不加载 `browser-client.mjs`；`_meta` 无预注入键 |
| PRE-03 | 带 broker 但根未配置或产物缺失 | 模型代码照常执行；遥测 `status: "unavailable"`；不抛宿主错误 |
| PRE-04 | 产物导入/挂载失败 | 模型代码照常执行；遥测 `status: "failed"` 带截断错误；不阻断调用 |
| PRE-05 | 既有显式 bootstrap | cell 内再次 `import` + `setupBrowserRuntime({ globals: globalThis })` 幂等成功，既有 skill/E2E 断言不变 |
| PRE-06 | 调用内 kernel reset | 超时/取消重建 context 后预注入再次应用（`applications: 2`）；复用 session 的下一轮仍见 `agent`；错误仍保留 kernel reset 提示 |
| PRE-07 | 打包边界 | node-repl-host bundle-boundary 仅含 core/dist/repl、既有 contracts 三个文件与 shared/browser-use；browser-client 不进入宿主 bundle；browser-use 产物 ≤150,000 字节 |
| PRE-08 | 工具文案与提醒 | 工具描述不再要求浏览器每次 bootstrap；提醒说明预注入与句柄不跨调用；禁词表（API 名、bootstrap 函数名、句柄获取代码）继续为空；`mcp-server.test.ts` 锁定断言同步更新 |
| PRE-09 | 版本同步 | `NODE_REPL_SERVER_VERSION` = 0.8.0；package、plugin.json、官方 definition、SEA 清单、serverInfo 一致 |
| PRE-10 | 真实 Chromium 端到端 | `pnpm --dir apps/zcode-cli test:browser-headless`：无 bootstrap 直取 `agent.browsers.get('cdp')` 成功；既有显式 bootstrap 用例继续通过 |
| PRE-11 | 预注入耗时 | 记录宿主侧预注入实测（import + setup），写入票单 Answer 与本文第 7 节 |

## 7. 预注入耗时实测

测量方法（2026-12-19，Windows 11，Node 24.19.0）：加载构建后的
`apps/zcode-cli/packages/node-repl-host/dist/mcp/server.js`，使用默认 `createNodeReplMcpRuntime()`（每次 `js`
新建一次性 Worker，模块缓存随调用销毁），注入一个不会被实际访问的假 `browserBrokerUpstream`，
`ZCODE_PLUGIN_ROOT` 指向构建后的 browser-use 插件（`scripts/browser-client.mjs` 81,686 字节），连续 12 次
`mcp__node_repl__js` 调用读取结果 `_meta["zcode/nodeReplBrowserPreload"]`。

| 指标（N=12，单位 ms） | 中位数 | 平均 | 最小 | 最大 |
| --- | --- | --- | --- | --- |
| 宿主预注入总耗时 `durationMs`（import + setup） | 6.50 | 6.53 | 4.26 | 9.88 |
| 其中动态 `import(browser-client.mjs)` `importMs` | 4.96 | 4.89 | 3.11 | 6.05 |
| 其中 `setupBrowserRuntime({ globals })` `setupMs` | 1.23 | 1.64 | 0.85 | 4.92 |

对照与说明：

- 同期旧式显式 bootstrap（cell 内 `await import` + `setupBrowserRuntime`，N=12）在 cell 内用 `Date.now()`
  量得中位数 5 ms（平均 7.33 ms，范围 3–28 ms，1 ms 精度）；MCP 调用 wall time 中位数 127.21 ms，
  无 broker 裸调用中位数 113.21 ms（含 Worker 启动）。
- 带 broker 预注入的 MCP 调用 wall time 中位数 140.20 ms（范围 106.81–208.59 ms）；该值含 Worker 启动
  抖动，与预注入无关的部分更大，不作为预注入耗时口径；宿主固定开销以 `_meta` 的 `durationMs` 为准。
- 主线程冷 import 同一产物（query 破缓存，N=5）中位数 2.53 ms；Worker 内每次调用都是新模块图，
  因此预注入的 import 段约 3–6 ms。
- 结论：每次带浏览器 broker 的 `js` 调用新增约 6.5 ms 宿主固定开销，换掉的是模型每轮输出的约 10 行
  bootstrap（节省的模型输出 token 与端到端收益由 Ticket 11 的 A/B 单独测量）；成本确实从模型输出转移到了
  宿主，并未消失。所有 12 次调用 `status: "ready"`、`applications: 1`。
