# 02 — 阻塞弹窗可回收胶囊、语音恢复与只读核对旁路

Status: in-progress

## Parent

[01 — 多模型协同、跨应用画笔 × CUA 编排、Worktree 分开合并与可回收阻塞交互](01-multimodal-ink-cua-and-collapsible-interactions.md)

## What to build

为桌面与远控主对话落地统一的「阻塞弹窗可回收胶囊 + 只读核对旁路」端到端闭环（覆盖故事 33–38）：

- **统一交互壳与明确按钮语义**：覆盖计划审批（`ExitPlanMode`）、提问（`AskUserQuestion`）、动态工作流确认（`CreateWorkflow`）及普通权限确认四类阻塞弹窗；废除易误导的「忽略」，拆分为显式的「收起」与「拒绝 / 取消」。
- **局部折叠态与草稿/倒计时保护**：CLI Runtime 的 `pendingInteractions` 保持唯一真相源；前端按工作区身份与 `sessionId + interactionId` 维护纯局部 `collapsedInteractionIds`。点击「收起」或在审批面板按 `Esc` 后，弹窗折叠为主输入框上方的紧凑胶囊，完整保留已勾选选项与半截自定义输入草稿；仅对存在 `autoResolution` 的问答请求发送幂等 snooze（由 CLI 仲裁到期、暂停与多端回答，暂停确认后本轮不恢复计时；未确认时展示同步态，已到期或另一端完成按最新 snapshot 收口）。
- **回收态解锁与语音恢复**：弹窗展开隐藏 Composer 时保持原有禁用与自动 cancel 规则；当开启核对且弹窗处于收起胶囊态时，立即解锁主输入框、桌面语音输入（同步更新语音输入在展开禁用 / 回收恢复的验收契约）、代码选区引用与右侧辅助对话，并在输入区标示「核对提问模式（不打断挂起项）」，同时保证挂起的计划/提问/待确认权限绝不提前放行，也不允许输入误投主会话或后台 Worker。
- **双路径只读核对旁路（适配实施基线）**：
  - 鉴于现有 App 层 `/btw` 与 `/side` 为别名且现有 `selection_side_chat` 允许写文件，本票新增显式运行时约束：① 无工具快问走独立无工具请求（可附当前选区与引用、复用安全的主请求前缀，缺少快照时使用有界上下文）；② 查仓核对复用辅助对话展示与会话机制，但在运行时强制启用只读许可清单（禁止文件写入、授权、CUA 与继续派发），无法保证只读时仅提供无工具快问；普通 `/side` 与 `/btw` 既有行为保持不变。
  - 关闭核对开关后，用户仍可收起弹窗、翻看代码、保留草稿并恢复审批，仅禁用挂起期间的核对对话发送。
- **`Esc` 消费规则**：存在挂起阻塞交互时，展开态 `Esc` 只收起为胶囊；收起态 `Esc` 只清空核对输入（录音中仍先取消语音），均不停止当前执行、不拒绝挂起项；停止须显式点击停止按钮。
- **重展带回与审批前复验**：重新展开弹窗保留原草稿，提供可选的「带入刚才核对结论」轻按钮填充修改意见、提问回答或拒绝理由（未带入的旁路问答绝不污染主会话历史与主缓存）。点击批准前由运行时复验交互仍待处理且产物版本/目标未变，变更时展示新差异要求重新审阅。
- **双端收敛**：折叠态仅作用于本端视图，但桌面 `desktop-continuous` 与手机 `web-remote-replayable` 任一端完成审批后，另一端的弹窗或胶囊随 snapshot 自动收敛清除，双端并发决议只产生一次结果。

## Acceptance criteria

- [ ] 计划审批、提问、动态工作流确认与普通权限确认均拆分出「收起」与「拒绝 / 取消」，不再出现含糊的「忽略」；收起绝不触发拒绝或终止当前 turn。
- [ ] 收起后保留勾选与自定义输入草稿，自动触发适用的 `autoResolution` 幂等 snooze（覆盖暂停与到期竞态），展开后草稿完好且支持一键带入核对结论。
- [ ] 收起态解锁主输入框、语音输入（与展开态禁用形成对比）、选区引用与辅助对话；核对旁路严格只读、无法写文件/代批/触发主执行、不污染主会话历史与主模型请求前缀。
- [ ] 关闭核对开关时仍支持收起、看源码、留草稿与恢复审批；挂起期间目标/产物版本变更时旧批准失效并提示重新审阅。
- [ ] 桌面连续流与手机可重放流双端验证：单端折叠互不干扰，任一端决议或双端并发决议仅产生一次权威结果且另一端胶囊自动清除。
- [ ] 通过 CLI Core 运行时测试与 Desktop V4 E2E 验证（不新增已退役的 App 业务单测）；`pnpm typecheck`、`pnpm lint`（复核 React Hooks 诊断）与 `pnpm architecture:check --changed` 通过。

## Blocked by

None (can start immediately)

## Progress

- 2026-12-19：Pass 2A（V4 协议、CLI Core/Bootstrap 只读核对、产物版本复验、snooze 幂等）与 Pass 2B（四类弹窗收起/拒绝拆分、胶囊、收起态 Composer/语音/选区/辅助对话解锁、`askSideQuestion` 与 `readOnlyVerify` 分流、核对结论带入、snapshot 收敛、展开态 `Esc` 收起、10 语言 i18n、VI-22 规格）已落地。
- 已验证：`pnpm typecheck`、`pnpm lint`（0 error；本次新增行无 React Hooks 诊断）、`pnpm architecture:check --changed` 通过；bootstrap 定向 Vitest 269/270，唯一失败为 `zcode-protocol.test.ts` 中 Windows 集成终端 shell 解析用例（本次未改动 shell 选择逻辑，疑为本机环境相关，待在基线上确认）。
- 未完成：新增 Desktop E2E `conversation-session/manual-review/pending/conversation-session-ask-user-question-collapse-capsule.test.ts`（含收起态 `Esc` 只清空核对输入断言）尚未录制 fixture 与实际运行；手机 `web-remote-replayable` 双端收敛尚未运行时验证。验证通过前保持 `in-progress`。
