import type { DailyStats } from "../types/usage";

const trendTokens = (stat: {
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  totalCacheCreationTokens: number;
}): number =>
  stat.totalInputTokens +
  stat.totalOutputTokens +
  stat.totalCacheReadTokens +
  stat.totalCacheCreationTokens;

const formatCompactTokens = (n: number) =>
  n >= 1e9
    ? `${(n / 1e9).toFixed(2)}B`
    : n >= 1e6
      ? `${(n / 1e6).toFixed(2)}M`
      : n >= 1000
        ? `${(n / 1000).toFixed(1)}K`
        : String(n);

export interface OverviewBarPoint {
  key: string;
  label: string;
  title: string;
  tokens: number;
  requests: number;
}

export interface OverviewBarSeries {
  bars: OverviewBarPoint[];
  bucketed: boolean;
  totalRequests: number;
}

/** Downsample a numeric series into at most `maxBuckets` contiguous sums for compact sparklines. */
export function downsampleSeries(values: number[], maxBuckets = 24): number[] {
  if (values.length <= maxBuckets || maxBuckets <= 0) return values;
  const out: number[] = [];
  for (let i = 0; i < maxBuckets; i += 1) {
    const start = Math.floor((i * values.length) / maxBuckets);
    const end = Math.floor(((i + 1) * values.length) / maxBuckets);
    let sum = 0;
    for (let j = start; j < end; j += 1) {
      sum += values[j] ?? 0;
    }
    out.push(sum);
  }
  return out;
}

function shortDate(raw: string, includeYear: boolean): string {
  const day = raw.slice(0, 10);
  return includeYear ? day : day.slice(5, 10);
}

/**
 * Build overview bar points from daily (or hourly) trend rows.
 * Short ranges stay 1:1 with MM-DD labels; long multi-month histories bucket cleanly
 * into at most `maxBars` contiguous periods so bars remain legible.
 */
export function buildOverviewBars(
  trends: DailyStats[],
  maxBars = 30,
): OverviewBarSeries {
  const totalRequests = trends.reduce((acc, t) => acc + t.requestCount, 0);
  if (trends.length === 0) {
    return { bars: [], bucketed: false, totalRequests: 0 };
  }

  const firstYear = trends[0].date.slice(0, 4);
  const lastYear = trends[trends.length - 1].date.slice(0, 4);
  const spansYears = firstYear !== lastYear;

  if (trends.length <= maxBars) {
    const bars = trends.map((t) => {
      const tokens = trendTokens(t);
      const label = shortDate(t.date, spansYears);
      return {
        key: t.date,
        label,
        title: `${label} · ${formatCompactTokens(tokens)}`,
        tokens,
        requests: t.requestCount,
      };
    });
    return { bars, bucketed: false, totalRequests };
  }

  const bars: OverviewBarPoint[] = [];
  for (let i = 0; i < maxBars; i += 1) {
    const start = Math.floor((i * trends.length) / maxBars);
    const end = Math.floor(((i + 1) * trends.length) / maxBars);
    if (end <= start) continue;
    let tokens = 0;
    let requests = 0;
    for (let j = start; j < end; j += 1) {
      tokens += trendTokens(trends[j]);
      requests += trends[j].requestCount;
    }
    const first = trends[start].date;
    const last = trends[end - 1].date;
    const startLabel = shortDate(first, spansYears);
    const endLabel = shortDate(last, spansYears);
    const title =
      startLabel === endLabel
        ? `${startLabel} · ${formatCompactTokens(tokens)}`
        : `${startLabel} ~ ${endLabel} · ${formatCompactTokens(tokens)}`;
    bars.push({
      key: `${first}..${last}`,
      label: startLabel,
      title,
      tokens,
      requests,
    });
  }
  return { bars, bucketed: true, totalRequests };
}

/** Pick sparse axis labels (always including first and last) when there are many bars. */
export function pickAxisLabels(
  labels: string[],
  maxTicks = 6,
): { items: string[]; sparse: boolean } {
  if (labels.length <= 10) {
    return { items: labels, sparse: false };
  }
  const tickCount = Math.min(maxTicks, labels.length);
  const items: string[] = [];
  for (let i = 0; i < tickCount; i += 1) {
    const idx = Math.round((i * (labels.length - 1)) / (tickCount - 1));
    items.push(labels[idx]);
  }
  return { items, sparse: true };
}
