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

## 3. 状态所有者与时序

```text
Renderer (AntigravityAccountsSection)
  │ click "使用 Google 账号登录" (无需填写 profileId)
  ▼
IAntigravityAccountService RPC (Node Host)
  │ 若 profileId 省略/空，自动生成唯一 `ag-<random>`
  ▼
AntigravityAuthService (packages/provider-node)
  │ spawn `agy acp --login` (oauth-personal) 或 ACP authenticate (oauth-business)
  │ 捕获 authorizationUrl -> 返回 loginSession (loginId, authorizationUrl, ...)
  ▼
Renderer
  ├── platform.openExternal(authorizationUrl)
  ├── 展示「打开浏览器」+「复制授权链接」
  ├── oauth-personal: 用户粘贴 code/URL -> submitLoginResponse(loginId, response)
  └── oauth-business: 自动 await waitForLoginCompletion(loginId)
  ▼
AntigravityAccountService.#afterLogin
  └── 写入加密凭据 + 探测模型目录 + 登记独立 personal provider
```

- **唯一状态所有者**：登录句柄生命周期由 Host 侧 `createAntigravityAccountRpcService` 的 `activeLogins` Map 独占；凭据与隔离目录由 `AntigravityAuthService` 独占；账号配置由 `PersonalProviderConfigRepository` 独占。Renderer 仅保存当前活跃登录会话视图与输入草稿。

## 4. 验收场景

1. 打开「模型供应商 → Antigravity 账号」，不填任何输入框，直接点击「使用 Google 账号登录」即可发起登录并拉起浏览器，不再报「请输入账号标识。」。
2. 授权面板同时提供「打开浏览器」和「复制授权链接」按钮，点击复制将 `authorizationUrl` 写入剪贴板。
3. 粘贴个人 OAuth `code` 或完整回调 URL 提交后完成登录，自动探测模型并以邮箱名显示在账号列表。
4. 展开「其他认证方式」选择 `Gemini Enterprise SSO` 后，填写 GCP 项目/区域即可发起登录并自动等待回调完成；选择 `Gemini API Key` 仅需填写 API Key 即可保存。
5. 点击账号卡片「登出」后，进程停止、加密凭据删除、账号对应隔离目录彻底清理且不影响其他账号。
