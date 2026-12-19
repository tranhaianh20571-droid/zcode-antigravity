# 07: 弹窗安全中止

**What to build:** 页面出现 JS 弹窗时，AX Fast Path 立即中止当前动作或批次，并在返回状态顶部标注弹窗类型与内容，绝不自动确认——因为 External Browser Bridge 操作的是用户已登录的真实浏览器。弹窗阻塞求值与输入时也不会挂死。

**Blocked by:** 05 AX 动作：click / type + settle + 遮挡检测 + 状态回显

**Status:** resolved

- [x] 受控视图接缝补齐弹窗/事件可见性，或在 tab 所有者层加前后置检查
- [x] 弹窗出现时立即中止当前动作与批次，并在状态顶部标注弹窗类型与内容
- [x] 绝不自动 accept；交由模型显式处理，高危确认先征求用户
- [x] 弹窗阻塞页面求值与输入时，中止路径生效，不会挂到命令预算耗尽
- [x] 扩展侧子会话的弹窗盲区如实标注，不伪造确定性
- [x] 无头端到端与扩展桥验收覆盖弹窗中止
- [x] 对应运行时语义与弹窗相关规格章节已更新

## Answer

### 实现

- **共享核心（受管模块 `packages/shared/src/browser-ax/`，每文件 < 800 行，`contract.ts` 267 行 < 300）**
  - 新增 `dialogState.ts`：弹窗阻塞期间的部分状态与有界等待公共实现——`withTimeout`（可选 `onTimeout`）、
    `safeReadDialog`、`readAxPageIdentity`（`Page.getNavigationHistory`，≤250ms，url 回退 `fallbackUrl`）、
    `buildPartialDialogState`（`url:` / `title:` / `loading: false` / `[dialog <type>: "<message>"]` / 不可用说明行，
    `nodeIds: []`、`omitted: 0`、`unverified: 0`）。`readAxState` / `actions` / `batch` 共用，消除 batch 私有副本。
  - `contract.ts`：`axActionOutcomeSchema` 新增可选 `aborted?: boolean`、`abortReason?: "dialog"`、`dialog?: AxDialog`；
    `AxActionBaseInput` 与 `ReadAxStateInput` 新增 `readDialog?: () => AxDialog | null` 与 `fallbackUrl?: string`
    （`BatchAxInput` 继承，不再重复声明）；注释明确核心不自动处理弹窗与单步中止语义。
  - `readAxState.ts`：拆出 `readAxStateCore`，导出 `readAxState` 弹窗感知包装与 `readAxStateForOpenDialog`：
    - 传入 `readDialog` 时：开始前已报告弹窗 → `readAxStateForOpenDialog`（≤250ms 有界完整读取尝试，cutoff 包装超时后
      不再发后续 CDP 调用；失败/超时回退导航历史 + 部分状态）；读取途中包 `createAxDialogWatch`，在途 CDP 调用立即以
      `AxDialogDetectedError` 拒绝并转为部分状态；读取结束瞬间才侦测到弹窗也回退部分状态。`describeFrameId` 与
      `verifyNodes` 的兜底 catch 不再吞掉 `AxDialogDetectedError`。
    - 未传 `readDialog` 时保持原行为（仅渲染静态注入的 `dialog` 头部）。
  - `actions.ts`：单步 `clickAx` / `typeAx`（共用 `executeSingleAxAction`）接入与 batch 相同的弹窗安全中止：
    - 开始前 `readDialog()`（提供时为准）或静态 `dialog` 非空 → 不派发任何输入，直接返回 `aborted: true`、
      `abortReason: "dialog"`、`dialog` 与部分状态。
    - 动作期间用 `createAxDialogWatch` 包住全部 CDP 调用（解析节点、安装/清理 settle 监视器、命中/遮挡、鼠标/键盘派发、
      settle 求值），`cleanupCdp: rawCdp` 使监视器清理有界（≤150ms）；弹窗出现/在途调用挂起时观察器 15ms 内拒绝，
      立即返回 `ok: true` 结果：`action = { kind, nodeId, navigated: false, settled: false, elapsedMs, aborted: true,
      abortReason: "dialog", dialog }`（`action.dialog` 必有）；步骤完成后的延迟弹窗同样按中止处理（不再检测新 tab）。
    - 弹窗中止后的状态回显走 `readAxStateForOpenDialog`（≤250ms 有界尝试 → 阻塞则部分状态）；非弹窗回显传 `readDialog`
      保持弹窗感知；`returnState: false` 时 `axAction` 仍带完整摘要（含 `dialog`）。
  - `batch.ts`：改用 `dialogState.ts` / `readAxStateForOpenDialog`；回显传 `readDialog`；行为与既有 batch 弹窗中止一致。
  - `CONTRACT.md` 同步弹窗接缝、单步中止结果、部分状态与文件划分。
- **命令契约 / CLI 镜像 / 客户端**
  - `apps/zcode-cli/packages/contracts/src/interfaces/browser-control.port.ts`：`BrowserAxActionOutcome` 同步
    `aborted?` / `abortReason?: "dialog"` / `dialog?`。
  - `facade.ts`：`AxTab.state/click/type` 注释更新（弹窗绝不自动处理、单步中止结果与部分状态）；运行时无需改动。
  - manifest：`docs/api.json` 15→16（`BrowserAxResult` 单步摘要新增字段、新增 `semantics.axDialog` 弹窗规则），
    `FALLBACK_MANIFEST` 14→15；`browser-manifest.test.ts` 期望 version 16；未新增成员/命令，`browser-client.test.ts` 保持通过。
- **CLI headless（`apps/zcode-cli/packages/adapters/src/browser/index.ts`）**
  - `case "ax"`：每命令创建新鲜闭包 `readDialog = () => session.dialogInfoFor(tab.id)` 与 `fallbackUrl = tab.page.url()`，
    与静态 `dialog` 一起传入 `readAxState` / `clickAx` / `typeAx` / `batchAx`；状态/单步/批次返回的 `ax.dialog` 取
     `action.dialog ?? readDialog() ?? dialog`（不再返回动作前旧值）；`ax state` 返回 `readDialog() ?? dialog`。
  - 弹窗表由 `ManagedCdpSession` 的 Playwright `page.on("dialog")` 监听器更新（有监听器时 Playwright 不自动 dismiss，
    且不走 CDP `Page.javascriptDialogOpening`）；`handleDialog` 显式 accept/dismiss 后 `clearDialog`；`finally` 的
    `client.detach()` 保持 250ms 有界等待（弹窗阻塞时不再拖住命令返回）。
- **Desktop（IAB + External Browser Bridge 共用）**
  - `browserCommandPageHandlers.ts` `handleAxCommand`：`common` 透传 `readDialog`（由 `opts.ax` 注入的新鲜闭包）与
    `fallbackUrl = view.webContents.getURL()`；`state` 返回 `dialog: readDialog?.() ?? dialog`；batch/单步 `ax.dialog` 取
    `action.dialog ?? readDialog?.() ?? dialog`。
  - `browserCommandTypes.ts` 注释更新；`browserGuestManager.ts`（IAB `pendingDialogs`）与
    `chromeExtensionBrowserBackend.ts`（扩展 `tab.view.dialog`）已有 `readDialog` 接线，更新注释说明同时覆盖状态读取与
    单步动作，并标注扩展子会话弹窗盲区。`ChromeExtensionTabView` 丢弃带 `sessionId` 的子会话事件、只跟踪主会话
    `Page.javascriptDialogOpening`/`Closed`，跨站 OOPIF 子 frame 弹窗不可见，属已知盲区。
- **规格与文档**
  - `docs/browser-use/2026-12-19-browser-ax-fast-path-spec.md`：状态头更新；实测事实新增 CLI Playwright 弹窗表一行；
    规则 15 更新、规则 22 扩展、新增规则 25（单步 click/type 弹窗中止结果形状与清理预算）、规则 26（`ax state` 弹窗感知与
    部分状态形状）、规则 27（`readDialog` 接缝选择与扩展子会话盲区）；§3 弹窗所有者；§4.2 schema/结果形状；§4.3 核心接缝
    与文件划分（`dialogState.ts`）；§5 三端事件顺序更新；§7 弹窗边界重写；§8 AXS-09 更新 + AXS-31..34；§9 非目标更新。
  - `docs/browser-use/2026-07-07-browser-control-protocol-spec.md` §2.1（单步摘要字段、单步/状态弹窗中止、manifest 16/15）、
    `docs/browser-use/2026-07-07-browser-client-lib-spec.md` §2.1、
    `docs/browser-use/2026-07-13-cli-headless-cdp-backend-spec.md`（AX 弹窗接线 + HCDP-017）、
    `docs/browser-use/2026-11-18-chrome-extension-backend-spec.md`（弹窗接缝、子会话弹窗盲区、§9 弹窗中止验收）、
    `docs/browser-use/2026-07-12-browser-use-runtime-semantics-spec.md` 新增 §2.4、
    `docs/browser-use/2026-07-15-embedded-browser-javascript-dialog-origin-spec.md` 新增 AX 自动化弹窗章节与验收 9、
    `packages/shared/src/browser-ax/CONTRACT.md`、`apps/zcode-cli/packages/browser-use-plugin/docs/ax.md`、
    `skills/control-browser-compact/SKILL.md`（未改 baseline SKILL.md）、`docs/testing/browser-use-coverage-matrix.md`
    （BCP-238 version 更新、BCP-242 更新、新增 BCP-244/245）。
  - `.oxlintrc.json`：`packages/desktop/scripts/chrome-extension-bridge-smoke.ts` 原有效代码行正好 800，按验收要求在同一脚本
    补充弹窗中止用例后按仓库既有约定登记为 `max-lines` 告警（不机械拆分真实浏览器验收流程）。

### 关键设计决定

- **弹窗可见性接缝**：选择保留 tab 所有者注入的 `readDialog: () => AxDialog | null` 新鲜闭包（CLI `session.dialogInfoFor(tab.id)`、
  IAB `pendingDialogs`、扩展 `ChromeExtensionTabView.dialog`），不新增 ControlledView / `AxCdpSender` 事件总线。受控视图本身
  无状态、动作/批次跨三端共享同一纯 CDP 核心；tab 所有者已经唯一持有弹窗状态，第二套事件通道只会制造重复状态。核心在
  开始前、每次 CDP 发送前同步检查、执行中每 15ms 轮询、结束后复查；弹窗立即拒绝在途 CDP 调用。
- **单步弹窗中止结果形状**：与 batch 一致返回 `ok: true`（动作可能已分发，弹窗不是可重试失败）+
  `action.aborted: true` + `action.abortReason: "dialog"` + `action.dialog`，`ax.dialog` 同步弹窗；状态回显为部分状态
  （`text` 第 4 行 `[dialog <type>: "<message>"]` + 说明行、`nodeIds: []`）。`returnState: false` 只返回 `axAction` 仍含
  `dialog`；模型必须显式 `getDialog` / `handleDialog`（高危确认先征求用户），之后重新 `tab.ax.state()`。
- **弹窗已打开时的动作**：开始前 `readDialog()`（提供时以此为准）或静态 `dialog` 非空即不派发任何输入，直接返回上述中止结果。
- **阻塞处理与有界等待**：实测弹窗期间 `Runtime.evaluate` / `Page.getFrameTree` / `Input.dispatchMouseEvent(mouseReleased)` /
  `session.detach()` 挂起，`Page.getNavigationHistory` 立即可用。① 单步/批次观察器 15ms 内拒绝在途调用；② settle 监视器清理
  用原始 CDP 且 ≤150ms；③ 弹窗后状态读取先做 ≤250ms 有界完整读取（cutoff 包装，超时后放弃的读取不再发后续 CDP 调用），
  失败回退 `Page.getNavigationHistory`（≤250ms，url 回退 `fallbackUrl`）构造部分状态；④ CLI `detach()` ≤250ms；
  ⑤ `ax state` 阻塞时同样有界返回部分状态，不挂到 host 30s 命令预算。绝不自动 accept/dismiss 弹窗，页面脚本停在弹窗处。
- **子会话盲区**：扩展丢弃带 `sessionId` 的子会话事件、主会话看不到跨站 OOPIF 子 frame，子 frame 内的弹窗不会进入
  `readDialog`；状态末尾盲区行保留 `content, dialogs and child-session events are invisible`，扩展规格/`docs/ax.md`/覆盖矩阵
  如实说明，不伪造确定性。

### 验证（实际执行）

- `pnpm exec tsc -b packages/shared/tsconfig.json` → 通过（exit 0）。
- `pnpm exec tsc -b packages/desktop/tsconfig.main.json packages/desktop/tsconfig.host.json` → 通过（exit 0）。
- `pnpm --filter @zcode/contracts build` / `@zcode/core build` / `@zcode/adapters build` → 全部通过（exit 0）。
- `pnpm --filter @zcode/core exec vitest run tests/browser-manifest.test.ts tests/browser-client.test.ts tests/browser-use-profile.test.ts`
  → 3 files / 61 tests passed（manifest version 16）。
- `pnpm --filter @zcode/browser-use-plugin exec vitest run test/bundle-boundary.test.ts test/subagent-browser-boundary.test.ts test/browser-use-profile.test.ts`
  → 3 files / 3 tests passed。
- `pnpm --dir apps/zcode-cli test:browser-headless`（构建 CLI 包 + 真实 Chromium）→ 1 file / 8 tests passed；新增用例
  「aborts single AX click/type actions on JS dialogs and keeps AX state reads non-blocking」覆盖：
  click `confirm('Delete item?')` 立即中止（<5s，`action.aborted: true` / `abortReason: "dialog"` / `dialog`、`ax.dialog`、
  `text` 第 4 行 `[dialog confirm: "Delete item?"]`、说明行、`nodeIds: []`）；弹窗打开期间 `tab.ax.state()` 非阻塞返回部分状态；
  `getDialog` 仍读到未自动处理的弹窗；显式 `handleDialog(false)` 后 confirm=false 分支 `Kept item`、`dialog: null`、状态恢复完整；
  type 输入触发 `alert('Typing blocked')` 同样中止、弹窗期间 state 部分状态、显式 dismiss 后恢复；延迟弹窗在 settle 求值期间
  出现（在途 fetch 维持 settle 轮询 + 30ms `setTimeout(alert)`）同样立即中止并恢复；既有 batch 弹窗中止用例继续通过。
- `env -u ELECTRON_RUN_AS_NODE pnpm --filter @zcode/desktop test:chrome-extension-bridge-smoke -- --channel=msedge`
  → `{"ok":true,"browser":"Microsoft Edge (Zeno extension)"}`（Edge 159 + 真实扩展 + 真实 bridge）；新增 AX Dialog
  `confirm('AX Confirm?')` 单步 `ax click` 中止（约 1.4s 返回：`action.aborted/abortReason/dialog`、`ax.dialog`、`axAction` 一致、
  `nodeIds: []`、第 4 行 `[dialog confirm: "AX Confirm?"]`、说明行）；`getDialog` 仍为 confirm；弹窗期间 `ax state` 返回部分状态；
  显式 `handleDialog(accept:false)` 后 `Dialog dismissed`、`dialog: null`、节点恢复；跨源 OOPIF 盲区行含
  `content, dialogs and child-session events are invisible`。
- `pnpm exec oxlint <10 个根配置覆盖的改动/新增 TS 文件>` → 1 warning / 0 errors（唯一 warning 为已登记的
  `chrome-extension-bridge-smoke.ts` max-lines：874 > 800，本票新增弹窗验收使原 800 行脚本超限）；CLI 包内
  `oxlint` 针对改动的 contracts/core/adapters 文件 → exit 0。
- `pnpm architecture:check --changed` → `architecture: OK`，violations 0 / baseline 0 / new 0。
- `pnpm exec oxfmt --check`（根仓改动/新增 ts/json）→ 全部通过（含新增 `dialogState.ts`、`chrome-extension-bridge-smoke.ts`、
  `.oxlintrc.json`）；CLI 侧对其自身 oxfmt 版本下 HEAD 干净的文件（`api.json`、`browser-control.port.ts`、`facade.ts`、
  `browser-manifest.test.ts`、`manifest.ts`）格式化并通过；`adapters/src/browser/index.ts` 与
  `headless-browser.e2e.test.ts` HEAD 已有既有格式偏差（未整文件重排），本票新增行已按 CLI 格式对齐。

### 未覆盖 / 说明

- IAB Electron guest 的真实弹窗时序未自动化（复用同一 `handleAxCommand`、`AxDialogWatch` 与 `pendingDialogs`
  `Page.javascriptDialogOpening` 接线，桌面 main/host 类型检查通过）；真实 Chromium（CLI headless）与真实 Edge 159（扩展桥）
  两条链路均有端到端回归。
- 弹窗阻塞时被放弃的有界完整状态读取依赖 cutoff 停止后续 CDP 调用；已发出的挂起 `Runtime.evaluate` 在弹窗关闭后自然落定，
  其结果被 `withTimeout` 的已挂拒绝处理吸收，不再影响后续命令（每次命令独立 CDPSession / 受控视图管道）。
- 未运行根目录全量 `pnpm typecheck` / `pnpm lint`（按任务边界）。
