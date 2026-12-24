# Antigravity 账号零前置表单授权与残留清理 Spec

## 1. 背景与目标

当前 Antigravity 多账号面板（`packages/ui/src/settings/model-provider-section/AntigravityAccountsSection.tsx`）要求用户在登录前手动填写内部主键 `profileId`（如 `account-a`）与显示名称，交互门槛高且暴露了底层隔离实现细节；另外个人 OAuth 未提供「复制授权链接」入口，企业 SSO 额外要求手动点「完成登录」，且账号登出后未清理该账号对应的 profile 目录残留。

本 Spec 明确新的最小输入授权交互、状态所有权、服务契约与清理边界。

## 2. 产品规则

1. **零向导、零前置表单的个人 Google 登录（主入口）**
   - 不引入多步添加向导；无论添加第 1 个还是第 N 个账号，均点击同一「登录 Google 账号」按钮直接发起授权。
   - 登录前不需要填写账号标识（`profileId`）或显示名称（`displayName`）：
     - 系统在服务/UI 边界自动生成唯一且稳定的 `profileId`（格式 `ag-<short-id>`，允许调用方显式传参以兼容测试/脚本）。
     - 登录完成后自动以 token 解析出的 `accountEmail` 作为默认展示名；若同一邮箱已登录，保留或明确识别账号信息。
     - 自定义备注名称作为**可选项**（可在折叠的「高级/可选备注」里填写，不阻断登录）。
2. **授权链接体验（打开浏览器 + 复制授权链接）**
   - 发起 OAuth 登录后自动调用 `platform.openExternal(authorizationUrl)` 拉起系统浏览器。
   - 授权进行中面板同时展示：
     - **「打开浏览器」** 按钮（可随时重新打开）；
     - **「复制授权链接」** 按钮（复制到剪贴板并给出已复制反馈，用于浏览器无法自动拉起、或用户需要切到无痕/指定浏览器时手动打开）；
     - 个人 Google OAuth（`oauth-personal`）：保留协议必需的单个输入框，支持粘贴 Google 回调页的 `code` 或完整回调 URL 提交；
     - 企业 SSO（`oauth-business`）：发起登录后自动等待本地 loopback 回调完成并刷新账号列表，取消多余的手动「完成登录」按钮。
3. **非个人认证方式按需折叠**
   - `Gemini Enterprise SSO`、`Gemini API Key`、`Agent Platform` 收纳在「其他认证方式」折叠区，默认折叠不干扰个人 Google 登录；仅在用户展开并选中对应方式时显示其必需字段（API Key / GCP Project / GCP Location），且同样自动生成 `profileId`（无需用户手编）。
4. **登出时彻底清理单账号隔离目录**
   - `AntigravityAuthService.logoutAccount(profileId)` 在优雅停止该账号所有子进程并删除加密凭据后，清理该账号隔离目录 `resolveAntigravityProfileDir(zcodeHome, profileId)`（包括 token 文件、`acp.log`、`settings.json` 及会话缓存），不留僵尸 profile 文件；共享运行时二进制 `v2/antigravity/bin/agy(.exe)` 保持不动以免影响其他账号。
5. **独立运行时发现与托管边界（禁止复用第三方私有目录）**
   - `discoverAntigravityExecutable` 仅从稳定来源查找 `agy`（优先级从高到低）：
     1. 显式 `customPathOverride` 或环境变量 `ANTIGRAVITY_CLI_PATH`；
     2. 当前进程 `PATH` 及实时补齐的系统/用户标准 `PATH`（Windows 异步读取注册表 `HKCU\Environment\Path` 与 `HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Environment\Path`；macOS/Linux 补充 `~/.local/bin`、`/opt/homebrew/bin`、`/usr/local/bin`、`~/bin`）；
     3. 官方 CLI 默认安装目录（Windows `%LOCALAPPDATA%\agy\bin\agy.exe`；macOS/Linux `~/.local/bin/agy`）；
     4. Zeno 托管目录 `<zcodeHome>/v2/antigravity/bin/agy(.exe)`；
     5. 均未命中且允许自动下载时，由 Zeno 独立下载官方发行版到托管目录。
   - **严格禁止**探测或引用 Mira（`~/.mirasim`）等其他第三方应用的私有目录，确保卸载第三方软件不会破坏 Zeno。
6. **全链路代理优先级（Zeno 设置优先，其次环境/系统代理）**
   - 统一代理决议按以下严格优先级实时读取（每次发起操作按当前配置解析，修改设置或切换 FlClash 等代理软件后立即生效，不依赖重启）：
     1. **Zeno 内部代理设置（最高优先）**：`AppSettings` 中的 `httpProxy`、`httpProxyNoProxy`、`httpProxyCaCertPath`；
     2. **进程环境变量**：`HTTPS_PROXY` / `https_proxy` / `HTTP_PROXY` / `http_proxy` / `ALL_PROXY` / `all_proxy` 及 `NO_PROXY` / `no_proxy`；
     3. **操作系统系统代理（FlClash / Clash Verge / v2rayN / macOS 系统代理等）**：
        - Windows：异步读取 `HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings`（`ProxyEnable === 1` 时解析 `ProxyServer` 与 `ProxyOverride`，兼容裸 `host:port` 与 `http=...;https=...` 多协议格式，将 Windows 分号/通配符绕过规则转换为标准 `NO_PROXY`）；
        - macOS：异步读取 `scutil --proxy`（优先 `HTTPSEnable`/`HTTPSProxy`/`HTTPSPort`，回退 `HTTPEnable`/`HTTPProxy`/`HTTPPort`，同步读取 `ExceptionsList`）；
        - Linux：沿用环境变量标准；
     4. **直连（兜底）**。
   - **覆盖范围**：该代理同时作用于 (a) 官方 manifest 与约 318 MB `agy` 二进制下载（通过 `undici.ProxyAgent` + 自定义 CA，不走裸 `globalThis.fetch`），以及 (b) `agy` 子进程启动环境（登录 `agy acp --login`、模型目录探测、配额探测、以及 CLI 侧 ACP 对话执行）。
7. **流式下载进度与全阶段主动取消**
   - `downloadManagedAntigravity` 必须采用**流式写临时文件 + 增量计算 SHA-512**，禁止 `response.arrayBuffer()` 将约 318 MB 整包缓存在内存中；必须支持 `AbortSignal` 与 `onProgress` 回调（汇报 `downloadedBytes`、`totalBytes`、`version`）；被取消或失败时必须立即中止连接并删除 `.agy-download-*` 临时文件，同时释放 `#executablePromise` 使下次点击可立即重试。
   - 点击「使用 Google 账号登录」或「企业 SSO 登录」后，在 `authorizationUrl` 返回前的全部准备阶段（`resolving_runtime` → `downloading_runtime` → `launching_auth`）：
     - UI 必须立即展示当前阶段文案、下载进度（已下载 MB / 总 MB 及进度条）与**可立即点击的「取消」按钮**；
     - 用户点击「取消」后，前端调用 `cancelPendingLogin(requestId)`，Host 侧通过 `AbortController.abort()` 立即中断正在进行的网络下载或杀掉尚未吐出授权链接的 `agy --login` 子进程；
     - 主动取消不展示红色报错提示，立即恢复按钮可操作态。
8. **账号卡片展示优化（官方套餐徽章、5h/7d 配额矩阵与折叠模型列表）**
   - **官方套餐徽章**：在登录完成与「刷新模型」执行 `session/new` 时，顺带采集 `_meta.antigravity.tier`（如 `{ name: "Google AI Pro", id: "g1-pro-tier" }`）并持久化到账号配置，账号标题旁展示归一短标签（`Pro` / `Free` / `Ultra` / `Team` / `Enterprise`，hover 显示完整名称；无数据时不渲染）。
   - **5h / 7d 配额进度条矩阵**：`quota-probe` 保留 `agy usage --json` 原生二维结构 `command.data.groups[]`（按模型组如 `Gemini`、`Claude / GPT` 分行，按 `5h` / `7d` 分列），每个单元格展示已用百分比、距重置倒计时（如 `23m`、`4d 14h`）与高对比度底槽细进度条（暗/亮色主题下均清晰可见），检查时间按当前 locale 格式化为本地时间，继续遵守 5 分钟最小查询节流。
   - **配额面板可收起 + 独立刷新**：账号卡顶部「查看配额」按钮支持展开/收起切换（展开后切为「收起配额」，已有结果时不重复发请求），配额面板内提供独立「刷新配额」按钮供按需重查。
   - **OAuth 隔时刷新稳定身份指纹**：`readAntigravityTokenIdentity` 优先基于长期稳定的 `refresh_token` 与归一化邮箱计算 `tokenSha256`（忽略每小时自动轮换的 `access_token` / `expiry`）；存量老账号在 `expectedEmail` 严格匹配隔离目录 token 邮箱时允许平滑自愈并回写稳定指纹，跨账号邮箱不匹配或无邮箱锚点时仍严格拒绝。
   - **模型列表默认折叠**：账号下的模型与思考档位列表默认收起为一行可展开开关（如 `可用模型 (8)`），按需点击展开；保留现有「刷新模型」操作（同步更新模型与套餐）。
9. **运行时版本检测、一键升级与旧版本彻底清理**
   - 对托管在 `<zcodeHome>/v2/antigravity/bin/agy(.exe)` 的运行时支持版本检测（异步 `agy --version` 对比走代理拉取的官方 manifest，30 分钟缓存 + 手动刷新 `forceCheck`）：有更新时展示 `v1.6.1 → 1.6.3` 与「升级」按钮；用户外部 `PATH`/自定义安装的仅展示版本与提示（`canSelfUpgrade=false`），不覆写外部文件。`provider-node` 保持纯 Node 异步 IO（不依赖 `undici`），代理 `fetchImpl` 由 `packages/services` 的 `createDynamicProxyFetch` 注入。
   - 本地版本读取 `readAntigravityExecutableVersion` 按可执行文件 `mtimeMs + size` 缓存结果；版本检查 `checkAntigravityRuntimeStatus` 只做只读探测（`autoDownload: false`，绝不触发隐式下载）。
   - 点击「升级」时复用流式下载 + 增量 SHA-512 + `AbortSignal` 实时进度与取消，先落盘到 `.agy-download-<uuid>`；下载前与替换前均校验无活跃 Antigravity turn 及进行中的本地探测/登录（有活跃 turn 时中止升级并清理临时文件，提示“请先等待当前 Antigravity 对话完成或停止后再升级”，不强杀用户任务）。
   - 确认无活跃 turn 后进入替换阶段（阻止新本地探测准入），调用 `stopRunningProcesses()` 优雅停止 `AntigravityAuthService` 追踪进程与正在运行托管 `agy(.exe)` 的空闲进程以释放内存和文件锁，随后执行原子替换 `agy(.exe) → .agy-old-<uuid>`、`.agy-download-<uuid> → agy(.exe)`，成功后**立即 `rm` 删除 `.agy-old-<uuid>` 释放约 318 MB 磁盘**并清除 `#executablePromise` / `#quotaProbe` 缓存；替换失败时尽力回滚旧二进制并清理临时文件。
   - Host 启动时异步调用 `cleanupStaleAntigravityBinaries(zcodeHome)` 清扫历史遗留的 `.agy-old-*` / `.agy-download-*`（只删除文件/符号链接，不递归删目录，失败仅记 `warn` 日志不阻断启动）。
   - 契约与状态所有者补充：
     - `IAntigravityAccountService` 新增 `onRuntimeUpgradeProgress: Event<AntigravityRuntimeUpgradeProgressEvent>`、`getRuntimeStatus({ forceCheck? })`、`upgradeRuntime({ requestId? })`、`cancelRuntimeUpgrade(requestId)`。
     - RPC 层 `createAntigravityAccountRpcService` 独占 `pendingUpgrades: Map<requestId, AbortController>`（先删 Map 再 `abort()` 保证幂等）；`AntigravityAccountService` 独占本地探测计数、替换互斥标记与可执行文件/quota probe 缓存失效。主动取消以 `AbortError` 收尾，不展示红色报错。
     - 套餐字段契约：`AntigravityProfileAccessConfig`、`AntigravityStoredCredential`、`AntigravityAccountRpcSummary` 增加可选 `planTierId` / `planTierName`；配额契约保留 `windows`，新增可选 `groups: [{ name, description?, fiveHour?, weekly? }]`。

## 3. 状态所有者与时序

```text
Renderer (AntigravityAccountsSection)
  │ 生成 requestId，click "使用 Google 账号登录" (无需填写 profileId)
  │ 立刻进入 preparing 态：展示阶段文案 / 下载进度 / 「取消」按钮，并订阅 onLoginProgress
  ▼
IAntigravityAccountService RPC (Node Host)  [唯一登录生命周期所有者]
  │ pendingStarts.set(requestId, AbortController)
  │ 实时解析代理：Zeno AppSettings.httpProxy > 环境变量 > 系统代理(FlClash等) > 直连
  ▼
AntigravityAccountService + AntigravityAuthService (packages/services + packages/provider-node)
  ├── phase: resolving_runtime   -> 检查官方路径 / 注册表 PATH / Zeno 托管目录（不碰 .mirasim）
  ├── phase: downloading_runtime -> 经 ProxyAgent 流式写盘 + 增量 SHA-512 + 节流上报进度
  ├── phase: launching_auth      -> spawn `agy acp --login` (注入同源代理 env + signal)
  │                                 捕获 authorizationUrl -> 注册 activeLogins.set(loginId, handle)
  │
  ├─ 若用户在任意前置阶段点击「取消」:
  │    cancelPendingLogin(requestId) -> AbortController.abort()
  │    中止 fetch / 清理 .agy-download-* 临时文件 / 终止 agy 子进程 / 释放并发锁
  ▼
Renderer
  ├── platform.openExternal(authorizationUrl)
  ├── 展示「打开浏览器」+「复制授权链接」+「取消」
  ├── oauth-personal: 用户粘贴 code/URL -> submitLoginResponse(loginId, response)
  └── oauth-business: 自动 await waitForLoginCompletion(loginId)
  ▼
AntigravityAccountService.#afterLogin
  └── 写入加密凭据 + 探测模型目录 + 登记独立 personal provider
```

- **唯一状态所有者**：
  - 代理决议唯一入口由 Node Host 网络/代理服务层提供（实时读取 `settingService`、环境变量与系统代理），下载 `fetchImpl` 与 `agy` 子进程 env 共用该唯一解析结果。
  - 运行时与账号隔离根目录由 `{dataBaseDir}/.zcode`（Host 侧 `getZCodeDataRootDir()`、CLI 侧 `resolveZcodeHome()`）唯一对齐，经 `profile-paths.ts` 统一派生 `{dataBaseDir}/.zcode/v2/antigravity/{bin,profiles}`，禁止向 `zcodeHome` 传入已含 `v2` 的子路径。
  - OAuth 授权链接捕获同时兼容显式协议前缀与真实 `agy` CLI 输出的独立缩进 Google OAuth URL 行，并统一受 `parseAntigravityAuthorizationUrl` 严格白名单校验约束。
  - 登录句柄生命周期由 Host 侧 `createAntigravityAccountRpcService` 独占：`pendingStarts` Map 管理前置准备阶段的 `AbortController`，`activeLogins` Map 管理已返回 `authorizationUrl` 的活跃句柄；Renderer 仅保存当前 `requestId`、准备进度视图、登录会话视图与输入草稿。
  - 凭据与隔离目录由 `AntigravityAuthService` 独占；账号配置由 `PersonalProviderConfigRepository` 独占。

## 4. 验收场景

1. 打开「模型供应商 → Antigravity 账号」，不填任何输入框，直接点击「使用 Google 账号登录」即可发起登录并拉起浏览器，不再报「请输入账号标识。」。
2. 代理优先级验证：
   - 配置了 Zeno `httpProxy` 时，即使系统/环境变量存在其他代理，也优先走 Zeno 内部代理；
   - 未配置 Zeno `httpProxy` 但环境变量有 `HTTPS_PROXY`/`HTTP_PROXY` 时，自动走环境变量代理；
   - 以上均未配置但 Windows `Internet Settings`（如 FlClash 开启系统代理）或 macOS `scutil --proxy` 已启用时，自动走系统代理；
   - 解析出的同一代理同时作用于运行时下载与 `agy` 子进程。
3. 运行时发现边界验证：不会探测或复用 `~/.mirasim` 等第三方私有目录；本机无独立安装 `agy` 时，流式下载至 `<zcodeHome>/v2/antigravity/bin/` 并通过 SHA-512 校验，期间不整包缓存在内存。
4. 前置准备阶段进度与主动取消验证：点击登录后立即出现状态提示与「取消」按钮；在下载阶段或启动 `agy --login` 阶段点击「取消」，下载连接/子进程立即终止、临时 `.agy-download-*` 文件被清理、界面无红色报错且按钮可立即重新发起登录。
5. 授权面板同时提供「打开浏览器」、「复制授权链接」和「取消」按钮，点击复制将 `authorizationUrl` 写入剪贴板。
6. 粘贴个人 OAuth `code` 或完整回调 URL 提交后完成登录，自动探测模型并以邮箱名显示在账号列表。
7. 展开「其他认证方式」选择 `Gemini Enterprise SSO` 后，填写 GCP 项目/区域即可发起登录并自动等待回调完成；选择 `Gemini API Key` 仅需填写 API Key 即可保存。
8. 点击账号卡片「登出」后，进程停止、加密凭据删除、账号对应隔离目录彻底清理且不影响其他账号。
9. 登录完成或点击「刷新模型」后，账号标题旁展示归一套餐徽章（`Pro` / `Free` / `Ultra` / `Team` / `Enterprise`，hover 显示完整套餐名；无 `planTierName` 时不显示）；模型列表默认折叠为一行 `可用模型 (N)` 开关，点击后展开模型与思考档位。
10. 点击「查看配额」后，配额区按组展示 `已用 / 距重置 | 5h | 7d` 矩阵：每格展示已用百分比、相对倒计时（如 `23m`、`4d 14h`，无重置时间或 0% 已用时省略）与细进度条（占用 ≥85% 用告警色）；5 分钟节流提示仍然生效。
11. 顶部版本条：托管运行时有新版时显示 `v当前 → 最新` 与「升级」，升级中显示实时进度条与「取消」；外部 PATH/自定义安装仅展示版本与不可自动升级提示；无活跃 turn 时升级成功后立即删除 `.agy-old-*`，有活跃 turn 时拒绝替换且不破坏正在运行的对话；Host 启动自动清理遗留 `.agy-old-*` / `.agy-download-*`。
