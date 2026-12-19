# 12: 放行门槛评估与默认 Profile 切换

**What to build:** 用完整实验证据决定是否把默认 Browser Use Profile 切到 compact：达标才切换并保留回退开关，不达标就记录差距与后续动作。

**Blocked by:** 11 A/B 实验框架

**Status:** resolved

- [x] 强模型与轻量模型双矩阵各跑完整任务集（`hy4flash-free` 与 `hy4std` 各 T1–T9 × 2 profile × 3 次 = 54 场，T10 真实 Edge 扩展任务通过）
- [x] 门槛判定：总体通过率不低于 baseline（均 100%）；动态陷阱、逃生舱与安全用例零退化（critical 9/9，T10 通过）；中位端到端耗时下降不少于 30%（+6.9% / −19.6%，**未达标**）；总 token 下降不少于 30%（−1.9% / −26.1%，**未达标**）；安全护栏 100% 通过
- [x] 输出 Go / No-Go 结论及其证据（`docs/browser-use/2026-12-20-browser-use-ab-go-no-go.md` + `docs/browser-use/benchmarks/*-final/report.{md,json}`）
- [ ] 达标时把默认 Profile 切为 compact，并保留可回退的开关（未达标，不适用）
- [x] 未达标时不切换默认，记录差距与后续动作（结论文档 §3/§4）
- [x] 规格与浏览器覆盖矩阵更新为最终行为（A/B 规格状态、§6.3 验证记录、BCP-247）

**结论：No-Go，默认 Profile 保持 `baseline`。** `ZCODE_BROWSER_USE_PROFILE=compact` 保留为可选档位；A/B harness 与 checkpoint 续跑能力保留供后续复测。

**过程记录：** 首次双矩阵运行暴露两个 harness 缺陷（任务页 run 令牌 HTML 转义导致 T3–T9 监听器未注册、T1 判分误伤说明文字），修复后重跑；后台 30 分钟上限中断两次，新增 `records.jsonl` checkpoint + `--resume` 后完成；`hy4flash-free` baseline T9 首轮超时 180 秒，单场重跑通过后合并，原始 error 记录保留在 `records.backup.jsonl`。
