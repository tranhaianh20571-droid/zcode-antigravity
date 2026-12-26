# Intent 文档修改总卡、移除外部实验区与验收闭环 Spec

Status: ready-for-agent
更新日期：2026-12-26
基线：`fd30c31a`

关联文档：
- [docs/plan-mode-approval-boundary.md](../plan-mode-approval-boundary.md)（Native / Intent 双模式治理与授权浮层总边界）
- [docs/antigravity-permission-governance.md](../antigravity-permission-governance.md)（Antigravity ACP 权限治理）
- [docs/specs/intent-worker-separation-and-antigravity-orchestration.md](intent-worker-separation-and-antigravity-orchestration.md)（Intent 专属 Worker 分离与 Antigravity `zcode-host` 编排）
- [docs/specs/worker-optional-worktree-isolation.md](worker-optional-worktree-isolation.md)（Worker 按需 Worktree 隔离与验收合并）
- [docs/specs/gen-ui-native-visualize-and-shared-sandbox.md](gen-ui-native-visualize-and-shared-sandbox.md)（Gen UI 沙箱与纯文件 Bash 边界）
- 实施工单：
  - [01 — 移除外部实验区与外迁 ExitPlanMode 计划存储](../issues/intent-doc-edit-gate/01-remove-experiments-and-migrate-plan-storage.md)
  - [02 — Intent 文档总卡 Core 授权、物理删除与 Antigravity 桥接](../issues/intent-doc-edit-gate/02-intent-doc-edit-core-and-antigravity-bridge.md)
  - [03 — 文档修改总卡 UI、部分勾选批准与 10 语言本地化](../issues/intent-doc-edit-gate/03-intent-doc-edit-permission-card-ui.md)
  - [04 — 修复 RequestDocEdit 30s 超时与漏传 abortSignal/toolCallId 导致重复弹总卡](../issues/intent-doc-edit-gate/04-fix-doc-edit-timeout-and-abort-signal.md)

---

## 1. 背景与目标

此前 `Intent` 模式通过 `<dataBaseDir>/.zcode/experiments/<workspace-key>/` 外部实验区提供「任意扩展名免审批写/改/删」，带来四个结构性问题：

1. **讨论期仍会“偷跑进入执行态”**：主 Agent 仅被挡在项目源码树外，但手里仍握着无阻力任意文件写盘通道，容易在纯讨论阶段自行在实验区写出整套代码实现，打断思考节奏、浪费 Token 并引发二次搬运；
2. **与 Gen UI 能力重叠且维护面重**：视觉原型/交互示意图已由会话私有、免审批且自带离屏体检与内联渲染的 Gen UI（`::visualize`）承担，外部实验区额外维护 500+ 行右侧栏面板、5 个文件服务接口与 14+ 测试文件；
3. **写正式方案文档受阻**：意图层高频需要直接维护仓库内的 `docs/specs/*.md`、`docs/issues/*.md`、`README.md` 等文档，此前仓库文档被一刀切 `deny`，若派 Worker 写文档则沦为主模型把全文塞进 `prompt` 让 Worker 代抄；
4. **`ExitPlanMode` 隐蔽污染仓库 Git**：`resolveApprovedPlanFilePath` 将 `plan-<sessionId>.md` 写入 `<workspaceRoot>/.zcode/plans/`，而根目录 `.gitignore` 未忽略 `.zcode/`，每次展示方案卡片都会制造未跟踪文件。

本 Spec 收口为一套清晰、克制、双引擎（原生 + Antigravity）一致的最终治理模型：
1. **彻底移除外部实验区**（目录、服务、右侧栏面板、纯文件 Shell 实验区放行与提示词引用）；**Gen UI 独立免审不变**；
2. **引入 Intent 文档修改总卡机制**：主 Agent 讨论期 **0 静默写盘**；允许操作工作区内精确纯文档白名单（`.md` / `.mdx` / `.txt` / `.mmd` / `.mermaid`）的**新建 / 修改 / 删除**，但必须先经总卡一次性申报 `why` + 文件清单及逐项 `how`、获用户批准后执行；
3. **业务代码与工程配置严格归执行层 Worker**（或用户手动切换输入框 `Native` 模式），**绝不对业务代码引入事前文件硬白名单**，不损害 Worker 内部 ReAct 闭环质量；
4. **明确 `ExitPlanMode` 分工并外迁落盘目录至 `<dataBaseDir>/.zcode/plans/`**，根治仓库污染；
5. **明确 Intent 主模型对 Worker 产出的三层验收闭环**，保留现有非只读 Bash 三选项确认但收紧口径，绝不为构建/测试命令开主模型免审后门。

---

## 2. 产品规则

### 2.1 彻底移除外部实验区（保留 Gen UI 独立免审）
- 移除 `<dataBaseDir>/.zcode/experiments/<workspace-key>/` 路径推导、文件服务接口、右侧栏 `WorkspaceFileTree` 的「项目文件 / 实验区」切换及 `WorkspaceExperimentsPanel`、10 语言包对应文案、CLI runtime/tool/permission/adapter 中的 `experimentsDirectory` 透传及提醒文本。
- `classifyIntentAllowedSandboxShellCommand` 仅保留 `genUiOutputDirectory` 分支，彻底移除 `experimentsDirectory` 分支；`PermissionService.checkIntentMode` 与 `evaluateExternalPermission` 仅对 `gen_ui` 保留免审文件写改删。
- **不触碰历史磁盘数据**：不自动删除用户磁盘上历史遗留的 `<dataBaseDir>/.zcode/experiments/` 文件夹，仅停止新创建、挂载与读写放行。
- **Gen UI（`::visualize`）完全不受影响**：继续使用会话私有 `genUiOutputDirectory`，保留免审批写入、纯文件 Shell 放行、写入静态体检、离屏沙箱预检（`InspectGenUi` / `zcode_inspect_gen_ui`）与有界自动修复。

### 2.2 Intent 仓库纯文档白名单与严格工作区内边界
- **精确扩展名白名单（大小写不敏感，以规范化路径最终扩展名为准）**：
  - 允许：`.md`、`.mdx`、`.txt`、`.mmd`、`.mermaid`。
  - 明确**不包含**：`.html` / `.htm`（交互原型走 Gen UI，生产 HTML 走 Worker）、`.svg`、`.json` / `.yaml` / `.yml` / `.toml` 及一切源码/脚本/无扩展名文件。
- **严格 `workspaceRoot` 内边界（fail-closed）**：
  - 所有申报路径均须先解析为绝对路径（相对路径按 `workingDirectory` 相对解析），再对目标或最近已存在祖先执行 `realpath` 包含校验（拦截 `..` 路径穿越、符号链接逃逸、Windows 联接点逃逸及空字节 `\0`），证明严格落在当前 `workspaceRoot` 内部且不得等于 `workspaceRoot` 本身。
  - 新建文档允许父目录尚不存在（后续落盘时与现有 `Write` 行为一致自动创建父目录），但父链中最近已存在祖先必须位于 `workspaceRoot` 内且不得指向目录外。
  - 若目标路径经 `lstat` 查得为目录或符号链接指向 `workspaceRoot` 外，预检直接拒绝。

### 2.3 先报总卡 → 获批 → 执行（「文档修改总卡」机制）
- **唯一入口（双引擎同构）**：
  - 原生引擎：内置工具 `RequestDocEdit`（常量 `REQUEST_DOC_EDIT_TOOL_NAME = "RequestDocEdit"`）。
  - Antigravity 引擎：`zcode-host` Eager MCP 新增静态工具 `zcode_request_doc_edit`（在 `session/new` 无条件静态注册，运行期 schema 逐字节不变，保护云端 Prompt Cache；经 `classifyAntigravityZcodeHostPermission` 严格 provenance 校验后 ACP 侧直通 `allow_once`，**不弹二次 MCP 权限框**，统一由 Zeno Core 弹唯一一张本地化总确认卡）。
  - **模式约束**：仅在 `Intent` 模式下可用；`Native` 模式下调用直接返回可恢复提示（`Native` 模式按会话执行策略直接使用 `Write`/`Edit`，无需走文档总卡），不弹窗、不写状态；子代理（`runtimeScope === "subagent"`）不可用。
- **入参结构（两引擎完全一致）**：
  - `reason: string`（必填，顶层整体 `why`：1–2 句，跟随用户对话语言说明本次为什么要改这些文档）；
  - `files: Array<{ path: string; operation: "upsert" | "delete"; summary: string; details?: string }>`（必填，1–20 项）：
    - `path`：目标文件路径（推荐工作区相对路径或绝对路径）；
    - `operation`：模型声明意向（`"upsert"` 表示新建或修改，`"delete"` 表示删除）；
    - `summary`：1–3 句简洁改法或删除原因（跟随用户对话语言）；
    - `details`（可选）：较长改动提纲（UI 默认折叠，不把卡面撑爆）。
- **弹卡前全量预检（任一不合规 → 直接返回可恢复错误，零弹窗零副作用）**：
  1. `reason`、`summary` 非空；`files` 为 1–20 项；按规范化绝对路径去重检查（同一路径重复出现或同时声明 `upsert` + `delete` 直接拒）；
  2. 逐项校验路径严格落在 `workspaceRoot` 内且扩展名命中 `.md`/`.mdx`/`.txt`/`.mmd`/`.mermaid`——**只要混入任何非白名单文件（如 `.ts` / `.html` / `.json`）或工作区外路径，立即返回清晰错误引导改派执行层 Worker（或移出非文档项），绝不弹窗**；
  3. 后端直接查磁盘（`lstat` / `stat`）计算客观事实 `actualAction`（**绝不轻信模型口述**）：
     - `operation === "upsert"`：文件不存在 → `actualAction = "create"`（新建）；文件已存在且为普通文件 → `actualAction = "modify"`（修改）；若为目录 → 预检拒；
     - `operation === "delete"`：文件必须已存在且为普通文件（否则预检拒，不弹空删除卡），`actualAction = "delete"`（删除）。
  4. **项目规则优先**：若任一申报路径命中项目显式 `deny` 规则，预检直接拒绝并标明受限路径。
- **用户决策与勾选部分批准**：
  - 总卡展示全部预检通过的文件清单；**不提供** `allowTurn`（允许本轮修改任意文档）或任何持久化「始终允许」选项（`approvalMode: "user-once"`、`optionsPolicy: "doc-edit-batch"`，跳过 `PreToolUse` / `PermissionRequest` Hook 自动代批；v3 legacy 客户端降级为 `"no-always-allow"`）。
  - ≥2 个文件时前端默认全选复选框，允许用户取消勾选部分项后点「批准所选（k / N 个）」；1 个文件时隐藏复选框；若全部取消勾选，主批准按钮禁用。
  - **服务端二次校验防篡改**：broker 从 `V4InteractionAnswer.content` 读取 `approvedPaths?: string[]` 时，严格过滤并仅接受本次服务端预检候选集合中的精确路径（绝不信任客户端传入的任何集合外路径）；缺省 `approvedPaths`（如旧客户端/单文件直接点允许）视为批准本次全部候选项；若最终 `approvedPaths` 为空数组，等价于拒绝。
- **获批后的精准双轨执行**：
  1. **被勾选批准的 `delete` 项 → Core 后端直接安全物理删除**：
     - 原生与 Antigravity 均无专用删文件工具，因此 `RequestDocEdit` / `zcode_request_doc_edit` 在用户批准后，对每个获批的 `delete` 项再次复核 `realpath` 位于 `workspaceRoot` 内 + 扩展名白名单 + 非目录，然后直接调用 `fileSystemPort.removeFile` 物理删除，**绝不把删除路径加入写白名单，也绝不开 Bash/PowerShell 删命令免审白名单**；
     - 删除前若发现已被外部删除（`ENOENT`），按幂等 `already_absent` 记录不崩溃；若遇到文件锁等 IO 错误，在结果中如实上报失败路径与原因，不影响其余已批准项。
  2. **被勾选批准的 `create` / `modify` 项 → 累加写入本轮精确路径内存白名单**：
     - 写入主 runtime 内存态 `intentApprovedDocPaths`（**同轮多次调用累加合并**，不覆盖同轮先前已批准的文档路径）；
     - 接下来主 Agent 调用原生 `Write` / `Edit`（或 Antigravity `write_file` / `edit_file` 等经 `normalizeExternalToolInput` 归一的写工具）操作清单内路径时，权限层再次做 `realpath` 工作区内包含校验 + 扩展名白名单校验 + 精确路径命中校验，三者同时满足后免重复弹窗放行（`ruleId: "mode.intent.docEditApproved"`；Antigravity 侧仅回传 `allow_once`，绝不回传 `allow_always`）；
     - 同一路径在本轮内可编辑 1 次或多次（如分节多次 `Edit`），均不再弹窗。
  3. **未勾选（被跳过）或整卡被拒绝的项**：
     - 不执行删除、不加入白名单；工具返回结构化结果明确区分 `approvedUpsertPaths`、`deletedPaths`、`rejectedPaths` 与 `feedback`（用户拒绝/修改意见）；
     - 提示词明确约束：**总卡被拒（或部分项被拒）后，禁止在同一轮内未经用户新消息就原地重复硬弹相同申请**，应基于反馈先与用户文字对齐或仅处理已批准项。
- **清零与隔离生命周期**：
  - `intentApprovedDocPaths` **仅存主 runtime 内存，绝不落盘、绝不传给子代理**；
  - 清零时机与 `clearRuntimeIntentCommandRun` / `clearRuntimeIntentWorkerDispatch` 100% 同步：本轮结束（`finally`）、用户中止、异常退出、Native ↔ Intent 切换（`applyRuntimeExecutionState` / `updateConfig`）立即清空，下一轮修改同一文档需重新报总卡确认。
- **未批先写的硬拒绝分流（无绕过捷径）**：
  - `Intent` 模式下主 Agent 跳过总卡直接调用 `Write` / `Edit` / `MultiEdit` / `ApplyPatch`：
    - 若目标全部为工作区内纯文档白名单扩展名（`.md`/`.mdx`/`.txt`/`.mmd`/`.mermaid`）但**未在** `intentApprovedDocPaths` 内 → 权限层直接 `deny`（`ruleId: "mode.intent.docEditApprovalRequired"`，`reasonCode: "intentDocEditApprovalRequired"`），提示必须先调用 `RequestDocEdit`（原生）或 `zcode_request_doc_edit`（Antigravity）提交 `why` 与改法清单经用户批准；**绝不自动降级为普通单文件确认弹窗**；
    - 若目标含任何非白名单扩展名（源码、`.html`、`.json` 等）或越出 `workspaceRoot` → 继续直接 `deny`（`ruleId: "mode.intent.directProjectMutationDenied"`），引导派发执行层 Worker（或由用户切至 `Native` 模式）；
  - 同步在原生轮内 `<system-reminder>` 与 Antigravity `system-prompt-append` 加入防试探写规则：修改文档第一步必调总卡工具，修改代码第一步必调 Worker 派发工具，绝不先试探 `Write`/`Edit` 制造失败记录。

### 2.4 非只读 Bash 确认收紧与 Worker 验收闭环
- **保留非只读 Bash 三选项确认（`allowOnce` / `allowTurn` / `deny`），收紧提示词口径**：
  - 机制与 UI 不变（默认选中 `allowOnce` 单条确认、仅 `allowTurn` 授予本轮、本轮结束收回、与 Worker 派发授权严格隔离）；
  - 提示词口径从“运行实验区原型”改为**“仅限必要的一次性诊断、检查或验收复跑，绝不借命令修改项目文件”**；
  - **绝不为构建/测试/Lint 命令（`pnpm typecheck`、`pnpm lint`、`vitest` 等）开主模型免审白名单**（其本质均执行项目脚本，无法安全证明只读）。
- **Intent 主模型验收 Worker 产出的三层闭环**：
  1. **Worker 自证交付（执行层职责）**：可写 Worker 完工前自行运行常规 `typecheck` / `lint` / 目标测试，并将真实命令与关键结果写入回报（隔离 Worktree 缺依赖时按 [worker-optional-worktree-isolation.md §2.4](worker-optional-worktree-isolation.md#24-windows--monorepo-依赖目录边界避免空壳自测陷阱) 标明待合入后复验）；
  2. **主模型静态验收与拍板（0 弹窗畅通）**：主模型用只读工具（`Read` / `Grep` / `Glob` / 只读 `git diff` / `git status` / `WorkerWorktree(action="diff")`）审代码改动与架构边界，必要时免审派发 `read_only: true` 只读 Worker 做跨模型独立审阅；不达标直接 `SendMessage` / `zcode_worker_message` 打回原位返工，达标则合入；
  3. **按需动态复验（低频兜底）**：当多路 Worktree 合入主目录后需跑总集成验证、或主模型怀疑 Worker 自测不充分时，经现有三选项命令确认卡由用户确认一次亲自复跑，或派发验证 Worker。

### 2.5 `ExitPlanMode` 分工收紧与持久化路径外迁
- **明确分工（不再与文档总卡打架）**：
  - **走普通聊天回复**：日常探讨、短方案对比、以及**刚通过文档总卡落盘写完仓库 `.md` 之后**（禁止把刚写进文件的全文再重复塞进 `ExitPlanMode` 卡片刷屏）；
  - **仅在两类明确场景调用 `ExitPlanMode`**（原生引擎）：① 触发带 `review_gate` 的规划 Skill；② 用户明确要求先在对话流里审阅一份完整方案卡片、且此时**不打算新建/修改仓库 `.md` 文件**；
  - `ExitPlanMode` 的只读 `artifacts` 允许根收窄为：`workspaceRoot` + `genUiOutputDirectory`（移除已废弃的 `experimentsDirectory`）。
- **持久化路径外迁止血**：
  - `resolveApprovedPlanFilePath`（`apps/zcode-cli/packages/core/src/runtime/helpers/plan-file-continuity.ts`）不再写入 `<workspaceRoot>/.zcode/plans/plan-<sessionId>.md`；
  - 改为写入 **`<dataBaseDir>/.zcode/plans/<workspace-key>/plan-<sessionId>.md`**（复用确定性工作区身份键 `workspaceIdentity?.trim() || workspacePath` 与 `<dataBaseDir>` 解析，绝不进入项目 Git 工作区）；
  - **向后兼容读取**：`readApprovedPlanFileReferenceEntry` 优先读取新路径，未命中时静默回退只读检查历史旧路径 `<workspaceRoot>/.zcode/plans/plan-<sessionId>.md`（只读不新写），确保老会话升级后 compact 续传不断裂。

### 2.6 `RequestDocEdit` 审批等待不设墙钟超时与取消透传不变量（2026-12-26 缺陷收口）
- **根因证据**：原生 `RequestDocEdit` 在 `PermissionService` 直接放行（`mode.intent.docEditRequest`），把总卡弹窗放在 `handler` 内执行，但此前 `requestDocEditToolEntry` 错误配置了 30 秒固定超时（`timeoutMs: 30_000` / `timeout: { defaultMs: 30_000, maxMs: 30_000 }`），且 `runtime-tools.ts` 调用 `requestDocEditForRuntime` 时漏传 `context.abortSignal` 与 `context.toolCallId`。当用户阅读长 `details` 超过 30 秒时，`ToolDeadline` 抛出 `recoverable: true` 的 `TOOL_TIMEOUT` 触发模型重试再弹新卡，同时旧挂起总卡因未收到 `abortSignal` 无法撤回而残留为僵尸卡，表现为「30 秒超时 + 过一会儿重复弹出多张总卡」，且事件 `toolCallId` 与真实工具行脱节。
- **强制不变量**：
  1. **不设 `ToolDeadline` 墙钟超时**：`requestDocEditToolEntry` 必须声明 `timeout: { kind: "none" }`（移除 `timeoutMs: 30_000` / `defaultMs` / `maxMs`，对齐 `Agent`、`Escalate`、`PluginDiscovery` 等内部等待人工/异步确认的工具）；人工审批等待上限统一由 `permissionTimeoutMs` 与取消信号控制；
  2. **完整透传 `abortSignal`、`toolCallId` 与 `traceContext`**：`ToolExecutionContext.requestDocEdit` 接收 `{ input, abortSignal, toolCallId, traceContext }`（或由 `requestDocEditToolHandler` 传入 `(parsed.data, { abortSignal: context.abortSignal, toolCallId: context.toolCallId, traceContext: context.traceContext })`），确保任意取消、打断或主输入框新消息抢占都能立刻中止挂起的 `permissionBroker.requestPermission`、发出 `PermissionResolved(deny)` 清理挂起总卡，并让 `PermissionRequested` / `PermissionResolved` 与对话流真实工具行 `id` 精确匹配；
  3. **清理无效前置重复预检**：移除 `runtime-tools.ts` 中因 `PermissionService` 直接 `allow` 而白跑磁盘 `precheckDocEditRequest` 的冗余 `resolveDocEdit` 接线（或仅保留测试显式需要时才调用），保证每次 `RequestDocEdit` 只做一次磁盘预检。

---

## 3. 状态所有者与事件顺序

### 3.1 唯一状态所有者

| 状态 / 职责 | 唯一所有者 | 生命周期与边界 |
| --- | --- | --- |
| 本轮已批准文档路径集合 `intentApprovedDocPaths` | CLI Core `AgentRuntime`（`execution-state.ts` 唯一读写入口） | 纯内存 `Set<string>`（存 `realpath` 规范化路径，Windows 统一小写键）；同轮多次总卡累加合并；turn 结束 / 中止 / 异常 / 切模式立即清空；绝不落盘、绝不传给子代理。 |
| 文档总卡工具与物理删除执行 | CLI Core `RequestDocEdit` handler + `ExternalTurnDocEditHost` | 预检校验、磁盘 `stat` 判定 `create`/`modify`/`delete`、服务端二次校验 `approvedPaths`、获批 `delete` 项直调 `fileSystemPort.removeFile`。 |
| Antigravity 桥接与去重直通 | `apps/zcode-cli/packages/adapters/src/antigravity/`（`zcode-host-doc-edit-tools.ts` + `zcode-host-permission-policy.ts`） | 无状态 MCP 桥接；静态注册 `zcode_request_doc_edit`；ACP 侧 `verified` 后直通 `allow_once`，不弹二次框。 |
| 挂起总卡展示与部分勾选交互 | V4 `ProductProjection` + `packages/ui/src/IntentDocEditPermissionBlock.tsx` + `PermissionDialog.tsx` | 展示状态由 V4 snapshot 唯一驱动；未提交勾选状态仅组件局部态，提交时经 `V4InteractionAnswer.content.approvedPaths` 送回 broker。 |
| `ExitPlanMode` 临时计划文件 | CLI Core `plan-file-continuity.ts` | 落盘于 `<dataBaseDir>/.zcode/plans/<workspace-key>/plan-<sessionId>.md`，绝不写入 `workspaceRoot`。 |

### 3.2 事件顺序图

```mermaid
sequenceDiagram
  autonumber
  participant U as 用户 (Desktop / Mobile)
  participant MA as 主 Agent (Native 或 Antigravity)
  participant CORE as Zeno Core (RequestDocEdit / PermissionService)
  participant FS as 文件系统 (workspaceRoot)

  Note over MA,CORE: 讨论期：未批先调 Write/Edit 改 docs/*.md → Core 直接 deny (mode.intent.docEditApprovalRequired) 引导走总卡
  MA->>CORE: RequestDocEdit / zcode_request_doc_edit({ reason, files })
  Note over CORE: 1) 校验 Intent 模式 & 非子代理 & 1-20 项去重<br/>2) 校验全路径 realpath ∈ workspaceRoot 且扩展名 ∈ {.md,.mdx,.txt,.mmd,.mermaid}<br/>3) 查磁盘 stat 计算真实 create / modify / delete<br/>4) 校验项目 deny 规则（任一失败直接报错，零弹窗）

  CORE->>U: 弹唯一本地化「文档修改总卡」(docEdit, optionsPolicy="doc-edit-batch", 无 allowTurn)
  Note over U: 查看整体 why + 清单徽标(新建/修改/红标删除) + 已有文件可点开预览 + 逐项 how<br/>≥2 个文件可取消勾选部分项

  alt 用户点击「批准（所选 k 个文件）」
    U->>CORE: resolveInteraction(allowOnce, content: { approvedPaths })
    Note over CORE: 服务端校验 approvedPaths ⊆ 本次候选集合
    loop 获批的 delete 项
      CORE->>FS: 二次校验 realpath + 扩展名后 removeFile() 直接物理删除
    end
    Note over CORE: 获批的 create/modify 项累加写入 runtime.intentApprovedDocPaths
    CORE-->>MA: 返回 { status, deletedPaths, approvedUpsertPaths, rejectedPaths }
    MA->>CORE: Write / Edit (仅针对 approvedUpsertPaths)
    CORE-->>MA: realpath + 白名单 + 精确集合命中 → allow (mode.intent.docEditApproved; ACP 仅回 allow_once)
    MA->>FS: 落盘文档修改（同文件多次 Edit 均不再弹窗）
  else 用户点击「拒绝」（可附意见）或全未勾选
    U->>CORE: resolveInteraction(deny, freeText?)
    CORE-->>MA: 返回 { status: "denied", feedback }（零删除、白名单不变；禁止同轮原地重复硬弹）
  end

  Note over CORE: turn 结束 / 中止 / 异常 / Native↔Intent 切换 → clearRuntimeIntentApprovedDocPaths() 清零
```

---

## 4. 接口与协议契约

### 4.1 共享纯函数与常量（`@zcode/shared` / `@zcode/contracts`）
- **白名单常量与校验函数**（单一事实源，Core 原生与外部权限共用）：
  - `INTENT_DOC_EDIT_ALLOWED_EXTENSIONS = [".md", ".mdx", ".txt", ".mmd", ".mermaid"] as const`；
  - `INTENT_DOC_EDIT_MAX_FILES = 20`；
  - `isIntentDocEditAllowedExtension(filePath: string): boolean`（取 `extname(filePath).toLowerCase()` 比对）。
- **外部计划目录推导**（取代原 `packages/shared/src/managed-worktree/experiments.ts`，可置于 `packages/shared/src/managed-worktree/plans.ts` 或复用 `workspaceKey` 哈希逻辑）：
  - `resolveWorkspacePlansDir({ dataBaseDir?, workspaceKey })` → `<dataBaseDir>/.zcode/plans/<workspace-slug>-<hash12>`；
  - 彻底删除 `packages/shared/src/managed-worktree/experiments.ts` 及其导出。
- **`ExternalTurnHost` 扩展（`@zcode/contracts`）**：
  - `ExternalTurnHost` 新增可选 `docEdit?: ExternalTurnDocEditHost`：
    - `requestDocEdit(input: RequestDocEditInput): Promise<RequestDocEditOutput>`（复用与原生 `RequestDocEdit` 完全同源的 Core 执行函数）。
- **`PermissionOptionsPolicy` 扩展**：
  - 新增 `"doc-edit-batch"`；`buildProtocolPermissionOptions` 对该策略仅产出 `[allowOnce, deny]` 两个选项（无 `allowTurn`、无 `allowAlways`、无 `permissionUpdates`）；`toLegacyPermissionOptionsPolicy("doc-edit-batch")` 返回 `"no-always-allow"`。

### 4.2 V4 协议（`packages/shared/src/zcode-protocol-v4/snapshot.ts`）
- Additive 新增结构化上下文（旧客户端忽略，向后兼容）：
  ```ts
  export const DOC_EDIT_ACTUAL_ACTIONS = ["create", "modify", "delete"] as const;
  export const docEditActualActionSchema = z.enum(DOC_EDIT_ACTUAL_ACTIONS);

  export const permissionDocEditItemSchema = z.object({
    /** 规范化绝对路径（供点击预览与勾选回传精确匹配）。 */
    path: z.string(),
    /** 相对 workspaceRoot 的展示路径（正斜杠）。 */
    displayPath: z.string(),
    /** 后端查磁盘算出的客观动作，不轻信模型口述。 */
    action: docEditActualActionSchema,
    /** 模型填写的 1–3 句改法/删除概要。 */
    summary: z.string(),
    /** 可选长改动提纲（UI 默认折叠）。 */
    details: z.string().optional(),
  });

  export const permissionDocEditContextSchema = z.object({
    /** 顶层整体为什么要改（why）。 */
    reason: z.string(),
    /** 工作区根目录（收进标题旁 ? 浮层展示）。 */
    workspaceRoot: z.string(),
    /** 1–20 条经过预检的文件清单。 */
    items: z.array(permissionDocEditItemSchema).min(1),
  });
  ```
- `permissionRequestPayloadSchema` additive 新增 `docEdit: permissionDocEditContextSchema.optional()`。
- **V4 应答与 Broker（`interaction-broker.ts`）**：
  - `PermissionBrokerResult` 新增可选 `approvedDocPaths?: readonly string[]`；
  - 当 `optionsPolicy === "doc-edit-batch"` 且用户选择 `allowOnce` 时，从 `answer.content` 解析 `approvedPaths`（若存在且为 `string[]` 则清洗后透传，否则缺省表示全选）；`deny` 永远不附带 `approvedDocPaths`。

### 4.3 UI 总卡呈现规范（`packages/ui/src/IntentDocEditPermissionBlock.tsx` + `PermissionDialog.tsx`）
- 严格遵守 `DESIGN.md`（`text-ui-*` 字号、`min-w-0` 防溢出、桌面与手机 Web 布局一致、10 套语言包全覆盖）：
  - **限高滚动**：在 `PermissionDialog` 中纳入与 `IntentCommandRunPermissionBlock` / `WorkerDispatchPermissionBlock` 相同的 bounded 决策卡限高 `max-h-[min(56dvh,32rem)]`（标题 + `why` + 清单滚动区在上，操作按钮与拒绝反馈固定在下）；
  - **标题与 `?` 浮层**：单文件标题「确认修改文档 / 确认新建文档 / 确认删除文档」，多文件标题「确认变更 {count} 个文档」（收起胶囊与 T4 并发排队摘要同步本地化）；标题右侧 `?` `Popover` 展示固定规则（仅放行本次获批路径、删除项获批立即删除、写改项仅本轮有效结束自动收回、清单外与业务代码仍禁改）及 `workspaceRoot`；
  - **顶层 `why`**：清晰展示 `docEdit.reason`；
  - **文件清单项**：
    - ≥2 条时左侧带复选框（默认全选，局部状态随 `interactionId` 隔离/重置），1 条时隐藏复选框；
    - 操作徽标：`新建`（中性/成功浅标）、`修改`（信息/中性浅标）、`删除`（`text-destructive` 红色强警示标）；
    - `displayPath` 等宽展示、文件名视觉突出；对 `action !== "create"`（即 `modify` / `delete` 的已存在文件）支持点击触发只读文件预览（复用现有右侧预览打开通道，绝不打断挂起弹窗）；
    - `summary` 直接展示，`details` 非空时提供独立可折叠「展开详细改动说明」（每项折叠互不联动）；
  - **底部按钮**：
    - 主按钮：1 条时「批准」，多条全选时「批准全部（{count} 个文档）」，部分勾选时「批准所选（{selected} / {total} 个文档）」，0 条勾选时禁用主按钮；
    - 拒绝按钮：「拒绝」（支持下方反馈输入框附修改意见）；
    - 无任何「始终允许 / 允许本轮修改任意文档」按钮。

---

## 5. 移除外部实验区完整清理范围

- `packages/shared`：删除 `src/managed-worktree/experiments.ts`、`src/managed-worktree/index.ts` 导出、`src/test-ids.ts` 中 `TID_WORKSPACE_FILE_TREE_MODE_EXPERIMENTS` 与 13 个 `TID_WORKSPACE_EXPERIMENTS_*`。
- `packages/services` & `packages/web`：删除 `IFileService` 与 `fileService.ts` 的 5 个 `*WorkspaceExperiments*` 方法及 `packages/web/src/main.tsx` 对应 5 个桩。
- `packages/ui` & `architecture-policy.yaml`：删除 `WorkspaceExperimentsPanel.tsx`、`WorkspaceFileTree.tsx` 中的 `"files" | "experiments"` 切换入口、10 套语言包中 `workspaceFileTree.*.experiments*` / `workspaceExperiments.*` 键及 `architecture-policy.yaml` 对应条目；按 `architecture-policy.yaml` 规范登记新增模块（如 `IntentDocEditPermissionBlock.tsx`、`zcode-host-doc-edit-tools.ts`）。
- `apps/zcode-cli`（`contracts` / `core` / `adapters` / `bootstrap`）：移除所有 `experimentsDirectory` 透传、推导、`mode.intent.experimentWrite` / `mode.intent.experimentShellWrite` 分支及实验区提示文案；更新所有引用实验区的单测。
- `packages/desktop/test/e2e`：删除废弃的 `packages/desktop/test/e2e/workspace/files/workspace-experiments-panel.test.ts`（并核查其余 E2E 无残留依赖）。

---

## 6. 验收场景与回归矩阵

1. **外部实验区彻底清理**：代码库内无 `experimentsDirectory` 运行时逻辑、无右侧栏「实验区」tab、无 `IFileService` 实验区方法；`pnpm architecture:check --changed` 0 新增违规、`pnpm typecheck` 与 `pnpm lint` 全通过；Gen UI 读写、静态体检、纯文件 Bash 放行与离屏预检全回归通过。
2. **纯文档白名单与路径防逃逸**：
   - 允许 `.md`、`.mdx`、`.txt`、`.mmd`、`.mermaid`（不区分大小写）且位于 `workspaceRoot` 内；
   - 申报 `.html`、`.svg`、`.ts`、`.json`、无扩展名、目录、`..` 穿越、指向工作区外的符号链接/Windows 联接点、或 `operation: "delete"` 指向不存在文件时，在**弹卡前**即返回可恢复错误，零弹窗、零删除、零白名单写入；
   - 申报包含重复规范化路径或超 20 项时预检拒绝。
3. **磁盘客观动作核验**：模型对已存在 `docs/a.md` 申报 `upsert` → 总卡 `action` 必须为 `"modify"`；对不存在 `docs/new.md` 申报 `upsert` → `"create"`；对已存在 `docs/old.md` 申报 `delete` → `"delete"`。
4. **总卡批准双轨执行与部分勾选**：
   - 申报 3 个文件（1 新建、1 修改、1 删除），用户取消勾选第 2 项仅批准新建 + 删除：Core 立即物理删除第 3 项，仅将第 1 项写入 `intentApprovedDocPaths`；返回结果准确列出 `deletedPaths`、`approvedUpsertPaths`、`rejectedPaths`；
   - 客户端伪造不在候选集合内的 `approvedPaths` 时，服务端严格过滤拒绝，绝不越权删文件或写白名单；
   - 批准后对第 1 项连续 `Write` + 多次 `Edit` 全部 0 弹窗放行（`ruleId: "mode.intent.docEditApproved"`）；尝试写未勾选的第 2 项触发 `mode.intent.docEditApprovalRequired` 硬拒绝。
5. **同轮累加、轮末清零与隔离**：
   - 同轮第二次调用总卡批准第 4 个 `.md` 后，第 1 与第 4 个路径均保留在 `intentApprovedDocPaths`；
   - 本轮结束、用户中止、异常或切 Native ↔ Intent 后立即清零，下一轮修改同一文档须重新走总卡；
   - 子代理（`runtimeScope === "subagent"`）不继承 `intentApprovedDocPaths` 且不能调用 `RequestDocEdit`；项目显式 `deny`/`ask` 规则永远优先于本轮文档白名单。
6. **未批先写分流与防试探**：
   - 未经总卡直接 `Write`/`Edit` 仓库 `.md` → 直接 `deny`（`mode.intent.docEditApprovalRequired`），不弹单文件确认窗，错误信息引导先调用总卡工具；
   - 直接 `Write`/`Edit` 仓库 `.ts`/`.html` → 继续 `deny`（`mode.intent.directProjectMutationDenied`）引导派 Worker；
   - 原生与 Antigravity 提醒/提示词均同步防试探规则与 Worker 验收闭环口径，且 `Native ↔ Intent` 切换保持原生 `system[0..2] + tools` 前缀逐字节一致、`agy` `session/resume` `systemPrompt.append` 逐字节一致。
7. **Antigravity 双引擎同构**：
   - `zcode-host` 静态工具清单包含 `zcode_request_doc_edit` 且 schema 运行期字节不变；
   - 经 `classifyAntigravityZcodeHostPermission` 严格 provenance 校验后 ACP 侧直通 `allow_once`（伪造 server/tool 仍 fail-closed），由 Core 弹唯一一张文档总卡；
   - 获批后 `agy.exe` 调用 `write_file`/`edit_file` 修改清单内 `.md` 时，Core 放行且 ACP 仅回传 `allow_once`（绝不回传 `allow_always`）；获批 `delete` 项已由 Core 直接删除，无需 `agy` 跑 `Remove-Item`。
8. **`ExitPlanMode` 外迁与分工**：
   - 调用 `ExitPlanMode` 将计划写入 `<dataBaseDir>/.zcode/plans/<workspace-key>/plan-<sessionId>.md`，项目 `workspaceRoot/.zcode/plans/` 零新建文件、零污染 Git；
   - 历史仅存在旧路径 `<workspaceRoot>/.zcode/plans/plan-<sessionId>.md` 的会话在 compact 时仍可只读回退恢复；
   - `artifacts` 拒绝原实验目录路径，仅接受 `workspaceRoot` 与 `genUiOutputDirectory` 内合法文件。
9. **总卡 UI 与 10 语言本地化**：
   - `IntentDocEditPermissionBlock` 正确渲染顶层 `why`、单/多文件标题与 `?` 浮层、`新建`/`修改`/红标 `删除`、可折叠 `details`、已存在文件点击只读预览、≥2 项默认全选复选框与动态按钮计数、0 勾选禁用主按钮、拒绝附带反馈、限高 `max-h-[min(56dvh,32rem)]` 内滚动与收起胶囊；
   - 10 套语言包（zh-CN、en-US、ja-JP、ko-KR、es-ES、hi-IN、id-ID、pt-BR、ru-RU、tr-TR）全量补齐，无英文协议诊断句泄露；
   - Oxlint（含 `react/exhaustive-deps` 与 `react/rules-of-hooks`）零新增错误与告警。
10. **`RequestDocEdit` 审批不超时与取消不留僵尸卡（§2.6）**：
    - `requestDocEditToolEntry` 解析出的 `resolveTimeoutMs(...) === undefined`（`timeout: { kind: "none" }`），使用虚拟时钟推进超过 30 秒（如 120 秒）仍在等待用户操作总卡时不触发 `TOOL_TIMEOUT`；
    - 当 `context.abortSignal` 在挂起总卡期间触发中止时，立刻向 `permissionBroker` 传递 abort、发出 `PermissionResolved(decision: "deny")` 收口挂起交互、不残留僵尸卡，且发出的 `PermissionRequested` / `PermissionResolved` 事件的 `toolCallId` 与真实工具调用 `id` 完全一致；
    - 总卡挂起等待期间，该步骤的 reasoning 行保持运行态（扫光 + 本地化「等待确认」+ 持续计时），交互解决后恢复完成态并保留累计耗时，不再冻结成已完成的「思考 · 持续了 N 秒」（`docs/chat/reasoning-streaming-auto-collapse.md`）。
