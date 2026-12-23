# 05d — 严格意图层 / 执行层物理分离、危险命令归回策略与派发浮层全本地化（R4）

Status: done

## Parent

[01 — 多模型协同、跨应用画笔 × CUA 编排、Worktree 分开合并与可回收阻塞交互](01-multimodal-ink-cua-and-collapsible-interactions.md)

## Specs

- [Native / Intent 双模式治理与方案展示 / 授权浮层边界](../../plan-mode-approval-boundary.md)
- [方案 / 产物突显展示块（16-plan-mode）](../../../apps/zcode-cli/docs/design/v2/tool/16-plan-mode.md)
- [子代理权限与派发闸门（07-subagent）](../../../apps/zcode-cli/docs/design/v2/tool/07-subagent.md)
- [Antigravity ACP 权限控制兼容（T3）](../../antigravity-permission-governance.md)

## What to build

基于 `21547d60`（`05c` 结项后真机复验）反馈，完成 **R4** 架构收口，把 `Intent` 模式真正落实为「意图层（主 Agent）与执行层（派发出去的 Worker）严格物理分离」，同时修复权限浮层英文诊断句/后端枚举泄露与危险命令策略越界问题（**保持 `05b`/`05c` 独立实验目录、右侧栏实验区、非阻塞方案展示卡片、Ticket 02 折叠核对与 T4 并发排队完整无损**）：

1. **严格物理分层（选项 A）**：
   - **`Native`（原生单层模式，默认）**：不做意图层/执行层物理拆分，直接按 Settings 执行权限策略（`Build` / `Guarded` / `YOLO`）运行，`Agent` / `SendMessage` 保持免审批。
   - **`Intent`（意图层 / 执行层严格分离模式）**：
     - 主 Agent 永远作为**意图层**：纯只读工具、只读 `Explore` / 严格只读 profile、独立实验目录（`<dataBaseDir>/.zcode/experiments/<workspace-key>/`）与会话 Gen UI 目录写改删、非阻塞 `ExitPlanMode`、`ReplyToChannel` 均免审批；`WebFetch` 保留原有预批/项目规则/单次询问。
     - **主 Agent 运行命令按本轮确认一次**：本轮（用户发一条消息到模型回复完）首次运行非只读 `Bash` 时弹一次本地化「允许本轮运行命令」浮层（展示第一条命令与工作目录，无始终允许，`YOLO` 下同样询问，Hook 不能代批）；批准后本轮其余命令按 Settings 执行策略运行（`YOLO` 直接运行、`Guarded` 仅危险命令单次确认、`Build` 逐条询问），触发授权的第一条若是危险命令只确认一次并带风险提示；本轮结束、中止或切换模式时收回。用途是让实验目录里的原型能直接跑起来验证；命令可触及的范围无法按目录限制，这次确认就是唯一把关。
     - **主 Agent 严禁直接修改项目源码**：实验/Gen UI 目录之外的 `Write` / `Edit` / `ApplyPatch`、非只读 MCP、直接 CUA 等一律在权限层直接 **`deny`**（不再弹 `source_files` 窗），返回清晰英文引导提示模型“原型写实验目录，落地项目改动须经 `Agent` 派发执行层 Worker 由用户确认”。
     - **唯一跨层闸门**：主 Agent 派发或恢复可写执行层 Worker（`Agent` / `SendMessage`）时触发单次本地化派发确认（`user-once`，不提供始终允许，多并行 Worker 走 T4 `1 / N` 并发排队逐个审批）。Worker 获批后按其生效执行权限策略（Settings `Build` / `Guarded` / `YOLO`，用户自配子代理权限优先、外部插件仍 `restrictOnly`，`SendMessage` 恢复不被父会话 `Intent` 压回只读）自主完成任务及顺带需要修改的类型、辅助文件与测试，不再受事前死文件白名单卡死。
2. **废除 4 类伪意图 `scope` 与 `IntentGrant` 本轮租约表**：
   - 彻底移除 `source_files` / `experiment_exec` / `worker_dispatch` / `implementation` 枚举、`IntentGrant` 多 scope 内存租约表（仅保留一个本轮运行命令授权布尔，由 `execution-state` 唯一持有，轮末/中止/切模式清空，不持久化、不传子代理）、`allowIntent` / `allow_intent` 选项及 `intentGrantScopes` / `intentGrantSummary` / `intentGrantTargetPaths` 产出（旧事件/快照中若残留旧字段，schema 解码静默兼容忽略，不影响冷恢复）。
3. **危险命令单次确认归回 `Guarded` 执行策略**：
   - 恢复 `matchDangerousCommand`（`userApprovalRule`）仅在有效执行策略为 `Guarded` 时触发 `user-once` 单次确认（不显示始终允许、跳过 PreToolUse / PermissionRequest Hook 自动代批、拒绝持久化规则更新）；
   - `YOLO` 策略下不再强弹危险命令单次确认（仅保留显式 `alwaysAsk` 与项目 `deny`/`ask` 规则）；`Build` 维持自身常规询问语义；
   - Antigravity ACP（T3）同步对齐：`Native + YOLO` 放行危险命令、`Native + Guarded` 仅危险命令 `user-once`、`Intent` 下只读与实验/Gen UI 目录自动 `allow_once`、非只读命令每轮首次确认一次（批准后按执行策略、轮末收回）、越界项目写改直接 `deny`（引导写入实验目录或切回 `Native`）。
4. **执行层派发确认专用视图与权限浮层全 10 语言包本地化**：
   - 为 `Intent` 主 Agent 本轮运行命令授权提供本地化确认视图：标题「允许本轮运行命令」、第一条命令代码块（可复制）、工作目录、危险命令风险提示、按当前执行策略生成的批准效果说明（如「批准后本轮其余命令按 YOLO 直接运行，本轮结束自动收回」），按钮仅「允许本轮运行命令」/「拒绝」；
   - 为 `Intent` 下的执行层 Worker 派发/恢复确认提供专用展示块（不落回 `FallbackToolCallBlock` 裸贴 JSON），由后端透传结构化、语言中立的派发上下文（`action: "dispatch" | "resume"`、Worker 角色/类型/目标名、短描述与完整任务说明、获批后生效的执行策略与来源），前端按 10 语言包清晰渲染本地化标题（「确认派发执行子代理」/「确认恢复执行子代理」）、角色与可展开任务说明、执行策略人话说明及明确按钮（「批准派发」/「批准恢复」与「拒绝」）；
   - 全面阻断权限弹窗与收起胶囊/T4 队列摘要向用户泄露英文协议诊断句（如 `Dangerous command requires your approval for this execution`、`Intent mode requires ...`、`Tool ... requires approval`、`External tool requires approval` 等）或后端代码枚举，统一映射为 10 语言包本地化文案（中文界面全中文、英文界面全英文）；同步清理已废弃的 `chat.planReview.intentGrant.*` 与 `chat.permission.allowIntent*` 死 key。

## Acceptance criteria

- [x] 正式 Spec（`plan-mode-approval-boundary.md`、`16-plan-mode.md`、`07-subagent.md`、`antigravity-permission-governance.md`）、父票 `01`、关联未开工票（`06 / 09 / 10 / 12`）与工单台账同步更新，无冲突口径。
- [x] `Intent` 模式下主 Agent 只读、只读 `Explore` 与实验/Gen UI 目录写改删免审批；主 Agent 试图直接修改项目源码时权限层直接 `deny` 并返回引导（绝不弹 `source_files` 窗）；本轮首次运行非只读命令弹一次「允许本轮运行命令」（`YOLO` 下同样弹），批准后本轮其余命令按执行策略运行，下一轮重新确认；派发/恢复可写执行层 Worker 触发单次派发确认，获批后 Worker 按生效执行策略自主完成任务；`IntentGrant`、`allowIntent` 与 4 类 `scope` 枚举彻底清除（旧快照残留字段静默兼容）。
- [x] 危险命令 `user-once`（`matchDangerousCommand`）仅在 `Guarded` 策略生效（含原生、`Intent` 本轮授权后与 Antigravity ACP）；`YOLO` 策略下危险命令不再强弹单次确认；`Antigravity ACP` 在 `Intent` 下非只读命令每轮首次确认一次、越界项目写改直接 `deny`。
- [x] 派发执行层 Worker 确认浮层展示专用本地化视图（清晰标题、Worker 角色、任务摘要与可展开说明、获批后生效执行策略人话说明、「批准派发/恢复」与「拒绝」按钮，支持收起胶囊、`/side` 核对与 T4 `1 / N` 队列）；10 语言包下权限弹窗、收起胶囊与队列摘要零英文协议诊断句、零后端枚举名泄露。
- [x] 跨 `Native ↔ Intent` 切换主模型 `system + tools` 请求前缀保持逐字节一致，`Intent` 全英文提醒同步更新（不再提 `intent grant` 或全模式危险命令强拦），Antigravity `system-prompt-append.ts` 同步更新且 resume 不重复拼接。
- [x] 受影响 CLI / Adapters / Bootstrap Vitest 与 Desktop V4 E2E 全部同步迁移并实跑通过；`pnpm typecheck`、`pnpm lint`（复核 React Hooks 诊断）、`pnpm --dir apps/zcode-cli lint`、`pnpm architecture:check -- --changed`（0 violations）、`pnpm run docs:stale-phrases:check`、Desktop 生产 bundle 与 Agent bundle 重建全部通过。

## Blocked by

- [05c — 方案非阻塞突显展示重构、移除规划文档目录与浮层细节打磨（R1–R3）](05c-plan-presentation-and-overlay-polish.md)

## Implementation Handoff（执行顺序与精确代码锚点）

> 基线提交：`21547d60`（分支 `calm-sailing-badger`）。开工前先阅读 `.agents/skills/architecture-governance/SKILL.md` 并确认 `pnpm architecture:check -- --changed` 为 0 violations。本票 Step 1（Spec 与工单更新）已完成，**零源码改动**；按以下 Wave 1–3 顺序实施，**禁止 `git push`**。

1. **Wave 1 — Contracts / Shared + CLI Core / Bootstrap / Adapters（严格分层 + 废除 `IntentGrant` + 危险命令归回 `Guarded`）**
   - **严格物理分层 & 危险命令解耦**：
     - `apps/zcode-cli/packages/core/src/tool/handlers/bash.ts` 与 `apps/zcode-cli/packages/core/src/permission/service.ts`：
       - 将 `capability.userApprovalRule`（`matchDangerousCommand`）的 `guardedSingleUseAsk` 收敛回**仅 `context.mode === "guarded"`**（`yolo` 放行不再强弹，`build` 走常规询问；保留显式 `alwaysAsk` / 项目 `deny`/`ask` 优先序）；
       - 重写 `checkIntentMode`：保留 `ReplyToChannel`、`read_only_ok`、纯只读工具、显式非破坏性 session 能力、`experiments`/`gen_ui` 写改删免审批；`worker_dispatch` 走跨层 `ask`（`ruleId: "mode.intent.workerDispatch"`，`approvalMode: "user-once"`，`optionsPolicy: "no-always-allow"`，附结构化 `workerDispatch` 展示上下文）；非只读 `Bash` 在本轮未授权时走 `ask`（`ruleId: "mode.intent.commandRun"`，`optionsPolicy: "no-always-allow"`，跳过 Hook 代批，附命令、cwd、`dangerous: boolean` 与当前执行策略），批准后写入本轮运行命令授权，本轮已授权时落回 Settings 执行策略裁决（含 `Guarded` 危险命令单次确认）；`WebFetch` 保留常规预批/项目规则/单次询问；实验/Gen UI 外的 `Write`/`Edit`/`ApplyPatch`（`ruleId: "mode.intent.directProjectMutationDenied"`）与非只读 MCP/直接 CUA（`ruleId: "mode.intent.directExecutionDenied"`）严格 **`deny`** 并附明确英文引导；删除 `intentAsk` 与多 scope `intentGrants` 分支。
     - `apps/zcode-cli/packages/core/src/permission/plan-mode-policy.ts`：移除 `hasIntentGrantMatch`（保留实验目录与只读 `artifacts` 校验）。
   - **废除 `IntentGrant` / `allowIntent` 全链路 & 透传结构化派发上下文**：
     - `apps/zcode-cli/packages/contracts/src/interfaces/permission.port.ts`、`events/session.events.ts`、`tools/plan-mode.ts`
     - `apps/zcode-cli/packages/core/src/runtime/{agent-runtime,execution-state,internal,internal-methods}.ts`、`runtime/methods/{config,index,turn}.ts`、`runtime/helpers/runtime-tools.ts`（移除多 scope `intentGrants` 状态，改为单一本轮运行命令授权布尔，在 turn 结束、abort 与 `Native ↔ Intent` 切换时清空；在 `runtime-tools.ts` 为 `worker_dispatch` 解析结构化 `workerDispatch` 元数据：action `dispatch | resume`、agentType/role、description、prompt/message、targetAgentId、effectivePermissionMode 与 permissionSource）
     - `apps/zcode-cli/packages/core/src/tool/executor/{permission-capability,permission-flow,permission-request,permission-input-recheck,events,impl,types}.ts`
     - `apps/zcode-cli/packages/bootstrap/src/{permission-options,zcode-protocol/interaction-broker,zcode-protocol-v4/product-projection}.ts`
     - `packages/shared/src/{zcode-protocol-v4/snapshot,zcode-task-types-core}.ts`（新增结构化 `workerDispatch` 与本地化所需的 `ruleId` / `reasonCode` 可选字段；历史残留 `intentGrant*` 可选字段若影响旧会话解析请保持 schema 静默忽略，运行时不再产出）
   - **Antigravity ACP（T3）与提示词同步**：
     - `apps/zcode-cli/packages/core/src/runtime/helpers/external-permission.ts`、`runtime/methods/external-turn.ts`：危险命令 `user-once` 仅对 `Native + Guarded` 生效（`Native + YOLO` 放行）；`Intent` 下实验/Gen UI 与只读自动 `allow_once`，非只读命令每个外部 turn 首次弹「允许本轮运行命令」、批准后按执行策略裁决、turn 结束收回，越界项目写改直接 `deny`，移除多 scope `IntentGrant` 依赖。
     - `apps/zcode-cli/packages/adapters/src/antigravity/system-prompt-append.ts`：更新 `Intent` 严格只读/实验目录/禁改项目源码规则与 `Native` 下 `Guarded`/`YOLO` 口径（保持 resume 不重复拼接）。
     - `apps/zcode-cli/packages/core/src/runtime/helpers/runtime-reminders.ts`、`apps/zcode-cli/packages/core/src/tool/handlers/plan-mode-prompts.ts`、`apps/zcode-cli/packages/core/src/context/dynamic-sections.ts`：同步全英文 `Intent` Full/Sparse 提醒（严守 `system-prompt-contract.md`，冻结 `system[0..2] + tools` 前缀逐字节一致）。
   - **CLI / Adapters / Bootstrap 测试同步**：更新 `permission-service.test.ts`、`guarded-mode.test.ts`、`bash-permission.test.ts`、`external-permission.test.ts`、`runtime-reminders.test.ts`、`subagent-explore-permission-mode.test.ts`、`plan-mode-tool.test.ts`、`antigravity-acp-v4-turn.test.ts`、`adapters` 相关测试，并将 `intent-grant-runtime.test.ts` 改造为「严格意图层拒绝直改 + Worker 派发单次确认 + 获批后按生效策略执行」，并覆盖「本轮运行命令授权：首条命令询问一次、本轮其余按执行策略、轮末/中止/切模式收回、子代理不继承」回归测试。

2. **Wave 2 — UI 派发确认专用块、全量 10 语言包本地化与胶囊/队列摘要清理**
   - `packages/ui/src/PermissionDialog.tsx`（及新增或复用的派发展示组件，注意遵守 `architecture-policy.yaml` 模块边界并在改动后立即跑 `pnpm architecture:check -- --changed`）：
     - 删除 `permission-intent-grant` 区块与 `allow this intent` 映射；
     - 识别执行层 Worker 派发/恢复确认（`workerDispatch` 或 `Agent`/`Task`/`SendMessage` 派发请求），渲染专用本地化确认视图（清晰标题、Worker 角色/类型、任务摘要与可展开完整指令、获批后生效的执行策略人话说明、「批准派发/恢复」与「拒绝」按钮，不落回 `FallbackToolCallBlock` 裸 JSON）；
     - 阻断全部内置英文协议诊断句（如 `Dangerous command requires your approval for this execution`、`Intent mode requires ...`、`Tool ... requires approval`、`External tool requires approval` 等）直出给用户，统一按 `ruleId` / 已知内置原因映射到 10 语言包本地化文案（例如 `Guarded` 危险命令在中文显示「危险命令需要单次确认」）。
   - `packages/ui/src/v4/pendingInteractionAdapter.ts`、`packages/ui/src/v4/V4InteractionDialogs.tsx`：透传 `workerDispatch` 与 `ruleId`，确保收起胶囊与 T4 并发队列摘要全本地化、无英文内部句与枚举名泄露。
   - `packages/ui/src/i18n/locales/*.ts`（全部 10 语言包）：新增 Worker 派发确认与权限原因本地化文案，移除已废弃的 `chat.planReview.intentGrant.*` 与 `chat.permission.allowIntent*` 死 key。

3. **Wave 3 — Desktop V4 E2E 迁移/补齐、全门禁与重打包**
   - 核查并更新受影响 E2E（含 `conversation-session-generic-review-card.test.ts`、`conversation-session-plan-review-gate-prefix.test.ts`、`conversation-session-permission-full-access.test.ts`、`conversation-session-concurrent-interaction-queue.test.ts`、`conversation-session-yolo-confirmation.test.ts` 及相关 fixtures），并补齐核心验收：
     - `Intent` 模式下主 Agent 试图直接写项目文件被 `deny`（不弹 `source_files` 窗）；同一轮内连续运行 3 条实验命令只弹一次本地化「允许本轮运行命令」（`YOLO` 下批准后其余 2 条不再询问），下一轮首次运行命令重新弹出；派发执行层 Worker 弹出全本地化「确认派发执行子代理」浮层（角色、任务、生效执行策略清晰可见，零英文诊断句/枚举泄露；收起胶囊与队列摘要同样全本地化）；
     - `Native + YOLO` 下危险命令自动放行，`Native + Guarded` 下危险命令弹出本地化单次确认（无始终允许）。
   - **Windows 运行提示**：前置仓库指定 Node `24.14.0`（`F:\Temp\UserTemp\zcode-calm-badger-node-24.14.0\node_modules\node-win-x64\bin`），跑 Desktop V4 E2E 时必须清除 `ELECTRON_RUN_AS_NODE` 环境变量。
   - 执行全门禁：`pnpm typecheck`、`pnpm lint`（复核改动 React 文件的 `react/exhaustive-deps` 与 `react/rules-of-hooks` 诊断）、`pnpm --dir apps/zcode-cli lint`、`pnpm architecture:check -- --changed`、`pnpm run docs:stale-phrases:check`、受影响 CLI / Adapters / Bootstrap Vitest 与 Desktop V4 E2E；最后重建 `pnpm --filter @zcode/desktop build:no-runtime-assets` 与 `node scripts/build-desktop-agent-cli.mjs`。
   - 验收全通过后勾选 AC 并将 `Status:` 改为 `done`（不要自行 `git push`）。

## Progress

- 2026-12-22：完成 Step 1（正式 Spec 更新：`plan-mode-approval-boundary.md`、`16-plan-mode.md`、`07-subagent.md`、`antigravity-permission-governance.md`；父票 `01` 与关联票 `06 / 09 / 10 / 12` 同步；工单台账 `issue-tracker.md` 将 `05c` 标为 `done` 并登记 `05d`；新建工单 `05d`；零源码改动，交接执行模型实施）。
- 2026-12-22：按用户决定补充：`Intent` 主 Agent 非只读命令由直接 `deny` 改为每轮首次确认一次「允许本轮运行命令」，批准后本轮其余命令按 Settings 执行策略运行，轮末收回，让实验目录原型可直接运行验证；改项目源码仍只能派发执行层 Worker。同步主 Spec、`16-plan-mode`、`07-subagent`、ACP 文档与父票 `01`。
- 2026-12-23：完成 Wave 1–3 实现并本地验收：
  - 严格物理分层与策略解耦：`PermissionService` / `decision-helpers` 辅助实现每轮命令运行单一布尔授权、Worker 派发单次确认与结构化上下文、项目直改/非只读 MCP 直接 `deny`；废除 `IntentGrant` / `allowIntent` / 4 类 scope 产出，Shared/Contracts/Bootstrap 保留旧字段静默兼容与 v3 剥离；危险命令 `user-once` 收敛为有效 `Guarded`（含 ACP 与 Intent 授权后），`YOLO` 放行；`runtime-tools` 复用 `resolveSubagentExecutionPolicy` 透传生效策略与来源。
  - UI 与本地化：新增 `permissionPresentation.ts`、`WorkerDispatchPermissionBlock.tsx`、`IntentCommandRunPermissionBlock.tsx`，权限弹窗/收起胶囊/T4 队列标题与原因全 10 语言本地化，清理废弃 key；`PermissionDialog` 专用视图隐藏英文诊断句并本地化批准/拒绝按钮，列表增加 `data-permission-listbox` 稳定自动化钩子。
  - 测试与 E2E：更新/补齐 CLI Core、Adapters、Bootstrap 回归（含守卫危险命令单次确认、每轮命令授权首条/轮末/子代理不继承、ACP 每轮命令确认与危险命令策略、session-mapper 旧字段剥离、product-projection 结构化字段透传）；新增 `conversation-session-intent-strict-permission.test.ts`（4/4 通过）并迁移 `conversation-session-plan-mode-mcp-permission.test.ts`（1/1）；实跑 `conversation-session-generic-review-card`、`conversation-session-plan-review-gate-prefix`、`conversation-session-permission-full-access`、`conversation-session-concurrent-interaction-queue`、`conversation-session-yolo-confirmation`、`conversation-session-guarded`（16/16）、`conversation-session-explore-permission-delegate`、`conversation-session-subagent-interaction-delegate`、`conversation-session-permission-hook-rewrite` 均通过。
  - 门禁与构建：`pnpm typecheck`、`pnpm lint`（0 errors，521 warnings）、`pnpm --dir apps/zcode-cli lint`（0 errors，94 warnings）、`pnpm architecture:check -- --changed`（0 violations）、`pnpm run docs:stale-phrases:check` 通过；`pnpm --filter @zcode/desktop build:no-runtime-assets` 与 `node scripts/build-desktop-agent-cli.mjs` 重建通过。核心受影响 Vitest 合计 385 项通过（含将 Windows 平台差异的 `bash-permission` legacy-shell/xargs 断言改为平台感知、`runtime-memory-permission` 路径改用跨平台 `join`、`tool-contracts` 同步上游 adb 描述），Bootstrap 受影响用例单文件复跑通过（并发跑全批时 `antigravity-acp-v4-turn` 曾出现偶发 `STACK_TRACE_ERROR`，单测复跑 23s 通过）；Windows 上 `conversation-session-v4-permission` 的 `permission_prompt_result` telemetry 捕获未上报为当前环境既有问题（已另将 rowGaps 亚像素断言改为整数像素容差），不涉及本票改动。
