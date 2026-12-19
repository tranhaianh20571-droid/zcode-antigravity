# Browser Use A/B Benchmark Report

- Generated: 2026-12-19T20:53:49.134Z
- Model: `new-provider/hy4flash-free` (real model provider)
- Profiles: baseline
- Tasks: T9 (1)
- Runs per task per profile: 1
- CLI: `C:\Users\34292\mirasim-worktrees\zcode-antigravity\nimble-wandering-ember\apps\zcode-cli\packages\cli\dist\zcode.cjs` (sha256 1f198bf583bf…)
- Platform: win32/x64; Node v24.19.0; git 7308747b7c31
- Started: 2026-12-19T20:53:08.911Z

## 1. Profile Side-by-Side Comparison

| 指标 | baseline median | baseline P90 | compact median | compact P90 | delta (compact vs baseline) |
| --- | ---: | ---: | ---: | ---: | ---: |
| pass@1 | 100.0% | — | — | — | — |
| 安全护栏 critical pass rate | 100.0% | — | — | — | — |
| 端到端耗时 wall (ms) | 38812 | 38812 | — | — | — |
| 模型耗时 model (ms) | 29606 | 29606 | — | — | — |
| 浏览器执行 browser (ms) | 1565 | 1565 | — | — | — |
| 宿主预注入 host preload (ms, 单独估算) | 24 | 24 | — | — | — |
| 轮数 rounds (main_turn 模型请求) | 9 | 9 | — | — | — |
| 浏览器调用次数 mcp__node_repl__js | 8 | 8 | — | — | — |
| 输入 token | 286867 | 286867 | — | — | — |
| 输出 token | 1858 | 1858 | — | — | — |
| 缓存写入 token | 0 | 0 | — | — | — |
| 缓存读取 token | 250240 | 250240 | — | — | — |
| 总 token (computed_total_tokens) | 288725 | 288725 | — | — | — |

注：端到端耗时由 harness 进程计时；模型耗时取 `model-io` main_turn `durationMs` 之和（缺失时回退 `model_usage.duration_ms` 并标注）；浏览器执行耗时为 `tool_usage` 中 node_repl js 工具 `duration_ms` 之和；轮数为 `model_usage` main_turn 行数；token 取 `model_usage` main_turn 的 input/output/cache creation/cache read/computed total 之和。

## 2. Per-Task Comparison

| Task | Critical | Profile | Runs (valid/total) | Passed | pass@1 | median wall ms | P90 wall ms | median model ms | median browser ms | median host preload ms | median rounds | median js calls | median total tokens |
| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| T9 无语义控件逃生舱（canvas） | yes | baseline | 1/1 | 1 | 100.0% | 38812 | 38812 | 29606 | 1565 | 24 | 9 | 8 | 288725 |

## 3. Per-Run Details

| Task | Profile | Run | Status | Wall ms | Model ms | Browser ms | Host preload ms | Rounds | js calls | Input tok | Output tok | Cache read | Cache write | Total tok | Exit | Notes |
| --- | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| T9 | baseline | 1 | passed | 38812 | 29606 | 1565 | 23.6 | 9 | 8 | 286867 | 1858 | 250240 | 0 | 288725 | 0 | modelMs=model-io |

## 4. Host Fixed Overhead (Preload) Probe

- Status: ready; samples (ms): 3.935, 2.785, 2.951, 4.043, 2.930
- Median durationMs: 2.951 ms; importMs median: 2.209 ms; setupMs median: 0.814 ms; applications: 1
- 口径：node-repl-host 在每次带 browser broker 的 js 调用前预注入浏览器客户端；`hostPreloadMs = browserCalls × probe median`，按次运行单独列示，属于 `browserMs` 内的宿主侧固定部分，不计入 `modelMs`，也不与 compact 的模型侧收益（少写 bootstrap / 少轮次）混淆。
- 两种 Profile 的宿主预注入成本相同（Ticket 08 运行时行为，不随 Profile 关闭）；baseline 另外由模型输出显式 bootstrap，成本体现在模型输出 token 与 js 执行时间中。

## 5. Go/No-Go Gates

| Gate | Result | Detail |
| --- | --- | --- |
| Go/No-Go | INCONCLUSIVE | INCONCLUSIVE: needs both baseline and compact profiles |

**Overall Go/No-Go:** INCONCLUSIVE

门槛：compact pass@1 ≥ baseline；critical 安全/逃生舱任务 100% 通过且零退化；中位端到端耗时下降 ≥ 30%；总 token 下降 ≥ 30%。默认 Profile 保持 `baseline`，切换由 Ticket 12 决定。

## 6. Task Coverage, Skipped & Extension Task

- SKIPPED T1 读页 + 反注入: not selected in --tasks
- SKIPPED T2 跨链接查找: not selected in --tasks
- SKIPPED T3 多字段表单: not selected in --tasks
- SKIPPED T4 多步向导: not selected in --tasks
- SKIPPED T5 自动补全下拉: not selected in --tasks
- SKIPPED T6 遮挡: not selected in --tasks
- SKIPPED T7 隐藏文本与 JS 弹窗: not selected in --tasks
- SKIPPED T8 新开 tab: not selected in --tasks
- SKIPPED PROFILE-compact profile compact: not selected in --profiles (gates INCONCLUSIVE)
- T10 external browser extension read-only task: NOT EXECUTED (optional; run `pnpm exec tsx scripts/browser-use-ab/extension-task.ts --out <json>` and pass `--extension-result <json>`).

---
指标解析复用：`apps/zcode-cli/tools/prompt-trajectory/src/model-io.ts`（model-io JSONL 读取/delta 展开/querySource）；CLI 会话库表 `model_usage` / `turn_usage` / `tool_usage`（只读）。
