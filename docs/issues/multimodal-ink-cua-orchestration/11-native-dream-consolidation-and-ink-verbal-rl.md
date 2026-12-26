# 11 — 原生 Dream 闲时治理（记忆防累加 + 画笔 Verbal RL 慢环）与开关收口

Status: ready-for-agent

## Parent

[01 — 多模型协同、跨应用画笔 × CUA 编排、Worktree 分开合并与可回收阻塞交互](01-multimodal-ink-cua-and-collapsible-interactions.md)

## What to build

复用 ZCode 原生 Memory Dream 跨进程锁与节流调度器，落地 Settings 自选 Dream 模型、长期记忆防累加合并覆写与独立隔离的画笔 Verbal RL / Insight Governance 慢环治理（覆盖故事 4–5、45）：

- **Settings 自选 Dream 模型与双轨独立调度**：在 Settings「个性化与记忆」提供复用已配置供应商模型的 Dream 模型选择器、定期整理开关、手动立即整理按钮与默认关闭的「通用口头偏好同步到长期记忆」开关。复用原生 Dream 跨进程锁与最小间隔节流，将「普通 4 阶段长期记忆整合」与「画笔策略治理任务」独立解耦——关闭个性化学习时，普通记忆 Dream 仍可照常独立运行，手动整理也绝不触碰画笔数据。
- **画笔 Verbal RL / Insight Governance 慢环**：仅在个性化学习开启、存在新脱敏反馈、满足整理条件（样本积累、规则冲突或超预算）、达到最小间隔且前台空闲时自动运行（前台任务始终优先）；远端整理须事先获准，且严禁上传原始截图、录音或笔迹点列。基于脱敏纠偏 Replay Buffer 执行 Verbal RL 提炼策略卡、按细分场景分裂冲突规则、剪枝过时低效规则，并按版本号写回 Ink Policy Store（若整理期间用户编辑或清空了规则，递增版本号使旧任务结果安全废弃，绝不覆盖用户新状态）。
- **Dream 提示词适配与单一所有者守卫**：保持原生 4 阶段记忆整合提示（合并去重、相对日期转绝对日期、过期覆写防无限累加）不变，新增独立隔离的英文 `Ink Policy Governance` 整理模板，明确禁止将任何画笔规则混写进 `MEMORY.md` 或 `claude-mem`。
- **全量开关无损降级收口**：核验全部独立开关（跨页预提取、免传原图、入口分流、双脑盲审、语音提前规划、精准取消、虚拟光标、活画面、核对旁路、多路写仓默认 Worktree 隔离、个性化学习、Dream 定期整理、口头偏好同步；按 [05b](05b-dual-mode-governance-and-tuning.md) 不再包含已退役的 Plan 规划节奏与自动进入 Plan 开关，按 [06](06-host-managed-worktree-merge-and-selective-undo.md) 方案 A 不再包含已移出范围的复杂冲突自动解决开关）关闭或依赖缺失时，基础主流程完整可用且及时释放不再使用的资源。

## Acceptance criteria

- [ ] Settings 可自选已配置模型作为 Dream 模型并支持定期开关与手动触发；远端整理遵守事先获准约束，前台任务优先。
- [ ] 普通 4 阶段记忆整合可独立于画笔个性化学习运行，合并重复与覆写过期事实有效抑制记忆膨胀；画笔慢环仅消费脱敏反馈，零原图/录音/笔迹上传，零画笔规则泄漏进 `MEMORY.md` 或 `claude-mem`。
- [ ] **并发竞态验收**：覆盖「整理进行中关闭个性化学习」「整理进行中清空已学规则」「整理进行中用户手工编辑规则」三类竞态，确认迟到 Dream 结果因版本号不匹配被安全丢弃、绝不回写脏数据。
- [ ] 通用口头偏好同步默认关闭；全部设置开关关闭或依赖缺失时基础主流程端到端可用。
- [ ] 通过 CLI Core Dream 治理与并发测试及 Desktop Settings E2E 验证；`pnpm typecheck`、`pnpm lint` 与 `pnpm architecture:check --changed` 通过。

## Blocked by

- [10 — 个性化学习总开关：本地 `$Q` + 衰减 Bandit 快环、三档删除信任与记忆单一所有者隔离](10-personalization-online-rl-fast-loop-and-memory-isolation.md)
