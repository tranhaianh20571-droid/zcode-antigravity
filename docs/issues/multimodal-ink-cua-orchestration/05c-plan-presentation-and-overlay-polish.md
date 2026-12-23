# 05c — 方案非阻塞突显展示重构、移除规划文档目录与浮层细节打磨（R1–R3）

Status: done

## Parent

[01 — 多模型协同、跨应用画笔 × CUA 编排、Worktree 分开合并与可回收阻塞交互](01-multimodal-ink-cua-and-collapsible-interactions.md)

## Specs

- [Native / Intent 双模式治理与方案展示 / 授权浮层边界](../../plan-mode-approval-boundary.md)
- [方案 / 产物突显展示块（16-plan-mode）](../../../apps/zcode-cli/docs/design/v2/tool/16-plan-mode.md)
- [AskUserQuestion 自动继续与侧栏展示](../../ask-user-question-auto-resolution.md)

## What to build

基于 `5fe14d7b`（`05b` 结项后第一轮真机验收）反馈，完成 3 项精准收口重构（R1–R3），**保持 `Native` / `Intent` 双模式权限防火墙、独立实验目录、`IntentGrant` 授权浮层、危险命令 `user-once`、Ticket 02 阻塞浮层可回收核对与 T4 并发排队完整无损**：

1. **R1 — 移除「规划文档目录（`planArtifactDirectories`）」设置，放开只读关联文件边界**：
   - 从 Settings、协议、Service 与 CLI 配置透传链路中移除 `planArtifactDirectories`（兼容读取旧 `setting.json` 残留字段时不报错）。
   - `ExitPlanMode` 的 `artifacts` 改为只读允许引用：**工作区内任意已存在的合法文件 + 独立实验目录 + 会话 Gen UI 目录**，保留 `realpath` 防逃逸（覆盖 `..`、符号链接、Windows 联接点）与目录排除，仍拒绝子代理提交。
2. **R2 — 方案 / 计划 / 任务拆分改为对话流内「非阻塞、默认完整展开」突显展示块，去除点击审批流**：
   - `ExitPlanMode` 改为非阻塞只读展示工具（`requiresUserInteraction: false`、`needsApproval: false`，不进入 `pendingInteractions`，不触发审批弹窗；`disallowedTools` 与 `readOnlyVerify` 仍禁用）。
   - 工具执行时保持计划文本持久化（compact 后 `plan_file_reference` 续传），并通过工具结果与 turn control 结束本轮交还控制权，**避免模型在同一轮内不等用户反馈继续修改源码**；不再伪造“用户已批准”，也不在 `ExitPlanMode` 路径授予 `IntentGrant`（意图授权统一由实际越界/派发触发的授权浮层把关）。
   - 消息流内单源渲染（升级 `SwitchModeToolCallBlock`）：柔和边框/底色突显、**默认完整展开**、完整美化 Markdown（复用 `MessageResponse`）、头部仅展示单一自由 `label` 标签、右上角提供「收起 / 展开」+ 低调的「在侧边栏打开」图标按钮 +「复制」按钮、底部按需展示可点击只读 `artifacts` 列表。
   - 彻底移除 `ElicitationDialog` 的计划审批分支（不再上下重复贴未渲染原始文本）、移除 `planToolCall.ts` 对普通 Markdown 正文按关键字正则硬拆任务票的逻辑（修复「保持零依赖、易分享」误切 bug）、移除审批按钮与收起态「待审批」横条。
   - 同步适配 `plan-mode-prompts.ts`、`ask-user-question.ts`、`skill.ts`（`review_gate` 桥接）、`runtime-reminders.ts`、`dynamic-sections.ts`，严守全英文与冻结前缀零改动。
3. **R3 — 问答（`AskUserQuestion`）与授权浮层保持弹浮层方案，做 4 处体验打磨**：
   - 单题（`questions.length <= 1`）隐藏无意义的 `< 1 / 1 >` 翻页器。
   - 10 个语言包清理 `chat.elicitation.dismiss` 残留的含糊「忽略」文案，统一为明确取消语义。
   - 收起胶囊与队列摘要去除 `Tool <name> requires user interaction` 之类英文内部字符串，展示可读的本地化摘要与工具名。
   - `ConversationComposer` 移除常驻一整行的 `v4-verify-mode-banner` 空提示横条，改为输入框 placeholder 轻提示；仅在核对禁用、请求进行中、请求失败或已有回答时展示紧凑状态/结果区域。

## Acceptance criteria

- [x] 正式 Spec（`plan-mode-approval-boundary.md`、`16-plan-mode.md`、`ask-user-question-auto-resolution.md`）、父票 `01` 与工单登记同步更新，无冲突口径。
- [x] Settings 移除 `planArtifactDirectories`（「规划文档目录」），旧 `setting.json` 含该字段时兼容忽略；`ExitPlanMode` 的 `artifacts` 允许只读引用工作区内任意已存在合法文件 + 实验目录 + Gen UI 目录，拒绝越界逃逸、目录与子代理。
- [x] `ExitPlanMode` 为非阻塞展示工具（`Native` 与 `Intent` 含 `YOLO` 均不进 `pendingInteractions`、不授予 `IntentGrant`），执行后持久化计划文本并结束本轮等待用户自然回复；`Intent` 下实际越界写改删/跨界命令/可写 Worker 派发仍经授权浮层把关且危险命令强制 `user-once`。
- [x] 对话流内方案卡片单源美化渲染、**默认完整展开**、单一自由 `label`、无正则硬拆任务票、无审批按钮与重复弹窗、保留收起/展开/复制/低调侧边栏入口与只读 `artifacts` 点击打开。
- [x] 问答/授权浮层保留 Ticket 02（收起胶囊、草稿保留、倒计时暂停、只读核对旁路）与 T4（并发队列 `1 / N`）全部能力，并完成 4 处打磨：单题隐藏 `< 1 / 1 >`、10 语言包无「忽略」残留、收起胶囊无英文内部句、核对提示改为 placeholder 轻提示。
- [x] 受影响 CLI 测试与 Desktop V4 E2E 完成迁移与实跑通过，`pnpm typecheck`、`pnpm lint`（复核 React Hooks 诊断）、`pnpm architecture:check -- --changed`（0 violations）、`build:no-runtime-assets` 与 `build-desktop-agent-cli.mjs` 全部通过。

## Blocked by

- [05b — `Native` / `Intent` 双模式治理重构、独立实验目录与体验调优收口（T1–T5）](05b-dual-mode-governance-and-tuning.md)

## Implementation Handoff（执行顺序与精确代码锚点）

> 基线提交：`5fe14d7b`（分支 `calm-sailing-badger`）。开工前先阅读 `.agents/skills/architecture-governance/SKILL.md` 并确认 `pnpm architecture:check -- --changed` 为 0 violations。本票 Step 1（Spec 与工单更新）已完成，**零源码改动**；按以下 Wave 1–3 顺序实施，**禁止 `git push`**。

1. **Wave 1 — Shared + Services + CLI Core / Bootstrap（R1 + R2 核心 + R3 内部原因清理）**
   - **R1 移除 `planArtifactDirectories` 并放开只读 `artifacts`**：
     - `packages/shared/src/validationAppSettings.ts`、`packages/shared/src/protocol.ts`、`packages/shared/src/zcode-protocol/index.ts`、`packages/services/src/node.ts`
     - `apps/zcode-cli/packages/bootstrap/src/zcode-protocol/server-operations.ts`、`server-types.ts`
     - `apps/zcode-cli/packages/core/src/runtime/types.ts`、`runtime/helpers/runtime-tools.ts`、`tool/executor/{call-runner,impl,types}.ts`
     - `apps/zcode-cli/packages/core/src/permission/plan-mode-policy.ts`（更新 `resolvePlanReviewArtifactPath`：工作区内任意已存在合法文件 + 实验目录 + Gen UI 目录，保持 `realpath` 防逃逸、目录排除与拒子代理）
   - **R2 `ExitPlanMode` 改非阻塞展示 + 结束本轮控制**：
     - `apps/zcode-cli/packages/core/src/tool/handlers/plan-mode.ts`：`exitPlanModeToolEntry` 设为 `requiresUserInteraction: false`、`needsApproval: false`；`exitPlanModeHandler` 不再校验审批动作/`artifactVersion`/不再授予 `IntentGrant`，持久化计划文本后返回明确非阻塞展示结果并附结束本轮 turn control（防止同轮模型直接改源码）；`formatExitPlanModeModelContent` 告知模型已向用户展示并等待自然回复。
     - `apps/zcode-cli/packages/core/src/permission/service.ts`：更新交互类注释与放行分支（`requiresUserInteraction: false` 后 `ExitPlanMode` 不再生成 `Tool ExitPlanMode requires user interaction`）；同时检查 `AskUserQuestion` 等仍走 `requiresUserInteraction` 的原因文案。
     - 提示词同步（遵循 `system-prompt-contract.md`，全英文，不改冻结 `system[0..2]`）：`apps/zcode-cli/packages/core/src/tool/handlers/plan-mode-prompts.ts`、`ask-user-question.ts`、`skill.ts`（`review_gate` 桥接改为非阻塞展示并等待自然回复）、`runtime/helpers/runtime-reminders.ts`、`context/dynamic-sections.ts`。
   - **CLI 测试同步**：更新 `plan-artifact-directory-injection.test.ts`、`plan-artifact-permission.test.ts`、`plan-mode-tool.test.ts`、`permission-service.test.ts`、`runtime-reminders.test.ts`、`product-projection.test.ts`、`skill-tool.test.ts`、`tool-contracts.test.ts` 等受影响回归。

2. **Wave 2 — UI 单源方案卡片、Settings 清理与浮层细节打磨（R1 UI + R2 UI + R3 UI）**
   - **R1 UI**：`packages/ui/src/SettingsPage.tsx`、`packages/ui/src/settingsPageHelpers.tsx`、`packages/ui/src/settings-search/settingsSearchIndex.ts`、`packages/ui/src/i18n/locales/*.ts`（移除 `planArtifactDirectories` 编辑器、搜索索引与 10 语言包死 key）。
   - **R2 UI**：
     - `packages/ui/src/ToolCallBlocks/renderers/switch-mode.tsx`：升级为消息流内**默认完整展开**的突显文档卡片（柔和边框与背景、`MessageResponse` 美化 Markdown、头部单一自由 `label` 标签、右上角「收起 / 展开」+ 低调的「在侧边栏打开」图标 +「复制」、底部可点击只读 `artifacts` 列表；不再压到 `max-h-64` 渐隐截断或挂中间白色「查看完整计划 →」悬浮大按钮）。
     - `packages/ui/src/lib/planToolCall.ts`：补充 `label` 与 `artifacts` 提取，**删除** `parsePlanReviewTickets` 等正则硬拆任务票函数。
     - `packages/ui/src/ElicitationDialog.tsx`：卸载 `PlanReviewSummary` 与计划审批动作分支，仅保留问答交互逻辑。
   - **R3 UI**：
     - `packages/ui/src/ElicitationDialog.tsx`：`questions.length <= 1` 时隐藏 `< 1 / 1 >` 翻页器。
     - `packages/ui/src/i18n/locales/*.ts`：将 10 语言包的 `chat.elicitation.dismiss` 清理为明确的取消语义（清除中文「忽略」）。
     - `packages/ui/src/v4/V4InteractionDialogs.tsx`：收起胶囊与并发队列摘要过滤/替换 `Tool <name> requires user interaction` 内部英文回退，改用清晰可读的本地化摘要与工具名。
     - `packages/ui/src/v4/ConversationComposer.tsx`：移除常驻一整行 `v4-verify-mode-banner` 空提示（仅在 `verifySendDisabled`、`verifyQuestionPending`、`verifyQuestionFailed` 或 `verifyAnswer.trim()` 非空时显示紧凑反馈区），将核对提示移入输入框 placeholder 轻提示（不改变收起态只读核对路由语义）。

3. **Wave 3 — 受影响 Desktop V4 E2E 迁移、全门禁与重打包**
   - 核查并迁移以下受影响 E2E 及对应 fixtures：
     - `packages/desktop/test/e2e/conversation-session/conversation-session-plan-review-gate-artifact-version.test.ts`
     - `packages/desktop/test/e2e/conversation-session/planning/conversation-session-generic-review-card.test.ts`
     - `packages/desktop/test/e2e/conversation-session/remote/mobile/conversation-session-plan-review-gate-dual-end.test.ts`
     - `packages/desktop/test/e2e/conversation-session/manual-review/pending/conversation-session-plan-review-gate-{actions,save-only,skill-bridge,stages}.test.ts`
     - `packages/desktop/test/e2e/conversation-session/permissions/manual-review/pending/conversation-session-plan-review-gate-collapse-verify.test.ts`
     - `packages/desktop/test/e2e/settings/agent/manual-review/pending/settings-plan-defaults.test.ts`
     - `packages/desktop/test/e2e/conversation-session/manual-review/pending/conversation-session-{collapsed-verify,ask-user-question-collapse-capsule}.test.ts`
   - 验证覆盖：非阻塞方案卡片默认展开美化 Markdown / 单一自由 `label` / 无正则任务票 / 无审批按钮 / 无底部横条 / 收起展开与侧边栏入口 / 只读 `artifacts` 打开 / 自然回复续轮；问答浮层单题隐藏 `1 / 1` / 无「忽略」 / 收起胶囊无英文内部句 / placeholder 轻提示与禁用态反馈。
   - **Windows 运行提示**：前置仓库指定 Node `24.14.0`（`F:\Temp\UserTemp\zcode-calm-badger-node-24.14.0\node_modules\node-win-x64\bin`），跑 Desktop V4 E2E 时必须清除 `ELECTRON_RUN_AS_NODE` 环境变量（否则 Electron 以 Node 模式启动报错 `DevToolsActivePort file doesn't exist`）。
   - 执行全门禁：`pnpm typecheck`、`pnpm lint`（复核改动 React 文件的 `react/exhaustive-deps` 与 `react/rules-of-hooks` 诊断）、`pnpm --dir apps/zcode-cli lint`、`pnpm architecture:check -- --changed`、`pnpm run docs:stale-phrases:check`、受影响 CLI Vitest 与 Desktop V4 E2E；最后重建 `pnpm --filter @zcode/desktop build:no-runtime-assets` 与 `node scripts/build-desktop-agent-cli.mjs`。
   - 全部通过后勾选 AC 并将 `Status:` 改为 `done`（不要自行 `git push`）。

## Progress

- 2026-12-22：完成 Step 1（正式 Spec：`plan-mode-approval-boundary.md`、`16-plan-mode.md`、`ask-user-question-auto-resolution.md`；父票 `01` 与工单台账 `issue-tracker.md`；新建工单 `05c`；零源码改动，交接执行模型实施）。
- 2026-12-22：完成 Wave 1–3 实施（Ticket 05c R1–R3）。Wave 1：全链路移除 `planArtifactDirectories`（旧 `setting.json` 残留字段由 `appSettingsSchema` strip 兼容忽略）；`ExitPlanMode` 改为非阻塞展示（`requiresUserInteraction:false`/`needsApproval:false`/`allowedInPlanMode:true`、`disallowedToolsAlwaysApply` 保留硬禁用、`artifacts` 放开为工作区内任意已存在合法文件 + 实验目录 + Gen UI 目录并保留 realpath/目录/子代理防护、`presented:true`/`approved:false` 与 `plan_presented` turn control）；同步 `plan-mode-prompts.ts`、`ask-user-question.ts`、`skill.ts`、`runtime-reminders.ts`、`dynamic-sections.ts`。Wave 2：移除 Settings 规划文档目录编辑/搜索/10 语言包 key；`SwitchModeToolCallBlock` 单源默认完整展开卡片（`MessageResponse`、单一自由 label、收起/展开、侧边栏入口、复制、只读 artifacts）；`planToolCall.ts` 补充 label/artifacts 并删除正则拆票；卸载 `ElicitationDialog` 计划审批分支与单题 `< 1 / 1 >`；10 语言包 `chat.elicitation.dismiss` 统一取消语义；收起胶囊/队列摘要过滤内部英文 `Tool <name> requires user interaction`；`ConversationComposer` 核对提示改 placeholder 轻提示并仅在禁用/进行中/失败/有回答时显示紧凑状态区。Wave 3：迁移并实跑受影响 Desktop V4 E2E（generic-review-card、artifact-version、dual-end、plan-review-gate-{actions,save-only,stages,skill-bridge,collapse-verify}、settings-plan-defaults、ask-user-question-collapse-capsule、collapsed-verify 及权限/工作流收起核对），并同步迁移旧 plan approval/feedback/directory-order/file-compact/session-switch-restore E2E。门禁：root `pnpm typecheck`、`pnpm lint`（0 errors）、`pnpm --dir apps/zcode-cli lint`（0 errors）、`pnpm architecture:check -- --changed`（0 violations）、`pnpm run docs:stale-phrases:check`、受影响 CLI Vitest（core 386/388 通过，2 项为基线已有的 Bash adb 描述不匹配；受影响 bootstrap 套件仅 1 项基线已有的 Windows 不可用 shell 初始化时序断言失败，其余全部通过）、E2E 全过；已重建 `build:no-runtime-assets` 与 `build-desktop-agent-cli.mjs`。
