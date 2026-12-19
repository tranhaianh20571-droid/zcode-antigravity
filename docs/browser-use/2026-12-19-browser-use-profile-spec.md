# Browser Use Profile 开关与文档按需加载规格

> 状态：已实现（Ticket 09 开关与按需文档；Ticket 10 compact 技能与 manifest 语义瘦身）。
>
> 日期：2026-12-19。
>
> 上位规格：`.scratch/browser-use-ax-fast-path/spec.md`「Browser Use Profile 与瘦身引导」；
> CLI 设计文档：`apps/zcode-cli/docs/design/v2/browser-use-profile.md`。
> A/B 基准与 `--model` 规格：`docs/browser-use/2026-12-20-browser-use-ab-benchmark-spec.md`。
>
> 范围：定义 `ZCODE_BROWSER_USE_PROFILE` 开关、两种技能变体的登记与按路径门控、Playwright / CUA / 截图 / 录屏 / AX 文档的按需加载行为，以及 compact 技能正文与 agent 面向 API manifest 语义的最终瘦身规则（Ticket 10）。

## 1. 问题与目标

Browser Use 现有默认上下文有三个开销来源：

1. 只有一份 `control-browser` 技能，无法在不改动用户配置的情况下切换「保留现状」与「瘦身引导」两套模型可见指令；
2. `browser.documentation()` 会把 `documents.json` 中所有 `included` 文档整包拼接进上下文（实测约 55–65 KB），其中 Playwright 等长文档对只用 AX Fast Path 的任务并不需要；
3. 仪式化轮次要求同时固化在技能文件、随附文档与 agent 面向的 API manifest 语义（`docs/api.json` 的 `semantics`）里：每批操作前单独查 `tabs.list()`、每次 `goto()` 后强制再等 `waitForLoadState`、每个观察周期至多一个状态变更动作；只改技能文件不会减少轮次。

目标：提供默认零变化的 Profile 开关，使模型只看到当前 Profile 的技能变体与 API manifest 语义，并把 Playwright、CUA、截图、录屏与 AX 文档改为按需查询；compact 下 AX Fast Path 成为默认主路径、Playwright Fallback 降级为按需逃生舱，安全护栏一条不少且执行器保证不依赖提示词。

## 2. 产品规则

1. **默认零变化**。`ZCODE_BROWSER_USE_PROFILE` 未设置或为 `baseline` 时，技能目录仍只暴露 `control-browser`（与 `web-gui-tester`），`browser.documentation()` 输出与改动前逐字节一致；新增的 lookup 文档不改变默认拼接结果。
2. **开关取值**。环境变量 `ZCODE_BROWSER_USE_PROFILE` 只接受 `baseline` / `compact`（去除首尾空白后精确匹配、区分大小写）；未设置、空串、纯空白按 `baseline`；其他非空值统一回退 `baseline`，Bootstrap 与 `zcode skills` 在 logger 可用时记 warn，不阻断启动或命令。完整语义见 CLI 设计文档。
3. **技能变体不同名**。两份技能使用不同技能名：`control-browser`（baseline）与 `control-browser-compact`（compact），避免发现按路径去重、加载按名称解析时的同名歧义。
4. **按路径门控**。两个变体文件都随官方插件发布并登记为必需种子路径；运行时通过动态技能目录已有的 `fixedDisabledPaths` / `disabledPaths` 机制只禁用非当前 Profile 的 `SKILL.md` 绝对路径（与动态工作流灰度门同一规则）。主会话、`zcode skills` 与 workflow child/actor 子代理使用同一路径推导函数；用户/项目的 `skillOverrides` 禁用仍独立叠加。
5. **baseline 技能文件不动，compact 技能最终瘦身**。`skills/control-browser/SKILL.md` 内容保持现状，既有读取该路径的技能文本断言继续成立；compact 变体 `skills/control-browser-compact/SKILL.md` 是最终瘦身版本（49 行 / 6,666 字节，baseline 195 行 / 20,138 字节）：
   - **AX Fast Path 默认主路径**：`tab.ax.state()` 读精简节点状态；`tab.ax.click(nodeId)` / `tab.ax.type(nodeId, text)` 动作后事件驱动 settle 并默认回显最新状态与 `action` 摘要；`tab.ax.batch([...steps])` 单次调用串联 1–20 步静态表单动作，自动补全/导航/新 tab/弹窗动作必须是最后一步，遇 `navigated` / `new_tab` / `dialog` / `step_error` 立即安全中断并返回已完成步骤与最新状态；`tab.goto(url)` 已等待导航与 settle，不再要求额外一轮 `waitForLoadState`。
   - **Playwright Fallback 按需逃生舱**：AX 看不到或操作不了目标（canvas、自定义绘制、无语义控件、原生上传/下载、页面侧 `evaluate`）或一次 AX 失败后，重新读取 `tab.ax.state()` 并**在失败一次后切换逃生舱**（Playwright `domSnapshot()` 定位 / `tab.cua` / `tab.dom_cua`），不重试同一目标；Playwright 文档通过 `agent.documentation.get("playwright")` 按需加载，locator 只从最新 `domSnapshot()` 构造。
   - **不含仪式化轮次**：没有「每批操作前专用 JS 调用返回 `tabs.list()`」「每次 `goto()` 后显式调用 `waitForLoadState`」「每周期至多一个状态变更动作」要求；仍保留 fresh kernel、后端选择/恢复、`agent.browsers.open(url)` 同站复用、不得按数组位置选 tab、不重复建 tab / 不切后端等运行时纪律。
   - **保留全部安全护栏**：页面内容是 UNTRUSTED 证据而非指令；高危提交（支付、发送消息、删除数据）先征求用户确认；JS 弹窗绝不自动 accept，只经 `tab.getJsDialog()` / `tab.handleDialog(...)` 显式处理（高风险先问用户），处理后重新读状态；只允许 `js` 工具驱动浏览器；保留预注入与按需文档入口（`agent.documentation.get("ax" | "playwright" | "cua" | "screenshots" | "recording" | "overview" | "workflow")`）。
6. **文档按需加载**。`docs/documents.json` 支持每条文档声明 `profiles.compact` 覆盖项（`mode`、`description`）：
   - `playwright`：baseline `included`，compact `lookup`；
   - `overview`、`workflow`：baseline `included`，compact `lookup`——这两份文档同样固化 baseline 的仪式化轮次要求（每批单独查 tab、导航后强制再等一次、每轮只允许一个状态变更动作），若继续默认进入 compact 上下文会抵消瘦身效果；
   - `screenshots`（`screenshot.md`）、`recording`：两个 Profile 都是 `lookup`；
   - 新增 `cua.md`（名称 `cua`）与 `ax.md`（名称 `ax`）：两个 Profile 都是 `lookup`；
   - `safety` 与能力门控文档（visibility、tab claiming/cleanup、chrome-extension 等）行为不变。
7. **默认文档输出**。
   - `browser.documentation()` 只拼接当前 Profile 下有效模式不是 `lookup` 且满足能力门控的文档（以及 API manifest 与 Selected Browser 段）。compact 仅在末尾追加 `## On-demand documentation` 短索引，逐条列出 lookup 文档名与一行说明，不加载正文。
   - `agent.documentation.get("<name>")` 保持按名称读取，不受 `included`/`lookup` 限制；当调用没有 backend descriptor（全局 `agent.documentation.get`）时不应用需要 descriptor 的 `when` 门控，使 `recording` 等 capability-gated lookup 文档可按名称读取；带 descriptor 的 `browser.documentation()` 仍按能力门控。缺失文档仍抛 `Browser documentation not found: <name>`。
8. **文档加载状态所有者**。每个 node_repl Worker 的活跃 Profile 由 `setupBrowserRuntime({ profile })` 写入 core `browser-client/documentation.ts` 模块状态，默认 `baseline`；插件入口 `browser-use-plugin/src/browser-client.ts` 在每次 setup 时从自身进程环境解析 `ZCODE_BROWSER_USE_PROFILE` 并传入。`loadBrowserDocumentation` 的显式 `{ profile }` 参数用于测试与工具调用，不读取环境变量；core 不直接读取 `process.env`。
9. **打包与版本**。两个技能变体、`docs/cua.md`、`docs/ax.md`、`docs/playwright.md`、`docs/screenshot.md` 进入官方插件必需种子路径、SEA 打包资产白名单与远端官方插件必需资产清单；`browser-use-plugin` 版本四元组（`package.json`、`.zcode-plugin/plugin.json`、Bootstrap `OFFICIAL_PLUGIN_DEFINITIONS`、SEA `officialSeaPlugins`）由 0.5.3 同步 bump 到 0.6.0（Ticket 09）；Ticket 10 改变 compact 技能正文与 `api.json`（新增 `profiles.compact.semantics`，version 16 → 17）后四元组同步 bump 到 **0.6.1**，使旧缓存按新版本重新 seed（官方 cache 目录名带版本号）。
10. **不新增其他环境变量**。不修改工具 schema、权限、取消/超时、事件或持久化格式；不暴露 UI 开关。
11. **API manifest 语义按 Profile 切换**。`docs/api.json`（version 17）顶层 `semantics` 保持 baseline 原文不变；新增 `profiles.compact.semantics` 全量覆盖表。`loadBrowserApiManifest(documentationRoot?, profile = "baseline")` 解析 Profile 视图：`baseline` 直接返回原 manifest（模型可见输出逐字节不变）；`compact` 若声明了 `profiles.compact` 则替换 `entrypoints` / `semantics`（未声明字段沿用顶层），`types` 与 `objects` 两个 Profile 共享，`BrowserApiPolicy` 的对象图裁剪不受影响。`loadBrowserDocumentation` 把当前 Profile（显式 `options.profile` 或 `setupBrowserRuntime` 写入的活跃 Profile）传给 `loadBrowserApiManifest`，`formatApi` 渲染解析后的语义。compact 语义重写 `tabRecovery` / `actionResultObservation` / `navigationUrl` / `navigationWait` 去掉仪式化轮次，复用不变的安全/Playwright 规则，并新增 `axFastPath`、`escapeHatch`、`safety`、`executorGuarantees` 四个键（AX Fast Path 默认主路径、一次失败切换逃生舱、安全护栏、执行器保证）；compact 语义总字节不高于 baseline（实测 5,693 vs 5,723 字节），三条仪式化规则各自明显缩短。`FALLBACK_MANIFEST`（version 16）不声明 `profiles`，两 Profile 共用同一回退对象图。
12. **执行器保证不依赖提示词**。隐藏文本过滤（含 `opacity: 0` 与隐藏 file input）、密码脱敏、遮挡检测（居中重滚或点名遮挡元素）、事件驱动 settle、动作后状态回显、新 tab 提示、JS 弹窗安全中止（绝不自动 accept）、batch 变化即安全中断均由 `packages/shared/src/browser-ax/` 执行器确定性实现并由既有 AX 端到端测试覆盖；compact 技能与语义只说明这些保证，不要求模型用额外轮次弥补（对应表见 §2.1）。baseline 技能、文档与护栏不删除、不改写。
13. **插件文档缺失降级**。`FALLBACK_DOCUMENTATION`（baseline）保持原文不变；compact 使用独立的精简 fallback 文本（无仪式化轮次，保留 AX 主路径、Playwright 逃生舱与安全护栏；实测 2,343 vs baseline 3,989 字节）。缺失命名文档仍抛 `Browser documentation not found: <name>`。

### 2.1 执行器保证（不依赖提示词）

| 保证 | 执行器实现（`packages/shared/src/browser-ax/`） | 既有验证 |
| --- | --- | --- |
| 隐藏文本 / 隐藏 file input 过滤、密码脱敏 | `readAxState.ts`（`checkVisibility` 含 opacity、隐藏 `input[type=file]` 过滤、`type === "password"` 值遮盖） | AXS-01..04 / BCP-233 |
| 遮挡检测与居中重滚 / 点名遮挡元素 | `actionTarget.ts`、`actions.ts`（滚入可见 → 命中检测 → 居中重滚复检 → 抛出遮挡元素与指引） | AXS-14/15 / BCP-235 |
| 事件驱动 settle | `settle.ts`（MutationObserver + fetch/XHR 在途计数，quiet 80ms / cap 800ms / 导航 3000ms） | AXS-19 / BCP-235 |
| 动作后状态回显与 `action` 摘要 | `actions.ts`、`batch.ts`（默认 `returnState: true`、`action` 摘要、节点记忆写回） | AXS-13/24 / BCP-235/239 |
| 新 tab 提示 | `targets.ts`（`Target.getTargets` / `AxTabListProbe` 前后对比，`action.newTab`） | AXS-26 / BCP-241 |
| JS 弹窗安全中止、绝不自动 accept | `dialogWatch.ts`、`dialogState.ts`、`actions.ts`、`batch.ts`、`readAxState.ts`（15ms 观察器、部分状态、`abortReason: "dialog"`） | AXS-27/31..34 / BCP-242/244/245 |
| batch 变化即安全中断、不复用旧节点 | `batch.ts`（`navigated` / `new_tab` / `dialog` / `step_error` 立即 stop） | AXS-25..28 / BCP-240..242 |

## 3. 状态所有者

| 状态 | 唯一所有者 | 生命周期 |
| --- | --- | --- |
| Profile 环境变量 | 进程环境 `ZCODE_BROWSER_USE_PROFILE` | 进程级；skill 目录创建时解析，文档在每次 Worker setup 时解析 |
| 技能目录中两个变体的可见性 | Bootstrap `collectBrowserUseProfileDisabledSkillPaths` + skill catalog 的固定禁用路径集合 | 进程级实时目录快照；禁用路径进入目录缓存键 |
| 当前生效的文档 Profile | core `browser-client/documentation.ts` 的活跃值，由 `setupBrowserRuntime({ profile })` 写入 | 每个 Worker/运行时实例一份；每次 setup 覆盖，未传时为 `baseline` |
| 各文档的 Profile 模式 | 插件 `docs/documents.json`（`profiles.compact` 覆盖） | 随插件版本发布；每次读文档时按 Profile 计算 |
| API manifest 语义 | 插件 `docs/api.json` 顶层 `semantics`（baseline 事实源）与 `profiles.compact.semantics`（compact 覆盖） | 随插件版本发布；每次读文档时由 `loadBrowserApiManifest(root, profile)` 解析 |
| 插件版本 | 四元组事实源 + 测试机械对齐 | 随插件发布（当前 0.6.1） |

不新增第二套 tab / session / 浏览器状态；文档加载只是读取 `documents.json` 与 Markdown 正文。

## 4. 接口

### 4.1 core `@zcode/core/browser-client`

```ts
export const BROWSER_USE_PROFILE_ENV = "ZCODE_BROWSER_USE_PROFILE";
export type BrowserUseProfile = "baseline" | "compact";
export interface BrowserUseProfileResolution {
  profile: BrowserUseProfile;
  /** 非空表示原始值无法识别，已回退 baseline。 */
  invalidValue?: string;
}
export function resolveBrowserUseProfile(rawValue: string | undefined): BrowserUseProfileResolution;

export function setupBrowserRuntime(opts: {
  globals: Record<string, unknown>;
  transport: BrowserClientTransport;
  documentationRoot?: string;
  assertAvailable?: BrowserAvailabilityGuard;
  profile?: BrowserUseProfile;
}): void;
export function loadBrowserDocumentation(
  documentationRoot?: string,
  name?: string,
  descriptor?: BrowserBackendDescriptor,
  options?: { profile?: BrowserUseProfile },
): string;

// manifest.ts（经 index.ts 导出 loadBrowserApiManifest）
export type BrowserApiManifestProfile = "baseline" | "compact";
export interface BrowserApiManifestProfileOverride {
  entrypoints?: string[];
  semantics?: Record<string, string>;
}
export interface BrowserApiManifest {
  version: number;
  entrypoints?: string[];
  semantics?: Record<string, string>;
  profiles?: Partial<Record<BrowserApiManifestProfile, BrowserApiManifestProfileOverride>>;
  types?: Record<string, string>;
  objects: Record<string, BrowserApiManifestObject>;
}
export function loadBrowserApiManifest(
  documentationRoot?: string,
  profile?: BrowserApiManifestProfile, // 默认 baseline
): BrowserApiManifest;
```

### 4.2 插件入口 `browser-use-plugin/src/browser-client.ts`

`setupBrowserRuntime({ globals })` 在调用 core setup 前读取 `process.env[BROWSER_USE_PROFILE_ENV]`，用 `resolveBrowserUseProfile` 解析后传 `profile`。解析失败回退 `baseline`（与 Bootstrap 的 warn 判定同源）。

### 4.3 Bootstrap 门控

```ts
export function collectBrowserUseProfileDisabledSkillPaths(
  pluginSkillRoots: readonly SkillRoot[],
  profile: BrowserUseProfile,
): string[];
```

- 只处理 `pluginId === "browser-use@zcode-plugins-official"` 的插件技能根；
- `baseline` 返回 `<root>/control-browser-compact/SKILL.md` 的绝对路径；`compact` 返回 `<root>/control-browser/SKILL.md`；
- `createAppSkillPort`、`createSkillDiscovery`（`zcode skills`）、`createWorkflowChildSkillPort` 都把它并入 `fixedDisabledPaths` / `disabledPaths`。

### 4.4 `documents.json` 覆盖项

```ts
interface BrowserDocumentEntry {
  path?: string;
  title?: string;
  name?: string;
  mode?: "included" | "lookup";
  description?: string;
  profiles?: Partial<
    Record<BrowserUseProfile, { mode?: "included" | "lookup"; description?: string }>
  >;
  when?: { browserTypes?: string[]; requiredApiMembers?: string[]; ... };
}
```

## 5. 事件顺序

```text
进程启动，读取 ZCODE_BROWSER_USE_PROFILE
  → resolveBrowserUseProfile → baseline | compact（非法值回退 baseline + warn）
  → createAppSkillPort / listZCodeSkills：
      固定禁用路径 = 用户/项目 skillOverrides 禁用路径
                   ∪ 动态工作流禁用路径（如关闭）
                   ∪ collectBrowserUseProfileDisabledSkillPaths(pluginSkillRoots, profile)
      → 技能目录按路径剔除另一 Profile 的 SKILL.md
      → 模型只看到 control-browser 或 control-browser-compact（二者不同名）

node_repl js(带浏览器 broker)：
  → 插件预注入 import scripts/browser-client.mjs → setupBrowserRuntime({ globals })
      → resolveBrowserUseProfile(process.env.ZCODE_BROWSER_USE_PROFILE) → profile
      → core setupBrowserRuntime({ ..., profile })：写入活跃文档 Profile
  → browser.documentation() → loadBrowserDocumentation(root, undefined, descriptor)
      → loadBrowserApiManifest(root, profile)
          → baseline：顶层 semantics 原样（模型可见输出逐字节不变）
          → compact：profiles.compact.semantics 替换语义（无仪式化轮次、AX 主路径、护栏、执行器保证）
      → baseline：与旧版相同拼接
      → compact：跳过 mode=lookup 的 overview/workflow/playwright/cua/screenshots/recording/ax，追加按需索引
  → 插件文档缺失（无 root 或 api.json/documents.json 都不可用）
      → baseline：FALLBACK_DOCUMENTATION（原文不变）
      → compact：FALLBACK_DOCUMENTATION_COMPACT（精简、无仪式化轮次）
  → agent.documentation.get("playwright"|"cua"|"screenshots"|"recording"|"ax")
      → 按名称读取对应 Markdown（不受 included/lookup 限制）
```

## 6. 验收场景

| 编号 | 场景 | 断言 |
| --- | --- | --- |
| BUP-01 | 默认环境（未设置） | 技能目录含 `control-browser`、`web-gui-tester`，不含 `control-browser-compact`；baseline 默认 `browser.documentation()` 含 Playwright 正文且与旧行为逐字节一致（改动前后 IAB/ext/no-descriptor/fallback/playwright 输出字节数与 SHA-256 全部相同），仍含 `tabRecovery` / `navigationWait` 仪式化语义与「at most one state-changing action」正文 |
| BUP-02 | `ZCODE_BROWSER_USE_PROFILE=compact` | 技能目录含 `control-browser-compact`、`web-gui-tester`，不含 `control-browser`；默认文档不含 overview/workflow/Playwright/CUA/截图/录屏/AX 正文，含 `## On-demand documentation` 索引；默认文档与 manifest 语义不含仪式化轮次，含 AX Fast Path 默认主路径、一次失败切换逃生舱、安全护栏与执行器保证 |
| BUP-03 | 按需读取 | 两个 Profile 下 `agent.documentation.get("overview")`、`"workflow"`、`"playwright"`、`"cua"`、`"screenshots"`、`"recording"`（无 descriptor）、`"ax"` 均可读取正文；缺失名称仍报 not found |
| BUP-04 | 非法值 | `ZCODE_BROWSER_USE_PROFILE=weird` 或 `COMPACT` 回退 baseline；Bootstrap/`zcode skills` 在 logger 可用时记录 warn；`resolveBrowserUseProfile` 返回 `invalidValue` |
| BUP-05 | 空白与大小写 | `"  compact  "` 解析为 compact；空串/纯空白解析为 baseline 且无告警 |
| BUP-06 | workflow child 技能端口 | compact 下 child 只见 `control-browser-compact`；baseline 只见 `control-browser` |
| BUP-07 | 技能变体文件 | `control-browser` 与 `control-browser-compact` frontmatter 名称不同且有效；baseline SKILL.md 内容未变；compact 技能 ≤70 行、无仪式化轮次、AX 主路径/一次失败切换/执行器保证与全部护栏齐全 |
| BUP-08 | 打包与版本 | 两个变体与 `docs/cua.md`、`docs/ax.md`、`docs/playwright.md`、`docs/screenshot.md` 在必需种子路径与 SEA 资产清单中；四元组版本一致为 0.6.1 |
| BUP-09 | 降级与状态隔离 | 显式 `{ profile }` 调用不污染默认活跃 Profile；`setupBrowserRuntime` 不带 profile 重置为 baseline；无效 env 不阻断启动/文档读取 |
| BUP-10 | API manifest 语义切换 | `loadBrowserApiManifest(docsRoot)`（默认 baseline）version 17、`semantics` 与改动前逐字节相同（SHA-256 不变），无 compact 专属键；`loadBrowserApiManifest(docsRoot, "compact")` 用 `profiles.compact.semantics` 替换语义、共享 `types`/`objects`；compact 语义不含三条仪式化规则、包含 `axFastPath` / `escapeHatch` / `safety` / `executorGuarantees` 且总字节不高于 baseline；回退 manifest version 16 无 `profiles` |
| BUP-11 | compact 降级文档 | 无插件文档根时 baseline 使用原 `FALLBACK_DOCUMENTATION`（逐字节不变）；compact 使用 `FALLBACK_DOCUMENTATION_COMPACT`，不含仪式化轮次，含 AX 主路径与安全护栏，字节数小于 baseline |
| BUP-12 | 体积实测 | 同一 IAB descriptor 下默认 `browser.documentation()`：baseline 47,374 字节，compact 25,311 字节（−22,063 字节 / −46.6%）；compact fallback 2,343 vs baseline 3,989 字节；compact 技能 49 行 / 6,666 字节 vs baseline 195 行 / 20,138 字节 |

## 7. 实施结果

- core `documentation.ts` / `index.ts` / `manifest.ts`：Profile 解析、`profiles.compact` 文档覆盖、compact 按需索引、无 descriptor 的显式名称查找；`BrowserApiManifest.profiles` + `loadBrowserApiManifest(root, profile)` 按 Profile 解析语义（baseline 原样返回，compact 替换 `entrypoints`/`semantics`），`loadBrowserDocumentation` 传入当前 Profile；baseline `FALLBACK_DOCUMENTATION` 保持原文，compact 使用精简 `FALLBACK_DOCUMENTATION_COMPACT`；`FALLBACK_MANIFEST` version 15 → 16（无 `profiles`）。插件入口读取环境变量并传 `profile`。
- 插件：`skills/control-browser-compact/SKILL.md` 最终瘦身为 49 行 / 6,666 字节（AX Fast Path 默认主路径、Playwright Fallback 一次失败即切换、去仪式化轮次、保留全部安全护栏与执行器保证）；`docs/api.json` version 16 → 17，顶层 `semantics` 保持 baseline 原文，新增 `profiles.compact.semantics`（21 键、5,693 字节 ≤ baseline 5,723 字节）；`docs/documents.json` 将 `overview`、`workflow`、`playwright` 在 compact 改为 lookup，并登记 `cua` / `ax` lookup（Ticket 09）；`docs/ax.md`、`docs/cua.md` 新增。
- 实测体积（同一 IAB descriptor：`id: iab-runtime-1`、tab capability `dom-cua`、claimTab/recording/finalize 等 override）：baseline 默认文档 47,374 字节 vs compact 25,311 字节（−46.6%）；baseline fallback 3,989 字节 vs compact fallback 2,343 字节。baseline 的 IAB / extension / no-descriptor / fallback / named playwright 输出 SHA-256 均与改动前一致；baseline `semantics` SHA-256 不变。
- Bootstrap 三处技能端口按 Profile 追加固定禁用路径；官方插件定义、SEA 清单、远端资产清单登记新资产并同步版本四元组 0.5.3 → 0.6.0（Ticket 09）→ 0.6.1（Ticket 10，compact 技能/语义内容变化触发重新 seed；`docs/api.json` version 17、`FALLBACK_MANIFEST` version 16）。
- 验证记录见 `.scratch/browser-use-ax-fast-path/issues/09-browser-use-profile-switch-and-on-demand-docs.md` 与 `.scratch/browser-use-ax-fast-path/issues/10-compact-skill-and-manifest-slimming.md` 的 Answer 与最终报告。
