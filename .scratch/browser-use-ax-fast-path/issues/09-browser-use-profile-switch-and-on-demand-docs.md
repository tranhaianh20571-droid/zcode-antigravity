# 09: Browser Use Profile 开关与文档按需加载

**What to build:** 用一个开关在 baseline 与 compact 两种 Browser Use Profile 之间切换模型看到的技能变体，并把 Playwright、CUA、截图、录屏与 AX 文档改为按需加载；默认仍是 baseline，现有行为零变化。

**Blocked by:** 03 AX 状态读取端到端贯通、08 REPL 预注入浏览器客户端（免 bootstrap）

**Status:** resolved

- [x] 开关在 CLI 设计文档中定义用途、优先级、错误行为与测试覆盖
- [x] 开关能切换技能变体；变体之间不存在同名歧义（不同名称或按路径门控）
- [x] 两个变体都登记进官方插件必需种子路径与打包资产白名单，插件版本四元组保持一致
- [x] Playwright、CUA、截图、录屏与 AX 文档改为按需加载，不再整包进入上下文
- [x] 未识别的取值有明确处理（回退或报错，与设计文档一致）
- [x] 默认 Profile 仍是 baseline，baseline 行为零变化
- [x] 技能文本断言重新限定到 baseline 文件，CLI 包内既有测试通过

## Answer

### 实现（2026-12-19）

- **开关**：`ZCODE_BROWSER_USE_PROFILE=baseline|compact`，默认 `baseline`；去首尾空白后精确匹配、区分大小写；未设置/空串/纯空白为 `baseline`，其他非空值回退 `baseline`，Bootstrap 与 `zcode skills` 在 logger 可用时记录 `Invalid browser use profile; falling back to baseline`（带变量名与原始值），文档 Worker 侧只按同一解析函数回退、不另开日志通道。唯一解析函数 `resolveBrowserUseProfile` 位于 `@zcode/core/browser-client`（`documentation.ts`，经 `index.ts` 导出），core 不直接读取 `process.env`；环境变量读取只在插件入口与 Bootstrap/CLI 入口层。设计文档：`apps/zcode-cli/docs/design/v2/browser-use-profile.md`；规格：`docs/browser-use/2026-12-19-browser-use-profile-spec.md`；`tool/00-tool-change-chain.md` 与 `2026-07-07-browser-client-lib-spec.md` 已同步。
- **技能变体与按路径门控**：新增 `skills/control-browser-compact/SKILL.md`（`name: control-browser-compact`，有效 frontmatter、预加载说明、按需文档入口与安全护栏；最终瘦身留给 Ticket 10）；baseline `skills/control-browser/SKILL.md` 未改动，既有技能文本断言继续读取 baseline 路径并通过。两个变体不同名，并复用动态技能目录的 `fixedDisabledPaths` / `disabledPaths` 按路径门控：`baseline` 剔除 `skills/control-browser-compact/SKILL.md`，`compact` 剔除 `skills/control-browser/SKILL.md`；`web-gui-tester` 两 Profile 都保留。路径推导统一在 `collectBrowserUseProfileDisabledSkillPaths`（只处理 `pluginId === browser-use@zcode-plugins-official` 的插件技能根），应用于主会话 `createAppSkillPort`、`zcode skills`（`createSkillDiscovery`）与 workflow child/actor 子代理（`createWorkflowChildSkillPort`）；用户/项目的 `skillOverrides` 仍独立叠加。
- **文档按需加载**：`docs/documents.json` 增加 `profiles.compact` 覆盖（`mode` / `description`）。compact 下 `overview`、`workflow`、`playwright` 从 included 改为 lookup（overview/workflow 同样固化 baseline 仪式化轮次要求），`screenshots`、`recording` 原本就是 lookup；新增 `docs/cua.md`（名称 `cua`，`tab.cua` / `tab.dom_cua` 逃生舱）与 `docs/ax.md`（名称 `ax`，AX Fast Path state/动作/安全）两个 lookup 文档。`loadBrowserDocumentation` 支持可选 `{ profile }`，未传用 `setupBrowserRuntime({ profile })` 写入的活跃 Profile（默认 baseline）；compact 跳过 lookup 正文并在末尾追加 `## On-demand documentation` 短索引（名称 + 一行说明 + `agent.documentation.get("<name>")` 用法）。`agent.documentation.get(name)` 不受 included/lookup 限制；无 descriptor 的显式名称读取不再被需要 backend 的 `when` 门控挡住（`recording` 等可读），有 descriptor 的 `browser.documentation()` 仍按能力门控。baseline 输出逐字节保持原逻辑（默认文档不含 lookup 正文与索引）；实测同一 IAB descriptor 下 baseline 45,113 字节、compact 23,084 字节（API manifest 语义瘦身由 Ticket 10 完成）。
- **文档 Profile 接线**：插件入口 `browser-use-plugin/src/browser-client.ts` 在每次 `setupBrowserRuntime` 从进程环境读取 `ZCODE_BROWSER_USE_PROFILE`，经 `resolveBrowserUseProfile` 传入 core；core `setupBrowserRuntime` 调到 `setActiveBrowserUseProfile`（每次 setup 覆盖，未传重置 baseline）。node-repl-host 未改动：node_repl MCP 子进程经现有 `buildMcpStdioEnv` 继承该变量（不在 `sanitizeZCodeRuntimeEnv` 剔除清单），Worker 继承进程 env，预注入行为保持原样。
- **打包与版本**：两个技能变体与 `docs/ax.md`、`docs/cua.md`、`docs/playwright.md`、`docs/screenshot.md` 加入 `OFFICIAL_BROWSER_USE_REQUIRED_SEED_PATHS`、SEA `browserUseRequiredRuntimePaths` 与 `packages/server/src/remote/zcodeAgentOfficialPluginAssets.ts` 远端必需清单。`browser-use-plugin` 版本四元组 `package.json`、`.zcode-plugin/plugin.json`、Bootstrap `OFFICIAL_PLUGIN_DEFINITIONS`、SEA `officialSeaPlugins` 同步 0.5.3 → 0.6.0；插件 skill 计数测试更新为 3（两个变体 + web-gui-tester，运行时仍按 Profile 只暴露一个变体），`bundled-plugins-resilience.test.ts` 改为从官方 definition 读取版本；README、SEA 测试与 fixture 同步。未修改 `api.json`、`facade.ts`、`manifest.ts`、`browser-manifest.test.ts`、`browser-client.test.ts`、headless e2e 与 Ticket 05 文件。

### 变更文件

- 新文档：`apps/zcode-cli/docs/design/v2/browser-use-profile.md`、`docs/browser-use/2026-12-19-browser-use-profile-spec.md`
- 插件：`apps/zcode-cli/packages/browser-use-plugin/skills/control-browser-compact/SKILL.md`、`docs/cua.md`、`docs/ax.md`、`docs/documents.json`、`src/browser-client.ts`、`package.json`、`.zcode-plugin/plugin.json`、`README.md`
- core：`apps/zcode-cli/packages/core/src/browser-client/documentation.ts`、`index.ts`；新增测试 `apps/zcode-cli/packages/core/tests/browser-use-profile.test.ts`
- bootstrap：`apps/zcode-cli/packages/bootstrap/src/app/dynamic-skill-catalog.ts`、`official-plugin-definitions.ts`、`script-workflow-child-runtime.ts`、`skills.ts`；测试 `tests/browser-use-profile.test.ts`（新）、`tests/plugins.test.ts`、`tests/bundled-plugins-resilience.test.ts`
- SEA/资产/文档：`apps/zcode-cli/packages/cli/scripts/sea-official-plugin-assets.mjs`、`cli/tests/build-sea.test.mjs`、`packages/server/src/remote/zcodeAgentOfficialPluginAssets.ts`、`apps/zcode-cli/docs/design/v2/tool/00-tool-change-chain.md`、`docs/browser-use/2026-07-07-browser-client-lib-spec.md`
- 新增插件测试：`apps/zcode-cli/packages/browser-use-plugin/test/browser-use-profile.test.ts`

### 验证

实际执行（Windows 11，Node v24.19.0；按要求不跑根全量 typecheck/lint）：

- `pnpm --filter @zcode/core build`：通过。
- `pnpm --filter @zcode/core exec vitest run tests/browser-use-profile.test.ts tests/browser-manifest.test.ts`：**2 files / 25 tests passed**（含 baseline 默认文档与 Playwright/CUA/AX 按需读取、非法值回退、setup 切换、baseline 技能文本断言）。
- `pnpm --filter @zcode/bootstrap exec vitest run tests/browser-use-profile.test.ts --testTimeout=60000`：**7 tests passed**（技能变体路径门控、真实 `listZCodeSkills` baseline/compact/非法值回退与 warn、workflow child 端口、两个技能文件有效且不同名、必需种子路径）。
- `pnpm --filter @zcode/bootstrap exec vitest run tests/plugins.test.ts -t "incomplete Browser Use|default-enables skill-creator|official plugin" --testTimeout=60000`：**3 passed**；完整 `plugins.test.ts` 中 **55 passed / 4 failed**，4 个失败均为本机既有环境问题（Windows 上 chmod 可执行位、`join()` 反斜杠与固定 `/` 断言、secret 选项文件读取），与本改动无关。
- `pnpm --filter @zcode/bootstrap exec vitest run tests/visualize-skill-gate.test.ts`：**17 passed / 1 skipped**；`tests/script-workflow-child-runtime.test.ts` 在同批运行中通过；`tests/bundled-plugins-resilience.test.ts -t "degrades an incomplete seed source|keeps session bootstrap alive|browser-use"`：**2 passed**。
- `pnpm --filter @zcode/bootstrap exec vitest run tests/skills.test.ts --testTimeout=60000`：**3 passed / 1 failed**，失败原因是本机用户目录存在 `~/.agents/skills/pdf/SKILL.md`，与插件 `pdf` 同名（既有环境夹具假设干净 HOME），与本改动无关。
- `pnpm --filter @zcode/browser-use-plugin build`：通过；`scripts/browser-client.mjs` 85,361 字节（≤150,000）。`vitest run test/browser-use-profile.test.ts`：**1 passed**；`test/bundle-boundary.test.ts test/subagent-browser-boundary.test.ts`：**2 passed**。
- `node --test packages/cli/tests/sea-official-plugin-assets.test.mjs`：**3 passed**。`node --disable-warning=DEP0205 --import tsx --test --test-name-pattern="Browser Use|official plugin assets|skill-only official plugins|SEA official plugin versions" tests/build-sea.test.mjs`：**5 passed / 1 failed**；失败为既有 `android-emulator` 版本断言（测试仍写 0.1.2，仓库 definition/SEA 为 0.1.3），发生在新 browser-use 断言之前；另用真实 `collectSeaOfficialPluginAssets` 核验 browser-use manifest 版本 `0.6.0` 且 `docs/ax.md`、`docs/cua.md`、`docs/playwright.md`、`docs/recording.md`、`docs/screenshot.md`、两个技能变体与 `scripts/browser-client.mjs` 均在清单与资产中（26 files，全部 true）。
- `pnpm --filter @zcode/bootstrap exec tsc --noEmit`、`pnpm --filter @zcode/server exec tsc --noEmit`：均通过（无输出）。`packages/server` vitest 因该包配置的 projects 相对路径错误无法从包目录启动，未执行该包测试（仅改动常量清单，类型检查通过）。
- 变更 TS 文件 oxlint（各包目录内 `oxlint --no-ignore`）：**0 warnings / 0 errors**；`pnpm architecture:check --changed`：**architecture: OK, violations: 0, new: 0**。
- 既有 `core/tests/node-repl-browser-injection.test.ts` 在本机失败（`new URL(...).pathname` 返回 `/C:/...`，`existsSync` 为 false），为既有 Windows 测试路径问题，非本改动；`core/tests/browser-client.test.ts` 当前失败 1 例（`tab.ax.click()/type()` 断言），来自并发 Ticket 05 未完成的 working tree 改动，本改动未触碰该文件与 facade。

### 遗留 / 未验证

- compact 技能正文目前是可用最小版本（预加载、按需文档、AX/Playwright/CUA 入口与安全护栏），最终瘦身与 API manifest 语义切换由 Ticket 10 完成。
- 真实 Desktop App / 打包 SEA 启动级 smoke 未执行（只验证资产清单、构建与定向测试）；根全量 `pnpm typecheck` / `pnpm lint` 按并发约束未运行。
