# 06 — Host 受管并行 Worktree 隔离、逐个分开合并与独立撤销（含复杂冲突自动解决重点验证）

Status: ready-for-agent

## Parent

[01 — 多模型协同、跨应用画笔 × CUA 编排、Worktree 分开合并与可回收阻塞交互](01-multimodal-ink-cua-and-collapsible-interactions.md)

## What to build

基于 ZCode 既有受管 Worktree 与 Git Checkpoint 底座，实现多写仓 Worker 免确认隔离施工、主模型逐个分开合并、不破坏他人成果的指定独立撤销以及隔离区冲突解决（覆盖故事 14–20）：

- **补齐 CLI → Host 受管 Worktree 反向端口**：严格遵循“设备侧 Host（本机 Window Host 或远端 Source Server Core）独占受管目录、记录与落盘”的单一所有者契约，CLI 不另建目录管理器；通过预留反向端口复用受管外部目录、`.worktreeinclude` 拷贝、源仓库 Trust/权限/MCP/记忆映射、设置页设备管理视图与删除租约，按 `workspaceIdentity` 与执行代次寻址。
- **并发自动分配与一致脏基线**：已知有多路写仓时，在首个写入前按 Settings 写仓并发上限（默认 2，可调 1–4）免确认分配独立受管 worktree（在 [05b](05b-dual-mode-governance-and-tuning.md) / [05d](05d-strict-intent-worker-gate-and-localization.md) 的 `Intent` 模式下，主 Agent 不直接修改项目源码，用户确认卡在「派发可写执行层 Worker」这一步，获批放行后多路 worktree 分配仍保持免确认自动完成，且由独立 Worktree + 验收合入/返工/丢弃兜底 Worker 执行期间顺带修改的辅助文件范围；受管 worktree 目录 `<dataBaseDir>/.zcode/worktrees/` 与独立实验目录 `<dataBaseDir>/.zcode/experiments/` 分根管理、互不误删）；已有写入在主目录进行时新到的并行请求等待安全边界，严禁边写边迁移；非 Git、关闭隔离、设备不支持或分配失败时安全串行降级（分配失败绝不直接启动第二个写入者）。同批任务共享同一基线（记录 HEAD、暂存、未暂存与非忽略未跟踪文件，复用 fork 带入逻辑且不动用户 `git stash`；取样期状态变化则重取），仅封存相对基线的净变更，严禁 Worker 自行向主分支 merge 或 push。
- **逐个分开合并与主工作区零脏落盘**：Worker 在各自目录自测后交主模型串行验收「合入 / `SendMessage` 原位返工 / 丢弃」。Host 按源仓库串行落盘，持久化记录操作 ID、Worker、执行代次、基线、受影响路径、合前/合后快照、实际落入差异、提交方式与结果（断线重启按 ID 查询核验，未决操作绝不重复应用）。默认仅落净文件补丁并保留真实 `index` 与原有暂存划分；可选独立提交模式使用隔离 index（无法保留用户已有暂存时停止并提示）。合并预检与落盘均在隔离目录完成，冲突时在子 worktree 内修订验证，严禁在用户主工作区写入冲突标记或直接对脏文件跑 `git apply --3way`。多文件部分写入失败仅恢复仍与本次写入一致的路径，其余交用户处理。
- **指定独立撤销（即便后续已合入其他 Worker 及新增人工修改）**：结合原生 Git Checkpoint 快照与冲突检测（不改真实 `index`），撤销指定 Worker A 时对 A 的实际落入差异求逆，与当前状态在隔离目录三方合并：无冲突且验证通过时重验并应用，完整保留 B 与人工修改；遇到重叠、依赖或验证失败时保留现场展示差异交用户决定。已提交成果以独立反向提交撤销。
- **复杂冲突自动解决（设置独立开关 + 重点验证门禁）**：归属 Settings「并行任务」独立开关，仅在隔离目录生成合入或撤销候选，独立验证通过并经重新审阅后才可落盘；关闭或失败时交原 Worker 返工或人工处理。
- **Windows 安全清理**：无净变更且无占用时回收；丢弃或清理先校验归属，仅终止该 Worker 自己启动并仍占用该目录的子进程并等待会话释放；遇 Windows 外部文件锁走原生「删除未完成」与延迟回收，保留未决操作依赖的引用。

## Acceptance criteria

- [ ] 多路写仓 Worker 自动经 CLI → Host 反向端口分配外部受管目录，完整带入主工作区已暂存、未暂存与未跟踪文件且不污染用户 `git stash`；非 Git、关闭开关或分配失败安全串行不竞写。
- [ ] 在真实临时 Git 仓库完成完整流程验证：合入 A、打回 B 原位返工、丢弃 C、再合入 B 并新增用户人工修改（含暂存区改动）后单独撤销 A；验证文件内容、真实 `index` 暂存划分、提交历史、stash、隐藏引用与目录回收全部准确。
- [ ] 覆盖同文件不同行、真实冲突（主工作区零冲突标记）、合入前现场变化重算、多文件写入中断局部恢复、断线按操作 ID 防重入、Windows 进程树清理与文件锁延迟回收及远端重连。
- [ ] **重点验证门禁（复杂冲突自动解决）**：验证开/关、冲突候选仅在隔离目录生成并经独立验证与重审才落盘，失败或运行中关闭安全回退且不破坏主工作区。
- [ ] 通过 CLI Core / Host 真实临时 Git 仓库集成测试；`pnpm typecheck`、`pnpm lint` 与 `pnpm architecture:check --changed` 通过。

## Blocked by

- [04 — 动态自由职责 Worker、模型解析链与主/子代理提示词适配](04-dynamic-worker-model-resolution-and-prompts.md)
