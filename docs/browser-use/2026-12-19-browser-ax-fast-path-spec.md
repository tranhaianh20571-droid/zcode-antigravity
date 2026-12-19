# AX Fast Path 规格（状态读取与 click/type 动作）

> 状态：状态读取已实现（Ticket 03 CLI headless；Ticket 04 Desktop 内置浏览器与 External Browser Bridge 双后端接线）；
> click/type 动作、事件驱动 settle、遮挡检测与状态回显已实现（Ticket 05）。
>
> 日期：2026-12-19。
>
> 上位规格：`2026-07-07-browser-control-protocol-spec.md`（命令契约）、
> `2026-07-13-cli-headless-cdp-backend-spec.md`（CLI headless backend）、
> `2026-07-07-browser-client-lib-spec.md`（browser-client 对象图）。
>
> 设计依据：`docs/adr/0005-ax-fast-path-with-playwright-fallback.md`；术语以根目录 `GLOSSARY.md` 为准。
>
> 范围：定义 AX Fast Path 的**状态读取**（`ax` 的 `state` 动作）与 **click/type 动作**（滚动/命中检测/遮挡、
> 事件驱动 settle、状态回显、失败指引）及其在 CLI headless、Desktop 内置浏览器（IAB）与
> External Browser Bridge（Chrome/Edge 扩展）三端的端到端贯通。
> batch、弹窗安全中止与 Browser Use Profile 分别由后续工单定义，本规格不覆盖。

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
| Edge 159 原始 CDP 与 `chrome.debugger` 复测（2026-12-19）：**真实 JS 弹窗打开期间** `Page.getFrameTree` / `Accessibility.getFullAXTree` / `Runtime.evaluate` 均挂起，只有 `Page.handleJavaScriptDialog` 立即返回；Ticket 03 的「不阻塞」结论未能在真实弹窗下复现（当时大概率是弹窗被监听器自动关闭） | 状态读取与动作期间若弹窗真实阻塞，不能宣称可安全返回；弹窗阻塞求值与安全中止由 Ticket 07 处理。backend 已知弹窗仍经 `dialog` 注入结果顶部 |
| 扩展 `chrome.debugger` 主会话与 Playwright `newCDPSession(page)` 的 OOPIF 行为一致；扩展 `ChromeExtensionTabView` 丢弃带 `sessionId` 的子会话事件 | 扩展侧子 frame 内容、弹窗与导航信号可能不可见，状态必须标注盲区，不伪造确定性 |
| AX 状态属性是字符串（`checked="true"`、`disabled=true`、`expanded=false`、`selected`） | 渲染时按字符串解析，不假定布尔 |
| 节点 `backendDOMNodeId` 跨 frame 不冲突、多次调用稳定 | 可直接作为模型可见的节点标识 |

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
    （`kind` / `nodeId` / `navigated` / `settled` / `elapsedMs`）。`returnState: false` 跳过状态读取并只返回 `axAction`。
    状态回显失败（非取消）不把已经发生的动作谎报为失败：返回 `ok: true` + `axAction`，不返回 `ax`。
    只有结果 `ok` 且含 `ax` 时 tab 所有者才把 `nodeIds` 写回记忆；取消/失败不污染下次比较。
16. **动作副作用分类**：`ax` 的 `action: "state"` 只读；`action: "click"` / `"type"` 有副作用。六处副作用 allowlist
    同步为 `command.method === "ax" && command.action !== "state"`，取消/超时按 `sideEffect: "uncertain"` 上报。
    动作本身（滚动/命中/输入/settle/回显）在 host 30s 命令预算内完成（最坏约 3s settle + 一次状态读取）。

## 3. 状态所有者

| 状态 | 唯一所有者 | 生命周期 |
| --- | --- | --- |
| tab 归属、代次、会话隔离 | 各 backend 既有的 tab 所有者（CLI headless 为 `ManagedCdpSession`） | 不变；AX 不新增第二套 tab/session 状态 |
| 「新增节点标记」的记忆（上次输出过的节点 id） | tab 所有者（CLI headless 为 `ManagedCdpTab`） | 单条命令内核心只接收 `previousNodeIds` 并返回本次 `nodeIds`，不自行保存；动作回显的 `nodeIds` 同样由 tab 所有者写回 |
| 核心创建的 CDP remote object | AX 核心（单条命令内） | `finally` 中 `Runtime.releaseObjectGroup` 释放；不假设跨命令保留任何 CDP 状态 |
| settle 监视器（MutationObserver / fetch/XHR 计数） | AX 核心（单条命令内） | 动作前安装在页面唯一键上，`finally` 中还原并删除；导航后旧 document 销毁自动消失 |
| JS 弹窗信息 | tab 所有者（CLI headless 为 `ManagedCdpSession` 的 dialog 表） | 核心不感知弹窗，由 backend 注入状态 |

## 4. 接口

### 4.1 命令契约（`packages/shared/src/browser-use/`）

- `command-metadata.ts`：`browserCommandMethodSchema` 保持含 `"ax"`（与判别联合保持同步；该枚举当前无运行时消费方）。
- `commands.ts`：新增嵌套判别联合 `browserAxCommandSchema`（按 `action` 区分）并接入 `browserCommandSchema` 的 `ax` 分支：
  - `{ method: "ax"; action: "state"; maxChars?: number; tabId?: string }`（只读）
  - `{ method: "ax"; action: "click"; nodeId: number; returnState?: boolean; maxChars?: number; tabId?: string }`
  - `{ method: "ax"; action: "type"; nodeId: number; text: string; returnState?: boolean; maxChars?: number; tabId?: string }`
  每个变体保持 `.strict()`；`nodeId` 为正整数（CDP `backendDOMNodeId`），`text` 上限 100,000 字符。
- `result.ts`：`browserCommandResultSchema` 的 `ax?: browserAxResultSchema`（含可选 `action`），并新增
  `axAction?: axActionOutcomeSchema`（`returnState: false` 或状态回显失败时仍返回动作摘要）。
- CLI 镜像 `apps/zcode-cli/packages/contracts/src/interfaces/browser-control.port.ts`：同步
  `BrowserCommand` 三个 `ax` 变体、`BrowserAxResult.action`、`BrowserAxActionOutcome` 与 `BrowserCommandResult.axAction`
  （手写镜像，无运行时校验，漂移只表现为类型错误或 `capability_unsupported`）。

### 4.2 结果形状

```ts
axActionOutcomeSchema = z.object({
  kind: z.enum(["click", "type"]),
  nodeId: z.number().int(),
  /** 动作后是否发生导航（跨文档加载或 URL 变化）。 */
  navigated: z.boolean(),
  /** 是否在到达上限前等到了安静窗口；false 表示到达上限时页面仍忙。 */
  settled: z.boolean(),
  /** 从解析目标到 settle 结束的耗时（不含状态回显）。 */
  elapsedMs: z.number().nonnegative(),
}).strict();

browserAxResultSchema = axStateSchema.extend({
  url: z.string(),
  title: z.string(),
  loading: z.boolean(),
  text: z.string(),
  nodeIds: z.array(z.number().int()),
  omitted: z.number().int().nonnegative(),
  unverified: z.number().int().nonnegative(),
  /** backend 已知的 JS 弹窗；核心不产出。 */
  dialog: axDialogSchema.nullable().optional(),
  /** 动作命令（click/type）的执行摘要。 */
  action: axActionOutcomeSchema.optional(),
}).strict();
```

- **无法读取的子 frame 盲区**不进入结构化字段，只在 `text` 末尾追加一条说明行（见 §2 规则 9）：
  这样 CLI headless、IAB 与扩展三端对同一页面输出一致的文本，不因 backend 不同伪造完整度。
- Desktop 动作结果形如 `{ ok: true, ax: { ...state, dialog, action }, axAction: action }`；`returnState: false` 或回显失败时
  形如 `{ ok: true, axAction: action }`。`dialog` 由 tab 所有者注入（IAB：`pendingDialogs`；扩展：`ChromeExtensionTabView.dialog`）。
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
  signal?: AbortSignal;
}): Promise<AxState>;

clickAx(input: {
  cdp: AxCdpSender;
  nodeId: number;
  previousNodeIds?: readonly number[];
  maxChars?: number;
  dialog?: AxDialog | null;
  signal?: AbortSignal;
  returnState?: boolean;
  settle?: { quietMs?: number; capMs?: number; navCapMs?: number };
  input?: AxInputDriver;
}): Promise<{ state: AxState | null; action: AxActionOutcome }>;

typeAx(input: ClickAxInput & { text: string }): Promise<{ state: AxState | null; action: AxActionOutcome }>;
```

- 动作失败抛 `AxActionError { code: "ref_not_found" | "execution_error", message, sideEffect? }`；
  backend 把它映射为 `BrowserCommandResult.error`（`ref_not_found` 保留，其余 `execution_error`）。
- 文件划分：`contract.ts`（schema/types/常量/错误类）、`readAxState.ts`、`actionTarget.ts`（节点解析/滚入/命中/遮挡/
  点击坐标/点击派发）、`actions.ts`（click/type 流程、输入驱动、原生控件处理、状态回显）、`settle.ts`（页面监视器与
  事件驱动等待）、`cdp.ts`（CDP 小工具）。每个文件保持 < 800 行。
- CLI headless 通过 `page.context().newCDPSession(page)` 接入（`ax` 已需要 tab 记忆与 session 弹窗，因此仍在
  `adapters/src/browser/index.ts` 的 `executeSessionCommand` 会话级实现，单条命令内创建并 `detach`，`signal` 透传）。
- Desktop 通过 `ControlledView.cdp` 接入：`browserCommandExecutor.ts` 的 `case "ax"` →
  `browserCommandPageHandlers.ts` 的 `handleAxCommand(view, command, done, opts)`；IAB（`browserGuestManager`）
  与 External Browser Bridge（`chromeExtensionBrowserBackend`）共用同一实现与同一核心，不在各自 backend 重写页面语义。
  `executeBrowserCommandOnView` 的 `opts.ax` 携带 tab 所有者提供的 `previousNodeIds` 与 `dialog`。
  Desktop 在 `handleAxCommand` 里构造 `AxInputDriver`：`dispatchKeysViaCdp === true`（扩展）不注入、核心走 CDP；
  IAB 注入 `pressTextKey`/`pressKey` → `dispatchKey(view, ...)`（`sendInputEvent`，跨进程 iframe 走会话 CDP），
  `insertText` → `view.webContents.insertText`（`browserGuestManager.toControlledView` 转发 guest.insertText，
  方法缺失时不注入、回退核心 CDP `Input.insertText`）。

## 5. 事件顺序（单条命令内自建自销）

```text
backend.execute(ax state)
  → tab 所有者解析 tab、取出 previousNodeIds 与已知 dialog
  → 创建 CDP 会话（CLI headless；Desktop 用 ControlledView.cdp）
  → readAxState(cdp, previousNodeIds, dialog)
      1. Runtime.evaluate            → url / title / readyState
      2. Page.getFrameTree           → 主 frame + 同会话子 frame 列表
      3. Accessibility.getFullAXTree → 主 frame；每个子 frame 带 frameId 再取一次
      4. 按 childIds DFS 还原文档顺序；主树中的 Iframe 节点按 DOM.describeNode 的 frameId
         替换为该 frame 的子树；frameId 不在 frames 中（跨源/OOPIF 子会话）则计入盲区
      5. 逐节点 DOM.resolveNode({ backendNodeId, objectGroup }) + Runtime.callFunctionOn
         → { visible, password }；并行执行并受预算约束
      6. 过滤不可见与隐藏文件输入框；密码值遮盖
      7. 渲染精简文本；超长时保留头部与尾部；末尾追加 omitted / unverified / 盲区说明
      8. finally: Runtime.releaseObjectGroup({ objectGroup })
  → 返回 { ok: true, ax: { ...state, dialog } }
  → tab 所有者仅在结果 ok 且有 ax 时保存 nodeIds（取消/失败不污染下次比较）

backend.execute(ax click / type)
  → tab 所有者解析 tab、取出 previousNodeIds 与已知 dialog
  → 创建 CDP 会话（CLI headless；Desktop 用 ControlledView.cdp）
  → clickAx / typeAx
      1. DOM.resolveNode({ backendNodeId: nodeId, objectGroup })     失败 → AxActionError(ref_not_found)
      2. beginAxSettleMonitor：Runtime.evaluate 安装 MutationObserver + fetch/XHR 计数
      3. 目标准备：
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
      4. finishAxSettle：宿主每 ~20ms Runtime.evaluate 读监视器快照
         - pending === 0 且 now - lastActivity >= quietMs 且 readyState 就绪 → settled: true
         - 监视器消失 / 求值上下文销毁 / URL 变化 → navigated: true，新文档重装监视器，上限放宽到 navCapMs
         - 到达上限 → settled: false
      5. finally: disposeAxSettleMonitor（还原 fetch/XHR + disconnect + 删除键）
      6. 可选状态回显（returnState !== false）：readAxState(cdp, previousNodeIds, dialog)
         失败非取消时 state = null，不覆盖已成功的动作
      7. 返回 { state: state | null, action: { kind, nodeId, navigated, settled, elapsedMs } }
  → 返回 { ok: true, ax: { ...state, dialog, action }, axAction: action }
    或 { ok: true, axAction: action }（returnState=false / 回显失败）
  → tab 所有者仅在结果 ok 且有 ax 时保存 nodeIds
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
- **弹窗**：本规格不自动处理或 accept；弹窗打开期间 CDP 求值会挂起，阻塞下的安全中止由 Ticket 07 处理。
  backend 已知的弹窗继续经 `dialog` 注入状态顶部（`[dialog <type>: "<message>"]`）。
- **batch**：由 Ticket 06 在本核心 `clickAx`/`typeAx` 之上实现；`returnState: false` 与 `AxActionOutcome` 为其预留。
- **回合截图标记**：`isAutoScreenshotTriggerCommand`（node-repl host / core tool handler）不对 `ax` 做特殊处理：
  `ax state` 与 `snapshot`/`getState` 一样属于观察型命令会触发回合截图，`ax click`/`type` 后截图也符合预期，保持既有行为。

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
| AXS-09 | backend 已知的 JS 弹窗 | `dialog` 注入状态头部（`[dialog <type>: "<message>"]`）；实测 Edge 159 真实弹窗打开期间 CDP 查询会挂起，阻塞下的安全中止由 Ticket 07 处理 |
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
| AXS-22 | manifest 可见性 | `docs/api.json`（version 14）与 `FALLBACK_MANIFEST`（version 13）在 iab/extension/cdp 都暴露 `Tab.ax` 与 `AxAPI.state` / `click` / `type`；facade 构造对应 `ax` 命令并在缺失 payload 时抛 `BrowserCommandError` |
| AXS-23 | 副作用分类 | `ax state` 在六处副作用清单均为只读；`ax click`/`type` 为有副作用的动作，取消/超时返回 `sideEffect: "uncertain"` |

## 9. 非目标

- 本规格不实现 batch（Ticket 06）与弹窗安全中止（Ticket 07）——核心动作返回 `AxActionOutcome` 与
  `returnState` 选项以便两者在其上扩展；弹窗仍不自动 accept。
- Desktop 双后端接线与动作已于 Ticket 04/05 完成：manifest（`docs/api.json` 14、回退 manifest 13）在
  `iab` / `extension` / `cdp` 均暴露 `Tab.ax` / `AxAPI.state` / `AxAPI.click` / `AxAPI.type`，三端模型一致可见。
- 不删除或改造 Playwright Fallback。
- 不新增 App 业务单测。
