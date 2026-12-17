import React, { useMemo } from "react";
import { GitCompareArrows, Trash2, X } from "lucide-react";
import {
  BENCHMARK_DIMENSIONS,
  blendedPrice1m,
  creatorColor,
  effectiveTps,
  effectiveTtftS,
  findBestCompareModelIds,
  formatPrice1m,
  formatScore,
  formatSeconds,
  formatTps,
  getDimensionScore,
  parseModelVariant,
  type BenchmarkDimensionKey,
  type BenchmarkModel,
  type LocalModelMatch,
} from "./benchmarksShared";

interface ModelComparePanelProps {
  models: BenchmarkModel[];
  activeDimKey: BenchmarkDimensionKey;
  globalRankMap: Map<string, number>;
  localMatches: Map<string, LocalModelMatch>;
  onSelectModel: (id: string) => void;
  onRemoveModel: (id: string) => void;
  onClearAll: () => void;
  onCollapse: () => void;
}

export function ModelComparePanel({
  models,
  activeDimKey,
  globalRankMap,
  localMatches,
  onSelectModel,
  onRemoveModel,
  onClearAll,
  onCollapse,
}: ModelComparePanelProps) {
  const scoredDimensions = useMemo(
    () =>
      BENCHMARK_DIMENSIONS.filter((d) =>
        models.some((m) => getDimensionScore(m, d.key) != null),
      ),
    [models],
  );

  const hasAnyLocal = useMemo(
    () => models.some((m) => localMatches.has(m.id)),
    [models, localMatches],
  );

  const bestInput = useMemo(
    () => findBestCompareModelIds(models, (m) => m.priceInput1m, "min"),
    [models],
  );
  const bestOutput = useMemo(
    () => findBestCompareModelIds(models, (m) => m.priceOutput1m, "min"),
    [models],
  );
  const bestBlended = useMemo(
    () => findBestCompareModelIds(models, (m) => blendedPrice1m(m), "min"),
    [models],
  );
  const bestEvalCost = useMemo(
    () => findBestCompareModelIds(models, (m) => m.evalCostPerTask, "min"),
    [models],
  );
  const bestTps = useMemo(
    () => findBestCompareModelIds(models, (m) => effectiveTps(m), "max"),
    [models],
  );
  const bestTtft = useMemo(
    () => findBestCompareModelIds(models, (m) => effectiveTtftS(m), "min"),
    [models],
  );
  const bestE2e = useMemo(
    () => findBestCompareModelIds(models, (m) => m.medianE2eS, "min"),
    [models],
  );
  const bestLocalSpeed = useMemo(
    () =>
      findBestCompareModelIds(
        models,
        (m) => localMatches.get(m.id)?.localSpeedTps ?? null,
        "max",
      ),
    [models, localMatches],
  );

  return (
    <section className="panel bm-compare-panel" aria-label="多模型横向对比">
      <div className="bm-compare-head">
        <div>
          <h3 className="bm-compare-title">
            <GitCompareArrows size={15} />
            多模型横向对比
            <span>（已选 {models.length} 个 · 绿色加粗为该项最优）</span>
          </h3>
        </div>
        <div className="bm-compare-head-actions">
          <button
            type="button"
            className="markets-drawer-close labeled"
            onClick={onClearAll}
            title="清空所有已选模型"
          >
            <Trash2 size={12} />
            <span>清空</span>
          </button>
          <button
            type="button"
            className="markets-drawer-close labeled"
            onClick={onCollapse}
            title="收起对比面板"
          >
            <X size={13} />
            <span>收起</span>
          </button>
        </div>
      </div>

      <div className="bm-table-scroll">
        <table className="bm-compare-table">
          <thead>
            <tr>
              <th className="bm-cmp-metric-col">对比指标</th>
              {models.map((m) => {
                const parsed = parseModelVariant(m);
                const rank = globalRankMap.get(m.id);
                return (
                  <th key={m.id} className="bm-cmp-model-col">
                    <div className="bm-cmp-col-head">
                      <button
                        type="button"
                        className="bm-cmp-model-btn"
                        onClick={() => onSelectModel(m.id)}
                        title="查看该模型完整详情"
                      >
                        <i
                          className="bm-creator-dot"
                          style={{ background: creatorColor(m.creatorName) }}
                        />
                        <span>{parsed.familyName}</span>
                      </button>
                      <button
                        type="button"
                        className="bm-cmp-remove-btn"
                        aria-label={`移出对比 ${m.name}`}
                        onClick={() => onRemoveModel(m.id)}
                      >
                        <X size={12} />
                      </button>
                    </div>
                    <div className="bm-cmp-col-meta">
                      <span className={`bm-tier-badge tier-${parsed.tierKey}`}>
                        {parsed.tierLabel}
                      </span>
                      <span className="bm-muted">{m.creatorName}</span>
                      {rank != null && (
                        <span className="bm-cmp-rank">#{rank}</span>
                      )}
                    </div>
                  </th>
                );
              })}
            </tr>
          </thead>

          <tbody>
            {/* Section: Benchmark Dimensions */}
            {scoredDimensions.length > 0 && (
              <tr className="bm-cmp-group-row">
                <td colSpan={models.length + 1}>评比维度得分（越高越强）</td>
              </tr>
            )}
            {scoredDimensions.map((dim) => {
              const bestIds = findBestCompareModelIds(
                models,
                (m) => getDimensionScore(m, dim.key),
                "max",
              );
              const isActive = dim.key === activeDimKey;
              return (
                <tr key={dim.key} className={isActive ? "is-active-dim" : ""}>
                  <td className="bm-cmp-metric-col">
                    <strong>{dim.shortLabel}</strong>
                    {isActive && <span className="bm-cmp-cur-tag">当前</span>}
                  </td>
                  {models.map((m) => {
                    const score = getDimensionScore(m, dim.key);
                    const isBest = bestIds.has(m.id);
                    const pct =
                      score != null ? Math.max(4, Math.min(100, score)) : 0;
                    return (
                      <td
                        key={`${dim.key}-${m.id}`}
                        className={`col-num ${isBest ? "is-best" : ""}`}
                      >
                        {score != null ? (
                          <div className="bm-cmp-score-cell">
                            <strong>{formatScore(score)}</strong>
                            <div className="bm-bar-track">
                              <div
                                className="bm-bar-fill"
                                style={{
                                  width: `${pct}%`,
                                  background: creatorColor(m.creatorName),
                                }}
                              />
                            </div>
                          </div>
                        ) : (
                          <span className="bm-muted">—</span>
                        )}
                      </td>
                    );
                  })}
                </tr>
              );
            })}

            {/* Section: Pricing & Performance */}
            <tr className="bm-cmp-group-row">
              <td colSpan={models.length + 1}>价格与性能指标</td>
            </tr>
            <tr>
              <td className="bm-cmp-metric-col">输入价格 ($/1M)</td>
              {models.map((m) => (
                <td
                  key={`in-${m.id}`}
                  className={`col-num ${bestInput.has(m.id) ? "is-best" : ""}`}
                >
                  {formatPrice1m(m.priceInput1m)}
                </td>
              ))}
            </tr>
            <tr>
              <td className="bm-cmp-metric-col">输出价格 ($/1M)</td>
              {models.map((m) => (
                <td
                  key={`out-${m.id}`}
                  className={`col-num ${bestOutput.has(m.id) ? "is-best" : ""}`}
                >
                  {formatPrice1m(m.priceOutput1m)}
                </td>
              ))}
            </tr>
            <tr>
              <td className="bm-cmp-metric-col">3:1 综合单价 ($/1M)</td>
              {models.map((m) => (
                <td
                  key={`blend-${m.id}`}
                  className={`col-num ${bestBlended.has(m.id) ? "is-best" : ""}`}
                >
                  {formatPrice1m(blendedPrice1m(m))}
                </td>
              ))}
            </tr>
            <tr>
              <td className="bm-cmp-metric-col">评测单任务花费</td>
              {models.map((m) => (
                <td
                  key={`eval-${m.id}`}
                  className={`col-num ${bestEvalCost.has(m.id) ? "is-best" : ""}`}
                >
                  {m.evalCostPerTask != null
                    ? `$${m.evalCostPerTask.toFixed(3)}`
                    : "—"}
                </td>
              ))}
            </tr>
            <tr>
              <td className="bm-cmp-metric-col">榜单输出速度</td>
              {models.map((m) => (
                <td
                  key={`tps-${m.id}`}
                  className={`col-num ${bestTps.has(m.id) ? "is-best" : ""}`}
                >
                  {formatTps(effectiveTps(m))}
                </td>
              ))}
            </tr>
            <tr>
              <td className="bm-cmp-metric-col">首字延迟 (TTFT)</td>
              {models.map((m) => (
                <td
                  key={`ttft-${m.id}`}
                  className={`col-num ${bestTtft.has(m.id) ? "is-best" : ""}`}
                >
                  {formatSeconds(effectiveTtftS(m))}
                </td>
              ))}
            </tr>
            <tr>
              <td className="bm-cmp-metric-col">端到端中位耗时</td>
              {models.map((m) => (
                <td
                  key={`e2e-${m.id}`}
                  className={`col-num ${bestE2e.has(m.id) ? "is-best" : ""}`}
                >
                  {formatSeconds(m.medianE2eS)}
                </td>
              ))}
            </tr>
            <tr>
              <td className="bm-cmp-metric-col">发布日期</td>
              {models.map((m) => (
                <td key={`rel-${m.id}`} className="col-num bm-muted">
                  {m.releaseDate ?? "—"}
                </td>
              ))}
            </tr>

            {/* Section: Local Usage */}
            {hasAnyLocal && (
              <>
                <tr className="bm-cmp-group-row">
                  <td colSpan={models.length + 1}>全部设备实测对照</td>
                </tr>
                <tr>
                  <td className="bm-cmp-metric-col">全部设备实测速度</td>
                  {models.map((m) => {
                    const hit = localMatches.get(m.id);
                    return (
                      <td
                        key={`ltps-${m.id}`}
                        className={`col-num ${bestLocalSpeed.has(m.id) ? "is-best" : ""}`}
                      >
                        {hit?.localSpeedTps != null
                          ? `${hit.localSpeedEstimated ? "≈" : ""}${Math.round(hit.localSpeedTps)} tok/s`
                          : "—"}
                      </td>
                    );
                  })}
                </tr>
                <tr>
                  <td className="bm-cmp-metric-col">全部设备调用 / 花费</td>
                  {models.map((m) => {
                    const hit = localMatches.get(m.id);
                    return (
                      <td key={`luse-${m.id}`} className="col-num">
                        {hit
                          ? `${hit.requests.toLocaleString()} 次 · $${hit.totalCostUsd.toFixed(2)}`
                          : "—"}
                      </td>
                    );
                  })}
                </tr>
              </>
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
