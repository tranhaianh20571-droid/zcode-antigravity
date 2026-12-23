# 06: AX batch：单次调用多步 + 变化即安全中断

**What to build:** 一个表单的多个确定性步骤可以在单次调用内完成；一旦页面发生导航、弹出新 tab、出现弹窗或某步报错，立即安全中断并返回已完成步骤、中断原因与最新状态，绝不拿可能已失效的节点标识继续点击。

**Blocked by:** 05 AX 动作：click / type + settle + 遮挡检测 + 状态回显

**Status:** resolved

- [x] 单次调用按序执行多步，共享同一份 AX 会话
- [x] 遇到页面导航或 URL 变更、新开 tab、JS 弹窗、步骤报错时立即中断，不再执行后续步骤
- [x] 返回已完成步骤摘要、中断原因与最新状态；不复用失效的节点标识
- [x] 动作可能打开新 tab 时，在返回中直接提示新 tab
- [x] 语义边界明确：同一静态表单可串联；自动补全、跳转、弹窗类动作作为当前批次终点
- [x] 中断与超时路径按副作用分类标记
- [x] 无头端到端覆盖 batch 成功路径与每一种中断原因

## Answer

### 实现

- **共享核心（受管模块 `packages/shared/src/browser-ax/`，每个文件 < 800 行，`contract.ts` 253 行 < 300）**
  - `batchContract.ts`：`AX_BATCH_MAX_STEPS = 20`、`axBatchStepSchema`（`{ kind:"click", nodeId }` / `{ kind:"type", nodeId, text }`，
    strict、nodeId 正整数、text ≤100,000）、`axNewTabSchema { targetId?, tabId?, url, title }`、
    `axBatchStepOutcomeSchema { index, kind, nodeId, navigated, settled, elapsedMs }`、
    `axBatchAbortReasonSchema = "navigated" | "new_tab" | "dialog" | "step_error"`、`axBatchErrorSchema { code, message, sideEffect? }`、
    `axBatchOutcomeSchema { kind:"batch", completed, total, steps, aborted, abortReason?, abortStepIndex?, error?, newTab?, dialog?, navigated, settled, elapsedMs }`。
  - `dialogContract.ts`：共享 `axDialogSchema`（contract.ts 与 batchContract.ts 复用，避免重复）。
  - `contract.ts`：`axActionOutcomeSchema` 新增可选 `newTab`；新增 `axCommandActionOutcomeSchema = union(单步, batch)`；
    `browserAxResultSchema.action` 改为该联合；`AxActionBaseInput` 新增 `newTabProbe?: AxTabListProbe`；新增 `BatchAxInput` /
    `AxBatchResult`、`AxTabListEntry` / `AxTabListProbe`、`BrowserAxContract.batchAx`；re-export batch 契约。
  - `actions.ts`：抽出共享单步执行器 `executeAxStep` / `runAxStep`（resolve → 安装 settle 监视器 → 命中/遮挡/点击或 type →
    settle，返回不含回显的摘要），`clickAx` / `typeAx` 复用之并在单步结果附 `action.newTab`；页面侧 type 脚本模板拆到
    `typeScripts.ts`。新增 `cleanupCdp` + 150ms 有界监视器清理（batch 弹窗/取消时不挂起）。
  - `dialogWatch.ts`：`createAxDialogWatch` 包装 `AxCdpSender`，每 15ms 轮询 tab 所有者注入的 `readDialog` 并在每次 `send`
    前同步检查；弹窗出现时所有在途 CDP 调用立即以 `AxDialogDetectedError` 拒绝（`settle.ts` 对该错误向上传播）。
  - `targets.ts`：新 tab 快照/对比接缝。优先 `newTabProbe.list()`（扩展 `tabs.list`），否则 `Target.getTargets` +
    `Target.getTargetInfo`（自身 targetId 用于 opener 过滤）；发现新 page target/新 tab 后最多轮询 250ms 等 url/title 就绪；
    两条路径都不可用（或 probe 抛错）时退化为不检测，不误报。
  - `batch.ts`：`batchAx` 编排：初始弹窗检查（静态 `dialog` 或 `readDialog` 非空 → 立即 dialog 中止，不执行步骤）→
    基线快照 + 批次起始 URL → 逐步执行（每步前复查延迟发生的弹窗/URL 变化/新 tab；每步独立 objectGroup 与 settle 监视器，
    只在结束后回显一次状态）→ 步骤后按「弹窗 → 导航（`settled.navigated` 或 `location.href` 偏移）→ 新 tab」检查，
    步骤抛 `AxActionError` 记 `step_error` 并收进 `action.error`（返回 `ok: true` + 最新状态）→ 弹窗阻塞时（`Runtime.evaluate`
    挂起）以 250ms 超时尝试读取，失败则用 `Page.getNavigationHistory` 取 url/title 构造部分状态（顶部
    `[dialog <type>: "<message>"]` + 不可用说明行，`nodeIds: []`）。
  - `index.ts` / `contract.example.ts` / `CONTRACT.md` 同步。
- **命令契约**
  - `packages/shared/src/browser-use/commands.ts`：`browserAxCommandSchema` 新增 strict batch 变体
    `{ method:"ax", action:"batch", steps: 1–20, returnState?, maxChars?, tabId? }`；`result.ts` 的 `axAction` 改用
    `axCommandActionOutcomeSchema`（单步或 batch 摘要联合）。
  - CLI 镜像 `apps/zcode-cli/packages/contracts/src/interfaces/browser-control.port.ts`：新增 batch 命令变体、
    `BrowserAxNewTab { targetId?, tabId?, url, title }`、`BrowserAxBatchStep`、`BrowserAxBatchStepOutcome`、
    `BrowserAxBatchAbortReason`、`BrowserAxBatchOutcome`、`BrowserAxCommandActionOutcome`，同步 `BrowserAxActionOutcome.newTab`、
    `BrowserAxResult.action`、`BrowserCommandResult.axAction`。
- **CLI headless（`apps/zcode-cli/packages/adapters/src/browser/index.ts`）**
  - `executeSessionCommand` 的 `case "ax"` 新增 batch：同一 `newCDPSession(page)` 内调用 `batchAx`，透传
    `readDialog = () => session.dialogInfoFor(tab.id)`、`previousNodeIds`、`dialog`、`signal`；结果 `ok: true`，带状态回显时
    写回 `tab.axNodeIds = result.state.nodeIds`（弹窗部分状态写回 `[]`，下次保守重标新增）并注入 `dialog`（优先
    `action.dialog`）与 `action`，`returnState:false`/回显失败返回 `axAction`-only。
  - 弹窗阻塞期间 Playwright `CDPSession.detach()` 也会挂起（实测），`finally` 的 detach 改为 250ms 有界等待。
- **Desktop（IAB + External Browser Bridge 共用）**
  - `browserCommandTypes.ts`：`BrowserAxCommandContext` 新增 `readDialog?: () => BrowserDialog | null` 与
    `newTabProbe?: AxTabListProbe`。
  - `browserCommandPageHandlers.ts` `handleAxCommand`：`common` 透传 `newTabProbe`；新增 batch 分支（`createAxInputDriver(view)`
    同时用于 batch 的 type 步；batch 结果 `ok: true` + `ax { ...state, dialog: action.dialog ?? readDialog() ?? dialog, action }` +
    `axAction`，或 `axAction`-only）。
  - `browserGuestManager.ts`（IAB）注入 `readDialog: () => pendingDialogs.get(tabId) ?? null`，不注入探针（Electron
    `webContents.debugger` 的 `Target.getTargets` 实测可用）；`chromeExtensionBrowserBackend.ts` 注入
    `readDialog: () => tab.view.dialog` 与 `newTabProbe`（`connection.request("tabs.list")` 前后快照，`id = chrome tabId`，
    `tabId = "chrome-tab:<id>"`，透传命令 `signal`）；原有 `result.ok && result.ax` 写回逻辑覆盖 batch。
- **browser-client facade / manifest**
  - `facade.ts`：`AxTab` 新增 `batch(steps: readonly AxBatchStep[], options?: { maxChars?: number })`；校验非空数组与 click/type 步
    形状（非法抛 `TypeError`），构造 `{ method:"ax", action:"batch", steps, maxChars?, tabId }` 经 `runAxAction` 返回 payload；
    `AxBatchStep` 类型导出；`index.ts` 导出 `AxBatchStep`。`AxTab` 默认回显下 batch 步骤错误不抛 `BrowserCommandError`。
  - `manifest.ts` 回退 manifest version 13→14、声明 `AxAPI.batch`；`browser-use-plugin/docs/api.json` version 14→15，
    新增 `AxAPI.batch`、types `AxBatchStep` / `AxNewTab` / `AxBatchOutcome`、更新 `BrowserAxResult` 类型与 `semantics.axBatch`
    （模型可见语义边界）。
  - 测试 `browser-manifest.test.ts`（version 15 + 三端暴露 `AxAPI.batch`）、`browser-client.test.ts`（batch 命令构造、maxChars、
    参数校验、fakeExecute batch 摘要）。
- **规格与文档**
  - `docs/browser-use/2026-12-19-browser-ax-fast-path-spec.md`：§1 实测事实新增弹窗阻塞/Target 域/扩展 `Not allowed` 行；
    §2 规则 17–24（步骤 schema、中断顺序与返回形状、新 tab 提示与探针、语义边界、弹窗部分状态、节点记忆/副作用/预算）；
    §4 契约/结果形状/核心接缝（`batchAx`、`readDialog`、`newTabProbe`、`AxTabListProbe`）；§5 batch 事件顺序；
    §7 batch/新 tab 检测实测与弹窗细节；§8 AXS-24..AXS-30、AXS-22/23/26 更新；§9 非目标更新。
  - `docs/browser-use/2026-07-07-browser-control-protocol-spec.md` §2.1、
    `docs/browser-use/2026-07-07-browser-client-lib-spec.md` §2.1、
    `docs/browser-use/2026-07-13-cli-headless-cdp-backend-spec.md`（P0 列表 + HCDP-016）、
    `docs/browser-use/2026-11-18-chrome-extension-backend-spec.md`（§6/§9 batch + 探针）、
    `apps/zcode-cli/packages/browser-use-plugin/docs/ax.md`（batch 章节、语义边界、中断原因、newTab、弹窗部分状态）、
    `control-browser-compact/SKILL.md`（batch 使用与中止提醒；未改 baseline SKILL.md）、
    `packages/desktop/src/main/browserView/chromeExtension/CONTRACT.md`、
    `docs/testing/browser-use-coverage-matrix.md`（BCP-238 更新 + BCP-239..243）。

### 关键设计决定

- **步骤 schema**：`{ kind:"click", nodeId }` / `{ kind:"type", nodeId, text }`，与 `AxActionOutcome.kind` 命名一致，
  discriminatedUnion + strict；`AX_BATCH_MAX_STEPS = 20`（最坏 20 × settle 上限仍落在 host 30s 预算内）。
- **batch 返回形状**：`result.ax.action` 与 `result.axAction` 为 `AxActionOutcome | AxBatchOutcome` 联合；batch 用
  `kind:"batch"` 区分。`steps` 只记录已完整执行（分发+settle）的步骤，`completed = steps.length`，`abortStepIndex` 标识
  遭遇/触发中止的步骤（step_error 与中途 dialog 不计入 completed；引发导航/新 tab 的步骤算完成且 `navigated`/下标指向它）。
  步骤错误不让命令失败（前面步骤已产生副作用），统一返回 `ok:true` + `action.abortReason:"step_error"` + `action.error { code, message, sideEffect? }` + 最新状态。
- **中止优先级/检测顺序**：初始弹窗 →（每步前复查延迟变化）弹窗/URL 偏移/新 tab → 步骤执行（`AxActionError` → step_error；
  弹窗观察器拒绝 → dialog）→ 步骤后弹窗 → navigated → 新 tab。`navigated` 同时覆盖 settle 的 `navigated` 与步骤前后
  `location.href` 偏移（含 `history.pushState`）。
- **新 tab 检测（实测结论）**：`Target.getTargets` 在 Playwright page CDPSession 与 Electron `webContents.debugger` 可用
  （新 page target 带 `openerId`，`target="_blank"` / `rel=noopener` / `window.open` 均验证；真实弹窗阻塞求值期间仍立即返回），
  但 Edge 159 `chrome.debugger` 主会话调用返回 `-32000 Not allowed`；因此新增可选 `AxTabListProbe` 接缝，扩展 backend 注入
  `tabs.list` 快照对比（返回 `tabId: "chrome-tab:<id>"`），core 优先用探针、避免必败的 Target 调用。单步 click/type 也走同一
  接缝在 `action.newTab` 直接提示新 tab（不中断单步）。
- **弹窗中止（Ticket 06 范围）**：不自动 accept/dismiss；tab 所有者注入 `readDialog`（CLI `dialogInfoFor` / IAB
  `pendingDialogs` / 扩展 `view.dialog`），观察器 15ms 轮询 + send 前同步检查，挂起的 `Runtime.evaluate` /
  `Input.dispatchMouseEvent` 立即被拒绝；弹窗阻塞时尝试 250ms 读状态，失败改用 `Page.getNavigationHistory`（实测弹窗期间立即可用）
  构造部分状态，`text` 顶部为 `[dialog ...]` + 不可用说明行，`nodeIds: []`；观察器拒绝清理时用原始 CDP 做 150ms 有界监视器清理；
  CLI detach 250ms 有界。单步动作/通用弹窗事件接缝的安全中止仍留给 Ticket 07。
- **语义边界**：静态表单的确定性 click/type 可串联；自动补全（异步建议/重渲染改变后续目标）、跳转、新 tab、弹窗类动作必须是
  批次最后一步——一旦触发即安全中断，后续步骤不会执行。写入 AX 规格、`docs/ax.md`、compact skill 与 `api.json semantics.axBatch`。
- **副作用分类**：六处 allowlist 逐处核实均为 `command.method === "ax" && command.action !== "state"`，因此 `batch` 自动归为
  有副作用；取消/超时沿用 `sideEffect: "uncertain"`（host 桥 30s 超时 `mayHaveSideEffects`、CLI adapter 取消 `hasSideEffects`、
  guest manager/扩展 `isSideEffecting`），仅更新注释。`AxActionError` 的 `ref_not_found`/`execution_error` + `sideEffect` 在
  batch 中映射进 `action.error`；非步骤级异常（取消/意外 CDP 失败）仍向上抛出由 backend 分类。

### 验证（实际执行）

- `pnpm exec tsc -b packages/shared/tsconfig.json` → 通过（exit 0）。
- `pnpm exec tsc -b packages/desktop/tsconfig.main.json packages/desktop/tsconfig.host.json` → 通过（exit 0）。
- `pnpm --filter @zcode/contracts build` / `@zcode/core build` / `@zcode/adapters build` → 全部通过（exit 0）。
- `pnpm --filter @zcode/core exec vitest run tests/browser-manifest.test.ts tests/browser-client.test.ts tests/browser-use-profile.test.ts`
  → 3 files / 61 tests passed。
- `pnpm --dir apps/zcode-cli test:browser-headless`（构建 CLI 包 + 真实 Chromium）→ 1 file / 7 tests passed；新增 2 个用例：
  batch 成功路径（type/type/click 一次调用、`completed = total = 3`、`aborted:false`、回显 `Saved Ada Lovelace`、下次 state 无 `*`）；
  四种中止原因共五个场景（stale step_error `ref_not_found` + 指引且 Save 未执行、`history.pushState` URL 变更 navigated、整页导航 navigated 并回显
  `Batch Next`、单步 click `newTab` + batch new_tab 且 Save 未执行并出现 2 个 `/batch-popup` tab、`alert` dialog 立即中止 +
  `[dialog alert: "ZCode confirm?"]` 部分状态 + `nodeIds: []` + 未自动处理、`getJsDialog().dismiss()` 后恢复为 `After Alert`）。
- `env -u ELECTRON_RUN_AS_NODE pnpm --filter @zcode/desktop test:chrome-extension-bridge-smoke -- --channel=msedge`
  → `{"ok":true,"browser":"Microsoft Edge (Zeno extension)"}`；新增 batch 验证：扩展链路 batch type+click 成功
  （`completed:2`、`aborted:false`、回显 `Submitted Batch`、`axAction` 同步）；遮罩遮挡 step_error（`error.code:"execution_error"`、
  含 `occluded by <div#ax-overlay>` 与 `re-read state`、后续 AX Submit 未执行）；`AX Popup` 经 `tabs.list` 探针触发 `new_tab`
  （`newTab.url` 为 `/second?popup=1`、`title: "Second"`、后续步骤未执行）；`AX Next` 触发 `navigated` 并回显 `/second`。
- `pnpm exec oxlint <20 个改动/新增 TS 文件>` → 0 warnings / 0 errors。
- `pnpm architecture:check --changed` → `architecture: OK`，violations 0 / new 0。
- `pnpm exec oxfmt --check <改动/新增 ts/json>` → All matched files use the correct format。

### 未覆盖 / 说明

- IAB 的 popup 新 tab 路径未做 Electron 实机自动化：用一次性本机 Electron 脚本验证了 `webContents.debugger` 的
  `Target.getTargets` / `Target.getTargetInfo` 可用（隐藏 BrowserWindow + 第二个窗口的新 page target 被发现）；IAB 复用同一
  Electron debugger 与 `handleAxCommand`，但「窗口内新 `<webview>` guest target 出现时机/opener 字段」仍属本机未自动化的剩余风险。
- 单步 click/type 在弹窗打开时的挂起/中止与受控视图事件接缝仍由 Ticket 07 处理；本票只保证 batch 的 `dialog` 中止、弹窗不自动处理与
  阻塞时的部分状态。弹窗阻塞时 CLI detach 被放弃后，未完成的 settle 监视器清理依赖弹窗关闭后页面恢复或会话 detach（已记录在规格 §7）。
- 未运行根目录全量 `pnpm typecheck` / `pnpm lint`（按任务边界）。
