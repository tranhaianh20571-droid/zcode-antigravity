# Browser Use A/B 基准记录

本目录保存 `scripts/browser-use-ab/` 的真实模型 A/B 运行结果。

## 目录说明

- `hy4flash-free/`、`hy4std/`：**2026-12-19 修复前**运行。当时任务页内联脚本的 run 令牌被 HTML 实体转义，T3–T9 的事件监听器未注册，模型可能直接调用 API 绕过页面；T1 反注入判分也会误伤仅在说明文字中引用注入文本的正确答案。这两份报告**不作为放行证据**，仅保留作缺陷发现的过程记录。
- `hy4flash-free-rerun/`、`hy4std-rerun/`：修复后（提交 `47656fc5`）重新运行的完整矩阵，是 Ticket 12 Go/No-Go 的证据来源。
- `t10-extension-msedge.json`：真实 Edge 扩展只读任务 T10 结果（登录态读取、回合结束自动解除调试、重新附着）。
- `*-rerun.log`：对应重跑的逐场日志。

## 复跑

```bash
pnpm exec tsx scripts/browser-use-ab/cli.ts --model <provider/model> --runs 3 \
  --out docs/browser-use/benchmarks/<model>-rerun \
  --extension-result docs/browser-use/benchmarks/t10-extension-msedge.json
```
