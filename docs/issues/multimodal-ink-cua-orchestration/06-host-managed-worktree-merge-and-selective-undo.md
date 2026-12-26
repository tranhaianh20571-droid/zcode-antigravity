# 06 — Host 受管 Worker 按需 Worktree 隔离与验收合并最小闭环（方案 A）

Status: in-progress

## Parent

[01 — 多模型协同、跨应用画笔 × CUA 编排、Worktree 分开合并与可回收阻塞交互](01-multimodal-ink-cua-and-collapsible-interactions.md)

## Spec

- [docs/specs/worker-optional-worktree-isolation.md](../../specs/worker-optional-worktree-isolation.md)（方案 A 完整产品规则、状态所有者、协议契约、时序与验收场景）
- [docs/git/worktree.md](../../git/worktree.md)（既有 Host 受管 Worktree 底座与删除租约）
- [docs/specs/intent-worker-separation-and-antigravity-orchestration.md](../../specs/intent-worker-separation-and-antigravity-orchestration.md)（当前 `main` 双模式 Worker 分离、无并发硬上限与 Antigravity `zcode-host` 契约）

## What to build

在最新 `main`（`da4d551d`：Native `general-purpose` / Intent 专属 `worker` 分离、无并发硬上限、批量派发合并确认与单轮授权、Antigravity `zcode-host` 派发）与既有 Host 受管 Worktree 底座之上，按**方案 A** 交付「默认轻量共享并行不变 + 按需 Worktree 隔离 + 主模型逐个验收合入 / 原位返工 / 丢弃」最小闭环（覆盖并收口故事 14–18、20；显式移出原故事 19 跨次 Selective Undo 与复杂冲突自动解决引擎）：

- **补齐 CLI → Host 受管 Worktree 反向端口**：严格遵循“设备侧 Host（本机 Window Host 或远端 Source Server Core）独占受管目录、记录、合并与清理”的单一所有者契约，CLI 绝不另建目录管理器或直接执行 `git worktree`。沿用 `automation-port` / `offpeak-port` 反向 RPC 模式，新增 `workerWorktree/acquire`、`workerWorktree/inspect`、`workerWorktree/merge`、`workerWorktree/discard`，按 `workspaceKey`（`workspaceIdentity?.trim() || workspacePath`）与 `agentId` + `executionId` 寻址；完整复用外部受管目录 `<dataBaseDir>/.zcode/worktrees/`（与 Intent 实验目录 `<dataBaseDir>/.zcode/experiments/` 分根互不误删）、`.worktreeinclude` 拷贝、源仓库 Trust/权限/MCP/记忆映射、设置页「Worktrees」设备视图与删除租约。
- **默认共享并行 + 按需显式隔离（取消 1–4 并发硬上限）**：
  - 省略 `isolation` 时维持现有轻量共享工作目录无上限并行，零额外开销；
  - 原生 `Agent` 工具与 Antigravity `zcode_worker_dispatch`（单条与 `workers[]` 逐项）均新增可选 `isolation?: "worktree"`，并在 V4 确认卡（`PermissionWorkerDispatchContext` / `PermissionWorkerDispatchItem`）醒目标注隔离态；可选设置项「多路并发写仓默认使用 Worktree 隔离」默认关闭；
  - 显式请求 `isolation: "worktree"` 时，若非 Git、远端/旧 Host 不支持或分配失败，直接返回结构化错误（绝不静默退回共享目录并同时启动多个写入者）；已有写入在主目录进行中时禁止边写边迁移；
  - 同批隔离 Worker 共享同一脏基线（复用 `gitWorktreeRepo` 既有 `readCarriedChanges` / `applyCarriedChanges`，完整带入 HEAD、已暂存、未暂存与非忽略未跟踪文件，**不动用户 `git stash`**；在隔离临时 index 记录 `baselineTreeOid` 仅封存相对基线的净变更）；
  - **Windows + Monorepo 依赖边界**：不盲拷也不盲目 junction Monorepo `node_modules`（防 Windows 耗时爆盘与 pnpm workspace 软链串指）；在隔离 Worker 环境提示中明示未预装依赖状态，由其按离线缓存安装或跳过依赖型检查，且 `.gitignore` 依赖目录绝不进入净补丁。
- **逐个验收「合入 / 原位返工 / 丢弃」最小闭环（兼容原生主模型与 Antigravity `zcode-host`）**：
  - 隔离 Worker 完工后，Core 自动查询净变更状态：零改动且空闲时按 §2.5 回收为热槽位（槽位已满时按 LRU/TTL 淘汰或清理）；有改动时随 `[Subagent hand-back]` 事件通知回传净变更摘要；
  - 原位返工直接复用 `SendMessage` / `zcode_worker_message`；合入/看差异/丢弃由原生 `WorkerWorktree` 工具与 Antigravity `zcode-host` 静态第 5 工具 `zcode_worker_worktree`（运行期 schema 冻结不变，保护云端 Prompt Cache，ACP 侧经 provenance 校验直通 Core 不弹重复 MCP 框）统一承接；
  - Host 按源仓库串行执行 `merge`，以 `operationId` 保证断线/重试幂等；预检与三方合并全在隔离临时目录完成，**严禁在主工作区写入冲突标记或对脏文件直接跑 `git apply --3way`**；
  - 无冲突合入（针对已获批派发的合法 Worker）直接落净文件补丁并**保留用户真实 `index` 与原有暂存划分**（可选隔离 index 独立提交模式，无法保留已有暂存时停止并提示），落盘核验后按 §2.5 回收/重置为热槽位；多文件写入失败仅回滚仍与本次写入一致的路径；
  - 遇到真实冲突时主工作区零改动，返回冲突路径与片段给主模型，交原 Worker 在子 worktree 原位返工或交用户裁决；**同一冲突事件默认最多自动返工 1 轮**，首轮返工后仍冲突即升级用户（worktree 保持 pinned、不进热槽位、主工作区零改动）；返工期间主工作区新合入改动引发的新冲突重新计 1 轮，用户可显式再授权额外 1 轮。
- **Windows 安全清理**：丢弃或清理先校验受管目录归属，仅终止该 Worker 自己启动并仍占用该目录的子进程并等待子会话释放；遇 Windows 外部文件锁走原生「删除未完成（`removal-leftover`）」与设置页延迟回收，不卡死主流程。
- **Warm 槽位复用池（§2.5，2026-12-26）**：合入 / 丢弃 / 零净变更后不删除整个 worktree 目录，而以保留被忽略文件的方式（`git checkout --detach <新基线>` + `git reset --hard` + `git clean -fd`，不加 `-x`/`-ff`）重置为热槽位，保留 `node_modules`、`dist`、`.tsbuildinfo` 供下次复用；单源仓库热槽位上限 2、全机 LRU 上限 4、空闲 7 天 TTL（pinned 槽位永不回收）；槽位按 `workspaceKey = workspaceIdentity?.trim() || workspacePath` + 源仓库根目录归属，不同 `workspaceIdentity` 同路径不串用；下次分配刷新基线并重新带入最新脏改动，仅 lockfile / 依赖清单指纹变化时增量离线安装（同盘优先硬链接，跨盘退回复制并提示，离线缓存缺失不阻塞并在 Worker 环境标注未就绪）；Settings「Worktrees」展示槽位归属/大小/最后使用时间并支持单个删除或全部清空（不触碰源仓库与 `experiments/`）；Host 以受管目录与 git worktree 登记为唯一事实来源重建槽位记录，`removal-leftover` 目录不复用。
- **可选只读 Worker（`read_only`，配套，详见 [intent-worker-separation-and-antigravity-orchestration.md §2.5](../../specs/intent-worker-separation-and-antigravity-orchestration.md#25-可选只读-workerread_only2026-12-26)）**：原生 `Agent(subagent_type: "worker")` 与 Antigravity `zcode_worker_dispatch`（单条及 `workers[]` 每项）新增可选 `read_only?: boolean`；只读 Worker 是内置只读变体，复用 Explore 真实只读工具面（Bash 仅只读命令，无写工具 / 派发工具 / MCP 写工具），派发与续接均按 `read_only_ok` 免审批，保留 Worker 模型链（仍拒绝 `antigravity-acp`）、`role` / `role_prompt` / `acceptance_criteria`、侧栏展示与完成唤醒；`read_only: true` 与 `isolation: "worktree"` 互斥、永不创建 worktree 且不计入自动隔离阈值；混合批量整批原子、确认卡只列可写项；工具描述与 Intent 静态提示明确「搜索/定位优先 Explore / research，仅跨模型独立审阅或需明确角色/验收标准时用只读 Worker」。
- **显式移出本票范围**：不再实现「合入后跨其他 Worker 与人工修改的 Selective Undo」及「复杂冲突自动解决引擎/重点验证门禁」。

## Acceptance criteria

- [x] 省略 `isolation` 时原生 `Agent` 与 Antigravity 批量 `zcode_worker_dispatch` 行为零回退（共享目录、无并发硬上限）；传 `isolation: "worktree"` 时在确认卡准确展示隔离标识，非 Git / 旧 Host / 分配失败明确报错且绝不静默竞写。
- [x] 在真实临时 Git 仓库完成完整闭环验证：主工作区含已暂存、未暂存与未跟踪文件 → 批量分配 A/B/C 隔离 worktree（不污染 `git stash`，共享同一 `baselineTreeOid`）→ 合入 A（保留主工作区真实 `index` 暂存划分并回收 A）→ `SendMessage` 打回 B 原位返工 → 丢弃 C（零残留）→ 再合入 B（分别覆盖同文件不同行三方合并成功，以及同文件同行真实冲突主工作区零冲突标记、B 原位解决后再合入成功）。
- [x] 覆盖冲突自动返工上限：同一冲突事件自动返工 1 轮后仍冲突即升级用户，worktree 保持 pinned 不进入热槽位、主工作区零改动；返工期间主工作区新合入改动引发的新冲突重新获得 1 轮额度；用户显式再授权可额外返工 1 轮。
- [ ] 覆盖空改动自动回收、合入前现场变化 TOCTOU 保护、多文件写入中断局部恢复、相同 `operationId` 断线重试幂等防重入、`worktrees/` 与 `experiments/` 分根互不误删、Windows 进程树清理与 `removal-leftover` 延迟回收，以及远程设备寻址路径。
- [x] 覆盖 Antigravity `zcode-host` 端到端：`zcode_worker_dispatch`（单条与批量）支持 `isolation: "worktree"`，`zcode_worker_worktree` 静态 schema 不变、ACP 直通去重与防伪、`session/resume` 前缀字节不变。
- [x] 覆盖可选只读 Worker：`read_only: true` 派发与 `SendMessage` / `zcode_worker_message` 续接均免审批且不弹卡；工具面不含 `Write` / `Edit` / `ApplyPatch` / 派发与会话控制工具，Bash 非只读命令被拒绝；`read_only: true` 与 `isolation: "worktree"` 互斥返回 `invalid_request` 且不创建 worktree；`workers[]` 混合批量只弹 1 张卡且仅列可写项、可写被拒整批不启动；对非内置 `worker` 传 `read_only` 预检拒绝；`Agent` 描述、`zcode_worker_dispatch` 描述与 Intent 静态提示包含「搜索/定位优先 Explore / research」分工引导。
- [x] 覆盖 Warm 槽位复用池：合入 / 丢弃 / 零净变更后重置为热槽位时保留 `node_modules`、`dist`、`.tsbuildinfo` 等被忽略文件且不进净变更；下次同 `workspaceKey`（`workspaceIdentity?.trim() || workspacePath`）同源仓库复用并刷新 HEAD 脏基线；lockfile 指纹不变不重装、变化才增量离线安装（同盘硬链接 / 跨盘复制提示 / 离线缺失不阻塞并标注未就绪）；单仓上限 2、全机 LRU 4、空闲 7 天 TTL 与 pinned 不回收（注入时钟）；同路径不同 `workspaceIdentity` 不串用；Settings「Worktrees」可查看并单个删除 / 全部清空且不触碰源仓库与 `experiments/`；`removal-leftover` 不复用。
- [ ] 通过 `managed-worktree-repo` / `managed-worktree-tasks` 真实临时 Git 仓库集成测试与 CLI Core / Adapters / Bootstrap 聚焦单测；`pnpm typecheck`、`pnpm exec turbo run typecheck --cwd apps/zcode-cli`、`pnpm lint` 与 `node scripts/architecture/architecture-check.mjs check --changed --base HEAD` 全通过。

## Blocked by

- [04 — 动态自由职责 Worker、模型解析链与主/子代理提示词适配](04-dynamic-worker-model-resolution-and-prompts.md)（done）
- [05d — 严格意图层 / 执行层物理分离、危险命令归回策略与派发浮层全本地化（R4）](05d-strict-intent-worker-gate-and-localization.md)（done）
- [docs/specs/intent-worker-separation-and-antigravity-orchestration.md](../../specs/intent-worker-separation-and-antigravity-orchestration.md)（done，当前 `main` 基线）

## Comments

- 2026-12-25 对齐最新 `main`（`da4d551d`）按**方案 A** 重塑本票范围并沉淀正式规格 [docs/specs/worker-optional-worktree-isolation.md](../../specs/worker-optional-worktree-isolation.md)：取消写仓并发 1–4 硬上限（与 `main` 无并发硬上限一致）、默认保持共享目录并行、将 Worktree 改为按需显式隔离并补齐 Antigravity `zcode-host` 与 Monorepo 依赖边界，移出跨次 Selective Undo 与复杂冲突自动解决引擎。
- 2026-12-26 增补可选只读 Worker（`read_only?: boolean`）配套规格至 [intent-worker-separation-and-antigravity-orchestration.md §2.5](../../specs/intent-worker-separation-and-antigravity-orchestration.md#25-可选只读-workerread_only2026-12-26) 与本票：复用 Explore 真实只读工具面（Bash 仅只读命令）作为免审批依据，保留 Worker 模型链、角色与侧栏/唤醒能力，供 Antigravity 意图层或原生主模型点名另一原生模型做独立只读审阅；`read_only` 与 `isolation: "worktree"` 互斥、不创建 worktree，混合批量确认卡只列可写项。
- 2026-12-26 增补 Warm 槽位复用池（Spec §2.5）：合入 / 丢弃 / 零净变更后保留被 `.gitignore` 忽略的依赖与构建产物重置为热槽位；单源仓库上限 2、全机 LRU 上限 4、空闲 7 天 TTL（pinned 永不回收），按 `workspaceKey = workspaceIdentity?.trim() || workspacePath` + 源仓库根目录归属；Lockfile 指纹变化才增量离线安装；Settings「Worktrees」可见可清空。
- 2026-12-26 增补冲突自动返工上限：同一冲突事件默认最多自动返工 1 轮，仍冲突即升级用户（worktree 保持 pinned、主工作区零改动）；返工期间主工作区新合入改动引发的新冲突重新获得 1 轮额度；用户可显式再授权额外 1 轮。
- 2026-12-26 实施补齐（当前工作树未提交，`HEAD=da4d551d`）：
  - **统一释放通道**：删除错位的 `workerWorktree/release` 协议链路；`session/releaseUnderDirectory` 扩展为同时遍历 `context.sessions` 调用 `AgentRuntime.releaseSubagentRuntimesUnder(directory)` → `SubagentPort.releaseUnderDirectory`（先等已终态任务 child runtime `close()` 完成，仍有非终态子任务返回 `busy` 不释放；否则经 `closeOwnedRuntimesUnder` 关闭 `workingDirectory` 在该目录内的子 runtime，父会话 cwd 在主目录也覆盖）。Host `merge`/`discard`/热槽位淘汰统一复用该通道 + 删除租约 + `hasTerminalsUnder`（`worker-busy`/`busy` 不落盘、不强杀）。
  - **Host 服务拆分与修复**：`managed-worktree-repo` 拆为 `workerWorktreeOps.ts`（673 行）/ `workerWorktreeMerge.ts`（591 行）/ `workerWorktreeDeps.ts`（106 行）/ `workerWorktreeGitRaw.ts`（91 行）；`managed-worktree-tasks` 拆为 `worker-worktree-service.ts`（788 行）/ `worker-worktree-warm-pool.ts`（381 行），`.oxlintrc.json` 还原到 HEAD。合并输入 `base/ours/theirs` 全部取 git tree blob（修复 Windows `autocrlf` 下磁盘 CRLF 与 LF blob 的假冲突和 `dirty-overlap` 误报），写入/回滚用 `Buffer` 原字节，二进制脏基线与净变更字节级无损；`merge-file` 用 `-L main-workspace -L baseline -L worker` 且只提取冲突块；`commitMode:"commit"` 隔离 index 提交并拒绝 `staged-overlap`/`dirty-overlap`；`operationId` 只缓存 `merged`/`conflict`（瞬时失败允许同 op 重试）；Warm 池以规范化 `worktreeRoot` 去重、淘汰前检查终端与释放、失败留池重试；`hydrate` 从 `active` 标记（含 `baselineTreeOid`/`baselineHead`/归属）重建可继续 `inspect`/`merge`/`discard` 的记录，`leftover` 标记不复活不进热池；冲突自动返工按 `(mainTreeOid, 冲突文件集合)` 记账并返回 `autoReworkAvailable`/`requiresUserDecision`/`reworkRoundsUsed`（主目录新合入重置，`userAuthorizedRework` 追加当次消费额度）；离线安装 Windows `.cmd` 走 `shell` 常量参数、超时 300s；`acquire`/`merge`/`discard` RPC 超时 10 分钟。
  - **Core / CLI**：新增稳定绑定代次 `worktreeExecutionId`（首次 acquire 写入任务快照与 `metadata.json`，`SendMessage` 续接不轮换；所有 `inspect`/`merge`/`discard` 用它寻址）；`worktreeDisposed` + Host `inspect` 状态校验拒绝续接已回收槽位；前台完成也附净变更摘要；修复 `runAgentToCompletion` 漏传 `isolation`/`readOnly` 等字段导致只读 Worker `toolset`/硬只读门与隔离提示未生效的真实断链；`metadata.json` 持久化 `readOnly`/`isolation`/`worktreeCwd`/`worktreeExecutionId`/`worktreeHasDependencies`/`worktreeDependencyNote` 支持冷恢复；新增 `ReadOnlySubagentPermissionService` 硬只读权限门（`read_only` Worker 的 Bash 非只读命令与写工具直接 `deny`（`ruleId: "rule.readOnlySubagent"`）不弹确认、不受父 YOLO/Intent/Build 放行影响，只读能力交父服务裁决、Explore 行为不变）；`WorkerWorktree` 增 `operationId`/`userAuthorizedRework` 入参，Intent 主 runtime 对合法 `merge`/`discard` 窄放行 `mode.intent.workerWorktreeDispose`（子代理 runtime 不放行），`diff` 标为只读；Antigravity `host.worktree` 透传 `operationId`/`userAuthorizedRework`、用 `worktreeExecutionId` 寻址并标记 `worktreeDisposed`，显式 `isolation` 遇旧 Host fail-closed；`zcode_worker_dispatch` 描述与 Intent 静态提示补「搜索/定位优先 Explore / research」；ja-JP/ko-KR/ru-RU 补齐 Worktree 管理 9 条文案。
  - **已执行验证（Node 24.14.0 / Windows）**：`pnpm test:engineering packages/services/test/workerWorktreeService.test.ts` **7/7**（真实临时 Git 仓库：共享脏基线/合入 A 保留真实 index/不同行三方合并/同行冲突主目录零改动与冲突块 + 1 轮自动返工预算 + 主目录新合入重置 + 用户再授权 + 原位解决后合入/二进制字节无损/discard busy 保护与幂等/`removal-leftover` 不进热池且重启不复活/Warm 单仓与全机 LRU + 注入时钟 TTL + `workspaceKey` 隔离/非 Git fail-closed/重启 `hydrate` 重建 active 并完成合入/`commitMode` 遇暂存重叠拒绝且不破坏暂存区）；Core 聚焦 5 文件 **59/59**（只读 Worker 硬只读门端到端、Intent `WorkerWorktree` 权限、跨轮 `worktreeExecutionId` 与冷恢复、`releaseUnderDirectory`、Antigravity `worktree` 桥、批量自动隔离与混合只读批次）；Adapters 5 文件 **46/46**（5 工具静态 schema 字节不变、`zcode_worker_worktree` 参数透传与 8KB 预算、ACP provenance 直通与防伪、`session/resume` append 字节一致）；Bootstrap 2 文件 **9/9**（`session/releaseUnderDirectory` 子代理释放与忙拒绝、Intent worker 派发端到端）；`pnpm typecheck` exit 0；`pnpm exec turbo run typecheck --cwd apps/zcode-cli` **34/34**；`pnpm lint` **0 errors**（522 既有 warnings，本次改动文件无新增告警）；`node scripts/architecture/architecture-check.mjs check --changed --base HEAD` **0 违规**；默认 `pnpm architecture:check --changed`（基线 `origin/main=eeaea487` 落后本地 `HEAD=da4d551d`）报 11 条均为前序已提交历史文件误报，不涉及本票文件。
  - **尚未执行 / 待人工验收**：桌面 Electron E2E 与真机 Antigravity `agy.exe` ACP 会话联调；真实 Windows 外部进程文件锁下的多文件写入中断与延迟回收实机验证（代码路径已用注入失败覆盖）；SSH/WSL 远程设备实机寻址（与本地共用同一 Host 服务与 `workspaceIdentity` 路由）；桌面端 Worktrees 设置页与派发确认卡视觉验收（组件逻辑/文案/类型检查已过，未跑桌面 E2E）。Acceptance 第 4、8 项保留未勾选直至上述真机/桌面验收完成。
