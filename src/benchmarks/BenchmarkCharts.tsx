import React, {
  useId,
  useMemo,
  useState,
  useLayoutEffect,
  useRef,
} from "react";
import {
  benchmarkCountryLabel,
  benchmarkCreatorCountry,
  benchmarkCreatorLabel,
  type BenchmarkCountryCode,
} from "./benchmarkCreatorCountries";
import { BENCHMARK_FLAGS } from "./benchmarkFlags";
import { formatTokens } from "../usage/ui";
import {
  blendedPrice1m,
  computeParetoFrontier,
  creatorColor,
  effectiveTps,
  effectiveTtftS,
  formatPrice1m,
  formatScore,
  formatSeconds,
  formatTps,
  getDimensionScore,
  parseModelVariant,
  shortModelLabel,
  type BenchmarkDimensionKey,
  type BenchmarkModel,
  type LocalModelMatch,
} from "./benchmarksShared";

export type BenchmarkChartMode = "bar" | "price" | "speed";
export type BarLimitOption = 20 | 35 | 0;

const usageMetrics = {
  requests: "请求次数",
  totalTokens: "Token",
  totalCostUsd: "费用",
} as const;
type UsageMetric = keyof typeof usageMetrics;
function usageText(value: number, metric: UsageMetric) {
  if (metric === "totalTokens") return formatTokens(value);
  if (metric === "totalCostUsd")
    return (
      "$" +
      value.toLocaleString("en-US", {
        minimumFractionDigits: 2,
        maximumFractionDigits: value < 1 ? 4 : 2,
      })
    );
  return value.toLocaleString("en-US");
}

function useUsageTooltip(
  onHover: (id: string | null) => void,
  matches: Map<string, LocalModelMatch>,
  unknownTier: Map<string, LocalModelMatch>,
  ready: boolean,
) {
  const [target, setTarget] = useState<{
    model: BenchmarkModel;
    element: SVGGraphicsElement;
  } | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const close = React.useCallback(() => {
    setTarget(null);
    onHover(null);
  }, [onHover]);
  useLayoutEffect(() => {
    const tip = ref.current;
    if (!target || !tip) return;
    if (!target.element.isConnected) {
      close();
      return;
    }
    const anchor = target.element.getBoundingClientRect();
    const x = anchor.left + anchor.width / 2;
    const y = anchor.top + anchor.height / 2;
    const left =
      x + 16 + tip.offsetWidth <= window.innerWidth - 8
        ? x + 16
        : x - 16 - tip.offsetWidth;
    tip.style.left =
      Math.max(8, Math.min(left, window.innerWidth - tip.offsetWidth - 8)) +
      "px";
    tip.style.top =
      Math.max(
        8,
        Math.min(
          y - tip.offsetHeight / 2,
          window.innerHeight - tip.offsetHeight - 8,
        ),
      ) + "px";
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("keydown", escape);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("keydown", escape);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [target, close, matches, ready]);
  const match = target && matches.get(target.model.id);
  const unknown =
    target && unknownTier.get(parseModelVariant(target.model).familyKey);
  const tooltip = target && (
    <div className="bm-point-tip" role="tooltip" ref={ref}>
      <strong>{target.model.name}</strong>
      <small>
        {benchmarkCreatorLabel(target.model.creatorName)} · 全部设备
      </small>
      {match ? (
        <dl>
          {(Object.keys(usageMetrics) as UsageMetric[]).map((key) => (
            <React.Fragment key={key}>
              <dt>{usageMetrics[key]}</dt>
              <dd>{usageText(match[key], key)}</dd>
            </React.Fragment>
          ))}
        </dl>
      ) : (
        <span>{ready ? "当前周期未匹配到用量" : "用量数据暂不可用"}</span>
      )}
      {unknown && (
        <small>
          同模型另有等级未知：{usageText(unknown.requests, "requests")} 次 ·{" "}
          {usageText(unknown.totalTokens, "totalTokens")} Token ·{" "}
          {usageText(unknown.totalCostUsd, "totalCostUsd")}
        </small>
      )}
    </div>
  );
  function show(model: BenchmarkModel, element: SVGGraphicsElement) {
    onHover(model.id);
    setTarget({ model, element });
  }
  return { tooltip, show, close };
}
interface BenchmarkChartProps {
  globalRanks: ReadonlyMap<string, number>;
  usageReady: boolean;
  rangeControl: React.ReactNode;
  models: BenchmarkModel[];
  dimension: BenchmarkDimensionKey;
  dimensionLabel: string;
  chartMode: BenchmarkChartMode;
  onChangeChartMode: (mode: BenchmarkChartMode) => void;
  selectedId: string | null;
  onSelectModel: (id: string) => void;
  comparedIds?: ReadonlySet<string>;
  onToggleCompare?: (id: string) => void;
  onlyCompared?: boolean;
  localMatches: Map<string, LocalModelMatch>;
  /** Usage per family key whose effort tier was not recorded. */
  unknownTier: Map<string, LocalModelMatch>;
}

interface PlotItem {
  id: string;
  model: BenchmarkModel;
  x: number;
  y: number;
  cx: number;
  cy: number;
  country: BenchmarkCountryCode;
  /** Vendor colour: colour shows the vendor, the flag or code shows the country. */
  color: string;
  isUsed: boolean;
  isPareto: boolean;
}

function countryMark(code: BenchmarkCountryCode): string {
  return code === "ZZ" ? "?" : code;
}

/** Vendors in the chart, most models first, with the colour of their bars or points. */
function vendorLegend(names: readonly string[], max = 8) {
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, max)
    .map(([name]) => ({ name, color: creatorColor(name) }));
}

function VendorLegendItems({
  vendors,
}: {
  vendors: ReturnType<typeof vendorLegend>;
}) {
  return (
    <>
      {vendors.map((v) => (
        <span key={v.name} className="bm-legend-item">
          <i style={{ background: v.color }} />
          {v.name}
        </span>
      ))}
    </>
  );
}

function UsageLegend({ used, total }: { used: number; total: number }) {
  return (
    <span className="bm-legend-item">
      <b className="bm-used-check">✓</b> 任一设备用过 {used} / {total}
    </span>
  );
}

function ChartCountryLegend({
  id,
  countries,
  showFlags = false,
}: {
  id: string;
  countries: readonly BenchmarkCountryCode[];
  showFlags?: boolean;
}) {
  return (
    <ul
      id={id}
      className="bm-country-legend"
      role="list"
      aria-label="国家 / 地区图例"
    >
      {countries.map((code) => {
        const flag = showFlags ? BENCHMARK_FLAGS[code] : null;
        return (
          <li key={code} className="bm-country-legend-item">
            {flag ? (
              <img
                className="bm-country-flag"
                src={flag}
                alt=""
                width={20}
                height={15}
              />
            ) : (
              <span className="bm-country-code">{countryMark(code)}</span>
            )}
            {benchmarkCountryLabel(code)}
          </li>
        );
      })}
    </ul>
  );
}

const SCATTER_W = 860;
const SCATTER_H = 310;
const PAD_L = 52;
const PAD_R = 24;
const PAD_T = 22;
const PAD_B = 40;
const PLOT_W = SCATTER_W - PAD_L - PAD_R;
const PLOT_H = SCATTER_H - PAD_T - PAD_B;

export function BenchmarkChartsPanel({
  globalRanks,
  usageReady,
  rangeControl,
  models,
  dimension,
  dimensionLabel,
  chartMode,
  onChangeChartMode,
  selectedId,
  onSelectModel,
  comparedIds,
  onToggleCompare,
  onlyCompared = false,
  localMatches,
  unknownTier,
}: BenchmarkChartProps) {
  const [metric, setMetric] = useState<UsageMetric>("requests");
  const [chartLimit, setChartLimit] = useState<BarLimitOption>(20);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const comparedCount = comparedIds?.size ?? 0;

  return (
    <section className="panel bm-chart-panel">
      <div className="bm-chart-head">
        <div>
          <h3 className="bm-chart-title">
            {chartMode === "bar"
              ? `${dimensionLabel}排行柱形图`
              : `${dimensionLabel} × ${chartMode === "price" ? "综合单价（对数轴）" : "输出速度（tok/s）"}`}
            {onlyCompared && comparedCount > 0 && (
              <span className="bm-chart-scope-badge">
                仅看已选 {comparedCount} 项
              </span>
            )}
          </h3>
          <p className="bm-chart-sub">
            {chartMode === "bar"
              ? "悬停柱子高亮同模型全部等级，按住 Cmd/Ctrl 点击可快捷加入多选对比"
              : `虚线为帕累托前沿（${chartMode === "price" ? "越靠左上性价比越高" : "越靠右上又快又强"}），按住 Cmd/Ctrl 点击散点可多选对比`}
          </p>
        </div>
        <div className="bm-chart-controls">
          <div className="markets-pill-group">
            <button
              type="button"
              className={`markets-pill-btn ${chartMode === "bar" ? "active" : ""}`}
              onClick={() => onChangeChartMode("bar")}
            >
              排行柱形图
            </button>
            <button
              type="button"
              className={`markets-pill-btn ${chartMode === "price" ? "active" : ""}`}
              onClick={() => onChangeChartMode("price")}
            >
              性价比散点
            </button>
            <button
              type="button"
              className={`markets-pill-btn ${chartMode === "speed" ? "active" : ""}`}
              onClick={() => onChangeChartMode("speed")}
            >
              速度散点
            </button>
          </div>
          {rangeControl}
          {chartMode === "bar" && (
            <div
              className="markets-pill-group"
              role="group"
              aria-label="用量指标"
            >
              {(Object.keys(usageMetrics) as UsageMetric[]).map((key) => (
                <button
                  type="button"
                  key={key}
                  aria-pressed={metric === key}
                  className={`markets-pill-btn ${metric === key ? "active" : ""}`}
                  onClick={() => setMetric(key)}
                >
                  {usageMetrics[key]}
                </button>
              ))}
            </div>
          )}
          {!onlyCompared && (
            <div className="markets-pill-group">
              {(
                [
                  [20, "Top 20"],
                  [35, "Top 35"],
                  [0, "全部"],
                ] as const
              ).map(([limit, label]) => (
                <button
                  key={limit}
                  type="button"
                  className={`markets-pill-btn ${chartLimit === limit ? "active" : ""}`}
                  onClick={() => setChartLimit(limit)}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {chartMode === "bar" ? (
        <OfficialBarChart
          metric={metric}
          globalRanks={globalRanks}
          usageReady={usageReady}
          models={models}
          dimension={dimension}
          dimensionLabel={dimensionLabel}
          limit={onlyCompared ? 0 : chartLimit}
          hoveredId={hoveredId}
          onHover={setHoveredId}
          selectedId={selectedId}
          onSelectModel={onSelectModel}
          comparedIds={comparedIds}
          onToggleCompare={onToggleCompare}
          localMatches={localMatches}
          unknownTier={unknownTier}
        />
      ) : (
        <ScatterPlot
          usageReady={usageReady}
          models={models}
          dimension={dimension}
          dimensionLabel={dimensionLabel}
          axisMode={chartMode}
          limit={onlyCompared ? 0 : chartLimit}
          hoveredId={hoveredId}
          onHover={setHoveredId}
          selectedId={selectedId}
          onSelectModel={onSelectModel}
          comparedIds={comparedIds}
          onToggleCompare={onToggleCompare}
          localMatches={localMatches}
          unknownTier={unknownTier}
        />
      )}
    </section>
  );
}

function OfficialBarChart({
  metric,
  globalRanks,
  usageReady,
  models,
  dimension,
  dimensionLabel,
  limit,
  hoveredId,
  onHover,
  selectedId,
  onSelectModel,
  comparedIds,
  onToggleCompare,
  localMatches,
  unknownTier,
}: {
  metric: UsageMetric;
  globalRanks: ReadonlyMap<string, number>;
  usageReady: boolean;
  models: BenchmarkModel[];
  dimension: BenchmarkDimensionKey;
  dimensionLabel: string;
  limit: BarLimitOption;
  hoveredId: string | null;
  onHover: (id: string | null) => void;
  selectedId: string | null;
  onSelectModel: (id: string) => void;
  comparedIds?: ReadonlySet<string>;
  onToggleCompare?: (id: string) => void;
  localMatches: Map<string, LocalModelMatch>;
  /** Usage per family key whose effort tier was not recorded. */
  unknownTier: Map<string, LocalModelMatch>;
}) {
  const { tooltip, show, close } = useUsageTooltip(
    onHover,
    localMatches,
    unknownTier,
    usageReady,
  );
  const legendId = useId();
  const { bars, maxY, yTicks, countries, totalScored } = useMemo(() => {
    const scored = models
      .map((model) => ({
        model,
        score: getDimensionScore(model, dimension),
        parsed: parseModelVariant(model),
      }))
      .filter(
        (
          x,
        ): x is {
          model: BenchmarkModel;
          score: number;
          parsed: ReturnType<typeof parseModelVariant>;
        } => x.score != null && x.score > 0,
      )
      .sort(
        (a, b) => b.score - a.score || a.model.name.localeCompare(b.model.name),
      );

    const total = scored.length;
    const sliced =
      limit > 0
        ? [
            ...scored.slice(0, limit),
            ...scored
              .slice(limit)
              .filter(
                (s) =>
                  (comparedIds?.has(s.model.id) ?? false) ||
                  s.model.id === selectedId,
              ),
          ]
        : scored;
    if (sliced.length === 0) {
      return {
        bars: [] as Array<{
          model: BenchmarkModel;
          score: number;
          familyKey: string;
          label: string;
          country: BenchmarkCountryCode;
          color: string;
          isUsed: boolean;
        }>,
        maxY: 100,
        yTicks: [] as number[],
        countries: [] as BenchmarkCountryCode[],
        totalScored: 0,
      };
    }

    const peak = Math.max(...sliced.map((s) => s.score));
    const step = peak <= 30 ? 5 : peak <= 80 ? 10 : 20;
    const topY = Math.ceil((peak * 1.1) / step) * step;
    const ticks: number[] = [];
    for (let v = 0; v <= topY; v += step) ticks.push(v);

    const items = sliced.map(({ model, score, parsed }) => ({
      model,
      score,
      familyKey: parsed.familyKey,
      label: shortModelLabel(model),
      country: benchmarkCreatorCountry(model.creatorName),
      color: creatorColor(model.creatorName),
      isUsed: localMatches.has(model.id),
    }));

    return {
      bars: items,
      maxY: topY,
      yTicks: ticks,
      countries: [...new Set(items.map((bar) => bar.country))],
      totalScored: total,
    };
  }, [models, dimension, limit, localMatches, comparedIds, selectedId]);

  const usageStats = useMemo(() => {
    const entries = [...localMatches.entries()].sort(
      (a, b) => b[1][metric] - a[1][metric],
    );
    const ranks = new Map<string, number>();
    let total = 0,
      rank = 0;
    entries.forEach(([id, match], index) => {
      const amount = match[metric];
      if (amount <= 0) return;
      total += amount;
      if (!index || amount !== entries[index - 1][1][metric]) rank = index + 1;
      ranks.set(id, rank);
    });
    for (const usage of unknownTier.values()) total += usage[metric];
    return { total, ranks };
  }, [localMatches, unknownTier, metric]);
  if (bars.length === 0) {
    return (
      <div className="bm-chart-empty">
        当前筛选条件下暂无具备「{dimensionLabel}」评分的模型。
      </div>
    );
  }

  const activeBar =
    bars.find((b) => b.model.id === hoveredId) ??
    bars.find((b) => b.model.id === selectedId) ??
    null;
  const focusFamilyKey = hoveredId
    ? (bars.find((b) => b.model.id === hoveredId)?.familyKey ?? null)
    : null;
  const hasVisibleCompared = bars.some(
    (b) => comparedIds?.has(b.model.id) ?? false,
  );

  const unknownRows = [
    ...new Map(
      bars.map((bar) => [
        bar.familyKey,
        parseModelVariant(bar.model).familyName,
      ]),
    ),
  ].flatMap(([key, name]) => {
    const usage = unknownTier.get(key);
    return usage ? [{ key, name, usage }] : [];
  });

  const padL = 104;
  const values = bars.map((b) => localMatches.get(b.model.id)?.[metric] ?? 0);
  const peak = Math.max(...values);
  const step = Math.max(
    metric === "totalCostUsd" ? 0.0001 : 1,
    10 ** Math.floor(Math.log10(peak / 4)),
  );
  const axisMax = Math.max(1, Math.ceil(peak / (4 * step))) * 4 * step;
  const padR = peak > 0 ? 78 : 24;
  const usedCount = bars.filter((bar) => bar.isUsed).length;
  const hasUsage = usedCount > 0;
  const usageRow = hasUsage ? 28 : 0;
  const padB = 162 + usageRow;
  const chartH = 215;
  // Keep every bar comfortably wide; scroll horizontally when showing >22 bars
  const slotW = bars.length <= 20 ? 40 : 34;
  const svgW = Math.max(820, padL + padR + bars.length * slotW);
  const actualSlot = (svgW - padL - padR) / bars.length;
  const barW = Math.min(50, actualSlot - (hasUsage ? 12 : 8));
  // The flag sits on top of its bar (never inside it), so bar height stays the score.
  const flagW = Math.min(barW, 24);
  const flagH = flagW * 0.75;
  const flagGap = hasUsage ? 6 : 3;
  const flagClipId = `${legendId}-flag`;
  // 2 px rounded corners in the flag's normalized bounds.
  const cornerX = 2 / flagW;
  const cornerY = 2 / flagH;
  // Room above the tallest bar for its flag, score and markers.
  const padT = 28 + flagH + flagGap;
  const baseline = padT + chartH;
  const totalH = padT + chartH + padB;

  const yPos = (val: number) => padT + (1 - val / maxY) * chartH;

  const points = values.map((value, index) => ({
    x: padL + actualSlot * (index + 0.5),
    y: baseline - (chartH * value) / axisMax,
  }));
  const axisFormat = new Intl.NumberFormat("en-US", {
    notation: "compact",
    maximumSignificantDigits: 3,
  });
  const current = activeBar?.model.id;
  const currentValue = current ? (localMatches.get(current)?.[metric] ?? 0) : 0;
  return (
    <div className="bm-scatter-wrap">
      {tooltip}
      <ChartCountryLegend id={legendId} countries={countries} showFlags />
      {peak > 0 && (
        <div className="bm-usage-key">
          ━●━ 全部设备 · {usageMetrics[metric]}（右轴）
        </div>
      )}
      <div className="bm-bar-scroll">
        <svg
          className="bm-bar-svg"
          width={svgW}
          height={totalH}
          viewBox={`0 0 ${svgW} ${totalH}`}
          role="img"
          aria-label={`${dimensionLabel}柱形图${peak > 0 ? "，右轴为全部设备" + usageMetrics[metric] : ""}`}
          aria-describedby={legendId}
        >
          <defs>
            <clipPath id={flagClipId} clipPathUnits="objectBoundingBox">
              <path
                d={`M${cornerX},0 H${1 - cornerX} A${cornerX},${cornerY} 0 0 1 1,${cornerY} V${1 - cornerY} A${cornerX},${cornerY} 0 0 1 ${1 - cornerX},1 H${cornerX} A${cornerX},${cornerY} 0 0 1 0,${1 - cornerY} V${cornerY} A${cornerX},${cornerY} 0 0 1 ${cornerX},0 Z`}
              />
            </clipPath>
          </defs>
          {/* Horizontal grid lines */}
          {yTicks.map((tick) => {
            const y = yPos(tick);
            return (
              <g key={`yt-${tick}`}>
                <line
                  x1={padL}
                  y1={y}
                  x2={svgW - padR}
                  y2={y}
                  className={tick === 0 ? "bm-bar-baseline" : "bm-grid-line"}
                />
                <text
                  x={padL - 8}
                  y={y + 3.5}
                  textAnchor="end"
                  className="bm-axis-text"
                >
                  {tick}
                </text>
              </g>
            );
          })}

          {/* Vertical Bars */}
          {bars.map((b, idx) => {
            const cx = padL + actualSlot * idx + actualSlot / 2;
            const x = cx - barW / 2;
            const h = Math.max(2, baseline - yPos(b.score));
            const top = baseline - h;
            const color = b.color;
            const flag = BENCHMARK_FLAGS[b.country];
            // The flag, then the score and markers, stack above the bar.
            const markTop = flag ? top - flagH - flagGap : top;
            const isSelected = b.model.id === selectedId;
            const isCompared = comparedIds?.has(b.model.id) ?? false;
            const isHovered = b.model.id === hoveredId;
            const isSameFamily =
              focusFamilyKey != null && b.familyKey === focusFamilyKey;
            const dimmed =
              focusFamilyKey != null
                ? !isSameFamily && !isSelected && !isCompared
                : hasVisibleCompared &&
                  !isCompared &&
                  !isSelected &&
                  !isHovered;

            return (
              <g
                key={b.model.id}
                className="bm-bar-col"
                data-used={b.isUsed}
                style={{ opacity: dimmed && !b.isUsed ? 0.36 : 1 }}
                onMouseEnter={() => onHover(b.model.id)}
                onMouseLeave={() => onHover(null)}
                onClick={(e) => {
                  if (
                    (e.metaKey || e.ctrlKey || e.shiftKey) &&
                    onToggleCompare
                  ) {
                    e.preventDefault();
                    onToggleCompare(b.model.id);
                    return;
                  }
                  onSelectModel(b.model.id);
                }}
              >
                <title>{`${b.model.name} · ${benchmarkCreatorLabel(b.model.creatorName)} · ${formatScore(b.score)}`}</title>
                {/* Invisible wider hit target for smooth hover */}
                <rect
                  x={padL + actualSlot * idx}
                  y={padT}
                  width={actualSlot}
                  height={chartH + padB - 6}
                  fill="transparent"
                />

                {/* Bar rectangle with rounded top */}
                <rect
                  x={x}
                  y={top}
                  width={barW}
                  height={h}
                  rx={4}
                  ry={4}
                  fill={color}
                />
                {b.isUsed && (
                  <rect
                    className="bm-used-rim"
                    x={x - 3}
                    y={top - 3}
                    width={barW + 6}
                    height={h + 6}
                    rx={6}
                    fill="none"
                    stroke="var(--bm-used)"
                    strokeWidth={1.6}
                    pointerEvents="none"
                  />
                )}

                {flag && (
                  <image
                    className="bm-bar-flag"
                    href={flag}
                    x={cx - flagW / 2}
                    y={markTop}
                    width={flagW}
                    height={flagH}
                    clipPath={`url(#${flagClipId})`}
                    pointerEvents="none"
                    aria-hidden="true"
                  />
                )}

                {(isCompared || isSelected || isHovered) && (
                  <rect
                    x={x}
                    y={top}
                    width={barW}
                    height={h}
                    rx={4}
                    ry={4}
                    fill="none"
                    stroke={isCompared ? "var(--accent)" : "var(--text)"}
                    strokeWidth={isCompared ? 2.2 : 1.8}
                    pointerEvents="none"
                  />
                )}

                {/* Score value right above bar */}
                <text
                  x={cx}
                  y={markTop - 6}
                  textAnchor="middle"
                  className={`bm-bar-val ${isSelected || isCompared || isHovered || isSameFamily ? "active" : ""}`}
                >
                  {formatScore(b.score)}
                </text>

                {/* Compared selection diamond marker above score */}
                {isCompared && (
                  <polygon
                    points={`${cx},${markTop - 24} ${cx + 4},${markTop - 20} ${cx},${markTop - 16} ${cx - 4},${markTop - 20}`}
                    fill="var(--accent)"
                    stroke="var(--surface)"
                    strokeWidth={1}
                  />
                )}

                {b.isUsed && (
                  <g
                    className="bm-bar-used"
                    transform={`translate(${cx}, ${baseline + 16})`}
                  >
                    <circle r={11} fill="#5ae6b0" />
                    <path
                      d="M-5 0 L-1.5 3.5 L5.5 -4"
                      fill="none"
                      stroke="#063b2c"
                      strokeWidth={2.6}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </g>
                )}
                <text
                  x={cx}
                  y={baseline + usageRow + 14}
                  textAnchor="middle"
                  className="bm-bar-country"
                >
                  {countryMark(b.country)}
                </text>

                {/* Angled X-axis model label */}
                <g
                  transform={`translate(${cx + 3}, ${baseline + usageRow + 26}) rotate(-42)`}
                >
                  <text
                    x={0}
                    y={0}
                    textAnchor="end"
                    className={`bm-bar-xlabel ${isSelected || isCompared || isHovered || isSameFamily ? "active" : ""}`}
                  >
                    {b.label}
                  </text>
                </g>
              </g>
            );
          })}
          {peak > 0 && (
            <g className="bm-usage-line" pointerEvents="none">
              {[0, 1, 2, 3, 4].map((tick) => (
                <text
                  key={tick}
                  x={svgW - padR + 10}
                  y={baseline - (chartH * tick) / 4 + 4}
                  fill="var(--bm-used)"
                  fontSize={11}
                >
                  {metric === "totalCostUsd" ? "$" : ""}
                  {metric === "totalTokens"
                    ? formatTokens((axisMax * tick) / 4)
                    : axisFormat.format((axisMax * tick) / 4)}
                </text>
              ))}
              <polyline
                points={points.map((p) => p.x + "," + p.y).join(" ")}
                fill="none"
                stroke="var(--bm-used)"
                strokeWidth={2.5}
                strokeLinejoin="round"
              />
              {points.map((point, index) => (
                <circle
                  key={bars[index].model.id}
                  pointerEvents="all"
                  className="bm-usage-point"
                  onMouseEnter={(e) => show(bars[index].model, e.currentTarget)}
                  onMouseLeave={close}
                  onClick={(e) => {
                    const id = bars[index].model.id;
                    if (
                      (e.metaKey || e.ctrlKey || e.shiftKey) &&
                      onToggleCompare
                    )
                      onToggleCompare(id);
                    else onSelectModel(id);
                  }}
                  cx={point.x}
                  cy={point.y}
                  r={bars[index].model.id === current ? 6 : 4}
                  fill="var(--bm-used)"
                  stroke="var(--surface)"
                  strokeWidth={1.8}
                />
              ))}
            </g>
          )}
        </svg>
      </div>

      {/* Bottom Legend + Active Bar Readout */}
      <div className="bm-chart-foot">
        <div className="bm-chart-status">
          <VendorLegendItems
            vendors={vendorLegend(bars.map((entry) => entry.model.creatorName))}
          />
          {usedCount > 0 && (
            <UsageLegend used={usedCount} total={bars.length} />
          )}
          {(comparedIds?.size ?? 0) > 0 && (
            <span className="bm-legend-item bm-legend-compared">
              <i style={{ background: "var(--accent)" }} />
              已选对比 ({comparedIds?.size})
            </span>
          )}
          <span className="bm-legend-count">
            展示 {bars.length} / {totalScored} 个有评分变体
          </span>
        </div>

        {activeBar && (
          <div className="bm-hover-readout">
            <strong>{activeBar.model.name}</strong>
            {usageReady && (
              <span className="bm-usage-key">
                能力 #{globalRanks.get(activeBar.model.id)} · 用量{" "}
                {usageStats.ranks.has(activeBar.model.id)
                  ? "#" + usageStats.ranks.get(activeBar.model.id)
                  : "—"}{" "}
                · {usageMetrics[metric]} {usageText(currentValue, metric)} ·
                占比{" "}
                {usageStats.total
                  ? ((100 * currentValue) / usageStats.total).toFixed(1) + "%"
                  : "—"}
              </span>
            )}
            <span>{benchmarkCreatorLabel(activeBar.model.creatorName)}</span>
            <span>
              {dimensionLabel} <b>{formatScore(activeBar.score)}</b>
            </span>
            <span>
              价格{" "}
              <b>
                {formatPrice1m(activeBar.model.priceInput1m)} /{" "}
                {formatPrice1m(activeBar.model.priceOutput1m)}
              </b>
            </span>
            <span>
              速度 <b>{formatTps(effectiveTps(activeBar.model))}</b>
            </span>
            <span>
              TTFT <b>{formatSeconds(effectiveTtftS(activeBar.model))}</b>
            </span>
            {localMatches.has(activeBar.model.id) && (
              <span className="bm-readout-local">
                全部设备 {localMatches.get(activeBar.model.id)!.requests} 次 · $
                {localMatches.get(activeBar.model.id)!.totalCostUsd.toFixed(2)}
              </span>
            )}
          </div>
        )}
      </div>
      {usageReady && (
        <div className="bm-usage-scroll">
          <table className="bm-usage-table">
            <caption>
              图中模型 · 按等级匹配，{usageMetrics[metric]}
              排名与占比按全部已匹配模型计算。
              {unknownRows.length > 0 &&
                "没有记录等级的用量单列在表格末尾，计入占比，不参与排名。"}
            </caption>
            <thead>
              <tr>
                {[
                  "能力排名",
                  "模型",
                  "用量排名",
                  "请求次数",
                  "Token",
                  "费用",
                ].map((label) => (
                  <th
                    key={label}
                    scope="col"
                    className={
                      label === usageMetrics[metric] ? "bm-usage-key" : ""
                    }
                  >
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {bars.map(({ model }) => {
                const match = localMatches.get(model.id);
                const rank = usageStats.ranks.get(model.id);
                return (
                  <tr
                    key={model.id}
                    className={current === model.id ? "active" : ""}
                  >
                    <td>#{globalRanks.get(model.id)}</td>
                    <td>
                      <button
                        type="button"
                        onClick={() => onSelectModel(model.id)}
                      >
                        {model.name}
                      </button>
                    </td>
                    <td>{rank ? "#" + rank : "—"}</td>
                    {(Object.keys(usageMetrics) as UsageMetric[]).map((key) => (
                      <td
                        key={key}
                        className={metric === key ? "bm-usage-key" : ""}
                      >
                        {match ? usageText(match[key], key) : "—"}
                      </td>
                    ))}
                  </tr>
                );
              })}
              {unknownRows.map(({ key: familyKey, name, usage }) => (
                <tr key={familyKey} className="bm-usage-unknown">
                  <td>—</td>
                  <td>{name}（等级未知）</td>
                  <td>—</td>
                  {(Object.keys(usageMetrics) as UsageMetric[]).map((key) => (
                    <td
                      key={key}
                      className={metric === key ? "bm-usage-key" : ""}
                    >
                      {usageText(usage[key], key)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function ScatterPlot({
  usageReady,
  models,
  dimension,
  dimensionLabel,
  axisMode,
  limit,
  hoveredId,
  onHover,
  selectedId,
  onSelectModel,
  comparedIds,
  onToggleCompare,
  localMatches,
  unknownTier,
}: {
  usageReady: boolean;
  models: BenchmarkModel[];
  dimension: BenchmarkDimensionKey;
  dimensionLabel: string;
  axisMode: "price" | "speed";
  limit: BarLimitOption;
  hoveredId: string | null;
  onHover: (id: string | null) => void;
  selectedId: string | null;
  onSelectModel: (id: string) => void;
  comparedIds?: ReadonlySet<string>;
  onToggleCompare?: (id: string) => void;
  localMatches: Map<string, LocalModelMatch>;
  /** Usage per family key whose effort tier was not recorded. */
  unknownTier: Map<string, LocalModelMatch>;
}) {
  const { tooltip, show, close } = useUsageTooltip(
    onHover,
    localMatches,
    unknownTier,
    usageReady,
  );
  const legendId = useId();
  const { points, frontierPath, xTicks, yTicks, countries, totalPlottable } =
    useMemo(() => {
      const allRaw: Array<{ model: BenchmarkModel; x: number; y: number }> = [];
      for (const m of models) {
        const y = getDimensionScore(m, dimension);
        if (y == null) continue;
        const x = axisMode === "price" ? blendedPrice1m(m) : effectiveTps(m);
        if (x == null || x <= 0) continue;
        allRaw.push({ model: m, x, y });
      }
      allRaw.sort(
        (a, b) => b.y - a.y || a.model.name.localeCompare(b.model.name),
      );
      const total = allRaw.length;
      const raw =
        limit > 0
          ? [
              ...allRaw.slice(0, limit),
              ...allRaw
                .slice(limit)
                .filter(
                  (r) =>
                    (comparedIds?.has(r.model.id) ?? false) ||
                    r.model.id === selectedId,
                ),
            ]
          : allRaw;
      if (raw.length === 0) {
        return {
          points: [] as PlotItem[],
          frontierPath: "",
          xTicks: [] as Array<{ pos: number; label: string }>,
          yTicks: [] as Array<{ pos: number; label: string }>,
          countries: [] as BenchmarkCountryCode[],
          totalPlottable: 0,
        };
      }

      const xs = raw.map((r) => r.x);
      const ys = raw.map((r) => r.y);
      const minY = Math.max(0, Math.floor((Math.min(...ys) - 3) / 5) * 5);
      const maxY = Math.ceil((Math.max(...ys) + 3) / 5) * 5;
      const spanY = Math.max(5, maxY - minY);

      let mapX: (x: number) => number;
      let builtXTicks: Array<{ pos: number; label: string }> = [];

      if (axisMode === "price") {
        const minLog = Math.log10(Math.max(0.05, Math.min(...xs) * 0.8));
        const maxLog = Math.log10(Math.max(1, Math.max(...xs) * 1.25));
        const spanLog = Math.max(0.5, maxLog - minLog);
        mapX = (x) =>
          PAD_L + ((Math.log10(Math.max(0.05, x)) - minLog) / spanLog) * PLOT_W;
        const candidates = [0.1, 0.25, 0.5, 1, 2, 5, 10, 20, 50, 100];
        builtXTicks = candidates
          .filter(
            (v) => Math.log10(v) >= minLog - 0.02 && Math.log10(v) <= maxLog,
          )
          .map((v) => ({
            pos: mapX(v),
            label: `$${v}`,
          }));
      } else {
        const maxX = Math.ceil((Math.max(...xs) * 1.08) / 50) * 50;
        const spanX = Math.max(50, maxX);
        mapX = (x) => PAD_L + (Math.min(x, spanX) / spanX) * PLOT_W;
        const step =
          spanX <= 150 ? 25 : spanX <= 350 ? 50 : spanX <= 700 ? 100 : 200;
        for (let v = 0; v <= spanX; v += step) {
          builtXTicks.push({ pos: mapX(v), label: `${v}` });
        }
      }

      const mapY = (y: number) => PAD_T + (1 - (y - minY) / spanY) * PLOT_H;

      const yStep = spanY <= 25 ? 5 : spanY <= 60 ? 10 : 20;
      const builtYTicks: Array<{ pos: number; label: string }> = [];
      for (let v = minY; v <= maxY; v += yStep) {
        builtYTicks.push({ pos: mapY(v), label: `${v}` });
      }

      const frontier = computeParetoFrontier(
        raw.map((r) => ({ id: r.model.id, x: r.x, y: r.y })),
        axisMode,
      );
      const frontierIds = new Set(frontier.map((f) => f.id));

      const plotted: PlotItem[] = raw.map((r) => ({
        id: r.model.id,
        model: r.model,
        x: r.x,
        y: r.y,
        cx: mapX(r.x),
        cy: mapY(r.y),
        country: benchmarkCreatorCountry(r.model.creatorName),
        color: creatorColor(r.model.creatorName),
        isUsed: localMatches.has(r.model.id),
        isPareto: frontierIds.has(r.model.id),
      }));

      const pathD = frontier
        .map(
          (pt, i) =>
            `${i === 0 ? "M" : "L"}${mapX(pt.x).toFixed(1)},${mapY(pt.y).toFixed(1)}`,
        )
        .join(" ");

      return {
        points: plotted,
        frontierPath: pathD,
        xTicks: builtXTicks,
        yTicks: builtYTicks,
        countries: [...new Set(plotted.map((point) => point.country))],
        totalPlottable: total,
      };
    }, [
      models,
      dimension,
      axisMode,
      limit,
      localMatches,
      comparedIds,
      selectedId,
    ]);

  const activePoint = useMemo(
    () =>
      points.find((p) => p.id === hoveredId) ??
      points.find((p) => p.id === selectedId) ??
      null,
    [points, hoveredId, selectedId],
  );

  const siblingCurve = useMemo(() => {
    if (!activePoint)
      return {
        path: "",
        siblings: [] as Array<PlotItem & { tierLabel: string }>,
      };
    const activeFamily = parseModelVariant(activePoint.model).familyKey;
    const siblings = points
      .map((p) => ({ p, parsed: parseModelVariant(p.model) }))
      .filter((x) => x.parsed.familyKey === activeFamily)
      .sort((a, b) => b.parsed.tierOrder - a.parsed.tierOrder)
      .map((x) => ({ ...x.p, tierLabel: x.parsed.tierLabel }));
    if (siblings.length < 2) {
      return {
        path: "",
        siblings: [] as Array<PlotItem & { tierLabel: string }>,
      };
    }
    const path = siblings
      .map(
        (s, i) => `${i === 0 ? "M" : "L"}${s.cx.toFixed(1)},${s.cy.toFixed(1)}`,
      )
      .join(" ");
    return { path, siblings };
  }, [activePoint, points]);

  const pointLabels = useMemo(() => {
    const comparedPoints = comparedIds?.size
      ? points.filter((p) => comparedIds.has(p.id))
      : [];
    const candidates =
      comparedPoints.length > 0
        ? [
            ...comparedPoints,
            ...points.filter((p) => p.isPareto && !comparedIds?.has(p.id)),
          ]
        : points.filter((p) => p.isPareto);
    const kept: PlotItem[] = [];
    const canPlaceLabel = (p: PlotItem) =>
      !kept.some(
        (k) => Math.abs(k.cx - p.cx) < 130 && Math.abs(k.cy - p.cy) < 18,
      );
    for (const p of candidates) {
      if (canPlaceLabel(p)) kept.push(p);
    }
    const labeledCountries = new Set(kept.map((p) => p.country));
    for (const p of points) {
      if (labeledCountries.has(p.country) || !canPlaceLabel(p)) continue;
      kept.push(p);
      labeledCountries.add(p.country);
    }
    return kept;
  }, [points, comparedIds]);

  if (points.length === 0) {
    return (
      <div className="bm-chart-empty">
        当前筛选条件下暂无可绘制散点的数据（需要同时具备评分与
        {axisMode === "price" ? "价格" : "速度"}指标）。
      </div>
    );
  }

  const usedCount = points.filter((point) => point.isUsed).length;
  const hasVisibleCompared = points.some(
    (p) => comparedIds?.has(p.id) ?? false,
  );

  return (
    <div className="bm-scatter-wrap">
      {tooltip}
      <ChartCountryLegend id={legendId} countries={countries} showFlags />
      <div className="bm-scatter-scroll">
        <svg
          className="bm-scatter-svg"
          viewBox={`0 0 ${SCATTER_W} ${SCATTER_H}`}
          role="img"
          aria-label={`${dimensionLabel}散点图`}
          aria-describedby={legendId}
        >
          {yTicks.map((t) => (
            <g key={`y-${t.label}`}>
              <line
                x1={PAD_L}
                y1={t.pos}
                x2={SCATTER_W - PAD_R}
                y2={t.pos}
                className="bm-grid-line"
              />
              <text
                x={PAD_L - 8}
                y={t.pos + 4}
                textAnchor="end"
                className="bm-axis-text"
              >
                {t.label}
              </text>
            </g>
          ))}

          {xTicks.map((t) => (
            <g key={`x-${t.label}`}>
              <line
                x1={t.pos}
                y1={PAD_T}
                x2={t.pos}
                y2={SCATTER_H - PAD_B}
                className="bm-grid-line"
              />
              <text
                x={t.pos}
                y={SCATTER_H - PAD_B + 16}
                textAnchor="middle"
                className="bm-axis-text"
              >
                {t.label}
              </text>
            </g>
          ))}

          <text
            x={SCATTER_W - PAD_R}
            y={SCATTER_H - 6}
            textAnchor="end"
            className="bm-axis-caption"
          >
            {axisMode === "price"
              ? "综合价格 ($ / 1M tokens，3:1 输入输出)"
              : "平均输出速度 (tokens / s)"}
          </text>

          {frontierPath && <path d={frontierPath} className="bm-pareto-line" />}

          {siblingCurve.path && activePoint && (
            <path
              d={siblingCurve.path}
              fill="none"
              stroke={activePoint.color}
              strokeWidth={2}
              strokeOpacity={0.85}
              pointerEvents="none"
            />
          )}

          {points.map((p) => {
            const isSelected = p.id === selectedId;
            const isCompared = comparedIds?.has(p.id) ?? false;
            const isHovered = p.id === hoveredId;
            const isSibling = siblingCurve.siblings.some((s) => s.id === p.id);
            const r =
              isSelected || isHovered
                ? 7
                : isCompared
                  ? 6.6
                  : isSibling
                    ? 5.8
                    : p.isPareto || p.isUsed
                      ? 5.2
                      : 3.8;
            const dimmed =
              hasVisibleCompared &&
              !isCompared &&
              !isSelected &&
              !isHovered &&
              !isSibling;
            return (
              <g
                key={p.id}
                className="bm-dot-group"
                style={{ opacity: dimmed && !p.isUsed ? 0.28 : 1 }}
                onMouseEnter={(e) => show(p.model, e.currentTarget)}
                onMouseLeave={close}
                onClick={(e) => {
                  if (
                    (e.metaKey || e.ctrlKey || e.shiftKey) &&
                    onToggleCompare
                  ) {
                    e.preventDefault();
                    onToggleCompare(p.id);
                    return;
                  }
                  onSelectModel(p.id);
                }}
              >
                {isCompared && (
                  <circle
                    cx={p.cx}
                    cy={p.cy}
                    r={r + 4.5}
                    fill="none"
                    stroke="var(--accent)"
                    strokeWidth={2}
                    strokeOpacity={0.9}
                  />
                )}
                {p.isUsed && (
                  <circle
                    cx={p.cx}
                    cy={p.cy}
                    r={r + (isCompared ? 8 : 4)}
                    fill="none"
                    stroke="var(--bm-used)"
                    strokeWidth={3}
                  />
                )}
                <circle
                  cx={p.cx}
                  cy={p.cy}
                  r={r}
                  fill={p.color}
                  stroke={
                    isCompared
                      ? "var(--accent)"
                      : isSelected || isHovered || isSibling
                        ? "var(--text)"
                        : "var(--surface)"
                  }
                  strokeWidth={
                    isCompared || isSelected || isHovered
                      ? 2
                      : isSibling
                        ? 1.6
                        : 1.1
                  }
                />
              </g>
            );
          })}

          {siblingCurve.siblings.length >= 2
            ? siblingCurve.siblings.map((s) => {
                const anchor = s.cx > SCATTER_W - 160 ? "end" : "start";
                const dx = anchor === "end" ? -9 : 9;
                return (
                  <text
                    key={`sib-${s.id}`}
                    x={s.cx + dx}
                    y={s.cy + 4}
                    textAnchor={anchor}
                    className="bm-pareto-label bm-sibling-label"
                    pointerEvents="none"
                  >
                    {countryMark(s.country)} · {s.tierLabel} ({formatScore(s.y)}
                    )
                  </text>
                );
              })
            : pointLabels.map((p) => {
                const shortName = shortModelLabel(p.model);
                const anchor = p.cx > SCATTER_W - 205 ? "end" : "start";
                const dx = anchor === "end" ? -9 : 9;
                return (
                  <text
                    key={`lbl-${p.id}`}
                    x={p.cx + dx}
                    y={p.cy + 4}
                    textAnchor={anchor}
                    className="bm-pareto-label"
                    pointerEvents="none"
                  >
                    {countryMark(p.country)} · {shortName}
                  </text>
                );
              })}
        </svg>
      </div>

      <div className="bm-chart-foot">
        <div className="bm-chart-status">
          <VendorLegendItems
            vendors={vendorLegend(
              points.map((entry) => entry.model.creatorName),
            )}
          />
          {usedCount > 0 && (
            <UsageLegend used={usedCount} total={points.length} />
          )}
          {(comparedIds?.size ?? 0) > 0 && (
            <span className="bm-legend-item bm-legend-compared">
              <i style={{ background: "var(--accent)" }} />
              已选对比 ({comparedIds?.size})
            </span>
          )}
          <span className="bm-legend-count">
            展示 {points.length} / {totalPlottable} 个变体
          </span>
        </div>

        {activePoint && (
          <div className="bm-hover-readout">
            <strong>{activePoint.model.name}</strong>
            <span>{benchmarkCreatorLabel(activePoint.model.creatorName)}</span>
            <span>
              {dimensionLabel} <b>{formatScore(activePoint.y)}</b>
            </span>
            <span>
              价格{" "}
              <b>
                {formatPrice1m(activePoint.model.priceInput1m)} /{" "}
                {formatPrice1m(activePoint.model.priceOutput1m)}
              </b>
            </span>
            <span>
              速度 <b>{formatTps(effectiveTps(activePoint.model))}</b>
            </span>
            <span>
              TTFT <b>{formatSeconds(effectiveTtftS(activePoint.model))}</b>
            </span>
            {localMatches.has(activePoint.id) && (
              <span className="bm-readout-local">
                全部设备 {localMatches.get(activePoint.id)!.requests} 次 · $
                {localMatches.get(activePoint.id)!.totalCostUsd.toFixed(2)}
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
