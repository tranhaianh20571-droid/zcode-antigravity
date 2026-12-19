# 05: AX 动作：click / type + settle + 遮挡检测 + 状态回显

**What to build:** 模型一次调用即可完成点击或输入：动作前把目标滚到可见并做遮挡检测，动作后事件驱动地等待页面安静，并在同一次返回里带回最新页面状态——被固定头尾遮挡时给出精确的遮挡元素错误，而不是盲点。

**Blocked by:** 04 AX 状态读取接入桌面双后端

**Status:** resolved

- [x] click：滚动到可见 → 命中检测 → 被遮挡时居中重滚 → 仍遮挡则返回被哪个元素遮挡的精确错误
- [x] type：处理原生下拉、原生日期/时间控件、Combobox 焦点漂移与自动补全（末字符走真实按键事件）
- [x] settle 为事件驱动（DOM 变更 + 在途请求），默认安静窗口与上限分离，导航场景放宽；不使用固定 sleep
- [x] 动作后默认在同一次返回里带回最新状态
- [x] 键盘派发遵守既有规则（受控视图能力与会话 ID 决定走 CDP 还是窗口输入）
- [x] 失败信息给出模型可操作指引（不要重试同一目标，重新取状态）
- [x] 命令预算、超时与取消路径接好，超时按副作用分类标记
- [x] 无头端到端与扩展桥验收覆盖点击、输入、遮挡与状态回显

## Answer

### 实现

- **共享核心（受管模块 `packages/shared/src/browser-ax/`，每个文件 < 800 行）**
  - `contract.ts`：新增 `axActionOutcomeSchema`（`kind` / `nodeId` / `navigated` / `settled` / `elapsedMs`）、
    `browserAxResultSchema.action`、`AxInputDriver`、`clickAx` / `typeAx` 输入与 `AxActionResult`、
    `AxActionError { code: "ref_not_found" | "execution_error", sideEffect? }`；settle 默认常量
    `quietMs = 80` / `capMs = 800` / `navCapMs = 3000`。
  - `actionTarget.ts`：`DOM.resolveNode` → `DOM.scrollIntoViewIfNeeded` → 目标自身 document 的
    `getBoundingClientRect` + `elementFromPoint` 命中检测（沿 `host.shadowRoot.elementFromPoint` 穿刺 shadow DOM，
    iframe 子 frame 用自身视口坐标）；遮挡/不在视口时 `scrollIntoView({block:"center",inline:"center",behavior:"instant"})`
    居中重滚并复检；仍失败抛 `AxActionError`，消息点名遮挡元素（`<tag#id> role name text`）且带
    「Do not retry node N; re-read state with tab.ax.state() ...」指引，**不派发点击**。点击点取
    `DOM.getContentQuads` 最大四边形中心（实测为主 frame 视口 CSS px，iframe 节点已含偏移），
    经 `Input.dispatchMouseEvent`（mouseMoved/mousePressed/mouseReleased）派发。
  - `actions.ts`：`clickAx` / `typeAx`。type 先分类：原生 `<select>` 按 value→label→文本（精确后忽略大小写）选中并派发
    `input`+`change`，无匹配列出可用选项；原生 date/time 经原型 value setter + `input`/`change`，非法格式报错说明期望格式；
    文本字段复用遮挡检测与点击聚焦 → `focus` + 全选 → 前缀走 `Input.insertText` → 失焦/Combobox 焦点漂移时找回焦点并移到末尾 →
    末字符走真实按键（`rawKeyDown` + `char` + `keyUp`）→ 校验字段值（失配 `sideEffect: "uncertain"`，密码只比较长度/变化，
    错误与结果不含密码明文）。只读/禁用/非文本目标明确报错并引导换目标或 Playwright Fallback。
  - `settle.ts`：动作**前**在页面安装监视器（MutationObserver 子树 childList/attributes/characterData + 包裹
    `fetch`/`XMLHttpRequest.prototype.send` 计数），动作后宿主每 ~20ms 读快照，直到在途请求为 0、静默 ≥ quietMs 且文档就绪；
    监视器消失/求值上下文销毁/URL 变化判定导航并放宽到 navCapMs（新文档重装监视器、要求 `readyState=complete`）；到达上限返回
    `settled: false`；`finally` 还原页面补丁；轮询在宿主侧，AbortSignal 可立即中断等待。不是固定 sleep。
  - `cdp.ts`、`index.ts`、`contract.example.ts`、`CONTRACT.md` 同步更新。

- **命令契约与 CLI 镜像**
  - `packages/shared/src/browser-use/commands.ts`：`browserAxCommandSchema = z.discriminatedUnion("action", [...])`
    含 `state` / `click(nodeId, returnState?, maxChars?)` / `type(nodeId, text, returnState?, maxChars?)`，全部 `.strict()`；
    `result.ts` 新增 `axAction?: axActionOutcomeSchema`；`command-metadata.ts` 注释同步。
  - `apps/zcode-cli/packages/contracts/src/interfaces/browser-control.port.ts`：同步三个 `ax` 变体、`BrowserAxActionOutcome`、
    `BrowserAxResult.action`、`BrowserCommandResult.axAction`。

- **Desktop 双后端**
  - `browserCommandExecutor.ts` `case "ax"` → `browserCommandPageHandlers.ts` 的 `handleAxCommand`（原 `handleAxState`）：
    `state` 走 `readAxState`；`click`/`type` 调核心 `clickAx`/`typeAx`，结果返回 `ax: { ...state, dialog, action }` +
    `axAction`（`returnState:false`/回显失败返回 `axAction`-only），并把 `AxActionError` 映射为 `ref_not_found`/`execution_error`
    + `sideEffect`。
  - 键盘派发遵守既有规则：`browserCommandTypes.ts` 增加可选 `ControlledViewWebContents.insertText`；`browserGuestManager.ts`
    的 `toControlledView` 转发 `guest.insertText`；`handleAxCommand` 构造 `AxInputDriver`——扩展
    （`dispatchKeysViaCdp === true`）不注入、核心走 CDP，`Input.*`；IAB 注入 `pressTextKey`/`pressKey` → `dispatchKey(view, ...)`
    （`sendInputEvent`，跨进程 iframe 走会话 CDP）、`insertText` → `webContents.insertText`。
  - IAB（`browserGuestManager`）与扩展（`chromeExtensionBrowserBackend`）现有 `result.ok && result.ax` 写回逻辑
    自动覆盖动作回显的 `nodeIds`。

- **CLI headless**
  - `apps/zcode-cli/packages/adapters/src/browser/index.ts` 的 `executeSessionCommand` 会话级 `case "ax"` 扩展
    `click`/`type`（单条命令内创建/`detach` CDPSession，`signal` 透传）；`readAxState` 与动作回显的 `nodeIds` 写回
    `ManagedCdpTab.axNodeIds`；`AxActionError` 映射为结果 error。
  - 六处副作用 allowlist 统一为 `command.method === "ax" && command.action !== "state"`：
    `browserControlMainBridge.ts`、`browserGuestManager.ts`、`chromeExtensionDescriptor.ts`、
    `node-repl-host/src/browser-bridge.ts`、`core/src/tool/handlers/node-repl.ts`、`adapters/src/browser/request.ts`。
    `isAutoScreenshotTriggerCommand` 未改：`ax state` 与 `snapshot`/`getState` 等读取命令一致会触发回合截图；
    click/type 后截图符合预期（在 report/spec 里记录）。

- **browser-client facade / manifest**
  - `facade.ts` `AxTab` 新增 `click(nodeId)` / `type(nodeId, text)`（校验正整数 nodeId / 字符串 text，缺 payload 抛
    `BrowserCommandError`，兼容仅返回 `axAction` 的 backend）；`manifest.ts` 回退 manifest version 12→13 并声明
    `AxAPI.click`/`type`；`browser-use-plugin/docs/api.json` version 13→14、`BrowserAxResult` 类型与 `AxAPI` 成员同步。
  - 测试 `browser-manifest.test.ts`（version 14 + 三端暴露 state/click/type）、`browser-client.test.ts`（click/type 命令、
    参数校验、action 原样返回）。

- **规格与文档**
  - `docs/browser-use/2026-12-19-browser-ax-fast-path-spec.md`：规则 10–16（click/type/stale/键盘规则/settle/回显/副作用）、
    契约与结果形状、核心接缝、事件顺序、动作细节与已知边界、AXS-13..AXS-23、非目标更新。
  - `docs/browser-use/2026-07-07-browser-control-protocol-spec.md` §2.1、
    `docs/browser-use/2026-07-07-browser-client-lib-spec.md` §2.1、
    `docs/browser-use/2026-07-13-cli-headless-cdp-backend-spec.md`（P0 列表 + HCDP-015）、
    `docs/browser-use/2026-11-18-chrome-extension-backend-spec.md` §6/§9、
    `docs/testing/browser-use-coverage-matrix.md`（BCP-233 更新 + BCP-235..238）。
  - `packages/shared/src/browser-ax/CONTRACT.md`、`packages/desktop/src/main/browserView/chromeExtension/CONTRACT.md`。

### 关键设计决定

- **点击坐标**：`DOM.getContentQuads` 最大四边形中心（主 frame 视口 CSS px）；命中检测在目标自己的 document 内完成，
  避免 iframe 偏移与 shadow host 误判。
- **键盘派发**：`AxInputDriver` 由 Desktop 按既有规则注入（扩展 `dispatchKeysViaCdp` 走 CDP；IAB 走 `sendInputEvent`/
  `insertText`）；CLI headless 与未注入时走 CDP。末字符固定 `rawKeyDown` + `char` + `keyUp`：实测 Edge 159
  `chrome.debugger` 只带 keyDown text 不会插入字符，显式 `char` 在两条链路都派发完整 keydown/keypress/input/keyup。
- **settle**：页面监视器（MutationObserver + fetch/XHR 计数）在动作前安装（捕获同步触发的请求），宿主侧轮询，
  quiet/cap/navCap 分离，导航重装监视器并放宽上限；`settled: false` 如实表达到达上限。
- **结果形状**：`ax` 内含状态 + `action` 摘要；`axAction` 顶层字段承载 `returnState:false`/回显失败时的动作摘要；
  `returnState` 默认 true，回显失败不把已成功动作报成失败。
- **副作用分类**：`ax state` 只读；`ax click`/`type` 有副作用；六处 allowlist 一致，取消/超时 `sideEffect: "uncertain"`。

### 验证（实际执行）

- `pnpm exec tsc -b packages/shared/tsconfig.json` → 通过。
- `pnpm exec tsc -b packages/desktop/tsconfig.main.json packages/desktop/tsconfig.host.json` → 通过。
- `pnpm --filter @zcode/contracts build` / `@zcode/core build` / `@zcode/adapters build` → 全部通过
  （环境 Node v24.19.0 与 mise.toml 24.14.0 有 engine 警告，不影响构建）。
- `pnpm --filter @zcode/core exec vitest run tests/browser-manifest.test.ts tests/browser-client.test.ts` →
  2 files / 52 tests passed。
- `pnpm --filter @zcode/browser-use-plugin exec vitest run test/bundle-boundary.test.ts` →
  1 passed（browser-client bundle 仍在 150,000 bytes 限制内）。
- `pnpm --filter @zcode/node-repl-host exec vitest run test/bundle-boundary.test.ts` → 1 passed。
- `pnpm --dir apps/zcode-cli test:browser-headless`（构建 CLI 包 + 真实 Chromium）→ 1 file / 5 tests passed；
  新增用例覆盖 MCP js → browser-client → broker → port → Chromium 的 type（自动补全 + Combobox 焦点漂移 +
  末字符真实按键）、密码脱敏、原生 select、原生 date + 非法格式错误、click 状态回显 + 新增标记写回、150ms 异步 fetch settle、
  固定遮罩遮挡精确错误且不派发点击、固定底栏居中重滚点击成功、stale 节点 `ref_not_found`、导航动作 `navigated:true`
  与回显新页面。
- `env -u ELECTRON_RUN_AS_NODE pnpm --filter @zcode/desktop test:chrome-extension-bridge-smoke -- --channel=msedge`
  → `{"ok":true,"browser":"Microsoft Edge (Zeno extension)"}`；新增 AX 动作验证：扩展链路 `ax type`（AX Name → ZCode）、
  `ax click`（AX Submit → 回显 `Submitted ZCode`、新节点 `*`、tab 写回后下一次 state 无新增标记）、固定遮罩遮挡错误
  （`occluded` + `ax-overlay`/`AX Overlay` + 指引）、与直连 Playwright CDP 会话（同一 `executeBrowserCommandOnView("ax")`）
  的遮挡点击与 click 状态回显归一化后一致。
- `pnpm exec oxlint <19 个改动/新增 TS 文件>` → 0 warnings / 0 errors。
- `pnpm architecture:check --changed` → `architecture: OK`，violations 0 / new 0。

### 未覆盖 / 说明

- Desktop IAB 的 `sendInputEvent` / `webContents.insertText` 键盘分支复用既有 `dispatchKey` 规则并已通过类型检查，
  但当前没有 Electron guest 实机自动化；扩展链路与 CLI headless 的真实浏览器键盘路径均已实测。
- smoke 中直连 Playwright CDP 的对比页位于第二个 window，CDP 键盘事件按窗口焦点路由（既有注释现象），
  因此直连路径的 type 键盘对比未在该脚本做，改为对比 click/遮挡/状态回显；type 键盘路径由扩展链路与无头 E2E 覆盖。
- 弹窗阻塞下的安全中止仍属于 Ticket 07；batch 属于 Ticket 06（已预留 `returnState: false` 与 `AxActionOutcome`）。
- 未运行根目录全量 `pnpm typecheck` / `pnpm lint`（按任务边界避免与 Ticket 09 并发工作冲突）。
