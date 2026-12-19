# AX Fast Path 规格（状态读取）

> 状态：实施中（Ticket 03）。
>
> 日期：2026-12-19。
>
> 上位规格：`2026-07-07-browser-control-protocol-spec.md`（命令契约）、
> `2026-07-13-cli-headless-cdp-backend-spec.md`（CLI headless backend）、
> `2026-07-07-browser-client-lib-spec.md`（browser-client 对象图）。
>
> 设计依据：`docs/adr/0005-ax-fast-path-with-playwright-fallback.md`；术语以根目录 `GLOSSARY.md` 为准。
>
> 范围：只定义 AX Fast Path 的**状态读取**（`ax` 命令的 `state` 动作）及其在 CLI headless 的端到端贯通。
> 动作（click/type/settle/遮挡检测）、batch、弹窗中止、桌面双后端接线与 Browser Use Profile 分别由后续工单定义，本规格不覆盖。

## 1. 问题与目标

现有 `playwright.domSnapshot()` 是模型定位的事实来源，但它输出整页语义 DOM、无法区分「真实可见」与
「`opacity: 0` 的假内容」、也不会在动作后自动回显。AX Fast Path 的状态读取要提供一份**精简、可直接
寻址、已过滤假隐藏文本**的页面状态。

实测事实（Chrome 147，本机真实 CDP，2026-12-19）：

| 事实 | 设计含义 |
| --- | --- |
| `opacity: 0` 的文本**出现在** AX 树里（`ignored: false`）；`display:none` / `visibility:hidden` / `aria-hidden` 已被 Chrome 剪掉 | 必须自行做可见性过滤，不能依赖 AX 树 |
| 密码框的 `value` 已被 Chrome 掩码为 `•••••••` | 仍须显式按 `type === "password"` 遮盖，不依赖浏览器行为 |
| 同源与跨源 iframe 内容都**不在**主 frame 的 AX 树里；主会话 `Accessibility.getFullAXTree({ frameId })` 可取到两者 | 不需要 `Target.attachToTarget` 子会话 |
| AX 节点顺序不是文档顺序 | 必须按 `childIds` 做 DFS 还原文档顺序 |
| shadow DOM 节点在 AX 树里，但不在 `DOM.getDocument` 里 | 不能用一次性 `querySelectorAll` 批量判定可见性，只能逐节点解析 |
| `Accessibility.getFullAXTree` / `DOM.resolveNode` / `Page.getFrameTree` **无需 enable 任何 CDP 域**；`Accessibility.disable` 后仍可调用 | 核心不创建需要清理的域状态，只负责释放自己创建的 remote object |
| JS 弹窗打开期间上述调用均不阻塞（1–2ms） | 状态读取在弹窗期间可安全返回，不需要中止路径 |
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
- Desktop 通过 `ControlledView.cdp` 接入（IAB 与 External Browser Bridge 共用同一实现），由后续工单接线。

## 5. 事件顺序（单条命令内自建自销）

```text
backend.execute(ax)
  → tab 所有者解析 tab、取出 previousNodeIds
  → 创建 CDP 会话（CLI headless）
  → readAxState(cdp, previousNodeIds)
      1. Page.getFrameTree            → 主 frame + 子 frame 列表
      2. Accessibility.getFullAXTree  → 主 frame；每个子 frame 带 frameId 再取一次
      3. 按 childIds DFS 还原文档顺序；主树中的 Iframe 节点按 DOM iframe 元素的 frameId 替换为该 frame 的子树
      4. 逐节点 DOM.resolveNode({ backendNodeId, objectGroup }) + Runtime.callFunctionOn
         → { visible, password }；并行执行并受预算约束
      5. 过滤不可见与隐藏文件输入框；密码值遮盖
      6. 渲染精简文本；超长时保留头部与尾部
      7. finally: Runtime.releaseObjectGroup({ objectGroup })
  → backend 注入 dialog，保存 nodeIds 到 tab 所有者
  → 返回 { ok: true, ax }
```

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
| AXS-05 | 含同源与跨源 iframe 的页面 | 子 frame 内容出现在输出中，节点 id 可用 |
| AXS-06 | 含 shadow DOM 的页面 | shadow 内节点出现在输出中 |
| AXS-07 | 多次读取同一页面 | 第二次输出中未变化的节点不带新增标记 |
| AXS-08 | 超长页面 | 输出保留头部与尾部，并标注被裁剪 |
| AXS-09 | JS 弹窗打开时读取 | 返回不阻塞；状态含弹窗类型与内容 |
| AXS-10 | CLI headless 端到端 | 经 MCP `js` → browser-client → broker → port → Chromium，`tab.ax.state()` 返回状态 |
| AXS-11 | 未接线的 backend | 显式返回 `capability_unsupported`，不静默成功 |

## 8. 非目标

- 不实现动作（click/type）、settle、遮挡检测、batch、弹窗中止。
- 不接线 Desktop（IAB / External Browser Bridge）；本工单交付后 manifest 以
  `unsupportedByDefaultIn: ["iab", "extension"]` 声明，模型在桌面侧看不到 `tab.ax`。
- 不删除或改造 Playwright Fallback。
- 不自动 accept JS 弹窗。
- 不新增 App 业务单测。
