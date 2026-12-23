# Chrome 扩展 Browser Backend 规格

> 状态：P0 已实现（2026-11-18）。
>
> 上位规格：`2026-07-10-browser-use-spec.md` §10（Extension backend）、
> `2026-07-12-browser-use-runtime-semantics-spec.md`。

## 1. 功能摘要

用户在自己的 Google Chrome 或 Microsoft Edge 里加载「ZCode 浏览器连接器」扩展后，Browser Use 在内置浏览器
（`iab`）之外多出 `type: "extension"` 的 backend（每个连上的浏览器用户资料一个）。模型继续使用同一套
`agent.browsers` 对象图，操作的是用户真实浏览器里的标签页，因此可以直接使用该用户资料里的登录状态。
其他 Chromium 浏览器（Brave、Opera 等）理论上可加载同一扩展，但未验证，设置里也不提供选项。

```text
model
  -> mcp__node_repl__js -> browser-client（同一套对象图）
  -> interaction/browserExecute（CLI → Desktop，现有协议）
  -> Host BrowserControlMainBridge（按 browserId 路由）
  -> Main ChromeExtensionBrowserBackend（会话与 tab 归属的唯一事实源）
  -> 复用内置浏览器 executeBrowserCommandOnView（ControlledView 适配）
  -> ws://127.0.0.1:4782x/zcode-browser-bridge/v1
  -> Chrome 扩展 service worker（无业务状态，只做 tab 管理与 CDP 透传）
  -> chrome.debugger（CDP 1.3）-> 页面
```

## 2. 固定边界

| 问题                      | 结论                                                                                                                    | 原因                                                              |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| 页面语义在哪实现          | Desktop main，复用内置浏览器 executor                                                                                   | 快照、locator、可信输入、截图归一化只有一份实现；扩展很少需要发版 |
| 扩展职责                  | tab 生命周期 + `chrome.debugger` CDP 透传 + 事件回推                                                                    | MV3 service worker 随时被回收，不能持有业务状态                   |
| 传输                      | 127.0.0.1 WebSocket；扩展是 client，Desktop main 是 server                                                              | Main 天然单例；不需要额外常驻进程和 native host 安装              |
| 端口                      | 依次尝试跨 4,096 端口段的候选列表：原始段 47821–47824 在前，其后 37821、37822、57821、57822；扩展同时连接全部可达实例 | 正式版、开发版可以并存；Windows 11 + WSL2 `networkingMode=mirrored` 会在 WSL 启动时动态划走一段连续 4,096 个宿主端口（实测 44620–48715，`netstat` 与 `netsh excludedportrange` 都看不到，bind 直接 `EADDRINUSE`），连续 4 个端口会被整段覆盖。跨段后任何单次保留都至少留下两个可用段；原始段保留在前以兼容已安装扩展（`docs/adr/0006-external-browser-bridge-cross-band-ports.md`） |
| backend 身份              | `extension:<扩展安装实例 ID>`；同一实例重连时 generation +1                                                             | 一个 Chrome 用户资料一个 backend；旧代次对象不能漂移到新连接      |
| 默认选择                  | 由设置「默认浏览器」决定（内置浏览器 / Google Chrome / Microsoft Edge，默认内置浏览器，见 §5.1）；对话里明确指定的浏览器优先于设置 | 用户决定 AI 是否默认操作其个人浏览器                              |
| Agent tab 放在哪          | 每个 ZCode 实例一个专用 Chrome 窗口（`focused:false`），tab 放进「ZCode」分组                                           | 不改变用户自己窗口的活动标签页；专用窗口里的活动 tab 不被后台节流 |
| 用户已打开的 tab          | 只能 `user.openTabs()` → `user.claimTab()` 显式认领                                                                     | 不读取、不控制用户没有指向的页面                                  |
| 回合结束                  | 解除该会话全部 tab 的调试；tab 与会话归属保留，下一条命令自动重新 attach                                                | Chrome 的调试提示栏只在 ZCode 实际操作时出现                      |
| `tabs.finalize({ keep })` | 与 IAB 同语义：只标记 `deliverable`/`handoff` 并解除调试，遗漏的 tab 不关闭；未知 id 报错                               | 三类 backend 合同一致                                             |
| `tab.close()`             | ZCode 打开的 tab 关闭；认领的用户 tab 只交还（解除调试、移出分组）不关闭                                                | 不销毁用户自己的页面                                              |
| `closeSession`            | 解除调试并忘记会话；`closeTabs: true` 时关闭 ZCode 打开的 tab                                                           | 与 IAB 的 dwf 子会话语义一致                                      |
| 用户点调试提示栏「取消」  | 该 tab 标记为用户已停止；后续命令失败并提示先征求用户同意，不静默重连                                                   | 尊重用户的明确中断                                                |
| 断线                      | descriptor 立即下线；会话与 tab 归属保留到同一实例重连                                                                  | 扩展 service worker 重启不应让模型手里的 tab 全部失效             |
| 安装                      | v1 未上架商店：扩展随 App 打包，设置页同步到数据目录并引导开发者模式下加载该目录（步骤见 §8）                           | 商店上架需要独立审核流程                                          |
| E2E                       | `ZCODE_E2E_RUN_ID` 存在时不监听扩展端口                                                                                 | 开发机 Chrome 装了扩展会改变测试的 browser discovery              |

## 3. 组件与文件

| 组件       | 位置                                                          | 职责                                                                                                               |
| ---------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| 扩展       | `packages/desktop/resources/chrome-extension/`                | MV3；`debugger`/`tabs`/`tabGroups`/`storage`/`alarms` 权限；固定 `key`，扩展 ID `ofnaepbiekfnncjlhlplgnoiogkcjhpg`；图标规则见 §8 |
| 线协议     | `main/browserView/chromeExtension/chromeExtensionProtocol.ts` | 消息 schema（入站全部 zod 校验）、端口、路径、扩展 ID 白名单                                                       |
| 连接       | `chromeExtensionConnection.ts`                                | 请求/响应关联、超时、取消、心跳、断线收口                                                                          |
| Server     | `chromeExtensionBridgeServer.ts`                              | 监听、Host/Origin 校验、hello 握手                                                                                 |
| Tab 适配   | `chromeExtensionTabView.ts`                                   | 把扩展 tab 适配成 `ControlledView`（URL/标题缓存、导航等待、弹窗跟踪）                                             |
| Backend    | `chromeExtensionBrowserBackend.ts`                            | descriptor、会话/tab 归属、生命周期命令、页面命令串行化                                                            |
| 设置页 IPC | `chromeExtensionIpc.ts`                                       | 状态查询与推送、扩展目录同步与打开                                                                                 |
| Host 路由  | `host/browserControlMainBridge.ts`                            | `list()` 合并 IAB 与扩展快照；`execute()` 按 browserId 转发                                                        |

## 4. 线协议

握手：

```text
扩展                                   Desktop main
 │ GET /zcode-browser-bridge/v1/ping ──▶ │  { app:"zcode", protocolVersion:1, appName }
 │ WS upgrade（Origin=chrome-extension://<白名单 ID>，Host=127.0.0.1:<port>）
 │ ── hello { protocolVersion, extensionVersion, instanceId, browserName, browserVersion } ──▶
 │ ◀── welcome { app:"zcode", protocolVersion, appName }
 │ ◀── request { id, method, params } / ── response { id, result | error{code,message} } ──▶
 │ ── event { event, params } ──▶
 │ ── ping ──▶ / ◀── pong   （扩展每 20s；Desktop 另有 15s WebSocket ping，连续两次无 pong 断开）
```

先 `fetch /ping` 再开 WebSocket：直接连接无人监听的端口会在扩展错误页留下无法捕获的连接错误。

Desktop → 扩展的方法：

| 方法                                  | 作用                                                               |
| ------------------------------------- | ------------------------------------------------------------------ |
| `tabs.create`                         | 在 ZCode 专用窗口新建 tab 并放进「ZCode」分组                      |
| `tabs.get` / `tabs.list`              | 读取 tab 信息（url、title、分组、尺寸、最近访问时间）              |
| `tabs.activate`                       | 在所属窗口内激活 tab（不抢系统焦点）                               |
| `tabs.reveal`                         | 激活 tab 并把窗口带到前台（预留给可见性能力）                      |
| `tabs.close`                          | 解除调试并关闭 tab                                                 |
| `tabs.release`                        | 解除调试并移出 ZCode 分组，tab 保留                                |
| `debugger.attach` / `debugger.detach` | attach 前拒绝 `chrome://`、扩展页、商店页等受限页面                |
| `debugger.send`                       | `chrome.debugger.sendCommand({tabId, sessionId?}, method, params)` |

扩展 → Desktop 的事件：`debugger.event`、`debugger.detached`（含 `reason`）、`tabs.updated`、`tabs.removed`。

稳定错误码：`tab_not_found`、`attach_failed`、`not_attached`、`restricted_url`、`bad_request`。Desktop 只按错误码分支，
不解析错误文本。

## 5. 状态归属与时序

```text
Main ChromeExtensionBrowserBackend（唯一事实源）
 ├─ browsers: Map<browserId, { generation, connection, sessions }>
 │   └─ sessions: Map<workspaceKey␀remoteSessionId␀sessionId, { tabs, activeTabId }>
 │       └─ tab: { tabId:"chrome-tab:<id>", ownership: agent|claimed, lifecycle, userCancelled, view, queue, axNodeIds? }
 └─ retainedSessions: 断线期间保留的会话（同一实例重连后恢复）
Host：只缓存 descriptor 快照（init 带全量 + 变更消息带全量）
扩展：只记录「tab → 哪个端口在调试」与专用窗口/分组 id（storage.session）
```

回合与重连时序：

```text
turn N:  newTab → attach → Page.enable → navigate/snapshot/click …
turnEnded ─▶ 全部 tab detach（提示栏消失，归属保留）
turn N+1: 任一页面命令 ─▶ ensureAttached（重新 attach + Page.enable）─▶ 执行

扩展 SW 重启 / 网络断开：
connection.close ─▶ descriptor 下线（Host 收到空快照）─▶ sessions 进入 retained
扩展重连（同 instanceId）─▶ generation+1 ─▶ sessions 恢复、view 绑定新连接
旧 generation 的命令 ─▶ backend_unavailable（模型重新 list）
list ─▶ 先读 tabs.list，断线期间被关掉的 tab 移出会话
```

用户中断：

```text
用户点调试提示栏「取消」─▶ chrome.debugger.onDetach(reason=canceled_by_user)
 ─▶ debugger.detached 事件 ─▶ tab.userCancelled = true
 ─▶ 之后针对该 tab 的命令返回 backend_unavailable（提示征求用户同意），不自动重连
```

并发：同一 tab 的页面命令串行执行；`cancelRequest` 按 requestId 中断；超时或断线时已下发的副作用命令标记
`sideEffect: "uncertain"`。

### 5.1 默认浏览器设置

设置键 `browserUseDefaultBrowser: "iab" | "chrome" | "edge"`，默认 `"iab"`，只存本机 base host 的 `setting.json`
（设置页在远端 workspace 下渲染时也写本机）。它是「用户没指定浏览器时用哪个」的唯一事实源。读取时无法识别的值按
`"iab"` 处理，不让整份设置校验失败（回滚到旧版本、或旧版本读到新版本新增的取值时都成立）。

`chrome` / `edge` 对应扩展握手上报的浏览器名（`metadata.browserName`）：`Google Chrome` / `Microsoft Edge`。
映射只有一份：`packages/shared/src/browser-use/backend.ts` 的 `BROWSER_USE_DEFAULT_BROWSER_NAMES`。

```text
设置页 ──useSettings.update（本机 base host）──▶ setting.json
CLI agent.browsers.getDefault()/getForUrl()
 ─▶ interaction/browserList ─▶ Host list()：每次现读设置，不缓存
     设置为 chrome/edge 时，给返回的每个 descriptor 加 metadata.defaultBrowserName = "Google Chrome" / "Microsoft Edge"
 ◀─ descriptors ─ CLI 纯函数选择：只认 type=extension 且 metadata.browserName 等于该值的浏览器
```

选择规则（`apps/zcode-cli/packages/core/src/browser-client/selection.ts`）：

| 情况                   | `defaultBrowserName` 缺省（原规则）                              | `defaultBrowserName = <浏览器名>`                                              |
| ---------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `get(idOrType)`        | 不受设置影响                                                     | 不受设置影响                                                                   |
| `getDefault()`         | IAB → 首选 extension → 任一 extension → 其余                     | 只在该浏览器的 extension 中选（首选实例优先）；没有时报错                      |
| `getForUrl(url)`       | 本地地址走 IAB；否则按本会话已有 tab 匹配；无匹配走 `getDefault` | 只在该浏览器的 extension 中按已有 tab 匹配，本地地址也一样；没有时报错         |
| 该浏览器未连接时的错误 | —                                                                | `backend_unavailable`，提示用户到设置页连接该浏览器；不改用 IAB 或另一个浏览器 |

- 用户在对话里明确要某个浏览器时，模型用 `get()`，设置不起作用。同时连着 Chrome 与 Edge 时，模型按
  `metadata.browserName` 选出 id 再 `get(id)`。
- 设置改变后，从下一次 discovery（下一次浏览器调用）生效；任务进行中改设置，模型可能换到另一个浏览器。
- 同一浏览器的多个用户资料同时连接时，取第一个连上的。扩展 API 无法得知自己所在的用户资料目录；
  通常只在常用的用户资料里安装扩展。
- 扩展从 `navigator.userAgentData.brands` 取浏览器名：跳过 GREASE 项与 `Chromium`，取剩下的第一个品牌，
  没有时才用 `Chromium`。brands 顺序随大版本变化（Chromium 147 把 `Chromium` 排在最前），不能直接取第一个匹配项。
- 旧 CLI 不认识 `defaultBrowserName`，照旧选 IAB；新 CLI 连旧 App 时没有该字段，也照旧选 IAB。协议 schema 不变。

## 6. 能力面

Descriptor：

```ts
{
  id: "extension:<instanceId>",
  generation,
  type: "extension",
  name: "Google Chrome (ZCode extension)",
  capabilities: { browser: [], tab: [] },
  apiSupportOverrides: {
    "BrowserUser.history": false,
    "PlaywrightAPI.waitForEvent": false,
    "PlaywrightDownload.path": false,
    "PlaywrightFileChooser.setFiles": false,
    "PlaywrightLocator.downloadMedia": false,
    "CUAAPI.downloadMedia": false,
    "DomCUAAPI.downloadMedia": false,
  },
  metadata: { provider: "zcode-chrome-extension", extensionVersion, browserName, browserVersion },
}
```

支持：tabs list/new/get/selected/close/finalize、`user.openTabs`/`claimTab`、markDeliverable/markHandoff、
goto/back/forward/reload、DOM snapshot、Playwright locator/wait/evaluate、ref 快照与点击/输入/按键、CUA 鼠标键盘滚动拖拽、
截图（Retina 下降采样到 CSS 像素）、viewport 设置、JS 弹窗、AX Fast Path 状态读取、动作与 batch（`ax` 的
`state`/`click`/`type`/`batch`，对应 `tab.ax.state()` / `click()` / `type()` / `batch()`，与 IAB 共用
`executeBrowserCommandOnView` 的 `handleAxCommand` 与纯 CDP 核心；「新增节点标记」记忆 `axNodeIds` 归
`ControlledTab`，弹窗取自 `ChromeExtensionTabView.dialog`（每次命令用新鲜闭包 `readDialog = () => tab.view.dialog`
注入，供 `ax state`、单步 `click`/`type` 与 `batch` 在开始前、执行中轮询与每次 CDP 发送前检查），动作/batch 回显的
`nodeIds` 同样写回 `ControlledTab.axNodeIds`）。batch 在同一 `ControlledView.cdp` 会话内按序执行 1–20 步，遇步骤错误、
JS 弹窗、导航/URL 变更或新 tab 立即安全中止并返回摘要与最新状态。单步 `click`/`type` 与 `ax state` 遇弹窗同样立即安全中止：
弹窗绝不自动 accept；单步返回 `ok: true` + `action.aborted: true` + `action.abortReason: "dialog"` + `action.dialog`，
`ax.dialog` 为该弹窗且状态为顶部 `[dialog <type>: "<message>"]` 的部分状态（`nodeIds: []`）；弹窗期间 `ax state` 不阻塞并
返回同样的部分状态；显式 `handleDialog` 后 `ChromeExtensionTabView.clearDialog()` 清空并恢复完整状态。

新 tab 检测：实测 Edge 159 `chrome.debugger` 主会话调用 `Target.getTargets` 返回 `-32000 Not allowed`，因此扩展 backend
在 `opts.ax.newTabProbe` 注入基于 `connection.request("tabs.list")` 的前后快照对比（`tabs.list` 查询全部 normal 窗口，
新 tab 回传 `tabId: "chrome-tab:<chromeTabId>"` + url/title），核心优先使用探针而不是必败的 `Target.getTargets`。

AX 动作在扩展链路上遵循既有输入规则：`ChromeExtensionTabView.dispatchKeysViaCdp = true`，因此 `type` 的
`Input.insertText` 与末字符 `Input.dispatchKeyEvent`（`rawKeyDown` + `char` + `keyUp`）直接走 CDP；
实测 Edge 159 `chrome.debugger` 仅在 `keyDown` 上带 `text` 不会插入字符，必须显式发 `char` 事件。
click/type/batch 均为有副作用命令：扩展 backend 取消/超时按 `sideEffect: "uncertain"` 上报；`ax state` 保持只读。
settle 监视器（MutationObserver + fetch/XHR）在扩展主会话经 `Runtime.evaluate` 安装/轮询/清理，导航后旧监听自然失效。

AX 状态读取的已知盲区：`ChromeExtensionTabView` 丢弃带 `sessionId` 的子会话事件，`chrome.debugger`
主会话也看不到跨站 OOPIF 子 frame 的 `Page.getFrameTree` 条目；`readAxState` 检测到 iframe 的
`DOM.describeNode` frameId 不在主会话 frame tree 时，在状态 `text` 末尾如实标注
`… N child frame(s) not observed (cross-origin/OOPIF): content, dialogs and child-session events are invisible …`，
不伪造完整状态。**弹窗盲区**：`tab.view.dialog` 只跟踪主会话（无 `sessionId`）的 `Page.javascriptDialogOpening` 事件，
跨站 OOPIF 子 frame 自己的子会话里打开的弹窗不会进入 `readDialog`，因此单步/批次/状态读取无法据此中止该子 frame 弹窗；
文档如实说明该盲区，不宣称能看见子 frame 弹窗。弹窗真实打开期间 CDP 查询会挂起（Edge 159 实测），弹窗安全中止
（单步动作、`ax state` 与 batch）由 Ticket 07 接通；`handleDialog` 走主会话 `Page.handleJavaScriptDialog` 并清除弹窗。

不支持（按 manifest 隐藏或返回 `capability_unsupported`）：下载、文件上传、浏览历史、录屏、可见性能力。

模型文档：`browser-use-plugin/docs/chrome-extension.md` 仅在选中 `extension` backend 时进入 `browser.documentation()`；
`control-browser` skill 只在用户明确要求或需要 Chrome 登录态并获同意时选择 `extension`。

## 7. 安全模型

- Server 只监听 127.0.0.1；HTTP 与 WebSocket 都校验 `Host: 127.0.0.1:<port>`，阻止 DNS rebinding。
- WebSocket 升级要求 `Origin` 为白名单内的 `chrome-extension://<id>`。网页无法伪造 `Origin`，其他扩展的 Origin 不在白名单内。
- 入站消息全部经 zod schema 校验；未知消息丢弃。
- 扩展只 attach ZCode 打开或用户显式认领的 tab；受限页面拒绝 attach。
- 不读取 Cookie、密码或浏览历史；`user.openTabs()` 只返回 http(s) 页面的 url/title/分组。
- 已知边界：同一操作系统用户下的恶意本机进程可以抢先占用端口冒充 ZCode，或伪造 Origin 连接。该进程本身已能读取
  Chrome 用户资料，P0 不防护。后续可用 native messaging 做首次握手并下发一次性配对密钥，让扩展验证 server 身份。

## 8. 设置页

设置 → 浏览器控制（英文界面为 Settings → Browser Use）。扩展相关的两行（默认浏览器、外部浏览器连接行）只在桌面端显示，
放在第一张卡片里，紧跟「启用浏览器控制」开关；这张卡片只放这三行，不单独设分区。模型面 skill 与 CLI 错误提示引导用户时使用
「设置 → 浏览器控制 → 默认浏览器」（Settings → Browser Use → Default browser）。

1. 「默认浏览器」下拉：内置浏览器（默认）/ Google Chrome / Microsoft Edge，浏览器用全名显示，写 `browserUseDefaultBrowser`（§5.1）。
   选 Chrome 或 Edge 后，该浏览器未连接时 AI 不会改用内置浏览器，而是提示用户先连接。
   下拉的说明文字只介绍可选项（内置浏览器或 Google Chrome 等外部浏览器）；未连接时的处理由 AI 在对话里告诉用户（§5.1 的错误提示）。
2. 只在选了 Chrome 或 Edge 时出现「控制我的 Google Chrome」/「控制我的 Microsoft Edge」（同样用全名），按该浏览器的连接状态显示：
   - 已连接（有 `browsers[].name` 等于该浏览器名的连接）：只显示「已连接」，不显示说明、步骤和按钮。
   - 未连接：只提示「未检测到扩展。请在 <浏览器全名> 中安装「ZCode 浏览器连接器」扩展。」，再给出该浏览器的安装步骤、
     扩展目录路径与「打开扩展文件夹」按钮。步骤以「在浏览器中打开 …」开头，写清开关和按钮在页面上的位置（2026-11-24 在 Chrome 157、Edge 157 的
     中、英、日、韩、俄界面下逐一核对，按钮名照抄浏览器当前文案）：
     - Chrome：打开 `chrome://extensions`，打开页面右上角的「开发者模式」，再点左上角出现的「加载未打包的扩展程序」，选择下面的文件夹。
     - Edge：打开 `edge://extensions`，打开左侧栏底部的「开发人员模式」，再点页面上方「开发人员选项」里的「加载解压缩的扩展」，选择下面的文件夹。
     步骤里的扩展页地址（`chrome://extensions` / `edge://extensions`）可以点击：
     - macOS：Main 用 `open -a "<浏览器全名>" <地址>` 在该浏览器里直接打开扩展页。
     - Windows、Linux，或 macOS 打开失败：Main 把地址写入剪贴板，界面提示「已复制，粘贴到浏览器打开」。
     原因（2026-11-24 实测 + Chromium 源码 `chrome/browser/ui/startup/url_util.cc` 的 `ValidateLaunchUrlWebUnsafe`）：
     浏览器只接受命令行传入的 http/https/file/about:blank，`chrome://`、`edge://` 内部页会被丢掉、改开新标签页，
     这条检查不分平台；macOS 的 `open -a` 走系统 URL 事件，不经过这条检查。Windows、Linux 只能走命令行，所以改为复制。
     「已安装」以「已连接」判断，不读取浏览器的用户资料文件；装了扩展但浏览器没开时同样显示未检测到。
   - 本机端口全部被占用（`listening=false`）：提示关闭多余的 ZCode 实例后重启。
3. 默认浏览器选「内置浏览器」时，卡片底部常驻一行「连接 Google Chrome 或 Microsoft Edge」，让用户不切换默认浏览器也能装扩展、看到连接状态。
   默认浏览器语义不变：这一行只读连接状态，不写 `browserUseDefaultBrowser`，§5.1 的选择规则不受影响。
   - 至少有一个外部浏览器已连接（`browsers[].name` 命中 `Google Chrome` 或 `Microsoft Edge`）：只显示绿色「已连接」，并在下方列出已连接的浏览器全名；不显示安装步骤、目录和按钮。
   - 都没有连接且桥接在监听：提示「未检测到扩展。请在 Google Chrome 或 Microsoft Edge 中安装「ZCode 浏览器连接器」扩展。」，
     再按 Chrome、Edge 各给一段安装步骤（复用第 2 条的步骤文案与可点击的扩展页地址）、扩展目录路径与「打开扩展文件夹」按钮。
   - 本机端口全部被占用（`listening=false`）：与第 2 条一致，提示关闭多余的 ZCode 实例后重启。
   - 平台不提供 `getChromeExtensionBridgeStatus` / `openChromeExtensionDirectory`（如手机远控的 Web 端）：不渲染这一行，与第 2 条一致。
   - 这一行与第 2 条互斥：默认浏览器选外部浏览器时只显示第 2 条的按浏览器连接行。行内 test id 用 `settings-browser-external-connection-row`，
     与按浏览器区分的 `settings-browser-extension-row-<浏览器>` 分开，避免既有 E2E 的「选内置浏览器时不显示连接行」断言被这一行命中。

- 「打开扩展文件夹」：把随包扩展同步到 `<ZCode 数据目录>/v2/browser-extension` 后在文件管理器中打开。Chrome 与 Edge 用同一个目录，所以目录名不带浏览器名（随包目录仍是 `resources/chrome-extension`）。
- 状态来源：Main 的 backend；连接行（第 2、3 条）挂载时读取一次，之后只接收连接/断开推送，不轮询。
- App 启动时若该目录已存在且版本不同，自动同步到当前版本；用户需要在浏览器扩展页点「重新加载」才会用上新版本。
- 扩展图标：所有图标用同一份图案，即应用图标裁成圆角方块、字母放大到约占方块宽度的 75%，各处字母比例一致。
  浏览器把工具栏图标固定画成 16pt，扩展只能改画布里图案的大小，所以工具栏用的 `action.default_icon`
  （`icons/action16|24|32.png`）铺满画布；弹出页标题栏直接用 `action32.png` 按 16px 显示，与工具栏图标同大；
  扩展管理页与商店用的 `icons`（`icons/icon16|32|48|128.png`）在同一图案外保留四周留白。

## 9. 验收

可重复的真实浏览器验收：`pnpm --filter @zcode/desktop test:chrome-extension-bridge-smoke [-- --headed] [--channel=msedge]`

Playwright 启动的 Chromium（默认）或本机 Microsoft Edge（`--channel=msedge`）加载真实扩展，连接真实 server，
backend 执行与模型相同的 `BrowserCommand`。扩展会连接本机所有可达的 bridge，开发机自己的 Chrome 若装了扩展也会连上
脚本的 bridge；脚本从扩展 `storage.local` 读出实例 ID，只认自己启动的浏览器。覆盖：

1. 安全：网页 Origin、其他扩展 Origin、非 loopback Host 的升级请求全部被拒。
2. 扩展连接后出现 `extension` descriptor。
3. newTab → navigate → Playwright domSnapshot → locator fill/click → evaluate。
4. ref 快照 → click → type → press（CDP 键盘）。
5. 截图尺寸等于 CSS viewport（`--headed` 在 Retina 下验证 2x → 1x 降采样）。
6. JS 弹窗：getDialog → handleDialog。
7. AX 状态读取（AX Fast Path）：AX 验收页含 `opacity:0` 假隐藏文本、密码框、隐藏 file input、同源 iframe、跨源 OOPIF iframe、shadow DOM。断言状态含 `AX Name` / `AX Submit` / `Shadow Action` / `Same Frame Button`，不含假隐藏文本、`hunter2` 与隐藏 file input，密码值脱敏为 `[redacted]`；首次读取全部节点带 ` *`，第二次读取无新增标记且 `nodeIds` 稳定；跨源 OOPIF 读不到时状态如实带 `child frame(s) not observed` 盲区标注；与内置侧一致——用真实 Playwright CDP 会话适配 `ControlledView` 走同一个 `executeBrowserCommandOnView("ax")`，归一化节点 id/新增标记后的文本完全相同，并验证 `opts.ax.previousNodeIds` 与 `dialog` 注入生效。
   动作（Ticket 05）：`ax type` 向 AX Name 输入 `ZCode`（`action.kind = "type"`、`settled: true`、`navigated: false`，回显 `textbox "AX Name" = "ZCode"`）；`ax click` AX Submit 触发状态文本 `Submitted ZCode`（`action.kind = "click"`，回显含新文本且新节点带 ` *`，`axAction` 与 `ax.action` 一致）；紧随其后的 `ax state` 无新增标记（回显 `nodeIds` 写回 `ControlledTab`）；显示固定遮罩 `#ax-overlay`（role=dialog、aria-label="AX Overlay"）后点击被覆盖按钮返回 `execution_error`，消息含 `occluded`、`ax-overlay`、`AX Overlay`、「Do not retry node」「re-read state」，隐藏遮罩后恢复；直连 Playwright CDP 路径（第二 window，先用 evaluate 预置 input 值）执行同样的 `ax click` 与遮挡点击：遮挡错误同样点名 `ax-overlay`，click 回显归一化后与扩展输出完全一致。
   batch（Ticket 06）：`ax batch` 执行 type(AX Name→`Batch`)+click(AX Submit) 成功（`action.kind = "batch"`、`completed = total = 2`、`aborted: false`、回显 `Submitted Batch`、`axAction` 与 `ax.action` 一致）；显示遮罩后以被覆盖按钮为第一步 + AX Submit 为第二步的 batch 返回 `abortReason: "step_error"`、`completed: 0`、`abortStepIndex: 0`、`error.code = "execution_error"`（消息含 `occluded by <div#ax-overlay>` 与 `re-read state`），回显仍为 `Submitted Batch`（后续步骤未执行）；点击 AX Popup（`window.open('/second?popup=1','_blank')`）的 batch 经 `tabs.list` 探针检测新 tab，返回 `abortReason: "new_tab"`、`completed: 1`、`action.newTab` 的 url 匹配 `/second?popup=1`、title 为 `Second`，后续 AX Submit 未执行；点击 AX Next（`location.href='/second'`）的 batch 返回 `abortReason: "navigated"`、`completed: 1`、`navigated: true`，回显新页面 `title = "Second"`；随后 navigate 回 `/ax` 继续后续步骤。
   弹窗安全中止（Ticket 07）：在 `/ax` 点击 AX Dialog（`confirm('AX Confirm?')`）的单步 `ax click` 在有限时间（<5s）内返回 `ok: true`、`action.aborted: true`、`action.abortReason: "dialog"`、`action.dialog`/`ax.dialog` = `{ type: "confirm", message: "AX Confirm?" }`、`axAction` 与 `action` 一致、`nodeIds: []`、`text` 第 4 行 `[dialog confirm: "AX Confirm?"]` 且含状态不可用说明；`getDialog` 仍读到该 confirm（未自动处理）；弹窗打开期间 `ax state` 在 <5s 内返回同样的部分状态；显式 `handleDialog(accept: false)` 后页面走 confirm=false 分支（`Dialog dismissed`）、`ax state` 恢复完整（`dialog: null`、`nodeIds` 非空）。
8. turnEnded 解除调试后，下一条命令自动重新 attach 并读取 AX 状态（`ax` 成功且含页面内容）；navigate/back 正常。
9. 用户 tab：listUserTabs 不含 agent tab；claimTab 后可执行命令。
10. 断线重连：generation +1；旧代次被拒；会话 tab 归属保留。
11. finalizeTabs 只标记状态、不关闭遗漏 tab、拒绝未知 id；close 关闭 agent tab、交还认领的用户 tab。
12. 跨端口段回退：原始端口段（47821–47824）全部被占用时，桥接必须落到备用端口段（37821 / 37822 / 57821 / 57822），扩展仍能连上并执行命令。

真实 Chrome 手动验收：在设置页打开扩展文件夹并加载扩展，确认状态变为已连接；在对话中要求「用我的 Chrome 打开某个已登录站点」，
确认在专用窗口的「ZCode」分组中打开且已登录；回合结束后调试提示栏消失。

Microsoft Edge：与 Chrome 用同一份扩展，`key` 算出的扩展 ID 相同，Origin 同为 `chrome-extension://<id>`，
descriptor 名称为「Microsoft Edge (ZCode extension)」。Edge 157 仍接受 `--load-extension`，上面的脚本可直接验收。

Google Chrome 137 起不再支持 `--load-extension`。脚本化验收可用临时资料目录启动 Chrome，带
`--enable-unsafe-extension-debugging` 并通过 `--remote-debugging-pipe`（Playwright `launch` 默认使用 pipe）
调用 CDP `Extensions.loadUnpacked` 加载扩展目录；扩展 ID 由 manifest `key` 固定，与白名单一致。

用户点击调试提示栏「取消」（`canceled_by_user`）目前没有自动化手段（实测从 service worker 调
`chrome.debugger.detach` 不会触发后端可见的 `debugger.detached` 事件），需要手动验收：回合进行中点「取消」，
下一条页面命令（含 `ax`）应报错并提示先征得用户同意，不自动重新 attach。`ax` 与其它页面命令共用
`#tabForCommand` 的 `userCancelled` 前置拒绝，未改变既有语义。

## 10. 已知限制与后续

- 专用窗口被完全遮挡或最小化时，Chrome 可能节流渲染，依赖 rAF 的等待和截图会变慢或超时；后续评估可见性能力
  （`tabs.reveal`）与提示文案。
- 下载、文件上传（`Page.setInterceptFileChooserDialog` + `DOM.setFileInputFiles`）、浏览历史、录屏未实现。
- 跨进程 iframe：依赖 `Target.attachToTarget`，在 `chrome.debugger` 下为尽力而为；AX 状态读取检测到
  OOPIF 子 frame 无法从主会话读取时在 `text` 末尾标注盲区（见 §6），不输出其内容。
- 上架 Chrome Web Store 后，把商店分配的扩展 ID 加入白名单。
- 多 Chrome 用户资料同时连接时，取第一个连上的；不提供按用户资料选择（§5.1）。
- 安全加固：native messaging 首次握手 + 配对密钥（§7）。
- Windows、Linux 的真实 Chrome / Edge 尚未手动验收；验收脚本本身跨平台。
- Edge 加载项商店会分配另一个扩展 ID，上架后要加入白名单。
- 手机远控：extension descriptor 也出现在手机远控会话的 discovery 里，手机上发起的任务同样能驱动桌面上的
  Chrome / Edge（会话隔离键含 `remoteSessionId`）。是否对手机远控隐藏，待产品确认。
- 版本：默认浏览器的选择逻辑在 browser-use 插件随附的 `browser-client.mjs` 里。插件不升版本时，已安装用户
  拿不到新逻辑：设置能保存，但仍按原规则（IAB 优先）选择。
