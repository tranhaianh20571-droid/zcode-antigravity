# 01 — Antigravity 独立运行时代理优先级、流式下载进度与全阶段主动取消

Status: done

关联 Spec：[docs/specs/antigravity-zero-form-oauth.md](../../specs/antigravity-zero-form-oauth.md)

## 1. 背景与已确认根因

2026-12-23 在 Windows 开发态实测「设置 → 模型服务商 → Antigravity 账号 → 使用 Google 账号登录」时，按钮持续转圈且无法拉起浏览器、也无取消按钮。已通过源码与运行时日志/TCP 连接/内存统计确认根因：

1. **静默直连下载 318 MB 运行时**：`packages/services/src/node.ts` 构造 `AntigravityAccountService` 时未注入带代理的 `fetchImpl`，`downloadManagedAntigravity`（`packages/provider-node/src/antigravity/runtime-discovery.ts`）使用 Node 默认 `globalThis.fetch` 直连 `storage.googleapis.com` 下载 317.98 MB 的 `cli_windows_x64.exe`（忽略 Zeno `httpProxy`、环境变量 `HTTPS_PROXY` 与 Windows 系统代理如 FlClash），且用 `await response.arrayBuffer()` 整包缓存在内存中，每分钟仅拉取数 MB，表现如同卡死。
2. **子进程同样缺少代理注入**：`AntigravityAuthService` 与 `AntigravityAcpProcessManager` 启动 `agy` 子进程时未注入 Zeno 设置的代理或系统代理，桌面快捷方式启动且无 shell 代理变量时后续 OAuth/模型刷新/配额/对话同样无法走代理。
3. **前置阶段无进度反馈且缺少主动取消按钮**：`AntigravityAccountsSection.tsx` 仅在 `loginPrompt !== null` 时渲染「取消」按钮；在 `startPersonalLogin` / `startBusinessLogin` 尚未返回（正在探测/下载运行时或等待 `agy --login` 输出授权链接）期间，UI 只有按钮转圈，没有阶段文案、下载进度或取消入口，后端也未将 `AbortSignal` 透传到下载与子进程启动链路。

## 2. 产品决策与架构边界（严守）

1. **禁止复用第三方私有目录**：绝不探测或引用 `~/.mirasim` 等第三方应用私有目录。Zeno 仅复用用户正式独立安装的 `agy`（`customPathOverride` / `ANTIGRAVITY_CLI_PATH` → 进程与注册表/标准 bin `PATH` → 官方 CLI 默认路径 `%LOCALAPPDATA%\agy\bin\agy.exe` 或 `~/.local/bin/agy`）及 Zeno 托管目录 `<zcodeHome>/v2/antigravity/bin/agy(.exe)`，均无时由 Zeno 独立下载托管。
2. **代理严格优先级（实时解析，不缓存死旧配置）**：
   - 优先级 1：Zeno 内部设置 `AppSettings`（`httpProxy` / `httpProxyNoProxy` / `httpProxyCaCertPath`）；
   - 优先级 2：进程环境变量（`HTTPS_PROXY` / `https_proxy` / `HTTP_PROXY` / `http_proxy` / `ALL_PROXY` / `all_proxy`、`NO_PROXY` / `no_proxy`）；
   - 优先级 3：操作系统系统代理（Windows 异步读注册表 `HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings` 的 `ProxyEnable` / `ProxyServer` / `ProxyOverride`；macOS 异步读 `scutil --proxy`；Linux 沿用环境变量）；
   - 优先级 4：直连。
   - **全链路同源**：同一代理决议同时作用于运行时下载（`undici.ProxyAgent` + `mergeHostApiCaCertificates`）与 `agy` 子进程环境（登录、刷新模型、查配额、CLI ACP 执行）。
3. **依赖与架构约束**：
   - `packages/provider-node` **不得新增 `undici` 依赖**，保持纯 Node 实现（流式写盘、增量 SHA-512、异步系统代理与注册表 PATH 读取、`AbortSignal`、进度回调）；
   - `undici.ProxyAgent` 复用 `packages/services/src/providers/api/nodeApiNetwork.ts` 已有依赖，在 `packages/services` 层构造代理 `fetchImpl` 与子进程代理 env 并注入 `AntigravityAccountService`；
   - 注意 `architecture-policy.yaml` 的模块边界与 `max-file-lines` 限制：优先在已有托管/已豁免文件内收口；若必须拆分新辅助文件且触及 unmanaged 目录，须按 `architecture-governance` 规范处理并通过 `pnpm architecture:check --changed`；
   - 必须使用异步文件与子进程 IO（禁止同步 `execFileSync` / `readFileSync`）；
   - 修改 React 组件或 hooks 后必须复核 Oxlint `react/exhaustive-deps` 与 `react/rules-of-hooks` 诊断，不留新增告警。

## 3. 详细实施清单

### A. `packages/provider-node/src/antigravity/`
1. **`runtime-discovery.ts`**：
   - 扩展 `discoverAntigravityExecutable`：
     - 支持 `ANTIGRAVITY_CLI_PATH` 环境变量覆盖（位于 `customPathOverride` 之后、`PATH` 之前）；
     - 异步补齐系统真实 `PATH`（Windows 异步 `reg query` 读 `HKCU\Environment` 和 `HKLM\...\Environment` 的 `Path`；macOS/Linux 补充 `~/.local/bin`、`/opt/homebrew/bin`、`/usr/local/bin`、`~/bin`）；
     - 检查官方默认安装路径（Windows `%LOCALAPPDATA%\agy\bin\agy.exe`；macOS/Linux `~/.local/bin/agy`）；
     - 严禁扫描 `.mirasim`。
   - 重构 `downloadManagedAntigravity`：
     - 接受 `onProgress?: (progress: AntigravityDownloadProgress) => void`（含 `phase`、`version`、`downloadedBytes`、`totalBytes`）和 `signal?: AbortSignal`；
     - 改用流式读取 `response.body`（`Readable.fromWeb` 或 `getReader()`）逐块写入临时文件 `.agy-download-<uuid>` 并同步 `hash.update(chunk)` 计算 SHA-512，禁止 `response.arrayBuffer()`；
     - 节流回调进度（如每 ~150ms 或每 ~512KB，开始与结束必报）；
     - 任何中止（`AbortError`）或异常时立即关闭流、删除临时文件并向上抛出，禁止残留半截文件。
2. **系统代理读取工具（纯 Node 异步，放在 `packages/provider-node/src/antigravity/` 或 `packages/services/src/providers/api/`）**：
   - 实现 `resolveEffectiveProxyConfig({ configured, env, platform })`：
     - 按 `Zeno configured > env > OS system proxy > direct` 返回 `{ httpProxy?, noProxy?, caCertPath?, source: "settings" | "env" | "system" | "direct" }`；
     - Windows 解析 `ProxyEnable === 1` + `ProxyServer`（兼容 `127.0.0.1:7892`、`http://127.0.0.1:7892`、`http=127.0.0.1:7892;https=127.0.0.1:7892`、`socks=...`）与 `ProxyOverride`（转换 `;` 与 `<local>` 为标准 `NO_PROXY`）；
     - macOS 解析 `scutil --proxy`（优先 `HTTPSEnable` 其次 `HTTPEnable`）；
     - 所有外部命令带短超时（如 1500ms）且失败静默降级，不阻塞登录。
3. **`auth-service.ts`**：
   - `startPersonalLogin` / `startBusinessLogin` 支持可选 `signal?: AbortSignal` 与 `proxyEnv?: Readonly<Record<string, string | undefined>>`（或通过 `baseEnvProvider` / 动态环境解析器获取当前有效代理 env）；
   - 等待 `executablePath` 或等待 `agy --login` 返回 `authorizationUrl` 期间，若 `signal` 触发 abort，立即杀掉子进程、清理状态并抛出明确的中止错误（`AbortError` / `AntigravityLoginAbortedError`）。

### B. `packages/services/src/model-provider/` & `packages/services/src/node.ts` & CLI ACP
1. **`antigravityAccount.ts`**：
   - 新增登录进度事件类型 `AntigravityLoginProgressEvent`：
     - `requestId: string`
     - `authMethod: "oauth-personal" | "oauth-business"`
     - `phase: "resolving_runtime" | "downloading_runtime" | "launching_auth"`
     - `version?: string`
     - `downloadedBytes?: number`
     - `totalBytes?: number | null`
     - `proxySource?: "settings" | "env" | "system" | "direct"`
   - 在 `IAntigravityAccountService` 中新增：
     - `readonly onLoginProgress: Event<AntigravityLoginProgressEvent>;`
     - `startPersonalLogin(profileId?, options?: { displayName?: string; requestId?: string })`
     - `startBusinessLogin(profileId?, options?: { displayName?: string; gcpProject?: string | null; gcpLocation?: string | null; requestId?: string })`
     - `cancelPendingLogin(requestId: string): Promise<void>;`
2. **`antigravityAccountService.ts` & `node.ts`**：
   - 实时解析有效代理（每次需要发网络请求或启动 `agy` 时动态读取 `settingService.get()` → `process.env` → 系统代理）：
     - 构造按需走 `undici.ProxyAgent`（叠加 `caCertPath`）的 `fetchImpl` 传给 `discoverAntigravityExecutable` / `downloadManagedAntigravity`；
     - 构造含 `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY`/`NODE_EXTRA_CA_CERTS` 的子进程环境传给 `AntigravityAuthService`（登录）、模型探测与配额探测；
   - `createAntigravityAccountRpcService` 使用 `@zcode/rpc` 的 `Emitter<AntigravityLoginProgressEvent>` 暴露 `onLoginProgress`，并用 `pendingStarts: Map<string, AbortController>` 管理每次前置准备：
     - 收到 `cancelPendingLogin(requestId)` 时调用 `controller.abort()` 并移除；
     - 若前置准备被取消，`#executablePromise` 必须清空（禁止缓存已取消的 rejected promise 导致后续登录永久失败）。
3. **CLI ACP 侧代理透传（`apps/zcode-cli/packages/adapters/src/antigravity/acp-process-manager.ts` 等）**：
   - 确保 `AntigravityAcpProcessManager` 在 `baseEnv` 未显式设置代理变量时，同样能复用共享的系统代理决议，将系统代理注入对话期 `agy acp` 子进程，并复用增强后的 `discoverAntigravityExecutable`。

### C. `packages/ui/src/settings/` & 10 语言 i18n
1. **`ModelProviderSection.tsx` & `AntigravityAccountsSection.tsx`**：
   - 在 `AntigravityAccountsUiService` 透传 `onLoginProgress` 与 `cancelPendingLogin`；
   - 点击「使用 Google 账号登录」或企业 SSO 时：
     - 生成本地 `requestId`，立刻进入 `pendingLogin` 状态并展示准备卡片；
     - 卡片中实时显示阶段文案（检测运行时 / 正在下载 Antigravity CLI `xx.x / yyy.y MB (zz%)` + 进度条 / 正在拉起授权）与**「取消」按钮**；
     - 点击「取消」调用 `cancelPendingLogin(requestId)`，本地立刻退出 `pendingLogin` 状态；如果正在等待的 `startPersonalLogin` / `startBusinessLogin` 因本次主动取消而 reject，静默收尾不显示红色错误条；
     - 组件卸载时如仍有进行中的 `pendingLogin`，自动触发清理与取消订阅。
2. **i18n（全部 10 个 locale 文件 `packages/ui/src/i18n/locales/*.ts`）**：
   - 补齐新增阶段与进度文案 key（`resolvingRuntime`、`downloadingRuntime`、`downloadingRuntimeIndeterminate`、`launchingAuth`、`cancelling` 等），保证 10 种语言 key 对齐。

## 4. 验证要求（严禁运行慢速 E2E）

- **不要运行 Desktop E2E / Playwright / WDIO 测试**（太慢，本次明确跳过）。
- 必须补充并运行聚焦单测（Vitest / Node test）：
  1. 代理优先级解析单测：覆盖 Zeno `httpProxy` > 环境变量 > Windows `Internet Settings` / macOS `scutil` > 直连，含 Windows `ProxyServer` 多格式与 `ProxyOverride` 转换；
  2. `discoverAntigravityExecutable` 与 `downloadManagedAntigravity` 单测：覆盖官方默认目录、`ANTIGRAVITY_CLI_PATH`、确认不扫描 `.mirasim`、流式写盘 + SHA-512 校验 + 进度回调 + `AbortSignal` 中止后自动清理 `.agy-download-*` 临时文件；
  3. `AntigravityAuthService` / `createAntigravityAccountRpcService` 单测：覆盖前置阶段 `cancelPendingLogin(requestId)` 中止下载/杀子进程且不污染后续重试；
  4. `apps/zcode-cli/packages/adapters/tests/antigravity-runtime-auth.test.ts` 回归通过。
- 必须运行静态门禁并全部通过：
  - `pnpm typecheck`
  - `pnpm --filter "./apps/zcode-cli/packages/*" typecheck`
  - `pnpm lint`（重点复核 `AntigravityAccountsSection.tsx` 与 `ModelProviderSection.tsx` 的 `react-hooks` 诊断，无新增告警）
  - `pnpm architecture:check --changed`
