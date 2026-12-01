import { ExternalLink, EyeOff, RefreshCw, Settings2 } from "lucide-react";
import { formatMoney, formatTokens } from "../usage/ui";
import { formatCountdown } from "../usage/cycles";
import {
  nextTopBarRange,
  TOP_BAR_RANGE_LABELS,
  type TopBarConfig,
} from "./topBarConfig";
import { runTopBarAction } from "./topBarBridge";
import { LiveMetric, waveBarColor } from "./TopBarMetrics";
import type { TopBarModel } from "./useTopBarData";

type Props = {
  model: TopBarModel;
  config: TopBarConfig;
  updateConfig: (patch: Partial<TopBarConfig>) => void;
  syncing: boolean;
  syncMessage: string;
  onSync: () => void;
};

/** The details panel, the same in every mode. */
export function TopBarDrawer({
  model,
  config,
  updateConfig,
  syncing,
  syncMessage,
  onSync,
}: Props) {
  const {
    summary,
    liveData,
    projection,
    latest,
    cacheHitPct,
    speedText,
    sourceName,
  } = model;
  return (
    <>
      <div className="tb-kpi-grid">
        <div className="tb-card">
          <div className="tb-card-label">
            {model.cycleApp
              ? `${sourceName(model.cycleApp)} · 周期`
              : TOP_BAR_RANGE_LABELS[config.range]}
            估算费用
          </div>
          <div className="tb-card-val tb-num">{model.costText}</div>
        </div>
        <div className="tb-card">
          <div className="tb-card-label">Token / 请求</div>
          <div className="tb-card-val tb-num">
            {model.tokensText}
            <span className="tb-card-sub">
              · {summary ? `${summary.totalRequests}次` : "—"}
            </span>
          </div>
        </div>
        <div className="tb-card">
          <div className="tb-card-label">近 1 小时</div>
          <div className="tb-card-val tb-num">
            {model.paceText}
            <span className="tb-card-sub">
              {liveData ? ` · ${liveData.lastHour.totalRequests}次` : ""}
            </span>
          </div>
        </div>
        <div className="tb-card">
          <div className="tb-card-label">缓存命中 / 速率</div>
          <div className="tb-card-val tb-num">
            {cacheHitPct !== null ? `${cacheHitPct}%` : "—"}
            <span className="tb-card-sub">
              {speedText ? `· ${speedText}` : ""}
            </span>
          </div>
        </div>
      </div>

      {(latest || projection !== null) && (
        <div className="tb-live-line">
          <LiveMetric model={model} withModel />
          {projection !== null && (
            <span className="tb-muted">
              按今日平均速率，预计今日 {formatMoney(String(projection))}
            </span>
          )}
        </div>
      )}

      <div className="tb-body-grid">
        <AppShares model={model} />
        <TrendAndQuota model={model} config={config} />
      </div>

      <div className="tb-foot">
        <div className="tb-foot-group">
          <button
            type="button"
            className="tb-chip"
            onClick={() =>
              updateConfig({ range: nextTopBarRange(config.range) })
            }
          >
            范围：{TOP_BAR_RANGE_LABELS[config.range]}
          </button>
          <button
            type="button"
            className="tb-chip"
            onClick={() =>
              updateConfig({
                scope: config.scope === "all" ? "local" : "all",
              })
            }
          >
            {model.scopeLabel}
          </button>
          <button
            type="button"
            className="tb-chip"
            onClick={onSync}
            disabled={syncing}
          >
            <RefreshCw size={11} className={syncing ? "tb-spin" : ""} />
            刷新
          </button>
        </div>
        <div className="tb-foot-group">
          <button
            type="button"
            className="tb-chip"
            title="打开顶部信息栏设置"
            onClick={() => void runTopBarAction("settings")}
          >
            <Settings2 size={11} />
            设置
          </button>
          <button
            type="button"
            className="tb-chip"
            title="打开观测台主窗口"
            onClick={() => void runTopBarAction("open")}
          >
            <ExternalLink size={11} />
            主窗口
          </button>
          <button
            type="button"
            className="tb-chip"
            title="隐藏顶部信息栏（可从菜单栏重新开启）"
            aria-label="隐藏顶部信息栏"
            onClick={() => void runTopBarAction("hide")}
          >
            <EyeOff size={11} />
          </button>
        </div>
      </div>
      <div className="tb-sync-status" role="status">
        {syncMessage}
      </div>
    </>
  );
}

/** Cost share per tool, with each tool's requests and tokens, and the total underneath. */
function AppShares({ model }: { model: TopBarModel }) {
  const { apps, totalAppCost, sourceName } = model;
  const totalRequests = apps.reduce((sum, a) => sum + a.requests, 0);
  const totalTokens = apps.reduce((sum, a) => sum + a.tokens, 0);
  return (
    <div className="tb-card tb-app-card">
      <div className="tb-section-head">
        <span>工具消耗构成</span>
        <span>{model.scopeLabel}</span>
      </div>
      <div className="tb-app-rows">
        {apps.length > 0 ? (
          apps.map((a) => {
            const pct =
              totalAppCost > 0 ? Math.round((a.cost / totalAppCost) * 100) : 0;
            return (
              <div className="tb-app-entry" key={a.appType ?? "other"}>
                <div className="tb-app-row">
                  <span
                    className="tb-app-dot"
                    style={{ background: a.color }}
                  />
                  <span className="tb-app-name">{sourceName(a.appType)}</span>
                  <div className="tb-app-meter">
                    <span style={{ width: `${pct}%`, background: a.color }} />
                  </div>
                  <span className="tb-app-cost tb-num">
                    {formatMoney(String(a.cost))}
                  </span>
                  <span className="tb-app-pct tb-num">{pct}%</span>
                </div>
                <div className="tb-app-detail tb-num">
                  {a.requests} 次 · {formatTokens(a.tokens)} tok
                </div>
              </div>
            );
          })
        ) : (
          <div className="tb-card-label">当前时段暂无用量记录</div>
        )}
      </div>
      {apps.length > 1 && (
        <div className="tb-app-total tb-num">
          <span className="tb-muted">合计</span>
          <span>
            {formatMoney(String(totalAppCost))}
            <span className="tb-muted">
              {" "}
              · {totalRequests} 次 · {formatTokens(totalTokens)} tok
            </span>
          </span>
        </div>
      )}
    </div>
  );
}

function TrendAndQuota({
  model,
  config,
}: {
  model: TopBarModel;
  config: TopBarConfig;
}) {
  const { trendPoints, trendPeak, cyclePace, activePlan } = model;
  return (
    <div className="tb-card">
      <div className="tb-section-head">
        <span>趋势分布</span>
        <span className="tb-num">
          {model.speedText ?? TOP_BAR_RANGE_LABELS[config.range]}
        </span>
      </div>
      <div className="tb-chart-bars">
        {(trendPoints.length > 0
          ? trendPoints
          : Array.from({ length: 10 }, () => 0)
        ).map((val, i, arr) => (
          <span
            key={i}
            style={{
              height: `${Math.max(5, Math.round((val / trendPeak) * 42))}px`,
              background: waveBarColor(i, arr.length),
              opacity: val > 0 ? 0.92 : 0.24,
            }}
          />
        ))}
      </div>
      <div className="tb-quota-box">
        <div className="tb-quota-head">
          <span className="tb-muted">{activePlan.name}</span>
          <span className="tb-num">
            {cyclePace?.hasQuota && `${model.quotaText} · `}
            {model.rollingLabel ?? `距重置 ${formatCountdown(model.resetMs)}`}
          </span>
        </div>
        {!cyclePace && (
          <div className="tb-quota-sub tb-muted">{model.quotaMessage}</div>
        )}
        {cyclePace?.hasQuota && (
          <div className="tb-quota-sub tb-muted">
            {activePlan.quotaMetric === "cost"
              ? `${formatMoney(String(cyclePace.usedValue))} / ${formatMoney(String(cyclePace.limitValue))}`
              : activePlan.quotaMetric === "tokens"
                ? `${cyclePace.usedValue.toFixed(1)}M / ${cyclePace.limitValue}M tok`
                : `${Math.round(cyclePace.usedValue)} / ${cyclePace.limitValue} 次`}
            {" · "}
            {cyclePace.status === "over"
              ? "已超额"
              : cyclePace.status === "fast"
                ? "节奏偏快"
                : "节奏正常"}
          </div>
        )}
        {cyclePace && (
          <div className="tb-quota-wide">
            <span
              className={`tb-quota-fill${model.quotaWarn ? " is-warn" : ""}`}
              style={{ width: `${model.quotaClamped}%` }}
            />
          </div>
        )}
      </div>
    </div>
  );
}
