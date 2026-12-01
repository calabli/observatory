import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { usageCall } from "../native/usageClient";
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

export type TopBarData = Pick<Dashboard, "summary" | "byApp" | "trends"> & {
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

/** Shown at most, the rest fold into one "其他" row. */
const TOP_APPS = 4;

/** With the desktop shell pushing a change event, polling is only a fallback. */
const PUSHED = typeof window !== "undefined" && !!window.__TAURI_INTERNALS__;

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
    const delay =
      activePlan.type === "rolling"
        ? refreshMs
        : Math.min(refreshMs, Math.max(0, cycleEndMs - Date.now()));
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
  const cycleApp = cycleRange ? activePlan.appType || undefined : undefined;

  const stats = useQuery({
    queryKey: [
      "top-bar",
      "dashboard",
      config.scope,
      config.range,
      dayKey,
      needSpeed,
      needLive,
      queryBounds,
      cycleApp,
    ],
    queryFn: () =>
      usageCall<TopBarData>("tray_dashboard", {
        ...queryBounds,
        ...(cycleRange ? { endDate: capAtNow(cycleWindow.endDate) } : {}),
        multiDevice: config.scope === "all",
        includeSpeed: needSpeed,
        includeLive: needLive,
        appType: cycleApp,
      }),
    enabled: live && !!status.data && (!cycleRange || !!cyclesQuery.data),
    // The hourly spend slides with time even without new records.
    refetchInterval: live
      ? hiddenNow
        ? PUSHED
          ? 120_000
          : 60_000
        : PUSHED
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
    refetchInterval: live ? (hiddenNow || PUSHED ? 120_000 : 30_000) : false,
    retry: false,
  });

  // The desktop shell announces new usage records and cycle edits, so the bar
  // updates at once instead of waiting for its next poll.
  const hiddenRef = useRef(hiddenNow);
  hiddenRef.current = hiddenNow;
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
        Promise.all([
          listen("usage-data-changed", () => {
            if (!active) return;
            // While tucked away, mark the figures stale; revealing refetches them.
            const refetchType = hiddenRef.current ? "none" : "active";
            for (const key of ["dashboard", "cycle-summary"]) {
              void qc.invalidateQueries({
                queryKey: ["top-bar", key],
                refetchType,
              });
            }
          }).then(track),
          listen("usage-cycles-changed", () => {
            if (active)
              void qc.invalidateQueries({ queryKey: ["top-bar", "cycles"] });
          }).then(track),
        ]),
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
      apps: [...ranked.slice(0, TOP_APPS), ...(other.cost > 0 ? [other] : [])],
      totalAppCost: ranked.reduce((sum, app) => sum + app.cost, 0),
    };
  }, [stats.data?.byApp]);

  const trendPoints = useMemo(
    () => (stats.data?.trends ?? []).slice(-10).map(trendTokens),
    [stats.data?.trends],
  );
  const trendPeak = useMemo(() => Math.max(1, ...trendPoints), [trendPoints]);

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

  const enabledPeerCount =
    lan.data?.devices.filter(
      (d) => d.enabled && d.paired && d.deviceId !== lan.data?.local?.deviceId,
    ).length ?? 0;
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
