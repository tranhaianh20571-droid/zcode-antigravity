import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@": resolve(import.meta.dirname, "../../packages/ui/src"),
    },
  },
  test: {
    // Bugfix: 外部 zcode-cli 历史里同时存在 test/ 和 tests/ 目录；合入 apps 后需要同时保留两种约定，避免新增包测试被根 include 规则过滤掉。
    include: [
      "test/**/*.test.ts",
      "tests/**/*.test.ts",
      "packages/*/test/**/*.test.ts",
      "packages/*/tests/**/*.test.ts",
    ],
    // Bugfix: 不限制时 vitest 4 默认按 CPU 核数起 worker；CLI 各包测试一次起十余个进程，
    // 每个都要加载完整依赖图（含 rolldown 原生 binding 与 SQLite），会耗尽系统提交内存，
    // 表现为 rolldown `memory allocation failed` / worker V8 OOM。固定 forks + 4 并发，
    // 仍可用 VITEST_MAX_WORKERS 环境变量临时覆盖；只影响测试 worker，不影响类型检查、
    // lint、构建与产品运行。
    pool: "forks",
    maxWorkers: 4,
  },
});
