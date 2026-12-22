# 多子代理并发审批排队交互规格（T4）

## 背景与痛点

子代理（含嵌套子代理）发起的权限请求与提问统一汇聚到根（父）会话的 `pendingInteractions` 数组。此前 `packages/ui/src/v4/V4InteractionDialogs.tsx` 使用 `.find(...)` 固定仅渲染队列中第 1 条非 `workspaceHookReview` 挂起交互，导致：

1. 多个子代理并发等待审批时，用户看不到还有几条在等；
2. 收起第 1 条复杂审批想去核对时，后面的简单审批无法露出或跳过先行处理，整批子代理被队首阻塞。

在 `Native` / `Intent` 双模式（尤其是 `Intent` 下并发派发/授权多个执行层 Worker）下，多条并发挂起交互更加常见，必须提供无阻塞的排队浏览与自由切换能力。

## 状态所有者与单一路径

```text
CLI Runtime (pendingInteractions 有序队列，唯一权威事实)
  ├─ desktop-continuous 实时快照/事件 ──┐
  └─ web-remote-replayable snapshot+gap ┘
                                        ▼
Renderer UI (纯局部视图状态，按 workspaceKey + sessionId 隔离):
  - activePendingInteractionId: 当前选中查看的 interactionId（默认队首）
  - collapsedInteractionIds: Set<interactionId>（每条交互独立折叠态）
  - elicitationFormDraftsByRequestId / permissionFeedbackDrafts: 按 interactionId 独立草稿
  - lastVerifyConclusionByInteractionId: 按 interactionId 独立核对结论
```

- **唯一服务端真相**：`currentSnapshot.pendingInteractions` 过滤出全部可渲染非 Hook 项（`permission` / `userInput` / `pluginInstall`），保持服务端队列顺序，不新建第二套队列。
- **纯本地选中态**：`activePendingInteractionId` 属于 renderer-local 状态（不跨端强制同步）；若当前选中项已被任一端决议移除，自动收敛到剩余列表中的下一项（或新的队首），若列表为空则清除。

## 交互行为规则

1. **单条挂起（`count <= 1`）**：保持现有简洁界面，不显示多余排队控件。
2. **多条并发挂起（`count >= 2`）**：
   - **展开弹窗顶部**：展示排队指示器（如 `1 / 3`），提供「上一条 / 下一条」切换按钮及下拉列表（每项列出序号、来源子代理标签/主会话、工具名或意图摘要、是否已收起/留有草稿标识）。
   - **收起胶囊**：当存在多条挂起且当前选中项已收起时，胶囊同步显示待处理总数与当前序号（如 `1 / 3`），并提供一键切换查看其他挂起项的入口（点击切换到未收起的 B/C 时立即展开 B/C 处理，不丢失 A 的折叠态与草稿）。
   - **自由跳批与状态隔离**：
     - 用户可任意切换查看并先批准/拒绝第 2 或第 3 条；
     - 每条交互的折叠态、选项勾选、自定义意见草稿、核对结论均按各自 `interactionId` 严格隔离，切换绝不串稿或丢失；
     - 对 `AskUserQuestion` 倒计时暂停仍遵循原规则：仅对用户实际查看并产生有效操作的对应 `interactionId` 发送幂等 snooze，切走不误停其他项。
   - **双端收敛**：桌面端或手机远控任一端决议队列中任意一条后，另一端通过 snapshot 自动移除该条并平滑切换到剩余待处理项。
   - **兼容 `Esc` 规则**：展开态按 `Esc` 只收起当前正在查看的这一条；收起态按 `Esc` 只清空核对输入，绝不误拒队列中任何挂起项。

## 影响文件与测试验证

- **涉及文件**：
  - `packages/ui/src/v4/V4InteractionDialogs.tsx`
  - `packages/ui/src/v4/InteractionQueueBar.tsx`（或复用现有轻量 header 组件，须遵守 `architecture-policy.yaml` 模块边界）
  - `packages/ui/src/PermissionDialog.tsx`、`packages/ui/src/ElicitationDialog.tsx`、收起胶囊组件
  - `packages/ui/src/i18n/locales/*.ts`（10 语言包）与 `packages/shared/src/test-ids.ts`
- **验收场景（Desktop V4 E2E）**：
  - 同会话并发存在 2+ 条挂起审批（含不同子代理 origin）：展示 `1 / 2` 与来源摘要；
  - 在第 1 条写入拒绝理由草稿并收起后，切换至第 2 条先行批准；第 2 条收口后自动回显第 1 条且其折叠态与草稿完好；
  - 全部决议后排队条与胶囊完全消失。
