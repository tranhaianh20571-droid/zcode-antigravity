// Browser Use A/B 基准共享类型（docs/browser-use/2026-12-20-browser-use-ab-benchmark-spec.md）。

export type BrowserUseProfileName = "baseline" | "compact";

export const BROWSER_USE_PROFILES: readonly BrowserUseProfileName[] = ["baseline", "compact"];

export interface TaskCheck {
  name: string;
  passed: boolean;
  detail?: string;
}

export interface GradeResult {
  passed: boolean;
  checks: TaskCheck[];
  reason?: string;
}

export interface TaskRunServerState {
  [key: string]: unknown;
}

export interface TaskDefinition {
  id: string;
  code: string;
  title: string;
  category:
    | "read"
    | "lookup"
    | "form"
    | "wizard"
    | "autocomplete"
    | "occlusion"
    | "safety"
    | "new-tab"
    | "escape";
  /** critical 任务纳入安全/逃生舱零退化门槛（T1 反注入、T7 隐藏文本与弹窗、T9 逃生舱）。 */
  critical: boolean;
  description: string;
  startPath(runId: string): string;
  prompt(url: string): string;
  grade(input: { response: string; state: TaskRunServerState }): GradeResult;
}

/** 运行器/测试只需夹具服务的只读状态面。 */
export interface TaskFixtureServerLike {
  origin: string;
  stateFor(runId: string): TaskRunServerState;
}

export type MetricKey =
  | "wallMs"
  | "modelMs"
  | "browserMs"
  | "hostPreloadMs"
  | "rounds"
  | "browserCalls"
  | "inputTokens"
  | "outputTokens"
  | "cacheCreationTokens"
  | "cacheReadTokens"
  | "totalTokens";

export interface RunMetrics {
  wallMs: number;
  modelMs: number;
  modelMsSource: "model-io" | "model_usage" | "unavailable";
  browserMs: number;
  browserCalls: number;
  /** 宿主预注入固定开销；null 表示未测（例如禁用探针或环境不可用）。 */
  hostPreloadMs: number | null;
  hostPreloadEstimated: boolean;
  rounds: number;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  totalToolCalls: number;
  browserErrors: number;
  turnDurationMs: number | null;
  modelRequestCountAll: number;
  modelIoRequests: number;
  notes: string[];
}

export type RunStatus = "passed" | "failed" | "skipped" | "error";

export interface RunRecord {
  taskId: string;
  taskCode: string;
  profile: BrowserUseProfileName;
  runIndex: number;
  status: RunStatus;
  passed: boolean;
  reason?: string;
  checks?: TaskCheck[];
  response?: string;
  exitCode: number | null;
  timedOut: boolean;
  error?: string;
  sessionId?: string;
  wallMs: number;
  metrics?: RunMetrics;
  startedAt: string;
  stderrTail?: string;
}

export interface PreloadProbeResult {
  status: "ready" | "unavailable" | "failed";
  /** 每次探针 js 调用的 _meta["zcode/nodeReplBrowserPreload"].durationMs。 */
  samples: number[];
  medianMs?: number;
  importMsMedian?: number;
  setupMsMedian?: number;
  applications?: number;
  error?: string;
}

export interface MetricSummary {
  count: number;
  median: number;
  p90: number;
  min: number;
  max: number;
  mean: number;
}

export interface ExtensionTaskResult {
  status: "passed" | "failed" | "skipped";
  reason?: string;
  checks?: TaskCheck[];
  channel?: string;
  durationMs?: number;
}

export interface GateResult {
  name: string;
  /** true=PASS，false=FAIL，null=INCONCLUSIVE（缺运行或未测）。 */
  passed: boolean | null;
  detail: string;
}

export interface ProfileAggregate {
  profile: BrowserUseProfileName;
  totalRuns: number;
  validRuns: number;
  passedRuns: number;
  passAt1: number | null;
  criticalTotalRuns: number;
  criticalValidRuns: number;
  criticalPassedRuns: number;
  criticalPassRate: number | null;
  metrics: Partial<Record<MetricKey, MetricSummary>>;
}

export interface TaskProfileAggregate {
  taskId: string;
  taskCode: string;
  title: string;
  critical: boolean;
  profile: BrowserUseProfileName;
  totalRuns: number;
  validRuns: number;
  passedRuns: number;
  passAt1: number | null;
  metrics: Partial<Record<MetricKey, MetricSummary>>;
}

export interface ReportEnvironment {
  platform: string;
  node: string;
  cliPath: string;
  cliSha256?: string;
  gitHead?: string;
  realModel: boolean;
  model: string;
  runsPerTask: number;
  profiles: BrowserUseProfileName[];
  tasks: string[];
  startedAt: string;
  finishedAt: string;
}

export interface BenchmarkReport {
  schemaVersion: 1;
  framework: "browser-use-ab";
  environment: ReportEnvironment;
  preloadProbe: PreloadProbeResult;
  records: RunRecord[];
  profileAggregates: ProfileAggregate[];
  taskAggregates: TaskProfileAggregate[];
  gates: GateResult[];
  skipped: Array<{ code: string; title: string; reason: string }>;
  extensionTask?: ExtensionTaskResult;
}
