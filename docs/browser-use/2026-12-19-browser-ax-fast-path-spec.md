# AX Fast Path 规格（状态读取）

> 状态：状态读取已实现（Ticket 03 CLI headless；Ticket 04 Desktop 内置浏览器与 External Browser Bridge 双后端接线）。
>
> 日期：2026-12-19。
>
> 上位规格：`2026-07-07-browser-control-protocol-spec.md`（命令契约）、
> `2026-07-13-cli-headless-cdp-backend-spec.md`（CLI headless backend）、
> `2026-07-07-browser-client-lib-spec.md`（browser-client 对象图）。
>
> 设计依据：`docs/adr/0005-ax-fast-path-with-playwright-fallback.md`；术语以根目录 `GLOSSARY.md` 为准。
>
> 范围：定义 AX Fast Path 的**状态读取**（`ax` 命令的 `state` 动作）及其在 CLI headless、Desktop 内置浏览器（IAB）
> 与 External Browser Bridge（Chrome/Edge 扩展）三端的端到端贯通。
> 动作（click/type/settle/遮挡检测）、batch、弹窗中止与 Browser Use Profile 分别由后续工单定义，本规格不覆盖。

## 1. 问题与目标

现有 `playwright.domSnapshot()` 是模型定位的事实来源，但它输出整页语义 DOM、无法区分「真实可见」与
「`opacity: 0` 的假内容」、也不会在动作后自动回显。AX Fast Path 的状态读取要提供一份**精简、可直接
寻址、已过滤假隐藏文本**的页面状态。

实测事实（Chrome 147，本机真实 CDP，2026-12-19；Edge 159 原始 CDP / `chrome.debugger` 复测，同日）：

| 事实 | 设计含义 |
| --- | --- |
| `opacity: 0` 的文本**出现在** AX 树里（`ignored: false`）；`display:none` / `visibility:hidden` / `aria-hidden` 已被 Chrome 剪掉 | 必须自行做可见性过滤，不能依赖 AX 树 |
| 密码框的 `value` 已被 Chrome 掩码为 `•••••••` | 仍须显式按 `type === "password"` 遮盖，不依赖浏览器行为 |
| 主 frame 的 AX 树不含任何 iframe 内容；同源与同站不同源（不同端口）子 frame 在 `Page.getFrameTree` 里，主会话 `Accessibility.getFullAXTree({ frameId })` 可取到；跨站 OOPIF（如 `127.0.0.1` 页内嵌 `localhost`）是独立 target，**不在**主会话 `Page.getFrameTree` 中 | 同源/同站子 frame 无需 `Target.attachToTarget`；OOPIF 子树内容读不到，必须如实标注盲区（见 §2 规则 9） |
| AX 节点顺序不是文档顺序 | 必须按 `childIds` 做 DFS 还原文档顺序 |
| shadow DOM 节点在 AX 树里，但不在 `DOM.getDocument` 里 | 不能用一次性 `querySelectorAll` 批量判定可见性，只能逐节点解析 |
| `Accessibility.getFullAXTree` / `DOM.resolveNode` / `Page.getFrameTree` **无需 enable 任何 CDP 域**；`Accessibility.disable` 后仍可调用 | 核心不创建需要清理的域状态，只负责释放自己创建的 remote object |
| Edge 159 原始 CDP 与 `chrome.debugger` 复测（2026-12-19）：**真实 JS 弹窗打开期间** `Page.getFrameTree` / `Accessibility.getFullAXTree` / `Runtime.evaluate` 均挂起，只有 `Page.handleJavaScriptDialog` 立即返回；Ticket 03 的「不阻塞」结论未能在真实弹窗下复现（当时大概率是弹窗被监听器自动关闭） | 状态读取期间若弹窗真实阻塞，不能宣称可安全返回；弹窗阻塞求值与安全中止由 Ticket 07 处理。backend 已知弹窗仍经 `dialog` 注入结果顶部 |
| 扩展 `chrome.debugger` 主会话与 Playwright `newCDPSession(page)` 的 OOPIF 行为一致；扩展 `ChromeExtensionTabView` 丢弃带 `sessionId` 的子会话事件 | 扩展侧子 frame 内容、弹窗与导航信号可能不可见，状态必须标注盲区，不伪造确定性 |
| AX 状态属性是字符串（`checked="true"`、`disabled=true`、`expanded=false`、`selected`） | 渲染时按字符串解析，不假定布尔 |
| 节点 `backendDOMNodeId` 跨 frame 不冲突、多次调用稳定 | 可直接作为模型可见的节点标识 |

## 2. 产品规则

1. 状态输出是**精简文本**：每行一个节点，形如 `[<id>] <role> "<name>"`（有值/状态时追加），供模型直接读。
2. 节点标识是 CDP `backendDOMNodeId`（整数），后续动作凭它寻址；本规格只产出标识，不定义动作。
3. **过滤**：不输出 `checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })` 为 false 的节点
   （含祖先 `opacity: 0` 的后代），不输出隐藏的 `input[type=file]`。
4. **脱敏**：密码类字段的值不进入状态输出，也不进入日志。
5. 输出包含标题、URL、加载态与（backend 已知的）JS 弹窗。
6. 超长时保留头部与尾部（尾部覆盖弹窗与底栏按钮），并在输出中标注被裁剪。
7. 状态读取是**只读**命令：不改变页面状态，不触发副作用分类里的 `uncertain`。
8. AX 树看不到的目标（canvas、无语义控件）如实缺席；模型按逃生舱规则改用 Playwright Fallback，本规格不提供兜底。
9. **盲区如实标注**：`DOM.describeNode` 能给 iframe 节点描述出 `frameId`、但该 frame 不在主会话
   `Page.getFrameTree` 中（跨源/OOPIF 子会话）时，在状态文本末尾输出
   `… N child frame(s) not observed (cross-origin/OOPIF): content, dialogs and child-session events are invisible …`，
   不把「没看到」当作「不存在」；不新增结构化字段，模型直接读 `text`。

## 3. 状态所有者

| 状态 | 唯一所有者 | 生命周期 |
| --- | --- | --- |
| tab 归属、代次、会话隔离 | 各 backend 既有的 tab 所有者（CLI headless 为 `ManagedCdpSession`） | 不变；AX 不新增第二套 tab/session 状态 |
| 「新增节点标记」的记忆（上次输出过的节点 id） | tab 所有者（CLI headless 为 `ManagedCdpTab`） | 单条命令内核心只接收 `previousNodeIds` 并返回本次 `nodeIds`，不自行保存 |
| 核心创建的 CDP remote object | AX 核心（单条命令内） | `finally` 中 `Runtime.releaseObjectGroup` 释放；不假设跨命令保留任何 CDP 状态 |
| JS 弹窗信息 | tab 所有者（CLI headless 为 `ManagedCdpSession` 的 dialog 表） | 核心不感知弹窗，由 backend 注入状态 |

## 4. 接口

### 4.1 命令契约（`packages/shared/src/browser-use/`）

- `command-metadata.ts`：`browserCommandMethodSchema` 增加 `"ax"`（与判别联合保持同步；该枚举当前无运行时消费方）。
- `commands.ts`：`browserCommandSchema` 增加分支
  `{ method: "ax"; action: "state"; maxChars?: number; tabId?: string }`（`.strict()`）。
- `result.ts`：`browserCommandResultSchema` 增加 `ax?: browserAxStateSchema`（`.strict()`，必须显式声明，
  否则三处 Zod 边界都会拒绝）。
- CLI 镜像 `apps/zcode-cli/packages/contracts/src/interfaces/browser-control.port.ts`：同步
  `BrowserCommandMethod`、`BrowserCommand` 变体与 `BrowserCommandResult.ax`（手写镜像，无运行时校验，
  漂移只表现为类型错误或 `capability_unsupported`）。

### 4.2 状态结果形状

```ts
browserAxStateSchema = z.object({
  url: z.string(),
  title: z.string(),
  loading: z.boolean(),
  /** 精简文本渲染，模型直接读。 */
  text: z.string(),
  /** 本次输出的节点标识；tab 所有者据此计算下次的「新增」标记。 */
  nodeIds: z.array(z.number().int()),
  /** 因超长被裁剪掉的节点数；0 表示完整。 */
  omitted: z.number().int().nonnegative(),
  /** backend 已知的 JS 弹窗；核心不产出。 */
  dialog: browserDialogSchema.nullable().optional(),
}).strict();
```

- **无法读取的子 frame 盲区**不进入结构化字段，只在 `text` 末尾追加一条说明行（见 §2 规则 9）：
  这样 CLI headless、IAB 与扩展三端对同一页面输出一致的文本，不因 backend 不同伪造完整度。
- Desktop `ax` 结果形如 `{ ok: true, ax: { ...state, dialog } }`；`dialog` 由 tab 所有者注入
  （IAB：`pendingDialogs`；扩展：`ChromeExtensionTabView.dialog`）。

### 4.3 核心接缝（受管模块 `packages/shared/src/browser-ax/`）

核心不依赖 Electron、不依赖 Playwright，只依赖一个最小接缝：

```ts
interface AxCdpSender {
  send(method: string, params?: unknown): Promise<unknown>;
}

readAxState(input: {
  cdp: AxCdpSender;
  previousNodeIds?: readonly number[];
  maxChars?: number;
  signal?: AbortSignal;
}): Promise<AxState>;
```

- CLI headless 通过 `page.context().newCDPSession(page)` 接入（现有 `readManagedPageState` 同一模式，
  单条命令内创建并 `detach`）。因 `ax` 需要 tab 记忆与 session 弹窗，它在 CLI headless 的**会话级**分发
  （`adapters/src/browser/index.ts` 的 `executeSessionCommand`）实现，不走只拿到 `page` 的 `page-command.ts`。
- Desktop 通过 `ControlledView.cdp` 接入：`browserCommandExecutor.ts` 的 `switch` 显式 `case "ax"`
  → `browserCommandPageHandlers.ts` 的 `handleAxState(view, command, done, opts)`；IAB（`browserGuestManager`）
  与 External Browser Bridge（`chromeExtensionBrowserBackend`）共用同一实现，不在各自 backend 重写页面语义。
  `executeBrowserCommandOnView` 的 `opts.ax` 携带 tab 所有者提供的 `previousNodeIds` 与 `dialog`，
  handler 结果返回 `{ ok: true, ax: { ...state, dialog } }`。

## 5. 事件顺序（单条命令内自建自销）

```text
backend.execute(ax)
  → tab 所有者解析 tab、取出 previousNodeIds 与已知 dialog
    （CLI headless：ManagedCdpTab.axNodeIds + session.dialogInfoFor
      IAB：ManagedTab.axNodeIds + pendingDialogs
      扩展：ControlledTab.axNodeIds + ChromeExtensionTabView.dialog）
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
```

Desktop 扩展路径：回合结束 `turnEnded` 对全部 tab `detach()` 后，下一条命令（含 `ax`）
经 `#tabForCommand` → `ensureAttached()`（重新 attach + `Page.enable`）读取状态；
若用户曾点调试提示栏「取消」，`userCancelled = true` 在 `ensureAttached()` 之前直接拒绝
（`backend_unavailable`），不会静默重连。

核心**不**调用 `Accessibility.enable` / `DOM.enable` / `Page.enable`（实测这些调用无需 enable），
因此不会留下需要跨命令清理的域状态；只释放自己创建的 remote object。

## 6. 可见性判定的预算

逐节点判定需要两次 CDP 往返。实测 2403 节点串行 2227ms、并行 818ms，而一次性
`querySelectorAll` 方案因 shadow DOM 不可用。因此：

- 只对**会进入输出**的节点做判定（先按 DFS 收集，再判定），不对整棵树判定。
- 并行执行，并设总量上限；超出上限的节点按「未判定」处理并在输出中如实标注，不静默当作可见。

## 7. 验收场景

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

## 8. 非目标

- 不实现动作（click/type）、settle、遮挡检测、batch、弹窗中止。
- Desktop 双后端接线已于 Ticket 04 完成：manifest（`docs/api.json` 13、回退 manifest 12）不再对
  `iab` / `extension` 隐藏 `Tab.ax` / `AxAPI.state`，三端模型一致可见。
- 不删除或改造 Playwright Fallback。
- 不自动 accept JS 弹窗。
- 不新增 App 业务单测。
