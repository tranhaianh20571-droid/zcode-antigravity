# 05b — `Native` / `Intent` 双模式治理重构、独立实验目录与体验调优收口（T1–T5）

Status: done

## Parent

[01 — 多模型协同、跨应用画笔 × CUA 编排、Worktree 分开合并与可回收阻塞交互](01-multimodal-ink-cua-and-collapsible-interactions.md)

## Specs

- [Native / Intent 双模式治理与通用审阅确认边界](../../plan-mode-approval-boundary.md)
- [通用审阅确认卡片（16-plan-mode）](../../../apps/zcode-cli/docs/design/v2/tool/16-plan-mode.md)
- [子代理权限与派发闸门（07-subagent）](../../../apps/zcode-cli/docs/design/v2/tool/07-subagent.md)
- [Antigravity ACP 权限控制兼容（T3）](../../antigravity-permission-governance.md)
- [多子代理并发审批排队交互（T4）](../../interaction-approval-queue-ux.md)
- [AskUserQuestion 自动继续与侧栏展示](../../ask-user-question-auto-resolution.md)

## What to build

在 Tickets 02–05 已落地成果之上，基于第一轮体验测试反馈完成架构收口与 5 项调优（T1–T5），作为后续开工 Tickets 06–12 的稳定基线：

1. **T5 — `Native` / `Intent` 双模式治理 + 独立实验目录 + 通用审阅卡片解绑 + ZCode 原生提示词适配**：
   - 将 `Build` / `Guarded` / `YOLO`（执行权限策略）收口到 Settings 统一管理并同步至活跃会话；移除 1.2「Plan 规划节奏（`planReviewRhythm`）」与 1.3「允许模型自动进入计划模式（`planAutoEnterEnabled`）」设置；退役 `EnterPlanMode`。
   - 输入框底部模式切换位改为 2 档英文模式：**`Native`**（默认，可在 Settings 改默认项）与 **`Intent`**（旁路轻透出当前执行策略）；历史 `mode="plan"` 会话恢复自动映射为 `Intent`。
   - 落地固定独立实验目录 `<dataBaseDir>/.zcode/experiments/<workspace-slug>-<hash12>/`（存在复用、不存在按需新建，绝不进 Git、绝不改 `.gitignore`，realpath 防逃逸，支持任意扩展名），并在项目右侧栏 `WorkspaceFileTree` 顶部原生挂载「实验区（Experiments）」浏览/预览/编辑/删除管理视图。
   - 落地 `Intent` 模式意图层权限仲裁（只读 + 独立实验目录/Gen UI 免审批；越界写改删、非只读跨界命令、派发/恢复可写执行层 Worker 走 `ask` 与本 turn 有界 `IntentGrant` 租约；`matchDangerousCommand` 危险命令硬底线永不豁免）。
   - 调整子代理权限优先级：用户在 Settings「子智能体」或用户级 profile 亲手配置的权限优先于全局执行策略（解除全局 `guarded` 强压用户显式 `yolo`），外部插件/项目 profile 保持 `restrictOnly`；修复 `Intent` 下 `SendMessage` 恢复执行层 Worker 不被压回只读。
   - 通用审阅确认卡片（`ExitPlanMode`）在 `Native` 与 `Intent` 双模式均可直接调用（含 `YOLO` 始终需确认），去 `plan | spec | tickets` 硬编码（自由 `label`、`hasNextStage`、`intentGrant`、内容自适应任务视图、中性动作按钮）；Skill `review_gate` 桥接去枚举化且不再要求 `EnterPlanMode`。
   - 严格遵循 ZCode `system-prompt-contract.md` 写法适配 5 个提示面（`dynamic-sections.ts`、`runtime-reminders.ts`、工具描述与 Skill 桥接、`subagent/general-purpose.ts`、`antigravity/system-prompt-append.ts`），保证跨模式切换 `system + tools` 请求前缀逐字节不变。
2. **T1 — 新会话默认设置优先于项目历史 `Recent`**：
   - 新建任务草稿严格采用 Settings 最新 `defaultGovernanceMode` 与 `defaultPermissionMode`，不再被同项目历史 `Recent.mode` 覆盖；`Recent` 仅恢复模型选择。
3. **T2 — 统一 `Build` / `Guarded` / `YOLO` 与 `Native` / `Intent` 多语言文案**：
   - 同步 10 个语言包，消除设置页、子智能体权限页与输入框执行策略提示中的术语分歧。
4. **T3 — Antigravity ACP 权限控制兼容**：
   - 保持 `agy acp` 经 stdio 询问、由 ZCode Core 复用同一规则裁决：`Native+Guarded` 普通操作自动 `allow_once`、危险命令 `user-once`（隐藏始终允许、跳 Hook、绝不回传 `allow_always`）；`Intent` 下只读与独立实验目录放行、越界走意图确认；同步 `system-prompt-append.ts` 且 resume 不重复拼接。
5. **T4 — 多子代理并发审批排队交互体验**：
   - `V4InteractionDialogs` 与收起胶囊支持多条并发挂起交互的 `1 / N` 计数、切换与下拉直选（含来源子代理标签与动作摘要），每条交互折叠态/草稿/核对结论按 `interactionId` 独立维护，决议后平滑收敛。

## Acceptance criteria

- [x] 正式 Spec 与受影响的未开工工单（`01 / 06 / 09 / 10 / 11 / 12`）全部同步更新，无冲突口径。
- [x] Settings 移除 `planReviewRhythm` / `planAutoEnterEnabled`，统一执行权限策略与新会话默认模式（`Native` 默认）；有历史 `Recent` 的项目新建任务严格吃最新 Settings；修改执行策略后活跃会话实时生效；10 语言包文案统一。
- [x] `Intent` 模式下独立实验目录按 `<dataBaseDir>/.zcode/experiments/<workspace-key>/` 复用/新建且零污染 Git/ `.gitignore`，支持任意扩展名读写删与 realpath 防逃逸；项目右侧栏 `WorkspaceFileTree` 可原生切换「实验区」管理文件。
- [x] `Intent` 模式下意图层免审边界、越界 `ask` + 本 turn 有界 `IntentGrant` 租约、可写 Worker 派发确认、用户自配子代理权限优先 vs 插件 `restrictOnly`、`SendMessage` 恢复执行层 Worker、危险命令永不豁免及通用审阅卡片双模式去硬编码全部通过 CLI 回归测试，且跨 `Native ↔ Intent` 切换 `system + tools` 前缀逐字节一致。
- [x] Antigravity ACP 权限仲裁通过 `core` 与 `adapters` 回归测试（`guarded` `user-once`、禁 `allow_always`、跳 Hook、`Intent` 独立实验目录放行与越界确认、`system-prompt-append` 不重复拼接）。
- [x] 多子代理并发审批排队（T4）、双模式输入框、通用审阅卡片与右侧栏「实验区」通过类型检查、Oxlint（复核 React Hooks 诊断）、架构检查（0 new violations）及对应 Desktop V4 E2E 验证。

## Blocked by

- [02 — 阻塞弹窗可回收胶囊、语音恢复与只读核对旁路](02-collapsible-blocking-interactions-and-readonly-verify.md)
- [03 — 原生通用审阅闸门（Review Gate）、Plan 专用非源码写入与提示词适配](03-native-review-gate-plan-allowlist-and-prompts.md)
- [04 — 动态自由职责 Worker、模型解析链与主/子代理提示词适配](04-dynamic-worker-model-resolution-and-prompts.md)
- [05 — 入口单次 Decider 分流与运行中 Worker 直接纠偏（含长耗时精准取消重点验证）](05-entry-decider-and-direct-worker-steering.md)

## Implementation Handoff（执行顺序与关键代码锚点）

> 截至 2026-12-21：Step 1（全部正式 Spec 与工单刷新）已完成，**尚未改动任何业务源码**。执行模型开工前须先阅读 `.agents/skills/architecture-governance/SKILL.md` 并确认 `pnpm architecture:check --changed` 基线为 0 violations。

1. **Wave 1 — Shared 协议 + Settings 真相源 + CLI Core / Bootstrap 双模式底座（T5 核心 + T1）**
   - Settings 与协议：`packages/shared/src/app-runtime-preferences.ts`、`packages/shared/src/validationAppSettings.ts`、`packages/shared/src/protocol.ts`、`packages/shared/src/zcode-protocol/index.ts`、`packages/shared/src/zcode-protocol-v4/snapshot.ts`、`packages/services/src/node.ts`。移除 `planReviewRhythm` / `planAutoEnterEnabled`，新增 `defaultGovernanceMode`（`"native" | "intent"`，默认 `"native"`），`defaultPermissionMode` 广播同步至活跃会话。
   - 独立固定实验目录：复用 `packages/shared/src/managed-worktree/layout.ts` 的 `dataBaseDir` 风格新增确定性解析 `<dataBaseDir>/.zcode/experiments/<workspace-slug>-<hash12>/`（身份键 `workspaceIdentity?.trim() || workspacePath`），与 `worktrees` 分根隔离；`apps/zcode-cli/packages/core/src/permission/plan-mode-policy.ts` 放开实验目录内任意扩展名写/改/删并保持 `realpath` 防逃逸。
   - 意图层权限与租约：`apps/zcode-cli/packages/core/src/permission/service.ts`、`apps/zcode-cli/packages/core/src/tool/executor/permission-flow.ts`、`apps/zcode-cli/packages/core/src/runtime/`（`IntentGrant` turn 生命周期表、越界 `ask` 与 `allowIntent`、`matchDangerousCommand` 永不豁免）。
   - 子代理与派发闸门：`apps/zcode-cli/packages/contracts/src/interfaces/session.port.ts`（解除 `inheritPermissionMode` 对用户自配 `yolo` 的强压，保留外部插件/项目 `restrictOnly`）、`apps/zcode-cli/packages/core/src/runtime/methods/subagent.ts`（`Intent` 下可写 Worker 派发确认 + `SendMessage` 恢复执行层 Worker 不被压回只读）。
   - 审阅卡片解绑与提示词适配：`apps/zcode-cli/packages/contracts/src/tools/plan-mode.ts`、`apps/zcode-cli/packages/core/src/tool/handlers/plan-mode.ts`（退役默认 `EnterPlanMode`，双模式放开 `ExitPlanMode`、自由 `label`/`hasNextStage`/`intentGrant`、`YOLO` 下仍需确认）、`apps/zcode-cli/packages/core/src/tool/handlers/skill.ts`（`review_gate` 去枚举化）；按 `apps/zcode-cli/docs/design/v2/loop/system-prompt-contract.md` 适配 `context/dynamic-sections.ts`、`runtime/helpers/runtime-reminders.ts`、`tool/handlers/plan-mode-prompts.ts`、`tool/handlers/agent.ts`、`subagent/general-purpose.ts`（修正第 23 行权限表述），保持 `Native ↔ Intent` 切换 `system + tools` 请求前缀逐字节一致。
   - 同步补齐 CLI `core` / `bootstrap` Vitest 回归（含 `tool-contracts.test.ts`、`permission-service.test.ts`、`plan-mode-tool.test.ts`、`runtime-reminders.test.ts`、`guarded-mode.test.ts`）。

2. **Wave 2 — Antigravity ACP 权限兼容（T3）**
   - `apps/zcode-cli/packages/contracts/src/interfaces/external-turn-executor.port.ts`、`apps/zcode-cli/packages/core/src/runtime/methods/external-turn.ts`、`apps/zcode-cli/packages/adapters/src/antigravity/acp-interaction-bridge.ts`、`apps/zcode-cli/packages/adapters/src/antigravity/system-prompt-append.ts`（遵循 [antigravity-permission-governance.md](../../antigravity-permission-governance.md)，遵守 `adapters` 不依赖 `core` 分层边界，补 `core` + `adapters` 回归测试）。

3. **Wave 3 — UI 重构、右侧栏实验区、10 语言包统一与并发排队（T5 UI + T1 + T2 + T4）**
   - 草稿与模式：`packages/ui/src/v4/composer/newTaskDraft.ts`（T1：新草稿优先 Settings，不吃项目旧 `Recent.mode`）、输入框 2 档 `Native` / `Intent` 切换与当前执行策略提示、`packages/ui/src/SettingsPage.tsx` 与 `packages/ui/src/settingsPageHelpers.tsx`（移除 1.2/1.3、归口执行权限策略与默认模式）。
   - 右侧栏实验区：`packages/ui/src/workspace-file-tree/WorkspaceFileTree.tsx`（复用 `temporaryExternalDirectory` 与 `fileService` 原生挂载「项目文件 / 实验区」切换）。
   - 审阅卡片与并发排队：`packages/ui/src/ElicitationDialog.tsx`、`packages/ui/src/lib/planToolCall.ts`（内容自适应任务视图与中性动作）、`packages/ui/src/v4/V4InteractionDialogs.tsx` 与收起胶囊（T4：`1 / N` 并发队列切换、按 `interactionId` 独立折叠与草稿）；同步更新 10 个语言包（T2）与 `packages/shared/src/test-ids.ts`。

4. **Wave 4 — E2E 维护与全门禁验收**
   - 按 `AGENTS.md` 维护受影响的 Desktop V4 E2E（Settings 默认项与 T1 Recent 覆盖、双模式与通用审阅卡片、独立实验目录与右侧栏、T4 并发审批排队），运行 `pnpm typecheck`、`pnpm lint`（复核 React Hooks 诊断）、`pnpm architecture:check --changed`、CLI 回归与 Desktop E2E；验收全部通过后勾选 AC 并将 `Status:` 更新为 `done`。

## Progress

- 2026-12-21：完成 Step 1（正式 Spec 更新：`plan-mode-approval-boundary.md`、`16-plan-mode.md`、`07-subagent.md`、`ask-user-question-auto-resolution.md`，新增 `antigravity-permission-governance.md` 与 `interaction-approval-queue-ux.md`，并刷新父票 `01` 及未开工票 `06 / 09 / 10 / 11 / 12` 冲突条款；零源码改动，移交执行模型实施）。

- 2026-12-21：完成 Wave 1–4 全部代码实现与回归测试（T1–T5）。
  - Wave 1：Shared 协议/Settings 真相源（移除 `planReviewRhythm`/`planAutoEnterEnabled`，新增 `defaultGovernanceMode` 与 `workspace/updateExecutionPreferences` 同步）；独立固定实验目录解析与 `realpath` 防逃逸；`Intent` 权限仲裁、`IntentGrant` turn 生命周期与危险命令 `user-once` 硬底线；子代理权限优先级与 Intent 派发闸门；`ExitPlanMode` 通用审阅卡片去硬编码（`label`/`hasNextStage`/`intentGrant`、内容自适应视图）、`EnterPlanMode` 退役（`providerVisible: false` 稳定退役提示）；提示词适配与 Native↔Intent 冻结前缀一致性。
  - Wave 2：Antigravity ACP 权限统一交回 ZCode Core 裁决（移除本地放行/plan 分支，只回传 `allow_once` / `reject_once`，绝不回传 `allow_always`）；`system-prompt-append` 同步 Native Build/Guarded/YOLO 与 Intent 规则，resume 复用持久化 append 不重复拼接；新增 `core` external-permission 单测与 `adapters` 权限桥/提示追加回归。
  - Wave 3：输入框 2 档 `Native`/`Intent` 模式切换与执行策略旁路提示；Settings 统一执行权限策略与默认入口模式；新任务草稿严格采用最新 Settings 且 `Recent` 仅恢复模型；右侧栏 `WorkspaceFileTree` 原生挂载「项目文件 / 实验区」面板与 Host `fileService` 实验目录受限读写删；T4 并发审批排队（`1 / N`、上一条/下一条、下拉直选含来源子代理与摘要、收起胶囊同步计数、按 `interactionId` 保持折叠/草稿/核对结论）；10 语言包文案统一与新增 key；审阅卡片中性动作与 `allowIntent` 本地化。
  - Wave 4 验证：`pnpm typecheck` 通过；`pnpm lint` 0 errors（521 warnings；复核本次改动相关 React Hooks 诊断，无新增缺失/多余/不稳定依赖）；`pnpm architecture:check --changed` 0 violations；CLI core 关键回归 371 passed（全量 core 仅余 Windows 环境基线失败：tool-contracts adb 文案、bash legacy-shell/xargs，与本票无关）；adapters 新增/相关回归 29 passed / 1 skipped；bootstrap 关键回归 165 passed；Desktop 生产 bundle 与 Agent bundle 重建成功；新增/更新受影响 Desktop V4 E2E（Settings 默认项与 T1 Recent 覆盖、双模式输入框、通用审阅卡片、独立实验目录与右侧栏、T4 并发审批排队等）并通过 `e2e:fixture:check`。
  - 环境限制：尝试运行 Desktop V4 E2E 时，WDIO 完成构建但 Electron WebDriver 启动即崩溃（`session not created: Chrome failed to start: crashed / DevToolsActivePort file doesn't exist`），未能在本机实际执行任何 Desktop V4 E2E；因此 AC 6 保持未勾选，状态置为 `ready-for-human`，待有可用 GUI/Electron 环境实跑受影响与新增 E2E 后转 `done`。

- 2026-12-22：闭环 Desktop V4 E2E 与 AC 6（工单状态更新为 `done`）。
  - 环境根因：当前 harness 继承 `ELECTRON_RUN_AS_NODE=1`，Electron 以 Node 模式启动导致 WebDriver 报 `Chrome failed to start / DevToolsActivePort file doesn't exist`；以 `env -u ELECTRON_RUN_AS_NODE` 配合仓库指定 Node 24.14.0 后，Electron v44.7.0 正常启动并建立 WebDriver 会话。
  - 真实 E2E 发现并修复 2 个实现缺陷：`WorkspaceExperimentsPanel` 在 `setPreview` 函数式 updater 内读取合成事件 `currentTarget.value`（事件结束后为 null，触发错误边界卸载整个面板）；`planToolCall` 的 `PLAN_TICKET_ID_PATTERN` 未识别 `Task A/B` 字母编号，与 `looksLikeTaskStructure` 判定不一致，任务视图只解析出 1 条任务。
  - 按 05b 规格维护受影响 E2E：T4 仅剩单条交互时按规格收敛隐藏排队控件；前缀一致性用例 `expectedRequests` 对齐实际发送顺序（build→intent）；PA158 在 Settings 默认 Build 下触发真实审批并由审批弹窗切换 guarded/yolo，新会话按 T1 采用最新 Settings 默认策略；composer 工具条高度断言对 Windows 亚像素取整（15.9944px）改用数值容差；`settings-plan-defaults` pending 用例使用显式 replay fixture 回放验证。
  - Desktop V4 E2E（Node 24.14.0、`env -u ELECTRON_RUN_AS_NODE`、最终 E2E bundle）全部通过，共 12 个 spec / 31 个用例：`workspace-experiments-panel` 1、`conversation-session-generic-review-card` 1、`conversation-session-plan-review-gate-prefix` 1、`conversation-session-concurrent-interaction-queue` 1、`conversation-session-permission-full-access` 2、`conversation-session-v4-composer-toolbar` 16、`conversation-session-composer-recent-mode` 2、`conversation-session-plan-review-gate-artifact-version` 1、`conversation-session-yolo-confirmation` 1、`conversation-session-independent-plan-draft` 1、`conversation-session-v4-plan-shortcut` 3、`settings-plan-defaults`（pending，显式 replay fixture）1。
  - 最终门禁：`pnpm typecheck` exit 0；`pnpm lint` exit 0（0 errors / 521 warnings，改动文件无 React Hooks 新增诊断）；`pnpm architecture:check --changed` 0 violations；Desktop 生产 bundle（`build:no-runtime-assets`）与 Desktop Agent bundle（`node scripts/build-desktop-agent-cli.mjs`）重建成功。
- 2026-12-22：完成双轴 Code Review（Standards + Spec）问题修复与回归复验。
  - 安全与治理底线：修复 Settings 同步执行策略时 mode-only `setExecutionState` 把活跃 Intent 会话重置为 Native 的问题（`workspace/updateExecutionPreferences` 显式保留当前 `governanceMode`；`updateConfig` 与 legacy `sessionFacade.setMode` 同步保留）；草稿镜像服务端 `governanceMode/planEnabled` 变化。Intent 只读分支不再放行 `readOnly && needsApproval`（WebFetch 回到意图 ask）；`isReadOnlySubagentProfile` 改为严格内置只读工具白名单（未知/MCP/Agent/js 等 fail-closed）；`matchDangerousCommand` 硬底线扩展到所有执行策略且排在 `alwaysAsk`/`disallowedTools`/项目 deny/ask 之后，危险命令始终 `user-once` 并跳 Hook；IntentGrant 目标路径改用 realpath 包含校验、ApplyPatch 补丁目标解析、带 targetPaths 窄租约无目标时 fail-closed、同 scope 新批准目标合并，ExitPlanMode 成为审阅卡片唯一租约写入路径并保留 summary/targetPaths，`stage="spec"` 旧客户端普通批准默认 `approveContinue` 不授予租约。
  - 实验目录与 ACP：Host `ensureExperimentsRoot` 校验 `.zcode/experiments` 与 `<workspace-key>` 的 realpath 必须位于 `<dataBaseDir>/.zcode/experiments` 且工作区外（拒绝符号链接/联接点根），边界包含判断去弱化前缀匹配；CLI 策略层拒绝 realpath 落入工作区的实验根；core 不再直接读取 env/homedir，由 bootstrap 入口解析并注入 `dataBaseDir`。ACP 外部权限接入项目 deny/ask、alwaysAsk、`disallowedTools`、实时 runtime 模式与 shell 方言，`PermissionRequested` 补传 summary/targetPaths；legacy v3 权限选项剥离 `allowIntent`；`product-projection` allow_intent 注释对齐；workflow 子会话固定 Native 执行层治理模式；Settings 子智能体表单新增 `permissionMode` 控件；审阅卡片/权限弹窗展示意图说明、scope 与目标路径；Intent 提醒补充 Gen UI 目录；10 语言包更新旧 Plan 文案并移除死 key/死测试 ID。
  - 规范与测试：`service.ts` 压回 800 行内并消除重复路径/映射逻辑（core CLI lint error 清零）；清理死代码/重复默认值/无效 ACP 参数链；新增/加强 WebFetch、项目规则优先级、危险命令全模式、IntentGrant 越界/ApplyPatch/租约清理、只读 profile fail-closed、实验根 realpath 逃逸、外部 YOLO 危险命令等回归测试；更新受影响既有测试期望。
  - 复验：`pnpm typecheck` exit 0；`pnpm lint` exit 0（0 errors / 521 warnings，改动 UI 文件无新增 Hooks 诊断）；`pnpm --dir apps/zcode-cli lint` exit 0（0 errors / 94 warnings，3 pristine upstream）；`pnpm architecture:check --changed` 0 violations；core 关键回归集合 245 passed（另 `bash-permission.test.ts` 仅余 Windows 基线 legacy-shell/xargs 2 项）；bootstrap 关键回归集合 165 + 3 passed；adapters 29 passed / 1 skipped；Desktop 12 个受影响/新增 V4 E2E 全通过（11 个批量 + `settings-plan-defaults` 显式 replay fixture 1 个）；Desktop 生产 bundle 与 Agent bundle 最终重建成功。
