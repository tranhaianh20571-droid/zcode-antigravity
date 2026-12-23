# 01 — Native `general-purpose` 与 Intent 专属 `worker` 分离、动态身份提示词与独立模型位

Status: done

关联 Spec：[docs/specs/intent-worker-separation-and-antigravity-orchestration.md](../../specs/intent-worker-separation-and-antigravity-orchestration.md)

## 1. 目标与范围

将原版 `general-purpose` 回归为 `Native` 模式专属通用子代理，新增 `Intent` 模式专属的内置执行层 **`worker`**，并完成：
1. `Native` 与 `Intent` 新建 `Agent` 时的严格互斥 + 切模式后存量 `SendMessage` 续聊兼容；
2. `worker` 采用「主会话执行内核降级版」底盘 + 首段动态身份提示词（`role` + `role_prompt`）+ `acceptance_criteria`；
3. 设置页与持久化层为 `worker` 提供独立默认模型配置位（不再借壳 `general-purpose`），且派发确认弹窗醒目展示本次实际落选模型与思考档位；
4. 明确拒绝将 `antigravity-acp` 模型解析为 `worker` 模型，返回可恢复的原生模型候选提示。

## 2. 精确修改清单

### A. 共享类型与持久化（`packages/shared` + `packages/services`）
1. **`packages/shared/src/subagent-runtime-config.ts`**（及同步引用处）：
   - 将内置子智能体枚举从 `["general-purpose", "Explore"]` 扩展为 `["general-purpose", "Explore", "worker"]`；
   - `modelSelectionOverrides` 新增 `"worker": modelSelectionSchema.optional()`；
   - 保持旧配置文件向后兼容（旧数据缺 `"worker"` 字段时正常解析，不影响原有 `"general-purpose"` 覆盖）。
2. **`packages/services/src/subagents/subagentsService.ts`** & **`packages/services/src/data-sync/subagentDataSync.ts`**：
   - 将 `"worker"` 纳入 `BUILT_IN_AGENT_NAMES`、`builtInModelInheritParent` 与 `modelSelectionOverrides` 读写、数据同步及自定义重名校验（防止用户手动写出 `worker.md` 撞内置名）；
   - 为内置 `worker` 提供只读 profile 元数据（`path: "built-in:worker"`），与 `general-purpose` / `Explore` 并列展示在设置中。

### B. CLI Core：内置 `worker` 底盘、模式互斥与模型解析（`apps/zcode-cli/packages/core` & `contracts`）
1. **恢复原版 `general-purpose` 定位 & 新增 `worker` 定义**：
   - `apps/zcode-cli/packages/core/src/subagent/general-purpose.ts` & `profile.ts`：
     - `general-purpose` 回归 `Native` 模式通用子代理（保留其通用能力，不再混写 Intent 专属执行层语义）；
     - 新增 `worker` 内置 profile 定义（`WORKER_AGENT_TYPE = "worker"`，只供 `Intent` 模式使用）及 `buildWorkerSystemPrompt({ role, rolePrompt, acceptanceCriteria, midConversationSystem })`；
     - `worker` system prompt 结构（**主会话执行降级版**）：
       1. 顶部动态身份段（紧跟 `CLI prefix`）：若有 `role` / `rolePrompt`，直接作为首段身份锚点（`You are a Zeno execution Worker acting as: <role>.` + `<rolePrompt>`），否则使用简洁通用执行 Worker 首句；
       2. 复用主会话核心执行纪律模块：`buildDynamicBehaviorSection()`（代码风格、操作谨慎、如实汇报）、`buildHarnessBlock(midConversationSystem)`（专用工具优先、并行调用、被拒调整）、`buildContextManagementSection()`、`buildFinishingWorkSection()`（抗过早停止、先诊断修复报错与单测）；
       3. Worker 协作与安全纪律：不扩散范围、不派生子代理、不调 `ExitPlanMode` / 会话控制工具、worktree 分支保护（含区分“有 Worktree 隔离允许增量修改共享挂载文件、尽量避免与并行 Worker 重写同一核心函数” vs “共享目录避免同文件并发写”）、汇报格式与 `coordinator_steer` / `user_direct_steer` 1 跳纠偏优先级；
       4. `## Acceptance criteria`（若有）。
2. **工具 Schema 与参数扩展（`packages/contracts` + `core/src/tool/handlers/agent.ts`）**：
   - `AgentInputSchema` 新增可选字段 `role_prompt?: string`（清晰描述：2–5 句由意图层按当前任务生成的专家身份视角与工作方法论，用于塑造 `worker` 首段身份提示词，不扩大权限）；
   - `Agent` 工具在 `Native` 与 `Intent` 下分别动态呈现可用内置类型：
     - `Native`：列表隐藏 `worker`，省略 `subagent_type` 默认 `"general-purpose"`，显式传 `"worker"` 时返回明确错误提示（仅 `Intent` 模式可用）；
     - `Intent`：列表隐藏 `general-purpose`，省略 `subagent_type` 默认 `"worker"`，显式传 `"general-purpose"` 时返回明确错误提示（`Intent` 模式请使用 `worker` 或只读 `Explore`）；
   - 保持 `SendMessage` 续接已有 `agentId` **不受切模式互斥拦截**（Intent 下续接可写子代理仍走确认）。
   - 不对 `worker` / `general-purpose` / `Explore` 添加人为并发硬上限。
3. **模型解析与 Antigravity 过滤（`core/src/runtime/helpers/subagent-selection.ts` & `core/src/runtime/methods/subagent.ts`）**：
   - `worker` 默认读取设置页 `worker` 覆盖模型 → 否则继承主会话；显式传 `model` / `reasoning_effort` 优先于默认配置；
   - 若解析出的最终 `worker` 模型属于 `antigravity-acp`（或无原生执行器支持的外部协议），明确返回可恢复错误并列出可用原生模型候选（确保 Antigravity 不作为 Worker 被派发）；
   - `role`、`role_prompt`、`acceptance_criteria` 优先注入 `worker` 首段；若传入自定义/插件 agent，也可按需追加任务意图但不覆盖其权限边界；
   - 在 `Intent` 派发确认弹窗的元数据 payload 中携带最终落选的 `resolvedModelLabel`（模型名 + 思考档位）与 `role`，供 UI 展示。

### C. UI 设置页与派发确认弹窗（`packages/ui`）
1. **`packages/ui/src/settings/ModelCollaborationSection.tsx`** & **`SubagentsSection.tsx`**：
   - 「Worker 默认模型」选择器绑定到内置 **`worker`** 槽位（不再绑定到 `general-purpose`），并在 `SubagentsSection` 清晰区分 `general-purpose`（Native 通用子代理）、`worker`（Intent 执行层 Worker）和 `Explore`（只读探索）；
   - 选择 Worker 默认模型时过滤或标注不可用作 Worker 的 `antigravity-acp` 模型，避免用户误选后派发失败。
2. **Intent 派发确认弹窗（`packages/ui/src/v4/V4InteractionDialogs.tsx` / `permissionPresentation.ts`）**：
   - 醒目展示本次派发的目标角色（`role`）与**实际落选的模型/思考档位**（如前端模型 A / 后端模型 B 一目了然）。
3. **10 语言 i18n（`packages/ui/src/i18n/locales/*.ts`）**：
   - 补齐 `worker` 名称/说明与弹窗模型展示文案，10 种语言 key 对齐。

## 3. 架构约束与验证要求（严禁运行慢速 E2E）

- 遵守 `AGENTS.md` 与 `architecture-policy.yaml`，注意 `max-file-lines` 与 React Hooks Oxlint 规则；修复与边界逻辑写中文注释。
- **不要运行任何 Desktop E2E / Playwright / WDIO 测试**。
- 必须补充并运行聚焦单测：
  1. `Native` / `Intent` 下 `Agent` 新建互斥（`general-purpose` vs `worker`）与切模式后 `SendMessage` 存量续聊放行；
  2. `worker` system prompt 组装测试：验证首段 `role` + `role_prompt` 生效、包含主会话 `Dynamic Behavior` / `# Harness` / `# Finishing work` / `# Context management`，且不含 `EnterPlanMode` / `ExitPlanMode` / `Agent`；
  3. `worker` 独立模型覆盖、多 Worker 同会话显式指定模型 A / 模型 B、以及拒绝 `antigravity-acp` 当 Worker 的单测；
  4. `subagent-prompt-assembly.test.ts`、`subagent-explore.test.ts` 与相关 core 权限/派发单测回归通过。
- 运行全部静态门禁并确保通过：
  - `pnpm typecheck`
  - `pnpm --filter "./apps/zcode-cli/packages/*" typecheck`
  - `pnpm lint`
  - `pnpm architecture:check --changed`

## Comments

- 2026-12-23 完成（未提交、未推送，未运行任何 Desktop E2E / Playwright / WDIO）：
  - 静态门禁全绿：`pnpm typecheck`、`pnpm --filter "./apps/zcode-cli/packages/*" typecheck`、`pnpm lint`（0 errors；本次改动文件无新增 React Hooks 告警）、`pnpm --dir apps/zcode-cli lint`（gate 通过：0 errors）、`pnpm architecture:check --changed`（0 violations；在 `architecture-policy.yaml` 按既有模式登记 2 条 `unmanaged-new-file` 精准例外）。
  - 新增单测：`core/tests/subagent-worker-separation.test.ts`（17/17 通过）、`bootstrap/tests/subagent-worker-slot.test.ts`（5/5 通过）。Bootstrap 相关 7 个文件合跑 49/49 通过（`--testTimeout=30000 --hookTimeout=20000`）。
  - Core 回归 28 文件：仅 7 个已在 pristine HEAD（`9ed92279`）复现的既有失败（`subagent-runtime-refresh.test.ts` 6 个 Memory 工具断言 + `tool-contracts.test.ts` 1 个 Read 描述文案断言），其余全部通过。
  - `services` / `data-sync`（App 业务单测已退役，不新增 test/spec）：通过仓库外临时 `tsx` 脚本在隔离 `ZCODE_DATA_BASE_DIR` 下跨进程实测通过（独立覆盖与 `inheritParentModel` 互斥、旧状态兼容、`worker` 保留名拒绝、同步导出/导入往返及不串改 `general-purpose`、10 语言各 13 个新增 i18n key 齐全）。
