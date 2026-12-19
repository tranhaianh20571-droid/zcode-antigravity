// 从 CLI 既有会话用量表（model_usage / turn_usage / tool_usage）与 model-io 记录提取基准指标（规格 §3.5）。
// model-io 的读取/展开/querySource 判定复用 @zcode/prompt-trajectory 的既有解析器，不另写一套。
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { summarizeModelIoFile } from "../../apps/zcode-cli/tools/prompt-trajectory/src/model-io.ts";
import type { RunMetrics } from "./types.ts";

const NODE_REPL_TOOL_NAMES = new Set(["js", "mcp__node_repl__js"]);
const MAIN_QUERY_SOURCE = "main_turn";

interface ModelUsageRow {
  query_source: string | null;
  status: string | null;
  duration_ms: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  reasoning_tokens: number | null;
  cache_creation_input_tokens: number | null;
  cache_read_input_tokens: number | null;
  computed_total_tokens: number | null;
}

interface ToolUsageRow {
  tool_name: string;
  status: string | null;
  duration_ms: number | null;
}

export interface CollectRunMetricsInput {
  /** CLI 数据根（即 ZCODE_STORAGE_DIR，包含 cli/db 与 cli/{rollout,debug}）。 */
  storageDir: string;
  sessionId: string;
  /** harness 测得的 spawn→exit 端到端耗时。 */
  wallMs: number;
  /** 单测覆盖路径；默认按 CLI 落盘布局解析。 */
  dbPath?: string;
  modelIoPath?: string;
  /** 宿主预注入估算：每次 js 调用耗时；null 表示探针不可用（hostPreloadMs=null）。 */
  hostPreloadPerCallMs?: number | null;
  hostPreloadEstimated?: boolean;
}

export function defaultSessionDbPath(storageDir: string): string {
  return join(storageDir, "cli", "db", "db.sqlite");
}

export function resolveModelIoPath(storageDir: string, sessionId: string): string | undefined {
  // standalone CLI 默认生产态写 cli/rollout；开发态写 cli/debug。按同名文件查找。
  const candidates = [
    join(storageDir, "cli", "rollout", `model-io-${sessionId}.jsonl`),
    join(storageDir, "cli", "debug", `model-io-${sessionId}.jsonl`),
  ];
  return candidates.find((candidate) => existsSync(candidate));
}

function numberOrZero(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export async function collectRunMetrics(input: CollectRunMetricsInput): Promise<RunMetrics> {
  const notes: string[] = [];
  const dbPath = input.dbPath ?? defaultSessionDbPath(input.storageDir);
  const modelIoPath = input.modelIoPath ?? resolveModelIoPath(input.storageDir, input.sessionId);
  let modelRows: ModelUsageRow[] = [];
  let toolRows: ToolUsageRow[] = [];
  let turnDurationMs: number | null = null;

  if (existsSync(dbPath)) {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      modelRows = db
        .prepare(
          `select query_source, status, duration_ms, input_tokens, output_tokens,
                  reasoning_tokens, cache_creation_input_tokens, cache_read_input_tokens,
                  computed_total_tokens
             from model_usage where session_id = ? order by started_at asc`,
        )
        .all(input.sessionId) as unknown as ModelUsageRow[];
      toolRows = db
        .prepare(
          `select tool_name, status, duration_ms from tool_usage
            where session_id = ? order by started_at asc`,
        )
        .all(input.sessionId) as unknown as ToolUsageRow[];
      const turn = db
        .prepare(
          `select coalesce(sum(duration_ms), 0) as durationMs, count(*) as turnCount
             from turn_usage where session_id = ?`,
        )
        .get(input.sessionId) as { durationMs: number | null; turnCount: number } | undefined;
      if (turn && turn.turnCount > 0) turnDurationMs = numberOrZero(turn.durationMs);
    } finally {
      db.close();
    }
  } else {
    notes.push("session database not found (missing CLI usage facts)");
  }

  const mainRows = modelRows.filter((row) => row.query_source === MAIN_QUERY_SOURCE);
  const tokenRows = mainRows.length > 0 ? mainRows : modelRows;
  if (mainRows.length === 0 && modelRows.length > 0) {
    notes.push("no main_turn model_usage rows; token sums include all query sources");
  }

  let modelMs = 0;
  let modelMsSource: RunMetrics["modelMsSource"] = "unavailable";
  let modelIoRequests = 0;
  if (modelIoPath) {
    try {
      const summary = await summarizeModelIoFile(modelIoPath, { querySource: MAIN_QUERY_SOURCE });
      modelIoRequests = summary.requestCount;
      if (summary.requestCount > 0) {
        modelMs = summary.durationMsSum;
        modelMsSource = "model-io";
      }
    } catch (error) {
      notes.push(
        `model-io summary failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (modelMsSource === "unavailable" && tokenRows.length > 0) {
    modelMs = tokenRows.reduce((sum, row) => sum + numberOrZero(row.duration_ms), 0);
    modelMsSource = "model_usage";
    notes.push("modelMs fallback to model_usage.duration_ms (model-io main_turn unavailable)");
  }

  const browserRows = toolRows.filter((row) => NODE_REPL_TOOL_NAMES.has(row.tool_name));
  const browserMs = browserRows.reduce((sum, row) => sum + numberOrZero(row.duration_ms), 0);
  const browserCalls = browserRows.length;
  const browserErrors = browserRows.filter((row) => row.status === "error").length;

  const hostPreloadPerCallMs = input.hostPreloadPerCallMs;
  const hostPreloadMs =
    hostPreloadPerCallMs === undefined || hostPreloadPerCallMs === null
      ? null
      : browserCalls * hostPreloadPerCallMs;

  return {
    wallMs: input.wallMs,
    modelMs,
    modelMsSource,
    browserMs,
    browserCalls,
    hostPreloadMs,
    hostPreloadEstimated: input.hostPreloadEstimated === true,
    rounds: mainRows.length > 0 ? mainRows.length : modelRows.length,
    inputTokens: tokenRows.reduce((sum, row) => sum + numberOrZero(row.input_tokens), 0),
    outputTokens: tokenRows.reduce((sum, row) => sum + numberOrZero(row.output_tokens), 0),
    cacheCreationTokens: tokenRows.reduce(
      (sum, row) => sum + numberOrZero(row.cache_creation_input_tokens),
      0,
    ),
    cacheReadTokens: tokenRows.reduce(
      (sum, row) => sum + numberOrZero(row.cache_read_input_tokens),
      0,
    ),
    reasoningTokens: tokenRows.reduce((sum, row) => sum + numberOrZero(row.reasoning_tokens), 0),
    totalTokens: tokenRows.reduce((sum, row) => sum + numberOrZero(row.computed_total_tokens), 0),
    totalToolCalls: toolRows.length,
    browserErrors,
    turnDurationMs,
    modelRequestCountAll: modelRows.length,
    modelIoRequests,
    notes,
  };
}
