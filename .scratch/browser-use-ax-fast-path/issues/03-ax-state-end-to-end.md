# 03: AX 状态读取端到端贯通

**What to build:** 模型可以通过 AX Fast Path 读取精简页面状态（节点标识、角色、名称、值、新增标记、标题/URL/弹窗/加载态），并且这条路径在 CLI headless 真实链路上端到端可用——从协议、纯 CDP 核心到模型可见的成员声明全部打通。

**Blocked by:** None（can start immediately）

**Status:** resolved

## Answer

实现（2026-12-19）：

- **协议**：`packages/shared/src/browser-use/command-metadata.ts` 方法枚举加 `"ax"`；`commands.ts` 判别联合加 `{ method: "ax"; action: "state"; maxChars?: number; tabId?: string }`（`.strict()`）；`result.ts` 加 `ax` 字段（复用 `browserAxResultSchema`）。`zcode-protocol`、host IPC、node_repl broker 三处都直接复用 `browserCommandSchema` / `browserCommandResultSchema`，无需改动；CLI 契约镜像 `apps/zcode-cli/packages/contracts/src/interfaces/browser-control.port.ts` 同步 `BrowserCommandMethod`、`BrowserCommand` 与 `BrowserCommandResult.ax`（`BrowserAxResult`）。
- **核心**：新受管模块 `packages/shared/src/browser-ax/`（`architecture:adopt browser-ax --root packages/shared/src/browser-ax --layer app --owner browser` 登记到 `architecture-policy.yaml`，`@zcode/shared` 加 `./browser-ax` 子路径导出）：`contract.ts`（zod schema、`AxCdpSender`、`BrowserAxContract`）、`readAxState.ts`、`index.ts`、`CONTRACT.md`、`contract.example.ts`。核心只依赖 `AxCdpSender.send(method, params)`。实测 Chrome 147：`Accessibility.getFullAXTree` / `DOM.resolveNode` / `DOM.describeNode` / `Page.getFrameTree` 都无需 enable 任何 CDP 域，弹窗打开期间也不阻塞；跨源/嵌套 frame 直接在主会话用 `{ frameId }` 取（无需子目标会话），`backendDOMNodeId` 跨 frame 不冲突且多次调用稳定。因此核心不 enable 域、不开子会话，只在单条命令内用 `objectGroup` 创建 remote object 并在 `finally` 里 `Runtime.releaseObjectGroup`。
- **CLI headless**：`adapters/src/browser/session.ts` 的 `ManagedCdpTab` 新增 `axNodeIds`（新增标记记忆归 tab 所有者），`ManagedCdpSession` 新增 `dialogInfoFor`；`adapters/src/browser/index.ts` 的 `executeSessionCommand` 显式实现 `ax`（`ensureTab` → `newCDPSession` → `readAxState` → 保存 `nodeIds` → `detach`），`getDialog` 改为复用 `dialogInfoFor`。会话级而非 `page-command.ts`，因为 `ax` 需要 tab 记忆与 session 弹窗。
- **客户端与 manifest**：`core/src/browser-client/facade.ts` 新增 `AxTab` 与 `Tab.ax` getter（`wrapObject(..., "AxAPI")`，payload 直出）；`manifest.ts` 回退 manifest 与 `browser-use-plugin/docs/api.json` 声明 `Tab.ax` 与 `AxAPI.state`（`command: "ax"`，`unsupportedByDefaultIn: ["iab", "extension"]`——桌面尚未接线，模型在桌面侧看不到），版本 10→11、11→12。
- **副作用**：六处清单都是 allowlist，`ax` 不加入即一致判为「无副作用」（只读）。
- **规格**：新增 `docs/browser-use/2026-12-19-browser-ax-fast-path-spec.md`；更新命令协议规格 §2.1、客户端库规格 §2.1、CLI headless 规格 §4 与 HCDP-014；覆盖矩阵新增 BCP-233。

验证（2026-12-19，Windows 11，本机 Chrome 147 / headless）：

- 核心真实 Chrome 探针 21/21 通过（`opacity: 0` 假隐藏文本、`visibility/display/aria-hidden`、祖先 `opacity: 0`、行内隐藏 span、密码脱敏、隐藏/可见 file input、跨源 iframe、shadow DOM、`checked`/`disabled` 状态、首次全 `*`、二次无 `*`、新增节点 `*`、超长裁剪保留头尾、弹窗渲染在顶部、AbortError）。
- `pnpm --dir apps/zcode-cli test:browser-headless`：**3 passed**（新增 `tab.ax.state()` 端到端用例，走 MCP `js` → browser-client → broker → port → Chromium；两次调用各建各的 `newCDPSession`，`nodeIds` 仍匹配）。
- `@zcode/core` 测试：`browser-manifest.test.ts` + `browser-client.test.ts` **51 passed**（新增 `tab.ax.state()` 与 `Tab.ax`/`AxAPI.state` 在 iab/extension 隐藏、cdp 可见断言）；`node-repl-tools.test.ts` 8 passed；`@zcode/adapters` `tests/browser.test.ts` 18 passed；`browser-use-plugin` `bundle-boundary` + `subagent-browser-boundary` 2 passed。
- schema 解析探针 8/8 通过（strict 拒多余字段、`maxChars` 边界、未知 action 被拒、结果含 `ax` 通过）。
- `pnpm typecheck`（EXIT=0）、`pnpm lint`（EXIT=0，0 errors，改动文件无诊断）、`pnpm --dir apps/zcode-cli lint`（0 errors）、`turbo run typecheck --filter=@zcode/contracts --filter=@zcode/core --filter=@zcode/adapters --filter=@zcode/browser-use-plugin`（14 tasks 通过；CLI 根 `pnpm --dir apps/zcode-cli typecheck` 因本机 hoisted turbo 未链接到包内 `.bin` 直接报错，改用根 `node_modules/.bin/turbo` 跑）、`pnpm architecture:check --changed`（violations 0）通过。

- [x] 共享命令契约新增 ax 方法（方法枚举、判别联合分支、可选 tabId），四处解析边界与 CLI 契约镜像保持一致
- [x] 纯 CDP AX 核心不依赖 Electron，只依赖"发送 CDP 命令（可带会话 ID）"这一个最小接缝
- [x] 状态输出过滤假隐藏文本与隐藏文件输入框；超长时保留头部与尾部
- [x] 密码类字段的值不进入状态输出与日志
- [x] 核心在单条命令内自建并自销所需 CDP 域与子目标会话，不假设跨命令保留 CDP 状态
- [x] CLI headless 后端显式实现该方法，不再静默降级为不支持
- [x] agent 面向的 API manifest 与回退 manifest 声明该成员并提升版本，模型侧可见
- [x] 副作用分类在五处清单中给出一致结论
- [x] CLI 无头浏览器端到端测试覆盖状态读取
- [x] 对应命令协议、客户端库与 CLI headless backend 规格章节已先行更新
