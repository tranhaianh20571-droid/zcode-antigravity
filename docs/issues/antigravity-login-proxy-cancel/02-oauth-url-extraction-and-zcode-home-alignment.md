# 02 — 修复 Antigravity CLI 1.6.3 授权链接解析失败与 Host/CLI `zcodeHome` 双层 `v2/v2` 不一致

Status: done

关联 Spec：[docs/specs/antigravity-zero-form-oauth.md](../../specs/antigravity-zero-form-oauth.md)
前置工单：[01-proxy-streaming-download-and-cancellable-login.md](./01-proxy-streaming-download-and-cancellable-login.md)

## 1. 问题现象与实测根因证据

2026-12-23 在 Windows 开发态实测点击「使用 Google 账号登录」：代理下载 318 MB `agy.exe` (v1.6.3) 顺利完成，进度卡片切至「正在拉起登录授权...」，随后一直挂起直至 120 秒超时，无法拉起浏览器。现场抓证确认存在两个独立 Bug：

### Bug 1：真实 `agy.exe` (v1.6.3) 输出的 OAuth 链接格式不被 `extractAuthorizationCandidate` 识别
实测 `agy.exe acp --gemini-dir <dir> --app-data-dir antigravity-acp --log-file <log> --login`（带 `SSH_CONNECTION`）在 0.1 秒内向 stdout 输出：

```text
Open this link in a browser to log in with Google:

  https://accounts.google.com/o/oauth2/auth?access_type=offline&...&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&...&state=...

Then paste the authorization code, or the full URL of the page you land on, and press Enter:
```

而 `packages/provider-node/src/antigravity/oauth-login.ts` 的 `extractAuthorizationCandidate(line)` 仅识别两类硬编码前缀：
- `Open the following link to authenticate the ACP server: `
- `__T3_ANTIGRAVITY_AUTH_URL__`

因此独立缩进 URL 行全部被忽略，`pendingReady` 永不 resolve。

### Bug 2：Host 侧 `zcodeHome` 误传已含 `v2` 的 `resolveAppConfigDir()`，导致双层 `v2/v2` 与 CLI 错位
- Host 侧 `packages/services/src/node.ts:1921` 向 `createAntigravityAccountService` 传入 `zcodeHome: resolveAppConfigDir()`（即 `{dataBaseDir}/.zcode/v2`）；
- `packages/provider-node/src/antigravity/profile-paths.ts` 的 `resolveAntigravityManagedRoot(zcodeHome)` 与 `resolveAntigravityProfileDir(zcodeHome, profileId)` 均会在 `zcodeHome` 下再拼接 `v2/antigravity/...`，结果 Host 将 `agy.exe` 与登录 profile 全部落盘到 `{dataBaseDir}/.zcode/v2/v2/antigravity/...`；
- CLI 侧 `apps/zcode-cli/packages/bootstrap/src/app/create-app.ts:280,1349` 向 `AntigravityAcpTurnExecutor` 传入的是不带 `v2` 的 `resolveZcodeHome(...)`（即 `{dataBaseDir}/.zcode`），对话时会去 `{dataBaseDir}/.zcode/v2/antigravity/...` 查找运行时和 token 文件，与 Host 错开一层目录。

## 2. 修复范围与要求

1. **兼容真实 `agy` CLI 独立授权 URL 行（`packages/provider-node/src/antigravity/oauth-login.ts`）**：
   - 在 `extractAuthorizationCandidate(line)` 中：
     - 保留对现有 `ANTIGRAVITY_AUTH_STDOUT_PREFIX` 与 `ANTIGRAVITY_AUTH_BROWSER_MARKER` 的兼容；
     - 同步支持 `line.trim()` 以 `https://accounts.google.com/o/oauth2/` 开头（即真实 `agy acp --login` 打印的前导空格缩进独立 URL 行，以及企业 SSO 若按同样独立行输出时）的候选提取；
     - 提取出的 URL 仍须经过现有 `parseAntigravityAuthorizationUrl(candidate, kind)` 严格白名单校验（协议、域名、路径、单 `state` / `redirect_uri` / `response_type=code`），绝不放宽安全边界。
   - **重要**：不要对非授权 URL 的普通日志/提示行误触发 `fail()`（只有命中明确前缀或 `https://accounts.google.com/o/oauth2/` 候选时才进入 `parseAntigravityAuthorizationUrl`）。
   - 用中文注释说明修复原因与 `agy` v1.6.3 实测格式。
2. **统一 Host 与 CLI 的 `zcodeHome`（`packages/services/src/node.ts`）**：
   - 从 `./paths.js` 引入 `getZCodeDataRootDir`（返回 `{dataBaseDir}/.zcode`，不带 `v2`）；
   - 将 `createAntigravityAccountService({ zcodeHome: resolveAppConfigDir(), ... })`（约第 1921 行）改为 `zcodeHome: getZCodeDataRootDir()`，使 Host 与 CLI 两侧都统一落盘和读取 `{dataBaseDir}/.zcode/v2/antigravity/{bin,profiles}`；
   - 核查仓库内 `createAntigravityAccountService` 及其他 Antigravity 调用点是否存在同类双 `v2` 误传，确保全仓一致；
   - 若需要避免本地开发机重复下载 318 MB，无需改代码做隐式搬迁（交由用户或本地手工移文件即可，代码保持单一干净路径规则，不加兜底双目录读取）。

## 3. 验证要求（严禁运行慢速 E2E）

- **不要运行任何 Desktop E2E / Playwright / WDIO 测试**。
- 补充聚焦单测：
  1. 在 `apps/zcode-cli/packages/adapters/tests/antigravity-proxy-download-cancel.test.ts` 或 `antigravity-runtime-auth.test.ts` 中新增用例：模拟真实 `agy` v1.6.3 多行缩进 stdout 输出（`Open this link in a browser to log in with Google:\n\n  https://accounts.google.com/o/oauth2/auth?...\n\nThen paste...`），验证 `startPersonalLogin` 正确提取 `authorizationUrl` 并能正常完成 `submitResponse`，同时验证不合法的 `https://accounts.google.com/o/oauth2/...` 链接仍被安全拒绝、无关提示行不会误失败；
  2. 补充或更新用例验证 Host 装配的 `zcodeHome` 为 `{dataBaseDir}/.zcode` 且托管路径不出现 `v2/v2`。
- 运行以下聚焦测试与静态门禁并全部通过：
  - `pnpm --dir apps/zcode-cli/packages/adapters exec vitest run tests/antigravity-proxy-download-cancel.test.ts tests/antigravity-runtime-auth.test.ts`
  - `pnpm typecheck`
  - `pnpm --filter "./apps/zcode-cli/packages/*" typecheck`
  - `pnpm lint`
  - `pnpm architecture:check --changed`
