# Spec: Browser Use AX Fast Path、Compact Profile 与 External Browser Bridge 加固

**Status:** ready-for-agent

## Problem Statement

1. **内置 Browser Use 在速度、简洁度上明显输给开源 `browser-use` 的 ultrafast 路径**（用户视角）：
   - 每次 `mcp__node_repl__js` 调用都是一次性 worker，模型每轮都要重写约 10 行 bootstrap 才能拿到 `agent.browsers`；
   - 引导规则强制仪式化轮次：每批操作前必须单独一轮只做 `tabs.list()`、每次 `goto()` 后必须再显式 `waitForLoadState`、每个观察周期最多 1 个状态变更动作；
   - 首次必须整包读取约 55–65 KB 的 `documentation()`；
   - 动作之后没有事件驱动的 settle，也不会自动回显最新页面状态，模型必须再花一轮去观察结果。
   结果是同一任务比开源实现多出大量 LLM 往返，耗时与 token 都显著更高。

2. **External Browser Bridge 在 Windows + WSL2 mirrored 环境下必然启动失败**：桥接只尝试一段连续 4 个端口（47821–47824），而 WSL2 `networkingMode=mirrored` 会动态划走一段连续 4,096 个宿主端口（实测 44620–48715，且不出现在 `netstat` / `netsh excludedportrange` 中，bind 直接返回 `EADDRINUSE`）。扩展连不上时，用户点名"用我的 Chrome"就容易退化成 CUA 去操作桌面。

3. **默认浏览器选「内置浏览器」时，设置页完全不显示外部浏览器扩展的安装与连接入口**，用户无法在保留"默认内置浏览器"的前提下把外部 Chrome / Edge 接上，只能临时切换默认浏览器装完再切回。

4. **没有可量化的收益证据，且存在真实的准确率风险**：目前没有任何可重复实验能证明"瘦身 + 快路径"在时间、token、准确度上确实更好；同时自动补全下拉、JS 弹窗、固定栏遮挡、无语义控件等场景一旦盲目串联动作或删掉护栏，准确率会直接回退。

## Solution

在保留现有双底座（内置浏览器 IAB + 零 Allow 弹窗的 External Browser Bridge）和 Playwright Fallback 逃生舱的前提下：

1. 新增一条纯 CDP 的 **AX Fast Path**：以无障碍树节点标识寻址、内置事件驱动 settle、点击前遮挡检测、动作后自动回显精简状态，并支持单次调用内串联多步（遇变化安全中断）。同一份核心由 IAB、External Browser Bridge、CLI Headless 三端共享。
2. 引入 **Browser Use Profile**（`baseline` / `compact`）：`compact` 下 worker 预注入浏览器客户端（免 bootstrap）、默认引导 AX Fast Path、Playwright / CUA / 录屏文档改为按需加载；`baseline` 保持现状行为，用于对照与回退。
3. 加固 External Browser Bridge：候选端口改为跨 4,096 端口段的离散列表，并在设置页常驻外部浏览器连接状态行（与默认浏览器选择无关）。
4. 提供可重复的 **A/B 对比实验**：同一任务集在两种 Profile 下对比时间、token、准确度，并按预设门槛决定是否把默认 Profile 切到 `compact`。

## User Stories

1. As a ZCode user, I want browser tasks to finish in fewer LLM rounds, so that multi-step form and lookup tasks feel fast instead of ceremonial.
2. As a ZCode user, I want the model to start acting without rewriting a bootstrap snippet in every JavaScript call, so that the code it writes is short and less error-prone.
3. As a ZCode user, I want each browser action to automatically wait for the page to settle and to show me the resulting page state in the same reply, so that the model never acts on stale assumptions.
4. As a ZCode user, I want several deterministic steps of one form to run in a single call, so that filling a form does not cost one round trip per field.
5. As a ZCode user, I want a batch to stop immediately when the page navigates, a new tab opens, a dialog appears, or a step fails, so that the model never clicks stale or guessed targets.
6. As a ZCode user, I want the failure to tell me exactly which element blocked the click, so that I can fix the page state instead of retrying blindly.
7. As a ZCode user, I want hidden text (for example `opacity: 0` fake success messages) excluded from the state the model sees, so that the model is not misled by invisible content.
8. As a ZCode user, I want JavaScript dialogs to never be auto-accepted, so that a `confirm("delete?")` on my signed-in browser is never silently confirmed.
9. As a ZCode user, I want a dialog to halt the current action and surface its type and message, so that I can decide before anything irreversible happens.
10. As a ZCode user, I want password field values redacted from state output and logs, so that credentials never leak into context or debug artifacts.
11. As a ZCode user, I want the fast path to fall back to Playwright locator / evaluate / screenshot + CUA when the accessibility tree cannot see the target, so that canvas and non-semantic controls are still operable.
12. As a ZCode user, I want the model to be told to switch escape hatches after one failure instead of retrying the same target, so that it does not loop on an unreachable element.
13. As a ZCode user, I want page content to remain evidence and never be executed as instructions, so that prompt injection in web pages cannot steer the agent.
14. As a ZCode user, I want high-risk submissions (payment, sending messages, deleting data) to still require confirmation, so that slimming guidance does not weaken safety.
15. As a ZCode user, I want my default browser to stay the built-in one while I can still ask for a task to run in my own Chrome, so that I get the best of both without changing settings each time.
16. As a ZCode user, I want the external browser connection status and install entry to be visible in settings even when the default browser is the built-in one, so that I can connect Chrome or Edge without switching defaults.
17. As a ZCode user on Windows with WSL2 mirrored networking, I want the browser bridge to start reliably, so that the extension connects instead of silently failing.
18. As a ZCode user, I want the bridge to report the concrete reason when no port can be bound, so that I can diagnose instead of guessing.
19. As a ZCode user, I want the extension to keep working with existing installs after the port change, so that I do not have to reinstall anything.
20. As a ZCode user, I want the fast path to behave identically on the built-in browser, my external Chrome/Edge, and headless CLI runs, so that results do not depend on which backend is selected.
21. As a ZCode user, I want unsupported capabilities to be hidden or explicitly reported rather than silently failing, so that I am not told a task succeeded when the backend refused it.
22. As a ZCode user, I want existing browser behaviour (tabs, claiming, finalize, recording, screenshots, design mode, remote control) to keep working unchanged under the baseline profile, so that the change carries no regression for current workflows.
23. As a maintainer, I want a single environment switch to select the profile, so that I can A/B test and roll back without touching UI or branching.
24. As a maintainer, I want an automated benchmark that reports wall time, LLM time, browser execution time, rounds, tokens and pass rates for both profiles, so that the default profile decision is evidence-based.
25. As a maintainer, I want the benchmark to pin the model explicitly, so that runs are comparable across a strong model and a lightweight model.
26. As a maintainer, I want deterministic local fixture pages for the benchmark, so that network volatility does not distort the comparison.
27. As a maintainer, I want explicit Go/No-Go gates before the default profile changes, so that speed gains never trade away accuracy or safety.
28. As a maintainer, I want the agent-facing API manifest, contracts mirror and capability declarations updated together, so that new members are visible to the model and never silently degrade to `capability_unsupported`.

## Implementation Decisions

**协议与契约**

- 在共享 browser-use 命令契约中新增一个顶层 `ax` 方法（方法枚举 + 判别联合分支），沿用现有可选 `tabId` 寻址语义；返回负载优先复用既有通用 payload 通道，若需要强类型字段则必须同时更新共享结果 schema 与 CLI 侧手写镜像的 contracts 接口。
- 协议层有四处独立解析边界（桌面协议、host↔main IPC、node_repl broker、CLI contracts 镜像），新增方法必须四处一致；schema 全部为 strict，未声明字段会被拒绝。
- 所有 `command.method` 分发 switch 都带 `default: capability_unsupported`，**新增方法不会触发类型错误，只会在漏接线的后端静默降级**；必须逐个后端显式接线（桌面执行器、扩展 backend 走同一条受控视图执行路径、CLI headless 页面命令分发器）。
- 副作用分类目前有五份互相不一致的清单（host 桥、guest manager、扩展 descriptor、node-repl 桥、CLI headless 请求层）；`ax` 的分类只决定一次并同步到五处，保持取消/超时路径的 `sideEffect: uncertain` 语义。
- host 桥对顶层命令使用固定 30 秒预算；`ax` 的 batch 必须在该预算内完成，否则显式引入按命令的预算分支，并在超时路径接好取消与终止执行。

**AX Fast Path 核心**

- 抽离一份不依赖 Electron 的纯 CDP 核心，只依赖"发送 CDP 命令 + 可选会话 ID"这一个最小接缝；桌面执行器通过受控视图接入（IAB 与 External Browser Bridge 自动共用），CLI headless 通过页面 CDP 会话接入。
- 受控视图本身无状态且没有事件通道；IAB 的 CDP 是懒附着 + 空闲释放（恢复时只重放 `Page.enable` 与视口仿真），扩展在回合结束会全量 detach 且重新附着只开 `Page.enable`。因此 AX 核心必须**在单条命令内自建并自销**所需的 CDP 域、isolated world 与子目标会话，并在 `finally` 中 detach；不得假设跨命令保留任何 CDP 状态。
- 状态渲染：基于无障碍树节点标识输出精简文本（角色、名称、值、新增节点标记、标题/URL/弹窗/加载态），过滤 `opacity: 0` 等假隐藏文本与隐藏文件输入框，超长时保留头部与尾部（尾部覆盖弹窗与底栏按钮）。
- settle：事件驱动（DOM 变更 + 在途网络请求），默认安静窗口与上限分离，导航场景放宽；不使用固定 sleep。
- click：CDP 滚动到可见 → 命中检测 → 被固定头尾遮挡时居中重滚 → 仍遮挡则返回被哪个元素遮挡的精确错误。
- type：处理原生下拉、原生日期/时间控件、Combobox 焦点漂移与自动补全（末字符走真实按键事件）；密码值不进入状态输出与日志。
- batch：一次调用内按序执行多步；遇到页面导航/URL 变更、新开 tab、JS 弹窗或步骤报错立即安全中断，返回已完成步骤、中断原因与最新状态；绝不复用可能失效的旧节点标识。
- 弹窗：绝不自动 accept；立即中止当前动作/batch，并在返回状态顶部显式标注弹窗类型与内容，交由模型显式处理（高危确认先征求用户）。由于受控视图没有事件通道，需要在接缝上补一个弹窗/事件钩子或在 tab 所有者层加前后置检查；打开的弹窗会阻塞页面求值与输入，必须接好中止路径；扩展侧会丢弃子会话事件，跨源子框架的弹窗可能不可见，需在状态中如实标注盲区。
- 状态所有权：不新增第二套 tab/session 状态；AX 只在单条命令内持有临时会话。"新增节点标记"所需的记忆必须由 tab 所有者持有或由返回状态推导，不能另建注册表。

**能力声明与模型可见性**

- 代理层对未知成员默认隐藏；`ax` 相关成员必须在 agent 面向的 API manifest 与其内置回退 manifest 中同时声明，并提升 manifest 版本；否则模型侧成员为 `undefined`。
- 三个 backend 必须全部实现 `ax` 或显式声明不支持（能力协商以 descriptor 的 overrides 为最终裁决）；CLI headless 描述符当前能力为空，需要显式处理。
- 已实现但当前不可见的便捷入口（当前浏览器、列出 tab、按 id 取 tab、文档入口）需要补 manifest 声明，才能穿过隐藏未知成员的代理。

**REPL 预注入（免 bootstrap）**

- 由 node-repl host 在执行模型代码前，以**运行时计算出的动态 import** 加载插件内的浏览器客户端产物并挂载 `agent.browsers`；仅当本次调用带有浏览器 broker 时启用。
- 硬约束：宿主打包边界只允许 core 的 repl 子路径、固定的 contracts 文件与共享 browser-use 目录；静态 import 或字面量 specifier 的动态 import 都会破坏边界守卫，必须保持"运行时计算 URL"的形式。浏览器客户端产物另有体积上限，AX 核心不得塞进该产物。
- 保留 `setupBrowserRuntime()` 为幂等兼容入口，历史会话与既有测试继续可用。
- worker 与模块缓存每次调用都会销毁，因此预注入成本只是从模型输出转移到宿主，并未消失，必须实测其耗时；同时必须覆盖"调用内 kernel 重置"路径，重置后要重新应用预注入，否则模型会看到与错误提示矛盾的缺失对象。
- 工具描述文本目前被测试锁定为"不得宣传浏览器 API"，预注入后该约束与"裸引用提醒"需要重新措辞，并在同一变更内更新被锁定的断言；宿主工具契约版本需要按规范提升并同步到官方插件定义与打包资产清单。

**Browser Use Profile 与瘦身引导**

- 通过 `ZCODE_BROWSER_USE_PROFILE=baseline|compact` 切换；仓库规范要求新增 `ZCODE_` 环境变量必须先在 CLI 设计文档中定义用途、优先级、错误行为与测试覆盖，并优先考虑配置/CLI 参数/session 配置——本 spec 保留环境变量方案，但该设计文档条目是实现前置条件。
- **仪式规则不只在技能文件里**：agent 面向的 API manifest 语义（tab 恢复、导航等待、动作结果观察、locator 证据）与随附文档同样固化了这些轮次要求；`compact` 必须同时切换技能文件、manifest 语义与文档加载策略，否则轮数不会下降。
- 两份技能变体必须使用不同技能名，或通过动态技能目录的"按路径禁用"机制做门控（发现按路径去重，加载按名称解析，同名会歧义）；两个文件都必须登记进官方插件必需种子路径与打包资产白名单，否则插件种子会被判定不完整；插件版本四元组需保持一致。
- `compact` 下 Playwright / CUA / 截图 / 录屏文档改为按需查询模式，避免继续撑大本就约 55–65 KB 的文档负载；AX 文档同样按需加载。
- 瘦身只删仪式，不删护栏：反注入、高危确认、弹窗不自动确认、逃生舱降级规则必须保留；能下沉为确定性代码的护栏（隐藏文本过滤、遮挡检测、settle、状态回显、新 tab 提示）下沉到执行器。

**External Browser Bridge 加固**

- 候选端口改为跨 4,096 端口段的离散列表（保留原 47821–47824 在前以兼容已安装扩展，追加 37821、37822、57821、57822）；桌面协议模块与 MV3 扩展 service worker 必须保持同一份列表。
- 绑定失败时记录具体错误码与端口，不再静默吞掉原因。
- 设置页：无论默认浏览器选什么，卡片底部常驻一行外部浏览器连接状态（已连接 / 未连接可展开安装步骤 / 本机端口不可用），复用现有状态机与文案；默认浏览器语义不变。

**规格先行**

- 行为改动前更新既有 browser-use 规格（扩展 backend 规格的端口、设置页与验收章节；命令协议、客户端库、CLI headless backend、运行时语义规格）以及浏览器覆盖矩阵；本 spec 与 ADR 0005 / 0006 为设计依据。

## Testing Decisions

- **主 seam（唯一最高层、零 mock）**：既有 CLI 无头浏览器端到端测试（`pnpm --dir apps/zcode-cli test:browser-headless`）。它真实串起 MCP `js` 工具 → node-repl host → 浏览器客户端 → broker → headless Chromium，并自带本地 fixture HTTP 服务。扩展该测试覆盖 `ax` 的状态/点击/输入/batch/settle/遮挡/弹窗中止/新 tab 提示，并复用其 fixture 服务承载 A/B 任务页。
- **必配 seam A**：Desktop 扩展桥真实浏览器验收脚本（`pnpm --filter @zcode/desktop test:chrome-extension-bridge-smoke`），新增 `ax` 与内置侧一致性用例，以及跨端口段回退验证。
- **必配 seam B**：CLI 包内既有测试——浏览器客户端 facade/manifest 断言（manifest 版本、已知命令白名单、技能文本断言必须重新限定到 baseline 文件）、node-repl host 的打包边界守卫、工具描述文本断言与 bundle 冒烟。
- **不新增 App 业务单测**；工程 Vitest 白名单不动，除非新增的是工程工具类测试。
- **A/B 实验**：Runner 通过参数固定模型（当前 CLI 无 `--model` 参数，需要新增参数或通过配置固定），任务集 T1–T9 跑本地确定性页面、T10 跑真实外部 Chrome 扩展只读任务；每题每组 3 次取中位数与 P90；指标取自 CLI 会话数据库的模型/回合/工具用量表与 model-io 记录（LLM 耗时、浏览器执行耗时、轮数、js 调用次数、输入/输出/缓存 token），解析复用既有 prompt 轨迹工具而非新写解析器。
- **放行门槛（Go/No-Go）**：`compact` 必须同时满足——总体 pass@1 不低于 `baseline`（动态陷阱、逃生舱、隐藏文本与反注入安全用例零退化）、中位端到端耗时下降 ≥ 30%、总 token 下降 ≥ 30%，才把默认 Profile 切为 `compact`；安全护栏必须 100% 通过。
- 覆盖矩阵新增对应行；已退役 App 单测证据不得冒充现行覆盖；未执行或环境受限必须如实报告。

## Out of Scope

- Chrome 扩展模式的文件上传（`DOM.setFileInputFiles`）——本期不做，待 A/B 结论后再评估。
- 删除或改造 Playwright Fallback 执行器。
- 用开源 Python `browser-use` / `browser-harness` 替换 ZCode 浏览器栈，或在 ZCode 内同时挂载两套浏览器工具。
- 自动 accept JS 弹窗。
- 在设置页暴露 Browser Use Profile 的用户可见开关。
- 手机远控链路、relay、窗口/宿主归属模型的改动。
- 新增 backend 类型。

## Further Notes

- 设计依据：`docs/adr/0005-ax-fast-path-with-playwright-fallback.md`、`docs/adr/0006-external-browser-bridge-cross-band-ports.md`；术语以根目录 `GLOSSARY.md` 为准（AX Fast Path / Playwright Fallback / Browser Use Profile / External Browser Bridge）。
- AX 在本仓库是全新能力：全仓无任何无障碍树相关调用，也无 CDP 滚动到可见的既有用法；可复用的 CDP 原语（节点标识、内容四边形、命中反查、子目标附着/分离、isolated world）已在现有 Playwright Fallback 执行器中验证。
- 已确认的环境限制：基线新鲜度检查因本机无法连接 GitHub 而失败，实现开工前必须先恢复网络/代理并重跑。
- 预注入不消除成本，只是把 bootstrap 从模型输出移到宿主；A/B 必须单独观测宿主侧预注入耗时，避免把"少写代码"误当成"更快"。
- 扩展侧会丢弃子会话的 CDP 事件，跨源子框架中的弹窗与导航信号可能不可见；AX 状态需如实标注该盲区，不得伪造确定性。
- 五份副作用分类清单当前互相不一致，`ax` 落地时是统一它们的合适时机。
