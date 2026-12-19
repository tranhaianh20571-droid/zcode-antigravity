# browser-ax

AX Fast Path 核心：状态读取 + click/type 动作 + 事件驱动 settle + 遮挡检测 + 状态回显。把页面读成一份精简、可直接寻址、已过滤假隐藏文本的状态，并让模型凭节点标识在一次调用内完成动作与观察。规格见 [AX Fast Path 规格](../../../../docs/browser-use/2026-12-19-browser-ax-fast-path-spec.md)。

模块存在的意图：IAB、External Browser Bridge 与 CLI headless 共用同一份纯 CDP 实现，避免三端各自维护一套「什么算可见/怎么点/怎么等」的规则。

不变量：

- 只依赖 `AxCdpSender`（发一条 CDP 命令）与可选的 `AxInputDriver`（键盘/文本派发规则由 backend 注入），不依赖 Electron、不依赖 Playwright。
- 不 enable 任何 CDP 域（实测 Accessibility / DOM 查询与 `DOM.scrollIntoViewIfNeeded` / `DOM.getContentQuads` 都无需 enable），因此不留下跨命令需要清理的状态；只创建 remote object，并在 `finally` 中用 objectGroup 一次性释放。
- 状态读取（`readAxState`）只读；动作（`clickAx` / `typeAx`）有副作用，失败在动作分发后（如值校验失配）时以 `AxActionError.sideEffect = "uncertain"` 上报；取消/超时由 backend 的副作用 allowlist 统一分类（`ax state` 只读，`ax click`/`type` 有副作用）。
- JS 弹窗由 tab 所有者注入，核心只负责渲染；核心绝不自动 accept 或处理弹窗。
- 密码类字段的值不进入返回值、错误信息，也不进入日志；验证只比较长度/是否变化。
- 「新增节点标记」的记忆归 tab 所有者：核心只接收 `previousNodeIds` 并返回本次 `nodeIds`，不自行保存。
- 未判定（超出预算或判定失败）与不可见的节点都不输出，不做「当作可见」的兜底。
- 盲区如实标注：iframe 节点经 `DOM.describeNode` 得到的 `frameId` 不在主会话 `Page.getFrameTree` 中时（跨源/OOPIF 子会话，扩展还会丢弃子会话事件），在 `text` 末尾追加 `… N child frame(s) not observed …`，不伪造完整状态。
- 动作前滚入可见并做中心命中检测（目标自己的 document + shadow root 穿刺）；被遮挡时居中重滚一次再检，仍失败抛 `AxActionError`（点名遮挡元素 + 不要重试 + 重新取状态），不派发点击。
- settle 事件驱动：动作前在页面安装 MutationObserver + fetch/XHR 在途监视器，动作后轮询直到 quietMs 安静窗口或 capMs/navCapMs 上限；不是固定 sleep，不在页面留下补丁（`finally` 还原），AbortSignal 立即可中断。
- 状态回显：默认在同一结果里返回 settle 后的 `readAxState`；状态回显失败（非取消）不掩盖已成功的动作，返回 action-only（`state: null`）。

与其它模块的交集：

- 命令契约（`packages/shared/src/browser-use/`）复用本模块的 `browserAxResultSchema` / `axActionOutcomeSchema` 作为 `ax` 命令的结果字段，避免两处 schema 漂移。
- CLI headless 在会话级分发（`adapters/src/browser/index.ts` 的 `executeSessionCommand`）用 `page.context().newCDPSession(page)` 适配 `AxCdpSender`——`ax` 需要 tab 记忆与 session 弹窗，只有会话级能同时拿到两者；Desktop 在 `browserCommandExecutor.ts` 显式 `case "ax"` → `browserCommandPageHandlers.ts` 的 `handleAxCommand`，用 `ControlledView.cdp` 适配同一接缝，IAB 与 External Browser Bridge 共用，`previousNodeIds` 与 `dialog` 由各自 tab 所有者（`ManagedTab.axNodeIds` / `ControlledTab.axNodeIds`）经 `opts.ax` 注入；Desktop 同时按既有键盘规则注入 `AxInputDriver`（扩展 `dispatchKeysViaCdp` 走 CDP，IAB 走 `sendInputEvent` / `insertText`）。
