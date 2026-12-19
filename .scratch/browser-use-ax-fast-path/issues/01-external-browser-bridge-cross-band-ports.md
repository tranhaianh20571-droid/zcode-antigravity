# 01: External Browser Bridge 跨端口段加固

**What to build:** 用户在 Windows + WSL2 mirrored 环境下启动 ZCode 时，External Browser Bridge 能拿到监听端口并被已安装的扩展连上；当所有候选端口都被占用时，日志与设置页状态能给出具体原因，而不是静默失败。已安装扩展的既有连接方式保持可用。

**Blocked by:** None（can start immediately）

**Status:** resolved

## Answer

实现：`CHROME_EXTENSION_BRIDGE_PRIMARY_PORTS`（47821–47824，保留在前）与 `CHROME_EXTENSION_BRIDGE_FALLBACK_PORTS`（37821、37822、57821、57822）合并为 `CHROME_EXTENSION_BRIDGE_PORTS`；扩展 `service-worker.js` 同步同一份列表，manifest 版本 0.1.3 → 0.1.4；桥接绑定失败逐端口记 `debug`（带错误码），全部失败时 `warn` 汇总 `端口:错误码`。

验证（2026-12-19，Windows 11，本机 WSL2 mirrored 仍占用 47821–47824）：
- `pnpm --filter @zcode/desktop test:chrome-extension-bridge-smoke -- --channel=msedge`：EXIT=0。桥落在 37821，Edge 159 加载扩展 0.1.4 连上并跑完全部命令；第 10 步占住原始段后第二个桥实例落在 37822，扩展仍连上（`cross-band fallback {"port":37822}`）。
- 日志路径单独实测：原始段被占时逐端口 `debug port unavailable port=47821 code=EADDRINUSE`；候选全占时 `warn no free bridge port attempted=47821:EADDRINUSE,47822:EADDRINUSE`。
- `pnpm typecheck`、`pnpm lint`（0 error，改动文件无诊断）、`pnpm architecture:check --changed`（violations 0）通过。
- 环境备注：验收脚本依赖的 `sharp` 不在本 fork 的 lockfile 里，Playwright chromium 未安装；本次用本机插件缓存的 sharp 与 `--channel=msedge` 完成验收。

- [x] 候选端口列表跨多个 4,096 端口段，原始端口段保留在前以兼容已安装扩展
- [x] 桌面协议模块与扩展 service worker 使用同一份端口列表
- [x] 绑定失败时记录具体错误码与端口，不再静默吞掉原因
- [x] 扩展桥真实浏览器验收覆盖：只有非原始端口段可用时，扩展仍能连上并执行命令
- [x] 升级后既有扩展安装无需重新安装即可继续连接
- [x] 对应 browser-use 规格的端口与验收章节已先行更新
