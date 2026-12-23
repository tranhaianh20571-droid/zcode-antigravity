# 03 — Antigravity 账号卡配额矩阵、官方套餐徽章、折叠模型列表与运行时一键升级

Status: done

关联 Spec：[docs/specs/antigravity-zero-form-oauth.md](../../specs/antigravity-zero-form-oauth.md)（第 8、9 节）

> 注：本工单与工单 01 / 02 完全正交，可独立并行实施。

## 1. 目标与实测一手字段依据

已对 `agy.exe` (v1.6.3) 实测确认所需官方字段全部原生存在、无需猜测：
1. **官方套餐 `tier`**：`agy acp` `session/new` 返回 `_meta.antigravity.tier`，实测为：
   ```json
   { "name": "Google AI Pro", "id": "g1-pro-tier", "upgradeUri": "https://antigravity.google/g1-upgrade" }
   ```
   `probeAntigravityModelCatalog` 本来就调用 `session/new`，可直接零额外开销采集并随账号配置持久化。
2. **二维配额矩阵**：`agy usage --json` 原生返回 `command.data.groups[]`，每组含 `name`（如 `"Gemini Models"`、`"Claude and GPT models"`）、`description` 和 `buckets[]`（`window: "5h" | "weekly"`、`remaining_fraction`、`reset_time`）。
3. **版本检测与升级**：`agy --version` 毫秒级输出纯净版本号（如 `1.6.3`）；`fetchAntigravityReleaseManifest`（已走全链路代理）返回最新 `{ version, url, sha512 }`。

## 2. 精确修改清单

### A. `packages/provider` & `packages/provider-node/src/antigravity/`
1. **`packages/provider/src/config/provider-config.ts`**（`AntigravityProfileAccessConfig`）与 **`packages/provider-node/src/antigravity/auth-protocol.ts`**（`AntigravityStoredCredential`）：
   - 增加可选字段 `planTierId?: string`、`planTierName?: string`（向后兼容旧配置）。
2. **`packages/provider-node/src/antigravity/model-catalog-probe.ts`**：
   - 解析 `session/new` 的 `_meta?.antigravity?.tier`（校验字符串字段），随 `AntigravityModelCatalogProbeResult` 返回 `tier?: { readonly id?: string; readonly name?: string; readonly upgradeUri?: string }`。
3. **`packages/provider-node/src/antigravity/quota-probe.ts`**：
   - 保留原有扁平 `windows` 字段做向后兼容，同时新增结构化 **`groups: readonly AntigravityQuotaGroup[]`**：
     - 每组包含 `name`（如 `Gemini Models` / `Claude and GPT models`）、可选 `description`、以及 `fiveHour?: AntigravityQuotaWindow`、`weekly?: AntigravityQuotaWindow`（均由 `1 - remaining_fraction` 计算 `usedPercent` 并保留 `resetsAt`）。
4. **`packages/provider-node/src/antigravity/runtime-discovery.ts` & `runtime-locator.ts`**：
   - 新增本地版本读取 `readAntigravityExecutableVersion(executablePath, { platform, timeoutMs })`（异步执行 `agy --version`，带短超时，支持按文件 `mtimeMs + size` 轻量缓存）；
   - 新增 `checkAntigravityRuntimeStatus(...)`：结合本地探测结果（`managed` / `path` / `custom` / `none`）、当前版本与 `fetchAntigravityReleaseManifest`（走同一套全链路代理，支持 30 分钟缓存与 `forceCheck`），返回 `AntigravityRuntimeStatus`（含 `currentVersion`、`latestVersion`、`updateAvailable`、`canSelfUpgrade`）；
   - 新增托管二进制升级原子替换与残留清理 `upgradeManagedAntigravity(...)` 与 `cleanupStaleAntigravityBinaries(zcodeHome)`：
     - 复用流式下载 + 增量 SHA-512 + `AbortSignal` + `onProgress` 先下到 `.agy-download-<uuid>`；
     - 校验无活跃 turn 后调用注入的 `stopRunningProcesses()` 回调优雅停止所有旧版 `agy.exe`（释放内存与 Windows 文件锁）；
     - Windows 安全原子替换：`agy.exe → .agy-old-<uuid>`、`.agy-download-<uuid> → agy.exe`，随后**立即 `rm` 删除 `.agy-old-<uuid>` 释放 ~318 MB 磁盘**；
     - 提供 `cleanupStaleAntigravityBinaries(zcodeHome)` 在 Host 初始化时异步清理历史上因短锁或崩溃残留的 `.agy-old-*` / `.agy-download-*`。

### B. `packages/services/src/model-provider/` & `packages/services/src/node.ts`
1. **`antigravityAccount.ts`**：
   - `AntigravityAccountRpcSummary` 新增 `planTierId?: string`、`planTierName?: string`；
   - `AntigravityAccountRpcQuota` 新增 `groups?: readonly AntigravityAccountRpcQuotaGroup[]`；
   - 新增运行时版本状态与升级契约：
     - `AntigravityRuntimeStatus`、`AntigravityRuntimeUpgradeProgressEvent`；
     - `IAntigravityAccountService` 新增：
       - `readonly onRuntimeUpgradeProgress: Event<AntigravityRuntimeUpgradeProgressEvent>;`
       - `getRuntimeStatus(options?: { readonly forceCheck?: boolean }): Promise<AntigravityRuntimeStatus>;`
       - `upgradeRuntime(options?: { readonly requestId?: string }): Promise<AntigravityRuntimeStatus>;`
       - `cancelRuntimeUpgrade(requestId: string): Promise<void>;`
2. **`antigravityAccountService.ts` & `antigravityAccountRpcService.ts` & `node.ts`**：
   - `#afterLogin` 与 `refreshModels` 将探测到的 `tier.id` / `tier.name` 持久化进 `AntigravityStoredCredential` 与 `AntigravityProfileAccessConfig`；
   - 实现运行时状态检查、流式可取消升级与 Host 启动异步清扫 `.agy-old-*` / `.agy-download-*`；
   - 升级替换前：
     - 校验当前是否存在活跃进行中的 Antigravity 对话轮次（通过注入的 `hasActiveAntigravityTurn()` / `stopIdleAntigravityProcesses()` 回调与本地 runtime 协调）；若有活跃 turn，返回明确可理解提示“请先等待当前 Antigravity 对话完成或停止后再升级”，不强杀用户正在进行的任务；
     - 无活跃 turn 时，停止全部已缓存的托管 `agy.exe`（含 `AntigravityAuthService` 追踪进程与本地 agent runtime 持有的空闲 ACP 进程），完成原子替换后立即清除 `#executablePromise` 缓存并删除旧二进制。

### C. UI 卡片重构与 10 语言 i18n（`packages/ui`）
遵守 `DESIGN.md`（配色、间距、圆角、暗/亮色主题对比度、React Hooks Oxlint 零新增告警）：
1. **顶部运行时版本条**（`AntigravityAccountsSection.tsx` 头部附近，参考精简设计）：
   - 有新版本时展示：`v1.6.1 → 1.6.3` + **「升级」** 按钮（托管版点击原地流式升级，展示实时下载进度条 +「取消」按钮，主动取消不弹红错；非托管外部 PATH 安装版显示提示，不覆写用户系统路径）；
   - 已是最新时轻灰展示：`v1.6.3` + 检查更新图标按钮；
   - 未安装时轻灰展示未安装提示。
2. **账号卡片重构**（拆分子组件避免单文件超 `max-file-lines` 限制）：
   - **标题行**：账号名/邮箱旁展示精简 **套餐徽章**（归一规则如 `Google AI Pro → Pro`、`Google AI Ultra → Ultra`、`Free → Free`、`Team → Team`、`Enterprise → Enterprise`，hover tooltip 显示原始完整名；无 `planTierName` 时不渲染）；
   - **配额 5h / 7d 矩阵**：
     - 紧凑表格：`已用 / 距重置` | `5h` | `7d`；
     - 按组分行（如 `Gemini Models` 显示简写 `Gemini`，`Claude and GPT models` 显示 `Claude / GPT`，其他组原样显示组名，hover 可看组内模型说明）；
     - 每个单元格：左上角 `已用%`（如 `53%`）、右上角相对倒计时（如 `23m`、`4d 14h`，由 `resetsAt` 格式化，无重置时间或 0% 时省略）、下方细进度条（正常用主题色/中性色，高占用 ≥85% 用告警色）；
     - 保留「查看/刷新配额」按钮与 5 分钟节流提示（首次展开账号页可按现有节奏或点按钮刷新，不违背 5 分钟节流底线）；
   - **模型列表默认折叠 + 保留「刷新模型」**：
     - 账号卡片里的模型列表**默认折叠**，显示一行紧凑开关（如 `可用模型 (8) ⌄`），点击展开才展示模型名与思考档位；
     - 操作区保留现有的 **「刷新模型」**、**「查看配额」**、**「登出」** 按钮。
3. **10 语言 i18n（`packages/ui/src/i18n/locales/*.ts`）**：
   - 补齐配额表头（已用/距重置、5h、7d）、折叠模型开关、版本检测/升级状态与进度文案，10 种语言 key 完整对齐。

## 3. 架构约束与验证要求（严禁运行慢速 E2E）

- `packages/provider-node` 不新增 `undici` 依赖，保持纯 Node 异步 IO；`ProxyAgent` 复用 `packages/services`。
- 新增 UI 辅助组件若位于未受管目录，按 `architecture-policy.yaml` 既有 `antigravity-*` 约定处理并确保 `pnpm architecture:check --changed` 零违规。
- **不要运行任何 Desktop E2E / Playwright / WDIO 测试**。
- 必须补充并运行聚焦单测：
  1. `model-catalog-probe` 采集 `_meta.antigravity.tier` 与缺失时优雅降级单测；
  2. `quota-probe` 解析真实 `command.data.groups[]`（5h + weekly）并保持向后兼容 `windows` 的单测；
  3. `checkAntigravityRuntimeStatus`（本地版本 vs 远端 manifest、托管 vs 非托管 `canSelfUpgrade`）与 `upgradeManagedAntigravity`（流式升级 + `AbortSignal` 取消清理 + 活跃 turn 拒绝升级 + 停旧进程原子替换并立即删除 `.agy-old-*` + 启动清扫残留）单测；
  4. 回归 `antigravity-runtime-auth.test.ts` 与 `antigravity-proxy-download-cancel.test.ts`。
- 运行全部静态门禁并确保通过：
  - `pnpm typecheck`
  - `pnpm --filter "./apps/zcode-cli/packages/*" typecheck`
  - `pnpm lint`（重点复核改动到的 React 组件/hooks 无新增 `react-hooks` 警告）
  - `pnpm architecture:check --changed`
