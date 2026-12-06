import { useEffect, useState } from "react";
import { USAGE_PUSHED } from "../native/usageEvents";
import { waveColor } from "../theme/wave";
import { useQuery } from "@tanstack/react-query";
import { invoke } from "@tauri-apps/api/core";
import { X, ExternalLink, Power } from "lucide-react";
import observatoryMark from "../assets/observatory-mark.svg";
import { usageCall } from "../native/usageClient";
import { AppGlyph } from "../usage/AppGlyph";
import { effortLabel, effortToneClass } from "../usage/effortDisplay";
import { modelDisplayName } from "../usage/modelDisplay";
import {
  OTHER_MODEL_COLOR,
  buildModelSeries,
  effortColor,
  extractTokenParts,
  modelCacheHitRate,
} from "../usage/modelUsageShared";
import { formatMoney, formatTokens, timeLabel } from "../usage/ui";
import { trendTokens } from "../usage/chartData";
import { presetRange, RANGE_PRESETS, TRAY_RANGES } from "../usage/timeRange";
import { useLocalDayKey } from "../usage/useLocalDayKey";
import type { Dashboard, LanStatus, NativeStatus } from "../usage/types";
import { usagePeers } from "../usage/usageShared";
import "./tray.css";

type TrayData = Pick<
  Dashboard,
  "summary" | "byApp" | "trends" | "models" | "modelEfforts"
>;
type TrayRange = (typeof TRAY_RANGES)[number];
const intervals = (range: TrayRange) => {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return presetRange(range, today, "open");
};
export function TrayPanel() {
  const [range, setRange] = useState<TrayRange>("today");
  const [scope, setScope] = useState("all");
  const [listTab, setListTab] = useState<"model" | "app">("model");
  const [showEffort, setShowEffort] = useState(false);
  const [dayKey, syncDayKey] = useLocalDayKey();
  const [visible, setVisible] = useState(
    document.visibilityState === "visible",
  );
  const [theme, setTheme] = useState(
    () =>
      localStorage.getItem("observatory.color-scheme") ||
      (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"),
  );
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  useEffect(() => {
    const onVisibility = () => {
      const next = document.visibilityState === "visible";
      setVisible(next);
      if (next) syncDayKey();
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === "observatory.color-scheme" && event.newValue)
        setTheme(event.newValue);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        event.target instanceof HTMLElement &&
        event.target.tagName !== "SELECT"
      ) {
        void invoke("tray_action", { action: "close" }).catch(console.error);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("storage", onStorage);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [syncDayKey]);
  const status = useQuery({
    queryKey: ["tray", "status"],
    queryFn: () => usageCall<NativeStatus>("status"),
    enabled: visible,
    refetchInterval: visible ? 30000 : false,
    retry: false,
  });
  const lan = useQuery({
    queryKey: ["tray", "lan"],
    queryFn: () => usageCall<LanStatus>("lan_status"),
    enabled: visible && !!status.data,
    refetchInterval: visible ? 30000 : false,
    retry: false,
  });
  const enabled = usagePeers(lan.data);
  const peer = enabled.find((d) => d.deviceId === scope);
  useEffect(() => {
    if (lan.data && scope !== "all" && scope !== "local" && !peer)
      setScope("all");
  }, [lan.data, peer, scope]);
  const selectedAvailable = scope === "all" || scope === "local" || !!peer;
  const stats = useQuery({
    queryKey: ["tray", "dashboard", scope, range, dayKey],
    queryFn: () =>
      usageCall<TrayData>("tray_dashboard", {
        ...intervals(range),
        multiDevice: scope === "all",
        includeModels: true,
        ...(peer ? { deviceId: peer.deviceId } : {}),
      }),
    enabled: visible && !!status.data && !!lan.data && selectedAvailable,
    // New data arrives by the shell's change signal; this poll is a fallback.
    refetchInterval: visible ? (USAGE_PUSHED ? 120_000 : 30000) : false,
    refetchOnWindowFocus: true,
    retry: false,
  });
  const unknownEmptyPeer =
    !!peer && !peer.lastSyncAt && stats.data?.summary.totalRequests === 0;
  const visibleData =
    selectedAvailable && !stats.isError && !unknownEmptyPeer
      ? stats.data
      : undefined;
  const summary = visibleData?.summary;
  const apps = [...(visibleData?.byApp ?? [])]
    .sort((a, b) => Number(b.summary.totalCost) - Number(a.summary.totalCost))
    .slice(0, 3);
  const rawModels = visibleData?.models ?? [];
  const rawEfforts = visibleData?.modelEfforts ?? [];
  const hasRecordedEfforts = rawEfforts.some((e) =>
    Boolean(e.reasoningEffort?.trim()),
  );
  const { colorByModel, total: totalModelCost } = buildModelSeries(
    rawModels,
    "cost",
    modelDisplayName,
    5,
  );
  const topModels = [...rawModels]
    .sort(
      (a, b) =>
        (Number(b.totalCost) || 0) - (Number(a.totalCost) || 0) ||
        b.totalTokens - a.totalTokens,
    )
    .slice(0, 4);
  const topEfforts = [...rawEfforts]
    .sort(
      (a, b) =>
        (Number(b.totalCost) || 0) - (Number(a.totalCost) || 0) ||
        b.totalTokens - a.totalTokens,
    )
    .slice(0, 4);
  // The slice also feeds the bar titles, so do not re-slice inside the loop.
  const recentTrend = (visibleData?.trends ?? []).slice(-15);
  const points = recentTrend.map(trendTokens);
  const peak = Math.max(0, ...points);
  const cacheDenominator = summary
    ? summary.totalInputTokens +
      summary.totalCacheReadTokens +
      summary.totalCacheCreationTokens
    : 0;
  const name = (app: string) =>
    status.data?.sources.find((s) => s.id === app)?.name ?? app;
  const pendingPeers = enabled.filter((d) => !d.lastSyncAt).length;
  const failedPeers = enabled.filter((d) => d.lastError).length;
  const syncedTimes = enabled.flatMap((d) =>
    d.lastSyncAt ? [d.lastSyncAt] : [],
  );
  const oldestSync = syncedTimes.length ? Math.min(...syncedTimes) : null;
  const info =
    scope === "all"
      ? enabled.length
        ? `本机 + ${enabled.length} 台设备${pendingPeers ? ` · ${pendingPeers} 台同步时间未知` : ""}${failedPeers ? ` · ${failedPeers} 台同步失败` : ""}${oldestSync ? ` · 最早同步 ${timeLabel(oldestSync)}` : ""}`
        : "仅本机（没有启用的远端设备）"
      : scope === "local"
        ? "仅本机"
        : peer
          ? `${peer.deviceName} · ${peer.lastSyncAt ? timeLabel(peer.lastSyncAt) : "同步时间未知，数据可能不完整"}${peer.lastError ? " · 同步失败，显示缓存" : ""}`
          : "设备不可用";
  const action = (name: string) =>
    void invoke("tray_action", { action: name }).catch(console.error);
  return (
    <div
      className="obs-shell tray-shell"
      style={{ colorScheme: theme === "dark" ? "dark" : "light" }}
    >
      <div className="tray-panel">
        <header className="tray-head">
          <div className="tray-brand">
            <span className="tray-mark">
              <img src={observatoryMark} alt="" />
            </span>
            <span>
              <strong>观测台</strong>
              <small>OBSERVATORY</small>
            </span>
          </div>
          <span className="tray-status">
            {status.isError
              ? "连接失败"
              : status.data
                ? "本机运行中"
                : "连接中"}
          </span>
          <button
            className="tray-icon"
            aria-label="关闭面板"
            onClick={() => action("close")}
          >
            <X size={17} />
          </button>
        </header>
        <main className="tray-body">
          <div className="tray-heading">
            <div>
              <h1>用量概览</h1>
            </div>
            <div className="tray-range" aria-label="统计时间">
              {TRAY_RANGES.map((key) => (
                <button
                  key={key}
                  aria-pressed={range === key}
                  onClick={() => setRange(key)}
                >
                  {RANGE_PRESETS[key].label}
                </button>
              ))}
            </div>
          </div>
          <div className="tray-device">
            <label htmlFor="tray-device">统计设备</label>
            <select
              id="tray-device"
              value={scope}
              onChange={(e) => setScope(e.target.value)}
            >
              <option value="all">全部设备 · {1 + enabled.length} 台</option>
              <option value="local">
                本机 · {lan.data?.local.deviceName ?? "本机"}
              </option>
              {enabled.map((d) => (
                <option key={d.deviceId} value={d.deviceId}>
                  {d.deviceName}
                  {d.lastSyncAt ? "" : " · 同步时间未知"}
                </option>
              ))}
            </select>
          </div>
          <div className="tray-device-note">{info}</div>
          {(stats.isError || status.isError || lan.isError) && (
            <p className="tray-error" role="alert">
              读取失败：{String(stats.error ?? status.error ?? lan.error)}
            </p>
          )}
          {status.data?.initialImportError && (
            <p className="tray-error" role="alert">
              历史用量导入未完成，请打开观测台查看。
            </p>
          )}
          {!selectedAvailable && (
            <p className="tray-error">所选设备不存在或未启用，请重新选择。</p>
          )}
          <div className="tray-hero">
            <div>
              <span>
                估算费用 <small>USD</small>
              </span>
              <strong>{summary ? formatMoney(summary.totalCost) : "—"}</strong>
            </div>
            <div
              className="tray-bars"
              role="img"
              aria-label="所选范围 Token 趋势"
            >
              {points.map((v, i) => (
                <span
                  key={i}
                  title={recentTrend[i]?.date}
                  style={{
                    height:
                      peak > 0 ? `${Math.max(2, (v / peak) * 100)}%` : "2%",
                    background: waveColor(i, points.length),
                  }}
                />
              ))}
            </div>
          </div>
          <div className="tray-stats">
            {[
              ["请求次数", summary?.totalRequests.toLocaleString()],
              [
                "总 Token",
                summary ? formatTokens(summary.realTotalTokens) : undefined,
              ],
              [
                "缓存命中率",
                summary && cacheDenominator > 0
                  ? (summary.cacheHitRate * 100).toFixed(1) + "%"
                  : undefined,
              ],
              [
                "成功率",
                summary && summary.totalRequests > 0
                  ? summary.successRate.toFixed(1) + "%"
                  : undefined,
              ],
            ].map(([label, value]) => (
              <div key={label}>
                <span>{label}</span>
                <strong>{value ?? "—"}</strong>
              </div>
            ))}
          </div>
          <div className="tray-section">
            <div
              className="tray-section-tabs"
              role="tablist"
              aria-label="用量分类"
            >
              <button
                type="button"
                role="tab"
                aria-selected={listTab === "model"}
                onClick={() => setListTab("model")}
              >
                模型用量
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={listTab === "app"}
                onClick={() => setListTab("app")}
              >
                应用用量
              </button>
            </div>
            {listTab === "model" && hasRecordedEfforts ? (
              <label className="tray-effort-toggle">
                <input
                  type="checkbox"
                  checked={showEffort}
                  onChange={(e) => setShowEffort(e.target.checked)}
                />
                <span>含等级</span>
              </label>
            ) : (
              <span>
                {listTab === "model"
                  ? rawModels.length > topModels.length
                    ? "费用前四 · USD"
                    : "按费用 · USD"
                  : (visibleData?.byApp.length ?? 0) > apps.length
                    ? "费用前三 · USD"
                    : "按费用 · USD"}
              </span>
            )}
          </div>
          {listTab === "model" ? (
            <div className="tray-models">
              {showEffort && hasRecordedEfforts ? (
                topEfforts.length ? (
                  topEfforts.map((row, idx) => {
                    const cost = Number(row.totalCost) || 0;
                    const pct =
                      totalModelCost > 0 ? (cost / totalModelCost) * 100 : 0;
                    const mColor =
                      colorByModel.get(row.model) ?? OTHER_MODEL_COLOR;
                    const eColor = effortColor(row.reasoningEffort);
                    return (
                      <div
                        className="tray-model-row"
                        key={`${row.model}-${row.reasoningEffort ?? ""}-${idx}`}
                      >
                        <div className="tray-model-top">
                          <span className="tray-model-name">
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
                          <b>{formatMoney(row.totalCost)}</b>
                        </div>
                        <div className="tray-model-sub">
                          <div className="tray-model-bar" aria-hidden="true">
                            <span
                              style={{
                                width: `${Math.min(100, pct)}%`,
                                background: eColor,
                              }}
                            />
                          </div>
                          <small>
                            {formatTokens(row.totalTokens)} · {pct.toFixed(0)}%
                          </small>
                        </div>
                      </div>
                    );
                  })
                ) : (
                  <p>
                    {stats.isLoading
                      ? "正在读取…"
                      : unknownEmptyPeer
                        ? "未发现可用缓存"
                        : "暂无模型用量记录"}
                  </p>
                )
              ) : topModels.length ? (
                topModels.map((m) => {
                  const cost = Number(m.totalCost) || 0;
                  const pct =
                    totalModelCost > 0 ? (cost / totalModelCost) * 100 : 0;
                  const color = colorByModel.get(m.model) ?? OTHER_MODEL_COLOR;
                  const hit = modelCacheHitRate(extractTokenParts(m));
                  return (
                    <div className="tray-model-row" key={m.model}>
                      <div className="tray-model-top">
                        <span className="tray-model-name">
                          <i style={{ background: color }} />
                          <span title={m.model}>
                            {modelDisplayName(m.model)}
                          </span>
                        </span>
                        <b>{formatMoney(m.totalCost)}</b>
                      </div>
                      <div className="tray-model-sub">
                        <div className="tray-model-bar" aria-hidden="true">
                          <span
                            style={{
                              width: `${Math.min(100, pct)}%`,
                              background: color,
                            }}
                          />
                        </div>
                        <small>
                          {formatTokens(m.totalTokens)}
                          {hit !== null ? ` · 命中 ${hit.toFixed(0)}%` : ""}
                        </small>
                      </div>
                    </div>
                  );
                })
              ) : (
                <p>
                  {stats.isLoading
                    ? "正在读取…"
                    : unknownEmptyPeer
                      ? "未发现可用缓存"
                      : "暂无模型用量记录"}
                </p>
              )}
            </div>
          ) : (
            <div className="tray-apps">
              {apps.length ? (
                apps.map((a) => (
                  <div key={a.appType}>
                    <AppGlyph app={a.appType} />
                    <span>
                      {name(a.appType)}
                      <small>
                        {a.summary.totalRequests.toLocaleString()} 次请求
                      </small>
                    </span>
                    <b>{formatMoney(a.summary.totalCost)}</b>
                  </div>
                ))
              ) : (
                <p>
                  {stats.isLoading
                    ? "正在读取…"
                    : unknownEmptyPeer
                      ? "未发现可用缓存"
                      : "暂无用量记录"}
                </p>
              )}
            </div>
          )}
          <div className="tray-foot">
            <span>
              本机采集：{status.data?.lastScanAt ? "已扫描" : "尚未扫描"}
            </span>
            <span>
              {status.data?.lastScanAt
                ? new Date(status.data.lastScanAt).toLocaleTimeString("zh-CN", {
                    hour12: false,
                  })
                : "—"}
            </span>
            <span>
              {status.data?.refreshInterval === "manual"
                ? "手动刷新"
                : status.data?.refreshInterval
                  ? `每 ${status.data.refreshInterval} 秒`
                  : "—"}
            </span>
          </div>
        </main>
        <footer className="tray-actions">
          <button className="tray-primary" onClick={() => action("open")}>
            <ExternalLink size={14} />
            打开观测台
          </button>
          <button onClick={() => action("quit")}>
            <Power size={14} />
            退出
          </button>
        </footer>
      </div>
    </div>
  );
}
