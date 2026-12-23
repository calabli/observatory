import type {
  ModelEffortStats,
  ModelStats,
  ModelTrendBucket,
} from "../types/usage";

function formatBucketLabel(date: string, hourly: boolean): string {
  if (!date) return "";
  if (hourly) {
    const match = /T(\d{2}):(\d{2})/.exec(date);
    if (match) return `${match[1]}:${match[2]}`;
  }
  const dayMatch = /^\d{4}-(\d{2})-(\d{2})/.exec(date);
  if (dayMatch) return `${dayMatch[1]}/${dayMatch[2]}`;
  return date.slice(5, 10);
}

export type ModelUsageMetric = "cost" | "tokens" | "requests";

export const OTHER_MODELS_ID = "__other__";

export const MODEL_SERIES_COLORS = [
  "var(--accent-blue, #3d6ada)",
  "var(--accent-violet, #7c5cff)",
  "var(--teal, #23827b)",
  "var(--accent-orange, #d9822b)",
  "var(--accent-pink, #d45d8b)",
] as const;

export const OTHER_MODEL_COLOR = "var(--muted)";

export const EFFORT_COLORS: Record<string, string> = {
  max: "var(--accent-pink, #d45d8b)",
  ultra: "var(--accent-pink, #d45d8b)",
  xhigh: "var(--accent-orange, #d9822b)",
  high: "var(--accent-violet, #7c5cff)",
  medium: "var(--accent-blue, #3d6ada)",
  low: "var(--teal, #23827b)",
  minimal: "var(--accent-cyan, #2ea8c4)",
  adaptive: "var(--accent-blue, #3d6ada)",
  reasoning: "var(--accent-violet, #7c5cff)",
  none: "var(--muted)",
  "": "var(--muted)",
};

export function effortColor(effort?: string | null): string {
  const key = (effort ?? "").trim().toLowerCase();
  return EFFORT_COLORS[key] ?? "var(--accent-blue, #3d6ada)";
}

export interface TokenParts {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
}

export function extractTokenParts(row: {
  inputTokens?: number;
  outputTokens?: number;
  cacheCreationTokens?: number;
  cacheReadTokens?: number;
}): TokenParts {
  return {
    input: Math.max(0, row.inputTokens ?? 0),
    output: Math.max(0, row.outputTokens ?? 0),
    cacheWrite: Math.max(0, row.cacheCreationTokens ?? 0),
    cacheRead: Math.max(0, row.cacheReadTokens ?? 0),
  };
}

export function hasTokenParts(parts: TokenParts): boolean {
  return (
    parts.input > 0 ||
    parts.output > 0 ||
    parts.cacheWrite > 0 ||
    parts.cacheRead > 0
  );
}

/** Cache hit rate = cache_read / (fresh_input + cache_write + cache_read). Null when cacheable input is zero. */
export function modelCacheHitRate(parts: TokenParts): number | null {
  const denom = parts.input + parts.cacheWrite + parts.cacheRead;
  if (denom <= 0) return null;
  return (parts.cacheRead / denom) * 100;
}

export function modelMetricValue(
  row: {
    totalCost: string | number;
    totalTokens: number;
    requestCount: number;
  },
  metric: ModelUsageMetric,
): number {
  if (metric === "cost") return Math.max(0, Number(row.totalCost) || 0);
  if (metric === "tokens") return Math.max(0, row.totalTokens || 0);
  return Math.max(0, row.requestCount || 0);
}

export interface ModelSeriesMeta {
  id: string;
  label: string;
  color: string;
  value: number;
  sharePct: number;
}

export function rankModelsByMetric<
  T extends {
    totalCost: string | number;
    totalTokens: number;
    requestCount: number;
  },
>(rows: readonly T[], metric: ModelUsageMetric): T[] {
  return [...rows].sort((a, b) => {
    const diff = modelMetricValue(b, metric) - modelMetricValue(a, metric);
    if (diff !== 0) return diff;
    return (b.totalTokens || 0) - (a.totalTokens || 0);
  });
}

/**
 * Assign deterministic colors to the top `topCount` models by `metric`.
 * Any remaining models fold into `OTHER_MODELS_ID` for stacked trend charts.
 */
export function buildModelSeries(
  models: readonly Pick<
    ModelStats,
    "model" | "totalCost" | "totalTokens" | "requestCount"
  >[],
  metric: ModelUsageMetric,
  labelFn: (modelId: string) => string,
  topCount = 5,
): {
  series: ModelSeriesMeta[];
  colorByModel: Map<string, string>;
  total: number;
} {
  const ordered = rankModelsByMetric(models, metric);
  const total = ordered.reduce(
    (sum, m) => sum + modelMetricValue(m, metric),
    0,
  );
  const top = ordered.slice(0, topCount);
  const rest = ordered.slice(topCount);
  const colorByModel = new Map<string, string>();
  const series: ModelSeriesMeta[] = top.map((m, idx) => {
    const color = MODEL_SERIES_COLORS[idx % MODEL_SERIES_COLORS.length];
    const value = modelMetricValue(m, metric);
    colorByModel.set(m.model, color);
    return {
      id: m.model,
      label: labelFn(m.model),
      color,
      value,
      sharePct: total > 0 ? (value / total) * 100 : 0,
    };
  });
  if (rest.length > 0) {
    const restVal = rest.reduce(
      (sum, m) => sum + modelMetricValue(m, metric),
      0,
    );
    if (restVal > 0 || total === 0) {
      series.push({
        id: OTHER_MODELS_ID,
        label: `其他 ${rest.length} 个模型`,
        color: OTHER_MODEL_COLOR,
        value: restVal,
        sharePct: total > 0 ? (restVal / total) * 100 : 0,
      });
    }
  }
  return { series, colorByModel, total };
}

export interface StackedBucketSegment {
  id: string;
  label: string;
  color: string;
  value: number;
  pct: number;
}

export interface StackedTrendBar {
  date: string;
  /** Axis label: the first bucket of the bar. */
  label: string;
  /** Full label: the whole period when the bar combines several buckets. */
  title: string;
  total: number;
  segments: StackedBucketSegment[];
}

/** Longest series the trend chart draws one bar per bucket; more are combined. */
export const MAX_STACKED_BARS = 31;

export function buildStackedModelSeries(
  buckets: readonly ModelTrendBucket[],
  series: readonly ModelSeriesMeta[],
  metric: ModelUsageMetric,
  maxBars = MAX_STACKED_BARS,
): StackedTrendBar[] {
  // Hourly series never exceed one day; a daily one can start at 01:00 on a clock change.
  const hourly =
    buckets.length <= 25 &&
    buckets.some((b) => b.date.includes("T") && !b.date.includes("T00:00:00"));
  const topIds = new Set(
    series.filter((s) => s.id !== OTHER_MODELS_ID).map((s) => s.id),
  );

  const spansYears =
    buckets.length > 0 &&
    buckets[0].date.slice(0, 4) !==
      buckets[buckets.length - 1].date.slice(0, 4);
  const fullLabel = (date: string) =>
    (spansYears && !hourly ? `${date.slice(0, 4)}/` : "") +
    formatBucketLabel(date, hourly);

  // Combine neighbouring buckets of a long range, so the bars still add up to its total.
  const barCount = Math.min(buckets.length, Math.max(1, maxBars));
  const groups = Array.from({ length: barCount }, (_, i) =>
    buckets.slice(
      Math.floor((i * buckets.length) / barCount),
      Math.floor(((i + 1) * buckets.length) / barCount),
    ),
  );

  return groups.map((group) => {
    const first = group[0].date;
    const last = group[group.length - 1].date;
    const byId = new Map<string, number>();
    for (const slice of group.flatMap((bucket) => bucket.models)) {
      const targetId = topIds.has(slice.model) ? slice.model : OTHER_MODELS_ID;
      byId.set(
        targetId,
        (byId.get(targetId) ?? 0) + modelMetricValue(slice, metric),
      );
    }
    const total = Array.from(byId.values()).reduce((sum, v) => sum + v, 0);
    const segments: StackedBucketSegment[] = series
      .map((s) => {
        const value = byId.get(s.id) ?? 0;
        return {
          id: s.id,
          label: s.label,
          color: s.color,
          value,
          pct: total > 0 ? (value / total) * 100 : 0,
        };
      })
      .filter((seg) => seg.value > 0);
    return {
      date: first,
      label: formatBucketLabel(first, hourly),
      title:
        first === last
          ? fullLabel(first)
          : `${fullLabel(first)} – ${fullLabel(last)}`,
      total,
      segments,
    };
  });
}

export interface EffortAggregate {
  key: string;
  color: string;
  cost: number;
  tokens: number;
  requests: number;
  sharePct: number;
}

export function aggregateEffortTotals(
  modelEfforts: readonly ModelEffortStats[],
  metric: ModelUsageMetric,
): {
  items: EffortAggregate[];
  hasRecordedEfforts: boolean;
  highTierSharePct: number;
  totalValue: number;
} {
  const byKey = new Map<
    string,
    { cost: number; tokens: number; requests: number }
  >();
  let hasRecordedEfforts = false;
  for (const row of modelEfforts) {
    const key = (row.reasoningEffort ?? "").trim().toLowerCase();
    if (key) hasRecordedEfforts = true;
    const prev = byKey.get(key) ?? { cost: 0, tokens: 0, requests: 0 };
    prev.cost += Math.max(0, Number(row.totalCost) || 0);
    prev.tokens += Math.max(0, row.totalTokens || 0);
    prev.requests += Math.max(0, row.requestCount || 0);
    byKey.set(key, prev);
  }

  const pick = (v: { cost: number; tokens: number; requests: number }) =>
    metric === "cost" ? v.cost : metric === "tokens" ? v.tokens : v.requests;

  const rawList = Array.from(byKey.entries()).sort(
    (a, b) => pick(b[1]) - pick(a[1]),
  );
  const totalValue = rawList.reduce((sum, [, v]) => sum + pick(v), 0);

  const highKeys = new Set(["max", "ultra", "xhigh", "high"]);
  const highSum = rawList.reduce(
    (sum, [k, v]) => (highKeys.has(k) ? sum + pick(v) : sum),
    0,
  );

  return {
    items: rawList.map(([key, v]) => ({
      key,
      color: effortColor(key),
      cost: v.cost,
      tokens: v.tokens,
      requests: v.requests,
      sharePct: totalValue > 0 ? (pick(v) / totalValue) * 100 : 0,
    })),
    hasRecordedEfforts,
    highTierSharePct: totalValue > 0 ? (highSum / totalValue) * 100 : 0,
    totalValue,
  };
}

export function groupEffortsByModel(
  modelEfforts: readonly ModelEffortStats[],
): Map<string, ModelEffortStats[]> {
  const map = new Map<string, ModelEffortStats[]>();
  for (const row of modelEfforts) {
    const list = map.get(row.model) ?? [];
    list.push(row);
    map.set(row.model, list);
  }
  for (const list of map.values()) {
    list.sort(
      (a, b) =>
        (Number(b.totalCost) || 0) - (Number(a.totalCost) || 0) ||
        b.totalTokens - a.totalTokens,
    );
  }
  return map;
}
