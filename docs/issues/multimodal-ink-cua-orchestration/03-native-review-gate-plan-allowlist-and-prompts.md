# 03 — 原生通用审阅闸门（Review Gate）、Plan 专用非源码写入与提示词适配

Status: done

## Parent

[01 — 多模型协同、跨应用画笔 × CUA 编排、Worktree 分开合并与可回收阻塞交互](01-multimodal-ink-cua-and-collapsible-interactions.md)

## What to build

将 Plan 审批与规划 Skill 的阶段确认收口为原生通用审阅闸门（Review Gate），打通「构思 / Spec → 拆 Tickets → 批准实施」两段规划流与非源码白名单保护（覆盖故事 39–41）：

- **原生通用审阅闸门（不绑死方法论）**：保留 `ExitPlanMode`、计划文件压缩续传与 `CreateWorkflow` 既有协议兼容；审阅闸门按数据结构渲染三类载荷——`document`（Spec/设计稿/单页 Plan，关联磁盘文件与全文/Diff 抽屉）、`task_graph`（Tickets 垂直切片、`blockedBy` 依赖边与首批可执行 frontier）与 `workflow`（复用动态工作流时间线）。复用 #02 的可回收交互壳，审批卡片只返回产物版本、动作、意见与交互 ID，不直接启动任务。
- **阶段出口与保持 Plan 态**：Spec 审阅提供「批准并继续拆票」「批准并直接实施」「仅保存」「退回修改」；Tickets 审阅提供「按依赖开始实施」「仅保存」「退回修改」。只有明确批准实施才退出 Plan 恢复底层权限模式；保持规划或仅保存绝不授予源码写入权限。
- **权限结构精简与 Plan 自动切入开关**：保留原生「Plan 复选开关 + `build` / `guarded` / `yolo` 三档单选」，在 Settings 增加「新会话默认权限模式」「允许模型自动进入计划模式（`EnterPlanMode`）」「Plan 规划节奏（自适应 / 经典单段 / 严格两段）」与规划白名单目录配置。
- **Plan 专用非源码产物写入与防越权校验**：在 Plan 态下通过专门的产物写入能力放行规划文档白名单（内置 plans、项目 issue/spec、指定 `.scratch` 或自选 tracker 目录）、会话隔离的 Gen UI 可视化输出目录与生图工具；对目标路径做规范化并校验实际父目录、符号链接与 Windows 联接点，严格拒绝源码、可执行配置、任意命令、MCP 或子代理越权写入。
- **三层触发机制**：① 支持 Skill frontmatter 显式声明审阅闸门类型并零侵入桥接第三方规划 Skill（如 `/to-spec`、`/to-tickets`、OpenSpec）；② Plan Mode 按复杂度自适应单段/两段；③ 按 Settings 规划节奏运行。保持跨模式主模型 `tools` 静态不变，不破坏 Prompt Cache。
- **原生提示词同步适配（严守英文精炼与缓存分层规范）**：更新行为收尾与行动指令（明确不覆盖探讨对齐与规划审阅断点）、修正 `EnterPlanMode` 过期审批句并补齐轻改/前端/生图/小实验反例、更新完整与简短 Plan 轮内提醒（声明专用产物写入与两段 Review Gate）、更新 `AskUserQuestion` 互斥边界与 Session Skill 引导桥接句。

## Acceptance criteria

- [x] 单段 Plan 审批、两段（批准 Spec 后留在 Plan 态拆 Tickets → 批准 Tickets 后退出 Plan 实施）、仅保存、直接实施、Refine 退回修改与 Skill 桥接全部端到端跑通。
- [x] Plan 态允许通过专用能力写入白名单规划文档、会话 Gen UI 目录与生图输出；通过路径遍历、符号链接、Windows 联接点、Shell 命令、MCP 或子代理尝试修改项目源码均被明确拒绝。
- [x] 关闭「允许模型自动进入计划模式」开关后，模型无法自动切入 Plan，只能由用户手动切换；跨模式切换前后主模型 `system + tools` 请求前缀逐字节不变。
- [x] 审阅卡片完整复用 #02 的收起胶囊、草稿保留、只读核对旁路与批准前产物版本重校。
- [x] 通过 CLI Core 运行时测试与 Desktop V4 E2E 验证；`pnpm typecheck`、`pnpm lint` 与 `pnpm architecture:check --changed` 通过。

RG03-03 隔离回放：仅此候选在隔离 HOME 冷启动前禁用插件，使用同一模型、工作区，每组模式切换在各自同一会话内完成；保留 RG03-01/02 的动态工具场景。实际设置关闭后，模型发出的 EnterPlanMode 必须被 CLI 拒绝，用户仍能从输入区手动进入和退出；偏好由 CLI 在会话 runtime 初始化时读取；重新开启后另建会话，验证模型进入、用户批准 ExitPlanMode 后退出。按主请求顺序比较完整原始 `system`、`tools` 字段字节及顺序（不排序、不排除工具、不以脱敏 JSON 比对）；标题与摘要不属于主请求。回放端在内存直接比较字节；只落盘相等结果、字段名与长度，不额外保存原文。

```text
设置 → CLI Plan 准入 → 工具结果或用户命令 → 同一会话模式投影
模型请求 → CLI 每步应用 MCP 快照 → Provider → 离线回放端捕获字段
```

红测 `desktop-e2e-20261220-075427-249`：实际设置已关闭，但上游 continuation 的 EnterPlanMode result 仍为成功。Bootstrap 创建并注入的 PermissionService 不接收 runtimeConfig 中已下传的偏好，绕过 Core 默认构造器的配置映射；修复应在原注入路径投影该字段，不新增状态或改工具列表。此项不新增会话中途动态更新偏好的合同。

## Blocked by

- [02 — 阻塞弹窗可回收胶囊、语音恢复与只读核对旁路](02-collapsible-blocking-interactions-and-readonly-verify.md)

## Progress

- 2026-12-19 Pass 3A-1（CLI）：Plan 态白名单写入（`.zcode/plans/`、`docs/issues/`、`.scratch/`、会话偏好 `planArtifactDirectories`、会话 Gen UI 目录；realpath 包含判定覆盖 `..`、符号链接与联接点，仅文档/数据扩展名，子代理/Bash/MCP 不放宽，白名单内仍按底层 build/guarded/yolo 判定）；`planAutoEnterEnabled` 开关（false 时拒绝 EnterPlanMode，tools 不变）；Finishing/ACT、EnterPlanMode、Plan 提醒、AskUserQuestion、Skill 引导提示词适配。
  - 复验修正：初版提醒要求「每个审阅点调用 ExitPlanMode」，但当前 ExitPlanMode 批准即退出 Plan，会导致批准 Spec 后直接实施；已改为把 Spec 与 Tickets 写成规划产物并在同一次审阅提交，两段审阅措辞由 3A-2 随阶段出口一起恢复。
  - 验证：core 相关测试 144/144；`context-builder` 3 个 Memory fixture（CRLF）失败在 HEAD 上同样失败；`pnpm typecheck`、`pnpm lint`（0 error）、`pnpm architecture:check --changed`、bootstrap tsc 通过。
- 2026-12-19 Pass 3A-2（CLI 运行时 + V4 协议 + 回归测试）：`ExitPlanMode` 新增可选 `stage`（plan/spec/tickets）与 `artifacts`（按 3A-1 白名单校验，越界/不可读在审批前报工具错误）；归一化入参附带 `reviewGate = { stage, view: "document"|"task_graph", artifacts: [{ path, contentHash }] }`；V4 plan approval pending payload 增加可选 `reviewGate`、`resolveInteraction.answer` / legacy user input response 增加 `reviewAction`；`artifactVersion` 由计划正文与产物内容哈希组合计算，registry 对 ExitPlanMode 动态复算当前版本并拒绝旧 `expectedArtifactVersion`，handler 执行前再次核对产物哈希；stage × action 出口按设计落地（仅 `approveImplement`/旧批准退出 Plan；`approveContinue`/`saveOnly`/`refine` 保持 Plan，`saveOnly` 收口本轮）；ExitPlanMode 描述与 FULL/SPARSE Plan 提醒恢复两段审阅措辞；在 `00-tool-change-chain.md`、`16-plan-mode.md`、`docs/plan-mode-approval-boundary.md` 同步规则与 stage × action 表。
  - 验证见本轮报告；待做不变：3B（UI 渲染、Settings 开关与目录、E2E）。
- 2026-12-19 Pass 3A-2（CLI + V4 协议）：`ExitPlanMode` 新增 `stage`（plan/spec/tickets）与 `artifacts`；审阅载荷 `reviewGate { stage, view: document|task_graph, artifacts[{ path, contentHash }] }`；用户动作 `approveContinue` / `approveImplement` / `saveOnly` / `refine`，只有 `approveImplement` 退出 Plan；批准前按产物内容哈希复验；模型自报的 `reviewAction` / `reviewGate` 在入参解析阶段丢弃；Plan 提醒恢复两段审阅措辞。
  - 复验修正：未携带 `reviewAction` 的批准原先一律按 `approveImplement` 处理，3B 之前桌面端只有「批准」按钮，会导致批准 Spec 即退出 Plan 实施；已改为 `stage="spec"` 默认 `approveContinue` 并补测试。opencode 本轮未输出最终报告即退出，验证由复验方补跑。
  - 验证：core 相关 202 个测试中 199 通过；3 个失败分别为 `tool-contracts` 中 2 个此前已记录的失败，以及 `plan-mode-tool` 中写死 POSIX 计划文件路径的用例（`resolveApprovedPlanFilePath` 使用 `node:path` join，在 Windows 上得到反斜杠，本轮未改动该逻辑，CI 平台上预期通过，本机未能在 HEAD 上对照复跑）。bootstrap 510 个中 509 通过（唯一失败为已知的 Windows 集成终端 shell 用例）；`pnpm typecheck`、`pnpm lint`（0 error）、`pnpm architecture:check --changed`、bootstrap tsc 通过。
- 待做：补齐下列桌面覆盖盲区并完成人工评审；两份 spec 保留在 pending，本 ticket 保持开启。
- 2026-12-19 Pass 3B（UI + Settings + E2E）：`ElicitationDialog` 按 `reviewGate` 渲染阶段审阅卡片（阶段标签、计划正文、可点击打开的 artifacts 列表、`task_graph` 的 Markdown 标题/列表票与 `Blocked by` 依赖解析，解析失败退回 `document`）、阶段出口按钮（spec：批准并继续拆票 / 批准并直接实施 / 仅保存 / 退回修改；tickets：按依赖开始实施 / 仅保存 / 退回修改；plan：保持现有批准/拒绝并追加仅保存），并复用 #02 的收起胶囊、草稿保留、只读核对结论带入与 `artifactChanged` 提示；`V4InteractionDialogs` 经平台编辑器服务工作流打开 artifacts，并把 `reviewAction` 随 `resolveInteraction.answer` 发送。Settings 行为分组新增自动进入 Plan 开关与规划文档目录列表编辑（绝对路径、`..`、根目录就地提示且不保存），字段写入 AppSettings schema 并由 `resolveSessionRuntimePreferences` 下发 CLI。新增 Desktop E2E 用例覆盖 spec 批准继续仍保持 Plan、tickets 按依赖开始实施后退出 Plan。
  - 复验修正：普通提交路径原先按「有无反馈」推导 `reviewAction`，stage=plan 时空答案会被映射为 `approveImplement`（协议中空答案表示拒绝）；已改为 `reviewAction` 只由显式阶段按钮携带，普通提交沿用 approve/反馈兼容语义。偏好与 `nativeSearchEnhancementsEnabled` 相同，在会话物化时读取，已运行的会话不热更新。
  - 验证：`pnpm typecheck` 通过；`pnpm lint` 0 error（存量警告未新增本次改动诊断）；`pnpm architecture:check --changed` 通过（0 violations）；E2E 用例与 case-local fixture 已新增，按约束未在本机运行。

- 2026-12-20 桌面首测（RG03-01 / RG03-02，真实 Electron → Host → CLI，隔离 HOME，离线合成回放）：原两阶段用例首测 `desktop-e2e-20261220072236103-p58104-125a21097234e906`、主会话独立复跑 `desktop-e2e-20261220072738930-p19604-60ec6773fbd4a235`，均 1 passing；原 spec 未改，cases / upstream fixture 的 `spec` 更正为 canonical formal target。新增独立候选 `conversation-session-plan-review-gate-collapse-verify` 首测 `desktop-e2e-20261220073626195-p43232-f763a5c224a02fd8`，1 passing、无重试。两份 fixture check 均通过（含标题通用匹配与断言用 marker 提示）。
  - RG03-02：收起并发送核对快问时，CLI 仍只挂起一次 Spec 审阅，未决议、未提交工具结果或结束主轮；上游核对请求无工具，命中独立 fixture、HTTP 200。展开保留原反馈草稿；点击带入才替换草稿，带入本身不决议。明确批准 Spec 后进入 Tickets 审阅但仍保持 Plan；再次明确批准才退出 Plan。两次审阅各决议一次，主模型请求和主会话消息未混入快问、结论或草稿。批准动作不提交反馈，不等同于 Refine。
  - 此批未改产品代码。桌面未覆盖仅保存、Spec 直接实施、旧单段审批、Refine、产物版本变化、Skill 引导、自动进入开关与产物目录设置，亦未覆盖手机远控。RG03-03 前缀当时尚未验收：基线首末请求 system 相同，tools 从 35 增至 41，新增工具的注册时机未定位，不能归因于 Plan 切换；该项已由下方 Pass 3C 的隔离回放验收，增长归因为 MCP 快照异步连接（见下条）。
  - 工程验证（Node 24.14.0）：Desktop E2E 类型、根类型、Lint（522 warnings / 0 errors，无新增用例诊断）、架构（0 violations）、`git diff --check` 通过；CLI Bootstrap 138/138 通过，Core 43/44（`plan-mode-tool.test.ts:153` 的 POSIX 计划路径断言在 Windows 得到 undefined，与既有记录一致；本批未改该实现或断言，未另跑干净基线）。

- RG03-03：Node 24.14.0 复现原 Windows 路径断言失败；改用平台 `node:path.join` 构造完整期望路径，保留计划正文与换行逐字匹配。原 Core 三文件 44/44 通过；额外探索的 `plan-file-continuity.test.ts` 另有 Windows 断言失败，未改。
  - 动态复跑 `desktop-e2e-20261220074028828-p53348-9d50c5483577f594`：六请求 HTTP 200。CLI 07:41:17.563 首次应用 MCP 快照（0），07:41:18.733–19.185 异步连接，07:41:20.126 在下一主模型 step 应用新快照（64 注册，实际 provider 可见工具由 35 增至 56）。新增为 node_repl 及 documents、pdf、presentations、spreadsheets 插件工具；增长发生在仍处于 Plan 的 Spec → Tickets 间，并非退出 Plan 触发。保留原始动态证据。
  - 待验证：同一 Bootstrap 注入点未向 PermissionService 传 `planArtifactDirectories`，权限服务与工具执行器读取源不同。实际自定义目录是否受影响尚无运行时证据，本批不修改。
- 2026-12-20 Pass 3C（RG03-03 修复 + 隔离回放验收）：
  - 修复：Bootstrap 在 `create-app.ts` 自建并注入 `PermissionService` 会替代 Core 默认构造器，原实现只投影 `readOnlyVerify` 与 `planArtifact`，丢弃 Host 已下传的 `runtimeConfig.planAutoEnterEnabled`。现按原注入路径补投影该字段（不新增状态、不改工具列表）。bundle `packages/desktop/bundled-agents/win32-x64/glm/zcode.cjs` 同步重建。
  - 红测（修复前）：`desktop-e2e-20261220112738895-p25228-07709e28f14fc0c4`，1 failing。设置已关闭但 EnterPlanMode 仍成功。定位为 spec 缺口：`prepareV4ConversationE2E()` 第二次调用复用空 draft 而不新建 runtime，偏好读取发生在设置落盘之前，未构成实现缺陷；按第 28 行口径改为开关切换后显式新建会话（`startPlanSession()`），并补 `readSettings()` 落盘断言。
  - 通过：`desktop-e2e-20261220120734283-p26908-0ceb2f6dc9049180`，exit 0 / 1 passing、无重试、`passRate 1`、`firstTimePassRate 1`、`flakyCount 0`、`caseDurationP50Ms 11004`、总时长 296949ms（Windows x64 / Node v24.14.0）。
  - 运行时证据（agent JSONL）：`EnterPlanMode decision=deny ruleId=mode.plan.autoEnterDisabled`（12:13:22，自动准入关闭的新会话）、`EnterPlanMode decision=allow ruleId=tool.plan.enter`（12:13:27，手动进入）、`ExitPlanMode decision=ask ruleId=tool.userInteraction`（12:13:28，重新开启后新会话经用户批准退出）。三次 `session_create` + `runtime-materialization` 偏好读取（12:13:18/20/26）证明偏好按会话初始化读取。
  - 前缀证据（`network-capture/upstream-provider.json`，9 条 capture 全为 complete/200）：7 条 `rg03-prefix-*` 主请求 `requestModelPrefix.fields` 均为 `system=6585B`、`tools=66192B` 且 `matchesFirst=true`，即进入/退出 Plan 前后完整 `system`、`tools` 逐字节一致；2 条 `rg03-prefix-title` 为标题旁路，按第 28 行口径不计入主请求（0 字段）。
  - 回归测试：新增 `apps/zcode-cli/packages/bootstrap/tests/plan-auto-enter-disabled.test.ts`（真实 App + 内存存储）：`planAutoEnterEnabled=false` 时断言 `PermissionDenied` 事件（`toolCallId`/`toolName`/`reason`）、模型可见工具错误原文、且无 `SessionModeChanged`；缺省 true 时断言无拒绝且 `SessionModeChanged{planEnabled:true, source:"tool"}`。临时移除修复后该测试按预期失败（`expected [] to deeply equal [ObjectContaining]`），恢复后 2/2 通过。
  - 工程验证：`plan-mode-tool.test.ts` 的 Windows 计划路径断言改用 `node:path.join`；`pnpm --dir packages/desktop typecheck:e2e` 通过；新增测试文件 oxlint 0 诊断。
  - 仍未覆盖：仅保存、Spec 直接实施、Refine、Skill 引导、产物目录设置与手机远控（由其它票覆盖）。`planArtifactDirectories` 未传入同一注入点的问题仍按上条保留待验证。
- 2026-12-21 Pass 3C 补修（Bootstrap 注入 `planArtifactDirectories`）：
  - 根因与修复：`create-app.ts` 自建并注入 `PermissionService` 时仍漏投影 `runtimeConfig.planArtifactDirectories`，导致 Host 下发的会话偏好白名单目录被权限层丢弃。现按同一注入路径补 `planArtifactDirectories`（不新增状态、不改工具 schema）；`AgentRuntime` 默认构造器原本已投影该字段，本次使两处一致。
  - TDD 回归：新增 `apps/zcode-cli/packages/bootstrap/tests/plan-artifact-directory-injection.test.ts`（真实 App + 内存 SQLite/事件存储 + `modelExecutor` 同轮发出两个 Write：配置目录 `custom-plans/plan.md` 与源码 `src/main.ts`；`runtimeConfig={ mode:"yolo", planEnabled:true, planArtifactDirectories:["custom-plans"] }`）。修复前红（`existsSync(custom-plans/plan.md)` 为 false），修复后绿（1 test passed）：白名单目录文件落盘且内容正确、源码文件未创建、仅源码 Write 记录 1 条 `PermissionDenied`（`reason` 含 Plan mode）。
  - 仍未覆盖（保持 `in-progress`）：仅保存/直接实施/Refine/Skill frontmatter 审阅闸门桥接/Settings 规划节奏与新会话默认权限模式/手机远控的 Desktop E2E 尚未补齐；现有 `RG03-01/02/03` 与回归证据见上，pending spec 未转正。
- 2026-12-21 Pass 3B 补测（Refine 退回修改 / Spec 直接实施 / stage=plan 仅保存，桌面离线回放，pending）：
  - 新增两个独立单用例 pending spec 与 case-local synthetic fixtures/manifests（原 stages spec 仅保留两段审阅；曾尝试把新用例并入该多用例 spec，在本机 Windows 上同 worker 运行出现 `worker exited with code 3221226505`/browser disconnected，拆分为独立 spec 后各自稳定通过，未改产品代码）：
    - `packages/desktop/test/e2e/conversation-session/manual-review/pending/conversation-session-plan-review-gate-actions.test.ts`（fixture：`fixtures/cases|upstream/conversation-session/conversation-session-plan-review-gate-actions.json`）：`desktop-e2e-20261221055739550-p4304-35e9a29fba6ddf7e`，exit 0，1 passing（用例 9953ms，summary 58661ms，Node v24.14.0）。流程：EnterPlanMode → stage=spec 卡片 V1 → 在 `plan-review-feedback` 写入 `E2E_PLAN_REVIEW_GATE_ACTIONS_REFINE_FEEDBACK_*` 点击 `plan-review-action-refine` → Plan 仍开启且下一主请求含 v1 tool_call_id、`The plan was not approved by the user.` 与反馈原文 → 修订版 V2 卡片 → 点击 `approveImplement` 后 `planEnabled=false` → 主请求含 v2 tool_call_id、V2 正文与 `User has approved your plan` → 最终助手回复并空闲收口。capture 5 条记录（enter / spec_v1 / spec_v2 / final / title）全部 `complete/200`。
    - `packages/desktop/test/e2e/conversation-session/manual-review/pending/conversation-session-plan-review-gate-save-only.test.ts`（fixture：`fixtures/cases|upstream/conversation-session/conversation-session-plan-review-gate-save-only.json`）：`desktop-e2e-20261221055900026-p42804-446942860299dd89`，exit 0，1 passing（用例 8545ms，summary 51463ms，Node v24.14.0）。流程：EnterPlanMode → stage=plan 卡片显示正文 → 点击 `plan-review-action-saveOnly` → 卡片消失、会话空闲收口、`planEnabled` 保持 true、包含 prompt marker 的上游请求数不增加。capture 3 条记录（enter / plan_exit / title）全部 `complete/200`。
  - 两个 spec 的 `e2e:fixture:check -- --spec ...` 均 exit 0（仅 title fixture 无 E2E marker 与 V1/仅保存正文 marker 未进 matcher 的预期 warning）；仍位于 `manual-review/pending`，未转正。
  - 其余仍未覆盖：产物版本变化提示的 UI 恢复链路、手机远控。
- 2026-12-21 Pass 3B 补修（Skill frontmatter `review_gate` 零侵入桥接 + E2E）：
  - 规格先更新 `docs/plan-mode-approval-boundary.md`「规划 Skill 的审阅闸门桥接」：Skill frontmatter 可声明 `review_gate: plan|spec|tickets`（去空白忽略大小写，非法值忽略，列入安全 frontmatter 不阻止自动加载、不改正文）；`Skill` 工具加载该技能时只在本次 `<skill_content>` 末尾追加一段 `Plan review gate (stage="<stage>")` 提示，要求 Plan 态写白名单规划产物并以 `ExitPlanMode(stage, artifacts)` 提交、非 Plan 态先 `EnterPlanMode`（不可用则请用户手动切换）、只有明确批准实施退出 Plan；不改静态 `system`/`tools`/请求前缀。
  - 实现：`contracts/src/skills/index.ts` 的 `SkillMetadata.reviewGateStage`；`adapters/src/skills/index.ts` 解析 `review_gate` 并保持 `safeToAutoLoad`；`core/src/tool/handlers/skill.ts` 导出 `buildPlanReviewSkillBridgeNotice` 并在 Skill 结果中追加，`MAX_SKILL_RESULT_BYTES` 计入桥接提示字节上限。
  - 回归：`pnpm --dir apps/zcode-cli/packages/contracts build`、adapters/core `build` 通过；`adapters/tests/skills.test.ts` 22 passed（含 `Spec` 大写规范化 `spec`、`tickets`、非法值 undefined 且 safeToAutoLoad）；`core/tests/skill-tool.test.ts` 21 passed（含桥接提示位置在 `</skill_content>` 前、含 stage/artifacts/only-implementation 语义）。重建 agent bundle：`node scripts/build-desktop-agent-cli.mjs` exit 0（staged `bundled-agents/win32-x64/glm/zcode.cjs`）。
  - 真实 UI 验收（pending Desktop V4 E2E，离线合成回放 `common.json` + `conversation-session-plan-review-gate-skill-bridge.json`，隔离 HOME，清除 `ELECTRON_RUN_AS_NODE`，`ZCODE_E2E_MANUAL_REVIEW=1`，`ZCODE_E2E_SKIP_BUILD=1`，`ZCODE_E2E_SKIP_AGENT_BUILD=1`）：在隔离 HOME 写入 `~/.zcode/skills/e2e-plan-review-skill/SKILL.md`（frontmatter `review_gate: spec`）→ 模型只调 Skill → 下一主请求实际包含 `Plan review gate (stage="spec")`、技能正文 marker 与 Skill 结果 → EnterPlanMode → stage=spec ExitPlanMode 卡片展示正文与 4 个阶段动作 → 点击批准继续后 Plan 保持启用、主请求带 v2 tool result 与 spec review continue 指示。run `desktop-e2e-20261221061345840-p8392-548933029dc07377`，exit 0，1 passing（用例 8826ms，summary 71580ms，Node v24.14.0）；capture 5 条（skill load / enter plan / spec exit / final / title）全 `complete/200`；agent 记录 `permission_requested=1`、`permission_resolved=1`、`tool_call_result=3`、`turn_complete=3`；`e2e:fixture:check --spec conversation-session-plan-review-gate-skill-bridge.test.ts` passed。
  - 其余仍未覆盖：产物版本变化提示的 UI 恢复链路、手机远控。
- 2026-12-21 Pass 3B 补修（Settings：新会话默认权限模式 + Plan 规划节奏）：
  - 规格：`docs/plan-mode-approval-boundary.md` 新增「会话默认权限模式与规划节奏」。
  - Shared/Settings 唯一真相源：`app-runtime-preferences.ts` 新增 `defaultPermissionMode`（`build|guarded|yolo`，默认 `build`）与 `planReviewRhythm`（`adaptive|single-stage|two-stage`，默认 `adaptive`）；`AppSettings` 完整/patch schema 与 `protocol.ts` 类型同步；10 个语言包、settings 搜索索引与 `test-ids` 增加对应 UI 文案/锚点。
  - 偏好与运行时链路：`resolveSessionRuntimePreferences`（Host `packages/services/src/node.ts`）下发两字段；`zcodeSessionRuntimePreferencesResultSchema` 旧 Host 缺省按 build/adaptive 解析；bootstrap `SessionStartupPreferences`/`ZCodeProtocolSessionRecord` 物化、fork 继承并在 `createRecord` 投影：`planReviewRhythm` 进入 runtimeConfig，`defaultPermissionMode` 仅在新建会话且请求未显式传 mode 时作为 `runtimeConfig.mode`；`resolveAppRuntimeConfig` 原样透传。core `AgentRuntimeConfig.planReviewRhythm` 驱动 `runtime-reminders.ts` 的完整/简短 Plan 提醒（adaptive 原文保持、single-stage 要求 `stage="plan"`、two-stage 要求 `stage="spec"`→`stage="tickets"`），`turn-loop`/`compact-active`/`preview` 三处调用统一传入。
  - UI：`settingsPageHelpers.tsx` 在行为与工具分组增加「新会话默认权限模式」「Plan 规划节奏」两个 Select；`SettingsPage.tsx` 读写 shared settings；`newTaskDraft.ts`/`useDraftConfigControl.ts` 在无 Recent 模式时用默认权限模式初始化新草稿；`test-ids.ts` 增加 `TID_SETTINGS_DEFAULT_PERMISSION_MODE_SELECT/_OPTION`、`TID_SETTINGS_PLAN_REVIEW_RHYTHM_SELECT/_OPTION`。
  - 回归：core `runtime-reminders.test.ts` 51 passed（含 adaptive 原文、single-stage 全/简、two-stage 全/简）；bootstrap 新增 `tests/plan-review-rhythm.test.ts` 2/2 passed（真实 App + 内存存储，验证 `runtimeConfig.planReviewRhythm` 进入 Plan 提醒）；既有 contracts/adapters/core 测试不变。重建 desktop tsup、renderer（`vite build --sourcemap false`）与 agent bundle 成功。
  - 真实 UI E2E（pending 单用例 `settings/agent/manual-review/pending/settings-plan-defaults.test.ts`，隔离 HOME，`ZCODE_E2E_MANUAL_REVIEW=1`，`ZCODE_E2E_SKIP_BUILD=1`，`ZCODE_E2E_SKIP_AGENT_BUILD=1`，`E2E_PROVIDER_REPLAY_FIXTURE_PATH=common.json`）：run `desktop-e2e-20261221064810610-p68188-f89b884dec74666a`，exit 0，1 passing（用例 13s，summary 181353ms，Node v24.14.0）。断言：初始 `defaultPermissionMode` 缺省 build、`planReviewRhythm` 缺省 adaptive；通过真实 Select 改为 `guarded` 与 `two-stage` 后 `setting.json` 精确落盘；关闭并重开设置后两选择器恢复 Guarded / 两段；新任务草稿 `getV4ConfigProjection().mode === "guarded"`。新增/修改文件通过 `typecheck`、`typecheck:e2e`、`lint`、`architecture:check --changed`、`oxfmt --check`（settings 域无 `e2e:fixture:check` 目标）。
  - 仍未覆盖：产物版本变化提示的 UI 恢复链路、手机远控。
- 2026-12-21 Pass 3B 收尾（产物版本变化后的 UI 重校恢复 + 手机双端收敛 pending E2E）：
  - 协议/网关：`commandAckSchema` 新增可选 `artifactVersion`（仅 `artifactChanged` 拒绝时携带）；`V4InteractionArtifactChangedError` 保存登记表当前版本，`v4-gateway` 失败 ACK 原样透传，其他 ACK 不设置以保持旧客户端兼容。
  - UI：`useElicitationArtifactVersionRecovery` 记录 ACK 带回的当前产物版本与 `artifactChanged` 提示——首次确认被拒只提示重新审阅并保存新版本、不提交批准；再次确认使用新版本 `expectedArtifactVersion`（旧 `reviewGate` 由 handler 复验拒绝并促模型重提）；接受后清除。为修复 `V4InteractionDialogs.tsx` 超过 `max-lines: 800` 的 lint error，把产物版本重校状态与反馈草稿局部状态抽为 `useElicitationArtifactVersionRecovery.ts`/`usePermissionFeedbackDrafts.ts`（纯状态迁移、行为等价，组件由 862 行降至 ≤800 有效行），并在 `architecture-policy.yaml` 登记 `ticket-03-interaction-local-state-hooks`。
  - 桌面 E2E（pending 单用例 `conversation-session-plan-review-gate-artifact-version.test.ts` + case-local 合成 fixture/manifest，离线回放、隔离 HOME）：run `desktop-e2e-20261221072249191-p68292-f4b42a49b26c6315`，exit 0，1 passing（用例 5575ms，summary 115435ms，Node v24.14.0）。断言：挂起期间修改磁盘产物后首次点击 `approveContinue` 显示「待审阅内容已变化/重新审阅」提示且主请求数不变、动作按钮仍在；再次点击后主请求含 v1 tool_call_id 与 `Plan artifacts changed after review`；新版 V2 卡片批准继续后 `planEnabled=true`，主请求含 v2 tool_call_id、V2 正文与 `User approved the spec review`，最终空闲收口。`e2e:fixture:check --spec ...` passed（仅预期 marker warning）。
  - 复跑复核（hooks 抽取后重建 renderer）：此前运行受本机 Electron 子进程崩溃（Host/GPU/agent 以 code 0 或 4294930435、GPU exitCode 34 退出）与 `ERR_INSUFFICIENT_RESOURCES` 阻塞，定位为泄漏的 `claude-mem` worker daemon（`bun.exe`，私有提交约 26.9GB，空闲提交仅约 5.3GB/79.5GB）。重启该 daemon 后（空闲提交恢复至约 23.3GB）复跑通过：run `desktop-e2e-20261221091022106-p46528-e950c9f93e46c55e`，exit 0，1 passing（用例 10101ms，summary 54442ms，passRate 100%，无重试）；capture 5 条（enter / spec-exit-v1 / spec-exit-v2 / final / title）全 `complete/200`，desktop 日志无子进程崩溃。
  - 手机远控双端 pending 用例：新增 `conversation-session/remote/mobile/manual-review/pending/conversation-session-plan-review-gate-dual-end.test.ts` 与 case-local 合成 fixture/manifest，并在 `web-remote-control-auth-gate-fixture.ts` 登记 loopback relay + Vite 手机 Web 夹具（与 AskUserQuestion 双端同一路径）。覆盖桌面与手机展开同一 Spec 卡片、两端各自收起并保留独立草稿、手机批准继续后双端清除、Plan 保持与主请求带 `User approved the spec review`。重启 daemon 后复跑通过：run `desktop-e2e-20261221091154519-p71600-54b2d71f6cad1c30`，exit 0，1 passing（用例 26852ms，summary 88835ms，passRate 100%，flaky 0，无重试）；capture 4 条（enter / spec-exit / final / title）全 `complete/200`，agent 记录 `tool.permission.resolved=1`、`turn.completed=1`，desktop 日志无子进程崩溃（仅准备期一条 `fault.subscribe.sessionNotFound` warn，未影响断言）。此前 `desktop-e2e-20261221073155787-p69004-69d62cfc2d48ed30` 等运行时失败于 `shared-local-tasks` 30s 存储启动超时 / GPU 崩溃 / Host 退出，重启 daemon 后不再复现。用例保留在 `manual-review/pending`，待人工评审转正。
  - 工程门禁（Node 24.14.0）：`pnpm typecheck` exit 0、`pnpm lint` 0 errors / 522 warnings（既有基线，本次改动文件 0 诊断）、`pnpm architecture:check --changed` 0 violations、`pnpm --filter @zcode/desktop typecheck:e2e` exit 0、两个新 spec 的 `e2e:fixture:check` passed、`pnpm test:engineering packages/desktop/test/webRemoteControlAuthGateFixture.test.ts` 20/20 passed、改动文件 `oxfmt --check` 与 `git diff --check` 通过。
- 2026-12-21 转正（两条 Ticket 03 pending 用例）：
  - `e2e:promote --reviewed --apply` 将 `conversation-session-plan-review-gate-artifact-version.test.ts` 与 `conversation-session/remote/mobile/conversation-session-plan-review-gate-dual-end.test.ts` 从 `manual-review/pending` 移入正式目录。首次 apply 被 formal admission 以 `REQUEST_LEDGER_METADATA_MISMATCH` 拒绝并回滚：两条 case manifest 的标题旁路 `syntheticReason`（`避免依赖`）与 provider fixture（`避免回退`）不一致，已将 manifest 对齐 fixture 后重跑通过。formal admission audit：563→564 admitted，0 rejected，manual review inventory 89 pending。
  - 转正后验证（Node 24.14.0，`ZCODE_E2E_SKIP_BUILD=1`、`ZCODE_E2E_SKIP_AGENT_BUILD=1`，清除 `ELECTRON_RUN_AS_NODE`）：
    - `e2e:fixture:check`：两条正式 spec 均 passed（仅预期 marker warning）。
    - case-local replay（`E2E_PROVIDER_REPLAY_FIXTURE_PATH=packages/desktop/test/e2e/fixtures/upstream/common.json,packages/desktop/test/e2e/fixtures/upstream/conversation-session/<case>.json` + `wdio run wdio.conf.ts --spec ...`）：artifact-version run `desktop-e2e-20261221-094234-307` exit 0，1 passing（18.2s）；dual-end run `desktop-e2e-20261221-094342-142` exit 0，1 passing（32.7s）。
    - default replay（不设 `E2E_PROVIDER_REPLAY_FIXTURE_PATH`）：artifact-version run `desktop-e2e-20261221-094501-671` exit 0，1 passing（18.3s）；dual-end run `desktop-e2e-20261221-094605-396` exit 0，1 passing（37.1s）。
  - 两条用例已移出 `manual-review/pending`；未做 Docker 准入与实体手机验证。
