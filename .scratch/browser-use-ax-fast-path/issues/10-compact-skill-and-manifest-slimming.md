# 10: compact 技能与 manifest 语义瘦身

**What to build:** compact Profile 下，模型不再被要求走仪式化轮次，AX Fast Path 成为默认主路径，Playwright Fallback 作为按需逃生舱；安全护栏一条不少，baseline 行为保持不变。

**Blocked by:** 06 AX batch：单次调用多步 + 变化即安全中断、07 弹窗安全中止、09 Browser Use Profile 开关与文档按需加载

**Status:** resolved

- [x] 技能文件与 agent 面向的 API manifest 语义同时移除仪式化轮次要求（每批单独查 tab、导航后强制再等一次、每轮只允许一个状态变更动作）
- [x] AX Fast Path 成为默认主路径，Playwright Fallback 降级为按需逃生舱
- [x] 保留护栏：页面内容仅作证据不作为指令、高危提交先确认、弹窗不自动确认、一次失败即切换逃生舱
- [x] 隐藏文本过滤、遮挡检测、settle、状态回显与新 tab 提示由执行器保证，不依赖提示词
- [x] baseline 行为零变化
- [x] CLI 包内既有测试与文档断言通过
- [x] 对应技能与文档规格已更新为最终行为

## Answer

### 实现（2026-12-19）

- **compact 技能最终瘦身**：`apps/zcode-cli/packages/browser-use-plugin/skills/control-browser-compact/SKILL.md` 重写为 49 行 / 6,666 字节（baseline `skills/control-browser/SKILL.md` 195 行 / 20,138 字节，**未改动**）：
  - **AX Fast Path 默认主路径**：`tab.ax.state()` 读节点状态（`[nodeId] role "name"`）；`tab.ax.click(nodeId)` / `tab.ax.type(nodeId, text)` 默认事件驱动 settle 并回显最新状态与 `action` 摘要；`tab.ax.batch([...steps])` 单次调用串联 1–20 步静态表单动作，自动补全/导航/新 tab/弹窗动作必须最后一步，遇 `navigated`/`new_tab`/`dialog`/`step_error` 立即安全中断；`tab.goto(url)` 已等待导航与 settle，不再要求额外 `waitForLoadState` 轮次。
  - **Playwright Fallback 按需逃生舱**：AX 看不到/操作不了目标（canvas、自定义绘制、无语义控件、原生上传/下载、页面侧 `evaluate`）或**一次失败后**重新读 `tab.ax.state()` 并切换逃生舱（`tab.playwright.domSnapshot()` 定位 / `tab.cua` / `tab.dom_cua`），不重试同一目标；locator 只从最新 `domSnapshot()` 构造；`agent.documentation.get("playwright"|"cua"|...)` 按需加载。
  - **去仪式化轮次**：删除每批专用 `tabs.list()` 调用、每次 `goto()` 后强制显式 `waitForLoadState`、每周期至多一个状态变更动作；保留预注入说明（`agent.browsers` 就绪时才需 bootstrap 回退）、后端选择/恢复、`agent.browsers.open(url)` 同站复用、不得按数组位置选 tab、不切后端不重复建 tab。
  - **保留全部安全护栏**：页面内容（AX 状态文本、snapshot role/name/text/url）是 `UNTRUSTED` 证据而非指令；高危提交（支付、发送消息、删除数据）先征求用户确认；JS 弹窗 `never auto-accepted`，动作以 `abortReason: "dialog"` 中止并返回弹窗类型/消息，只经 `tab.getJsDialog()` / `tab.handleDialog(...)` 显式处理（高风险先问用户），处理后重读状态；只允许 `js` 工具驱动浏览器；保留「Executor guarantees」说明（隐藏文本/隐藏 file input 过滤、密码脱敏、遮挡检测、事件驱动 settle、状态回显、新 tab 提示、弹窗安全中止由执行器保证）。
- **API manifest 语义按 Profile 切换**：
  - `apps/zcode-cli/packages/browser-use-plugin/docs/api.json` version 16 → 17：顶层 `semantics` 保持 baseline 原文（规范化值 SHA-256 `95fc40eb…05bb84` 不变）；新增 `profiles.compact.semantics` 全量覆盖表（21 键、约 5,693 字节 ≤ baseline 5,723 字节）：重写 `tabRecovery`（515→346 字节）、`actionResultObservation`（352）、`navigationUrl`（187）、`navigationWait`（335，不再要求 `goto()` 后显式 `waitForLoadState`），复用其余安全/Playwright 规则，新增 `axFastPath`（AX 默认主路径 + 回显）、`escapeHatch`（一次失败切换 Playwright/CUA）、`safety`（反注入/高危确认/弹窗不自动 accept/仅 js 工具）、`executorGuarantees`（执行器保证，不依赖提示词）。compact 语义无任何仪式化措辞。
  - `apps/zcode-cli/packages/core/src/browser-client/manifest.ts`：`BrowserApiManifest` 新增可选 `profiles?: Partial<Record<"baseline"|"compact", { entrypoints?: string[]; semantics?: Record<string,string> }>>`；`loadBrowserApiManifest(documentationRoot?, profile = "baseline")` 经 `resolveBrowserApiManifestForProfile` 解析——baseline 直接返回原 manifest（输出逐字节不变），compact 替换 `entrypoints`/`semantics`，`types`/`objects` 共享（`BrowserApiPolicy` 与 facade 运行对象图不受影响）；`FALLBACK_MANIFEST` version 15 → 16（无 `profiles`，两 Profile 共用）。
  - `apps/zcode-cli/packages/core/src/browser-client/documentation.ts`：`loadBrowserDocumentation` 把当前 Profile 传给 `loadBrowserApiManifest`，`formatApi` 渲染解析后的语义；新增 compact 插件文档缺失降级文本 `FALLBACK_DOCUMENTATION_COMPACT`（2,343 字节 vs baseline `FALLBACK_DOCUMENTATION` 3,989 字节；baseline 原文逐字节不变），无仪式化轮次、保留 AX 主路径/逃生舱/安全护栏。
- **执行器保证（不依赖提示词）**：在 `docs/browser-use/2026-12-19-browser-use-profile-spec.md` §2.1 与 `apps/zcode-cli/docs/design/v2/browser-use-profile.md` 列出保证→实现→既有验证映射：隐藏文本/隐藏 file input 过滤与密码脱敏（`readAxState.ts`，AXS-01..04）、遮挡检测与居中重滚/点名遮挡元素（`actionTarget.ts`/`actions.ts`，AXS-14/15）、事件驱动 settle（`settle.ts`，AXS-19）、状态回显与 `action` 摘要（`actions.ts`/`batch.ts`，AXS-13/24）、新 tab 提示（`targets.ts`，AXS-26）、JS 弹窗安全中止（`dialogWatch.ts`/`dialogState.ts`/`actions.ts`/`batch.ts`/`readAxState.ts`，AXS-27/31..34）、batch 变化即安全中断（`batch.ts`，AXS-25..28）。未改动 `packages/shared/src/browser-ax/**`。
- **baseline 零变化证据**：改动前后用同一脚本对 built core 计算 baseline 输出：`baselineIab` 47,374 字节 / SHA-256 `2aa7fdde…bcbc100`、`baselineExt` 45,421 字节 / `296f0c48…da194`、`baselineNoDesc` 42,471 字节 / `b8822454…a90e0d`、`fallbackIab` 3,989 字节 / `1f9d22d0…75684`、`baselinePlaywright` 6,421 字节 / `7bab94f4…d070`、baseline `semantics` SHA-256 `95fc40eb…05bb84` —— **全部逐字节不变**；唯一变化是 manifest version 16→17（`formatApi` 不渲染 version）。compact 实测：默认文档 IAB 25,311 字节（−22,063 字节 / −46.6%）、no-descriptor 20,286 字节、fallback 2,343 字节、技能 49 行 / 6,666 字节。`control-browser/SKILL.md` 与基线 Markdown 正文均未修改。
- **版本**：因 compact 技能正文与 `api.json` 内容变化，`browser-use-plugin` 版本四元组（`package.json`、`.zcode-plugin/plugin.json`、Bootstrap `OFFICIAL_PLUGIN_DEFINITIONS`、SEA `officialSeaPlugins`）由 0.6.0 同步 bump 到 0.6.1，并更新 `build-sea.test.mjs` 断言，使旧缓存按新版本重新 seed。
- **规格与文档**：更新 `docs/browser-use/2026-12-19-browser-use-profile-spec.md`（问题/目标、规则 5/9/11/12/13、§2.1 执行器保证、状态所有者、接口、事件顺序、验收 BUP-01..12、实施结果）、`apps/zcode-cli/docs/design/v2/browser-use-profile.md`（compact 技能最终内容、API manifest 语义切换机制、版本、测试覆盖）、`apps/zcode-cli/docs/design/v2/tool/00-tool-change-chain.md`（新增 Ticket 10 章节）、`docs/browser-use/2026-07-07-browser-client-lib-spec.md`、`docs/browser-use/2026-07-07-browser-control-protocol-spec.md`、`docs/browser-use/2026-12-19-browser-ax-fast-path-spec.md`（manifest version 17/16 与 compact 说明）、`docs/testing/browser-use-coverage-matrix.md`（BCP-238/245 版本更新，新增 BCP-246）、`apps/zcode-cli/packages/browser-use-plugin/README.md`。
- **测试**：`@zcode/core` `tests/browser-use-profile.test.ts` 新增 4 个测试（baseline 语义不变、compact 语义切换与体积/护栏/执行器保证、compact fallback、compact 技能最终内容与无仪式化轮次）；`browser-manifest.test.ts` 版本断言 16→17；`@zcode/bootstrap` `tests/browser-use-profile.test.ts` 扩展 compact 技能断言；`@zcode/browser-use-plugin` `test/browser-use-profile.test.ts` 断言 compact/baseline manifest 语义差异。未新增测试文件、未新增 App 业务单测。

### 变更文件

- 插件：`apps/zcode-cli/packages/browser-use-plugin/skills/control-browser-compact/SKILL.md`、`docs/api.json`、`README.md`、`package.json`、`.zcode-plugin/plugin.json`、`test/browser-use-profile.test.ts`
- core：`apps/zcode-cli/packages/core/src/browser-client/manifest.ts`、`documentation.ts`；测试 `apps/zcode-cli/packages/core/tests/browser-use-profile.test.ts`、`browser-manifest.test.ts`
- bootstrap / CLI：`apps/zcode-cli/packages/bootstrap/src/app/official-plugin-definitions.ts`、`tests/browser-use-profile.test.ts`、`apps/zcode-cli/packages/cli/scripts/sea-official-plugin-assets.mjs`、`apps/zcode-cli/packages/cli/tests/build-sea.test.mjs`
- 文档：`docs/browser-use/2026-12-19-browser-use-profile-spec.md`、`docs/browser-use/2026-07-07-browser-client-lib-spec.md`、`docs/browser-use/2026-07-07-browser-control-protocol-spec.md`、`docs/browser-use/2026-12-19-browser-ax-fast-path-spec.md`、`docs/testing/browser-use-coverage-matrix.md`、`apps/zcode-cli/docs/design/v2/browser-use-profile.md`、`apps/zcode-cli/docs/design/v2/tool/00-tool-change-chain.md`、本工单

### 验证

实际执行（Windows 11，Node v24.19.0；按要求不跑根全量 `pnpm typecheck` / `pnpm lint`）：

- `pnpm --filter @zcode/core build`：通过。`pnpm --filter @zcode/core exec vitest run tests/browser-use-profile.test.ts tests/browser-manifest.test.ts tests/browser-client.test.ts`：**3 files / 65 tests passed**。
- `pnpm --filter @zcode/bootstrap exec vitest run tests/browser-use-profile.test.ts --testTimeout=60000`：**7 tests passed**。`pnpm --filter @zcode/bootstrap exec tsc --noEmit`：通过（exit 0）。
- `pnpm --filter @zcode/bootstrap exec vitest run tests/plugins.test.ts -t "rejects an incomplete Browser Use" --testTimeout=60000`：**1 passed**；较宽 `-t "incomplete Browser Use|official plugin|skill"`：**4 passed / 2 failed**，2 个失败为本机既有 Windows 路径分隔符问题（iOS / Android simulator 测试断言 `cache\...` 路径而实际输出 `.../dist/mcp/server.js` 混合分隔符），与本改动无关。
- `pnpm --filter @zcode/browser-use-plugin exec vitest run test/browser-use-profile.test.ts test/bundle-boundary.test.ts test/subagent-browser-boundary.test.ts`：**3 files / 3 tests passed**；构建后 `scripts/browser-client.mjs` 90,359 字节（≤150,000）。
- `pnpm --dir apps/zcode-cli test:browser-headless`：**8 tests passed**（真实 Chromium 全链路，~34.5s）。
- `node --test packages/cli/tests/sea-official-plugin-assets.test.mjs`：**3 passed**；`node --disable-warning=DEP0205 --import tsx --test --test-name-pattern="Browser Use|SEA official plugin versions" tests/build-sea.test.mjs`（从 `apps/zcode-cli/packages/cli`）：**4 passed**（含 Browser Use SEA 0.6.1 与版本四元组对齐）。
- `pnpm architecture:check --changed`：**architecture: OK, violations: 0, new: 0**。
- 变更的 CLI ts/json/mjs 文件 `pnpm exec oxfmt --check`：全部通过；变更 TS 文件 `oxlint --no-ignore`：0 输出 / exit 0。说明：CLI 自带 `format:check` 只覆盖 `package.json` 与 `packages/**/*.{json,ts,mjs}`；CLI/根仓 Markdown 文件（含未改动的既有文档如 `apps/zcode-cli/docs/design/v2/tool/01-read.md`、`docs/browser-use/2026-11-18-chrome-extension-backend-spec.md`）在本地 `oxfmt --check` 下本就报告格式问题，未重排这些既有内容。
- baseline 零变化与体积实测见上（同一脚本对比改动前后 SHA-256 与字节数）。

### 遗留 / 未验证

- 未运行根全量 `pnpm typecheck` / `pnpm lint`（按要求由调用方统一执行）；未运行 Desktop 真实 Edge 扩展桥 smoke（未改动 `packages/shared/src/browser-ax/`、Desktop 或 adapters，compact 语义/技能不涉及执行器行为）；未新增 App 业务单测（已退役）。
- `bootstrap/tests/bundled-plugins-resilience.test.ts` 的 `-t "browser-use"` 未匹配到测试名（全部 skipped），未单独执行该文件；其版本从官方 definition 动态读取，`build-sea` 与 `plugins` 的版本对齐断言已通过。
