# browser-ax

AX Fast Path 的状态读取核心：把页面读成一份精简、可直接寻址、已过滤假隐藏文本的状态，供模型在动作前后观察页面。规格见 [AX Fast Path 规格](../../../../docs/browser-use/2026-12-19-browser-ax-fast-path-spec.md)。

模块存在的意图：IAB、External Browser Bridge 与 CLI headless 共用同一份纯 CDP 实现，避免三端各自维护一套「什么算可见」的规则。

不变量：

- 只依赖 `AxCdpSender`（发一条 CDP 命令），不依赖 Electron、不依赖 Playwright。
- 不 enable 任何 CDP 域（实测 Accessibility / DOM / Page 查询都无需 enable），因此不留下跨命令需要清理的状态；只创建 remote object，并在 `finally` 中用 objectGroup 一次性释放。
- 只读：不改变页面状态；JS 弹窗由 tab 所有者注入，核心只负责渲染。
- 密码类字段的值不进入返回值，也不进入日志。
- 「新增节点标记」的记忆归 tab 所有者：核心只接收 `previousNodeIds` 并返回本次 `nodeIds`，不自行保存。
- 未判定（超出预算或判定失败）与不可见的节点都不输出，不做「当作可见」的兜底。
- 盲区如实标注：iframe 节点经 `DOM.describeNode` 得到的 `frameId` 不在主会话 `Page.getFrameTree` 中时
  （跨源/OOPIF 子会话，扩展还会丢弃子会话事件），在 `text` 末尾追加 `… N child frame(s) not observed …`，
  不伪造完整状态。

与其它模块的交集：

- 命令契约（`packages/shared/src/browser-use/`）复用本模块的 `browserAxResultSchema` 作为 `ax` 命令的结果字段，避免两处 schema 漂移。
- CLI headless 在会话级分发（`adapters/src/browser/index.ts` 的 `executeSessionCommand`）用 `page.context().newCDPSession(page)` 适配 `AxCdpSender`——`ax` 需要 tab 记忆与 session 弹窗，只有会话级能同时拿到两者；Desktop 在 `browserCommandExecutor.ts` 显式 `case "ax"` → `browserCommandPageHandlers.ts` 的 `handleAxState`，用 `ControlledView.cdp` 适配同一接缝，IAB 与 External Browser Bridge 共用，`previousNodeIds` 与 `dialog` 由各自 tab 所有者（`ManagedTab.axNodeIds` / `ControlledTab.axNodeIds`）经 `opts.ax` 注入。
