# 12 — Windows 真机、混合 DPI、虚拟机与资源/时延/费用基准人工验收

Status: ready-for-human

## Parent

[01 — 多模型协同、跨应用画笔 × CUA 编排、Worktree 分开合并与可回收阻塞交互](01-multimodal-ink-cua-and-collapsible-interactions.md)

## What to build

在真实 Windows 硬件（含混合 DPI 多屏与本地虚拟机如 VMware / VirtualBox 跑 Spark Streaming / Flume 实操场景）及真实远端 Decider / 视觉预提取 / 自定义 ASR 端点上，完成自动化单测与占位构建无法覆盖的全链路人工实机与性能基准验收（不阻塞前置开发票，作为发版前最终门禁）：

- **Windows 原生显示与输入接管真机验证**：实测 Per-Monitor 混合 DPI 跨屏坐标精度、原生透明层不激活/鼠标穿透/被窗口遮挡透明/`WDA_EXCLUDEFROMCAPTURE` 截屏排除（及不支持时抓帧前隐藏）、紧凑小窗与穿透标注互斥单显、单次 `Esc` 唯一消费顺序、物理鼠标移动与双 `Esc` 急停接管、开笔与 50 ms 本地 VAD 悬停待发点击。
- **虚拟机协作与 3 分钟热保活真机验证**：验证虚拟机内优先走 SSH 真后台、黑盒 GUI 与带桌面背景/系统时间证据图走受控物理输入；验证任务结束 0 ms 撤钩子、3 分钟热保活内再次操作零冷启动、超时/切离/内存触顶彻底退出驱动且末帧原图标注不重启驱动。
- **资源、时延与净费用实测报告**：使用同一设备与固定输入对比空闲、单页提问、多页预提取提交、CUA 接力与关闭后的进程数、内存峰值、GPU 纹理、钩子数、外发字节、模型调用次数与净 token 费用；记录冷/热路径 P50/P95 与失败率（对照首帧 15 ms、入口决策、直接纠偏 1–2 秒、本地查表 1 ms 目标及急停三阶段时间），输出预提取执行模型消耗与相对直发图片节省主模型 token 的费用明细。
- **真实外部服务降级实测**：实测非生成式远端 Decider 端点（如 OpenRouter `/api/v1/decisions`）、视觉预提取模型（如 `deepseek-flash` 关闭思考链）及未登录自定义 ASR 在正常、超时、限流与断网下的无损降级表现。

## Acceptance criteria

- [ ] 真实 Windows 混合 DPI 多屏与虚拟机场景下，坐标映射、穿透层遮挡、截屏排除、物理鼠标/双 `Esc` 急停、开笔/VAD 悬停、3 分钟热保活及末帧零重启标注全部实测通过并留存录屏/日志证据。
- [ ] 重复多轮单页/多页画笔与 CUA 接力后无常驻服务泄漏、无帧与 GPU 纹理持续累积；纯画笔新增 CUA 启动、输入租约与控制钩子严格为 0。
- [ ] 产出同设备冷/热路径 P50/P95 时延、资源对比与预提取净费用明细表（缺少可比计价时如实标注未知），并在父票或本票 `## Comments` 记录实测结论。
- [ ] 真实远端 Decider、视觉预提取与自定义 ASR 故障注入（断网/超时/不支持视觉）均按规格安全降级，无死锁、无静默改投其他端点、无破坏性误操作。

## Blocked by

- [03 — 原生通用审阅闸门（Review Gate）、Plan 专用非源码写入与提示词适配](03-native-review-gate-plan-allowlist-and-prompts.md)
- [06 — Host 受管并行 Worktree 隔离、逐个分开合并与独立撤销（含复杂冲突自动解决重点验证）](06-host-managed-worktree-merge-and-selective-undo.md)
- [08 — 跨页画笔结合习惯的局部看图并发预提取与 300 ms 全局单屏障提交](08-concurrent-page-pre-extraction-and-single-barrier-submit.md)
- [09 — Windows CUA 驱动接入、独占租约、3 分钟热保活与后台互斥单显（含双脑盲审与语音抢跑重点验证）](09-windows-cua-driver-exclusive-lease-keepalive-and-overlay.md)
- [11 — 原生 Dream 闲时治理（记忆防累加 + 画笔 Verbal RL 慢环）与开关收口](11-native-dream-consolidation-and-ink-verbal-rl.md)
