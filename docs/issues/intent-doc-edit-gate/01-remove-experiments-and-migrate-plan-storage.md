# 01 — 移除外部实验区与外迁 `ExitPlanMode` 计划存储

Status: done

关联 Spec：
- [docs/specs/intent-doc-edit-gate-and-remove-experiments.md](../../specs/intent-doc-edit-gate-and-remove-experiments.md)
- [docs/plan-mode-approval-boundary.md](../../plan-mode-approval-boundary.md)
- [docs/specs/gen-ui-native-visualize-and-shared-sandbox.md](../../specs/gen-ui-native-visualize-and-shared-sandbox.md)

## 1. 目标与范围

作为 Intent 文档总卡改造的前置清障工单，完成两项解耦清理：
1. **彻底移除外部独立实验区（`.zcode/experiments/`）**：清理共享路径推导、文件服务接口、Web 桩、右侧栏 `WorkspaceFileTree`「实验区」面板与切换入口、10 套语言包、CLI 透传/权限/Shell 实验区放行与提示词引用、以及废弃的实验区 E2E 与旧单测；**完整保留会话私有 Gen UI 免审与纯文件 Bash 放行**；不删除用户磁盘上历史遗留目录。
2. **外迁 `ExitPlanMode` 临时计划持久化路径**：将 `resolveApprovedPlanFilePath` 从 `<workspaceRoot>/.zcode/plans/plan-<sessionId>.md` 迁至 `<dataBaseDir>/.zcode/plans/<workspace-key>/plan-<sessionId>.md`，根治未进 `.gitignore` 的 `.zcode/` 污染仓库 Git；读取端保留对旧路径的只读向后兼容回退；`ExitPlanMode` `artifacts` 允许根收窄为 `workspaceRoot` + `genUiOutputDirectory`。

## 2. 精确修改清单

### A. 共享层与外迁计划目录工具（`packages/shared/`）
1. 删除 `packages/shared/src/managed-worktree/experiments.ts`，并移除 `packages/shared/src/managed-worktree/index.ts` 中对它的导出。
2. 在 `packages/shared/src/managed-worktree/` 新增 `plans.ts`（并在 `index.ts` 导出），提供确定性纯函数：
   - `PLANS_HOME_SEGMENTS = [".zcode", "plans"] as const`
   - `resolvePlansRoot(dataBaseDir?: string): string`
   - `resolveWorkspacePlansDir(input: { dataBaseDir?: string; workspaceKey: string }): string`（复用既有 slug + hash12 与 `<dataBaseDir>` 推导规则，身份键遵循 `workspaceIdentity?.trim() || workspacePath`）。
3. 清理 `packages/shared/src/test-ids.ts` 中的 `TID_WORKSPACE_FILE_TREE_MODE_EXPERIMENTS` 与 13 个 `TID_WORKSPACE_EXPERIMENTS_*` 常量。

### B. 服务层、Web 桩、UI 与架构清单（`packages/services/`、`packages/web/`、`packages/ui/`、`architecture-policy.yaml`）
1. `packages/services/src/file/file.ts` 与 `packages/services/src/file/fileService.ts`：移除 `IFileService` 的 5 个实验区方法（`ensureWorkspaceExperimentsDirectory`、`listWorkspaceExperimentsDirectory`、`readWorkspaceExperimentsFile`、`writeWorkspaceExperimentsFile`、`deleteWorkspaceExperimentsPath`）及其实现与 `experiments` 路径校验逻辑。
2. `packages/web/src/main.tsx`：移除对应 5 个 `unsupported(...)` 桩。
3. `packages/ui/src/workspace-file-tree/`：
   - 删除 `WorkspaceExperimentsPanel.tsx`；
   - 更新 `WorkspaceFileTree.tsx`，移除 `"files" | "experiments"` 顶部切换入口、相关状态与 `<WorkspaceExperimentsPanel>` 渲染，保留正常项目文件树与 `temporaryExternalDirectory` 既有能力。
4. 10 套语言包（`packages/ui/src/i18n/locales/{zh-CN,en-US,ja-JP,ko-KR,es-ES,hi-IN,id-ID,pt-BR,ru-RU,tr-TR}.ts`）：清理 `workspaceFileTree.experiments.title`、`workspaceFileTree.mode.experiments` 及全部 `workspaceExperiments.*` key。
5. `architecture-policy.yaml`：移除 `WorkspaceExperimentsPanel.tsx` 等已删除文件的登记项；如新增共享/核心文件，按既有模块边界登记。
6. 删除废弃的 Desktop E2E：`packages/desktop/test/e2e/workspace/files/workspace-experiments-panel.test.ts`（并检查其余文件无残余 `TID_WORKSPACE_EXPERIMENTS_*` 或实验区引用）。

### C. CLI 清理实验区与外迁 `ExitPlanMode` 存储（`apps/zcode-cli/`）
1. **Contracts / Core / Adapters 清理 `experimentsDirectory`**：
   - 移除 `contracts/src/interfaces/external-turn-executor.port.ts`、`core/src/runtime/`（`agent-runtime.ts`、`internal.ts`、`types.ts`、`helpers/runtime-tools.ts`、`context-composition/preview.ts`、`methods/{turn-loop,compact-active,subagent,external-turn,external-turn-worker-shared}.ts`）、`core/src/tool/`（`types.ts`、`executor/{call-runner,permission-capability,permission-flow,permission-input-adjustments,permission-input-recheck}.ts`、`handlers/plan-mode.ts`）与 `adapters/src/antigravity/`（`acp-turn-executor-zcode-host.ts`、`system-prompt-append.ts`）中的 `experimentsDirectory` 透传、推导与提示词行。
   - `core/src/permission/plan-mode-policy.ts`：
     - `classifyIntentAllowedWrite` 与 `buildIntentAllowedWriteRoots` 仅保留 `gen_ui` 分类（移除 `experiments` 分类与路径推导）；
     - `buildReviewArtifactRoots` 收窄为 `workspaceRoot` + `genUiOutputDirectory`。
   - `core/src/permission/decision-helpers.ts`、`core/src/permission/service.ts`、`core/src/runtime/helpers/external-permission.ts`：
     - `classifyIntentAllowedSandboxShellCommand` 仅保留 `gen_ui` 分支（彻底移除 `experiments` 分支与 `mode.intent.experimentWrite` / `mode.intent.experimentShellWrite`）；
     - **保留** `gen_ui` 写入免审与纯文件 Bash/PowerShell `mode.intent.genUiShellWrite` 完整逻辑不变。
2. **外迁 `ExitPlanMode` 计划文件存储（`core/src/runtime/helpers/plan-file-continuity.ts` 及调用方）**：
   - `resolveApprovedPlanFilePath` 接收 `{ sessionId, workspaceRoot, dataBaseDir?, workspaceKey? }`，统一使用 `resolveWorkspacePlansDir` 落盘到 `<dataBaseDir>/.zcode/plans/<workspace-key>/plan-<sanitizedSessionId>.md`；
   - 新增辅助 `resolveLegacyApprovedPlanFilePath({ sessionId, workspaceRoot })` 仅用于只读向后兼容：`readApprovedPlanFileReferenceEntry` 先读新路径，仅在 `not_found` 时静默尝试读取旧 `<workspaceRoot>/.zcode/plans/plan-<sessionId>.md`（绝不向旧路径写入）；
   - 更新 `compact-active.ts`、`compact-post-reminders.ts`、`tool/handlers/plan-mode.ts` 传入 `dataBaseDir` / `workspaceKey`（确保 `restorePostCompactFiles` 的 `excludedPaths` 同时涵盖新路径与旧路径）。

## 3. 架构约束与验证要求（严禁运行慢速 E2E）

- 开工前先运行 `pnpm architecture:check --changed` 与所需模块的 `pnpm architecture:context <module-id>`，遵守现有包边界与公开入口导入约定。
- **严禁运行任何 Desktop E2E / Playwright / WDIO 套件**。
- 更新/清理受影响的 CLI 单测（`core/tests/{external-permission,external-turn-workers,external-worker-batch-and-turn-grant,intent-grant-runtime,native-intent-worker-turn-grant,permission-service,plan-artifact-permission,plan-mode-tool,runtime-reminders}.test.ts`、`bootstrap/tests/{plan-artifact-directory-injection,plan-review-rhythm}.test.ts`、`adapters/tests/{antigravity-command-shell-and-summary,antigravity-intent-worker-bridge,antigravity-permission-governance}.test.ts`），并补充以下聚焦回归测试：
  1. `plan-file-continuity` / `plan-mode-tool`：验证 `ExitPlanMode` 写入 `<dataBaseDir>/.zcode/plans/<workspace-key>/plan-<sessionId>.md` 且 `workspaceRoot/.zcode/plans/` 不存在；验证历史旧路径只读回退生效；验证 `artifacts` 拒绝原实验区路径而继续放行 `workspaceRoot` 与 `genUiOutputDirectory`；
  2. `permission-service` / `external-permission`：验证 Gen UI 写入与纯文件 Bash/PowerShell 免审仍完整生效，不再有任何 `experimentWrite` / `experimentShellWrite` 放行。
- 必须执行全部静态门禁并报告真实结果：
  - `pnpm typecheck`
  - `pnpm --filter "./apps/zcode-cli/packages/*" typecheck`
  - `pnpm lint`（重点复核 React Hooks 规则诊断）
  - `pnpm architecture:check --changed`
  - 运行上述聚焦 CLI Vitest 测试（Windows 加 `--no-file-parallelism --testTimeout=60000`）。


## Comments

- 2026-12-26 实施记录（完成，已验证）：
  - 共享/服务/UI 清理：删除 `packages/shared/src/managed-worktree/experiments.ts`（`index.ts`/`contract.ts`/`module.ts`/`CONTRACT.md` 同步）、`WorkspaceExperimentsPanel.tsx`、`TID_WORKSPACE_EXPERIMENTS_*` 与 `TID_WORKSPACE_FILE_TREE_MODE_EXPERIMENTS`、`IFileService`/`fileService` 5 个实验区方法、Web 5 个 `unsupported` 桩、`WorkspaceFileTree` 顶部切换与分支、10 语言包 11 个实验区键及 4 处「独立实验」描述文案、`architecture-policy.yaml` 对应登记项与过时描述、废弃 E2E `packages/desktop/test/e2e/workspace/files/workspace-experiments-panel.test.ts`。
  - 新增 `packages/shared/src/managed-worktree/plans.ts`：`PLANS_HOME_SEGMENTS`、`resolvePlansRoot`、`resolveWorkspacePlansDir`（slug 由身份键推导，hash12 复用既有规则）、`resolvePlanWorkspaceIdentityKey`。
  - CLI 权限收口：`plan-mode-policy.ts` 仅保留 `gen_ui` 分类与 `workspaceRoot + genUiOutputDirectory` 的 `artifacts` 根；`decision-helpers.ts` `classifyIntentAllowedSandboxShellCommand` 仅保留 `gen_ui` 分支；`PermissionService.checkIntentMode` 与 `evaluateExternalPermission` 移除 `experimentWrite`/`experimentShellWrite`；全链路（contracts/core/adapters/bootstrap）删除 `experimentsDirectory` 透传与提示词行。
  - 计划存储外迁：`resolveApprovedPlanFilePath` 落盘 `<dataBaseDir>/.zcode/plans/<workspace-key>/plan-<sessionId>.md`；新增 `resolveLegacyApprovedPlanFilePath`，`readApprovedPlanFileReferenceEntry` 优先新路径、仅 `not_found` 静默只读回退旧路径；`compact-active.ts`、`compact-post-reminders.ts`（`excludedPaths` 同时覆盖新旧路径）、`handlers/plan-mode.ts`、`call-runner.ts`、`executor/impl.ts`、`runtime-tools.ts` 透传 `dataBaseDir`/`workspaceKey`/`workspaceIdentity`/`workspacePath`。修复 `executor/impl.ts` 重复 `dataBaseDir` 键（`tsc` 报 TS1117）。
  - 单测：重写 `core/tests/{plan-file-continuity,plan-artifact-permission,external-permission,permission-service,runtime-reminders}.test.ts`，更新 `core/tests/{plan-mode-tool,external-turn-workers,external-worker-batch-and-turn-grant,intent-grant-runtime,native-intent-worker-turn-grant,runtime-compact,tool-contracts,runtime-tool-loop}.test.ts` 与 `adapters/tests/{antigravity-command-shell-and-summary,antigravity-intent-worker-bridge,antigravity-permission-governance}.test.ts`、`bootstrap/tests/{antigravity-host-env-guardrails,plan-artifact-directory-injection,plan-review-rhythm}.test.ts`（bootstrap 两个测试补 `includeVisualize: true` 以启用 Gen UI 目录注入）。
  - 验证结果（Windows）：`pnpm architecture:check --changed` 0 违规；`pnpm typecheck` 通过；`pnpm --filter "./apps/zcode-cli/packages/*" typecheck` 通过；`pnpm lint` 0 errors（525 warnings，其中 `WorkspaceFileTree.tsx:306` 的 `react/exhaustive-deps` 为既有告警，非本次改动引入）；core 10 个聚焦文件 212 用例通过、adapters 3 文件 28 用例通过、bootstrap 3 文件（guardrails 7/8，1 条 `Do not call the Skill tool for routine views` 断言为 HEAD 预存失败）与 plan-artifact-directory-injection/plan-review-rhythm 3 用例通过；已重建 `apps/zcode-cli` contracts/core/adapters/bootstrap/cli dist（`packages/cli/dist/zcode.cjs`）。
  - 已知基线失败（与本次改动无关）：`core/tests/runtime-compact.test.ts` 8 条（Windows 下 MemoryFileSystem 键为正斜杠而 `normalize` 产出反斜杠，临时还原 compact 三文件到 HEAD 同样 8 失败）；`core/tests/tool-contracts.test.ts` 3 条（`InspectGenUi` 缺 `runtimeOutputSchema` 等基线）；`bootstrap/tests/antigravity-host-env-guardrails.test.ts` 1 条（`routine views` 文案断言）。
