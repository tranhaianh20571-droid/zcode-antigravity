# 04: AX 状态读取接入桌面双后端

**What to build:** 内置浏览器与外部 Chrome / Edge 扩展返回同一份 AX 状态，用户无论选哪个底座都得到一致结果；扩展在回合结束解除调试、下一条命令重新附着后仍可读取状态。

**Blocked by:** 03 AX 状态读取端到端贯通

**Status:** resolved

- [x] 桌面执行器显式接线 ax 方法，不依赖分发 switch 的默认分支
- [x] 内置浏览器与 External Browser Bridge 通过同一受控视图接缝共用 AX 核心
- [x] 扩展回合结束 detach 后，下一条命令重新附着即可读取状态
- [x] 用户取消调试后不静默重连，行为与现有语义一致（代码路径复用既有 `userCancelled` 前置拒绝；真实浏览器点调试栏「取消」无自动化手段，沿用扩展规格 §9 手动验收，本次未点 UI 验证）
- [x] 扩展侧子会话事件盲区在状态中如实标注，不伪造确定性
- [x] 扩展桥真实浏览器验收覆盖 ax 状态读取，且与内置侧结果一致
- [x] 对应扩展 backend 规格与浏览器覆盖矩阵已更新

## Answer

**实现**

- `packages/desktop/src/main/browserView/browserCommandExecutor.ts`：`switch` 显式新增 `case "ax"` → `handleAxState(view, command, done, opts)`；`BrowserViewCommandOptions`（`browserCommandTypes.ts`）新增 `ax?: { previousNodeIds?, dialog? }`，由 tab 所有者注入。
- `packages/desktop/src/main/browserView/browserCommandPageHandlers.ts`：新增 `handleAxState`，经 `view.cdp`（`ControlledViewCdp` 直接满足 `AxCdpSender`）调用 `@zcode/shared/browser-ax` 的 `readAxState`，返回 `{ ok: true, ax: { ...state, dialog } }`；传入 `opts.signal` 保证取消语义。
- 状态所有者（规格 §3）：
  - IAB：`ManagedTab.axNodeIds?: number[]` 保存上次节点标识；调用 executor 时传 `{ previousNodeIds: tab.axNodeIds, dialog: this.pendingDialogs.get(tab.tabId) ?? null }`，结果 `ok && ax` 时才写回 `tab.axNodeIds = result.ax.nodeIds`（取消/失败不污染下次比较）。
  - 扩展：`ControlledTab.axNodeIds?: number[]` 同语义；`#run` 默认分支传 `{ signal, ax: { previousNodeIds: tab.axNodeIds, dialog: tab.view.dialog } }`，成功后写回。`#tabForCommand` 先检查 `userCancelled` 再 `ensureAttached()`，回合结束 `turnEnded` detach 后下一条 `ax` 经 `#tabForCommand` → `ensureAttached()`/`refresh()` 重新 attach + `Page.enable`，仍可读取；用户取消的 tab 前置返回 `backend_unavailable`，不静默重连（未改动既有 attach 语义）。
- 扩展侧子会话事件盲区：实测 `chrome.debugger` 主会话的 `Page.getFrameTree` / `Accessibility.getFullAXTree` 行为与 Playwright `newCDPSession(page)` 一致——同源/同站子 frame 可读，跨站 OOPIF（`127.0.0.1` 页内嵌 `localhost`）是独立 target，不在主会话 frame tree 中；`ChromeExtensionTabView` 还丢弃带 `sessionId` 的子会话事件。`packages/shared/src/browser-ax/readAxState.ts` 新增检测：iframe 节点 `DOM.describeNode` 得到的 `frameId` 不在 `frames` 映射时计入 `unreadFrames`，在 `text` 末尾输出 `… N child frame(s) not observed (cross-origin/OOPIF): content, dialogs and child-session events are invisible …`。不新增结构化字段，CLI headless 与桌面双后端输出一致（同一页面可逐行对照），不伪造确定性。
- 模型可见性：`apps/zcode-cli/packages/browser-use-plugin/docs/api.json`（version 12→13）与 `apps/zcode-cli/packages/core/src/browser-client/manifest.ts`（fallback version 11→12）移除 `Tab.ax` / `AxAPI.state` 的 `unsupportedByDefaultIn: ["iab","extension"]`，`browser-manifest.test.ts` 改为断言 iab/extension/cdp 均可见；`knownCommands` 保留 `ax`。
- 规格与文档：更新 `docs/browser-use/2026-12-19-browser-ax-fast-path-spec.md`（范围、接口、事件顺序、验收 AXS-05/12、事实表）、`docs/browser-use/2026-07-07-browser-control-protocol-spec.md` §2.1、`docs/browser-use/2026-11-18-chrome-extension-backend-spec.md`（状态归属、能力面、§9 验收、§10 已知限制）、`packages/shared/src/browser-ax/CONTRACT.md`、`packages/desktop/src/main/browserView/chromeExtension/CONTRACT.md`、`docs/testing/browser-use-coverage-matrix.md`（更新 BCP-233、新增 BCP-234）。

**验收与证据**

- 扩展桥真实浏览器验收（真实 Microsoft Edge 159 + 真实扩展 + 真实 bridge）：
  `env -u ELECTRON_RUN_AS_NODE pnpm --filter @zcode/desktop test:chrome-extension-bridge-smoke -- --channel=msedge` → 通过（`{"ok":true,"browser":"Microsoft Edge (Zeno extension)"}`，`ax state {"nodes":13,"omitted":0,"unverified":0,"hasBlindSpotNote":true}`）。
  覆盖：AX 验收页含 `opacity:0` 假隐藏文本、密码框、隐藏 file input、同源 iframe、跨源 OOPIF iframe、shadow DOM；断言状态含 `AX Name`/`AX Submit`/`Shadow Action`/`Same Frame Button`，不含假隐藏文本、`hunter2`、`AX Hidden File`，密码脱敏为 `[redacted]`；首次读取全部节点带 ` *`，第二次读取无新增标记且 `nodeIds` 稳定；跨源 OOPIF 缺内容时带 `child frame(s) not observed` 标注；与内置侧一致——用真实 Playwright CDP 会话适配 `ControlledView` 走同一 `executeBrowserCommandOnView("ax")`，归一化节点 id 与新增标记后状态文本完全相同，并验证 `opts.ax.previousNodeIds` 不再标新、`opts.ax.dialog` 注入 `[dialog confirm: "Injected Dialog"]`；`turnEnded` detach 后下一条 `ax` 重新 attach 成功，导航到 `/second` 后 `ax` 读取第二页正常。
- 桌面/宿主类型检查：`pnpm exec tsc -b packages/desktop/tsconfig.main.json packages/desktop/tsconfig.host.json` → exit 0。
- Lint：`pnpm exec oxlint <changed ts files>` → `Found 0 warnings and 0 errors`（7 files）。
- 模型 manifest/client 测试：`pnpm --filter @zcode/core exec vitest run tests/browser-manifest.test.ts tests/browser-client.test.ts` → 2 files passed，51 tests passed。
- 架构检查：`pnpm architecture:check --changed` → `architecture: OK`，`violations: 0`，`new: 0`。

**额外发现（如实记录）**

- Edge 159 原始 CDP（无 Playwright 拦截）与 `chrome.debugger` 实测：**真实 JS 弹窗打开期间** `Page.getFrameTree` / `Accessibility.getFullAXTree` / `Runtime.evaluate` 都会挂起（15s 超时），只有 `Page.handleJavaScriptDialog` 立即返回。Ticket 03 记录的「弹窗打开期间不阻塞」未能在真实弹窗下复现。因此本工单的 `dialog` 注入在 executor 层通过 `opts.ax.dialog` 验证（smoke 用同一 handler 注入验证）；真实弹窗阻塞下的安全中止留给 Ticket 07，已在 AX 状态规格与扩展规格中如实注明。
- 用户取消调试（`canceled_by_user`）无法由 `chrome.debugger.detach` 模拟：实测从 service worker 主动 `detach` 不会产生后端可见的 `debugger.detached` 事件，故保持既有手动验收；`ax` 与其他页面命令共用 `#tabForCommand` 的 `userCancelled` 前置拒绝，未新增任何自动重连路径。
