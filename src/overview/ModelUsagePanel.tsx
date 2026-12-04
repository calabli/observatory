import { useId, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Layers3 } from "lucide-react";
import { usageCall } from "../native/usageClient";
import { formatMoney, formatTokens, friendlyError } from "../usage/ui";
import { localDayStart } from "../usage/useLocalDayKey";
import { presetRange, RANGE_PRESETS, TRAY_RANGES } from "../usage/timeRange";
import "./modelUsagePanel.css";

type ModelUsageRow = {
  modelId: string;
  requestCount: number;
  totalTokens: number;
  totalCost: string;
};

type ModelUsageOverview = {
  models: ModelUsageRow[];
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
type Range = (typeof TRAY_RANGES)[number];
const modelPreviewCount = 6;
const count = new Intl.NumberFormat("zh-CN");

export function ModelUsagePanel({
  dayKey,
  refreshInterval,
}: {
  dayKey: string;
  refreshInterval: string;
}) {
  const headingId = useId();
  const bodyId = useId();
  const [range, setRange] = useState<Range>("today");
  const [multiDevice, setMultiDevice] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [sort, setSort] = useState<{ key: SortKey; ascending: boolean }>({
    key: "totalCost",
    ascending: false,
  });
  const query = useQuery({
    queryKey: ["usage", "overview-models", dayKey, range, multiDevice],
    queryFn: () =>
      usageCall<ModelUsageOverview>("overview_model_usage", {
        ...presetRange(range, localDayStart(dayKey), "open"),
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
  const hasMore = models.length > modelPreviewCount;
  const visibleModels = showAll ? models : models.slice(0, modelPreviewCount);
  const totalCost = Number(report?.totalCost ?? 0);

  return (
    <section className="panel overview-model-usage" aria-labelledby={headingId}>
      <header className="panel-head">
        <h2 className="overview-model-title" id={headingId}>
          <Layers3 size={15} aria-hidden="true" />
          模型用量
        </h2>
        <div className="panel-actions">
          <div className="segmented" role="group" aria-label="模型用量时间范围">
            {TRAY_RANGES.map((preset) => (
              <button
                key={preset}
                type="button"
                aria-pressed={range === preset}
                onClick={() => setRange(preset)}
              >
                {RANGE_PRESETS[preset].label}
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
                <th scope="col">模型 ID</th>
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
              {visibleModels.map((model) => {
                const share =
                  totalCost > 0
                    ? (Number(model.totalCost) / totalCost) * 100
                    : null;
                return (
                  <tr key={model.modelId}>
                    <th scope="row">
                      {model.modelId.trim() ? (
                        <code>{model.modelId}</code>
                      ) : (
                        "未知模型"
                      )}
                    </th>
                    <td className="overview-model-number">
                      {count.format(model.requestCount)}
                    </td>
                    <td className="overview-model-number">
                      {formatTokens(model.totalTokens)}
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
                : `显示全部 ${count.format(models.length)} 个模型`}
            </button>
          )}
        </>
      )}
    </section>
  );
}
