import { Fragment, type ReactNode } from "react";
import { formatMoney } from "../usage/ui";
import {
  formatAgo,
  formatShortCountdown,
  shortModelName,
} from "./topBarConfig";
import type { TopBarModel } from "./useTopBarData";

/** The metrics of every top bar mode share these pieces, so the modes stay alike. */
type Props = { model: TopBarModel };

const WAVE_COLORS = [
  "#7d6eff",
  "#8c6af8",
  "#9c66f2",
  "#ae62ea",
  "#bf5ede",
  "#d15acf",
  "#e151be",
  "#ef47af",
  "#f841a7",
  "#ff3ca0",
];

export function waveBarColor(idx: number, len: number): string {
  const pos = Math.round(
    (idx / Math.max(1, len - 1)) * (WAVE_COLORS.length - 1),
  );
  return WAVE_COLORS[pos] ?? "#7d6eff";
}

/** Separates the metrics that are shown, so a hidden one never leaves a stray divider. */
export function withSeps(items: ReactNode[], lead = false) {
  return items
    .filter((item) => item !== false && item !== null && item !== undefined)
    .map((item, i) => (
      <Fragment key={i}>
        {(lead || i > 0) && <span className="tb-sep" />}
        {item}
      </Fragment>
    ));
}

export function CostMetric({ model }: Props) {
  return <span className="tb-num tb-cost">{model.costText}</span>;
}

export function TokensMetric({
  model,
  unit = true,
}: Props & { unit?: boolean }) {
  return (
    <span className="tb-num">
      {model.tokensText}
      {unit && <span className="tb-muted"> tok</span>}
    </span>
  );
}

export function PaceMetric({
  model,
  withProjection,
}: Props & { withProjection: boolean }) {
  return (
    <span className="tb-num" title="近 1 小时花费">
      {model.paceText}
      {withProjection && model.projection !== null && (
        <span className="tb-muted">
          {" "}
          · 预计 {formatMoney(String(model.projection))}
        </span>
      )}
    </span>
  );
}

/** The latest request. Renders nothing before one is known, so callers check `model.latest`. */
export function LiveMetric({
  model,
  withModel,
}: Props & { withModel: boolean }) {
  const { latest, latestAgo, liveActive, sourceName } = model;
  if (!latest) return null;
  const ago = formatAgo(latestAgo ?? 0);
  return (
    <span
      className={`tb-live-text${liveActive ? " is-active" : ""}`}
      title={`最近一次请求：${sourceName(latest.appType)} · ${latest.model || "未知模型"} · ${ago}`}
    >
      <span className="tb-live-pip" />
      {sourceName(latest.appType)}
      {withModel && latest.model ? ` · ${shortModelName(latest.model)}` : ""}
      <span className="tb-muted"> {ago}</span>
    </span>
  );
}

export function WaveMetric({ model, barCount }: Props & { barCount: number }) {
  const { trendPoints, trendPeak } = model;
  const slice =
    trendPoints.length > 0
      ? trendPoints.slice(-barCount)
      : Array.from({ length: barCount }, () => 0);
  return (
    <span className="tb-wave" title="近期用量趋势">
      {slice.map((val, i) => (
        <i
          key={i}
          style={{
            height: `${Math.max(3, Math.round((val / trendPeak) * 15))}px`,
            background: waveBarColor(i, slice.length),
            opacity: val > 0 ? 0.95 : 0.3,
          }}
        />
      ))}
    </span>
  );
}

export function AppShareMetric({
  model,
  widthPx,
  withTopApp,
}: Props & { widthPx: number; withTopApp: boolean }) {
  const { apps, totalAppCost, topApp, topAppPct, sourceName } = model;
  return (
    <>
      <span
        className="tb-appbar"
        style={{ width: `${widthPx}px` }}
        title={apps
          .map((a) => `${sourceName(a.appType)} ${formatMoney(String(a.cost))}`)
          .join(" · ")}
      >
        {apps.map((a) => (
          <span
            key={a.appType ?? "other"}
            style={{
              width: `${(totalAppCost > 0 ? (a.cost / totalAppCost) * 100 : 0).toFixed(1)}%`,
              background: a.color,
            }}
          />
        ))}
      </span>
      {withTopApp && topApp && (
        <span className="tb-muted">
          {sourceName(topApp.appType)} {topAppPct}%
        </span>
      )}
    </>
  );
}

export function CacheMetric({
  model,
  withRequests,
}: Props & { withRequests: boolean }) {
  const { cacheHitPct, summary } = model;
  return (
    <span className="tb-num">
      <span className="tb-muted">缓存</span>{" "}
      {cacheHitPct !== null ? `${cacheHitPct}%` : "—"}
      {withRequests && summary ? ` · ${summary.totalRequests}次` : ""}
    </span>
  );
}

/** Quota usage. `compact` (the notch) drops the bar and the countdown. */
export function QuotaMetric({
  model,
  compact = false,
}: Props & { compact?: boolean }) {
  const { cyclePace, activePlan, quotaMessage, quotaText, rollingLabel } =
    model;
  const title = cyclePace ? activePlan.name : quotaMessage;
  if (compact) {
    return (
      <span className="tb-num" title={title}>
        {quotaText}
      </span>
    );
  }
  return (
    <span className="tb-quota-inline tb-num" title={title}>
      {cyclePace && (
        <span className="tb-quota-track">
          <span
            className={`tb-quota-fill${model.quotaWarn ? " is-warn" : ""}`}
            style={{ width: `${model.quotaClamped}%` }}
          />
        </span>
      )}
      <span>{quotaText}</span>
      <span className="tb-muted" title={rollingLabel ?? "距离周期重置"}>
        {rollingLabel ?? formatShortCountdown(model.resetMs)}
      </span>
    </span>
  );
}

export function SpeedMetric({ model }: Props) {
  return <span className="tb-num">{model.speedText ?? "— t/s"}</span>;
}
