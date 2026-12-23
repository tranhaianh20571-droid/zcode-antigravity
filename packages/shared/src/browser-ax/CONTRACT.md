# browser-ax

AX Fast Path 核心：状态读取 + click/type 动作 + batch 多步执行（变化即安全中断） + 事件驱动 settle + 遮挡检测 + 状态回显 + JS 弹窗安全中止（`ax state` / 单步 / batch）。把页面读成一份精简、可直接寻址、已过滤假隐藏文本的状态，并让模型凭节点标识在一次调用内完成动作与观察。规格见 [AX Fast Path 规格](../../../../docs/browser-use/2026-12-19-browser-ax-fast-path-spec.md)。

模块存在的意图：IAB、External Browser Bridge 与 CLI headless 共用同一份纯 CDP 实现，避免三端各自维护一套「什么算可见/怎么点/怎么等/何时中止」的规则。

不变量：

- 只依赖 `AxCdpSender`（发一条 CDP 命令）与可选的 `AxInputDriver`（键盘/文本派发规则由 backend 注入），不依赖 Electron、不依赖 Playwright。
- 不 enable 任何 CDP 域（实测 Accessibility / DOM 查询与 `DOM.scrollIntoViewIfNeeded` / `DOM.getContentQuads` 都无需 enable），因此不留下跨命令需要清理的状态；只创建 remote object，并在 `finally` 中用 objectGroup 一次性释放。
- 状态读取（`readAxState`）只读；动作（`clickAx` / `typeAx` / `batchAx`）有副作用，失败在动作分发后（如值校验失配）时以 `AxActionError.sideEffect = "uncertain"` 上报；取消/超时由 backend 的副作用 allowlist 统一分类（`ax state` 只读，`ax click`/`type`/`batch` 有副作用）。
- JS 弹窗可见性接缝统一为 tab 所有者注入的新鲜 `readDialog: () => AxDialog | null` 回调（不新增事件总线）；静态 `dialog` 仍可注入状态头部。核心只负责渲染、轮询侦测与安全中止，绝不自动 accept 或 dismiss 弹窗。
- 弹窗安全中止：`ax state`、单步 `click`/`type` 与 `batch` 共用弹窗观察器（开始时检查 + 每 15ms 轮询 + 每次 CDP 发送前同步复查 + 结束后复查）；弹窗出现立即以 `AxDialogDetectedError` 拒绝在途 CDP 调用。单步动作开始前已有弹窗时不派发输入，返回 `ok: true` + `action.aborted: true` + `action.abortReason: "dialog"` + `action.dialog`（与 batch 的 `ok: true` + `abortReason: "dialog"` 一致，不把弹窗误报为可重试失败）；`ax.dialog` 同步弹窗。弹窗阻塞 `Runtime.evaluate` 时，状态读取做 ≤250ms 有界完整读取尝试（超时后 cutoff 不再发后续 CDP 调用），失败回退 `Page.getNavigationHistory`（≤250ms，url 回退 `fallbackUrl`）并构造部分状态：`text` 第 4 行 `[dialog <type>: "<message>"]` + 不可用说明行、`nodeIds: []`。清理由未观察的原始 CDP 执行且 ≤150ms（settle 监视器），CLI adapter 的 `detach()` ≤250ms。
- 盲区：扩展 backend 丢弃带 `sessionId` 的子会话事件、主会话看不到跨站 OOPIF 子 frame，子 frame 弹窗对 `readDialog` 不可见；状态末尾盲区说明包含 `dialogs`，不伪造确定性。
- 密码类字段的值不进入返回值、错误信息，也不进入日志；验证只比较长度/是否变化。
- 「新增节点标记」的记忆归 tab 所有者：核心只接收 `previousNodeIds` 并返回本次 `nodeIds`，不自行保存。
- 未判定（超出预算或判定失败）与不可见的节点都不输出，不做「当作可见」的兜底。
- 盲区如实标注：iframe 节点经 `DOM.describeNode` 得到的 `frameId` 不在主会话 `Page.getFrameTree` 中时（跨源/OOPIF 子会话，扩展还会丢弃子会话事件），在 `text` 末尾追加 `… N child frame(s) not observed …`，不伪造完整状态。
- 动作前滚入可见并做中心命中检测（目标自己的 document + shadow root 穿刺）；被遮挡时居中重滚一次再检，仍失败抛 `AxActionError`（点名遮挡元素 + 不要重试 + 重新取状态），不派发点击。
- settle 事件驱动：动作前在页面安装 MutationObserver + fetch/XHR 在途监视器，动作后轮询直到 quietMs 安静窗口或 capMs/navCapMs 上限；不是固定 sleep，不在页面留下补丁（`finally` 还原），AbortSignal 立即可中断。
- 状态回显：默认在同一结果里返回 settle 后的 `readAxState`；状态回显失败（非取消）不掩盖已成功的动作，返回 action-only（`state: null`）。
- batch：同一 CDP 会话内按序执行 1–20 步 click/type（复用 `executeAxStep`，每步独立 objectGroup 与 settle 监视器，不重复整页读取，只在结束时回显一次）。遇步骤错误（`AxActionError`）、JS 弹窗（`readDialog` 轮询 + 挂起 CDP 调用立即拒绝）、页面导航/URL 变化（settle.navigated 或 `location.href` 偏移）、新 tab（`AxTabListProbe` 探针优先，否则 `Target.getTargets` 对比基线且匹配 opener）立即安全中断，不执行剩余步骤、不复用旧节点。步骤错误收进 `action.error` 并返回 `ok: true` + 最新状态；弹窗阻塞求值时返回部分状态（`readAxStateForOpenDialog`：≤250ms 有界尝试后 `Page.getNavigationHistory` 取 url/title，`text` 第 4 行 `[dialog ...]`，`nodeIds: []`）。单步 click/type 也经同一新 tab 检测接缝在 `action.newTab`（`{ targetId?, tabId?, url, title }`）提示新 tab。实测：Playwright page CDPSession 与 Electron `webContents.debugger` 的 `Target.getTargets` 可用；Edge 159 `chrome.debugger` 返回 `-32000 Not allowed`，扩展 backend 注入基于 `tabs.list` 的 `newTabProbe`。
- 语义边界：静态表单的确定性步骤可串联；自动补全、跳转、新 tab、弹窗类动作必须是批次最后一步。

与其它模块的交集：

- 命令契约（`packages/shared/src/browser-use/`）复用本模块的 `browserAxResultSchema` / `axCommandActionOutcomeSchema` / `axBatchStepSchema` 作为 `ax` 命令的结果与输入字段，避免两处 schema 漂移。
- CLI headless 在会话级分发（`adapters/src/browser/index.ts` 的 `executeSessionCommand`）用 `page.context().newCDPSession(page)` 适配 `AxCdpSender`——`ax` 需要 tab 记忆与 session 弹窗，只有会话级能同时拿到两者；`readDialog` 透传 `ManagedCdpSession.dialogInfoFor`，弹窗阻塞时 `CDPSession.detach()` 只做 250ms 有界等待；Desktop 在 `browserCommandExecutor.ts` 显式 `case "ax"` → `browserCommandPageHandlers.ts` 的 `handleAxCommand`，用 `ControlledView.cdp` 适配同一接缝，IAB 与 External Browser Bridge 共用，`previousNodeIds`、`dialog` 与 `readDialog` 由各自 tab 所有者（`ManagedTab.axNodeIds` / `ControlledTab.axNodeIds`、`pendingDialogs` / `ChromeExtensionTabView.dialog`）经 `opts.ax` 注入；Desktop 同时按既有键盘规则注入 `AxInputDriver`（扩展 `dispatchKeysViaCdp` 走 CDP，IAB 走 `sendInputEvent` / `insertText`）。
- 文件：`contract.ts`（公共 schema/类型/错误类，re-export batch 与 dialog 契约）、`batchContract.ts`、`dialogContract.ts`、`dialogState.ts`（弹窗部分状态构造、有界等待与 `Page.getNavigationHistory` 身份回退）、`dialogWatch.ts`（弹窗轮询观察器）、`readAxState.ts`（核心读取 + 弹窗感知包装 + `readAxStateForOpenDialog`）、`actionTarget.ts`、`actions.ts`（click/type/共享 `executeAxStep` + 单步弹窗中止 + 状态回显）、`typeScripts.ts`、`settle.ts`、`targets.ts`、`batch.ts`、`cdp.ts`、`index.ts`、`contract.example.ts`。每个文件 < 800 行，`contract.ts` < 300 行。
