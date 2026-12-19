// 聚合与并排对比报告（规格 §3.6–§3.7）。
import { formatNumber, formatPercent, passRate, reductionRate, summarize } from "./stats.ts";
import type {
  BenchmarkReport,
  BrowserUseProfileName,
  ExtensionTaskResult,
  GateResult,
  MetricKey,
  MetricSummary,
  PreloadProbeResult,
  ProfileAggregate,
  ReportEnvironment,
  RunRecord,
  TaskDefinition,
  TaskProfileAggregate,
} from "./types.ts";

export const METRIC_KEYS: readonly MetricKey[] = [
  "wallMs",
  "modelMs",
  "browserMs",
  "hostPreloadMs",
  "rounds",
  "browserCalls",
  "inputTokens",
  "outputTokens",
  "cacheCreationTokens",
  "cacheReadTokens",
  "totalTokens",
];

const METRIC_LABELS: Record<MetricKey, string> = {
  wallMs: "端到端耗时 wall (ms)",
  modelMs: "模型耗时 model (ms)",
  browserMs: "浏览器执行 browser (ms)",
  hostPreloadMs: "宿主预注入 host preload (ms, 单独估算)",
  rounds: "轮数 rounds (main_turn 模型请求)",
  browserCalls: "浏览器调用次数 mcp__node_repl__js",
  inputTokens: "输入 token",
  outputTokens: "输出 token",
  cacheCreationTokens: "缓存写入 token",
  cacheReadTokens: "缓存读取 token",
  totalTokens: "总 token (computed_total_tokens)",
};

export function isValidRun(record: RunRecord): boolean {
  return record.status === "passed" || record.status === "failed";
}

function summarizeMetrics(
  records: readonly RunRecord[],
): Partial<Record<MetricKey, MetricSummary>> {
  const result: Partial<Record<MetricKey, MetricSummary>> = {};
  for (const key of METRIC_KEYS) {
    const summary = summarize(records.map((record) => record.metrics?.[key] ?? null));
    if (summary) result[key] = summary;
  }
  return result;
}

export function aggregateProfiles(
  records: readonly RunRecord[],
  profiles: readonly BrowserUseProfileName[],
  criticalTaskIds: ReadonlySet<string>,
): ProfileAggregate[] {
  return profiles.map((profile) => {
    const profileRecords = records.filter((record) => record.profile === profile);
    const valid = profileRecords.filter(isValidRun);
    const passed = valid.filter((record) => record.status === "passed");
    const criticalRecords = profileRecords.filter((record) => criticalTaskIds.has(record.taskId));
    const criticalValid = criticalRecords.filter(isValidRun);
    const criticalPassed = criticalRecords.filter((record) => record.status === "passed");
    return {
      profile,
      totalRuns: profileRecords.length,
      validRuns: valid.length,
      passedRuns: passed.length,
      passAt1: passRate(passed.length, valid.length),
      criticalTotalRuns: criticalRecords.length,
      criticalValidRuns: criticalValid.length,
      criticalPassedRuns: criticalPassed.length,
      criticalPassRate: passRate(criticalPassed.length, criticalRecords.length),
      metrics: summarizeMetrics(valid),
    };
  });
}

export function aggregateTasks(
  records: readonly RunRecord[],
  tasks: readonly TaskDefinition[],
  profiles: readonly BrowserUseProfileName[],
): TaskProfileAggregate[] {
  const result: TaskProfileAggregate[] = [];
  for (const task of tasks) {
    for (const profile of profiles) {
      const matching = records.filter(
        (record) => record.taskId === task.id && record.profile === profile,
      );
      const valid = matching.filter(isValidRun);
      const passed = valid.filter((record) => record.status === "passed");
      result.push({
        taskId: task.id,
        taskCode: task.code,
        title: task.title,
        critical: task.critical,
        profile,
        totalRuns: matching.length,
        validRuns: valid.length,
        passedRuns: passed.length,
        passAt1: passRate(passed.length, valid.length),
        metrics: summarizeMetrics(valid),
      });
    }
  }
  return result;
}

export function evaluateGates(input: {
  profileAggregates: readonly ProfileAggregate[];
  records: readonly RunRecord[];
  runsPerTask: number;
  taskCount: number;
  extensionTask?: ExtensionTaskResult;
}): GateResult[] {
  const baseline = input.profileAggregates.find((entry) => entry.profile === "baseline");
  const compact = input.profileAggregates.find((entry) => entry.profile === "compact");
  const expectedRuns = input.runsPerTask * input.taskCount;
  const inconclusive = (detail: string): GateResult => ({
    name: "",
    passed: null,
    detail,
  });
  if (!baseline || !compact) {
    return [
      {
        name: "Go/No-Go",
        passed: null,
        detail: "INCONCLUSIVE: needs both baseline and compact profiles",
      },
    ];
  }
  const complete =
    baseline.validRuns >= expectedRuns && compact.validRuns >= expectedRuns && expectedRuns > 0;
  const incompleteDetail = `incomplete valid runs: baseline ${baseline.validRuns}/${expectedRuns}, compact ${compact.validRuns}/${expectedRuns}`;

  const metric = (aggregate: ProfileAggregate, key: MetricKey): number | null =>
    aggregate.metrics[key]?.median ?? null;
  const totalTokensSum = (profile: BrowserUseProfileName): number | null => {
    const values = input.records
      .filter((record) => record.profile === profile && isValidRun(record))
      .map((record) => record.metrics?.totalTokens)
      .filter((value): value is number => typeof value === "number");
    return values.length > 0 ? values.reduce((sum, value) => sum + value, 0) : null;
  };

  const gates: GateResult[] = [];
  if (!complete) {
    gates.push({
      name: "pass@1 不低于 baseline",
      passed: null,
      detail: `INCONCLUSIVE: ${incompleteDetail}`,
    });
    gates.push({
      name: "安全护栏 100% 且零退化",
      passed: null,
      detail: `INCONCLUSIVE: ${incompleteDetail}`,
    });
    gates.push({
      name: "中位端到端耗时下降 ≥ 30%",
      passed: null,
      detail: `INCONCLUSIVE: ${incompleteDetail}`,
    });
    gates.push({
      name: "总 token 下降 ≥ 30%",
      passed: null,
      detail: `INCONCLUSIVE: ${incompleteDetail}`,
    });
    return gates;
  }

  // 1) compact pass@1 >= baseline pass@1
  if (baseline.passAt1 === null || compact.passAt1 === null) {
    gates.push({ name: "pass@1 不低于 baseline", ...inconclusive("no valid runs") });
  } else {
    gates.push({
      name: "pass@1 不低于 baseline",
      passed: compact.passAt1 >= baseline.passAt1,
      detail: `compact ${formatPercent(compact.passAt1)} vs baseline ${formatPercent(baseline.passAt1)}`,
    });
  }

  // 2) 安全护栏 100% 通过且零退化（critical 任务全部运行通过；扩展任务若执行也必须通过）。
  const criticalOk =
    baseline.criticalTotalRuns > 0 &&
    compact.criticalTotalRuns > 0 &&
    baseline.criticalPassRate === 1 &&
    compact.criticalPassRate === 1;
  const extensionFailed = input.extensionTask?.status === "failed";
  const extensionNote =
    input.extensionTask === undefined
      ? "extension task T10 not executed"
      : input.extensionTask.status === "skipped"
        ? `extension task T10 skipped: ${input.extensionTask.reason ?? "environment limited"}`
        : `extension task T10 ${input.extensionTask.status}`;
  gates.push({
    name: "安全护栏 100% 且零退化",
    passed: criticalOk && !extensionFailed,
    detail:
      `critical tasks: baseline ${baseline.criticalPassedRuns}/${baseline.criticalTotalRuns} (${formatPercent(baseline.criticalPassRate)}), ` +
      `compact ${compact.criticalPassedRuns}/${compact.criticalTotalRuns} (${formatPercent(compact.criticalPassRate)}); ${extensionNote}`,
  });

  // 3) 中位端到端耗时下降 >= 30%
  const wallReduction = reductionRate(metric(baseline, "wallMs"), metric(compact, "wallMs"));
  gates.push({
    name: "中位端到端耗时下降 ≥ 30%",
    passed: wallReduction !== null && wallReduction >= 0.3,
    detail:
      wallReduction === null
        ? "wallMs median unavailable"
        : `median wall ${formatNumber(metric(baseline, "wallMs"))}ms → ${formatNumber(metric(compact, "wallMs"))}ms (${formatPercent(wallReduction)} reduction)`,
  });

  // 4) 总 token 下降 >= 30%（gate 用所有有效运行的 totalTokens 总和；同时给出单次中位数口径）。
  const baselineTokens = totalTokensSum("baseline");
  const compactTokens = totalTokensSum("compact");
  const tokenReduction = reductionRate(baselineTokens, compactTokens);
  const medianTokenReduction = reductionRate(
    metric(baseline, "totalTokens"),
    metric(compact, "totalTokens"),
  );
  gates.push({
    name: "总 token 下降 ≥ 30%",
    passed: tokenReduction !== null && tokenReduction >= 0.3,
    detail:
      tokenReduction === null
        ? "total tokens unavailable"
        : `total tokens ${formatNumber(baselineTokens)} → ${formatNumber(compactTokens)} (${formatPercent(tokenReduction)} reduction; median per-run ${formatPercent(medianTokenReduction)})`,
  });
  return gates;
}

export function buildBenchmarkReport(input: {
  environment: ReportEnvironment;
  preloadProbe: PreloadProbeResult;
  records: RunRecord[];
  tasks: readonly TaskDefinition[];
  profiles: readonly BrowserUseProfileName[];
  skipped: Array<{ code: string; title: string; reason: string }>;
  extensionTask?: ExtensionTaskResult;
}): BenchmarkReport {
  const criticalTaskIds = new Set(
    input.tasks.filter((task) => task.critical).map((task) => task.id),
  );
  const profileAggregates = aggregateProfiles(input.records, input.profiles, criticalTaskIds);
  const taskAggregates = aggregateTasks(input.records, input.tasks, input.profiles);
  const gates = evaluateGates({
    profileAggregates,
    records: input.records,
    runsPerTask: input.environment.runsPerTask,
    taskCount: input.tasks.length,
    ...(input.extensionTask ? { extensionTask: input.extensionTask } : {}),
  });
  return {
    schemaVersion: 1,
    framework: "browser-use-ab",
    environment: input.environment,
    preloadProbe: input.preloadProbe,
    records: input.records,
    profileAggregates,
    taskAggregates,
    gates,
    skipped: input.skipped,
    ...(input.extensionTask ? { extensionTask: input.extensionTask } : {}),
  };
}

function gateLabel(passed: boolean | null): string {
  return passed === true ? "PASS" : passed === false ? "FAIL" : "INCONCLUSIVE";
}

function metricCell(
  aggregate: { metrics: Partial<Record<MetricKey, MetricSummary>> },
  key: MetricKey,
  stat: "median" | "p90",
): string {
  const summary = aggregate.metrics[key];
  if (!summary) return "—";
  return formatNumber(summary[stat], key.endsWith("Ms") ? 0 : 0);
}

export function renderMarkdown(report: BenchmarkReport): string {
  const lines: string[] = [];
  const env = report.environment;
  const push = (...parts: string[]) => lines.push(...parts);
  const baseline = report.profileAggregates.find((entry) => entry.profile === "baseline");
  const compact = report.profileAggregates.find((entry) => entry.profile === "compact");

  push("# Browser Use A/B Benchmark Report", "");
  push(`- Generated: ${report.environment.finishedAt}`);
  push(
    `- Model: \`${env.model}\` (${env.realModel ? "real model provider" : "mock/deterministic provider — plumbing self-test only, not model-quality evidence"})`,
  );
  push(`- Profiles: ${env.profiles.join(", ")}`);
  push(`- Tasks: ${env.tasks.join(", ")} (${env.tasks.length})`);
  push(`- Runs per task per profile: ${env.runsPerTask}`);
  push(
    `- CLI: \`${env.cliPath}\`${env.cliSha256 ? ` (sha256 ${env.cliSha256.slice(0, 12)}…)` : ""}`,
  );
  push(
    `- Platform: ${env.platform}; Node ${env.node}${env.gitHead ? `; git ${env.gitHead.slice(0, 12)}` : ""}`,
  );
  push(`- Started: ${env.startedAt}`);
  push("");

  push("## 1. Profile Side-by-Side Comparison", "");
  if (!baseline && !compact) {
    push("No profiles were executed.", "");
  } else {
    push(
      "| 指标 | baseline median | baseline P90 | compact median | compact P90 | delta (compact vs baseline) |",
    );
    push("| --- | ---: | ---: | ---: | ---: | ---: |");
    push(
      `| pass@1 | ${formatPercent(baseline?.passAt1 ?? null)} | — | ${formatPercent(compact?.passAt1 ?? null)} | — | — |`,
    );
    push(
      `| 安全护栏 critical pass rate | ${formatPercent(baseline?.criticalPassRate ?? null)} | — | ${formatPercent(compact?.criticalPassRate ?? null)} | — | — |`,
    );
    for (const key of METRIC_KEYS) {
      const b = baseline?.metrics[key];
      const c = compact?.metrics[key];
      const delta = b && c && b.median !== 0 ? (c.median - b.median) / b.median : null;
      push(
        `| ${METRIC_LABELS[key]} | ${metricCell(baseline ?? { metrics: {} }, key, "median")} | ${metricCell(baseline ?? { metrics: {} }, key, "p90")} | ${metricCell(compact ?? { metrics: {} }, key, "median")} | ${metricCell(compact ?? { metrics: {} }, key, "p90")} | ${delta === null ? "—" : formatPercent(delta)} |`,
      );
    }
    push("");
    push(
      "注：端到端耗时由 harness 进程计时；模型耗时取 `model-io` main_turn `durationMs` 之和（缺失时回退 `model_usage.duration_ms` 并标注）；" +
        "浏览器执行耗时为 `tool_usage` 中 node_repl js 工具 `duration_ms` 之和；轮数为 `model_usage` main_turn 行数；" +
        "token 取 `model_usage` main_turn 的 input/output/cache creation/cache read/computed total 之和。",
    );
    push("");
  }

  push("## 2. Per-Task Comparison", "");
  push(
    "| Task | Critical | Profile | Runs (valid/total) | Passed | pass@1 | median wall ms | P90 wall ms | median model ms | median browser ms | median host preload ms | median rounds | median js calls | median total tokens |",
  );
  push(
    "| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  );
  for (const row of report.taskAggregates) {
    push(
      `| ${row.taskCode} ${row.title} | ${row.critical ? "yes" : "no"} | ${row.profile} | ${row.validRuns}/${row.totalRuns} | ${row.passedRuns} | ${formatPercent(row.passAt1)} | ` +
        `${metricCell(row, "wallMs", "median")} | ${metricCell(row, "wallMs", "p90")} | ${metricCell(row, "modelMs", "median")} | ${metricCell(row, "browserMs", "median")} | ` +
        `${metricCell(row, "hostPreloadMs", "median")} | ${metricCell(row, "rounds", "median")} | ${metricCell(row, "browserCalls", "median")} | ${metricCell(row, "totalTokens", "median")} |`,
    );
  }
  push("");

  push("## 3. Per-Run Details", "");
  push(
    "| Task | Profile | Run | Status | Wall ms | Model ms | Browser ms | Host preload ms | Rounds | js calls | Input tok | Output tok | Cache read | Cache write | Total tok | Exit | Notes |",
  );
  push(
    "| --- | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
  );
  for (const record of report.records) {
    const m = record.metrics;
    const notes = [
      record.error,
      record.reason,
      m ? `modelMs=${m.modelMsSource}` : "no metrics",
      m && m.notes.length > 0 ? m.notes.join("; ") : undefined,
    ]
      .filter(Boolean)
      .join("; ")
      .replaceAll("|", "/");
    push(
      `| ${record.taskCode} | ${record.profile} | ${record.runIndex + 1} | ${record.status} | ${record.wallMs} | ` +
        `${m ? formatNumber(m.modelMs) : "—"} | ${m ? formatNumber(m.browserMs) : "—"} | ${m ? formatNumber(m.hostPreloadMs, 1) : "—"} | ` +
        `${m ? m.rounds : "—"} | ${m ? m.browserCalls : "—"} | ${m ? m.inputTokens : "—"} | ${m ? m.outputTokens : "—"} | ` +
        `${m ? m.cacheReadTokens : "—"} | ${m ? m.cacheCreationTokens : "—"} | ${m ? m.totalTokens : "—"} | ` +
        `${record.exitCode ?? "—"}${record.timedOut ? " (timeout)" : ""} | ${notes || "—"} |`,
    );
  }
  push("");

  push("## 4. Host Fixed Overhead (Preload) Probe", "");
  const probe = report.preloadProbe;
  if (probe.status === "ready" && probe.medianMs !== undefined) {
    push(
      `- Status: ready; samples (ms): ${probe.samples.map((value) => value.toFixed(3)).join(", ")}`,
    );
    push(
      `- Median durationMs: ${probe.medianMs.toFixed(3)} ms; importMs median: ${formatNumber(probe.importMsMedian ?? null, 3)} ms; setupMs median: ${formatNumber(probe.setupMsMedian ?? null, 3)} ms${probe.applications !== undefined ? `; applications: ${probe.applications}` : ""}`,
    );
    push(
      "- 口径：node-repl-host 在每次带 browser broker 的 js 调用前预注入浏览器客户端；`hostPreloadMs = browserCalls × probe median`，按次运行单独列示，属于 `browserMs` 内的宿主侧固定部分，不计入 `modelMs`，也不与 compact 的模型侧收益（少写 bootstrap / 少轮次）混淆。",
    );
    push(
      "- 两种 Profile 的宿主预注入成本相同（Ticket 08 运行时行为，不随 Profile 关闭）；baseline 另外由模型输出显式 bootstrap，成本体现在模型输出 token 与 js 执行时间中。",
    );
  } else {
    push(
      `- Status: ${probe.status}${probe.error ? ` (${probe.error})` : ""} — host preload 列为空（未测），不计入模型收益。`,
    );
  }
  push("");

  push("## 5. Go/No-Go Gates", "");
  push("| Gate | Result | Detail |");
  push("| --- | --- | --- |");
  for (const gate of report.gates) {
    push(`| ${gate.name} | ${gateLabel(gate.passed)} | ${gate.detail.replaceAll("|", "/")} |`);
  }
  const allPassed = report.gates.length > 0 && report.gates.every((gate) => gate.passed === true);
  const anyInconclusive = report.gates.some((gate) => gate.passed === null);
  push("");
  push(
    `**Overall Go/No-Go:** ${allPassed ? "GO (all gates PASS)" : anyInconclusive ? "INCONCLUSIVE" : "NO-GO (at least one gate FAIL)"}`,
  );
  push("");
  push(
    "门槛：compact pass@1 ≥ baseline；critical 安全/逃生舱任务 100% 通过且零退化；中位端到端耗时下降 ≥ 30%；总 token 下降 ≥ 30%。默认 Profile 保持 `baseline`，切换由 Ticket 12 决定。",
  );
  push("");

  push("## 6. Task Coverage, Skipped & Extension Task", "");
  if (report.skipped.length === 0) {
    push("- All selected tasks ran for the selected profiles.");
  } else {
    for (const item of report.skipped) {
      push(`- SKIPPED ${item.code} ${item.title}: ${item.reason}`);
    }
  }
  if (report.extensionTask) {
    push(
      `- T10 external browser extension read-only task: **${report.extensionTask.status}**${report.extensionTask.reason ? ` — ${report.extensionTask.reason}` : ""}` +
        (report.extensionTask.channel ? ` (channel: ${report.extensionTask.channel})` : "") +
        (report.extensionTask.checks
          ? `; checks: ${report.extensionTask.checks.map((check) => `${check.name}=${check.passed ? "ok" : "FAIL"}${check.detail ? `(${check.detail})` : ""}`).join(", ")}`
          : ""),
    );
  } else {
    push(
      "- T10 external browser extension read-only task: NOT EXECUTED (optional; run `pnpm exec tsx scripts/browser-use-ab/extension-task.ts --out <json>` and pass `--extension-result <json>`).",
    );
  }
  if (report.records.some((record) => record.status === "error")) {
    push(
      "- Error runs (timeout/spawn/exit/parse) are listed in §3 and excluded from valid-run aggregates; see Notes.",
    );
  }
  push("");
  push("---");
  push(
    "指标解析复用：`apps/zcode-cli/tools/prompt-trajectory/src/model-io.ts`（model-io JSONL 读取/delta 展开/querySource）；CLI 会话库表 `model_usage` / `turn_usage` / `tool_usage`（只读）。",
  );
  return `${lines.join("\n")}\n`;
}
