# Issue tracker：本地 Markdown

项目 Issue 使用本地 Markdown 文件。用户已明确要求不在远端仓库创建 Issue；只有后续明确要求线上发布时才改变该次操作的目标。Git remote 仅表示代码仓库位置，不能用它推断 Issue 发布位置。

## 约定与状态

- 已存在于 `docs/` 的完整 spec 可以直接作为本地 Issue，保留原路径，不复制第二份正文。
- 新的正式独立 Issue 放在 `docs/issues/<feature-slug>/<NN>-<slug>.md`，每个任务一个文件；同一功能从 `01` 顺序编号，绝不要写成一个 combined tickets file。已有 spec 的实现子任务链接到该 spec。
- 临时探索或 wayfinding 批次也可存放在 `.scratch/<feature-slug>/`（如 `.scratch/<feature-slug>/spec.md` 与 `.scratch/<feature-slug>/issues/<NN>-<slug>.md`）。
- 文件标题下使用 `Status:` 行记录状态。可直接实施的 spec 使用 `Status: ready-for-agent`，其余分诊状态沿用 `needs-triage`、`needs-info`、`ready-for-human`、`wontfix`（见 `triage-labels.md`）；任务开始和完成时分别更新为 `in-progress`、`done`。
- 关联和依赖使用本地 Markdown 链接；讨论记录按需追加到文件末尾的 `## Comments`，无需将当前会话全文复制入库。

## 技能操作映射

- “publish to the issue tracker”：写入或更新本地 Issue 文件（`docs/issues/<feature-slug>/` 或 `.scratch/<feature-slug>/`，必要时创建目录），应用对应 `Status:`，返回文件链接。
- “fetch the relevant ticket”：读取用户给出的文件或本地 Issue 编号对应的 Markdown。
- “apply ready-for-agent label”：写入 `Status: ready-for-agent`，不创建远端标签。
- Issue 工作流不调用 GitHub/GitLab 的创建或更新接口。MR 工作流继续遵守项目已有 MR 规则，两者相互独立。

## 当前 Issue

- [桌面本地消息 TTFT 分阶段遥测](../monitoring/ttft-stage-telemetry.md)
- [Web 远控接入 Relay V2：手机登录后连接桌面](../issues/web-remote-control-relay-v2/01-relay-v2-login-pairing.md)
- [数据同步：把本机配置推送到远端设备](../remote/data-sync.md)
  - 实施票 [01](../issues/data-sync/01-harden-user-config-writers.md)～[16](../issues/data-sync/16-migration-entry.md)，编号按依赖先后排列；01、02、03 可立即开始，04 是首条 Tracer（依赖 01、03），其余每张票写明其阻塞项
  - 后续修订 [19](../issues/data-sync/19-scope-menu-project-submenu.md)：Scope 菜单的项目收进各设备的子菜单
  - 后续修订 [20](../issues/data-sync/20-builtin-subagent-model-overrides.md)：子智能体分类推送内置智能体的模型覆盖
- [远程连接（SSH / WSL / Docker）交互与视觉体验优化](../issues/remote-connection-ux/01-remote-connection-ux-optimization.md)
  - 实施票 [02](../issues/remote-connection-ux/02-connection-log-and-error-contract.md)～[14](../issues/remote-connection-ux/14-visual-polish-and-accessibility.md)，编号按依赖先后排列，每张票写明其阻塞项
- [3.16.2 远程（SSH）会话卡顿：根因与优化方案](../issues/remote-performance-3-16/01-remote-session-lag-analysis.md)
- [3.16.2 Source Server 启动阶段失败：工单分诊与修复记录](../issues/remote-startup-failures-3-16/01-source-server-startup-failure-triage.md)
  - 已修复 [02](../issues/remote-startup-failures-3-16/02-service-registration-failure-fallback.md)、[03](../issues/remote-startup-failures-3-16/03-corrupted-release-recovery.md)（损坏 release 可由「重新安装远端服务」修复，损坏来源仍未知）、[07](../issues/remote-startup-failures-3-16/07-damaged-release-without-integrity-record.md)（4.0.0：完整性记录也损坏时重装仍冲突）；未决项 [04](../issues/remote-startup-failures-3-16/04-shared-home-across-hosts.md)～[06](../issues/remote-startup-failures-3-16/06-legacy-lock-pid-reuse-after-upgrade.md)：需要产品决定或用户补充材料
- [3.16.2 远程连接工单分诊（2026-10-22 批次）](../issues/remote-tickets-3-16-2-1022/01-ticket-triage.md)
  - 已修复 [02](../issues/remote-tickets-3-16-2-1022/02-startup-reconnect-cancel-hangs-ssh-flight.md)、[03](../issues/remote-tickets-3-16-2-1022/03-install-confirm-drops-ssh-password.md)；未决项 [04](../issues/remote-tickets-3-16-2-1022/04-wsl-stale-failure-handoff-and-profile-split.md)～[09](../issues/remote-tickets-3-16-2-1022/09-remote-devices-settings-typography.md)：需要产品/设计决定或用户补充材料
- [在设备卡上停止和重启远端服务](../issues/remote-daemon-lifecycle/01-stop-restart-remote-service.md)：CLI `stop --wait` / 整棵进程树 `restart`、Host 生命周期操作 flight 与设备卡「更多」菜单入口
  - 实施票 [02](../issues/remote-daemon-lifecycle/02-prefactor-stop-wait-and-lifecycle-flight.md)～[05](../issues/remote-daemon-lifecycle/05-confirm-running-tasks-and-impact.md)：02 预备重构可立即开始；03 停止依赖 02；04 重启依赖 02、03；05 确认弹窗依赖 03、04
  - 后续 [06](../issues/remote-daemon-lifecycle/06-online-error-shown-as-failed.md)：生命周期操作失败但连接仍在时显示“连接失败”（needs-triage）
- [桌面文档工具预装：LibreOffice](../issues/document-tool-preinstall/01-libreoffice-preinstall.md)：独立常驻的预装工具进程、帮助菜单“预装工具”对话框（工具卡片方案）、统一调用脚本与系统版本回退（in-progress）；2026-10-29 起实施细节迁至下方通用规格
  - 实施票 [02](../issues/document-tool-preinstall/02-install-contract-and-agent-env.md)～[12](../issues/document-tool-preinstall/12-other-platform-verification.md)，按依赖先后编号：02 可立即开始；03、07、09 依赖 02，三条线可并行；11 依赖 05、06、08、09；12 为其他平台的人工验证（ready-for-human），不阻塞开发阶段
- [预装工具（通用）](../preinstalled-tools/README.md)：预装链路通用化，预装 Python、qpdf、Pandoc、Poppler、LibreOffice；固定入口目录、每个工具的“Agent 使用预装版本”开关（ready-for-agent）
  - 工具规格：[Python](../preinstalled-tools/python.md)、[LibreOffice](../preinstalled-tools/libreoffice.md)、[Poppler](../preinstalled-tools/poppler.md)、[Pandoc](../preinstalled-tools/pandoc.md)、[qpdf](../preinstalled-tools/qpdf.md)
  - 待办 [01 法务确认](../issues/preinstalled-tools/01-license-review.md)（needs-info）：资源进入正式 catalog 前必须完成
  - 实施票 [02](../issues/preinstalled-tools/02-agent-bin-entry-libreoffice.md)～[14](../issues/preinstalled-tools/14-release-cdn-and-catalog.md)：02 可立即开始；03 依赖 02；04、05、06、07 依赖 03，可并行；08 只依赖 02；09、10 依赖 06 和 07；11 依赖 10；12 依赖 04、05、08、09、11；13（ready-for-human）依赖 12；14（ready-for-human）依赖 01 和 12
  - 后续 [15 Python 资源裁剪](../issues/preinstalled-tools/15-python-resource-trim.md)（done）：删除 site-packages 的 `tests` 目录、只编译 0 级字节码，缩短 Windows 首次解包时间
  - 后续 [16 Windows 资源签名](../issues/preinstalled-tools/16-windows-resource-signing.md)（needs-info）：用 App 证书给 Python、qpdf、Poppler 中没有签名的 PE 文件签名，应对 SAC；LibreOffice、Pandoc 不签
- 文档插件已有缺陷（梳理预装依赖时发现，均为 needs-triage）：[01](../issues/document-plugin-defects/01-missing-html2pdf-script.md)～[06](../issues/document-plugin-defects/06-glyph-check-false-ok.md)
- [官方插件首次 seed 同步阻塞 CLI 事件循环](../issues/official-plugin-seed/01-sync-seed-blocks-cli-event-loop.md)：Windows 冷 HOME 首条消息等待 8–15 s（needs-triage）
- [归档页「删除全部」每条都冷恢复 session](../issues/agent-cold-start-performance/02-archived-bulk-delete-cold-resume.md)：删除 25 条约 50–75 s（needs-triage）
- [签名修复只改本次请求副本，之后的请求可能每次先失败一次](../issues/reasoning-signature-repair/01-request-local-repair-repeats.md)：修复成功后在 assistant 上记标记，之后的请求不再发送已去掉的块（done）
- [断流恢复后冷恢复比 live 多回放一轮服务端工具](../issues/stream-recovery-provider-round/01-cold-resume-replays-dropped-provider-round.md)：已有本地工具提交时的恢复路径，live 与冷恢复请求不同（needs-triage）
- MCP 与设置页存量问题（2026-10-26 动态 MCP 分支评审发现，发布基线已存在，暂不修复）：[01](../issues/mcp-settings-legacy/01-settings-scope-reset-on-mount.md)～[07](../issues/mcp-settings-legacy/07-elicitation-wait-counts-toward-tool-timeout.md)；[08](../issues/mcp-settings-legacy/08-oauth-isolation-e2e-counts-draft-session-connection.md)（2026-10-27 回归 MO01 时发现）
- subagent 运行时配置存量问题（同上）：[01](../issues/subagent-runtime-config-legacy/01-host-snapshot-drops-additional-directories.md)、[02](../issues/subagent-runtime-config-legacy/02-standalone-server-unused-watcher.md)
- 草稿预热存量问题（2026-10-27 编写 MCPW09 时发现，发布基线已存在，暂不修复）：[01](../issues/draft-session-prewarm-legacy/01-same-workspace-draft-send-fails-while-prewarm-retires.md)
- 工具执行器存量问题（2026-10-30 评审 MCP 执行器晚到解析时发现，发布基线已存在，暂不修复）：[01](../issues/tool-executor-legacy/01-schedule-drops-off-peak-turn.md)、[02](../issues/tool-executor-legacy/02-executor-does-not-enforce-turn-visibility.md)
- 桌面 E2E 隔离（2026-11-04 排查 Native E2E 偶发失败时发现，早于动态 MCP 分支，暂不修复）：[01 E2E home 位于仓库内](../issues/desktop-e2e-isolation/01-e2e-home-inside-repository.md)；[02 URL Source Server 在 Windows 原生运行，远端 cwd 变成 `C:\C:\...`](../issues/desktop-e2e-isolation/02-url-source-server-native-windows.md)（2026-11-11 Windows CI VP17 失败时发现）
- Host 文件监听存量问题（同上）：[01 同步 fs.watch 卡住全部 RPC](../issues/host-file-watcher-legacy/01-sync-fs-watch-blocks-host-rpc.md)
- MCP 配置热更新（2026-11-05 复验 MCPW09 时发现，暂不修复）：[01 启动连接未结束时配置变更排队](../issues/mcp-hot-reload/01-config-change-waits-for-startup-batch.md)
- 配置合并存量问题（2026-11-11 skill 实时目录评审时发现，只修了 skill/命令开关，其余暂不修复）：[01 高优先级层整体替换低优先级层的嵌套字段](../issues/config-merge-legacy/01-nested-fields-replaced-by-higher-layer.md)
- 插件 UI 页生命周期（2026-11-13 修复市场开关作用域时发现，发布基线已存在）：[01 后台页被禁用撤销后，重新启用再打开仍停在错误态](../issues/plugin-ui-page-lifecycle/01-disabled-page-stays-error-after-reenable.md)（needs-triage）
- 静默提醒条目时间（2026-11-15 改为按时间计时时发现，暂不修复）：[01 带工具调用的响应，冷恢复后条目时间比 live 晚](../issues/silent-reminder-entry-time/01-tool-call-response-time-after-cold-resume.md)（needs-triage）
- mac conversation E2E 分诊发现的疑似产品问题（2026-11-17）：[01 ToolSearch 禁用工具被重新声明](../issues/mac-e2e-1116/01-toolsearch-disallowed-tool-redeclared.md)（wontfix：设计如此）、[02 从设置页再开插件商店被关闭](../issues/mac-e2e-1116/02-plugin-store-reopen-from-settings-closes.md)（needs-triage）、[03 Bot 群聊串轮](../issues/mac-e2e-1116/03-bot-group-streaming-card-not-reset.md)（done：根因是 `turn.started` 被 strict schema 丢弃，已修）
- 会话工具的模型引用（2026-11-24 修复 App 位置 `CreateSession` 选不了档位时发现，CLI 位置暂不修复）：[01 独立 CLI 位置的 CreateSession 不支持选择推理档位](../issues/session-control-model-reference/01-cli-create-session-reasoning-level.md)（needs-triage）
- [多模型协同、跨应用画笔 × CUA 编排、Worktree 分开合并与可回收阻塞交互](../issues/multimodal-ink-cua-orchestration/01-multimodal-ink-cua-and-collapsible-interactions.md)（ready-for-agent）：四类模型（Main / Worker / Decider / Dream）分工、动态子代理自测/复验与 1 跳纠偏、Host 受管按需 Worktree 隔离与验收合并最小闭环（方案 A）、活画面画笔 3 并发局部看图预提取与可插拔 ASR 语音、Windows 无焦点可视化与 3 分钟热保活、原生通用 Review Gate / 阻塞弹窗可回收胶囊与只读核对旁路、个性化学习单一开关与原生提示词适配
  - 实施票 [02](../issues/multimodal-ink-cua-orchestration/02-collapsible-blocking-interactions-and-readonly-verify.md)～[12](../issues/multimodal-ink-cua-orchestration/12-windows-hardware-vm-and-benchmark-acceptance.md)，按依赖先后编号：02、04、07 可立即并行开始；03 依赖 02；05 依赖 04；05b（[双模式治理重构与 T1–T5 调优收口](../issues/multimodal-ink-cua-orchestration/05b-dual-mode-governance-and-tuning.md)，done）在 02–05 基础上收口为 `Native`/`Intent` 双模式、独立实验目录、Antigravity 权限兼容与并发审批排队；05c（[方案非阻塞突显展示重构、移除规划文档目录与浮层细节打磨](../issues/multimodal-ink-cua-orchestration/05c-plan-presentation-and-overlay-polish.md)，done）依赖 05b，将方案展示与问答/授权浮层解耦；05d（[严格意图层 / 执行层物理分离、危险命令归回策略与派发浮层全本地化](../issues/multimodal-ink-cua-orchestration/05d-strict-intent-worker-gate-and-localization.md)，done）依赖 05c，收敛 `Intent` 为严格物理分层与本地化派发闸门；06（[Host 受管 Worker 按需 Worktree 隔离与验收合并最小闭环](../issues/multimodal-ink-cua-orchestration/06-host-managed-worktree-merge-and-selective-undo.md)，ready-for-agent，关联 [worker-optional-worktree-isolation.md](../specs/worker-optional-worktree-isolation.md)，含 Warm 槽位复用池（单仓 2 / 全机 LRU 4 / 空闲 7 天）与可选只读 Worker `read_only` 配套）基于 `main` 最新 Worker / Antigravity `zcode-host` 基线按方案 A 实施；08 依赖 04、07；09、10 依赖 05、07；11 依赖 10；12（ready-for-human）依赖 05d、06、08、09、11，不阻塞开发阶段
- [Browser Use AX Fast Path 与 Profile 切换](../../.scratch/browser-use-ax-fast-path/spec.md)：外部浏览器桥接端口、AX Fast Path 状态/动作/批量/弹窗中止、REPL 预加载与 Profile 切换（见 `.scratch/browser-use-ax-fast-path/issues/`）
- [Antigravity 独立运行时代理优先级、流式下载进度与全阶段主动取消](../issues/antigravity-login-proxy-cancel/01-proxy-streaming-download-and-cancellable-login.md)（done）：不复用 `.mirasim` 私有目录，打通 Zeno 设置 > 环境变量 > 系统代理（FlClash 等）全链路代理，重构 318 MB `agy` 流式下载与进度推送，支持登录全阶段主动取消（关联 [antigravity-zero-form-oauth.md](../specs/antigravity-zero-form-oauth.md)）
  - 后续缺陷 [02](../issues/antigravity-login-proxy-cancel/02-oauth-url-extraction-and-zcode-home-alignment.md)（done）：兼容 `agy` v1.6.3 缩进独立 OAuth URL 行输出，并修正 Host 侧 `zcodeHome` 误传 `resolveAppConfigDir()` 导致的 `v2/v2` 双层路径与 CLI 错位
- [Antigravity 子代理扫描与临时资源管理](../specs/antigravity-child-work-resource-management.md)（ready-for-agent）：child-work 扫描有界自适应退避、turn 级 transcript 临时内存预算、child finalize 缓冲释放；独立实施票 [01](../issues/antigravity-child-work-resource/01-adaptive-child-work-scan.md)、[02](../issues/antigravity-child-work-resource/02-transcript-memory-budget-and-release.md)，均无 blocker，不修改 Antigravity 程序或 ACP 协议
- [Intent 专属 Worker 分离、Antigravity 意图层派发与账号/运行时打磨](../specs/intent-worker-separation-and-antigravity-orchestration.md)（done）：
  - 实施票 [01](../issues/intent-worker-and-antigravity-polish/01-native-general-purpose-and-intent-worker-separation.md)（done）：`Native` 留原版 `general-purpose` / `Intent` 专属 `worker`（主会话执行降级版底盘 + 顶部动态身份提示词 `role`/`role_prompt` + 独立默认模型位 + 确认卡模型展示）
  - 实施票 [02](../issues/intent-worker-and-antigravity-polish/02-antigravity-intent-worker-dispatch-and-lru-reclaim.md)（done）：Antigravity 意图层经 `zcode-host` Eager MCP 派发原生 `worker`（含 `zcode_list_worker_models`、事件驱动自动唤醒、去重确认）+ 空闲 `agy.exe` LRU 回收（`maxWarmProcesses=3`, `idleTtlMs=30min`, 聚焦保活 1 个）
  - 实施票 [03](../issues/intent-worker-and-antigravity-polish/03-antigravity-quota-matrix-tier-and-runtime-upgrade.md)（done）：Antigravity 账号卡 `5h / 7d` 进度条配额矩阵、官方 `_meta.antigravity.tier` 套餐徽章、折叠模型列表（保留「刷新模型」）及运行时版本检测/一键流式升级与旧版本彻底清理
- [Intent 文档修改总卡、移除外部实验区与验收闭环](../specs/intent-doc-edit-gate-and-remove-experiments.md)（ready-for-agent）：
  - 实施票 [01](../issues/intent-doc-edit-gate/01-remove-experiments-and-migrate-plan-storage.md)（ready-for-agent）：彻底移除外部实验区（`.zcode/experiments/` 及右侧栏面板，保留 Gen UI 独立免审与纯文件 Shell 放行），并将 `ExitPlanMode` 临时计划存储外迁至 `<dataBaseDir>/.zcode/plans/<workspace-key>/` 根治仓库 Git 污染
  - 实施票 [02](../issues/intent-doc-edit-gate/02-intent-doc-edit-core-and-antigravity-bridge.md)（ready-for-agent，Blocked by 01）：落地纯文档精确白名单（`.md`/`.mdx`/`.txt`/`.mmd`/`.mermaid` + `workspaceRoot` realpath 锁死）、Core 本轮累加内存白名单 `intentApprovedDocPaths`、原生 `RequestDocEdit` 与 Core 直接物理删除、Antigravity `zcode-host` 静态工具 `zcode_request_doc_edit` 及 ACP 直通、V4 `docEdit` 协议与 `answer.content.approvedPaths` 部分勾选校验、未批先写硬拒绝分流与双引擎提示词/验收闭环收口
  - 实施票 [03](../issues/intent-doc-edit-gate/03-intent-doc-edit-permission-card-ui.md)（ready-for-agent，Blocked by 02）：落地 `IntentDocEditPermissionBlock` 文档修改总卡 UI（`why` + `?` 浮层 + 客观 `新建`/`修改`/红标 `删除` + 已有文件点击预览 + 逐项 `how` 折叠 + ≥2 项勾选部分批准 + 无 `allowTurn`）、`PermissionDialog` 限高接入与 10 套语言包全量本地化
  - 后续缺陷 [04](../issues/intent-doc-edit-gate/04-fix-doc-edit-timeout-and-abort-signal.md)（ready-for-agent）：修复原生 `RequestDocEdit` 写死 30s `ToolDeadline` 导致阅读总卡超时，以及 `runtime-tools.ts` 漏传 `abortSignal`/`toolCallId` 导致旧总卡僵死、模型重试重复弹卡与工具行脱节
- [项目记忆二级目录浏览、全类型分类筛选与直达按项目清理](../issues/claude-mem-browser-upgrade/01-project-drilldown-type-filter-and-clear.md)（ready-for-agent，关联 [claude-mem-only-memory.md](../specs/claude-mem-only-memory.md) §2.11）：修复 `ClaudeMemMemoryBrowser` 异步项目列表冻结 Bug 与 Worker `/api/projects` 条数归零，升级为「项目目录总览（含直达清理 + 二次确认）→ 项目明细（含提示词/摘要/发现/错误修复/变更/功能类型筛选与精确计数、按 `recordKind` 防撞 ID 安全删除）」二级浏览体验
- [原生图片生成（含 GPT-Image-2.6 GIF）、对话内联画廊与独立图片库](../specs/native-image-generation-and-gallery.md)（ready-for-agent）：
  - 实施票 [01](../issues/native-image-generation/01-protocol-settings-storage-and-openai-client.md)（ready-for-agent）：共享协议与设置 Schema、Host 唯一所有者 `IImageGenerationService`（OpenAI 兼容 Images API / Chat 双协议、客户端 `n=1` 并发多图、GPT-Image-2.6 GIF 透传与原字节防压平、两级可用性检测含测静态图/测 GIF、`{dataBaseDir}/.zcode/v2/generated-images/` + `index.sqlite` 与 2×2 Contact Sheet 合成）及远端 RPC 接线
  - 实施票 [02](../issues/native-image-generation/02-cli-tools-reverse-rpc-and-antigravity-bridge.md)（ready-for-agent，Blocked by 01）：CLI `ImageGenerationPort` 与 `interaction/imageGenerate` / `interaction/imageInspect` 反向 RPC、原生 `GenerateImage`（纯文本 Append-Only 元数据零视觉 Token 保护缓存）与 `InspectGeneratedImage`（按需拼图验图）、Intent 零弹窗免审与禁止 `save_to` 写工作区、Antigravity `zcode-host` 静态工具与 ACP 直通、双引擎静态前缀契约
  - 实施票 [03](../issues/native-image-generation/03-chat-inline-gallery-and-tombstone-ui.md)（ready-for-agent，Blocked by 02）：对话流原生 `GenerateImageToolCallBlock` / `InspectGeneratedImageToolCallBlock`（隐藏 JSON 框、比例骨架逐张浮现、1–4 图画廊与 GIF 循环播放、复用灯箱复制/保存/一键基于此图编辑、图片库删除后的同比例 Tombstone 占位卡）及 10 套语言包
  - 实施票 [04](../issues/native-image-generation/04-settings-image-generation-and-gallery-ui.md)（ready-for-agent，Blocked by 01）：设置页 `agentCapabilities` 独立「图片生成」分区（OpenAI 兼容配置、免费 `/models` 检测 + 实测静态图/GIF 动图探测、独立「图片库」按项目/格式筛选、多选批量删除、按项目一键清理、单删且全部强制 `AlertDialog` 二次确认）及 10 套语言包

## Wayfinding 操作

供 `/wayfinder` 使用。**map** 是一个文件，每个 ticket 对应一个 **child** 文件。

- **Map**: `.scratch/<effort>/map.md`（Notes / Decisions-so-far / Fog body）。
- **Child ticket**: `.scratch/<effort>/issues/NN-<slug>.md`，从 `01` 开始编号，body 中是问题。`Type:` 行记录 ticket 类型（`research`/`prototype`/`grilling`/`task`）；`Status:` 行记录 `claimed`/`resolved`。
- **Blocking**: 顶部附近的 `Blocked by: NN, NN` 行。当它列出的每个文件都是 `resolved` 时，ticket 即为 unblocked。
- **Frontier**: 扫描 `.scratch/<effort>/issues/` 中 open、unblocked 且 unclaimed 的文件；按编号第一个胜出。
- **Claim**: 在任何工作开始前设置 `Status: claimed` 并保存。
- **Resolve**: 把答案追加到 `## Answer` heading 下，设置 `Status: resolved`，然后向 `map.md` 中 map 的 Decisions-so-far 追加 context pointer（gist + link）。
