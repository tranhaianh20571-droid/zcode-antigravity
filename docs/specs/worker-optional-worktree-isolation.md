# Worker 按需受管 Worktree 隔离与验收合并最小闭环 Spec（方案 A）

更新日期：2026-12-26
基线：`da4d551d`（已合入 `Intent` 专属 `worker` 分离、Antigravity 经 `zcode-host` 派发与批量合并确认、单轮派发授权及现有 Host 受管 Worktree 底座）
关联文档：
- [docs/git/worktree.md](../git/worktree.md)（Host 受管 Worktree 唯一所有者、目录布局、fork 带入与删除租约）
- [docs/specs/intent-worker-separation-and-antigravity-orchestration.md](intent-worker-separation-and-antigravity-orchestration.md)（双模式内置子代理分离、无并发硬上限、Antigravity `zcode-host` 契约与可选只读 Worker §2.5）
- [docs/issues/multimodal-ink-cua-orchestration/06-host-managed-worktree-merge-and-selective-undo.md](../issues/multimodal-ink-cua-orchestration/06-host-managed-worktree-merge-and-selective-undo.md)（实施票 06）

---

## 1. 背景与目标

`main` 现已落地轻量的同进程原生 `worker` 并行派发（不设人为并发硬上限，支持单次 `zcode_worker_dispatch` 最多 16 个 Worker 批量合并确认并行启动），并在 `worker.ts` 中区分了「共享目录无隔离」与「独立 Worktree 隔离」两套并发写纪律。

在实际开发（尤其是 Windows + 大型 pnpm Monorepo）中：
- **默认日常并行**（单 Worker 或模块边界清晰的多 Worker）在共享工作目录中执行最快，零检出开销，直接复用现成 `node_modules` 跑 `typecheck` 与单测；
- 只有在**多路写仓可能修改重叠文件、各自需要独立验证、或希望做方案对比/分批验收并随时干净丢弃单路改动**时，才真正需要物理 Worktree 隔离；
- 旧版卡片 06 同时塞入了「默认强制自动隔离」「写仓并发 1–4 硬上限」「合入多人及人工改动后的跨次 Selective Undo」「复杂冲突自动解决独立子系统」四项重耦合要求，既与当前 `main` 的无并发硬上限和 Antigravity `zcode-host` 体系冲突，也导致工程复杂度和 Windows 落地成本过高。

本 Spec 收口为**方案 A（轻量共享并行优先 + 按需 Worktree 隔离最小闭环）**：
1. 保持**默认共享目录、无并发硬上限**不变；
2. 将受管 Worktree 定位为**按需/显式隔离能力**（支持原生 `Agent` 工具与 Antigravity `zcode-host` 批量/单条派发）；
3. 补齐 **CLI → Host 受管 Worktree 反向端口**，完整打通「共享脏基线创建 → 独立施工自测 → 主模型验收合入 / 原位返工 / 丢弃 → Windows 安全清理」最小闭环；
4. 明确 **Windows + Monorepo 依赖目录处理边界**（不盲拷也不盲目 junction `node_modules`）；
5. 显式将「跨多次合入与人工修改的 Selective Undo」和「复杂冲突自动解决引擎」移出本阶段范围。

---

## 2. 产品规则

### 2.1 默认不强制隔离、不设 Worker 并发硬上限
- **默认运行态不变**：调用 `Agent`（Native `general-purpose` / Intent `worker`）或 `zcode_worker_dispatch` 省略 `isolation` 时，沿用当前共享工作目录并行执行，零额外 Git/磁盘开销。
- **不设人为并发硬上限**：维持 [intent-worker-separation-and-antigravity-orchestration.md §2.1](intent-worker-separation-and-antigravity-orchestration.md#21-双模式内置子代理严格分离native-vs-intent) 约束，不对普通 Worker 施加 1–4 并发硬限制。
- **Worktree 磁盘与 I/O 保护**：Host 在同一源仓库内对并发 `git worktree add` / `merge` / `remove` 做串行或低并发 I/O 排队（保护 `.git/worktrees` 锁文件与 Windows 磁盘负载），不把 I/O 排队变成普通共享目录 Worker 的并发上限。

### 2.2 按需触发与确认展示
- **显式按需隔离（主入口）**：
  - 原生 `Agent` 工具与 Antigravity `zcode_worker_dispatch`（单条参数及 `workers[]` 逐项）均新增可选字段 `isolation?: "worktree"`；
  - 省略时走共享工作目录；传 `isolation: "worktree"` 时请求 Host 为该 Worker 分配独立受管 worktree；
  - 同一批次 `workers: [...]` 中支持逐项独立声明 `isolation`（如只对两个可能碰共享文件的写仓 Worker 开隔离，只读或无关 Worker 不开）；
  - 只读子代理（如 `Explore`）不支持也不创建 worktree（传入 `isolation: "worktree"` 时在确认前以清晰提示拒绝或按约束拦下，不白建目录）；只读 Worker（`read_only: true`，见 [intent-worker-separation-and-antigravity-orchestration.md §2.5](intent-worker-separation-and-antigravity-orchestration.md#25-可选只读-workerread_only2026-12-26)）同样永不创建 worktree，且 `read_only: true` 与 `isolation: "worktree"` 同时传入在预检阶段返回 `invalid_request`；下方自动隔离阈值只统计可写 Worker，只读 Worker 不计入「≥2 个可写 Worker」。
- **可选设置项（默认关闭）**：
  - Settings「并行任务 / Worktrees」可提供一个默认关闭的轻量开关「多路并发写仓默认使用 Worktree 隔离」（关闭时完全按显式 `isolation` 生效；开启后，仅当单次批量派发 ≥2 个可写 Worker 且未显式指定 `isolation` 时自动按 `isolation: "worktree"` 分配）。
- **Intent 派发确认卡透明可见**：
  - `PermissionWorkerDispatchContext` 与 `PermissionWorkerDispatchItem` additive 增加可选 `isolation?: "worktree"`，在确认卡上醒目标注哪些 Worker 将在独立 Worktree 中运行、哪些在共享目录运行；
  - `Intent` 模式下用户确认仍统一卡在派发/恢复确认浮层（含批量合并确认卡与单轮 `allowTurn` 授权），获批后 Worktree 分配免再次逐个弹窗；
  - 受管 worktree 根目录为 `<dataBaseDir>/.zcode/worktrees/`（注：原 Intent 外部实验目录 `<dataBaseDir>/.zcode/experiments/` 已由 [intent-doc-edit-gate-and-remove-experiments.md](intent-doc-edit-gate-and-remove-experiments.md) 正式移除；清理受管 worktree 仍严格只操作受管 worktree 根）。
- **不可用或分配失败时的安全降级 / Fail-Closed**：
  - **显式传 `isolation: "worktree"` 时**：若当前工作区非 Git 仓库、远端设备未声明 `managedWorktrees` 能力、源仓库存在未支持状态或分配失败，**绝不静默降级为多路共享目录竞写**；返回结构化不可用/失败原因给调用方，由主模型决定改串行、去掉隔离或提示用户。
  - **设置开关自动附加隔离时**：非 Git 仓库、设备不支持或分配失败时，若单批含多个写仓 Worker，拒绝并发启动第二个写入者并安全降级为串行或返回明示错误，绝不静默竞写；也不允许在已有写入进行到一半时把运行中的 Worker 边写边迁移进 worktree。

### 2.3 一致脏基线与净变更封存
- **同批共享同一脏基线**：同一批（或单次）隔离 Worker 在首次写入前从源工作区采集一致快照：
  - 记录 `baseHead`（当前 HEAD SHA）、已暂存补丁、未暂存补丁与非忽略未跟踪文件（复用 `gitWorktreeRepo.ts` 既有 `readCarriedChanges` / `applyCarriedChanges`，**绝不触碰用户 `git stash`**）；
  - 取样期间若检测到源仓库 HEAD/工作区摘要变化则重取一次（有界重试，避免采到撕裂快照）。
- **精确净变更基准（隔离 Tree OID）**：
  - 脏改动带入新 worktree 后，Host 使用桶内临时 `GIT_INDEX_FILE`（不修改 worktree 真实 `index`、不新建用户可见分支）计算并记录 `baselineTreeOid`；
  - 后续查看差异（`diff`）与合入（`merge`）一律基于 `baselineTreeOid → workerCurrentTreeOid` 计算**仅属于该 Worker 的净变更**，避免把用户原本的未提交改动误算进 Worker 成果；
  - 严禁 Worker 自行向主分支 `git merge`、`git rebase` 或 `git push`（保留 `worker.ts` 既有红线）。

### 2.4 Windows + Monorepo 依赖目录边界（避免空壳自测陷阱）
- **保留 `.worktreeinclude` 拷贝**：复用 `gitWorktreeRepo.ts` 既有规则拷贝仓库显式声明的本地配置/小文件（APFS/btrfs 优先 CoW，Windows 常规拷贝）。
- **明确禁止盲目拷贝或 junction Monorepo `node_modules`**：
  - Windows NTFS 无 CoW，复制整个 `node_modules` 会消耗分钟级时间与数 GB 磁盘；
  - 对 pnpm workspace 盲目做根 `node_modules` junction 会使子包相对软链反向指回源仓库代码，导致 Worker 跑 `typecheck`/`vitest` 测到源仓库旧代码甚至污染主工作区依赖。
- **可控依赖就绪策略**：
  1. 若 worktree 内缺少依赖目录（例如存在 `package.json` + lockfile 但无 `node_modules`），Core 在注入该隔离 Worker 的环境说明中**显式告知**当前为独立受管 worktree 且未预装依赖目录：允许 Worker 按项目包管理器执行离线本地缓存安装（如 `pnpm install --offline` / `npm ci --prefer-offline`）或明确标注跳过依赖型检查，由主模型合入主工作区后补跑完整验证；
  2. 被 `.gitignore` 忽略的依赖目录与构建产物**绝不计入** `baselineTreeOid → workerCurrentTreeOid` 的净变更，也不会被带回主工作区；回收为热槽位时按 §2.5 保留供下次复用，仅在热槽位淘汰、显式清空或删除遗留时随目录清理。

### 2.5 Warm 槽位复用池与回收策略（2026-12-26）
- **目标**：解决「每次新建空 worktree → 重装依赖 / 冷编 `dist` 与 `.tsbuildinfo` → 用完连依赖一起删掉 → 下次再从头装」的反复冷启动开销；热槽位保留 `node_modules` 等被 `.gitignore` 忽略的依赖与构建产物（不进净变更、不回写主工作区），下次同仓隔离接近秒级复用。
- **归属与复用键**：每个热槽位按「`workspaceKey = workspaceIdentity?.trim() || workspacePath` + 源仓库根目录」归属；只有同一 `workspaceKey` 下同一源仓库的空闲槽位才能复用。不同 `workspaceIdentity`（即使路径字符串相同，如两台远程设备或两个 Source Server 都有 `/work`）或不同源仓库绝不串用；本地工作区无 `workspaceIdentity` 时回退 `workspacePath`，等价于同一本地源仓库。
- **容量与 TTL（默认值，可由 Settings 调整）**：
  - 单源仓库保留热槽位上限 `2`（可调 1–2）；
  - 全机热槽位 LRU 上限 `4`（可调 2–6，统计所有仓库/工作区合计）；
  - 空闲自动清理 TTL `7` 天；
  - 正在运行 / 有活跃 Worker、挂起 turn、未处理净变更或占用中的槽位视为 pinned，绝不回收；回收按「先 TTL、后全局 LRU（最久未使用优先）」选择受害者，与 Antigravity 进程池策略语义对齐但独立记账。
- **合入 / 丢弃 / 零净变更后的槽位处理**：
  - 零净变更且无占用：按本节优先回收为热槽位（热槽位已满时按 LRU/TTL 淘汰后再回收或删除）；
  - 合入成功 / 丢弃 / 冲突返工结束且 worktree 干净：释放该 Worker 的 worktree 占用/登记，再以**保留被忽略文件**的清理重置为热槽位：`git checkout --detach <新基线>` + `git reset --hard` + `git clean -fd`（**绝不加 `-x` / `-ff`**，保留被忽略的 `node_modules`、`dist`、`.tsbuildinfo` 等）；
  - 下次从热槽位分配前把基线刷新到当前源仓库 HEAD，并按 §2.3 重新带入最新脏基线、重新计算 `baselineTreeOid`；**仅当 lockfile / 依赖清单指纹相对槽位记录变化时**才增量离线安装（如 `pnpm install --offline --frozen-lockfile`、`uv sync --offline`；同盘优先复用硬链接，跨盘退回复制并提示磁盘占用）；
  - 依赖准备失败（离线缓存缺失等）不阻塞分配：按 §2.4 在 Worker 环境中说明未就绪，可跳过依赖型检查交主工作区复验，或由用户重试在线安装。
- **可见性与释放**：Settings「Worktrees」显示热槽位的归属仓库、`workspaceKey` 摘要、磁盘大小、最后使用时间与 pin 状态，支持单个删除 / 全部清空；清空只校验并删除受管目录，绝不触碰源仓库及外部非受管目录（如 `<dataBaseDir>/.zcode/plans/` 或历史遗留目录）；Host 以受管目录与 git worktree 登记为事实来源重建槽位记录（优雅退出/崩溃后不产生第二份持久状态）。
- **与既有清理规则的关系**：§2.7 Windows 外部文件锁导致无法重置为热槽位时进入 `removal-leftover` 延迟回收；处于 `removal-leftover` 的目录不视为可用热槽位，下次分配重新选择空槽位或新目录。

### 2.6 验收后「合入 / 原位返工 / 丢弃」最小闭环
- **Worker 完工自动回传 Worktree 摘要**：
  - 隔离 Worker 结束一轮时，Core 通过 Host 只读查询该 worktree 的净变更状态（`clean` / `has_changes`、受影响文件列表与增删行数统计）：
    - 若 **`clean`（零净变更）** 且无运行中子进程/终端占用：Host 按 §2.5 回收为热槽位（热槽位已满时按 LRU/TTL 淘汰或删除），报告中标注「无文件改动，已回收隔离目录」；
    - 若 **`has_changes`**：将净变更摘要随 `[Subagent hand-back]` 事件通知回传给主会话（原生引擎或 Antigravity 意图层），并保留该 worktree 等待主模型处置。
- **主模型三种处置路径**：
  1. **原位返工**：直接沿用 `SendMessage`（原生）或 `zcode_worker_message`（Antigravity）续接同一 `agentId`；该 Worker 子会话的 `cwd` 固定在原 worktree，续聊即原位修改与自测，零新增返工通道。
  2. **验收合入（`merge`）**：
     - 由主模型按需先调只读 `diff` 检查净补丁，再按 `agentId` 调 `merge`（原生经受控工具 `WorkerWorktree`，Antigravity 经 `zcode-host` 的 `zcode_worker_worktree`）；
     - **免二次冗余审批弹窗**：因为 `Intent` 下用户已明确批准派发该执行层 Worker，且 Host 严格校验该 `agentId` 归属本会话、worktree 受本 Host 管理且仅落入该 Worker 相对基线的净变更，**无冲突合入直接落盘**，不再让用户重复点第二次审批；
     - **Host 按源仓库串行落盘与幂等操作 ID**：每次 `merge` 携带确定性 `operationId`，Host 持久化/记录操作状态与结果，断线重连或模型重试按 `operationId` 返回既定结果，**绝不重复应用补丁**；
     - **主工作区零冲突标记与保留真实 `index`**：
       - 合并预检与三方合并（如 Worker A 已先合入、Worker B 改动同一文件的不同行）**全部在桶内或临时隔离目录完成**，严禁在用户主工作区写入 `<<<<<<<` 冲突标记或直接对脏文件运行 `git apply --3way`；
       - 默认模式为**净文件补丁落盘**：写回前复核受影响路径、HEAD 与工作树未发生中途并发变更（TOCTOU 校验），写回时**完整保留用户真实 `index` 与既有暂存区划分**（不制造多余 merge commit，不动 `git stash`）；
       - **跨平台换行与字节安全**：三方合并的 `base` / `ours` / `theirs` 统一取自 `baselineTreeOid`、合并前主工作区树 OID（`computeTreeOid`，隔离 index `git add -A`）与 `workerCurrentTreeOid` 的 git blob（同一 clean-filter 空间，避免 Windows `autocrlf` 下磁盘 CRLF 与 LF blob 产生假冲突）；二进制文件不进入文本三方合并、不相等即报冲突，写入/回滚全部用 `Buffer` 原字节操作；
       - **合入/丢弃前统一释放驻留运行时**：Host 在持有删除租约（`removalGate`）期间，先经 `hasTerminalsUnder` 与 `session/releaseUnderDirectory` 卸载 cwd 位于该 worktree 内的驻留会话并关闭其隔离子代理 child runtime（含后台 Bash 进程树收尾）；仍有忙会话/子任务时合入返回 `failed`（`code: "worker-busy"`）、丢弃返回 `status: "busy"`，目录与主工作区保持不动；
       - 可选**独立提交模式**（`commitMode: "commit"`，仅显式选择时生效）：在隔离 `GIT_INDEX_FILE` 上为该 Worker 生成单条提交；若与用户主工作区已暂存改动存在无法安全保留的重叠，停止并明确提示，不破坏用户暂存区；
       - **多文件写入中断保护**：写入失败（如 Windows 文件被外部占用）时，仅恢复仍与本次刚写入内容一致的路径，已被外部改动的文件原样保留并明示未决路径列表；
       - **遇真实冲突时的处理**：立即中止落盘、主工作区零改动，向主模型返回冲突文件路径与精简冲突片段 → 主模型优先调用 `SendMessage` / `zcode_worker_message` 通知原 Worker 在子 worktree 内基于最新主工作区改动解决冲突并重测，或向用户展示差异由用户决定；
       - **自动返工上限（同一冲突事件默认 1 轮）**：Host 按 `(冲突时主工作区 mainTreeOid, 冲突文件路径集合)` 标识同一冲突事件并记账：`merge` 冲突返回额外携带 `reworkRoundsUsed`（该事件已执行的返工轮数）、`autoReworkAvailable` 与 `requiresUserDecision`。第 1 次冲突返回 `autoReworkAvailable: true`（允许 1 轮自动返工）；首轮返工后同一事件再次 `merge` 仍冲突则返回 `autoReworkAvailable: false, requiresUserDecision: true`，主模型必须停止自动返工并升级给用户裁决（worktree 保持 pinned、不进热槽位、主工作区零改动）；若返工期间主工作区又合入新改动（`mainTreeOid` 变化）引发**新的冲突**，视为新冲突事件自动重置并重新获得 1 轮自动额度；用户显式再授权额外 1 轮时，主模型在授权返工后的 `merge` 传 `userAuthorizedRework: true`（Host 为当前事件追加 1 次额度并在本次冲突判定中当次消费，绝不变成无限自动额度）；主模型判断首轮已明显收敛时可在升级说明中建议用户再授权一轮，由用户拍板；
       - **原位返工提示要点**：Worker 不能自行 `git merge` 主分支（红线不变）；主模型给原 Worker 发 `SendMessage` 返工时，附上 `merge` 返回的 `conflicts[].path` 与 `hunks`（`<<<<<<< main-workspace` 为主目录当前内容、`>>>>>>> worker` 为 Worker 当前内容），指示 Worker 在自身 worktree 内把冲突行与 `main-workspace` 对齐并保留自己的非冲突改动（可只读查看主目录对应文件），保存后再次 `merge`；Host 侧始终以首次 acquire 的 `worktreeExecutionId` 寻址槽位（`SendMessage` 续接不重新 acquire、不轮换 Host 绑定代次），一旦槽位已合入/丢弃/回收（本地 `worktreeDisposed` 或 Host `inspect` 为 `merged`/`discarded`/`missing`）即拒绝续接，防止误写已被复用的热槽位；
     - 合入成功并核验落盘一致后，Host 按 §2.5 将该 worktree 回收/重置为热槽位（热槽位已满时按 LRU/TTL 淘汰或删除）。
  3. **彻底丢弃（`discard`）**：
     - 校验无活跃 turn / 占用终端，仅清理该 Worker 自身受管 worktree 的占用与改动，绝不触碰主工作区，并释放相关记录；目录按 §2.5 回收为热槽位或清理。

### 2.7 Windows 安全清理与延迟回收
- 清理前校验路径属于 `<dataBaseDir>/.zcode/worktrees/<bucket>/<repoName>` 受管目录且归属当前 `(sessionId, agentId, executionId[, workspaceKey])` Worker 记录，并持有该目录的 `removalGate` 删除租约；
- 不另造跨进程强杀逻辑：统一复用受管 worktree 删除的 `session/releaseUnderDirectory` 卸载通道（本票扩展为同时经 `AgentRuntime.releaseSubagentRuntimesUnder` → `SubagentPort.releaseUnderDirectory` 释放 `worktreeCwd` 位于该目录内的隔离子代理 child runtime，等待其 `close()` 完成后台 Bash 与进程树收尾；父会话 cwd 在主项目目录也不漏放）。只处理该目录范围内的会话与子代理，绝不触及源仓库主目录或其他 Worker 的目录；任一会话/子代理仍忙时返回 `busy`，不强杀、不重置目录；
- 若遇到 Windows 外部进程文件锁（如杀软、编辑器、资源管理器占用导致 `reset` 或 `git worktree remove` 失败），先尝试 `git worktree remove --force`，仍失败则返回 `removal_leftover`、把该目录移出热槽位池并写入 `kind: "leftover"` 标记：后续分配不复用，Host 重启 `hydrate` 也不会把它复活为活跃或热槽位；目录继续由 Settings「Worktrees」的 `git.scan` 可见（`removal-leftover` 或脏目录），走既有删除租约与延迟/手动清理，绝不卡死主流程；
- 未合并/异常残留的 Worker worktree 统一在「设置 › Worktrees」可见（`workerSlot` 标注活跃/热槽位、`workspaceKey`、最后使用时间与 pin 状态），非活跃槽位支持单个删除或「清空热槽位」批量清理（复用既有逐条 `removeWorktree` 检查，绝不触碰源仓库或非受管目录）；Host 重启 `hydrate` 会从 admin 目录标记同时重建热槽位（`warm`）与未合并活跃记录（`active`），无第二份全局状态文件。

### 2.8 明确移出本阶段范围（Out of Scope）
- ❌ **合入后跨其他 Worker 及人工修改的指定独立撤销（Selective Undo）**：边界复杂度极高且极易受语义依赖影响，本阶段不做；需要回退时使用既有 Git Checkpoint、普通 `git diff`/撤销或由主模型定点修改。
- ❌ **复杂冲突自动解决引擎与重点验证门禁**：冲突统一留在隔离 worktree 中交原 Worker 经 `SendMessage` 返工或交用户裁决，不引入额外的自动解冲突子系统与设置开关。
- ❌ **重启后恢复进行中的合并事务 / 多机分布式锁**：按 `operationId` 保证单 Host 内断线/重试幂等即可。

---

## 3. 状态所有者与模块边界

严格延续 [docs/git/worktree.md §5–§6](../git/worktree.md) 与 [architecture-policy.yaml](../../architecture-policy.yaml) 既定分层：

| 状态 / 职责 | 唯一所有者 | 说明 |
| --- | --- | --- |
| 受管目录分配、脏基线读取/带入、`baselineTreeOid` 计算、三方隔离预检、串行落盘、清理与删除租约 | 所在设备 Host：`managed-worktree-tasks` + `managed-worktree-repo`（本机 Window Host / 远端 Source Server Core） | CLI 严禁直接 `spawn git worktree` 或维护第二套目录管理器 |
| CLI → Host 反向 RPC 协议与路由 | `packages/shared/src/zcode-protocol` + `packages/services/src/zcode-agent/zcodeAgentService.ts` + `apps/zcode-cli/packages/bootstrap/src/zcode-protocol/` | 沿用 `automation-port` / `offpeak-port` / `browser-control` 同款模式，按 `workspaceKey`（`workspaceIdentity?.trim() || workspacePath`）路由，不用 `cwd` 重算身份 |
| Worker 生命周期、派发审批、隔离标记绑定、`agentId → workerWorktree` 映射与完工摘要注入 | Zeno Core：`SubagentPort` / `runner.ts` / `subagent.ts` / `external-turn-workers.ts` | 子会话 `cwd = worktreeCwd`，保留父 `workspaceIdentity`；权限、Hook Trust 与记忆继续经 `@zcode/shared/managed-worktree` resolver 映射回源仓库 |
| 只读 Worker 判定与只读工具面 | Zeno Core：`isReadOnlySubagentProfile` / `resolveRuntimeSubagentAction` / `runtimeTaskRegistry` / `ReadOnlySubagentPermissionService` | `read_only: true` 为内置只读变体，派发与续接均返回 `read_only_ok`；子 runtime 透传 `readOnly` 并套硬只读权限门（Bash 非只读命令直接 `deny`，不弹确认）；不进入 Worktree 分配与合并链路 |
| 热槽位登记、基线重置、容量（单仓 2 / 全机 4）与 TTL（7 天）/ LRU 回收、依赖指纹 | 所在设备 Host：`managed-worktree-tasks`（`worker-worktree-service.ts` 持有唯一活跃 `WorkerRecord` 表与幂等缓存，`worker-worktree-warm-pool.ts` 持有空闲 `warmSlots`）+ `managed-worktree-repo`（`workerWorktree*` Git adapter） | 以受管目录与 git worktree admin 标记为跨重启事实来源重建（无第二份全局状态文件）；CLI 不维护第二份槽位状态 |
| Antigravity 意图层桥接工具 | `apps/zcode-cli/packages/adapters/src/antigravity/zcode-host-worker-tools.ts` | 无状态 MCP 桥接；静态工具集在 `session/new` 一次性注册且运行期字节不变，保护云端 Prompt Cache |
| 确认卡展示与设置页展示 | `packages/ui`（`WorkerDispatchPermissionBlock`、`WorktreesSettingsSection`、`ModelCollaborationSection`） | 纯视图层，不持有第二份 worktree 事实 |

---

## 4. 接口与协议契约

### 4.1 CLI → Host 反向端口（`@zcode/shared/zcode-protocol` & `@zcode/contracts`）

新增 `WorkerWorktreePort`（`@zcode/contracts`）及对应的协议方法（`zcodeProtocolMethods`）：

| 协议方法 | 入参核心字段 | 返回核心字段 | 语义 |
| --- | --- | --- | --- |
| `workerWorktree/acquire` | `sessionId`, `agentId`, `executionId`, `batchId?`（`workspace` 与 `workspaceKey` 由 Host 从会话/工作区路由注入；`carryChanges` 恒为默认行为） | `{ ok: true, worktreeRoot, cwd, baselineHead, baselineTreeOid, carriedCount, hasDependencies, warmReused?, dependencyStatus?, dependencyNote? }` 或 `{ ok: false, code, detail? }` | 非 Git 返回 `not-repository`；同一 `batchId`（同 `workspaceKey` + 源仓库）共享同一脏基线快照；按源仓库排队创建/复用热槽位（§2.5）；同 `(sessionId, agentId, executionId)` 重复 acquire 幂等返回已绑定槽位 |
| `workerWorktree/inspect` | `sessionId`, `agentId`, `executionId`, `includePatch?: boolean`, `maxBytes?: number` | `{ status: "clean" \| "has_changes" \| "merged" \| "discarded" \| "missing", files: [...], summary, patch? }` | 只读；基于 `baselineTreeOid → currentTreeOid` 计算净差异，受 `maxBytes` 有界截断；Host 侧另校验注入的 `workspaceKey` 与记录一致 |
| `workerWorktree/merge` | `sessionId`, `agentId`, `executionId`, `operationId`, `commitMode?: "patch" \| "commit"`, `commitMessage?`, `userAuthorizedRework?: boolean` | `{ status: "merged", operationId, appliedFiles, commitSha?, cleaned }` 或 `{ status: "conflict", operationId, conflicts: [...], autoReworkAvailable?, requiresUserDecision?, reworkRoundsUsed? }` 或 `{ status: "failed", operationId, code, detail?, unrecoveredPaths? }` | 按源仓库串行；`operationId` 幂等（缓存 `merged`/`conflict` 既定结果，瞬时 `worker-busy` 等失败允许同 `operationId` 重试）；删除租约 + `releaseSessionsUnder` 预检（忙返回 `failed` `worker-busy` / `worktree-removing`）；隔离区 blob 空间三方预检；无冲突落盘并保留真实 `index`（`commit` 模式隔离提交）并回收为热槽位；冲突按事件计算自动返工额度 |
| `workerWorktree/discard` | `sessionId`, `agentId`, `executionId`, `operationId?` | `{ status: "discarded" \| "removal_leftover" \| "already_absent" \| "busy", detail? }` | 校验归属与终端/`releaseSessionsUnder` 空闲（忙返回 `busy` 不清理）；优先重置为热槽位，Windows 文件锁导致重置与移除均失败时返回 `removal_leftover`（退出热池并写 `leftover` 标记防复用/防重启复活）；重复 `discard` 返回 `already_absent` |

- **绑定代次 `worktreeExecutionId`**：Core 在首次 `acquire` 时把当次 `lifecycle.executionId` 记为 `request.worktreeExecutionId`（存入任务快照与 `metadata.json`），后续 `SendMessage` 续接尽管会生成新的轮次 `lifecycle.executionId`，所有 `inspect` / `merge` / `discard` 一律用 `worktreeExecutionId` 作为 Host `executionId` 寻址。Host 端不再另设 `workerWorktree/release` 方法，统一扩展并复用既有 `session/releaseUnderDirectory` 卸载通道（见 §2.7）。

- **向后兼容**：旧 Host 未实现上述方法返回 JSON-RPC `-32601` 时，CLI 明确识别为 `unsupported-host` 并按 §2.2 不可用规则处理，绝不静默竞写。
- **远程一致**：远程项目（SSH / WSL / Docker）中 CLI 与 Source Server Core 同驻远端设备，上述反向 RPC 与本地走同一实现，遵守 `workspaceIdentity` 寻址规则。

### 4.2 工具面与 Antigravity `zcode-host` 契约

1. **派发参数扩展（Additive，默认兼容）**：
   - `AgentInputSchema`（`@zcode/contracts`）新增可选 `isolation?: "worktree"` 与 `read_only?: boolean`（仅 Intent 内置 `worker` 可用；`read_only: true` 与 `isolation: "worktree"` 互斥）；
   - `zcode_worker_dispatch` 的 `WORKER_DISPATCH_ITEM_PROPERTIES`（单条及 `workers[]` 每项）同步新增可选 `isolation?: "worktree"` 与 `read_only?: boolean`；
   - `PermissionWorkerDispatchContext` / `PermissionWorkerDispatchItem`（V4 `snapshot.ts`）additive 新增 `isolation?: "worktree"`，旧客户端忽略不报错；混合批量确认卡只列出可写条目，只读条目不进卡、免审批直接启动；
2. **原生主模型处置工具**：
   - 新增工具 `WorkerWorktree`（入参 `{ agentId, action: "diff" | "merge" | "discard", commitMode?: "patch" | "commit", commitMessage?: string, operationId?: string, userAuthorizedRework?: boolean }`，仅当运行时装配了 `WorkerWorktreePort` 且非子代理会话时注册）；
   - `action: "diff"` 由 `resolvePermissionCapability` 标为纯只读（Native/Intent 均免审批，Intent 命中 `mode.intent.readOnly`）；`merge` / `discard` 仅允许操作当前会话已批准派发的隔离 Worker（Core `workerWorktreeControlPort` 校验 `parentSessionId` 与 `isolation`，Host 再校验 `executionId`/`workspaceKey` 绑定），Intent 模式 `checkIntentMode` 只对主 runtime、参数合法的 `merge`/`discard` 窄放行 `mode.intent.workerWorktreeDispose`（子代理 runtime 与未知 action 不放行），无冲突合入/合法丢弃不弹第二次确认卡；`merge` 的 `operationId` 优先取显式入参，否则用当前 `toolCallId`。
3. **Antigravity `zcode-host` Eager MCP 适配**：
   - 在 `zcode-host-worker-tools.ts` 中静态注册第 5 个固定工具 **`zcode_worker_worktree`**（与原生 `WorkerWorktree` 同入参、同有界 ≤ 8 KB 响应），schema 在模块加载时冻结构造一次，运行期绝不增删改写；已有会话 `session/resume` 继续复用持久化 `systemPromptAppend`，不破坏云端 Prompt Cache；
   - `zcode-host-permission-policy.ts` 将 `zcode_worker_worktree` 纳入 `verified` 白名单：ACP 侧直通 `allow_once` 交由 Core 唯一校验（只读 `diff` 免弹；合法已批 Worker 的无冲突 `merge` / `discard` 由 Core 直接经 Host 执行，绝不弹重复 MCP 框；伪造 `name` / 非本会话 `agentId` 严格 fail-closed）。

---

## 5. 事件顺序

```mermaid
sequenceDiagram
  autonumber
  participant U as 用户 / UI 确认卡
  participant M as 主模型 (原生 或 Antigravity agy)
  participant C as Zeno Core (SubagentPort / ExternalTurnWorkerHost)
  participant H as 设备 Host (managed-worktree-tasks + gitWorktreeRepo)
  participant W as 隔离 Worker (Child AgentRuntime)

  M->>C: Agent / zcode_worker_dispatch(workers: [A(worktree), B(worktree)])
  C->>C: 弹卡前全量模型与隔离前置校验
  C->>U: 唯一一张合并确认卡（标注角色、模型、独立 Worktree 隔离标识）
  U-->>C: 批准（allowOnce / allowTurn）

  C->>H: workerWorktree/acquire(batchId, A & B, carryChanges=true)
  H->>H: 单次一致采集源工作区脏基线（不动 git stash）
  H->>H: 分配受管 bucket → git worktree add → 带入脏改动 → 记录 baselineTreeOid
  H-->>C: 返回 A/B 各自 worktreeRoot、cwd、hasDependencies

  par 隔离并行施工
    C->>W: 启动 Worker A (cwd=wtA, workspaceKey=原项目)
    C->>W: 启动 Worker B (cwd=wtB, workspaceKey=原项目)
  end

  W-->>C: Worker A 完成自测并结束
  C->>H: workerWorktree/inspect(A)
  alt A 零净变更
    H->>H: 零净变更自动重置回收 A 为热槽位
    H-->>C: status=clean
  else A 有净变更
    H-->>C: status=has_changes + 净变更摘要
    C-->>M: 事件驱动唤醒主模型（附 Worker A 报告与净变更摘要）
    M->>C: WorkerWorktree / zcode_worker_worktree(A, action="merge")
    C->>H: workerWorktree/merge(A, operationId)
    H->>H: 按源仓库串行 → 删除租约与 releaseSessionsUnder 预检 → 隔离区 blob 三方预检
    alt 无冲突
      H->>H: 净补丁落回主工作区（保留真实 index）→ 重置 wtA 为热槽位
      H-->>C: status=merged, cleaned=true
    else 有冲突
      H-->>C: status=conflict(冲突路径与片段，主工作区零改动)
      M->>C: SendMessage / zcode_worker_message(A, "按最新主目录改动解决冲突并重测")
      C->>W: 原位唤醒 Worker A 在 wtA 内修复
    end
  end
```

---

## 6. 验收场景

1. **默认态零回退（共享并行 + 无并发上限）**：省略 `isolation` 时，原生 `Agent` 与 Antigravity 批量 `zcode_worker_dispatch` 行为与基线 `da4d551d` 完全一致，不创建 worktree、无 1–4 并发硬上限。
2. **显式按需隔离与脏基线一致性**：在真实临时 Git 仓库中主工作区同时存在已暂存、未暂存与未跟踪文件时，批量派发带 `isolation: "worktree"` 的 Worker A/B/C：
   - 三者共享同一脏基线、不触碰用户 `git stash`；
   - 仅封存各自相对 `baselineTreeOid` 的净变更；
   - 非 Git 仓库、不支持的 Host 或分配失败时返回明确错误，绝不静默降级为多路并发共享写。
3. **分开验收闭环（合入 A / 打回 B 返工 / 丢弃 C / 再合入 B）**：
   - 合入 A：净补丁准确落入主工作区，用户原有暂存区（真实 `index`）划分与无关未提交改动原样保留，A 的 worktree 回收为热槽位或清理；
   - 打回 B：经 `SendMessage` / `zcode_worker_message` 在原 worktree 内原位修改并重测；
   - 丢弃 C：清理 C 的 worktree 占用与改动并回收为热槽位或清理，主工作区零残留；
   - 再合入 B：覆盖「同文件不同行自动三方合并成功」与「同文件同行真实冲突（主工作区零冲突标记、返回冲突清单、B 原位解决后再次合入成功）」两条路径；
   - 自动返工上限：同一冲突事件自动返工 1 轮后仍冲突即升级用户，worktree 保持 pinned、主工作区零改动；返工期间主工作区新合入改动引发的新冲突重新获得 1 轮额度；用户显式再授权可额外返工 1 轮。
4. **幂等、异常中断与 Windows 安全清理**：
   - 相同 `operationId` 重试 `merge` 返回既定结果、不重复应用补丁；
   - 写入前源工作区受影响路径变化触发安全中止/重算；多文件写入中断只回滚仍与本次写入一致的路径；
   - 空改动 Worker 完成按 §2.5 回收为热槽位或清理；清理只终止该 Worker 自身占用子进程，Windows 外部文件锁进入 `removal-leftover` 延迟回收不卡死；
   - `worktrees/` 仅操作受管根目录，绝不误删源仓库或非受管目录；Intent 下验收分工遵循 [intent-doc-edit-gate-and-remove-experiments.md §2.4](intent-doc-edit-gate-and-remove-experiments.md#24-非只读-bash-确认收紧与-worker-验收闭环)（Worker 自跑常规校验自证，主模型只读审 diff / `WorkerWorktree diff` / 交叉审阅，合入后按需经命令确认卡复跑）。
5. **Antigravity `zcode-host` 互通与缓存保护**：
   - `zcode_worker_dispatch`（单条与 `workers[]` 批量）带 `isolation: "worktree"` 时合并确认卡准确展示隔离标识；
   - `zcode_worker_worktree` 静态 schema 注册后运行期不变、ACP 侧免二次弹窗、伪造 provenance 继续 fail-closed、`session/resume` 前缀字节不变。
6. **只读 Worker 与隔离边界（§2.2 / §4.2）**：
   - `read_only: true` 的只读 Worker 派发/续接免审批，不创建 worktree、不占用受管目录与删除租约，且不计入「≥2 个可写 Worker」的自动隔离阈值；
   - `read_only: true` 与 `isolation: "worktree"` 同时传入返回 `invalid_request`、零启动；混合批量确认卡只列可写条目。
7. **Warm 槽位复用池（§2.5）**：
   - 合入 / 丢弃 / 零净变更后目录重置为热槽位，`node_modules`、`dist`、`.tsbuildinfo` 等被 `.gitignore` 忽略文件保留且不进净变更；下次同 `workspaceKey`（`workspaceIdentity?.trim() || workspacePath`）同源仓库分配直接复用，基线刷新到当前 HEAD 并重新带入脏基线；
   - lockfile / 依赖清单指纹未变时不重跑安装；变化时仅增量离线安装（同盘优先硬链接，跨盘退回复制并提示）；离线缓存缺失不阻塞分配并在 Worker 环境中标注未就绪；
   - 单源仓库热槽位上限 2、全机 LRU 上限 4、空闲 7 天 TTL 通过注入时钟验证，pinned（运行中 / 有待合并变更 / 占用）永不回收；同路径但不同 `workspaceIdentity`（或不同源仓库）不串用槽位；
   - Settings「Worktrees」可见槽位归属、大小、最后使用时间并可单个删除 / 全部清空，清空不触碰源仓库及非受管目录；`removal-leftover` 目录不被复用；
   - Host 以受管目录与 git worktree 登记为唯一事实来源重建槽位记录（不引入第二份持久化状态）。
8. **门禁验证**：
   - 通过真实临时 Git 仓库集成测试（`managed-worktree-repo` / `managed-worktree-tasks`，`packages/services/test/workerWorktreeService.test.ts` 经 `pnpm test:engineering` 运行）及 CLI Core / Adapters / Bootstrap 聚焦单测；
   - `pnpm typecheck`、`pnpm exec turbo run typecheck --cwd apps/zcode-cli`（先 build 依赖包再 `tsc --noEmit`，避免 `@zcode/core`/`@zcode/contracts` `package.json` 指向旧 `dist/*.d.ts` 的假错；替代直接 `pnpm --filter "./apps/zcode-cli/packages/*" typecheck`）、`pnpm lint`、`node scripts/architecture/architecture-check.mjs check --changed --base HEAD` 全通过；默认 `pnpm architecture:check --changed` 以 `origin/main` 为基线，在本地 `HEAD` 领先 `origin/main` 的工作树上会一并报出前序已提交文件，需用 `--base HEAD` 单独核对本票未提交改动并如实报告两者结果。
