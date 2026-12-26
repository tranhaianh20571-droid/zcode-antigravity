# 03 — 文档修改总卡 UI、部分勾选批准与 10 语言本地化

Status: done
Blocked by: 02

关联 Spec：
- [docs/specs/intent-doc-edit-gate-and-remove-experiments.md](../../specs/intent-doc-edit-gate-and-remove-experiments.md)
- [docs/plan-mode-approval-boundary.md](../../plan-mode-approval-boundary.md)
- [DESIGN.md](../../../DESIGN.md)

## 1. 目标与范围

在工单 02 落地 V4 协议与 Core/Antigravity 文档总卡能力后，完成桌面与手机 Web 共用的「文档修改总卡」UI、部分勾选交互、只读文件预览联动与 10 套语言包本地化。

## 2. 精确修改清单

### A. 新增总卡内容组件（`packages/ui/src/IntentDocEditPermissionBlock.tsx`）
1. 严格遵守 `DESIGN.md`（使用 `text-ui-*` 字号、`min-w-0` 响应式防挤压、遵循既有语义色板与间距）及 `IntentCommandRunPermissionBlock` / `WorkerDispatchPermissionBlock` 视觉风格：
   - **顶层整体原因（`why`）**：以清晰易读文本展示 `context.reason`（无灰底大说明书框）。
   - **文件清单区**：逐项渲染 `context.items`：
     - **复选框**：当 `items.length >= 2` 时显示每项复选框（受控由 `PermissionDialog` 管理，默认全选，切换 `interactionId` 时重置状态）；`items.length === 1` 时隐藏复选框；
     - **客观操作徽标**：`create` → 本地化「新建」浅徽标、`modify` → 本地化「修改」浅徽标、`delete` → 本地化「删除」红色强警示徽标（`text-destructive` + 警示边框/底色）；
     - **路径与点击只读预览**：展示 `item.displayPath`（等宽字体、文件名视觉突出、完整路径 hover tooltip）；当 `item.action !== "create"`（即 `modify` / `delete` 的已存在文件）且宿主提供文件预览回调时，点击路径直接只读打开右侧文件预览，**绝不打断、不取消、不关闭当前挂起总卡**；
     - **改法概要与详情折叠**：直接展示 `item.summary`；当 `item.details?.trim()` 非空时，渲染独立可折叠组件「展开详细改动说明 / 收起详细改动说明」（每项折叠状态相互独立，复用 `Collapsible`）。
2. 在 `architecture-policy.yaml` 按既有 `packages/ui/src` 规则登记新文件（如受管清单要求）。

### B. 接入 `PermissionDialog`、展示适配与双端应答（`packages/ui/src/`）
1. `pendingInteractionAdapter.ts` / `permissionPresentation.ts`：
   - 透传 `docEdit?: PermissionDocEditContext`；
   - 提供本地化标题与收起胶囊/T4 队列摘要映射（单文件区分新建/修改/删除，多文件显示「确认变更 {count} 个文档」），**绝不暴露英文诊断句或 `docEdit` 代码标识**。
2. `PermissionDialog.tsx`：
   - 识别 `docEdit` 卡片，纳入 bounded 限高决策卡布局 **`max-h-[min(56dvh,32rem)]`**（标题、`?`、`why` 与清单为唯一纵向滚动区，底部操作按钮与拒绝反馈固定可见；矮屏整窗单滚动）；
   - **标题旁单个 `?` 补充说明浮层**（复用与 `IntentCommandRunPermissionBlock` 同款 `Popover`，支持悬停/聚焦/点击，`Escape` 仅关浮层不收起卡片）：集中展示固定边界说明（仅放行本次勾选的文件路径、获批删除项立即执行、写改项仅本轮有效结束自动收回、清单外与业务代码仍禁改）与完整 `context.workspaceRoot`；
   - **勾选状态与主按钮联动**：
     - 维护按 `interaction.interactionId` 隔离的选中路径集合 `selectedDocPaths`（初始默认全选 `items.map(i => i.path)`）；
     - 主批准按钮动态文案：单文件「批准」、多文件全选「批准全部（{count} 个文档）」、部分勾选「批准所选（{selected} / {total} 个文档）」；当 `selectedDocPaths.size === 0` 时禁用主按钮；
     - 点击主批准按钮时，经现有 V4 `respondInteraction` / `resolvePermission` 通路附带 `content: { approvedPaths: Array.from(selectedDocPaths) }`；点击「拒绝」不附带 `approvedPaths`，继续支持附带修改反馈文字；
   - 保留既有收起胶囊、草稿保留、`/side` 只读核对旁路、主输入框新消息抢占、T4 多卡并发排队及桌面 `desktop-continuous` / 手机 `web-remote-replayable` 双端同步收敛。

### C. 10 套语言包全量补齐（`packages/ui/src/i18n/locales/`）
- 在 `zh-CN`、`en-US`、`ja-JP`、`ko-KR`、`es-ES`、`hi-IN`、`id-ID`、`pt-BR`、`ru-RU`、`tr-TR` 全部 10 个语言文件中补齐新增 `chat.permission.docEdit.*` key：
  - 标题（单文件新建/修改/删除、多文件批量）、收起胶囊摘要、`?` 浮层 `aria-label` 与固定说明文本、工作区目录标签、操作徽标（新建/修改/删除）、折叠详情展开/收起、点击预览提示、按钮文案（批准 / 批准全部 / 批准所选 / 拒绝）。

## 3. 架构约束与验证要求（严禁运行慢速 E2E）

- 严格遵守 `DESIGN.md` 与 `AGENTS.md`：UI 不直接调用 Repo，不直接调用 `window.zcode`；不新增 App 业务单测（遵循 `docs/testing/unit-test-quality.md`）。
- **严禁运行任何 Desktop E2E / Playwright / WDIO 测试**。
- 修改 React 组件或 hooks 后，必须执行 `pnpm lint`（Oxlint），重点逐条复核本次改动新增及相关的 **`react/exhaustive-deps` 与 `react/rules-of-hooks` 诊断**（不得因退出码为 0 而忽略告警，也不得机械塞入不稳定对象或禁用规则）；若涉及根配置忽略的文件须按 `docs/testing/react-hooks-lint.md` 补扫。
- 必须执行全部静态与构建验证并报告真实结果：
  - `pnpm typecheck`
  - `pnpm --filter "./apps/zcode-cli/packages/*" typecheck`
  - `pnpm lint`
  - `pnpm architecture:check --changed`
  - 重新构建 CLI bundle（如仓库发布/桌面加载脚本有对应 build 命令，按 `package.json` 实际脚本核对并执行）。

## Comments

### 2026-12-26 — 实施完成

- **A. 新增 `packages/ui/src/IntentDocEditPermissionBlock.tsx`**：
  - 顶层展示 `context.reason`（why）；逐项渲染 `context.items`：`items.length >= 2` 时显示复选框（受控由 `PermissionDialog` 管理），单文件隐藏复选框；`create`/`modify`/`delete` 分别渲染浅色/信息/红色 `text-destructive` 强警示徽标（`chat.permission.docEdit.action.*`）；`displayPath` 等宽展示并视觉突出文件名、完整绝对路径作为 tooltip；`action !== "create"` 且宿主提供 `onOpenPreview` 时路径变为按钮，点击只读打开右侧预览（`event.preventDefault()/stopPropagation()`，绝不关闭或打断挂起总卡）；直接展示 `summary`，`details` 非空时每项独立 `Collapsible`（`chat.permission.docEdit.showDetails/hideDetails`）。
  - `architecture-policy.yaml` 的 `intent-doc-edit-gate-new-files` 已登记 `packages/ui/src/IntentDocEditPermissionBlock.tsx`。
- **B. 接入与双端应答**：
  - `pendingInteractionAdapter.ts` 透传 `docEdit`；`permissionPresentation.ts` 新增 `resolvePermissionDocEditTitle`（单文件按客观动作区分新建/修改/删除，多文件「确认变更 {count} 个文档」），并接入 `reasonCodeToMessageId`/`reasonCodeToMessageId`/`resolvePermissionReasonText`/`resolvePermissionInteractionTitle`，收起胶囊与 T4 并发排队摘要同步本地化，不暴露英文诊断句或 `docEdit` 标识。
  - `PermissionDialog.tsx`：识别 `docEdit` 并纳入 bounded `max-h-[min(56dvh,32rem)]`（标题/why/清单为唯一滚动区）；标题旁单个 `?` `Popover` 展示四条固定规则与完整 `workspaceRoot`（`Escape` 仅关浮层）；按 `requestId/interactionId` 隔离 `selectedDocPaths` 状态，切换卡片时重置回默认全选；主批准按钮动态文案「批准 / 批准全部（{count} 个文档）/ 批准所选（{selected} / {total} 个文档）」，0 勾选时禁用主按钮并阻断 `respondWithOption`；批准经 `onRespond(..., content: { approvedPaths })` 透传，拒绝不附带 `approvedPaths` 且继续支持反馈文字；Shift+Tab 可从首个选项退回清单末控件。
  - `V4InteractionDialogs.tsx` 新增 `onOpenCodeViewer` prop 并构造带 `workspacePath/workspaceIdentity/workspaceRemoteSessionId` 的 `createCodeViewerSourceForWorkspaceFile(path)` 源；`SessionPane.tsx` 将 `onOpenCodeViewer` 透传给 `V4InteractionDialogs`。
- **C. 10 套语言包**：`zh-CN`、`en-US`、`ja-JP`、`ko-KR`、`es-ES`、`hi-IN`、`id-ID`、`pt-BR`、`ru-RU`、`tr-TR` 全部补齐 21 个 `chat.permission.docEdit.*` 键（标题 4、规则/浮层 6、徽标 3、折叠 2、预览提示 1、选择项 1、按钮 4），键集合经脚本校验 10 套一致且代码引用无缺失/无冗余。
- **验证结果**：
  - `pnpm architecture:check --changed`：OK，0 违规。
  - `pnpm typecheck`：exit 0；`pnpm --filter "./apps/zcode-cli/packages/*" typecheck`：exit 0；`pnpm exec tsc -p packages/ui/tsconfig.json --noEmit`：exit 0。
  - `pnpm lint`：0 errors，525 warnings（均为存量）；本次改动文件（`IntentDocEditPermissionBlock.tsx`、`PermissionDialog.tsx`、`V4InteractionDialogs.tsx`、`pendingInteractionAdapter.ts`、`permissionPresentation.ts`）经 oxlint JSON 复核 0 条诊断；`SessionPane.tsx` 仅 1 行 prop 透传，其 28 条 `react/exhaustive-deps` 均为存量（行号与 HEAD 相同）；无新增 `react/rules-of-hooks` 诊断。
  - `pnpm --dir apps/zcode-cli run lint`：1 error（`@zcode/adapters src/plugins/index.ts` 801 行，HEAD 预存无关）+ 97 warnings（均为存量，无本次文件新增）。
  - CLI bundle：已执行 `node scripts/build-desktop-agent-cli.mjs`（exit 0），重建 `apps/zcode-cli/packages/cli/dist/zcode.cjs`（16.6 MB）并暂存到 `packages/desktop/bundled-agents/win32-x64/glm/zcode.cjs`；校验产物包含 `doc-edit-batch`、`RequestDocEdit`、`zcode_request_doc_edit`、`intentDocEdit`。
