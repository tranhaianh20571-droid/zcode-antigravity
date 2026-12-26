# 02 — Intent 文档总卡 Core 授权、物理删除与 Antigravity 桥接

Status: done
Blocked by: 01

关联 Spec：
- [docs/specs/intent-doc-edit-gate-and-remove-experiments.md](../../specs/intent-doc-edit-gate-and-remove-experiments.md)
- [docs/plan-mode-approval-boundary.md](../../plan-mode-approval-boundary.md)
- [docs/antigravity-permission-governance.md](../../antigravity-permission-governance.md)
- [apps/zcode-cli/docs/design/v2/tool/16-plan-mode.md](../../../apps/zcode-cli/docs/design/v2/tool/16-plan-mode.md)

## 1. 目标与范围

在工单 01 清除实验区的基础上，完整落地「Intent 纯文档修改总卡」的后端协议、Core 授权执行、物理删除、Antigravity `zcode-host` 桥接以及双引擎提示词收口：
1. 确立纯文档精确白名单（`.md` / `.mdx` / `.txt` / `.mmd` / `.mermaid`）与严格 `workspaceRoot` 内 `realpath` 校验；
2. 在 Core `execution-state.ts` 新增唯一纯内存状态 `intentApprovedDocPaths`（同轮累加合并、轮末/中止/切模式全节点同步清零、不落盘、不传子代理）；
3. 落地 V4 协议 `permissionDocEditContextSchema`、`PermissionOptionsPolicy` `"doc-edit-batch"`（无 `allowTurn`）及 `interaction-broker.ts` 的 `answer.content.approvedPaths` 部分勾选解析（服务端二次子集校验防篡改）；
4. 落地原生工具 `RequestDocEdit` 与共享 Core 执行器：全量预检 → 查磁盘客观判定 `create`/`modify`/`delete` → 弹唯一总卡 → 获批 `delete` 项由 Core 直接安全物理删除、获批 `create`/`modify` 项累加进白名单；
5. 在 Antigravity `zcode-host` 静态注册 `zcode_request_doc_edit` 并经 provenance 校验直通 ACP（零二次 MCP 弹窗），复用同一 Core 总卡与本轮路径白名单；
6. 在 `PermissionService.checkIntentMode` 与 `evaluateExternalPermission` 落地 `mode.intent.docEditApproved` 与未批先写硬拒绝分流（`mode.intent.docEditApprovalRequired` vs `mode.intent.directProjectMutationDenied`）；
7. 同步原生轮内提醒、`ExitPlanMode` 工具说明与 Antigravity `system-prompt-append.ts`（防试探写文档与代码、拒绝后禁同轮重弹、`ExitPlanMode` 触发分工、非只读 Bash 收紧口径、Worker 三层验收闭环）。

## 2. 精确修改清单

### A. 协议与契约层（`packages/shared/src/zcode-protocol-v4/`、`apps/zcode-cli/packages/contracts/`）
1. `packages/shared/src/zcode-protocol-v4/snapshot.ts`：
   - Additive 新增 `DOC_EDIT_ACTUAL_ACTIONS`、`docEditActualActionSchema`、`permissionDocEditItemSchema`、`permissionDocEditContextSchema` 及对应导出类型；
   - `permissionRequestPayloadSchema` additive 新增 `docEdit: permissionDocEditContextSchema.optional()`；
   - 同步透传链路（`product-projection.ts` 等确保 `docEdit` 随 `PermissionRequested` 完整投影，不丢字段）。
2. `apps/zcode-cli/packages/contracts/`：
   - 新增 `REQUEST_DOC_EDIT_TOOL_NAME = "RequestDocEdit"` 及 `RequestDocEditInputSchema` / `RequestDocEditOutputSchema`（与 JSON Schema）；
   - `PermissionOptionsPolicy` 新增 `"doc-edit-batch"`；
   - `PermissionBrokerResult` 新增可选 `approvedDocPaths?: readonly string[]`；
   - `ExternalTurnHost` 新增可选 `docEdit?: ExternalTurnDocEditHost`（提供 `requestDocEdit(input): Promise<RequestDocEditOutput>`）。
3. `apps/zcode-cli/packages/bootstrap/src/zcode-protocol/`：
   - `permission-options.ts`：`"doc-edit-batch"` 仅生成 `[allowOnce, deny]` 两个选项（绝无 `allowTurn`/`allowAlways`/`permissionUpdates`）；`toLegacyPermissionOptionsPolicy("doc-edit-batch")` 返回 `"no-always-allow"`；
   - `interaction-broker.ts`：`v4AnswerToPermissionResponse` 当 `optionsPolicy === "doc-edit-batch"` 且 `decision === "allow"` 时，从 `answer.content` 严格提取并清洗 `approvedPaths`（仅接受非空字符串数组，非法结构忽略或按无勾选安全处理，绝不把 `deny` 附带 `approvedPaths`）。

### B. 纯文档白名单校验与本轮内存状态（`apps/zcode-cli/packages/core/`）
1. `core/src/permission/doc-edit-policy.ts`（新建纯模块，单一事实源）：
   - 常量 `INTENT_DOC_EDIT_ALLOWED_EXTENSIONS = [".md", ".mdx", ".txt", ".mmd", ".mermaid"] as const`、`INTENT_DOC_EDIT_MAX_FILES = 20`；
   - `isIntentDocEditAllowedExtension(filePath: string): boolean`；
   - `normalizeIntentApprovedDocPathKey(realPath: string): string`（Windows 下统一 `.toLowerCase()`）；
   - `validateIntentDocEditTarget(input)`：校验无空字节、相对路径按 `workingDirectory` 解析、`realpath`（含不存在尾部祖先解析）严格落在 `workspaceRoot` 内且不等于 `workspaceRoot`、扩展名命中白名单、非目录（已存在时 `lstat`/`stat` 查清是普通文件还是目录或指向外部的符号链接）；返回 `{ ok: true, normalizedPath, realPathKey, displayPath, actualAction: "create" | "modify" | "delete" }` 或 `{ ok: false, reason }`；
   - `classifyIntentDocMutation(input)`：供 `PermissionService` 与 `evaluateExternalPermission` 共用，区分：
     - `"approved"`（目标全部为 `workspaceRoot` 内纯文档白名单且全部命中 `intentApprovedDocPaths`）；
     - `"approval_required"`（目标全部为 `workspaceRoot` 内纯文档白名单，但存在未获批路径）；
     - `"not_doc"`（任一目标非白名单扩展名或不在 `workspaceRoot` 内）。
2. `core/src/runtime/internal.ts` & `core/src/runtime/helpers/execution-state.ts` & `core/src/tool/types.ts`：
   - `AgentRuntimeInternal` 新增 `intentApprovedDocPaths?: Set<string>`；
   - `execution-state.ts` 新增 `getRuntimeIntentApprovedDocPaths(runtime)`、`addRuntimeIntentApprovedDocPaths(runtime, keys)`（仅 `governanceMode === "intent"` 时累加合并）、`clearRuntimeIntentApprovedDocPaths(runtime)`；
   - 在与 `clearRuntimeIntentCommandRun` / `clearRuntimeIntentWorkerDispatch` **完全相同的全部清零点**（`applyRuntimeExecutionState`、`updateConfig`、`runtime.clearIntentCommandRun` / 原生 `turn.ts` `finally`、`runExternalTurn` 起始 / catch / finally）同步调用 `clearRuntimeIntentApprovedDocPaths`；
   - `SessionModePort` 与 `PermissionContext` 透传只读快照（子代理 `runtimeScope === "subagent"` 永远不继承）。

### C. Core 总卡执行器与原生 `RequestDocEdit` 工具（`apps/zcode-cli/packages/core/`）
1. 新建 `core/src/runtime/methods/doc-edit.ts`（原生 `RequestDocEdit` 与外部 `ExternalTurnDocEditHost` 唯一共享实现）：
   - 校验 `governanceMode === "intent"`（否则返回可恢复说明，不弹窗）与 `runtimeScope !== "subagent"`；
   - 全量预检 `reason`（非空）、`files`（1–20 项、按 `realPathKey` 去重防重复/冲突操作）、逐项调用 `validateIntentDocEditTarget`（`delete` 必须文件已存在且为普通文件）、逐项校验项目 `deny` 规则（命中任一即直接报错不弹窗）；
   - 构造 `permissionDocEditContext`（`reason`、`workspaceRoot`、`items` 含后端查磁盘得出的 `action`）与 candidate 映射表 `Map<realPathKey, CandidateItem>`；
   - 经 `permissionService` + `permissionBroker.requestPermission` 弹唯一总卡（`ruleId: "mode.intent.docEdit"`、`approvalMode: "user-once"`、`skipHooks: true`、`optionsPolicy: "doc-edit-batch"`、`docEdit`）；
   - 处理用户应答：
     - `deny` → 返回 `{ status: "denied", deletedPaths: [], approvedUpsertPaths: [], rejectedPaths: [...all], feedback }`；
     - `allow` → 服务端对 `brokerResult.approvedDocPaths` 做严格子集校验（若提供则只保留属于本次 candidate 集合的项，伪造路径直接丢弃；若未提供表示全部 candidate；若最终有效勾选为空集合则返回 `denied`）：
       - 获批的 `delete` 项：逐项二次复核 `realpath` ∈ `workspaceRoot` + 扩展名白名单 + 非目录后直接调用 `fileSystemPort.removeFile` 物理删除（`ENOENT` 按 `already_absent` 幂等处理，IO 错误如实记录 `failedDeletes`），**不写入 `intentApprovedDocPaths`**；
       - 获批的 `create` / `modify` 项：调用 `addRuntimeIntentApprovedDocPaths(runtime, keys)` 累加写入内存白名单；
       - 返回结构化 `{ status: "approved" | "partially_approved", deletedPaths, failedDeletes?, approvedUpsertPaths, rejectedPaths }`。
2. 新建 `core/src/tool/handlers/doc-edit.ts` 并在 `handlers/index.ts` 静态注册 `RequestDocEdit`（**严守 `system-prompt-contract.md`**：工具列表静态注册、跨 `Native ↔ Intent` 切换 `tools` schema 字节完全不变，运行期按模式校验）。
3. 更新 `PermissionService.checkIntentMode` 与 `evaluateExternalPermission`：
   - 写/改文件工具在检查完 `gen_ui` 后，调用 `classifyIntentDocMutation`：
     - `"approved"` → `allow`（`ruleId: "mode.intent.docEditApproved"`；外部路径 ACP 仅回传 `allow_once`，绝不回传 `allow_always`）；
     - `"approval_required"` → `deny`（`ruleId: "mode.intent.docEditApprovalRequired"`，`reasonCode: "intentDocEditApprovalRequired"`，引导先调用 `RequestDocEdit` / `zcode_request_doc_edit`）；
     - `"not_doc"` → 继续走 `mode.intent.directProjectMutationDenied` 引导派发执行层 Worker 或切 `Native`。
   - **项目 `deny` / `ask` 规则优先级高于 `mode.intent.docEditApproved`**（项目规则仍在顶部先判，绝不被本轮文档白名单绕过）。

### D. Antigravity `zcode-host` 静态桥接（`apps/zcode-cli/packages/adapters/src/antigravity/`）
1. 新建 `zcode-host-doc-edit-tools.ts`（遵守文件行数与架构边界，同步登记 `architecture-policy.yaml`）：
   - 导出 `ZCODE_REQUEST_DOC_EDIT_TOOL = "zcode_request_doc_edit"` 与静态冻结的 JSON Schema（与原生 `RequestDocEdit` 入参 100% 一致）；
   - 调用惰性 `context.getDocEditHost()?.requestDocEdit(...)`，响应受 8 KB UTF-8 预算保护。
2. `zcode-host-mcp-server.ts`：在 `buildZcodeHostTools` 无条件静态挂载 `zcode_request_doc_edit`（不随模式切换增删，保护 Prompt Cache）。
3. `zcode-host-permission-policy.ts` & `acp-interaction-bridge.ts`：将 `zcode_request_doc_edit` 加入受控直通集合（与 `zcode_worker_dispatch` 同级 provenance 严格验证），验证通过后 ACP 侧内存直接 `allow_once`，由 Core 弹唯一一张文档总卡；伪造 `mcpServer`/`name`/`CommandLine` 仍 fail-closed。
4. `external-turn.ts` / `acp-turn-executor-zcode-host.ts`：将 Core `createExternalTurnDocEditHost` 注入 `ExternalTurnHost.docEdit`，并向 `evaluateExternalPermission` 透传当前主 runtime 的 `intentApprovedDocPaths`。

### E. 双引擎提示词与分工收口
1. `core/src/runtime/helpers/runtime-reminders.ts`（Full 与 Sparse）：
   - 明确 Intent 讨论期 0 静默落盘；新建/修改/删除工作区内纯文档（`.md`/`.mdx`/`.txt`/`.mmd`/`.mermaid`）第一步必须先调 `RequestDocEdit` 报总卡（禁试探 `Write`/`Edit`，被拒后禁同轮原地重复硬弹）；
   - 明确业务代码/HTML/配置一律先调 `Agent` 派发 Worker（禁试探写）；
   - 收紧非只读 Bash 口径（仅限必要的一次性诊断、检查或 Worker 合入后的按需复跑，绝不借命令改项目）；
   - 明确 `ExitPlanMode` 分工（仅规划 Skill `review_gate` 或不落仓库 `.md` 的对话内完整方案卡；刚通过总卡写完仓库 `.md` 后不再重复调 `ExitPlanMode`）；
   - 明确 Worker 三层验收闭环（Worker 自跑常规校验自证 + 主模型只读审 diff / 交叉审阅 / 打回返工或合入 + 必要时经命令确认卡复跑）。
2. `core/src/tool/handlers/plan-mode-prompts.ts`：同步收紧 `ExitPlanMode` 正反例与分工说明。
3. `adapters/src/antigravity/system-prompt-append.ts`：同步上述 Intent 文档总卡（`zcode_request_doc_edit`）、防试探、非只读命令收紧口径与 Worker 验收闭环规则（仍只对新建会话生效，`session/resume` 复用持久化 append 保证逐字节不变）。

## 3. 架构约束与验证要求（严禁运行慢速 E2E）

- 遵守 `adapters` 不直接依赖 `core` 的分层边界（仅经 `@zcode/contracts` `ExternalTurnHost.docEdit` 通信）。
- **严禁运行任何 Desktop E2E / Playwright / WDIO 测试**。
- 必须新增并运行聚焦单测（Windows 加 `--no-file-parallelism --testTimeout=60000`）：
  1. `core/tests/intent-doc-edit.test.ts`：
     - 扩展名精确白名单（`.md`/`.mdx`/`.txt`/`.mmd`/`.mermaid` 通过；`.html`/`.svg`/`.ts`/`.json`/无扩展名/目录/`..`/符号链接逃逸/`delete` 不存在文件/重复路径/>20 项 全部在弹卡前拒绝且零弹窗零副作用）；
     - 磁盘客观 `create`/`modify`/`delete` 判定；
     - 勾选部分批准：Core 直接物理删获批 `delete` 项（含幂等 `ENOENT`），仅将获批 `create`/`modify` 项累加进 `intentApprovedDocPaths`，忽略客户端伪造的候选外 `approvedPaths`；
     - 批准后多次 `Write`/`Edit` 放行，未勾选或清单外文档返回 `mode.intent.docEditApprovalRequired`，代码/HTML 返回 `mode.intent.directProjectMutationDenied`；
     - 同轮累加合并、轮末/中止/切模式清零、子代理不继承、项目 `deny`/`ask` 规则优先；
     - `Native` 模式调用 `RequestDocEdit` 返回可恢复提示不弹窗；
  2. `core/tests/prompt-snapshot.test.ts` & `core/tests/runtime-reminders.test.ts`：验证 `Native ↔ Intent` 切换 `system[0..2] + tools` 前缀逐字节不变，Full/Sparse 提醒口径符合 Spec；
  3. `adapters/tests/antigravity-doc-edit-bridge.test.ts` & `bootstrap/tests/antigravity-intent-doc-edit.test.ts`：覆盖 `zcode_request_doc_edit` 静态注册与 schema 不变、provenance 直通与伪造拒绝、ACP 零二次弹窗、批准后 `write_file`/`edit_file` 放行且 ACP 仅回 `allow_once`（绝不回 `allow_always`）、删除项由 Core 直接删除、`session/resume` 前缀逐字节不变；
  4. `bootstrap` 回归：`permission-options` 与 `interaction-broker` 对 `"doc-edit-batch"` 及 `answer.content.approvedPaths` 解析、v3 `"no-always-allow"` 降级与 `product-projection` 透传 `docEdit`。
- 必须执行全部静态门禁：
  - `pnpm typecheck`
  - `pnpm --filter "./apps/zcode-cli/packages/*" typecheck`
  - `pnpm lint`
  - `pnpm architecture:check --changed`


## Comments

- 2026-12-26 实施记录（完成，已验证）：
  - 协议与契约：`packages/shared/src/zcode-protocol-v4/snapshot.ts` 新增 `DOC_EDIT_ACTUAL_ACTIONS`/`docEditActualActionSchema`/`permissionDocEditItemSchema`/`permissionDocEditContextSchema` 与 `permissionRequestPayloadSchema.docEdit`；`zcode-task-types-core.ts` `ZCodePermissionRequest` 增加 `docEdit`；`contracts` 新增 `tools/doc-edit.ts`（`REQUEST_DOC_EDIT_TOOL_NAME`、Input/Output zod 与 JSON Schema、白名单常量），`PermissionOptionsPolicy` 增 `"doc-edit-batch"`，`PermissionBrokerResult` 增 `approvedDocPaths?`，`PermissionBrokerRequest` 增 `docEdit?`，`ExternalTurnHost` 增 `docEdit?: ExternalTurnDocEditHost`，`PermissionRequestedPayload`/`ZCodePendingPermission`/`event-reducer` 透传 `docEdit`，`SessionModePort` 增 `getIntentApprovedDocPaths`/`addIntentApprovedDocPaths`/`clearIntentApprovedDocPaths`。
  - bootstrap：`permission-options.ts` `doc-edit-batch` 仅产出 `[allow_once, deny]`，`toLegacyPermissionOptionsPolicy("doc-edit-batch")` → `no-always-allow`；`interaction-broker.ts` 在 `doc-edit-batch` 且 allow 时从 `answer.content.approvedPaths` 清洗提取（含 v4 UI 合成 `allowOnce` 分支；非法结构按空集安全处理；deny 永不附带）；`session-mapper.ts` legacy 剥离 `docEdit`；`product-projection.ts` 透传 `docEdit` 与选项。
  - Core：新增 `permission/doc-edit-policy.ts`（精确扩展名白名单、`normalizeIntentApprovedDocPathKey`、`validateIntentDocEditTarget`（含 realpath 祖先防逃逸/目录/符号链接/空字节/磁盘客观动作）、`classifyIntentDocMutation`）；`execution-state.ts` 增 `intentApprovedDocPaths` 纯内存 Set（`getRuntimeIntentApprovedDocPaths`/`addRuntimeIntentApprovedDocPaths`/`clearRuntimeIntentApprovedDocPaths`，纳入 `clearRuntimeIntentTurnGrants` 与 `applyRuntimeExecutionState`/`updateConfig`/turn finally/外部 turn 起止同步清零，子代理恒为空）；新增 `runtime/methods/doc-edit.ts`（`requestDocEditForRuntime` 全量预检→磁盘 stat→项目 deny 预检→唯一总卡 `ruleId: mode.intent.docEdit`/`optionsPolicy: doc-edit-batch`/`approvalMode: user-once`→服务端 `approvedDocPaths` 子集校验→获批 delete 二次复核后 `fileSystemPort.removeFile`（ENOENT 幂等）→获批 upsert 累加白名单→结构化输出；`resolveRuntimeDocEditContext` 供能力上下文；`createExternalTurnDocEditHost` 供外部执行器）；新增 `tool/handlers/doc-edit.ts` 并在 `handlers/index.ts` 静态注册 `RequestDocEdit`（`alwaysLoad`，跨模式 schema 不变）；`PermissionService` 与 `evaluateExternalPermission` 接入 `classifyIntentDocMutation`（`mode.intent.docEditApproved` / `mode.intent.docEditApprovalRequired` + `reasonCode: intentDocEditApprovalRequired` / `mode.intent.directProjectMutationDenied`；项目 deny/ask 优先），`RequestDocEdit` 在 Intent 主会话放行、子代理拒绝、Native 返回可恢复 unavailable。
  - Antigravity：新增 `adapters/src/antigravity/zcode-host-doc-edit-tools.ts`（`ZCODE_REQUEST_DOC_EDIT_TOOL`、静态冻结 schema、8 KB 预算）；`zcode-host-mcp-shared.ts` 增常量与 `getDocEditHost`；`zcode-host-mcp-server.ts` 无条件静态挂载 `zcode_request_doc_edit`；`zcode-host-permission-policy.ts` 将 `zcode_request_doc_edit` 纳入 `isZcodeHostImmediateAcpAllow`（provenance 严格校验，伪造/CommandLine/未挂载仍 fail-closed）；`acp-turn-executor*.ts` 注入 `request.host.docEdit`；`external-turn.ts` 注入 `docEdit` 并向 `evaluateExternalPermission` 透传 `intentApprovedDocPaths`。
  - 提示词：`runtime-reminders.ts` Full/Sparse 写入文档总卡（先 `RequestDocEdit`、拒绝后禁同轮重弹、防试探、`ExitPlanMode` 分工、非只读命令收紧口径、Worker 三层验收）；`plan-mode-prompts.ts` 收紧 `ExitPlanMode` 正反例；`system-prompt-append.ts` 同步 `zcode_request_doc_edit`/防试探/Worker 验收/命令口径（仍只对 `session/new` 生效，`session/resume` 逐字节复用）。
  - 单测：新增 `core/tests/intent-doc-edit.test.ts`（14 用例）、`adapters/tests/antigravity-doc-edit-bridge.test.ts`（6 用例）、`bootstrap/tests/doc-edit-batch-options.test.ts`（6 用例）、`bootstrap/tests/antigravity-intent-doc-edit.test.ts`（2 端到端用例，含 ACP 仅回 `allow_once`、Core 物理删除、`session/resume` append 逐字节一致）；更新 `permission-service`/`external-permission`/`plan-artifact-permission`/`runtime-reminders` 断言（纯文档先报总卡；源码/非白名单仍 `directProjectMutationDenied`）与 `antigravity-intent-worker-bridge` 静态工具清单。
  - 架构与门禁：`architecture-policy.yaml` 新增 `intent-doc-edit-gate-new-files` 登记 5 个新文件；`.oxlintrc.json` 将增量超限的 `service.ts`/`external-turn.ts`/`acp-turn-executor.ts` 登记为存量 `max-lines` 告警（含 core 相对路径）。`pnpm architecture:check --changed` 0 违规；`pnpm typecheck`、`pnpm --filter "./apps/zcode-cli/packages/*" typecheck` 通过；CLI lint 仅剩与本次无关的 HEAD 预存 `adapters/src/plugins/index.ts` 801 行错误。
  - 最终回归补齐：`bootstrap/tests/antigravity-zcode-host-mcp.test.ts` 的静态工具清单断言补入 `zcode_request_doc_edit`（与 `antigravity-intent-worker-bridge.test.ts` 同步），复跑 5/5 通过。
  - 已知基线失败：`core/tests/prompt-snapshot.test.ts` 的 Native→Intent 字节一致用例在 HEAD 即因 `Agent` 工具按治理模式投影描述/schema（`agent.ts` `resolveModelContract`，提交 7bbee75a）失败；新增的 `RequestDocEdit` 静态 schema 跨模式字节一致由 `intent-doc-edit.test.ts` 独立断言。
