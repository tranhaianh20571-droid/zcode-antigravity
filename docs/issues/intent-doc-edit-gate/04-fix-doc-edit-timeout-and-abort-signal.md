# 04 — 修复 `RequestDocEdit` 30 秒超时与漏传 `abortSignal`/`toolCallId` 导致重复弹总卡

Status: done

关联 Spec：
- [docs/specs/intent-doc-edit-gate-and-remove-experiments.md §2.6](../../specs/intent-doc-edit-gate-and-remove-experiments.md#26-requestdocedit-审批等待不设墙钟超时与取消透传不变量2026-12-26-缺陷收口)

## 1. 背景与已确认根因

真机验收原生模型调用 `RequestDocEdit`（特别是包含 >200 字 `details` 需要用户展开阅读时）暴露出两个连环缺陷：
1. **30 秒强行 `TOOL_TIMEOUT`**：`PermissionService.checkIntentMode` 对 `RequestDocEdit` 直接 `allow`（`mode.intent.docEditRequest`），总卡弹窗发生在 `requestDocEditToolHandler` 内部；但 `apps/zcode-cli/packages/core/src/tool/handlers/doc-edit.ts` 给 `requestDocEditToolEntry` 写死了 `timeoutMs: 30_000` 和 `timeout: { defaultMs: 30_000, maxMs: 30_000, allowCallOverride: false }`，而非 `timeout: { kind: "none" }`。总卡一弹出，30 秒 `ToolDeadline` 就开始倒计时，用户多看 30 秒即抛出 `recoverable: true` 的 `TOOL_TIMEOUT`。
2. **旧卡僵死 + 重复弹新卡 + 工具行脱节**：`apps/zcode-cli/packages/core/src/runtime/helpers/runtime-tools.ts` 中 `requestDocEdit: (input) => requestDocEditForRuntime(runtime, input, ...)` 漏传了 `context.abortSignal` 和 `context.toolCallId`。30 秒超时或取消触发后，挂在 `permissionBroker` 上的旧总卡收不到取消信号、不发 `PermissionResolved`，一直僵留在 UI 队列；同时模型收到 `recoverable: true` 超时错误立刻重试再次调用 `RequestDocEdit`，导致界面重复弹出多张总卡；此外事件里随机生成 `req_doc_edit_<uuid>`，与真实工具行 `toolCallId` 对不上号。

## 2. 精确修改清单

1. **`apps/zcode-cli/packages/core/src/tool/handlers/doc-edit.ts`**：
   - 移除 `metadata.timeoutMs: 30_000`（不设硬超时），将 `timeout` 改为 `{ kind: "none" }`（对齐 `agent.ts:576`、`escalate.ts:139`、`plugin-discovery.ts:140`），加中文注释说明根因与修复依据；
   - `requestDocEditToolHandler` 调用 `context.requestDocEdit` 时透传 `{ abortSignal: context.abortSignal, toolCallId: context.toolCallId, traceContext: context.traceContext }`。
2. **`apps/zcode-cli/packages/core/src/tool/types.ts`、`tool/executor/types.ts`、`runtime/helpers/runtime-tools.ts`**：
   - 扩展 `requestDocEdit` 回调签名接收可选执行上下文 `{ abortSignal?: AbortSignal; toolCallId?: string; traceContext?: TraceContext }`；
   - `runtime-tools.ts` 将 `options?.abortSignal`、`options?.toolCallId`、`options?.traceContext ?? getCurrentTraceContext() ?? runtime.rootTraceContext` 完整传给 `requestDocEditForRuntime`；
   - 清理 `runtime-tools.ts` 中多余的 `resolveDocEdit` 回调注入（若 `permission-capability.ts` 与测试无其他有效依赖则一并清理冗余调用，避免每次进入 `RequestDocEdit` 前多跑一次无用的磁盘预检；若已有单测直接测 `resolveRuntimeDocEditContext` 则保持纯函数导出但不在热路径重复调用）。
3. **验证 Antigravity 侧一致性**：
   - 核查 `apps/zcode-cli/packages/core/src/runtime/methods/external-turn.ts` 中 `createExternalTurnDocEditHost` 与 `zcode-host-doc-edit-tools.ts` 均已正确透传 `abortSignal`，确认无隐式 30 秒超时或漏传。

## 3. 回归测试与门禁（严禁运行慢速 E2E）

- 在 `apps/zcode-cli/packages/core/tests/intent-doc-edit.test.ts` 补充聚焦回归测试：
  1. `resolveTimeoutMs(requestDocEditToolEntry, ...)` 返回 `undefined`，且通过 `ToolExecutor` 执行 `RequestDocEdit` 并用虚拟时钟推进 > 30,000ms（如 120,000ms）后仍正常等待用户响应、不抛 `ToolTimeout`，随后用户批准正常完成；
  2. 通过 `ToolExecutor` 执行 `RequestDocEdit` 期间触发 `abortSignal` 中止：验证 `permissionBroker.requestPermission` 收到的 `signal.aborted === true`、发出 `PermissionResolved(decision: "deny")`、无挂起残留，且 `PermissionRequested` 与 `PermissionResolved` 的 `toolCallId` 严格等于本次 `ToolCall.id`（不再是随机 `req_doc_edit_*`）。
- 必须执行并如实汇报：
  - `pnpm typecheck`
  - `pnpm --filter "./apps/zcode-cli/packages/*" typecheck`
  - `pnpm lint`
  - `pnpm architecture:check --changed`
  - 运行 `apps/zcode-cli/packages/core/tests/intent-doc-edit.test.ts`（Windows 加 `--no-file-parallelism --testTimeout=60000`）。

## Comments

### 2026-12-26 实施落点与门禁结果

- **代码落点**：
  - `apps/zcode-cli/packages/core/src/tool/handlers/doc-edit.ts`：移除 `metadata.timeoutMs: 30_000`，将 `timeout` 改为 `{ kind: "none" }`（中文注释写明根因与修复依据）；`requestDocEditToolHandler` 透传 `{ abortSignal, toolCallId, traceContext }`。
  - `apps/zcode-cli/packages/core/src/tool/types.ts`、`tool/executor/types.ts`：新增 `RequestDocEditExecutionContext` 并扩展 `requestDocEdit` 回调签名接收可选执行上下文。
  - `apps/zcode-cli/packages/core/src/runtime/helpers/runtime-tools.ts`：将 `abortSignal` / `toolCallId` / `traceContext` 完整传给 `requestDocEditForRuntime`；清理热路径上多余的 `resolveDocEdit` 注入（`resolveRuntimeDocEditContext` 纯函数保留导出）。
  - 已核查 Antigravity 侧 `external-turn.ts` 的 `createExternalTurnDocEditHost` 与 `zcode-host-doc-edit-tools.ts`：均无隐式 30s 超时，`abortSignal` 已正确透传。
- **回归测试**（`apps/zcode-cli/packages/core/tests/intent-doc-edit.test.ts` 新增 2 条）：
  - `resolveTimeoutMs(requestDocEditToolEntry, ...) === undefined`，虚拟时钟推进 120s 仍挂起等待、不抛 `ToolTimeout`，用户批准后正常完成；
  - 挂起期间触发 `abortSignal`：`permissionBroker` 立即收到中止，发出 `PermissionResolved(decision: "deny")` 无挂起残留，`PermissionRequested` / `PermissionResolved` 的 `toolCallId` 严格等于本次 `ToolCall.id`。
  - 实测：`pnpm --filter @zcode/core exec vitest run tests/intent-doc-edit.test.ts --no-file-parallelism --testTimeout=60000` → **16 passed / 16**。
- **门禁**：
  - `pnpm --filter "./apps/zcode-cli/packages/*" typecheck`：通过（exit 0）。
  - `pnpm lint`：通过（0 errors；528 warnings 均为存量，本次改动文件无新增 `react/exhaustive-deps` / `react/rules-of-hooks` 诊断）。
  - `pnpm architecture:check --changed`：通过（violations 0 / new 0）。
  - `pnpm typecheck`：受本机已有 `packages/desktop/out/app-control-navigation/*.d.ts` 缺失影响（`TS6305` / `TS7006`，与本改动无关）未全量通过；已单独确认 `packages/shared`、`packages/services`、`packages/ui` 及 CLI 全部包类型检查通过。
  - 已运行 `node scripts/build-desktop-agent-cli.mjs` 重建桌面 CLI bundle（staged `packages/desktop/bundled-agents/win32-x64/glm/zcode.cjs`）。
