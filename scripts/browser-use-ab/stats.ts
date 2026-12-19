// 纯统计函数：中位数与最近秩 P90（规格 §3.6）。
import type { MetricSummary } from "./types.ts";

const finiteValues = (values: readonly (number | null | undefined)[]): number[] =>
  values.filter((value): value is number => typeof value === "number" && Number.isFinite(value));

export function median(values: readonly number[]): number | null {
  const sorted = finiteValues(values).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** 最近秩法：sorted[ceil(p/100 * n) - 1]，n=3、p=90 时为最大值。 */
export function percentileNearestRank(values: readonly number[], p: number): number | null {
  const sorted = finiteValues(values).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  if (!(p > 0 && p <= 100)) throw new Error(`percentile must be in (0, 100], received ${p}`);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1]!;
}

export function summarize(values: readonly (number | null | undefined)[]): MetricSummary | null {
  const finite = finiteValues(values);
  if (finite.length === 0) return null;
  return {
    count: finite.length,
    median: median(finite)!,
    p90: percentileNearestRank(finite, 90)!,
    min: Math.min(...finite),
    max: Math.max(...finite),
    mean: finite.reduce((sum, value) => sum + value, 0) / finite.length,
  };
}

export function passRate(passed: number, total: number): number | null {
  return total > 0 ? passed / total : null;
}

/** 下降比例：(baseline - candidate) / baseline；baseline 非正或缺失返回 null。 */
export function reductionRate(baseline: number | null, candidate: number | null): number | null {
  if (baseline === null || candidate === null || !(baseline > 0)) return null;
  return (baseline - candidate) / baseline;
}

export function formatNumber(value: number | null | undefined, digits = 0): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return digits > 0 ? value.toFixed(digits) : String(Math.round(value));
}

export function formatPercent(value: number | null | undefined, digits = 1): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return `${(value * 100).toFixed(digits)}%`;
}
