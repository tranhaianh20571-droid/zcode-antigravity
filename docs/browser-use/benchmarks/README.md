# Browser Use A/B 基准记录

本目录保存 `scripts/browser-use-ab/` 的真实模型 A/B 运行结果。**Ticket 12 的唯一放行证据是 `*-final/` 两份报告。**

## 目录说明

| 目录/文件                               | 状态              | 说明                                                                                                                                     |
| :-------------------------------------- | :---------------- | :--------------------------------------------------------------------------------------------------------------------------------------- |
| `hy4flash-free-final/`、`hy4std-final/` | ✅ **有效证据**   | Ticket 12 最终完整矩阵：T1–T9 × baseline/compact × 3 次（54 场/模型）+ T10 扩展任务。结论见 `../2026-12-20-browser-use-ab-go-no-go.md`。 |
| `hy4flash-free/`、`hy4std/`             | ❌ 无效（修复前） | 任务页内联 run 令牌被 HTML 转义，T3–T9 监听器未注册；T1 判分误伤说明文字。仅作缺陷发现的过程记录。                                       |
| `hy4flash-free-rerun/`、`hy4std-rerun/` | ⚠️ 半成品         | 修复后首次重跑，被后台时限切断；`hy4std-rerun` 只有 49/54 场，门槛 INCONCLUSIVE。被 `*-final` 取代。                                     |
| `hy4flash-free-t9-retry/`               | 辅助证据          | `hy4flash-free-final` 中 baseline T9 首轮超时 180s 的单场重跑（通过），已合并进最终报告。                                                |
| `*-final/records.backup.jsonl`          | 过程证据          | 合并重试前含 error 记录的原始 checkpoint。                                                                                               |
| `t10-extension-msedge.json`             | ✅ 有效           | 真实 Edge 扩展只读任务 T10 结果（登录态读取、回合结束自动解除调试、重新附着）。                                                          |
| `*.log`                                 | 过程证据          | 逐场运行日志（含 resume 跳过、超时与重跑记录）。                                                                                         |

## 复跑

```bash
pnpm exec tsx scripts/browser-use-ab/cli.ts --model <provider/model> --runs 3 \
  --out docs/browser-use/benchmarks/<model>-final \
  --extension-result docs/browser-use/benchmarks/t10-extension-msedge.json

# 中断后续跑（records.jsonl 逐场 checkpoint）：
pnpm exec tsx scripts/browser-use-ab/cli.ts --model <provider/model> --runs 3 \
  --out docs/browser-use/benchmarks/<model>-final \
  --resume docs/browser-use/benchmarks/<model>-final/records.jsonl \
  --extension-result docs/browser-use/benchmarks/t10-extension-msedge.json
```
