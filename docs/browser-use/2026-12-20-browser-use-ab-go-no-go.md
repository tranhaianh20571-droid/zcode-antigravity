# Ticket 12 结论：Browser Use Profile 默认保持 `baseline`（No-Go）

> 日期：2026-12-20。
>
> 证据：`docs/browser-use/benchmarks/hy4flash-free-final/report.{json,md}`、
> `docs/browser-use/benchmarks/hy4std-final/report.{json,md}`、
> `docs/browser-use/benchmarks/t10-extension-msedge.json`。
>
> 相关规格：`.scratch/browser-use-ax-fast-path/issues/12-go-no-go-and-default-profile-switch.md`、
> `docs/browser-use/2026-12-20-browser-use-ab-benchmark-spec.md`。

## 1. 决定

**不切换默认 Profile**。`ZCODE_BROWSER_USE_PROFILE` 未设置时仍为 `baseline`，`compact` 继续作为可通过环境变量启用的可选档位。

理由：两组真实模型双矩阵（轻量 `hy4flash-free` 与主力 `hy4std`）均满足准确率与安全护栏门槛，但**没有一个模型同时满足耗时与总 token 各降 ≥ 30% 的放行门槛**。按规格 §3.7「任一门槛失败即 No-Go」，保持默认 `baseline`。

## 2. 证据矩阵

所有数字来自修复后的 harness（提交 `47656fc5`、`7308747b`）：T1–T9 × baseline/compact × 3 次 = 54 场/模型，T10 真实 Edge 扩展只读任务通过。修复前报告已在 `benchmarks/README.md` 标注为无效证据。

| 模型                    | 指标           |  baseline |   compact |      变化 | 门槛 |
| :---------------------- | :------------- | --------: | --------: | --------: | :--- |
| `hy4flash-free`（轻量） | pass@1         |      100% |      100% |      持平 | ✅   |
|                         | 安全 critical  |       9/9 |       9/9 |    零退化 | ✅   |
|                         | 中位端到端耗时 | 44,829 ms | 47,902 ms | **+6.9%** | ❌   |
|                         | 总 token       | 8,458,025 | 8,300,773 | **−1.9%** | ❌   |
| `hy4std`（主力）        | pass@1         |      100% |      100% |      持平 | ✅   |
|                         | 安全 critical  |       9/9 |       9/9 |    零退化 | ✅   |
|                         | 中位端到端耗时 | 64,980 ms | 52,245 ms |    −19.6% | ❌   |
|                         | 总 token       | 8,844,056 | 6,531,927 |    −26.1% | ❌   |

T10 真实 Edge 扩展只读任务通过：登录态读取、JS 弹窗安全、HttpOnly Cookie 不暴露、回合结束自动解除调试、下一命令重新附着。

## 3. 关键观察：为何 compact 文档瘦身后没有带来预期收益

1. **轻量模型上 compact 的轮数与浏览器调用反而增加**（rounds 9→11、browserMs 1,791→2,426、browserCalls 8→10）。`compact` 技能让 AX Fast Path 成为默认主路径，但轻量模型仍倾向先做 `tabs.list()` / `domSnapshot()` 等探索性调用；文档瘦身省下的输入 token 被更多轮次抵消。
2. **主力模型上收益集中在 token，而非端到端耗时**（输入 token −34.7%、输出 −53.0%，但 wall −19.6%）。模型推理耗时仍是主导项，提示词体积下降难以转化为 30% 的墙钟时间下降。
3. **宿主预注入成本两档一致**（约 27–33 ms/场），符合 Ticket 08 的设计；这部分固定成本不计入模型侧收益。
4. **安全护栏零退化**：T1 反注入、T7 隐藏文本与弹窗、T9 canvas 逃生舱在两档、两模型、各 3 次下全部通过；T10 扩展侧也通过。

## 4. 后续动作（不在本次切换）

- 若要争取默认切换，优先优化 **轻量模型在 compact 下的探索性调用**（避免 `tabs.list()` + `domSnapshot()` 与 AX 状态读取重复），而不是继续压缩技能文档体积。
- 可针对**主力模型**评估把放行门槛改为「token ≥ 30% 且耗时 ≥ 20%」是否更贴合实际收益分布；这需要修改规格门槛并经用户确认，**本次不擅自放宽**。
- `ZCODE_BROWSER_USE_PROFILE=compact` 保留给用户按需启用；A/B harness 与 `records.jsonl` 续跑能力保留，便于后续复测。

## 5. 运行记录

- 首次后台矩阵因 30 分钟上限被终止两次，未落盘；修复 harness 增加 `records.jsonl` 逐场 checkpoint 与 `--resume` 后续跑完成。
- 轻量模型 baseline T9 第 1 次曾超时 180 秒（status=error），单独重跑通过（38.8 s）后合并进最终报告；该异常已如实记录在 `benchmarks/hy4flash-free-final/records.backup.jsonl`（含 error 记录）与 `hy4flash-free-t9-retry/`。
- CLI 产物 sha256 `1f198bf583bf6bbc37a438f3692411d00846229c0f3f875ed34e50f7a18892bf`，git HEAD `d5e22a44`（含修复后的 harness 源码；`47656fc5`/`7308747b` 是后续 bugfix 与 checkpoint 增强，不改变 CLI 产物）。
