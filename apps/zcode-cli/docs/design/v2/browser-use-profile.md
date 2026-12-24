# Browser Use Profile（`ZCODE_BROWSER_USE_PROFILE`）

## 用途

用一个进程级环境变量在两种 Browser Use Profile 之间切换模型看到的内置浏览器技能变体与文档加载策略：

- `baseline`（默认）：现有行为零变化。模型看到 `control-browser` 技能；`browser.documentation()` 继续整包返回当前生效文档（含 Playwright 正文）与顶层 `semantics` 原文。
- `compact`：模型看到 `control-browser-compact` 瘦身技能（AX Fast Path 默认主路径、Playwright Fallback 一次失败即切换的按需逃生舱、保留全部安全护栏）；`browser.documentation()` 的 manifest 语义切换为 `profiles.compact.semantics`（无仪式化轮次、AX 优先、执行器保证说明），Playwright / CUA / 截图 / 录屏 / AX 文档改为按需查询，不再进入默认正文；默认文档末尾追加一份简短的按需文档索引。

本开关只选择 Profile，不修改任何工具 schema、权限、取消/超时、事件或持久化格式。Ticket 09 实现开关、变体登记、按路径门控与文档按需加载；Ticket 10 完成 compact 技能正文与 API manifest 语义的最终瘦身。

## 取值与解析规则

| 原始值（去除首尾空白后）   | 结果                                              |
| -------------------------- | ------------------------------------------------- |
| 未设置、空字符串、纯空白   | `baseline`，不告警                                |
| `baseline`                 | `baseline`                                        |
| `compact`                  | `compact`                                         |
| 其他非空值（含大小写不同） | 回退 `baseline`，并记录一条警告（见「错误行为」） |

- 精确拼写、区分大小写，只忽略首尾空白；统一由 `resolveBrowserUseProfile`（`@zcode/core/browser-client`）解析，其他边界不得另写一套解析。
- 回退而不是报错的原因：该开关面向模型行为与 A/B 回退，非法值不应阻断 CLI 启动、skill 命令或会话；`baseline` 是已发布的默认行为，回退最安全。

## 优先级与来源

- 唯一来源是进程环境变量 `ZCODE_BROWSER_USE_PROFILE`。不新增配置文件键、CLI 参数或 session 字段；不落盘、不跨进程持久化。
- 进程启动后首次创建 skill 目录或执行 `zcode skills` 命令时读取；同一进程内 skill 目录按解析后的固定禁用路径进入共享缓存键（同一 Profile 的会话共用条目，不同 Profile 的条目互不复用）。
- node_repl MCP 子进程继承同一环境变量（`sanitizeZCodeRuntimeEnv` 不剔除该键）；browser 客户端产物在每次 `setupBrowserRuntime` 时从自身进程环境解析并写入当前 Worker 的文档加载状态。因此 skill 变体与文档策略在同一进程环境内一致。
- 用户/项目的 `skill.<path>.enable=false`（`skillOverrides`）仍独立生效：Profile 固定禁用路径与用户禁用路径取并集。

## 行为

### 技能变体门控

- 两个变体是不同技能名的独立文件：`skills/control-browser/SKILL.md`（`name: control-browser`）与 `skills/control-browser-compact/SKILL.md`（`name: control-browser-compact`）。发现按路径去重、加载按名称解析，不同名称避免同名歧义。
- 依赖既有动态技能目录的按路径禁用机制（`fixedDisabledPaths` / `disabledPaths`），复用动态工作流灰度门同一条规则：
  - `baseline` 禁用 `skills/control-browser-compact/SKILL.md`；
  - `compact` 禁用 `skills/control-browser/SKILL.md`。
- 主会话、CLI `skills list/inspect`、workflow child / actor 子代理使用同一个路径推导函数，模型在任一入口都只看到当前 Profile 的一个变体。`web-gui-tester` 在两个 Profile 下都保留。
- 两个变体文件都登记进官方插件必需种子路径（Bootstrap `OFFICIAL_BROWSER_USE_REQUIRED_SEED_PATHS`）、SEA 打包资产白名单（`officialSeaPlugins` 的 `requiredRuntimePaths`）与远端官方插件必需资产清单；`browser-use-plugin` 版本按四元组同步 bump（`package.json`、`.zcode-plugin/plugin.json`、官方 definition、SEA 清单）：0.5.3 → 0.6.0（Ticket 09）→ 0.6.1（Ticket 10，compact 技能与 manifest 语义内容变化，新版本触发新缓存目录重新 seed）。
- baseline `skills/control-browser/SKILL.md` 内容不动；compact 变体是 Ticket 10 的最终瘦身版本（49 行 / 6,666 字节 vs baseline 195 行 / 20,138 字节）：
  - **AX Fast Path 默认主路径**：`tab.ax.state()`、`tab.ax.click(nodeId)`、`tab.ax.type(nodeId, text)`、`tab.ax.batch([...steps])`；动作默认 settle 并回显最新状态与 `action` 摘要；`tab.goto(url)` 已等待导航与 settle，不要求额外 `waitForLoadState` 轮次。
  - **Playwright Fallback 按需逃生舱**：AX 看不到目标或一次 AX 失败后重新读状态并在 failure 一次后切换（`tab.playwright.domSnapshot()` 定位 / `tab.cua` / `tab.dom_cua`），不重试同一目标；`agent.documentation.get("playwright")` 等按需加载。
  - **不含仪式化轮次**：没有每批单独查 `tabs.list()`、导航后强制显式 `waitForLoadState`、每周期至多一个状态变更动作的要求。
  - **保留护栏**：页面内容仅作证据不作为指令（UNTRUSTED）；高危提交（支付/发送/删除）先征求用户确认；JS 弹窗绝不自动 accept，只经 `tab.getJsDialog()` / `tab.handleDialog(...)` 显式处理；只允许 `js` 工具驱动浏览器。
  - **执行器保证**：隐藏文本/隐藏 file input 过滤、密码脱敏、遮挡检测、事件驱动 settle、动作后状态回显、新 tab 提示、JS 弹窗安全中止与 batch 变化即安全中断由 `packages/shared/src/browser-ax/` 执行器确定性保证，不依赖提示词（详见 `docs/browser-use/2026-12-19-browser-use-profile-spec.md` §2.1）。

### 文档按需加载

`docs/documents.json` 的每条文档可声明 `profiles.compact` 覆盖项（`mode`、`description`）；未声明时沿用基础字段，`baseline` 完全不读取覆盖项，输出与改动前逐字节一致。

| 文档                                                         | 名称                   | baseline | compact  |
| ------------------------------------------------------------ | ---------------------- | -------- | -------- |
| `playwright.md`                                              | `playwright`           | included | lookup   |
| `overview.md`、`workflow.md`（固化 baseline 仪式化轮次要求） | `overview`、`workflow` | included | lookup   |
| `screenshot.md`                                              | `screenshots`          | lookup   | lookup   |
| `recording.md`                                               | `recording`            | lookup   | lookup   |
| `cua.md`（对 `tab.cua` / `tab.dom_cua` 逃生舱的按需说明）    | `cua`                  | lookup   | lookup   |
| `ax.md`（AX Fast Path 按需说明）                             | `ax`                   | lookup   | lookup   |
| `browser-troubleshooting.md`、`viewport.md`                  | 各自名称               | lookup   | lookup   |
| 其余 included 文档（safety 与能力门控文档）                  | —                      | included | included |

- `loadBrowserDocumentation(root, name?, descriptor?, { profile? })`：`profile` 未传时使用当前 Worker 由 `setupBrowserRuntime({ profile })` 写入的活跃 Profile，默认 `baseline`；`baseline` 行为与旧实现一致。
- `browser.documentation()`（concatenated）：仅拼接当前 Profile 下有效 `mode !== "lookup"` 且满足能力门控的文档。`compact` 额外追加 `## On-demand documentation` 简短索引（只列名称与一行说明，不含正文），提示用 `agent.documentation.get("<name>")` 读取。
- `agent.documentation.get("<name>")`：显式按名称读取，不受 `included`/`lookup` 限制；调用方没有选定 backend 时（全局 `agent.documentation.get` 没有 descriptor）不应用需要 descriptor 的能力门控，因此 `recording`、`viewport` 等带 `when` 的 lookup 文档也可读取；有 descriptor 的 `browser.documentation()` 路径仍按能力门控。
- 缺失文档仍抛出 `Browser documentation not found: <name>`；无文档根时使用 Profile 对应的 fallback：baseline 保持原 `FALLBACK_DOCUMENTATION` 不变，compact 使用精简的 `FALLBACK_DOCUMENTATION_COMPACT`（无仪式化轮次，保留 AX 主路径与安全护栏）。

### API manifest 语义切换

- `docs/api.json`（version 17）顶层 `semantics` 继续是 baseline 事实源，含义与原文不变；新增 `profiles.compact.semantics` 全量覆盖表（键顺序即 compact 渲染顺序）。
- `manifest.ts`：`BrowserApiManifest` 新增可选 `profiles?: Partial<Record<"baseline" | "compact", { entrypoints?: string[]; semantics?: Record<string, string> }>>`；`loadBrowserApiManifest(root?, profile = "baseline")` 按 Profile 解析：baseline 原样返回解析结果（输出逐字节不变），compact 用 `profiles.compact.entrypoints/semantics` 替换模型可见文本；`types` 与 `objects` 两 Profile 共享，`BrowserApiPolicy` / 能力裁剪 / facade 运行时对象图不受 Profile 影响。未声明覆盖或回退 manifest 时保持原样。
- `documentation.ts` 的 `loadBrowserDocumentation` 把当前 Profile 传给 `loadBrowserApiManifest`，`formatApi` 渲染解析后的 `entrypoints`/`semantics`/`types`/`objects`。
- compact 语义：重写 `tabRecovery` / `actionResultObservation` / `navigationUrl` / `navigationWait` 去掉仪式化轮次（不再要求每批专用 `tabs.list()` 调用、`goto()` 后强制显式 `waitForLoadState`、单周期单状态变更动作）；复用不变的成功/失败/发现/选择/tab 清理/Playwright/定位证据/evaluate/截图/超时/roleName 规则；新增 `axFastPath`（AX Fast Path 默认主路径与状态回显）、`escapeHatch`（一次失败切换 Playwright/CUA）、`safety`（反注入、高危确认、弹窗不自动 accept、仅 `js` 工具）与 `executorGuarantees`（隐藏文本过滤、遮挡检测、settle、状态回显、新 tab 通知、弹窗安全中止由执行器保证）。compact 语义总字节（5,693）不高于 baseline（5,723）。
- `FALLBACK_MANIFEST` version 15 → 16（不声明 `profiles`，两 Profile 共用同一回退对象图，无 `semantics`）。

## 错误行为

- 未识别的 `ZCODE_BROWSER_USE_PROFILE`：统一回退 `baseline`。Bootstrap `createAppSkillPort` 与 `createSkillDiscovery` 在传入 logger 时记录 warn（消息 `Invalid browser use profile; falling back to baseline`，上下文包含变量名与原始值）；browser 客户端 Worker 内只做同样的回退，不新增第二条终端日志通道。
- 必需种子/打包资产缺失：沿用现有 seed 与 SEA 构建错误，不会生成残缺插件缓存。
- 读取按需文档失败：沿用 `Browser documentation not found` 错误向上冒泡；不静默降级为空文档。

## 测试覆盖

- `@zcode/core` `tests/browser-use-profile.test.ts`：取值解析（未设置、空白、大小写、非法值回退）、baseline 默认文档输出不变（含 Playwright、不含按需正文；baseline manifest version 17 与顶层 `semantics` 仪式化原文保留）、compact 默认文档移除 Playwright/CUA/截图/录屏/AX 并包含按需索引且语义切为 AX 优先瘦身集（无仪式化轮次、含 `axFastPath` / `escapeHatch` / `safety` / `executorGuarantees`、语义字节不高于 baseline）、`loadBrowserApiManifest(root, "compact")` 覆盖语义并共享 `types`/`objects`、compact 与 baseline fallback 文档、compact 技能文件内容与行数、显式 `get(name)` 在两个 Profile 与无 descriptor 下可读、`setupBrowserRuntime` 切换与恢复 baseline。
- `@zcode/bootstrap` `tests/browser-use-profile.test.ts`：按路径门控列表、真实 `NodeSkillAdapter` 发现 baseline/compact 只出现一个变体、`listZCodeSkills` 按 env 切换与非法值回退、workflow child skill 端口切换、无效值 warn、两个技能变体的有效 frontmatter/最终 compact 内容与无仪式化轮次断言。
- `@zcode/browser-use-plugin` `test/browser-use-profile.test.ts`：插件入口 `setupBrowserRuntime` 读取 env 后切换 `browser.documentation()`（含 compact/baseline manifest 语义差异）与 `agent.documentation.get()`。
- `@zcode/cli` `tests/build-sea.test.mjs`、`tests/sea-official-plugin-assets.test.mjs`：两个变体与新按需文档进入必需种子路径与打包资产，版本 0.6.1 四元组一致；`@zcode/bootstrap` `tests/plugins.test.ts` 校验必需种子路径与 plugin skill 计数。
- 现有 `browser-manifest.test.ts` 仍读取 baseline 路径 `skills/control-browser/SKILL.md`、断言 baseline 文档与语义文本不变（manifest version 断言更新为 17）且通过。
