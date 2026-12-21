# Plan Mode Approval Boundary

## 背景

Plan mode 的 `ExitPlanMode` 是计划审阅边界：模型提交计划后，必须等待用户明确批准，才能退出 `plan` 并继续实施。

## 语义

- `EnterPlanMode` 可以无确认进入只读计划态；会话运行时偏好 `planAutoEnterEnabled` 默认 `true`。关闭后权限层拒绝 `EnterPlanMode`（`mode.plan.autoEnterDisabled`，说明自动进入已关闭、需用户手动开启 Plan），工具仍保留在 `tools` 列表中，不因状态动态增删工具。
- `ExitPlanMode` 在 `plan` 模式下始终需要用户确认，包括从 `yolo` 进入 plan 的场景。
- 用户批准 `ExitPlanMode` 后，runtime 才恢复到进入 plan 前的模式，并允许后续编辑。
- 用户拒绝 `ExitPlanMode` 且没有填写修改意见时，当前 turn 必须结束，session 保持 `plan` 模式，等待用户继续输入修改意见。
- 用户在 `ExitPlanMode` 审批里填写修改意见时，runtime 保持 `plan` 模式，并把反馈持久化为一条真实、普通的 `user` message；`ExitPlanMode` 的工具结果只返回一条桥接说明，告诉模型用户反馈会跟随在下一条用户消息中。这样 UI / resume / provider-visible history 都把这段反馈当成用户新 query，而不是吞进工具结果，也不是展示成 turn steer 引导消息。

## Review Gate 阶段出口（Stage × Action）

`ExitPlanMode` 在保持旧入参兼容（缺省 `stage="plan"`，批准即退出 Plan）的前提下新增可选 `stage`（`plan` / `spec` / `tickets`）与 `artifacts`（规划产物文件路径数组）。`artifacts` 逐个按 Plan 专用写入白名单规则校验（固定目录、`planArtifactDirectories`、会话 Gen UI 目录、realpath 包含与扩展名限制）；非法、越界、不可读或目录路径在审批前直接返回工具错误。

审阅载荷在 V4 pending interaction 的 plan approval payload 上附加可选 `reviewGate = { stage, view, artifacts: [{ path, contentHash }] }`（`stage="tickets"` 时 `view="task_graph"`，其余 `view="document"`），旧 UI 忽略该字段仍可工作。`artifactVersion` 由计划正文与各产物内容哈希（通过归一化入参中的 `reviewGate.artifacts[].contentHash`）共同计算，复用 #02 的 `expectedArtifactVersion` 审批前复验；审批前产物内容变化会以 `fault.interaction.artifactChanged` 拒绝旧批准，handler 执行前也会再次核对哈希，要求重新提交审阅。

用户决议动作 `reviewAction` 缺省等同旧的批准/拒绝语义；`refine` 与反馈文本仍走 `deny + reasonSource: "plan_approval_feedback"` 升级为真实 user message：

| stage | action | 是否退出 Plan | 行为 |
| --- | --- | --- | --- |
| `plan` | 旧批准 / `approveImplement` | 是 | 恢复进入 Plan 前的底层模式并允许实施 |
| `plan` | `saveOnly` | 否 | 仅保存计划，保持 Plan 态；本轮工具结果后停止继续实施 |
| `plan` | `refine`（拒绝/意见） | 否 | 保持 Plan，将用户意见作为新 user message 反馈模型 |
| `spec` | `approveContinue` | 否 | 保持 Plan，工具结果要求模型继续产出 Tickets 并以 `stage="tickets"` 再次提交 |
| `spec` | `approveImplement` / 旧批准 | 是 | 批准 Spec 并直接实施，恢复底层模式 |
| `spec` | `saveOnly` | 否 | 仅保存，保持 Plan 态并结束本轮不实施 |
| `spec` | `refine` | 否 | 保持 Plan，反馈意见退回修改 |
| `tickets` | `approveImplement` / 旧批准 | 是 | 按 Tickets 依赖开始实施，恢复底层模式 |
| `tickets` | `saveOnly` | 否 | 仅保存，保持 Plan 态并结束本轮不实施 |
| `tickets` | `refine` | 否 | 保持 Plan，反馈意见退回修改 |

只有 `approveImplement`（以及缺省 `reviewAction` 的旧批准）会退出 Plan；其余动作绝不授予源码写入权限。审批结果只携带产物版本、决议动作、意见与交互 ID，不直接启动实施任务。

## 会话默认权限模式与规划节奏

- `defaultPermissionMode`（Settings → 行为与工具；`build` / `guarded` / `yolo`，默认 `build`）用于新会话初始权限模式：Host 经 runtime preferences 下发给 CLI，创建新会话且请求未显式指定 `mode` 时写入 runtimeConfig `mode`；请求显式携带 mode 或恢复已有会话时不被覆盖，既有会话保持自身权限。renderer 新建草稿在无 Recent 记录时以该设置初始化权限。
- `planReviewRhythm`（`adaptive` / `single-stage` / `two-stage`，默认 `adaptive`）在会话物化时读取并进入 runtimeConfig；只影响 Plan 轮内提醒的阶段指导，不改变工具列表、权限或静态请求前缀。`adaptive` 保持轻重任务自适应；`single-stage` 要求统一 `ExitPlanMode` 的 `stage="plan"` 单段审阅；`two-stage` 要求先 `stage="spec"`、批准后 `stage="tickets"` 的两段审阅。

## 规划 Skill 的审阅闸门桥接

Skill frontmatter 可显式声明 `review_gate: plan | spec | tickets`（去空白并忽略大小写；非法值忽略）。该键进入安全 frontmatter 集合，不阻止技能自动加载，也不改变技能正文。`Skill` 工具加载带该声明的技能时，仅在本次工具结果 `<skill_content>` 末尾追加一段桥接提示 `Plan review gate (stage="<stage>")`：要求模型把可审阅的规划产出写入允许的规划产物目录并以 `ExitPlanMode` 的对应 `stage` 与 `artifacts` 提交确认，禁止直接改业务源码；非 Plan 态先调用 `EnterPlanMode`，不可用时请用户手动切换 Plan；只有明确批准实施才退出 Plan，Refine 与仅保存保持 Plan。桥接只扩展该次 Skill 工具结果，不修改静态 `system`、`tools` 或请求前缀。

## 工具权限：Plan 闸门加原模式

Plan 只在进入前的模式（下称原模式）之上收紧，不新增放行。判定顺序：

```text
Plan 切换工具（EnterPlanMode / ExitPlanMode）   （各自的既有规则）
  → 需要用户交互的工具（AskUserQuestion 等）    → 询问
  → guarded 危险命令单次确认（未开 Plan 时）
  → alwaysAsk 工具                              → 询问；会话内授权、本会话发起的 workflow 修订放行
  → disallowedTools / 项目 deny / 项目 ask       （顺序不变，优先于 Plan）
  → ReplyToChannel 预批                         （只匹配原会话回复）
  → Plan 闸门
      只读、非 destructive、免审批              → 放行（原模式同样放行）
      声明 allowedInPlanMode 的会话控制工具     → 放行（不变）
      文件写入类工具且全部目标在白名单根内     → 不拦，交回原模式判定（见下节）
      只读但需审批（WebFetch、readOnlyHint MCP）→ 不拦，交给原模式
      非只读、非 destructive 的 MCP
          原模式 yolo / guarded                 → 不拦，交给原模式
          其他原模式                            → 询问，单次确认
      其他非只读工具、destructive MCP           → 拒绝 mode.plan.nonReadOnly
  → guarded 的危险命令单次确认                  （闸门没拒绝且命中危险命令规则时，与单独 guarded 一致）
  → 原模式判定（yolo/guarded 放行；build/edit 走 allow 规则、预批 URL、模式默认策略）
```

- 开启 Plan 时，guarded 的危险命令单次确认排在 Plan 闸门之后：审批不能解除 Plan 的拒绝，闸门放过的
  工具命中危险命令规则时仍要单次确认。当前危险命令规则只匹配 Bash 写命令，它们会先被闸门拒绝。
- 排在 Plan 闸门之前的分支不受 Plan 约束：alwaysAsk 工具的会话内授权，以及项目 ask 规则的询问
  （同意或 PreToolUse Hook 放行后即执行）。因此 guarded + Plan 下，命中项目 ask 规则的危险命令
  走普通询问而不是单次确认。这两处是既有顺序，未在本次调整。
- 旧会话的 `mode=plan` 没有记录原模式，原模式按 build 判定。
- MCP 身份由工具权限声明 `permission.permission === "mcp"` 识别，不靠 `mcp__` 名称前缀推断。
- `readOnlyHint` 由 MCP server 自报，只用于让工具通过 Plan 闸门，不能直接放行；
  build/edit 下仍按 MCP 默认策略询问，除非命中 allow 规则。
- 非只读 MCP 在 Plan 下的询问排在 allow 规则之前：项目 allow 规则与 `allowedTools`
  不能跳过它。询问只提供单次允许与拒绝，不提供"始终允许"和"完全访问"：
  在 Plan 下记住的规则不会生效，提供这些选项会让用户以为已经授权。
  PreToolUse 与 PermissionRequest Hook 仍可按既有规则应答这次询问。
- 显式 `destructiveHint: true` 的 MCP 与其他非只读工具在 Plan 下拒绝，原模式为 yolo 也一样。
- `Agent` 与 `SendMessage` 都声明为只读，按上表通过 Plan 闸门（项目 deny / ask 规则仍在闸门之前生效）：
  子代理的工具由子会话自己的权限模式判定。
  新开与恢复已结束的子代理用同一规则、按父会话当前状态计算子会话模式（见 CLI `07-subagent.md`
  「子会话权限模式」），profile 未声明 `permissionMode` 时父会话在 Plan，子会话也在 Plan；
  给运行中的子代理发消息只投递消息，不改变它启动时的模式。
- 不改变 MCP 工具注册、模型可见 schema、输出预算、timeout、取消、日志或 UI 权限展示协议。

## Plan 专用非源码产物写入

Plan 态不新增工具，也不跨模式增删 `tools` 列表；只对现有文件写入类工具（`Write`、`Edit`、`MultiEdit`、`ApplyPatch`）按目标路径放行规划产物：

- 逐个目标路径（`ApplyPatch` 包括每个 section 与 move 目标）必须全部落在白名单根内才通过 Plan 闸门；任一目标越界整体保持 `mode.plan.nonReadOnly` 拒绝。
- 通过闸门只是“不拦”，仍交回原模式判定：`build`/`guarded` 按原有副作用规则询问或放行，`edit` 按文件编辑模式放行，`yolo` 按 yolo 放行。不会直接 allow 而跳过底层审批。
- 白名单根：
  - 工作区内的 `.zcode/plans/`、`docs/issues/`、`.scratch/`；
  - 会话运行时偏好 `planArtifactDirectories` 中的工作区相对目录；绝对路径、含 `..` 段、解析后落在工作区外、经符号链接/联接点指向工作区外、或等于工作区根本身的条目均被忽略；
  - 会话 Gen UI 输出目录（`resolveGenUiOutputDirectory`，可能在工作区外）。
- 防越权：目标路径先按 `workingDirectory` 规范化相对/绝对路径并拒绝 `..` 逃逸（最终落点必须在白名单根内）；对目标及其最近已存在的祖先做 `realpath`（悬空符号链接或解析失败一律拒绝），最终真实路径必须仍在白名单根的 `realpath` 内，覆盖符号链接与 Windows 联接点。白名单根自身若经链接指向工作区外也不能作为工作区白名单根。
- 扩展名：规划白名单根只允许 `.md`、`.markdown`、`.txt`、`.json`、`.yaml`、`.yml`；Gen UI 输出目录额外允许 `.html`、`.css`、`.svg`、`.png`、`.jpg`、`.jpeg`、`.webp`。其他扩展名、无扩展名文件与已有目录均拒绝。
- 不放宽范围：Bash/Shell、MCP（继续按既有 Plan 规则）、子代理派发的写入（`runtimeScope=subagent` 不进入白名单）一律不因白名单放宽；仓库没有内置生图工具，不新增。

### SendMessage 修复原因（2026-11-09）

`SendMessage` 原来声明为非只读，在 Plan 下被 `mode.plan.nonReadOnly` 拒绝，而 `Agent` 声明为只读、可以放行。
子代理结束后报告为空时，父会话在 Plan 下无法唤醒它补发报告，只能新开子代理重做（ZCT-2119028473032097792）。
对已结束的子代理，恢复与新开用同一规则计算子会话模式，这条路径不比 `Agent` 更宽。对运行中的子代理，Plan
变宽了：父会话可以在 Plan 下给它发新指令，它仍按启动时的模式执行（例如启动时为 yolo，就免审批执行）。
这是已接受的行为变化。

### 修复原因（2026-10-31）

原实现在 Plan 下用一套独立判定替换原模式：只读工具与非 destructive MCP 直接放行，不看
`needsApproval`。因此 Plan 反而比 build 宽：任意 URL 的 WebFetch、未声明 annotations 的
MCP 写工具、宿主 `node_repl` 的 `js`（可执行本机 Node 代码）在 build 下需要审批，在 Plan
下直接执行。`EnterPlanMode` 无需确认，模型被提示注入后可以先进入 Plan 再调用这些工具。
现在 Plan 闸门只负责拦截，放行只来自原模式；非只读工具与 destructive MCP 仍直接拒绝。

## 交互实现

`ExitPlanMode` 仍然是模型调用的工具，runtime 仍然通过 permission broker 创建审批边界。为了让用户在审批弹窗里直接输入修改意见，`ExitPlanMode` 的 broker 实现复用 `AskUserQuestion` 的 `interaction/requestUserInput` 通道，而不是展示普通 `interaction/requestPermission`。

- `approve` 映射为 permission `allow`；携带 `reviewAction` 时原样映射到 broker 结果（`approveImplement` 批准退出、`approveContinue` / `saveOnly` 批准但保持 Plan、`refine` 走反馈拒绝），并拒绝该 stage 不支持的 action。
- 关闭弹窗映射为 permission `deny`，且不携带反馈，保持停止当前 turn 的旧行为。
- 自定义输入映射为 permission `deny + reason`，并带上 `reasonSource: "plan_approval_feedback"`，用于表达“需要修改计划”；runtime 只能依赖这个显式 source 解释为“用户要求修改计划”，不能把 hook、project rule、broker 里其他 `deny + reason` 当成反馈。
- runtime 收到 `reasonSource: "plan_approval_feedback"` 后，先为 `ExitPlanMode` 注入 tool result 以闭合 provider 的 tool-use 协议，再通过带 `source: "plan_approval_feedback"` 的 active-turn pending input 路径把自定义输入写入真实用户消息历史。这个顺序保证 provider-visible history 是 `assistant tool_use` → `tool_result` → `user feedback`，同时复用 `persistUserPrompt`，让下次 resume 能看到这条反馈。UI 把缺省来源的 active-turn steer 渲染成 guided/steer 消息，计划审批反馈必须渲染为普通用户气泡。
- 普通 `AskUserQuestion` 不套用这条规则：它的回答仍然是工具调用结果，只有 `ExitPlanMode` 审批反馈会升级成新的用户消息。
- 投影层把 `ExitPlanMode` 的 pending permission 映射为 pending elicitation，并过滤对应的 `permission.requested` 实时事件，避免 UI 同时出现普通权限弹窗和可输入弹窗。

## 修复原因

之前拒绝 `ExitPlanMode` 会被包装成普通工具失败并继续喂给模型。模型收到失败结果后可能在同一 turn 内自行重新思考、重新提交另一版计划，用户还没输入修改意见就看到新的确认弹窗。现在无反馈的 `ExitPlanMode` 拒绝结果会携带 turn control，runtime 提交拒绝记录后立即停止本轮，避免计划审阅阶段自循环。

带反馈的拒绝不能停止本轮，但也不能把用户原话藏在 tool result 里。原因是这段内容来自用户主动输入，语义上等同下一条 query；如果只写入 tool result，UI 不会出现用户气泡，session resume 也无法按真实用户消息恢复审阅轨迹。因此这条路径必须复用真实用户消息持久化链路。
