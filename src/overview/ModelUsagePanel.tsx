import { Fragment, useId, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, Layers3 } from "lucide-react";
import { usageCall } from "../native/usageClient";
import type { ModelEffortStats } from "../types/usage";
import { effortLabel, effortToneClass } from "../usage/effortDisplay";
import { modelDisplayName } from "../usage/modelDisplay";
import { TokenPartsBar } from "../usage/ModelUsageSection";
import {
  OTHER_MODEL_COLOR,
  buildModelSeries,
  effortColor,
  extractTokenParts,
  groupEffortsByModel,
  hasTokenParts,
  modelCacheHitRate,
  type ModelUsageMetric,
} from "../usage/modelUsageShared";
import { formatMoney, formatTokens, friendlyError } from "../usage/ui";
import { localDayStart } from "../usage/useLocalDayKey";
import { presetRange, RANGE_PRESETS } from "../usage/timeRange";
import "./modelUsagePanel.css";

type ModelUsageRow = {
  modelId: string;
  requestCount: number;
  totalTokens: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheCreationTokens?: number;
  cacheReadTokens?: number;
  totalCost: string;
};

type ModelUsageOverview = {
  models: ModelUsageRow[];
  modelEfforts?: ModelEffortStats[];
  totalRequests: number;
  totalTokens: number;
  totalCost: string;
};

const columns = [
  { key: "requestCount", label: "请求数", shortLabel: "请求" },
  { key: "totalTokens", label: "总 Token", shortLabel: "Token" },
  { key: "totalCost", label: "估算费用", shortLabel: "费用" },
] as const;
type SortKey = (typeof columns)[number]["key"];
export const OVERVIEW_MODEL_RANGES = ["today", "7d", "30d", "all"] as const;
export type OverviewModelRange = (typeof OVERVIEW_MODEL_RANGES)[number];
const overviewModelRangeLabel = (range: OverviewModelRange): string =>
  range === "all" ? "全部时间" : RANGE_PRESETS[range].label;
const modelPreviewCount = 6;
const count = new Intl.NumberFormat("zh-CN");

function sortKeyToMetric(key: SortKey): ModelUsageMetric {
  if (key === "totalTokens") return "tokens";
  if (key === "requestCount") return "requests";
  return "cost";
}

export function ModelUsagePanel({
  dayKey,
  refreshInterval,
  range: controlledRange,
  onRangeChange,
}: {
  dayKey: string;
  refreshInterval: string;
  range?: OverviewModelRange;
  onRangeChange?: (next: OverviewModelRange) => void;
}) {
  const headingId = useId();
  const bodyId = useId();
  const [internalRange, setInternalRange] =
    useState<OverviewModelRange>("today");
  const range = controlledRange ?? internalRange;
  const setRange = onRangeChange ?? setInternalRange;
  const [multiDevice, setMultiDevice] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [splitEffort, setSplitEffort] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [sort, setSort] = useState<{ key: SortKey; ascending: boolean }>({
    key: "totalCost",
    ascending: false,
  });

  const query = useQuery({
    queryKey: ["usage", "overview-models", dayKey, range, multiDevice],
    queryFn: () =>
      usageCall<ModelUsageOverview>("overview_model_usage", {
        ...(range === "all"
          ? {}
          : presetRange(range, localDayStart(dayKey), "open")),
        multiDevice,
      }),
    staleTime: 30_000,
    refetchInterval:
      refreshInterval === "manual" ? false : Number(refreshInterval) * 1000,
  });

  const report = query.data;
  const models = useMemo(() => {
    const direction = sort.ascending ? 1 : -1;
    return [...(report?.models ?? [])].sort(
      (a, b) => direction * (Number(a[sort.key]) - Number(b[sort.key])),
    );
  }, [report?.models, sort]);

  const modelEfforts = useMemo(() => {
    const direction = sort.ascending ? 1 : -1;
    return [...(report?.modelEfforts ?? [])].sort(
      (a, b) => direction * (Number(a[sort.key]) - Number(b[sort.key])),
    );
  }, [report?.modelEfforts, sort]);

  const effortsByModel = useMemo(
    () => groupEffortsByModel(report?.modelEfforts ?? []),
    [report?.modelEfforts],
  );

  const hasRecordedEfforts = useMemo(
    () =>
      (report?.modelEfforts ?? []).some((e) =>
        Boolean(e.reasoningEffort?.trim()),
      ),
    [report?.modelEfforts],
  );

  const shareMetric = sortKeyToMetric(sort.key);
  const { series: shareSeries, colorByModel } = useMemo(
    () =>
      buildModelSeries(
        (report?.models ?? []).map((m) => ({
          model: m.modelId,
          totalCost: m.totalCost,
          totalTokens: m.totalTokens,
          requestCount: m.requestCount,
        })),
        shareMetric,
        modelDisplayName,
        5,
      ),
    [report?.models, shareMetric],
  );

  const activeRowsCount = splitEffort ? modelEfforts.length : models.length;
  const hasMore = activeRowsCount > modelPreviewCount;
  const visibleModels = showAll ? models : models.slice(0, modelPreviewCount);
  const visibleEfforts = showAll
    ? modelEfforts
    : modelEfforts.slice(0, modelPreviewCount);
  const totalCost = Number(report?.totalCost ?? 0);

  return (
    <section className="panel overview-model-usage" aria-labelledby={headingId}>
      <header className="panel-head">
        <h2 className="overview-model-title" id={headingId}>
          <Layers3 size={15} aria-hidden="true" />
          模型用量
        </h2>
        <div className="panel-actions">
          {hasRecordedEfforts && (
            <div className="segmented" role="group" aria-label="模型展示维度">
              <button
                type="button"
                aria-pressed={!splitEffort}
                onClick={() => {
                  setSplitEffort(false);
                  setShowAll(false);
                }}
              >
                按模型
              </button>
              <button
                type="button"
                aria-pressed={splitEffort}
                onClick={() => {
                  setSplitEffort(true);
                  setShowAll(false);
                }}
              >
                模型 × 等级
              </button>
            </div>
          )}
          <div className="segmented" role="group" aria-label="模型用量时间范围">
            {OVERVIEW_MODEL_RANGES.map((preset) => (
              <button
                key={preset}
                type="button"
                aria-pressed={range === preset}
                onClick={() => setRange(preset)}
              >
                {overviewModelRangeLabel(preset)}
              </button>
            ))}
          </div>
          <select
            aria-label="模型统计设备"
            value={multiDevice ? "all" : "local"}
            onChange={(event) => setMultiDevice(event.target.value === "all")}
          >
            <option value="local">本机</option>
            <option value="all">全部设备</option>
          </select>
        </div>
      </header>

      {query.isError && (
        <div className="usage-error" role="alert">
          {report ? "刷新失败，显示上次结果" : "模型用量读取失败"} ·{" "}
          {friendlyError(query.error)}
          <button
            type="button"
            className="text-button"
            onClick={() => void query.refetch()}
            disabled={query.isFetching}
          >
            重试
          </button>
        </div>
      )}
      {query.isPending && (
        <p className="hint" role="status">
          正在读取模型用量…
        </p>
      )}
      {report && models.length === 0 && (
        <p className="hint">所选范围暂无模型用量</p>
      )}
      {report && models.length > 0 && (
        <>
          {/* Visual Model Share Strip */}
          {shareSeries.length > 0 && (
            <div className="overview-model-strip">
              <div className="overview-model-strip-bar" aria-hidden="true">
                {shareSeries.map((s) => (
                  <span
                    key={s.id}
                    style={{
                      flexGrow: Math.max(0.01, s.sharePct),
                      background: s.color,
                    }}
                    title={`${s.label}：${s.sharePct.toFixed(1)}%`}
                  />
                ))}
              </div>
              <div className="overview-model-strip-legend">
                {shareSeries.map((s) => (
                  <span key={s.id}>
                    <i style={{ background: s.color }} />
                    {s.label}
                    <b>{s.sharePct.toFixed(1)}%</b>
                  </span>
                ))}
              </div>
            </div>
          )}

          <table className="overview-model-table">
            <caption className="overview-model-hidden">
              按模型 ID 统计的用量
            </caption>
            <colgroup>
              <col className="overview-model-id-column" />
              <col className="overview-model-requests-column" />
              <col className="overview-model-tokens-column" />
              <col className="overview-model-cost-column" />
              <col className="overview-model-share" />
            </colgroup>
            <thead>
              <tr>
                <th scope="col">{splitEffort ? "模型 × 思考等级" : "模型"}</th>
                {columns.map(({ key, label, shortLabel }) => (
                  <th
                    key={key}
                    scope="col"
                    className="overview-model-number overview-model-sort"
                    aria-sort={
                      sort.key === key
                        ? sort.ascending
                          ? "ascending"
                          : "descending"
                        : undefined
                    }
                  >
                    <button
                      type="button"
                      aria-label={label}
                      aria-description={
                        key === "totalCost" ? "按美元排序" : "可排序"
                      }
                      onClick={() =>
                        setSort((current) => ({
                          key,
                          ascending: current.key !== key || !current.ascending,
                        }))
                      }
                    >
                      <span
                        className="overview-model-column-label"
                        aria-hidden="true"
                      >
                        {label}
                      </span>
                      <span
                        className="overview-model-short-label"
                        aria-hidden="true"
                      >
                        {shortLabel}
                      </span>
                      <span aria-hidden="true">
                        {sort.key === key ? (sort.ascending ? "↑" : "↓") : "↕"}
                      </span>
                    </button>
                  </th>
                ))}
                <th scope="col" className="overview-model-share">
                  费用占比
                </th>
              </tr>
            </thead>
            <tbody id={bodyId}>
              {!splitEffort
                ? visibleModels.map((model) => {
                    const share =
                      totalCost > 0
                        ? (Number(model.totalCost) / totalCost) * 100
                        : null;
                    const parts = extractTokenParts(model);
                    const hit = modelCacheHitRate(parts);
                    const color =
                      colorByModel.get(model.modelId) ?? OTHER_MODEL_COLOR;
                    const efforts = effortsByModel.get(model.modelId) ?? [];
                    const expanded = expandedId === model.modelId;
                    const canExpand =
                      hasTokenParts(parts) || efforts.length > 0;

                    return (
                      <Fragment key={model.modelId}>
                        <tr
                          className={
                            (canExpand ? "overview-model-clickable" : "") +
                            (expanded ? " is-expanded" : "")
                          }
                          onClick={
                            canExpand
                              ? () =>
                                  setExpandedId((prev) =>
                                    prev === model.modelId
                                      ? null
                                      : model.modelId,
                                  )
                              : undefined
                          }
                        >
                          <th scope="row">
                            <span className="overview-model-name-cell">
                              {canExpand &&
                                (expanded ? (
                                  <ChevronDown
                                    size={12}
                                    className="overview-model-caret"
                                  />
                                ) : (
                                  <ChevronRight
                                    size={12}
                                    className="overview-model-caret"
                                  />
                                ))}
                              <i
                                className="overview-model-dot"
                                style={{ background: color }}
                              />
                              <span>
                                {model.modelId.trim() ? (
                                  <>
                                    <span className="overview-model-display">
                                      {modelDisplayName(model.modelId)}
                                    </span>
                                    {modelDisplayName(model.modelId) !==
                                      model.modelId && (
                                      <code className="overview-model-raw">
                                        {model.modelId}
                                      </code>
                                    )}
                                  </>
                                ) : (
                                  "未知模型"
                                )}
                              </span>
                            </span>
                          </th>
                          <td className="overview-model-number">
                            {count.format(model.requestCount)}
                          </td>
                          <td className="overview-model-number overview-model-tokens-cell">
                            <div>
                              <span>{formatTokens(model.totalTokens)}</span>
                              {hit !== null && (
                                <small className="overview-model-hit">
                                  命中 {hit.toFixed(0)}%
                                </small>
                              )}
                            </div>
                            <TokenPartsBar parts={parts} compact />
                          </td>
                          <td className="overview-model-number overview-model-cost">
                            {formatMoney(model.totalCost)}
                          </td>
                          <td className="overview-model-share">
                            {share === null ? (
                              "—"
                            ) : (
                              <div className="overview-model-share-row">
                                <span>{share.toFixed(1)}%</span>
                                <div
                                  className="overview-model-track"
                                  aria-hidden="true"
                                >
                                  <span
                                    style={{
                                      width: `${Math.max(0, Math.min(100, share))}%`,
                                      background: color,
                                    }}
                                  />
                                </div>
                              </div>
                            )}
                          </td>
                        </tr>
                        {expanded && (
                          <tr className="overview-model-detail-row">
                            <td colSpan={5}>
                              <div className="overview-model-detail-grid">
                                {hasTokenParts(parts) && (
                                  <div className="overview-model-detail-block">
                                    <span className="muted">
                                      Token 四段构成
                                      {hit !== null
                                        ? ` · 缓存命中 ${hit.toFixed(1)}%`
                                        : ""}
                                    </span>
                                    <div className="mu-parts-legend tabular-nums">
                                      <span>
                                        <i
                                          style={{
                                            background:
                                              "var(--accent-blue, #3d6ada)",
                                          }}
                                        />
                                        输入 {formatTokens(parts.input)}
                                      </span>
                                      <span>
                                        <i
                                          style={{
                                            background:
                                              "var(--accent-pink, #d45d8b)",
                                          }}
                                        />
                                        输出 {formatTokens(parts.output)}
                                      </span>
                                      <span>
                                        <i
                                          style={{
                                            background:
                                              "var(--accent-orange, #d9822b)",
                                          }}
                                        />
                                        缓存写 {formatTokens(parts.cacheWrite)}
                                      </span>
                                      <span>
                                        <i
                                          style={{
                                            background:
                                              "var(--accent-cyan, #2ea8c4)",
                                          }}
                                        />
                                        缓存读 {formatTokens(parts.cacheRead)}
                                      </span>
                                    </div>
                                  </div>
                                )}
                                {efforts.length > 0 && (
                                  <div className="overview-model-detail-block">
                                    <span className="muted">思考等级细分</span>
                                    <div className="mu-effort-chips">
                                      {efforts.map((ef, idx) => (
                                        <span
                                          key={
                                            (ef.reasoningEffort ?? "none") + idx
                                          }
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
                                  </div>
                                )}
                              </div>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })
                : visibleEfforts.map((row, idx) => {
                    const share =
                      totalCost > 0
                        ? (Number(row.totalCost) / totalCost) * 100
                        : null;
                    const parts = extractTokenParts(row);
                    const hit = modelCacheHitRate(parts);
                    const eColor = effortColor(row.reasoningEffort);
                    return (
                      <tr
                        key={`${row.model}-${row.reasoningEffort ?? ""}-${idx}`}
                      >
                        <th scope="row">
                          <span className="overview-model-name-cell">
                            <i
                              className="overview-model-dot"
                              style={{
                                background:
                                  colorByModel.get(row.model) ??
                                  OTHER_MODEL_COLOR,
                              }}
                            />
                            <span className="overview-model-display">
                              {modelDisplayName(row.model)}
                            </span>
                            <span
                              className={`usage-effort-pill ${effortToneClass(row.reasoningEffort)}`}
                            >
                              {effortLabel(row.reasoningEffort)}
                            </span>
                          </span>
                        </th>
                        <td className="overview-model-number">
                          {count.format(row.requestCount)}
                        </td>
                        <td className="overview-model-number overview-model-tokens-cell">
                          <div>
                            <span>{formatTokens(row.totalTokens)}</span>
                            {hit !== null && (
                              <small className="overview-model-hit">
                                命中 {hit.toFixed(0)}%
                              </small>
                            )}
                          </div>
                          <TokenPartsBar parts={parts} compact />
                        </td>
                        <td className="overview-model-number overview-model-cost">
                          {formatMoney(row.totalCost)}
                        </td>
                        <td className="overview-model-share">
                          {share === null ? (
                            "—"
                          ) : (
                            <div className="overview-model-share-row">
                              <span>{share.toFixed(1)}%</span>
                              <div
                                className="overview-model-track"
                                aria-hidden="true"
                              >
                                <span
                                  style={{
                                    width: `${Math.max(0, Math.min(100, share))}%`,
                                    background: eColor,
                                  }}
                                />
                              </div>
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
            </tbody>
            <tfoot>
              <tr>
                <th scope="row">
                  {hasMore && !showAll ? "全部模型合计" : "合计"}
                </th>
                <td className="overview-model-number">
                  {count.format(report.totalRequests)}
                </td>
                <td className="overview-model-number">
                  {formatTokens(report.totalTokens)}
                </td>
                <td className="overview-model-number">
                  {formatMoney(report.totalCost)}
                </td>
                <td className="overview-model-share" />
              </tr>
            </tfoot>
          </table>
          {hasMore && (
            <button
              type="button"
              className="text-button overview-model-toggle"
              aria-expanded={showAll}
              aria-controls={bodyId}
              onClick={() => setShowAll((expanded) => !expanded)}
            >
              {showAll
                ? "收起"
                : `显示全部 ${count.format(activeRowsCount)} 项`}
            </button>
          )}
        </>
      )}
    </section>
  );
}
