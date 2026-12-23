# AX Fast Path 规格（状态读取与 click/type 动作）

> 状态：状态读取已实现（Ticket 03 CLI headless；Ticket 04 Desktop 内置浏览器与 External Browser Bridge 双后端接线）；
> click/type 动作、事件驱动 settle、遮挡检测与状态回显已实现（Ticket 05）；batch 多步执行与变化即安全中断已实现
> （Ticket 06：导航/URL 变更、新 tab、JS 弹窗、步骤错误立即安全中止，新 tab 提示与结构化返回）。
> 弹窗安全中止已覆盖单步 click/type 与 `ax state`（Ticket 07：tab 所有者 `readDialog` 回调统一作为弹窗可见性接缝，
> 弹窗出现立即中止在途动作/读取，返回顶部标注弹窗的部分状态，绝不自动 accept；扩展子会话弹窗盲区如实标注）。
>
> 日期：2026-12-19。
>
> 上位规格：`2026-07-07-browser-control-protocol-spec.md`（命令契约）、
> `2026-07-13-cli-headless-cdp-backend-spec.md`（CLI headless backend）、
> `2026-07-07-browser-client-lib-spec.md`（browser-client 对象图）。
>
> 设计依据：`docs/adr/0005-ax-fast-path-with-playwright-fallback.md`；术语以根目录 `GLOSSARY.md` 为准。
>
> 范围：定义 AX Fast Path 的**状态读取**（`ax` 的 `state` 动作）、**click/type 动作**（滚动/命中检测/遮挡、
> 事件驱动 settle、状态回显、失败指引）与 **batch 多步执行**（同一 AX 会话内按序执行 click/type，遇变化立即安全中断）
> 及其在 CLI headless、Desktop 内置浏览器（IAB）与 External Browser Bridge（Chrome/Edge 扩展）三端的端到端贯通。
> Browser Use Profile 由 Ticket 09/10 定义（`2026-12-19-browser-use-profile-spec.md`），本规格不覆盖；compact 技能与
> manifest 语义仅说明本规格执行器已确定性保证的行为（隐藏文本过滤、遮挡检测、settle、状态回显、新 tab 提示、弹窗安全中止）。

## 1. 问题与目标

现有 `playwright.domSnapshot()` 是模型定位的事实来源，但它输出整页语义 DOM、无法区分「真实可见」与
「`opacity: 0` 的假内容」、也不会在动作后自动回显。AX Fast Path 的状态读取要提供一份**精简、可直接
寻址、已过滤假隐藏文本**的页面状态；动作要在**一次调用**里完成滚入可见、命中/遮挡检测、可信输入、
事件驱动 settle 与最新状态回显。

实测事实（Chrome 147，本机真实 CDP，2026-12-19；Edge 159 原始 CDP / `chrome.debugger` 复测，同日）：

| 事实 | 设计含义 |
| --- | --- |
| `opacity: 0` 的文本**出现在** AX 树里（`ignored: false`）；`display:none` / `visibility:hidden` / `aria-hidden` 已被 Chrome 剪掉 | 必须自行做可见性过滤，不能依赖 AX 树 |
| 密码框的 `value` 已被 Chrome 掩码为 `•••••••` | 仍须显式按 `type === "password"` 遮盖，不依赖浏览器行为 |
| 主 frame 的 AX 树不含任何 iframe 内容；同源与同站不同源（不同端口）子 frame 在 `Page.getFrameTree` 里，主会话 `Accessibility.getFullAXTree({ frameId })` 可取到；跨站 OOPIF（如 `127.0.0.1` 页内嵌 `localhost`）是独立 target，**不在**主会话 `Page.getFrameTree` 中 | 同源/同站子 frame 无需 `Target.attachToTarget`；OOPIF 子树内容读不到，必须如实标注盲区（见 §2 规则 9） |
| AX 节点顺序不是文档顺序 | 必须按 `childIds` 做 DFS 还原文档顺序 |
| shadow DOM 节点在 AX 树里，但不在 `DOM.getDocument` 里 | 不能用一次性 `querySelectorAll` 批量判定可见性，只能逐节点解析 |
| `Accessibility.getFullAXTree` / `DOM.resolveNode` / `DOM.scrollIntoViewIfNeeded` / `DOM.getContentQuads` / `Page.getFrameTree` **无需 enable 任何 CDP 域**；`Accessibility.disable` 后仍可调用 | 核心不创建需要清理的域状态，只负责释放自己创建的 remote object |
| `DOM.getContentQuads({ backendNodeId })` 返回**主 frame 视口 CSS px** 坐标（iframe 子 frame 节点已含 iframe 偏移）；shadow DOM 节点同样可取到；该坐标可直接喂给 `Input.dispatchMouseEvent` | 点击点统一取最大四边形的中心；命中检测在目标自己的 document 里用 `getBoundingClientRect` + `elementFromPoint`（iframe 子 frame 自身坐标系正确） |
| `document.elementFromPoint` 在 shadow DOM 上只返回 host；沿 `host.shadowRoot.elementFromPoint(x, y)` 可穿刺到真正接收事件的元素 | 命中检测必须逐层穿刺 shadow root，否则 shadow 内的按钮会被误判为「被 host 遮挡」 |
| `DOM.scrollIntoViewIfNeeded` 只做最小滚动：目标在页底时会被固定底栏挡住，居中重滚（`scrollIntoView({block:"center"})`）后可点击 | 被遮挡时先居中重滚并复检；仍遮挡才报精确错误 |
| `Input.insertText` 替换当前选区并派发 `beforeinput`/`input`；`Input.dispatchKeyEvent` 的 `rawKeyDown` + `char` + `keyUp`（或 `keyDown` 带 `text`）都派发 `keydown/keypress/input/keyup` | 先全选已有内容，再 `insertText` 前缀、末字符走真实按键（触发自动补全） |
| Edge 159 经扩展 `chrome.debugger` 转发时，仅在 `Input.dispatchKeyEvent` 的 `keyDown` 上带 `text` **不会插入字符**；显式 `rawKeyDown` + `char` + `keyUp` 在原始 CDP 与扩展两条链路都会插入并派发完整按键事件 | 核心的末字符按键固定用 `rawKeyDown` + `char` + `keyUp` 三段 |
| CDP `Input.dispatchKeyEvent` 按整个窗口焦点路由（现有 `browserCommandInput.ts` 注释）：内置浏览器 guest 与宿主共用窗口；扩展 tab 是独立标签页 | AX 键盘派发遵守既有规则：扩展与 CLI headless 走 CDP `Input.*`；IAB 走 `sendInputEvent`（`dispatchKey` 负责跨进程 iframe 会话解析） |
| Edge 159 原始 CDP 与 `chrome.debugger` 复测（2026-12-19）：**真实 JS 弹窗打开期间** `Page.getFrameTree` / `Accessibility.getFullAXTree` / `Runtime.evaluate` 均挂起，只有 `Page.handleJavaScriptDialog` 立即返回；Ticket 03 的「不阻塞」结论未能在真实弹窗下复现（当时大概率是弹窗被监听器自动关闭） | 状态读取与动作期间若弹窗真实阻塞，不能宣称可安全返回；弹窗阻塞时的安全中止与部分状态回退由规则 25/26 覆盖（Ticket 07）。backend 已知弹窗仍经 `dialog` 注入结果顶部 |
| 扩展 `chrome.debugger` 主会话与 Playwright `newCDPSession(page)` 的 OOPIF 行为一致；扩展 `ChromeExtensionTabView` 丢弃带 `sessionId` 的子会话事件 | 扩展侧子 frame 内容、弹窗与导航信号可能不可见，状态必须标注盲区，不伪造确定性 |
| AX 状态属性是字符串（`checked="true"`、`disabled=true`、`expanded=false`、`selected`） | 渲染时按字符串解析，不假定布尔 |
| 节点 `backendDOMNodeId` 跨 frame 不冲突、多次调用稳定 | 可直接作为模型可见的节点标识 |
| 真实 JS 弹窗打开期间 Playwright page CDPSession 的 `Runtime.evaluate` / `Page.getFrameTree` / `Input.dispatchMouseEvent`(mouseReleased) / `session.detach()` 挂起，而 `Target.getTargets` / `Page.getNavigationHistory` 立即返回（Chrome 147，2026-12-19） | 状态读取、单步动作与 batch 共用 `readDialog` 弹窗观察器立即中止；弹窗阻塞时的部分状态用 `Page.getNavigationHistory` 取 url/title；CLI adapter 有界 detach |
| CLI headless 的弹窗表由 `ManagedCdpSession` 的 Playwright `page.on("dialog")` 监听器更新（有监听器时 Playwright 不会自动 dismiss 弹窗）；它不依赖 CDP `Page.javascriptDialogOpening` 事件 | tab 所有者层 `readDialog` 回调统一提供弹窗可见性（三端一致）；`handleDialog` 显式 accept/dismiss 后清表 |
| Playwright page CDPSession 与 Electron `webContents.debugger` 的 `Target.getTargets` 可用且新 page target 带 `openerId`；Edge 159 `chrome.debugger` 主会话调用返回 `-32000 Not allowed` | 新 tab 检测默认走 `Target.getTargets`，扩展 backend 注入基于 `tabs.list` 的 `AxTabListProbe` |

## 2. 产品规则

1. 状态输出是**精简文本**：每行一个节点，形如 `[<id>] <role> "<name>"`（有值/状态时追加），供模型直接读。
2. 节点标识是 CDP `backendDOMNodeId`（整数），后续动作凭它寻址。
3. **过滤**：不输出 `checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })` 为 false 的节点
   （含祖先 `opacity: 0` 的后代），不输出隐藏的 `input[type=file]`。
4. **脱敏**：密码类字段的值不进入状态输出，也不进入日志、动作结果或错误信息。
5. 输出包含标题、URL、加载态与（backend 已知的）JS 弹窗。
6. 超长时保留头部与尾部（尾部覆盖弹窗与底栏按钮），并在输出中标注被裁剪。
7. 状态读取（`action: "state"`）是**只读**命令：不改变页面状态，不触发副作用分类里的 `uncertain`。
8. AX 树看不到的目标（canvas、无语义控件）如实缺席；模型按逃生舱规则改用 Playwright Fallback，本规格不提供兜底。
9. **盲区如实标注**：`DOM.describeNode` 能给 iframe 节点描述出 `frameId`、但该 frame 不在主会话
   `Page.getFrameTree` 中（跨源/OOPIF 子会话）时，在状态文本末尾输出
   `… N child frame(s) not observed (cross-origin/OOPIF): content, dialogs and child-session events are invisible …`，
   不把「没看到」当作「不存在」；不新增结构化字段，模型直接读 `text`。
10. **click**：凭节点标识寻址；先 `DOM.scrollIntoViewIfNeeded` 滚入可见，再在目标中心做命中检测：
    命中元素是目标本身或其后代才算可点（shadow DOM 逐层穿刺）。被遮挡（如固定头栏/底栏/toast）或不在视口时
    **居中重滚一次并复检**；仍遮挡/不可命中则**不派发点击**，返回精确错误：点名遮挡元素
    （tag / `#id` / `role` / `aria-label` / 文本片段）并给出模型可操作指引（不要重试同一 node id、重新取状态、
    改点遮挡元素或换目标）。通过后按 `DOM.getContentQuads` 最大四边形中心派发可信左键点击
    （mouseMoved → mousePressed → mouseReleased）。
11. **type**：凭节点标识寻址并按目标类型分流：
    - 原生 `<select>`（含目标是其 `<option>`）：按 value 精确 → label/文本精确 → 忽略大小写的 label/文本顺序匹配选项，
      设置选中态并派发 `input` + `change`；无匹配时错误列出可用选项（前 12 项）与指引。
    - 原生日期/时间输入（`date`/`time`/`datetime-local`/`month`/`week`）：`focus` 后用原生 value setter 写入并派发
      `input` + `change`，不经点击（避免打开原生选择器）；浏览器拒绝的值报错并说明期望格式
      （`YYYY-MM-DD` 等）与指引。
    - 文本字段（`input` 文本类 / `textarea` / `contenteditable` / 包含可编辑控件的 `role=combobox` 或 `role=textbox` 容器）：
      先做与 click 相同的滚入可见 + 遮挡检测并点击聚焦，再 `focus` + 全选已有内容 → 前缀走 `Input.insertText`
      （经输入驱动，见规则 13）→ 末字符走**真实按键事件**（`rawKeyDown` + `char` + `keyUp`）以触发自动补全；
      文本含换行/控制字符时整段走 insertText。Combobox 焦点漂移（前缀输入后焦点被移到 listbox/option）或受控组件
      重渲染导致失焦时，末字符按键前找回焦点并移到末尾；仍拿不到焦点则报错（`sideEffect: "uncertain"`）。
      写完后校验字段值已更新（含密码框时只比较长度/是否变化）：空值或截断以外的失配报错并标记 `sideEffect: "uncertain"`。
    - 只读/禁用控件、非文本/选择/日期控件：明确报错并引导换目标或 Playwright Fallback，不静默成功。
    - 空文本 `""`：全选后按 `Backspace` 清空。
12. **stale 节点**：节点标识已失效（导航/重渲染后）或从未存在时返回 `ref_not_found`，消息说明节点已失效/脱离文档，
    并指引「不要重试同一 node id；用 `tab.ax.state()` 重新取状态」。
13. **键盘/文本派发遵守既有规则**：Desktop 扩展 tab（`ControlledView.dispatchKeysViaCdp === true`）与 CLI headless
    走 CDP `Input.insertText` / `Input.dispatchKeyEvent`；内置浏览器 IAB 与 ZCode 宿主共用窗口焦点，按键走
    `webContents.sendInputEvent`（跨进程 iframe 经 `dispatchKey` 解析会话走 CDP），插字走 `webContents.insertText`
    （缺失时回退 CDP）。核心通过可选的 `AxInputDriver` 接入，未注入时走 CDP。
14. **settle 事件驱动**：动作分发**之前**在页面安装监视器（`MutationObserver` 观察子树 childList/attributes/characterData +
    包裹 `fetch`/`XMLHttpRequest` 记录在途请求），动作后宿主每 ~20ms 读一次快照，直到「在途请求为 0 且距最后一次活动
    已静默 ≥ `quietMs`」且文档就绪（非导航 `readyState !== "loading"`；导航 `readyState === "complete"`）才结束。
    安静窗口与上限分离：默认 `quietMs = 80ms`、`capMs = 800ms`；检测到导航（整页加载/刷新、同文档 URL 变化）后上限放宽到
    `navCapMs = 3000ms`。到达上限返回 `settled: false`，不假装页面已稳定。全程不是固定 sleep；轮询在宿主侧进行，
    `AbortSignal` 可立即中止等待。监视器在 `finally` 中还原页面原始 `fetch`/`XHR.send` 并删除。
    已知边界：document 级 MutationObserver 不进入 shadow root 内部变更；WebSocket/EventSource 等长连接不计入在途请求，
    由 `capMs` 兜底。
15. **状态回显**：动作默认 `returnState: true`——动作 + settle 后在**同一次返回**里带回 `readAxState` 的最新状态
    （带 `previousNodeIds` 计算新增标记、带 backend 注入的 `dialog`），并在 `action` 字段给出动作摘要
    （`kind` / `nodeId` / `navigated` / `settled` / `elapsedMs` / 可选的 `newTab`、`aborted`、`abortReason`、`dialog`）。
    `returnState: false` 跳过状态读取并只返回 `axAction`。状态回显失败（非取消）不把已经发生的动作谎报为失败：
    返回 `ok: true` + `axAction`，不返回 `ax`。因弹窗中止时状态读取同样感知弹窗（阻塞时返回部分状态，见规则 25/26），
    不会挂到命令预算耗尽。只有结果 `ok` 且含 `ax` 时 tab 所有者才把 `nodeIds` 写回记忆；取消/失败不污染下次比较；
    部分状态的 `nodeIds: []` 会清空旧记忆，使下一次状态读取保守地重标新增。
16. **动作副作用分类**：`ax` 的 `action: "state"` 只读；`action: "click"` / `"type"` / `"batch"` 有副作用。六处副作用 allowlist
    同步为 `command.method === "ax" && command.action !== "state"`，取消/超时按 `sideEffect: "uncertain"` 上报。
    动作本身（滚动/命中/输入/settle/回显）在 host 30s 命令预算内完成（最坏约 3s settle + 一次状态读取）。
17. **batch 步骤**：`action: "batch"` 携带有序 `steps`（1–20 步，严格 schema）：`{ kind: "click", nodeId }` 或
    `{ kind: "type", nodeId, text }`。所有步骤在**同一条命令、同一个 CDP 会话**内按序执行，复用 click/type 的
    滚动/命中检测/遮挡检测/原生控件/输入/settle 语义（每步独立 objectGroup 与 settle 监视器、独立 settle 上限），
    不重复整页状态读取，只在批次结束（完成或中止）后回显一次最新状态。
18. **变化即安全中断**：每一步完成后（以及下一步开始前复查延迟发生的变化）依次检测并在首次命中时**立即停止**：
    1. **step_error**：某步抛 `AxActionError`（遮挡、stale 节点、非法格式、只读等）；该步不计入已完成步骤；
    2. **dialog**：步骤开始前、步骤执行中或步骤后侦测到 JS 弹窗（backend 注入的 `readDialog` 回调；CDP 调用挂起期间
       轮询立即拒绝，不等待命令预算）；
    3. **navigated**：settle 判定导航（跨文档加载或 URL 变化），或步骤前后 `location.href` 与批次起始 URL 不一致
       （覆盖 `history.pushState` 等延迟/同文档 URL 变化）；
    4. **new_tab**：`Target.getTargets` 对比批次前快照出现新的 page target（匹配 opener；在本 tab 之外打开的弹窗/新 tab）。
    命中后**绝不执行剩余步骤、绝不复用可能已失效的节点标识**。批次结果返回已完成步骤摘要（`steps` / `completed`）、
    `aborted` / `abortReason` / `abortStepIndex`、错误或新 tab/弹窗信息，以及中止后的最新页面状态；随后必须重新
    `tab.ax.state()` 再继续。
19. **新 tab 提示**：动作期间出现新 tab 时在返回里直接提示 `newTab: { targetId?, tabId?, url, title }`
    （CDP target 信息 `targetId` 或 backend tabId `tabId`，短暂轮询 ≤250ms 等 url/title 就绪；它们都不是可直接 `tabs.get`
    的受控句柄，取用新 tab 仍走 `browser.tabs.list()` / `browser.user.openTabs()` 的既有流程）。batch 遇新 tab 以
    `abortReason: "new_tab"` 中断；单步 `click` / `type` 的 `action.newTab` 同样携带该提示（不中断已完成的单步动作）。
    检测接缝：优先使用 tab 所有者注入的 `AxTabListProbe`（扩展 backend 的 `chrome.debugger` 会话调用
    `Target.getTargets` 被拒：实测 Edge 159 返回 `-32000 Not allowed`，改用扩展 `tabs.list` 前后快照对比）；
    未注入探针时走 CDP `Target.getTargets`（实测 Playwright page CDPSession 与 Electron `webContents.debugger`
    都可用，真实 JS 弹窗阻塞求值期间仍立即返回）。两条路径都不可用时退化跳过检测，不误报。
20. **语义边界**：同一静态表单的确定性 click/type 步骤可以串联在同一个 batch 内；**自动补全（输入会触发异步建议/
    重渲染后目标变化）、跳转、新 tab、弹窗类动作必须是当前批次的终点（最后一步）**——因为一旦这类步骤引发导航/新 tab/
    弹窗，批次立即安全中断，写在后面的步骤不会执行。需要观察自动补全结果或跨页面的下一步时，另起一次 `tab.ax.state()`
    + batch。
21. **batch 返回形状与错误**：步骤错误不让整条命令抛失败（前面步骤已经产生副作用）：返回 `ok: true`，`ax` 状态带
    `action: { kind: "batch", ..., abortReason: "step_error", error: { code, message, sideEffect? }, abortStepIndex }`，
    `axAction` 同步该摘要；模型据 `abortReason` / `action.error.message` 决策。`returnState: false` 只返回 `axAction`
    （仍含 `abortReason` / `error` / `newTab` / `dialog`）。不加 `abortReason` 表示全部步骤完成且未触发中断。
22. **弹窗安全中止（batch）**：弹窗信息由 tab 所有者经 `readDialog` 回调注入（CLI headless `ManagedCdpSession.dialogInfoFor`、
    IAB `pendingDialogs`、扩展 `ChromeExtensionTabView.dialog`）；核心绝不自动 accept 或 dismiss。弹窗阻塞页面求值时
    （实测 `Runtime.evaluate` / `Page.getFrameTree` 挂起，`Target.getTargets` / `Page.getNavigationHistory` 仍可用），
    批次在有限时间内返回**部分状态**：`url/title` 取自 `Page.getNavigationHistory`，`text` 顶部输出
    `[dialog <type>: "<message>"]` 并附状态不可用说明行，`nodeIds: []`，`action.dialog` 与 `ax.dialog` 带弹窗信息。
    取消弹窗由模型显式走 `getDialog` / `handleDialog`。
23. **batch 节点记忆与副作用**：只有结果 `ok` 且含 `ax` 时才把回显（或部分状态）的 `nodeIds` 写回 tab 所有者；
    `action: "batch"` 与 click/type 同属有副作用命令，取消/超时按 `sideEffect: "uncertain"` 上报。
24. **batch 命令预算**：默认每步 settle 上限 800ms（导航放宽 3000ms），最多 20 步，最坏情况仍在 host 30s 命令预算内；
    超时由 host/cancel 路径中止并标记 `uncertain`。
25. **弹窗安全中止（单步 click/type）**：单步动作与 batch 使用同一弹窗观察器：
    - 动作开始前若 `readDialog()` 或静态 `dialog` 已知弹窗打开，**不派发任何输入**，直接以 `abortReason: "dialog"` 返回；
    - 动作执行期间（解析节点、安装/清理 settle 监视器、命中检测、鼠标/键盘派发、settle 求值、状态回显）弹窗出现时，
      观察器在 15ms 轮询周期内拒绝全部在途及后续被观察的 CDP 调用（`AxDialogDetectedError`），动作立即中止，不等待命令预算；
      此时**从未被观察的原始 CDP** 执行有界清理（settle 监视器清理 ≤150ms；对象释放走被观察会话立即拒绝）；
    - 动作完成后的延迟弹窗同样按中止处理（`settled: false`）；
    - 结果是 `ok: true`（动作可能已分发，与 batch 的 `ok: true` + 摘要一致，不把弹窗误报为可重试的失败）：
      `action = { kind, nodeId, navigated, settled: false, elapsedMs, aborted: true, abortReason: "dialog", dialog }`；
      `action.abortReason === "dialog"` 时 `action.dialog` 必有，`ax.dialog` 同步该弹窗；`returnState: false` 时
      `axAction` 仍携带完整摘要（含 `dialog`）；
    - 状态回显按规则 26 弹窗感知（先做 ≤250ms 有界完整读取尝试，被弹窗阻塞则回退部分状态），`text` 顶部输出
      `[dialog <type>: "<message>"]`，`nodeIds: []`；
    - 弹窗保持打开、绝不被自动 accept/dismiss；模型读取 `action.dialog` / 状态后必须显式调用 `getDialog` /
      `handleDialog(accept, promptText?)`（高危确认先征求用户），处理后重新 `tab.ax.state()`，不得复用旧节点标识。
26. **状态读取弹窗感知（`ax state`）**：`readAxState` 在传入 `readDialog` 时：
    - 开始前 `readDialog()` 已报告弹窗：不进行无界求值；做 ≤250ms 有界完整读取尝试（在个别不阻塞求值的环境仍可拿到完整状态），
      失败/超时则用 `Page.getNavigationHistory`（≤250ms，失败时回退 tab 所有者提供的 `fallbackUrl`）构造部分状态；
    - 读取途中弹窗出现：观察器包住全部 CDP 调用，在途求值/树读取立即以 `AxDialogDetectedError` 拒绝并转为部分状态
      （已取得的 `url/title` 用于部分状态头部）；放弃的有界尝试带 cutoff，超时后不再发出后续 CDP 调用；
    - 部分状态形状与 batch 一致：`url/title`、`loading: false`、`text` 前三行为 `url: …` / `title: …` / `loading: false`、
      第四行 `[dialog <type>: "<message>"]`、随后状态不可用说明行，`nodeIds: []`、`omitted: 0`、`unverified: 0`；
      backend 返回时把当前 `readDialog()`（或静态已知弹窗）写入 `ax.dialog`；
    - 未传入 `readDialog` 时保持原行为（仅渲染静态注入的 `dialog` 头部），不宣称能发现运行中的弹窗。
27. **弹窗可见性接缝与盲区**：`ControlledView` / `AxCdpSender` 本身无状态且没有事件通道，**不新增第二条弹窗事件总线**；
    弹窗可见性统一由 tab 所有者持有的 `readDialog: () => AxDialog | null` 回调提供（每次命令用新鲜闭包捕获 tab id：
    CLI headless `session.dialogInfoFor(tab.id)`，由 Playwright `page.on("dialog")` 监听器更新弹窗表；IAB
    `pendingDialogs`，由 `webContents.debugger` 的 `Page.javascriptDialogOpening`/`Closed` 事件更新；扩展
    `ChromeExtensionTabView.dialog`，由扩展主会话 `Page.javascriptDialogOpening`/`Closed` 事件更新）。核心在开始前、
    每次 CDP 发送前同步复查、执行中每 15ms 轮询、结束后复查。扩展 backend 丢弃带 `sessionId` 的子会话事件且主会话
    看不到跨站 OOPIF 子 frame：子 frame 内的弹窗对 `readDialog` 不可见，属于已知盲区；`readAxState` 在 `text` 末尾
    如实标注 `… N child frame(s) not observed (cross-origin/OOPIF): content, dialogs and child-session events are invisible …`，
    文档（`docs/ax.md`、扩展规格）同步说明，不伪造确定性。

## 3. 状态所有者

| 状态 | 唯一所有者 | 生命周期 |
| --- | --- | --- |
| tab 归属、代次、会话隔离 | 各 backend 既有的 tab 所有者（CLI headless 为 `ManagedCdpSession`） | 不变；AX 不新增第二套 tab/session 状态 |
| 「新增节点标记」的记忆（上次输出过的节点 id） | tab 所有者（CLI headless 为 `ManagedCdpTab`） | 单条命令内核心只接收 `previousNodeIds` 并返回本次 `nodeIds`，不自行保存；动作回显的 `nodeIds` 同样由 tab 所有者写回 |
| 核心创建的 CDP remote object | AX 核心（单条命令内） | `finally` 中 `Runtime.releaseObjectGroup` 释放；不假设跨命令保留任何 CDP 状态 |
| settle 监视器（MutationObserver / fetch/XHR 计数） | AX 核心（单条命令内） | 动作前安装在页面唯一键上，`finally` 中还原并删除；导航后旧 document 销毁自动消失 |
| JS 弹窗信息 | tab 所有者（CLI headless 为 `ManagedCdpSession` 的 dialog 表；IAB `pendingDialogs`；扩展 `ChromeExtensionTabView.dialog`） | 核心只通过 `readDialog` 回调轮询/读取，不保存跨命令弹窗状态、绝不自动 accept 或 dismiss；静态 `dialog` 仍可注入状态头部 |

## 4. 接口

### 4.1 命令契约（`packages/shared/src/browser-use/`）

- `command-metadata.ts`：`browserCommandMethodSchema` 保持含 `"ax"`（与判别联合保持同步；该枚举当前无运行时消费方）。
- `commands.ts`：新增嵌套判别联合 `browserAxCommandSchema`（按 `action` 区分）并接入 `browserCommandSchema` 的 `ax` 分支：
  - `{ method: "ax"; action: "state"; maxChars?: number; tabId?: string }`（只读）
  - `{ method: "ax"; action: "click"; nodeId: number; returnState?: boolean; maxChars?: number; tabId?: string }`
  - `{ method: "ax"; action: "type"; nodeId: number; text: string; returnState?: boolean; maxChars?: number; tabId?: string }`
  - `{ method: "ax"; action: "batch"; steps: Array<{ kind: "click"; nodeId: number } | { kind: "type"; nodeId: number; text: string }>; returnState?: boolean; maxChars?: number; tabId?: string }`
  每个变体保持 `.strict()`；`nodeId` 为正整数（CDP `backendDOMNodeId`），`text` 上限 100,000 字符；
  batch `steps` 长度 1–20（`AX_BATCH_MAX_STEPS`）。
- `result.ts`：`browserCommandResultSchema` 的 `ax?: browserAxResultSchema`（含可选 `action`，为单步或 batch 摘要的联合），
  并新增 `axAction?: axCommandActionOutcomeSchema`（`returnState: false` 或状态回显失败时仍返回动作摘要；batch 时也承载完整摘要）。
- CLI 镜像 `apps/zcode-cli/packages/contracts/src/interfaces/browser-control.port.ts`：同步
  `BrowserCommand` 四个 `ax` 变体、`BrowserAxResult.action`、`BrowserAxActionOutcome` / `BrowserAxBatchOutcome` /
  `BrowserAxCommandActionOutcome` 与 `BrowserCommandResult.axAction`
  （手写镜像，无运行时校验，漂移只表现为类型错误或 `capability_unsupported`）。

### 4.2 结果形状

```ts
axNewTabSchema = z.object({
  targetId: z.string().optional(),
  tabId: z.string().optional(),
  url: z.string(),
  title: z.string(),
}).strict();

axActionOutcomeSchema = z.object({
  kind: z.enum(["click", "type"]),
  nodeId: z.number().int(),
  /** 动作后是否发生导航（跨文档加载或 URL 变化）。 */
  navigated: z.boolean(),
  /** 是否在到达上限前等到了安静窗口；false 表示到达上限时页面仍忙或因弹窗中止。 */
  settled: z.boolean(),
  /** 从解析目标到 settle 结束（或弹窗中止）的耗时（不含状态回显）。 */
  elapsedMs: z.number().nonnegative(),
  /** 动作期间出现的新 tab（如有）；不中断已完成的单步动作。 */
  newTab: axNewTabSchema.optional(),
  /** 动作因 JS 弹窗被立即中止时必为 true；未中止时省略。 */
  aborted: z.boolean().optional(),
  /** 单步动作中止原因；目前只有 "dialog"。 */
  abortReason: z.enum(["dialog"]).optional(),
  /** 中止时的 JS 弹窗信息（绝不自动处理）；abortReason === "dialog" 时必有。 */
  dialog: axDialogSchema.optional(),
}).strict();

axBatchStepSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("click"), nodeId: z.number().int().positive() }).strict(),
  z.object({ kind: z.literal("type"), nodeId: z.number().int().positive(), text: z.string().max(100_000) }).strict(),
]);

axBatchStepOutcomeSchema = z.object({
  index: z.number().int().nonnegative(),
  kind: z.enum(["click", "type"]),
  nodeId: z.number().int(),
  navigated: z.boolean(),
  settled: z.boolean(),
  elapsedMs: z.number().nonnegative(),
}).strict();

axBatchAbortReasonSchema = z.enum(["navigated", "new_tab", "dialog", "step_error"]);

axBatchOutcomeSchema = z.object({
  kind: z.literal("batch"),
  /** 已完整执行（分发 + settle）的步骤数，等于 steps.length。 */
  completed: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  steps: z.array(axBatchStepOutcomeSchema),
  aborted: z.boolean(),
  abortReason: axBatchAbortReasonSchema.optional(),
  /** 触发/遭遇中止的步骤下标（0 起；全部完成时省略）。 */
  abortStepIndex: z.number().int().nonnegative().optional(),
  error: z.object({
    code: z.enum(["ref_not_found", "execution_error"]),
    message: z.string(),
    sideEffect: z.enum(["none", "uncertain"]).optional(),
  }).strict().optional(),
  newTab: axNewTabSchema.optional(),
  dialog: axDialogSchema.optional(),
  navigated: z.boolean(),
  settled: z.boolean(),
  elapsedMs: z.number().nonnegative(),
}).strict();

axCommandActionOutcomeSchema = z.union([axActionOutcomeSchema, axBatchOutcomeSchema]);

browserAxResultSchema = axStateSchema.extend({
  url: z.string(),
  title: z.string(),
  loading: z.boolean(),
  text: z.string(),
  nodeIds: z.array(z.number().int()),
  omitted: z.number().int().nonnegative(),
  unverified: z.number().int().nonnegative(),
  /** backend 注入的 JS 弹窗（状态/动作返回时为当前弹窗，含弹窗中止场景）；核心状态对象本身不携带该字段。 */
  dialog: axDialogSchema.nullable().optional(),
  /** 动作命令（click/type/batch）的执行摘要。 */
  action: axCommandActionOutcomeSchema.optional(),
}).strict();
```

- **无法读取的子 frame 盲区**不进入结构化字段，只在 `text` 末尾追加一条说明行（见 §2 规则 9）：
  这样 CLI headless、IAB 与扩展三端对同一页面输出一致的文本，不因 backend 不同伪造完整度。
- Desktop 动作结果形如 `{ ok: true, ax: { ...state, dialog, action }, axAction: action }`；`returnState: false` 或回显失败时
  形如 `{ ok: true, axAction: action }`。`dialog` 是命令返回时 tab 所有者报告的当前弹窗（`action.dialog` 优先，其次新鲜的
  `readDialog()`，最后静态注入；IAB：`pendingDialogs`；扩展：`ChromeExtensionTabView.dialog`；CLI headless：`dialogInfoFor`）。
  `ax state` 返回 `{ ok: true, ax: { ...state, dialog } }`，弹窗阻塞时为规则 26 的部分状态。
- 单步动作因弹窗中止时仍是 `ok: true`（动作可能已分发；不是可重试的失败）：`action.aborted: true`、
  `action.abortReason: "dialog"`、`action.dialog` / `ax.dialog` 带弹窗，`ax.text` 顶部 `[dialog <type>: "<message>"]`。
- 失败结果 `{ ok: false, error: { code: "ref_not_found" | "execution_error" | ..., message, sideEffect? } }`：
  `message` 面向模型给出可操作指引（遮挡元素 / 失效节点 / 格式 / 可用选项 + 不要重试 + 重新取状态）。

### 4.3 核心接缝（受管模块 `packages/shared/src/browser-ax/`）

核心不依赖 Electron、不依赖 Playwright，只依赖一个最小接缝（外加可选的键盘/文本驱动）：

```ts
interface AxCdpSender {
  send(method: string, params?: unknown): Promise<unknown>;
}

interface AxInputDriver {
  insertText?(text: string): Promise<void>;
  pressTextKey?(char: string): Promise<void>;
  pressKey?(key: "Backspace" | "Delete"): Promise<void>;
}

readAxState(input: {
  cdp: AxCdpSender;
  previousNodeIds?: readonly number[];
  maxChars?: number;
  dialog?: AxDialog | null;
  /** tab 所有者注入的弹窗读取回调；提供时状态读取感知弹窗（阻塞时返回部分状态，不挂起）。 */
  readDialog?: () => AxDialog | null;
  /** 弹窗阻塞且 Page.getNavigationHistory 不可用时的 url 回退（tab 所有者已知的当前 URL）。 */
  fallbackUrl?: string;
  signal?: AbortSignal;
}): Promise<AxState>;

// AxActionBaseInput（clickAx/typeAx/batchAx 共用）新增上述 readDialog / fallbackUrl 与可选
// newTabProbe?: { list(): Promise<readonly { id, url, title, tabId? }[] | null> }
// （供 chrome.debugger 等拒绝 Target.getTargets 的 backend 注入 tab 列表探针）。

clickAx(input: AxActionBaseInput & {
  nodeId: number;
  returnState?: boolean;
  settle?: { quietMs?: number; capMs?: number; navCapMs?: number };
  input?: AxInputDriver;
}): Promise<{ state: AxState | null; action: AxActionOutcome }>;

typeAx(input: ClickAxInput & { text: string }): Promise<{ state: AxState | null; action: AxActionOutcome }>;

batchAx(input: AxActionBaseInput & {
  steps: readonly AxBatchStep[];
}): Promise<{ state: AxState | null; action: AxBatchOutcome }>;
```

- 动作失败抛 `AxActionError { code: "ref_not_found" | "execution_error", message, sideEffect? }`；
  backend 把它映射为 `BrowserCommandResult.error`（`ref_not_found` 保留，其余 `execution_error`）。
  batch 内的步骤失败不抛出，而是收进 `action.error` 并返回 `ok: true` + 最新状态。弹窗中止不抛 `AxActionError`：
  batch 以 `abortReason: "dialog"` 表达，单步以 `action.aborted: true` + `abortReason: "dialog"` 表达，两者 `ok: true`。
- 文件划分：`contract.ts`（公共 schema/types/常量/错误类，re-export batch 契约）、`batchContract.ts`（batch schema/types，
  避免 `contract.ts` 超出契约 300 行上限）、`readAxState.ts`（含弹窗感知包装与 `readAxStateForOpenDialog`）、
  `dialogState.ts`（弹窗阻塞时的部分状态构造与有界等待，`readAxState`/`actions`/`batch` 共用）、
  `actionTarget.ts`（节点解析/滚入/命中/遮挡/点击坐标/点击派发）、`actions.ts`（click/type 流程与共享单步执行器、
  输入驱动、原生控件处理、弹窗中止与状态回显）、`typeScripts.ts`（type 使用的页面侧模板脚本）、
  `settle.ts`（页面监视器与事件驱动等待）、`dialogWatch.ts`（弹窗轮询观察器与中止信号错误）、
  `dialogContract.ts`（弹窗 schema）、`targets.ts`（`Target.getTargets` / `AxTabListProbe` 快照与新旧 tab 对比）、
  `batch.ts`（batchAx 编排与中止/部分状态）、`cdp.ts`（CDP 小工具）。每个文件保持 < 800 行。
- CLI headless 通过 `page.context().newCDPSession(page)` 接入（`ax` 已需要 tab 记忆与 session 弹窗，因此仍在
  `adapters/src/browser/index.ts` 的 `executeSessionCommand` 会话级实现，单条命令内创建并 `detach`，`signal` 透传）。
- Desktop 通过 `ControlledView.cdp` 接入：`browserCommandExecutor.ts` 的 `case "ax"` →
  `browserCommandPageHandlers.ts` 的 `handleAxCommand(view, command, done, opts)`；IAB（`browserGuestManager`）
  与 External Browser Bridge（`chromeExtensionBrowserBackend`）共用同一实现与同一核心，不在各自 backend 重写页面语义。
  `executeBrowserCommandOnView` 的 `opts.ax` 携带 tab 所有者提供的 `previousNodeIds`、`dialog` 与 `readDialog`
  （IAB：`() => pendingDialogs.get(tabId) ?? null`；扩展：`() => tab.view.dialog`；CLI headless：`session.dialogInfoFor(tab.id)`）；
  扩展 backend 另注入 `newTabProbe`（`tabs.list` 快照），IAB 与 CLI 不注入（`Target.getTargets` 可用）。
  Desktop 在 `handleAxCommand` 里构造 `AxInputDriver`：`dispatchKeysViaCdp === true`（扩展）不注入、核心走 CDP；
  IAB 注入 `pressTextKey`/`pressKey` → `dispatchKey(view, ...)`（`sendInputEvent`，跨进程 iframe 走会话 CDP），
  `insertText` → `view.webContents.insertText`（`browserGuestManager.toControlledView` 转发 guest.insertText，
  方法缺失时不注入、回退核心 CDP `Input.insertText`）。

## 5. 事件顺序（单条命令内自建自销）

```text
backend.execute(ax state)
  → tab 所有者解析 tab、取出 previousNodeIds、已知 dialog 与 readDialog 回调（新鲜闭包）与 fallbackUrl
  → 创建 CDP 会话（CLI headless；Desktop 用 ControlledView.cdp）
  → readAxState(cdp, previousNodeIds, dialog, readDialog, fallbackUrl)
      0. readDialog() 已报告弹窗 → 跳过无界求值，走 readAxStateForOpenDialog：
         ≤250ms 有界尝试完整读取（cutoff 包装，超时后不再发后续 CDP 调用）→ 失败/超时则
         Page.getNavigationHistory（≤250ms，回退 fallbackUrl）→ 部分状态（顶部 [dialog ...]，nodeIds: []）
      1. 否则以 createAxDialogWatch 包装 cdp 后执行核心读取（弹窗在途出现时全部在途 CDP 调用立即拒绝）：
         Runtime.evaluate            → url / title / readyState
         Page.getFrameTree           → 主 frame + 同会话子 frame 列表
         Accessibility.getFullAXTree → 主 frame；每个子 frame 带 frameId 再取一次
         按 childIds DFS 还原文档顺序；主树中的 Iframe 节点按 DOM.describeNode 的 frameId
         替换为该 frame 的子树；frameId 不在 frames 中（跨源/OOPIF 子会话）则计入盲区
         逐节点 DOM.resolveNode({ backendNodeId, objectGroup }) + Runtime.callFunctionOn
         → { visible, password }；并行执行并受预算约束
         过滤不可见与隐藏文件输入框；密码值遮盖
         渲染精简文本；超长时保留头部与尾部；末尾追加 omitted / unverified / 盲区说明
         finally: Runtime.releaseObjectGroup({ objectGroup })
      2. 读取中弹窗（AxDialogDetectedError）或读取结束时才侦测到弹窗 → 转为部分状态（同步骤 0）
  → 返回 { ok: true, ax: { ...state, dialog: readDialog() ?? dialog } }
  → tab 所有者仅在结果 ok 且有 ax 时保存 nodeIds（部分状态 [] 会清空旧记忆，保守重标新增）

backend.execute(ax click / type)
  → tab 所有者解析 tab、取出 previousNodeIds、已知 dialog 与 readDialog 回调（新鲜闭包）与 fallbackUrl
  → 创建 CDP 会话（CLI headless；Desktop 用 ControlledView.cdp）
  → clickAx / typeAx
      0. 初始弹窗检查：readDialog() 或静态 dialog 非空 → 不派发任何输入，直接返回弹窗中止结果（见步骤 8）
      1. captureAxTargetBaseline（新 tab 基线）；创建弹窗观察器包装 cdp（readDialog 每 15ms 轮询 +
         每次 send 前同步检查）；保留原始 cdp 用于有界清理
      2. executeAxStep（与被观察 cdp；cleanupCdp=原始 cdp）：
         DOM.resolveNode({ backendNodeId: nodeId, objectGroup })     失败 → AxActionError(ref_not_found)
         beginAxSettleMonitor：Runtime.evaluate 安装 MutationObserver + fetch/XHR 计数
         目标准备：
           click : DOM.scrollIntoViewIfNeeded → Runtime.callFunctionOn 命中检测
                   → 被遮挡/不可见/未命中时 scrollIntoView({block:"center"}) 后复检
                   → 仍失败抛 AxActionError(execution_error，点名遮挡元素 + 指引)
                   → DOM.getContentQuads 取最大四边形中心
                   → Input.dispatchMouseEvent ×3 (mouseMoved/mousePressed/mouseReleased)
           type  : Runtime.callFunctionOn 分类：
                   select → 匹配 option + 设置 selected + 派发 input/change
                   date   → 原生 value setter + 派发 input/change（非法格式报错）
                   text   → 遮挡检测 + 点击聚焦 → focus + 全选 →
                            前缀 Input.insertText（或注入的 insertText）→
                            找回焦点（Combobox 漂移/重渲染）→
                            末字符 rawKeyDown + char + keyUp（或注入的 pressTextKey）→
                            校验值（失配抛 sideEffect: uncertain）
         finishAxSettle：宿主每 ~20ms Runtime.evaluate 读监视器快照
           - pending === 0 且 now - lastActivity >= quietMs 且 readyState 就绪 → settled: true
           - 监视器消失 / 求值上下文销毁 / URL 变化 → navigated: true，新文档重装监视器，上限放宽到 navCapMs
           - 到达上限 → settled: false
         finally: 有界清理监视器（原始 cdp，≤150ms）→ 释放 objectGroup（被观察 cdp，弹窗时立即拒绝）
      3. 任一 CDP 调用/清理/后续步骤抛出 AxDialogDetectedError → 中止：
         action = { kind, nodeId, navigated: false, settled: false, elapsedMs, aborted: true,
                    abortReason: "dialog", dialog }（不检测新 tab）
      4. 否则动作完成：若观察到延迟弹窗 → 同样按弹窗中止（settled: false）；否则检测新 tab 写入 action.newTab
      5. 可选状态回显（returnState !== false）：
         - 弹窗中止：readAxStateForOpenDialog（≤250ms 有界尝试完整读取 → 失败回退 Page.getNavigationHistory
           部分状态，与规则 26 相同）
         - 否则：readAxState(cdp, ..., dialog, readDialog)；失败非取消时 state = null，不覆盖已成功的动作
      6. 返回 { state: state | null, action }
  → 返回 { ok: true, ax: { ...state, dialog: action.dialog ?? readDialog() ?? dialog, action }, axAction: action }
    或 { ok: true, axAction: action }（returnState=false / 回显失败）
  → tab 所有者仅在结果 ok 且有 ax 时保存 nodeIds

backend.execute(ax batch)
  → tab 所有者解析 tab、取出 previousNodeIds、已知 dialog 与 readDialog 回调
  → 创建 CDP 会话（CLI headless 单条命令内一个 CDPSession；Desktop 用 ControlledView.cdp）
  → batchAx(steps, cdp, readDialog, ...)
      0. 初始弹窗检查：readDialog() 或注入 dialog 非空 → 立即 abortReason=dialog，不执行任何步骤
      1. captureAxTargetBaseline：有 newTabProbe 时用 probe.list() 记录已有 tab；否则 Target.getTargets 记录已有
         target + Target.getTargetInfo 记录自身 targetId（不可用则跳过新 tab 检测）
      2. 读取批次起始 URL（Runtime.evaluate location.href）；为整个批次启用弹窗观察器
         （readDialog 每 15ms 轮询 + 每次 send 前同步检查；观察器包装后的 cdp.send 在弹窗出现时立即拒绝）
      3. for index, step in steps:
         - （index>0）复查延迟变化：弹窗、URL 是否偏离批次起始 URL、是否出现新 page target
         - 执行单步（与 clickAx/typeAx 共用 executeAxStep：resolve → 安装 settle 监视器 →
           命中/遮挡/输入 → settle；每步独立 objectGroup，finally 释放；监视器清理在弹窗中止时走原始 cdp ≤150ms）
         - 捕获 AxActionError → abortReason=step_error（code/message/sideEffect），该步不计入 steps
         - 捕获弹窗中止信号 → abortReason=dialog
         - 步骤完成后检查：弹窗 → 导航（settled.navigated 或 location.href 变化）→ 新 tab（probe.list() 或
           Target.getTargets 对比快照；短暂轮询 ≤250ms 取 url/title）→ 命中即记录 abortStepIndex 并 break
      4. 构造 AxBatchOutcome { kind:"batch", completed, total, steps, aborted, abortReason?, abortStepIndex?,
         error?, newTab?, dialog?, navigated, settled, elapsedMs }
      5. 状态回显（returnState !== false）：
         - abortReason=dialog：readAxStateForOpenDialog（≤250ms 有界尝试完整读取 → 失败回退 Page.getNavigationHistory
           部分状态：text 顶部 [dialog type: "message"] + 说明行，nodeIds: []）
         - 其它：readAxState(cdp, previousNodeIds, maxChars, dialog, readDialog)；失败（非取消）→ state=null
      6. 返回 { state, action }
  → 返回 { ok: true, ax: { ...state, dialog, action }, axAction: action }
    或 { ok: true, axAction: action }（returnState=false / 回显失败）
  → tab 所有者仅在结果 ok 且有 ax 时保存 nodeIds（部分状态 nodeIds=[] 会清空旧记忆，保守重标新增）
```

Desktop 扩展路径：回合结束 `turnEnded` 对全部 tab `detach()` 后，下一条命令（含 `ax` 与动作）
经 `#tabForCommand` → `ensureAttached()`（重新 attach + `Page.enable`）读取/执行；
若用户曾点调试提示栏「取消」，`userCancelled = true` 在 `ensureAttached()` 之前直接拒绝
（`backend_unavailable`），不会静默重连。`#enqueue` 串行化同一 tab 的命令，避免动作与 settle 交错。

核心**不**调用 `Accessibility.enable` / `DOM.enable` / `Page.enable`（实测这些调用无需 enable），
因此不会留下需要跨命令清理的域状态；只释放自己创建的 remote object，并还原 settle 安装的页面监视器。

## 6. 可见性判定的预算

逐节点判定需要两次 CDP 往返。实测 2403 节点串行 2227ms、并行 818ms，而一次性
`querySelectorAll` 方案因 shadow DOM 不可用。因此：

- 只对**会进入输出**的节点做判定（先按 DFS 收集，再判定），不对整棵树判定。
- 并行执行，并设总量上限；超出上限的节点按「未判定」处理并在输出中如实标注，不静默当作可见。

## 7. 动作细节与已知边界

- **命中判定**：在目标元素自己的 document 内取 `getBoundingClientRect()` 中心（iframe 子 frame 用自身视口坐标），
  `elementFromPoint` 后沿 open shadow root 逐层穿刺；命中元素为目标本身或其后代视为可点。命中祖先（如
  `pointer-events: none` 的目标）按遮挡处理并点名实际会接收点击的元素。
- **滚入可见 + 居中复检**：`DOM.scrollIntoViewIfNeeded` 只做最小滚动。目标在页面底部时会被固定底栏挡住，
  此时执行 `scrollIntoView({ block: "center", inline: "center", behavior: "instant" })` 并复检；仍失败才报遮挡错误。
  错误消息格式：`AX <kind> target <button#id> name="..." is occluded by <div#overlay> role=dialog name="..." text="..."`
  `even after scrolling the target to the center of the viewport. Do not retry node <id>; re-read state with tab.ax.state() ...`。
- **点击坐标**：`DOM.getContentQuads` 可能返回多段（行内折行元素），取面积最大四边形的中心；坐标为主 frame 视口 CSS px，
  与 `Input.dispatchMouseEvent` 同系。
- **文本输入**：全选已有内容后写入，语义是「把字段值设为 `text`」而非追加；`maxlength` 截断（实际长度等于声明的
  maxLength 且是期望文本前缀）视为成功，其余截断/空值视为失败（`sideEffect: "uncertain"`）。密码框校验只比较长度与
  是否变化，错误与结果都不包含密码值。Combobox 焦点漂移按「前缀输入后失焦且仍在可编辑控件内/可找回」处理：
  找回焦点并移到末尾再发末字符按键；目标被重渲染替换为新的可编辑控件时，验证回退到当前焦点控件。
- **原生控件**：`<select>` 支持 single/multiple（multiple 时把匹配项设为唯一选中项）；日期/时间只设置合法格式值并
  派发 `input`/`change`，不模拟原生日期选择器交互（需要时由模型改用 Playwright Fallback）。
- **settle 边界**：document 级 MutationObserver 不覆盖 shadow root 内部变更；`fetch`/`XMLHttpRequest` 之外的
  长连接（WebSocket/EventSource）不计入在途请求；这些场景由 `capMs` / `navCapMs` 上限兜底并返回 `settled: false`
  或正常安静。监视器包裹 `window.fetch` 与 `XMLHttpRequest.prototype.send`，并在 `finally` 还原。
- **弹窗**：本规格不自动处理或 accept；实测（Chrome 147/Edge 159，2026-12-19）真实 JS 弹窗打开期间
  `Runtime.evaluate` / `Page.getFrameTree` / `Input.dispatchMouseEvent`(mouseReleased) 与 `session.detach()` 挂起，而
  `Target.getTargets` / `Page.getNavigationHistory` 立即可用。状态读取、单步 click/type 与 batch 共用 `readDialog`
  弹窗观察器（15ms 轮询 + 每次 send 前同步检查）：弹窗出现立即拒绝在途 CDP 调用并返回诚实部分状态
  （`[dialog <type>: "<message>"]` 位于 `text` 第 4 行、附状态不可用说明行、`nodeIds: []`），绝不挂到命令预算耗尽；
  清理走未被观察的原始 CDP 且 ≤150ms，CLI adapter 的 `CDPSession.detach()` 有 250ms 上界。单步中止结果是
  `ok: true` + `action.aborted: true` + `action.abortReason: "dialog"` + `action.dialog`。弹窗只能由模型显式
  `getDialog` / `handleDialog` 处理（高危确认先征求用户）。子 frame（跨站 OOPIF）弹窗不在主会话可见范围，状态末尾
  盲区说明明确包含 `dialogs`，不伪造确定性。
- **batch**：`batchAx` 之上只回显一次状态；每步独立 objectGroup/监视器，`steps` 只记录已完整执行的步骤，
  `abortStepIndex` 标识遭遇/触发中止的步骤（step_error 与 step 中途 dialog 不计入 `completed`；引发导航/新 tab 的步骤
  仍算完成且 `navigated` / `abortStepIndex` 指向它）。`steps` 为 1–20 步。
- **新 tab 检测（实测，2026-12-19）**：`Target.getTargets` / `Target.getTargetInfo` 在 Playwright page CDPSession（Chrome 147
  无头）与 Electron `webContents.debugger`（本机 Electron，隐藏 BrowserWindow + 第二个窗口）可用，新 `type: "page"` target
  带 `openerId`（`target="_blank"`、`rel=noopener`、`window.open` 都带）；但 Edge 159 `chrome.debugger` 主会话调用
  `Target.getTargets` 返回 `-32000 Not allowed`。因此核心提供可选 `AxTabListProbe`：扩展 backend 注入基于
  `connection.request("tabs.list")` 的前后快照对比（返回 `tabId: "chrome-tab:<id>"`），CLI headless 与 IAB 走
  `Target.getTargets`（返回 `targetId`）；两条路径都不可用时退化为不检测。新 tab 的 url/title 最多轮询 250ms 等就绪。
- **回合截图标记**：`isAutoScreenshotTriggerCommand`（node-repl host / core tool handler）不对 `ax` 做特殊处理：
  `ax state` 与 `snapshot`/`getState` 一样属于观察型命令会触发回合截图，`ax click`/`type`/`batch` 后截图也符合预期，保持既有行为。

## 8. 验收场景

| 编号 | 场景 | 断言 |
| --- | --- | --- |
| AXS-01 | 含 `opacity: 0` 假成功文本的页面 | 状态输出不含该文本 |
| AXS-02 | 含 `display:none` / `visibility:hidden` / `aria-hidden` 内容的页面 | 状态输出不含这些内容 |
| AXS-03 | 含密码框的页面 | 状态输出与日志都不含真实密码值 |
| AXS-04 | 含隐藏 `input[type=file]` 的页面 | 状态输出不含该输入框 |
| AXS-05 | 含同源与跨源 iframe 的页面 | 同源/同站子 frame 内容出现在输出中，节点 id 可用；跨站 OOPIF 不在主会话 `Page.getFrameTree` 中时，状态末尾如实标注 `child frame(s) not observed`，不静默省略也不伪造内容 |
| AXS-06 | 含 shadow DOM 的页面 | shadow 内节点出现在输出中 |
| AXS-07 | 多次读取同一页面 | 第二次输出中未变化的节点不带新增标记 |
| AXS-08 | 超长页面 | 输出保留头部与尾部，并标注被裁剪 |
| AXS-09 | backend 已知的 JS 弹窗 | `dialog` 注入状态头部（`[dialog <type>: "<message>"]`）；`readDialog` 报告的弹窗在 `ax state` 中即使页面被阻塞也返回部分状态（顶部 `[dialog <type>: "<message>"]`、说明行、`nodeIds: []`）且不挂起 |
| AXS-10 | CLI headless 端到端 | 经 MCP `js` → browser-client → broker → port → Chromium，`tab.ax.state()` 返回状态 |
| AXS-11 | 未接线的 backend | 显式返回 `capability_unsupported`，不静默成功 |
| AXS-12 | Desktop 双后端（IAB + External Browser Bridge） | 两后端经同一 `executeBrowserCommandOnView` 接缝读取同一份 AX 状态；扩展侧 `ax` 与真实 Playwright CDP 会话输出一致；`turnEnded` detach 后下一条命令重新 attach 仍可读取；`Tab.ax` / `AxAPI.state` 在 iab/extension/cdp 均可见 |
| AXS-13 | click + 状态回显 + 节点记忆 | `tab.ax.click(nodeId)` 触发 DOM 变更；同一结果 `text` 含变更后文本、`action.kind = "click"`、`settled: true`、`navigated: false`；回显里新出现节点带 `*`；tab 所有者写回 `nodeIds` 后下一次 `state` 无新增标记 |
| AXS-14 | 遮挡检测（固定遮罩/头栏） | 目标被遮罩覆盖时 `ax.click` 返回失败：消息含遮挡元素 `#id`/`role`/`name` 与「Do not retry node」「re-read state with tab.ax.state()」指引；不派发点击（页面计数不变） |
| AXS-15 | 固定底栏 + 居中重滚 | 最小滚入可见后被固定底栏挡住的目标，经居中重滚复检后点击成功 |
| AXS-16 | type 自动补全 / Combobox 焦点漂移 | 前缀走 `insertText`、末字符走真实按键（`keydown`/`keyup` 记录到末字符）；前缀输入后焦点被移到 option 时能找回焦点并写入完整文本；结果回显字段新值 |
| AXS-17 | 原生 select 与 date/time | `ax.type` 在 `<select>` 上按 label/value 选中并派发 `input`/`change`；在 `<input type="date">` 上写入合法日期；非法日期报错并说明期望格式与指引 |
| AXS-18 | 密码框 typing | 输入成功且 `ax.type` 结果/错误/状态回显都不含真实密码值（回显 `[redacted]`） |
| AXS-19 | settle：DOM 变更、在途请求与导航 | 点击触发 150ms 延迟的 fetch，返回前状态回显已包含 fetch 完成后的文本；点击链接触发整页导航时 `action.navigated = true`、`settled: true`，同一结果回显新页面 URL/标题/内容 |
| AXS-20 | stale 节点 / 失效标识 | 不存在或导航前的节点标识返回 `ref_not_found`，消息含「Do not retry the same node id」「re-read state」 |
| AXS-21 | Desktop 双后端 AX 动作 | 扩展桥 smoke 经真实 Edge + 扩展执行 `ax type` / `ax click` / 遮挡点击，断言状态回显、节点记忆写回、遮挡元素错误；与真实 Playwright CDP 会话走同一 `handleAxCommand` 的 click/遮挡/状态回显输出一致 |
| AXS-22 | manifest 可见性 | `docs/api.json`（version 17，含 `axDialog` 语义、单步摘要的 `aborted`/`abortReason`/`dialog` 字段与 compact Profile 的 `profiles.compact.semantics` 覆盖）与 `FALLBACK_MANIFEST`（version 16）在 iab/extension/cdp 都暴露 `Tab.ax` 与 `AxAPI.state` / `click` / `type` / `batch`；facade 构造对应 `ax` 命令并在缺失 payload 时抛 `BrowserCommandError` |
| AXS-23 | 副作用分类 | `ax state` 在六处副作用清单均为只读；`ax click`/`type`/`batch` 为有副作用的动作，取消/超时返回 `sideEffect: "uncertain"` |
| AXS-24 | batch 成功路径 | 同一静态表单的 type/type/click 在单次 `tab.ax.batch(steps)` 内完成（单条命令、同一 CDP 会话）；返回 `action.kind = "batch"`、`completed = total = steps.length`、`aborted = false`、无 `abortReason`，状态回显含提交结果且节点记忆写回 |
| AXS-25 | batch 导航/URL 变更中止 | 某步触发整页导航或 `history.pushState` URL 变更后立即以 `abortReason: "navigated"` 中断：后续步骤不执行，`steps` 含引发步骤且 `navigated: true`，状态回显新页面或新 URL |
| AXS-26 | batch 新 tab 中止与提示 | 某步 `window.open` / `target="_blank"` 打开新 tab 后以 `abortReason: "new_tab"` 中断：后续步骤不执行，`action.newTab` 含 `url`/`title`（CLI/IAB 带 `targetId`，扩展带 `tabId`）；单步 `ax.click` 产生新 tab 时 `action.newTab` 同样提示 |
| AXS-27 | batch 弹窗中止 | 某步触发 `alert`/`confirm` 后以 `abortReason: "dialog"` 立即返回（不挂到命令预算耗尽）：`action.dialog` 与 `ax.dialog` 含类型与消息，状态 `text` 顶部为 `[dialog <type>: "<message>"]`，后续步骤不执行；弹窗未被自动 accept，可由 `handleDialog` 显式处理 |
| AXS-28 | batch 步骤错误中止 | 某步遮挡/stale/格式错误时以 `abortReason: "step_error"` 中断并 `ok: true`：`action.error.code` 为 `ref_not_found` / `execution_error`，`message` 带可操作指引，该步不计入 `completed`，后续步骤不执行，返回最新状态 |
| AXS-29 | batch facade 与输入校验 | `tab.ax.batch(steps, options?)` 校验非空数组与 click/type 步骤形状（非法抛 `TypeError`），构造 `{ method: "ax", action: "batch", steps, maxChars?, tabId }`，返回含 batch `action` 的输出 |
| AXS-30 | batch 扩展桥与三端一致性 | 扩展桥真实 Edge 验收覆盖 batch 成功、步骤错误与导航中止；CLI headless 真实 Chromium E2E 覆盖 batch 成功与四种中止原因 |
| AXS-31 | 单步 click/type 弹窗安全中止 | 点击触发 `alert`/`confirm`、输入触发弹窗时动作立即中止（不等到命令预算）：返回 `ok: true`、`action.aborted: true`、`action.abortReason: "dialog"`、`action.dialog` 与 `ax.dialog` 含类型与消息；`ax.text` 第 4 行 `[dialog <type>: "<message>"]`、含状态不可用说明、`nodeIds: []`；弹窗未被自动 accept/dismiss，页面脚本停在弹窗处 |
| AXS-32 | 弹窗打开期间 `ax state` 非阻塞 | 弹窗保持打开时调用 `tab.ax.state()` 在有限时间内返回：`dialog` 为当前弹窗、`text` 顶部 `[dialog ...]`、`nodeIds: []`、说明行；不挂到 30s 命令预算 |
| AXS-33 | 显式 handleDialog 与绝不自动 accept | 弹窗中止后 `getJsDialog()`/`getDialog` 仍能读到该弹窗；显式 `handleDialog(false)`（dismiss）后弹窗关闭、页面脚本继续（confirm 返回 false 分支）、后续 `ax state` 恢复完整状态且 `dialog: null`；高危确认由模型/用户决定 |
| AXS-34 | 弹窗可见性接缝与扩展子会话盲区 | 三端 tab 所有者以新鲜闭包注入 `readDialog`（CLI Playwright `page.on("dialog")`、IAB `pendingDialogs`、扩展 `ChromeExtensionTabView.dialog`），核心不新增事件总线；扩展桥真实 Edge 验收覆盖 `ax click` 触发 confirm 中止、弹窗期间 `ax state` 部分状态、显式 `handleDialog` 后恢复；OOPIF 子 frame 读不到时状态末尾盲区行包含 `dialogs`，文档如实说明子会话弹窗不可见 |

## 9. 非目标

- 弹窗安全中止（单步动作、`ax state`、`readDialog` 接缝、扩展子会话盲区标注）已由 Ticket 07 完成；Browser Use Profile 由
  Ticket 09/10 完成（`docs/browser-use/2026-12-19-browser-use-profile-spec.md`）：compact 技能与 `profiles.compact.semantics`
  以 AX Fast Path 为默认主路径、Playwright 为按需逃生舱；隐藏文本过滤、遮挡检测、settle、状态回显、新 tab 提示与
  弹窗安全中止由本规格执行器保证，不依赖提示词。
- Desktop 双后端接线与动作已于 Ticket 04/05 完成，batch 于 Ticket 06 接通，弹窗安全中止于 Ticket 07 接通：
  manifest（`docs/api.json` 17、回退 manifest 16）在 `iab` / `extension` / `cdp` 均暴露
  `Tab.ax` / `AxAPI.state` / `AxAPI.click` / `AxAPI.type` / `AxAPI.batch`，三端模型一致可见。
- 不删除或改造 Playwright Fallback。
- 不新增 App 业务单测。
