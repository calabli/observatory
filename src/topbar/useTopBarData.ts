import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { usageCall } from "../native/usageClient";
import { keepSelectionData } from "../lib/keepSelectionData";
import {
  USAGE_PUSHED,
  useUsageDataEvents,
  useUsageRefresh,
} from "../native/usageEvents";
import { formatMoney, formatTokens } from "../usage/ui";
import { trendTokens } from "../usage/chartData";
import { presetRange } from "../usage/timeRange";
import {
  computeCyclePace,
  computeCycleWindow,
  DEFAULT_CYCLE_PLANS,
  normalizeCyclePlan,
  type UsageCyclePlan,
} from "../usage/cycles";
import type { Dashboard, LanStatus, NativeStatus } from "../usage/types";
import { modelDisplayName } from "../usage/modelDisplay";
import {
  OTHER_MODEL_COLOR,
  aggregateEffortTotals,
  buildModelSeries,
  buildStackedModelSeries,
  extractTokenParts,
  modelCacheHitRate,
} from "../usage/modelUsageShared";
import { usagePeers } from "../usage/usageShared";
import {
  appBarColor,
  computeSpeedTokensPerSec,
  hourlyCost,
  LIVE_ACTIVE_SECONDS,
  projectTodayCost,
  type TopBarConfig,
  type TopBarLive,
  type UsageSpeedSummary,
} from "./topBarConfig";

export type TopBarData = Pick<
  Dashboard,
  "summary" | "byApp" | "trends" | "models" | "modelEfforts" | "modelTrends"
> & {
  speed?: UsageSpeedSummary;
  live?: TopBarLive;
};

/** One row of the tool share: `appType` is null for the folded "其他" row. */
export type TopBarAppShare = {
  appType: string | null;
  cost: number;
  requests: number;
  tokens: number;
  color: string;
};

export type TopBarModelShare = {
  id: string | null;
  label: string;
  cost: number;
  requests: number;
  tokens: number;
  cacheHitPct: number | null;
  color: string;
};

/** Shown at most, the rest fold into one "其他" row. */
const TOP_APPS = 4;

const TOP_BAR_USAGE_KEYS = [
  ["top-bar", "dashboard"],
  ["top-bar", "cycle-summary"],
] as const;

type Options = {
  config: TopBarConfig;
  visible: boolean;
  /** The details drawer is mounted, so its figures are needed. */
  expanded: boolean;
  /** Tucked away by auto-hide: poll slowly, refresh on reveal. */
  hiddenNow: boolean;
  dayKey: string | number;
};

/** Every query and derived figure the top bar shows, shared by all modes and the drawer. */
export function useTopBarData({
  config,
  visible,
  expanded,
  hiddenNow,
  dayKey,
}: Options) {
  const qc = useQueryClient();
  const live = visible && config.enabled;
  // Clock for "x 分钟前" and reset countdowns.
  const [nowMs, setNowMs] = useState(() => Date.now());

  const status = useQuery({
    queryKey: ["top-bar", "status"],
    queryFn: () => usageCall<NativeStatus>("status"),
    enabled: live,
    refetchInterval: live ? 30000 : false,
    retry: false,
  });

  const lan = useQuery({
    queryKey: ["top-bar", "lan"],
    queryFn: () => usageCall<LanStatus>("lan_status"),
    enabled: live && !!status.data,
    refetchInterval: live ? 30000 : false,
    retry: false,
  });

  const cyclesQuery = useQuery({
    queryKey: ["top-bar", "cycles"],
    queryFn: () => usageCall<Partial<UsageCyclePlan>[]>("usage_cycles_get"),
    enabled:
      live && (config.modules.quota || config.range === "cycle" || expanded),
    staleTime: 60_000,
    refetchInterval: live ? 60_000 : false,
    retry: false,
  });

  const activePlan = useMemo<UsageCyclePlan>(() => {
    const list = (cyclesQuery.data ?? []).map((item, i) =>
      normalizeCyclePlan(item, i),
    );
    const withQuota = list.find(
      (p) => p.quotaMetric !== "none" && p.quotaLimit > 0,
    );
    return withQuota ?? list[0] ?? DEFAULT_CYCLE_PLANS[0];
  }, [cyclesQuery.data]);

  const cycleWindow = useMemo(
    () => computeCycleWindow(activePlan, new Date(nowMs), 0),
    [activePlan, nowMs],
  );
  const cycleEndMs = cycleWindow.end.getTime();

  useEffect(() => {
    if (live) setNowMs(Date.now());
  }, [live, hiddenNow, dayKey]);

  useEffect(() => {
    if (!live) return;
    const refreshMs = hiddenNow ? 60_000 : 30_000;
    const rawDelay =
      activePlan.type === "rolling"
        ? refreshMs
        : Math.min(refreshMs, Math.max(0, cycleEndMs - Date.now()));
    // Floor at 1s so an expiring/stale cycleEndMs can never trigger a 0ms timer spin.
    const delay = Math.max(1000, rawDelay);
    const timer = window.setTimeout(() => setNowMs(Date.now()), delay);
    return () => window.clearTimeout(timer);
  }, [live, hiddenNow, activePlan.type, cycleEndMs, nowMs]);

  // Queries stop at "now" so the open cycle never reaches into the future. The
  // cap is applied when a request is sent, not in the query key: a key that
  // changed with every clock tick would empty the bar each time.
  const capAtNow = (endDate: number) =>
    Math.min(endDate, Math.floor(Date.now() / 1000));

  const cycleRange = config.range === "cycle";
  const queryBounds = useMemo(() => {
    void dayKey;
    if (config.range === "cycle") {
      return {
        startDate: cycleWindow.startDate,
        endDate: cycleWindow.endDate,
      };
    }
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    return presetRange(config.range, today, "open");
  }, [config.range, cycleWindow.endDate, cycleWindow.startDate, dayKey]);

  const needSpeed = config.modules.speed || expanded;
  const needLive = config.modules.pace || config.modules.live || expanded;
  const needModels = expanded;
  const cycleApp = cycleRange ? activePlan.appType || undefined : undefined;

  // A rolling window moves with every clock tick, so it is identified by its length.
  const cycleSelection = JSON.stringify([
    config.scope,
    activePlan.id,
    activePlan.appType,
    activePlan.type === "rolling"
      ? activePlan.rollingHours
      : [cycleWindow.startDate, cycleWindow.endDate],
  ]);
  const statsSelection = cycleRange
    ? cycleSelection
    : JSON.stringify([config.scope, config.range, dayKey]);

  const stats = useQuery({
    queryKey: [
      "top-bar",
      "dashboard",
      config.scope,
      config.range,
      dayKey,
      needSpeed,
      needLive,
      needModels,
      queryBounds,
      cycleApp,
      statsSelection,
    ],
    queryFn: () =>
      usageCall<TopBarData>("tray_dashboard", {
        ...queryBounds,
        ...(cycleRange ? { endDate: capAtNow(cycleWindow.endDate) } : {}),
        multiDevice: config.scope === "all",
        includeSpeed: needSpeed,
        includeLive: needLive,
        includeModels: needModels,
        appType: cycleApp,
      }),
    enabled: live && !!status.data && (!cycleRange || !!cyclesQuery.data),
    placeholderData: keepSelectionData(statsSelection),
    // The hourly spend slides with time even without new records.
    refetchInterval: live
      ? hiddenNow
        ? USAGE_PUSHED
          ? 120_000
          : 60_000
        : USAGE_PUSHED
          ? 60_000
          : 15_000
      : false,
    retry: false,
  });

  const separateCycleQuery = useQuery({
    queryKey: [
      "top-bar",
      "cycle-summary",
      config.scope,
      activePlan.id,
      activePlan.appType,
      cycleWindow.startDate,
      cycleWindow.endDate,
      dayKey,
      cycleSelection,
    ],
    queryFn: () =>
      usageCall<TopBarData>("tray_dashboard", {
        startDate: cycleWindow.startDate,
        endDate: capAtNow(cycleWindow.endDate),
        multiDevice: config.scope === "all",
        // A plan tied to one app (Claude's weekly quota) counts only that app.
        ...(activePlan.appType ? { appType: activePlan.appType } : {}),
      }),
    enabled:
      live &&
      !!status.data &&
      !cycleRange &&
      (config.modules.quota || expanded),
    placeholderData: keepSelectionData(cycleSelection),
    refetchInterval: live
      ? hiddenNow || USAGE_PUSHED
        ? 120_000
        : 30_000
      : false,
    retry: false,
  });

  const hiddenRef = useRef(hiddenNow);
  const wasHiddenRef = useRef(hiddenNow);
  hiddenRef.current = hiddenNow;
  const canRefresh = useCallback(() => !hiddenRef.current, []);
  const refreshUsage = useUsageRefresh(TOP_BAR_USAGE_KEYS, canRefresh);
  useUsageDataEvents(refreshUsage);
  useEffect(() => {
    if (wasHiddenRef.current && !hiddenNow) refreshUsage();
    wasHiddenRef.current = hiddenNow;
  }, [hiddenNow, refreshUsage]);

  useEffect(() => {
    if (!window.__TAURI_INTERNALS__) return;
    let active = true;
    const unlisteners: (() => void)[] = [];
    const track = (unlisten: () => void) => {
      if (active) unlisteners.push(unlisten);
      else unlisten();
    };
    void import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen("usage-cycles-changed", () => {
          if (active)
            void qc.invalidateQueries({ queryKey: ["top-bar", "cycles"] });
        }).then(track),
      )
      .catch(() => {});
    return () => {
      active = false;
      unlisteners.forEach((unlisten) => unlisten());
    };
  }, [qc]);

  const summary = stats.data?.summary;
  const quotaQuery = cycleRange ? stats : separateCycleQuery;
  const quotaUnavailable = cyclesQuery.isError || quotaQuery.isError;
  const cycleSummary =
    !quotaUnavailable && cyclesQuery.isSuccess
      ? quotaQuery.data?.summary
      : undefined;
  const cyclePace = useMemo(
    () =>
      cycleSummary
        ? computeCyclePace(activePlan, cycleSummary, cycleWindow, 0)
        : null,
    [activePlan, cycleSummary, cycleWindow],
  );

  const { apps, totalAppCost } = useMemo(() => {
    const ranked: TopBarAppShare[] = (stats.data?.byApp ?? [])
      .map((app) => ({
        appType: app.appType,
        cost: Math.max(0, Number(app.summary.totalCost) || 0),
        requests: app.summary.totalRequests || 0,
        tokens: app.summary.realTotalTokens || 0,
        color: appBarColor(app.appType),
      }))
      .sort((a, b) => b.cost - a.cost);
    const rest = ranked.slice(TOP_APPS);
    const other: TopBarAppShare = {
      appType: null,
      cost: rest.reduce((sum, app) => sum + app.cost, 0),
      requests: rest.reduce((sum, app) => sum + app.requests, 0),
      tokens: rest.reduce((sum, app) => sum + app.tokens, 0),
      color: "var(--tb-muted)",
    };
    return {
      apps: [...ranked.slice(0, TOP_APPS), ...(rest.length > 0 ? [other] : [])],
      totalAppCost: ranked.reduce((sum, app) => sum + app.cost, 0),
    };
  }, [stats.data?.byApp]);

  const trendPoints = useMemo(
    () => (stats.data?.trends ?? []).slice(-10).map(trendTokens),
    [stats.data?.trends],
  );
  const trendPeak = useMemo(() => Math.max(1, ...trendPoints), [trendPoints]);

  const {
    topModels,
    totalModelCost,
    modelStackedBars,
    effortShares,
    hasRecordedEfforts,
  } = useMemo(() => {
    const rawModels = stats.data?.models ?? [];
    const { series, colorByModel, total } = buildModelSeries(
      rawModels,
      "cost",
      modelDisplayName,
      TOP_APPS,
    );
    const sorted = [...rawModels].sort(
      (a, b) =>
        (Number(b.totalCost) || 0) - (Number(a.totalCost) || 0) ||
        b.totalTokens - a.totalTokens,
    );
    const head: TopBarModelShare[] = sorted.slice(0, TOP_APPS).map((m) => {
      const parts = extractTokenParts(m);
      return {
        id: m.model,
        label: modelDisplayName(m.model),
        cost: Math.max(0, Number(m.totalCost) || 0),
        requests: m.requestCount || 0,
        tokens: m.totalTokens || 0,
        cacheHitPct: modelCacheHitRate(parts),
        color: colorByModel.get(m.model) ?? OTHER_MODEL_COLOR,
      };
    });
    const rest = sorted.slice(TOP_APPS);
    if (rest.length > 0) {
      head.push({
        id: null,
        label: `其他 ${rest.length} 个模型`,
        cost: rest.reduce(
          (s, m) => s + Math.max(0, Number(m.totalCost) || 0),
          0,
        ),
        requests: rest.reduce((s, m) => s + (m.requestCount || 0), 0),
        tokens: rest.reduce((s, m) => s + (m.totalTokens || 0), 0),
        cacheHitPct: null,
        color: "var(--tb-muted)",
      });
    }
    const bars = buildStackedModelSeries(
      // The same latest buckets as the token trend beside it.
      (stats.data?.modelTrends ?? []).slice(-10),
      series,
      "cost",
    );
    const eff = aggregateEffortTotals(stats.data?.modelEfforts ?? [], "cost");
    return {
      topModels: head,
      totalModelCost: total,
      modelStackedBars: bars,
      effortShares: eff.items.slice(0, TOP_APPS + 1),
      hasRecordedEfforts: eff.hasRecordedEfforts,
    };
  }, [stats.data?.models, stats.data?.modelEfforts, stats.data?.modelTrends]);

  const cacheHitPct = useMemo(() => {
    if (!summary) return null;
    const denom =
      summary.totalInputTokens +
      summary.totalCacheReadTokens +
      summary.totalCacheCreationTokens;
    if (denom <= 0) return null;
    return Math.round((summary.totalCacheReadTokens / denom) * 100);
  }, [summary]);

  const speedInfo = useMemo(
    () => computeSpeedTokensPerSec(stats.data?.speed),
    [stats.data?.speed],
  );
  const speedText = speedInfo
    ? `${speedInfo.estimated ? "≈" : ""}${Math.round(speedInfo.value)} t/s`
    : null;

  const liveData = stats.data?.live;
  const hourly = hourlyCost(liveData);
  const projection =
    config.range === "today"
      ? projectTodayCost(Number(summary?.totalCost), nowMs)
      : null;
  const latest = liveData?.latest ?? null;
  const latestAgo = latest
    ? Math.max(0, Math.floor(nowMs / 1000) - latest.createdAt)
    : null;
  const liveActive = latestAgo !== null && latestAgo < LIVE_ACTIVE_SECONDS;
  const resetMs = cycleEndMs - nowMs;
  const rollingLabel =
    activePlan.type === "rolling"
      ? `滚动 ${activePlan.rollingHours} 小时`
      : null;

  const enabledPeerCount = usagePeers(lan.data).length;
  const scopeLabel =
    config.scope === "all"
      ? enabledPeerCount > 0
        ? `全部设备 · ${enabledPeerCount + 1} 台`
        : "全部设备"
      : "仅本机";

  const sourceName = useCallback(
    (appId: string | null) =>
      appId === null
        ? "其他"
        : (status.data?.sources.find((s) => s.id === appId)?.name ?? appId),
    [status.data?.sources],
  );

  const quotaPct = cyclePace
    ? Math.round(cyclePace.hasQuota ? cyclePace.usagePct : cyclePace.timePct)
    : null;
  const topApp = apps[0];

  return {
    stats,
    activePlan,
    cycleApp,
    cyclePace,
    summary,
    apps,
    totalAppCost,
    topModels,
    totalModelCost,
    modelStackedBars,
    effortShares,
    hasRecordedEfforts,
    topApp,
    topAppPct:
      topApp && totalAppCost > 0
        ? Math.round((topApp.cost / totalAppCost) * 100)
        : 0,
    trendPoints,
    trendPeak,
    cacheHitPct,
    speedText,
    liveData,
    projection,
    latest,
    latestAgo,
    liveActive,
    resetMs,
    rollingLabel,
    scopeLabel,
    sourceName,
    costText: summary ? formatMoney(summary.totalCost) : "—",
    tokensText: summary ? formatTokens(summary.realTotalTokens) : "—",
    paceText: hourly !== null ? `${formatMoney(String(hourly))}/h` : "—/h",
    quotaText:
      quotaPct === null
        ? quotaUnavailable
          ? "额度不可用"
          : "—"
        : `${quotaPct}%`,
    quotaMessage: quotaUnavailable ? "额度数据暂不可用" : "正在读取额度数据",
    quotaClamped: Math.max(0, Math.min(100, quotaPct ?? 0)),
    quotaWarn: cyclePace?.status === "fast" || cyclePace?.status === "over",
  };
}

export type TopBarModel = ReturnType<typeof useTopBarData>;
