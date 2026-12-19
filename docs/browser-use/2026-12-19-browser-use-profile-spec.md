# Browser Use Profile 开关与文档按需加载规格

> 状态：已实现（Ticket 09）。
>
> 日期：2026-12-19。
>
> 上位规格：`.scratch/browser-use-ax-fast-path/spec.md`「Browser Use Profile 与瘦身引导」；
> CLI 设计文档：`apps/zcode-cli/docs/design/v2/browser-use-profile.md`。
>
> 范围：定义 `ZCODE_BROWSER_USE_PROFILE` 开关、两种技能变体的登记与按路径门控、以及 Playwright / CUA / 截图 / 录屏 / AX 文档的按需加载行为。compact 技能正文与 API manifest 语义瘦身由 Ticket 10 完成。

## 1. 问题与目标

Browser Use 现有默认上下文有两个开销来源：

1. 只有一份 `control-browser` 技能，无法在不改动用户配置的情况下切换「保留现状」与「瘦身引导」两套模型可见指令；
2. `browser.documentation()` 会把 `documents.json` 中所有 `included` 文档整包拼接进上下文（实测约 55–65 KB），其中 Playwright 等长文档对只用 AX Fast Path 的任务并不需要。

目标：提供默认零变化的 Profile 开关，使模型只看到当前 Profile 的技能变体，并把 Playwright、CUA、截图、录屏与 AX 文档改为按需查询。

## 2. 产品规则

1. **默认零变化**。`ZCODE_BROWSER_USE_PROFILE` 未设置或为 `baseline` 时，技能目录仍只暴露 `control-browser`（与 `web-gui-tester`），`browser.documentation()` 输出与改动前逐字节一致；新增的 lookup 文档不改变默认拼接结果。
2. **开关取值**。环境变量 `ZCODE_BROWSER_USE_PROFILE` 只接受 `baseline` / `compact`（去除首尾空白后精确匹配、区分大小写）；未设置、空串、纯空白按 `baseline`；其他非空值统一回退 `baseline`，Bootstrap 与 `zcode skills` 在 logger 可用时记 warn，不阻断启动或命令。完整语义见 CLI 设计文档。
3. **技能变体不同名**。两份技能使用不同技能名：`control-browser`（baseline）与 `control-browser-compact`（compact），避免发现按路径去重、加载按名称解析时的同名歧义。
4. **按路径门控**。两个变体文件都随官方插件发布并登记为必需种子路径；运行时通过动态技能目录已有的 `fixedDisabledPaths` / `disabledPaths` 机制只禁用非当前 Profile 的 `SKILL.md` 绝对路径（与动态工作流灰度门同一规则）。主会话、`zcode skills` 与 workflow child/actor 子代理使用同一路径推导函数；用户/项目的 `skillOverrides` 禁用仍独立叠加。
5. **baseline 技能文件不动**。`skills/control-browser/SKILL.md` 内容保持现状，既有读取该路径的技能文本断言继续成立；compact 变体是新文件，内容在 Ticket 10 完成最终瘦身，本工单提供可用的最小版本并把安全护栏写入其中。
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
9. **打包与版本**。两个技能变体、`docs/cua.md`、`docs/ax.md`、`docs/playwright.md`、`docs/screenshot.md` 进入官方插件必需种子路径、SEA 打包资产白名单与远端官方插件必需资产清单；`browser-use-plugin` 版本四元组（`package.json`、`.zcode-plugin/plugin.json`、Bootstrap `OFFICIAL_PLUGIN_DEFINITIONS`、SEA `officialSeaPlugins`）由 0.5.3 同步 bump 到 0.6.0，使旧缓存按新版本重新 seed。
10. **不新增其他环境变量**。不修改工具 schema、权限、取消/超时、事件或持久化格式；不暴露 UI 开关。

## 3. 状态所有者

| 状态 | 唯一所有者 | 生命周期 |
| --- | --- | --- |
| Profile 环境变量 | 进程环境 `ZCODE_BROWSER_USE_PROFILE` | 进程级；skill 目录创建时解析，文档在每次 Worker setup 时解析 |
| 技能目录中两个变体的可见性 | Bootstrap `collectBrowserUseProfileDisabledSkillPaths` + skill catalog 的固定禁用路径集合 | 进程级实时目录快照；禁用路径进入目录缓存键 |
| 当前生效的文档 Profile | core `browser-client/documentation.ts` 的活跃值，由 `setupBrowserRuntime({ profile })` 写入 | 每个 Worker/运行时实例一份；每次 setup 覆盖，未传时为 `baseline` |
| 各文档的 Profile 模式 | 插件 `docs/documents.json`（`profiles.compact` 覆盖） | 随插件版本发布；每次读文档时按 Profile 计算 |
| 插件版本 | 四元组事实源 + 测试机械对齐 | 随插件发布 |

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
      → baseline：与旧版相同拼接
      → compact：跳过 mode=lookup 的 overview/workflow/playwright/cua/screenshots/recording/ax，追加按需索引
  → agent.documentation.get("playwright"|"cua"|"screenshots"|"recording"|"ax")
      → 按名称读取对应 Markdown（不受 included/lookup 限制）
```

## 6. 验收场景

| 编号 | 场景 | 断言 |
| --- | --- | --- |
| BUP-01 | 默认环境（未设置） | 技能目录含 `control-browser`、`web-gui-tester`，不含 `control-browser-compact`；baseline 默认 `browser.documentation()` 含 Playwright 正文且与旧行为逐字节一致 |
| BUP-02 | `ZCODE_BROWSER_USE_PROFILE=compact` | 技能目录含 `control-browser-compact`、`web-gui-tester`，不含 `control-browser`；默认文档不含 overview/workflow/Playwright/CUA/截图/录屏/AX 正文，含 `## On-demand documentation` 索引 |
| BUP-03 | 按需读取 | 两个 Profile 下 `agent.documentation.get("overview")`、`"workflow"`、`"playwright"`、`"cua"`、`"screenshots"`、`"recording"`（无 descriptor）、`"ax"` 均可读取正文；缺失名称仍报 not found |
| BUP-04 | 非法值 | `ZCODE_BROWSER_USE_PROFILE=weird` 或 `COMPACT` 回退 baseline；Bootstrap/`zcode skills` 在 logger 可用时记录 warn；`resolveBrowserUseProfile` 返回 `invalidValue` |
| BUP-05 | 空白与大小写 | `"  compact  "` 解析为 compact；空串/纯空白解析为 baseline 且无告警 |
| BUP-06 | workflow child 技能端口 | compact 下 child 只见 `control-browser-compact`；baseline 只见 `control-browser` |
| BUP-07 | 技能变体文件 | `control-browser` 与 `control-browser-compact` frontmatter 名称不同且有效；baseline SKILL.md 内容未变 |
| BUP-08 | 打包与版本 | 两个变体与 `docs/cua.md`、`docs/ax.md`、`docs/playwright.md`、`docs/screenshot.md` 在必需种子路径与 SEA 资产清单中；四元组版本一致为 0.6.0 |
| BUP-09 | 降级与状态隔离 | 显式 `{ profile }` 调用不污染默认活跃 Profile；`setupBrowserRuntime` 不带 profile 重置为 baseline；无效 env 不阻断启动/文档读取 |

## 7. 实施结果

- core `documentation.ts` / `index.ts`：Profile 解析、`profiles.compact` 覆盖、compact 按需索引、无 descriptor 的显式名称查找；插件入口读取环境变量并传 `profile`。
- 插件新增 `skills/control-browser-compact/SKILL.md`、`docs/cua.md`、`docs/ax.md`；`docs/documents.json` 将 `overview`、`workflow`、`playwright` 在 compact 改为 lookup，并登记 `cua` / `ax` lookup。实测相同 IAB descriptor 下 baseline 默认文档 45,113 字节，compact 23,084 字节（不含 API manifest 由 Ticket 10 瘦身的语义部分）。
- Bootstrap 三处技能端口按 Profile 追加固定禁用路径；官方插件定义、SEA 清单、远端资产清单登记新资产并同步 0.6.0。
- 验证记录见 `.scratch/browser-use-ax-fast-path/issues/09-browser-use-profile-switch-and-on-demand-docs.md` 的 Answer 与最终报告。
