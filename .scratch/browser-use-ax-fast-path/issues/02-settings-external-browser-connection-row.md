# 02: 设置页常驻外部浏览器连接行

**What to build:** 默认浏览器保持「内置浏览器」时，用户仍能在设置页看到外部 Chrome / Edge 的连接状态与安装入口，从而可以在不切换默认浏览器的前提下把外部浏览器接上。默认浏览器语义不变。

**Blocked by:** None（can start immediately）

**Status:** resolved

## Answer

实现：默认浏览器选 `iab` 时渲染 `ExternalBrowserConnectionRow`（合并 Chrome / Edge 状态），选外部浏览器时仍渲染原有按浏览器连接行；两种行互斥，共用 `useChromeExtensionBridgeStatus` 一份订阅（挂载读一次 + Main 推送）。未连接时按 Chrome、Edge 各给安装步骤（扩展页链接 test id 按浏览器区分）、扩展目录与「打开扩展文件夹」；已连接时只显示绿标并用「 · 」列出已连接浏览器全名；`listening=false` 时显示端口不可用。默认浏览器语义不变（不写 `browserUseDefaultBrowser`）。10 个语言包各补 3 个文案键。

验证（2026-12-19，Windows 11，Electron 44.7.0）：
- 桌面 E2E BU-E2E-029 通过（1 passing 35.8s，`EXIT=0`，run `desktop-e2e-20261219-105233-909`）。覆盖：默认内置时常驻行存在 → 选 Chrome / Edge 显示按浏览器行并落盘 → 重载后保留 → 改回内置后换成常驻行且未连接态有 2 个扩展页链接、目录与打开按钮 → Main 推送「已连接」后只显示绿标与 `Google Chrome · Microsoft Edge`、无安装步骤 → 推回「未连接」恢复。
- `pnpm typecheck`（EXIT=0）、`pnpm lint`（EXIT=0，0 error，改动文件无诊断）、React Hooks 专项扫描（`react/exhaustive-deps` + `react/rules-of-hooks`，改动组件 0 诊断）、`pnpm --filter @zcode/desktop typecheck:e2e`（EXIT=0）、`pnpm architecture:check --changed`（violations 0）通过。
- 未验证项：手机 Web 不渲染该区块（`BrowserSettingsSection` 用 `isDesktop` 门控，与既有默认浏览器行一致），故无手机布局需验证；深浅主题与多语言长度的视觉截图未人工检查。
- 环境备注：本机 SDK 10.0.26100.0 缺 `specstrings_strict.h` 导致原生编译失败、E2E shell 继承 `ELECTRON_RUN_AS_NODE=1` 导致 Electron 启动即崩、manual-review 用例需显式 replay；均与本改动无关，已分别绕过（复用主检出产物 / `env -u` / `E2E_PROVIDER_HTTP_MODE=replay`）。

- [x] 默认浏览器选内置浏览器时，卡片底部常驻外部浏览器连接状态行
- [x] 复用既有连接状态机：已连接、未连接、本机端口不可用
- [x] 未连接时可展开安装步骤、扩展目录与打开入口
- [ ] 桌面与手机 Web 布局、深浅主题与多语言长度下可用，遵守 DESIGN 规范（E2E 已覆盖 DOM 与文案；视觉截图未人工检查）
- [x] 组件改动后 React hooks 检查通过（依赖与调用位置复核）
- [x] 对应设置页规格章节已先行更新，并有浏览器验收证据
