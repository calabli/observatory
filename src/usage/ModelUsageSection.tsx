import { memo, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Filter, Layers3 } from "lucide-react";
import type {
  ModelEffortStats,
  ModelStats,
  ModelTrendBucket,
} from "../types/usage";
import { effortLabel, effortToneClass } from "./effortDisplay";
import { modelDisplayName } from "./modelDisplay";
import { formatMoney, formatTokens } from "./ui";
import {
  OTHER_MODEL_COLOR,
  OTHER_MODELS_ID,
  aggregateEffortTotals,
  buildModelSeries,
  buildStackedModelSeries,
  MAX_STACKED_BARS,
  effortColor,
  extractTokenParts,
  groupEffortsByModel,
  hasTokenParts,
  modelCacheHitRate,
  modelMetricValue,
  rankModelsByMetric,
  type ModelUsageMetric,
  type StackedTrendBar,
  type TokenParts,
} from "./modelUsageShared";

const TOKEN_PART_COLORS = {
  input: "var(--accent-blue, #3d6ada)",
  output: "var(--accent-pink, #d45d8b)",
  cacheWrite: "var(--accent-orange, #d9822b)",
  cacheRead: "var(--accent-cyan, #2ea8c4)",
} as const;

export function formatModelMetric(
  value: number,
  metric: ModelUsageMetric,
): string {
  if (metric === "cost") return formatMoney(value);
  if (metric === "tokens") return formatTokens(Math.round(value));
  return `${Math.round(value).toLocaleString()} 次`;
}

function formatAxisTick(value: number, metric: ModelUsageMetric): string {
  if (metric === "cost") {
    return value >= 100
      ? `$${Math.round(value)}`
      : value >= 1
        ? `$${value.toFixed(1)}`
        : `$${value.toFixed(2)}`;
  }
  if (metric === "tokens") return formatTokens(Math.round(value));
  return Math.round(value).toLocaleString();
}

export function TokenPartsBar({
  parts,
  compact = false,
}: {
  parts: TokenParts;
  compact?: boolean;
}) {
  if (!hasTokenParts(parts)) return null;
  const title = `新增输入 ${formatTokens(parts.input)} · 输出 ${formatTokens(parts.output)} · 缓存写 ${formatTokens(parts.cacheWrite)} · 缓存读 ${formatTokens(parts.cacheRead)}`;
  return (
    <div
      className={"mu-token-bar" + (compact ? " is-compact" : "")}
      title={title}
      aria-label={title}
    >
      {parts.input > 0 && (
        <span
          style={{
            flexGrow: parts.input,
            background: TOKEN_PART_COLORS.input,
          }}
        />
      )}
      {parts.output > 0 && (
        <span
          style={{
            flexGrow: parts.output,
            background: TOKEN_PART_COLORS.output,
          }}
        />
      )}
      {parts.cacheWrite > 0 && (
        <span
          style={{
            flexGrow: parts.cacheWrite,
            background: TOKEN_PART_COLORS.cacheWrite,
          }}
        />
      )}
      {parts.cacheRead > 0 && (
        <span
          style={{
            flexGrow: parts.cacheRead,
            background: TOKEN_PART_COLORS.cacheRead,
          }}
        />
      )}
    </div>
  );
}

export function ModelStackedSvg({
  bars,
  metric,
  stackMode,
  focusedId,
  compact = false,
  onHoverBar,
}: {
  bars: StackedTrendBar[];
  metric: ModelUsageMetric;
  stackMode: "abs" | "pct";
  focusedId: string | null;
  compact?: boolean;
  onHoverBar?: (bar: StackedTrendBar | null) => void;
}) {
  const W = compact ? 220 : 620;
  const H = compact ? 74 : 218;
  const padL = compact ? 4 : 52;
  const padR = compact ? 4 : 12;
  const padT = compact ? 6 : 16;
  const padB = compact ? 4 : 28;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const maxY =
    stackMode === "pct"
      ? 100
      : Math.max(1e-6, ...bars.map((b) => b.total)) * 1.14;
  const count = Math.max(1, bars.length);
  const step = plotW / count;
  const barW = Math.max(
    compact ? 4 : 6,
    Math.min(compact ? 18 : 38, step * 0.62),
  );
  const labelStride = Math.max(1, Math.ceil(bars.length / 8));

  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      className={"mu-stacked-svg" + (compact ? " is-compact" : "")}
      role="img"
      aria-label="按模型切分的用量趋势图"
      onMouseLeave={() => onHoverBar?.(null)}
    >
      {!compact &&
        [0, 1, 2, 3, 4].map((g) => {
          const y = padT + (plotH * g) / 4;
          const v = maxY * (1 - g / 4);
          return (
            <g key={g}>
              <line
                x1={padL}
                y1={y}
                x2={W - padR}
                y2={y}
                className="mu-grid-line"
              />
              <text x={padL - 8} y={y + 4} textAnchor="end" className="mu-axis">
                {stackMode === "pct"
                  ? `${Math.round(v)}%`
                  : formatAxisTick(v, metric)}
              </text>
            </g>
          );
        })}

      {bars.map((bar, idx) => {
        const cx = padL + step * idx + step / 2;
        const x = cx - barW / 2;
        let accY = padT + plotH;
        const showLabel =
          !compact && (idx % labelStride === 0 || idx === bars.length - 1);

        return (
          <g key={bar.date + idx} onMouseEnter={() => onHoverBar?.(bar)}>
            {/* Invisible hover target covering the full column */}
            <rect
              x={padL + step * idx}
              y={padT}
              width={step}
              height={plotH}
              fill="transparent"
            />
            {bar.segments.length === 0 ? (
              <rect
                x={x}
                y={padT + plotH - 2}
                width={barW}
                height={2}
                rx={1}
                className="mu-empty-bar"
              />
            ) : (
              bar.segments.map((seg) => {
                const normVal = stackMode === "pct" ? seg.pct : seg.value;
                const h = Math.max(0, (normVal / maxY) * plotH);
                const drawH = h > 0.4 ? Math.max(1.5, h - 0.6) : 0;
                const y = accY - h;
                accY = y;
                const dimmed = focusedId !== null && focusedId !== seg.id;
                return (
                  <rect
                    key={seg.id}
                    x={x}
                    y={y}
                    width={barW}
                    height={drawH}
                    rx={compact ? 1 : 2}
                    fill={seg.color}
                    className={"mu-bar-seg" + (dimmed ? " is-dimmed" : "")}
                  >
                    <title>
                      {bar.title} · {seg.label}：
                      {formatModelMetric(seg.value, metric)} (
                      {seg.pct.toFixed(1)}%)
                    </title>
                  </rect>
                );
              })
            )}
            {showLabel && (
              <text x={cx} y={H - 8} textAnchor="middle" className="mu-axis">
                {bar.label}
              </text>
            )}
          </g>
        );
      })}
    </svg>
  );
}

export const ModelUsageSection = memo(function ModelUsageSection({
  title = "模型用量分布与趋势",
  subtitle,
  models,
  modelEfforts,
  modelTrends,
  metric,
  onMetricChange,
  activeModelFilter,
  onFilterModel,
  showTopBurner = false,
  loading = false,
}: {
  title?: string;
  subtitle?: string;
  models: ModelStats[];
  modelEfforts: ModelEffortStats[];
  modelTrends: ModelTrendBucket[];
  metric: ModelUsageMetric;
  onMetricChange: (m: ModelUsageMetric) => void;
  activeModelFilter?: string;
  onFilterModel?: (modelId: string) => void;
  showTopBurner?: boolean;
  loading?: boolean;
}) {
  const [stackMode, setStackMode] = useState<"abs" | "pct">("abs");
  const [rankMode, setRankMode] = useState<"model" | "effort">("model");
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [expandedModel, setExpandedModel] = useState<string | null>(null);
  const [showAllRows, setShowAllRows] = useState(false);
  const [hoveredBar, setHoveredBar] = useState<StackedTrendBar | null>(null);

  const { series, colorByModel, total } = useMemo(
    () => buildModelSeries(models, metric, modelDisplayName, 5),
    [models, metric],
  );

  const stackedBars = useMemo(
    () => buildStackedModelSeries(modelTrends, series, metric),
    [modelTrends, series, metric],
  );

  const rankedModels = useMemo(
    () => rankModelsByMetric(models, metric),
    [models, metric],
  );

  const rankedEfforts = useMemo(
    () => rankModelsByMetric(modelEfforts, metric),
    [modelEfforts, metric],
  );

  const effortsByModel = useMemo(
    () => groupEffortsByModel(modelEfforts),
    [modelEfforts],
  );

  const effortTotals = useMemo(
    () => aggregateEffortTotals(modelEfforts, metric),
    [modelEfforts, metric],
  );

  const topBurner = useMemo(() => {
    if (!showTopBurner || rankedEfforts.length === 0 || total <= 0) return null;
    const first = rankedEfforts[0];
    const val = modelMetricValue(first, metric);
    const pct = (val / total) * 100;
    return {
      model: first.model,
      effort: first.reasoningEffort,
      value: val,
      pct,
    };
  }, [showTopBurner, rankedEfforts, total, metric]);

  const effectiveFocused =
    focusedId && series.some((s) => s.id === focusedId) ? focusedId : null;

  const rowLimit = 6;
  const visibleModels = showAllRows
    ? rankedModels
    : rankedModels.slice(0, rowLimit);
  const visibleEfforts = showAllRows
    ? rankedEfforts
    : rankedEfforts.slice(0, rowLimit);
  const totalRowCount =
    rankMode === "model" ? rankedModels.length : rankedEfforts.length;

  return (
    <section
      className="panel section-gap mu-section"
      aria-label={title}
      data-model-usage-section
    >
      <div className="panel-head mu-head">
        <div>
          <h2 className="mu-title">
            <Layers3 size={15} aria-hidden="true" />
            {title}
          </h2>
          {subtitle && <p className="mu-subtitle muted">{subtitle}</p>}
        </div>
        <div className="panel-actions mu-head-actions">
          {effectiveFocused && (
            <button
              type="button"
              className="mu-focus-chip"
              onClick={() => setFocusedId(null)}
            >
              聚焦：
              {effectiveFocused === OTHER_MODELS_ID
                ? "其他模型"
                : modelDisplayName(effectiveFocused)}
              <span>×</span>
            </button>
          )}
          <div className="segmented" role="group" aria-label="模型用量指标">
            {(
              [
                ["cost", "费用"],
                ["tokens", "Token"],
                ["requests", "请求"],
              ] as [ModelUsageMetric, string][]
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                aria-pressed={metric === key}
                onClick={() => onMetricChange(key)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {loading && models.length === 0 ? (
        <p className="hint" role="status">
          正在读取模型用量分布…
        </p>
      ) : models.length === 0 ? (
        <p className="hint">当前筛选范围内暂无模型用量记录。</p>
      ) : (
        <>
          {topBurner && (
            <div className="mu-top-burner">
              <span>
                首要消耗来源：
                <strong>{modelDisplayName(topBurner.model)}</strong>
                {topBurner.effort && (
                  <span
                    className={`usage-effort-pill ${effortToneClass(topBurner.effort)}`}
                  >
                    {effortLabel(topBurner.effort)}
                  </span>
                )}
              </span>
              <span className="tabular-nums">
                {formatModelMetric(topBurner.value, metric)} · 占本周期{" "}
                <b>{topBurner.pct.toFixed(1)}%</b>
              </span>
            </div>
          )}

          <div className="mu-grid">
            {/* Left: Model Stacked Trend */}
            <div className="mu-card mu-trend-card">
              <div className="mu-card-head">
                <div>
                  <h3>按模型切分的时间趋势</h3>
                  <small className="muted">
                    点击图例高亮单模型，悬停柱体查看该时段各模型消耗
                    {modelTrends.length > MAX_STACKED_BARS &&
                      "；范围较长，每根柱体合并多天"}
                  </small>
                </div>
                <div className="segmented" role="group" aria-label="堆叠方式">
                  <button
                    type="button"
                    aria-pressed={stackMode === "abs"}
                    onClick={() => setStackMode("abs")}
                  >
                    堆叠值
                  </button>
                  <button
                    type="button"
                    aria-pressed={stackMode === "pct"}
                    onClick={() => setStackMode("pct")}
                  >
                    100% 占比
                  </button>
                </div>
              </div>

              <div className="mu-legend" role="list" aria-label="模型图例">
                {series.map((item) => {
                  const active = effectiveFocused === item.id;
                  const dimmed = effectiveFocused !== null && !active;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className={
                        "mu-legend-chip" +
                        (active ? " is-active" : "") +
                        (dimmed ? " is-dimmed" : "")
                      }
                      aria-pressed={active}
                      onClick={() =>
                        setFocusedId((prev) =>
                          prev === item.id ? null : item.id,
                        )
                      }
                    >
                      <i style={{ background: item.color }} />
                      <span>{item.label}</span>
                      <small className="tabular-nums">
                        {item.sharePct.toFixed(0)}%
                      </small>
                    </button>
                  );
                })}
              </div>

              {stackedBars.length > 0 ? (
                <ModelStackedSvg
                  bars={stackedBars}
                  metric={metric}
                  stackMode={stackMode}
                  focusedId={effectiveFocused}
                  onHoverBar={setHoveredBar}
                />
              ) : (
                <p className="hint">暂无按模型切分的时间序列数据。</p>
              )}

              <div className="mu-readout tabular-nums">
                {hoveredBar ? (
                  <>
                    <span className="mu-readout-detail">
                      <b>{hoveredBar.title}</b>：
                      {hoveredBar.segments.length > 0
                        ? hoveredBar.segments
                            .slice(0, 3)
                            .map(
                              (s) =>
                                `${s.label} ${formatModelMetric(s.value, metric)}`,
                            )
                            .join(" · ")
                        : "无记录"}
                    </span>
                    <b>{formatModelMetric(hoveredBar.total, metric)}</b>
                  </>
                ) : (
                  <>
                    <span className="muted">
                      悬停柱体查看单时段各模型精确消耗
                    </span>
                    <b>合计 {formatModelMetric(total, metric)}</b>
                  </>
                )}
              </div>
            </div>

            {/* Right: Model Ranking + Token 4-part + Effort Expand */}
            <div className="mu-card mu-rank-card">
              <div className="mu-card-head">
                <div>
                  <h3>模型用量排行</h3>
                  <small className="muted">
                    {rankMode === "model"
                      ? "点击行展开 Token 四段构成与思考等级细分"
                      : "按「模型 × 思考等级」直接排行"}
                  </small>
                </div>
                <div className="segmented" role="group" aria-label="排行维度">
                  <button
                    type="button"
                    aria-pressed={rankMode === "model"}
                    onClick={() => {
                      setRankMode("model");
                      setShowAllRows(false);
                    }}
                  >
                    按模型
                  </button>
                  <button
                    type="button"
                    aria-pressed={rankMode === "effort"}
                    onClick={() => {
                      setRankMode("effort");
                      setShowAllRows(false);
                    }}
                  >
                    模型 × 等级
                  </button>
                </div>
              </div>

              <div className="mu-rank-list">
                {rankMode === "model"
                  ? visibleModels.map((m) => {
                      const val = modelMetricValue(m, metric);
                      const pct = total > 0 ? (val / total) * 100 : 0;
                      const color =
                        colorByModel.get(m.model) ?? OTHER_MODEL_COLOR;
                      const parts = extractTokenParts(m);
                      const hit = modelCacheHitRate(parts);
                      const modelEffs = effortsByModel.get(m.model) ?? [];
                      const expanded = expandedModel === m.model;
                      const dimmed =
                        effectiveFocused !== null &&
                        ((effectiveFocused === OTHER_MODELS_ID &&
                          colorByModel.has(m.model)) ||
                          (effectiveFocused !== OTHER_MODELS_ID &&
                            effectiveFocused !== m.model));
                      const isFiltered = activeModelFilter === m.model;

                      return (
                        <div
                          key={m.model}
                          className={
                            "mu-rank-item" +
                            (expanded ? " is-expanded" : "") +
                            (dimmed ? " is-dimmed" : "")
                          }
                        >
                          <button
                            type="button"
                            className="mu-rank-trigger"
                            aria-expanded={expanded}
                            onClick={() =>
                              setExpandedModel((prev) =>
                                prev === m.model ? null : m.model,
                              )
                            }
                          >
                            <div className="mu-rank-top">
                              <span className="mu-rank-name">
                                {expanded ? (
                                  <ChevronDown size={13} />
                                ) : (
                                  <ChevronRight size={13} />
                                )}
                                <i style={{ background: color }} />
                                <span title={m.model}>
                                  {modelDisplayName(m.model)}
                                </span>
                              </span>
                              <span className="mu-rank-val tabular-nums">
                                <b>{formatModelMetric(val, metric)}</b>
                                <small>{pct.toFixed(1)}%</small>
                              </span>
                            </div>
                            <div className="mu-meter" aria-hidden="true">
                              <span
                                style={{
                                  width: `${Math.min(100, pct)}%`,
                                  background: color,
                                }}
                              />
                            </div>
                          </button>

                          {expanded && (
                            <div className="mu-rank-detail">
                              <div className="mu-detail-row tabular-nums">
                                <span className="muted">
                                  Token 四段构成（总{" "}
                                  {formatTokens(m.totalTokens)}）
                                </span>
                                <span>
                                  {hit !== null
                                    ? `缓存命中 ${hit.toFixed(1)}%`
                                    : `${m.requestCount.toLocaleString()} 次请求`}
                                </span>
                              </div>
                              <TokenPartsBar parts={parts} />
                              <div className="mu-parts-legend tabular-nums">
                                <span>
                                  <i
                                    style={{
                                      background: TOKEN_PART_COLORS.input,
                                    }}
                                  />
                                  输入 {formatTokens(parts.input)}
                                </span>
                                <span>
                                  <i
                                    style={{
                                      background: TOKEN_PART_COLORS.output,
                                    }}
                                  />
                                  输出 {formatTokens(parts.output)}
                                </span>
                                <span>
                                  <i
                                    style={{
                                      background: TOKEN_PART_COLORS.cacheWrite,
                                    }}
                                  />
                                  写 {formatTokens(parts.cacheWrite)}
                                </span>
                                <span>
                                  <i
                                    style={{
                                      background: TOKEN_PART_COLORS.cacheRead,
                                    }}
                                  />
                                  读 {formatTokens(parts.cacheRead)}
                                </span>
                              </div>

                              {modelEffs.length > 0 && (
                                <div className="mu-effort-chips">
                                  {modelEffs.map((ef, i) => (
                                    <span
                                      key={(ef.reasoningEffort ?? "none") + i}
                                      className="mu-effort-chip tabular-nums"
                                    >
                                      <span
                                        className={`usage-effort-pill ${effortToneClass(ef.reasoningEffort)}`}
                                      >
                                        {effortLabel(ef.reasoningEffort)}
                                      </span>
                                      <b>{formatMoney(ef.totalCost)}</b>
                                      <small>
                                        {formatTokens(ef.totalTokens)} ·{" "}
                                        {ef.requestCount}次
                                      </small>
                                    </span>
                                  ))}
                                </div>
                              )}

                              {onFilterModel && (
                                <div className="mu-detail-actions">
                                  <button
                                    type="button"
                                    className="text-button mu-filter-btn"
                                    onClick={() =>
                                      onFilterModel(isFiltered ? "" : m.model)
                                    }
                                  >
                                    <Filter size={11} />
                                    {isFiltered
                                      ? "取消该模型筛选"
                                      : "联动筛选此模型"}
                                  </button>
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })
                  : visibleEfforts.map((row, idx) => {
                      const val = modelMetricValue(row, metric);
                      const pct = total > 0 ? (val / total) * 100 : 0;
                      const mColor =
                        colorByModel.get(row.model) ?? OTHER_MODEL_COLOR;
                      const eColor = effortColor(row.reasoningEffort);
                      const parts = extractTokenParts(row);
                      return (
                        <div
                          key={`${row.model}-${row.reasoningEffort ?? ""}-${idx}`}
                          className="mu-rank-item mu-effort-row"
                        >
                          <div className="mu-rank-top">
                            <span className="mu-rank-name">
                              <i style={{ background: mColor }} />
                              <span title={row.model}>
                                {modelDisplayName(row.model)}
                              </span>
                              <span
                                className={`usage-effort-pill ${effortToneClass(row.reasoningEffort)}`}
                              >
                                {effortLabel(row.reasoningEffort)}
                              </span>
                            </span>
                            <span className="mu-rank-val tabular-nums">
                              <b>{formatModelMetric(val, metric)}</b>
                              <small>{pct.toFixed(1)}%</small>
                            </span>
                          </div>
                          <div className="mu-meter" aria-hidden="true">
                            <span
                              style={{
                                width: `${Math.min(100, pct)}%`,
                                background: eColor,
                              }}
                            />
                          </div>
                          <div className="mu-effort-row-sub muted tabular-nums">
                            <span>
                              {formatTokens(row.totalTokens)} Token ·{" "}
                              {row.requestCount.toLocaleString()} 次
                            </span>
                            {hasTokenParts(parts) && (
                              <span>
                                命中{" "}
                                {(modelCacheHitRate(parts) ?? 0).toFixed(0)}%
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}
              </div>

              {totalRowCount > rowLimit && (
                <button
                  type="button"
                  className="text-button mu-more-btn"
                  onClick={() => setShowAllRows((v) => !v)}
                >
                  {showAllRows ? "收起" : `展开全部 ${totalRowCount} 项`}
                </button>
              )}
            </div>
          </div>

          {/* Bottom Reasoning Effort Structure Strip */}
          {effortTotals.hasRecordedEfforts && effortTotals.items.length > 0 && (
            <div className="mu-effort-summary">
              <div className="mu-effort-summary-head">
                <div>
                  <strong>思考等级（Reasoning Effort）总消耗结构</strong>
                  <span className="muted">
                    高档位（Max / Xhigh / High）占比{" "}
                    <b className="tabular-nums">
                      {effortTotals.highTierSharePct.toFixed(1)}%
                    </b>
                  </span>
                </div>
                <span className="muted tabular-nums">
                  合计 {formatModelMetric(effortTotals.totalValue, metric)}
                </span>
              </div>
              <div className="mu-effort-capsule" aria-hidden="true">
                {effortTotals.items.map((item) => (
                  <span
                    key={item.key || "none"}
                    style={{
                      flexGrow: Math.max(0.01, item.sharePct),
                      background: item.color,
                    }}
                    title={`${effortLabel(item.key || null)}: ${item.sharePct.toFixed(1)}%`}
                  />
                ))}
              </div>
              <div className="mu-effort-grid">
                {effortTotals.items.map((item) => (
                  <div
                    key={item.key || "none"}
                    className="mu-effort-stat tabular-nums"
                  >
                    <div className="mu-effort-stat-top">
                      <span>
                        <i style={{ background: item.color }} />
                        {effortLabel(item.key || null)}
                      </span>
                      <small className="muted">
                        {item.sharePct.toFixed(1)}%
                      </small>
                    </div>
                    <div className="mu-effort-stat-val">
                      <b>
                        {formatModelMetric(
                          metric === "cost"
                            ? item.cost
                            : metric === "tokens"
                              ? item.tokens
                              : item.requests,
                          metric,
                        )}
                      </b>
                      <small className="muted">
                        {item.requests.toLocaleString()} 次
                      </small>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
});
