import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ChevronDown,
  ExternalLink,
  EyeOff,
  RefreshCw,
  Settings2,
} from "lucide-react";
import observatoryMark from "../assets/observatory-mark.svg";
import { usageCall } from "../native/usageClient";
import { formatMoney, formatTokens, friendlyError } from "../usage/ui";
import { countSyncFailures, type SyncResult } from "../usage/usageShared";
import { trendTokens } from "../usage/chartData";
import { presetRange } from "../usage/timeRange";
import { useLocalDayKey } from "../usage/useLocalDayKey";
import {
  computeCyclePace,
  computeCycleWindow,
  DEFAULT_CYCLE_PLANS,
  formatCountdown,
  normalizeCyclePlan,
  type UsageCyclePlan,
} from "../usage/cycles";
import type { Dashboard, LanStatus, NativeStatus } from "../usage/types";
import {
  appBarColor,
  computeSpeedTokensPerSec,
  DEFAULT_TOP_BAR_CONFIG,
  formatAgo,
  formatShortCountdown,
  hourlyCost,
  LIVE_ACTIVE_SECONDS,
  projectTodayCost,
  shortModelName,
  nextTopBarRange,
  normalizeTopBarConfig,
  shouldShowTopBarModule,
  TOP_BAR_RANGE_LABELS,
  type TopBarConfig,
  type TopBarDisplayInfo,
  type TopBarLive,
  type UsageSpeedSummary,
} from "./topBarConfig";
import {
  getTopBarDisplayInfo,
  loadTopBarConfig,
  hasPendingTopBarConfigSave,
  resizeTopBarWindow,
  runTopBarAction,
  saveAndSyncTopBarConfig,
  setTopBarDragOffset,
} from "./topBarBridge";
import "./topBar.css";

type TopBarData = Pick<Dashboard, "summary" | "byApp" | "trends"> & {
  speed?: UsageSpeedSummary;
  live?: TopBarLive;
};

const SHOWN_WIDTH_KEY = "observatory.topBar.shownWidth";

/** Last collapsed width, so the auto-hide strip matches the bar right after a restart. */
function readShownWidth(): number {
  try {
    const v = Number(window.localStorage.getItem(SHOWN_WIDTH_KEY));
    return Number.isFinite(v) && v >= 200 && v <= 2000 ? v : 480;
  } catch {
    return 480;
  }
}

function saveShownWidth(width: number) {
  try {
    window.localStorage.setItem(SHOWN_WIDTH_KEY, String(Math.round(width)));
  } catch {
    // Storage may be unavailable; the strip then starts at the default width.
  }
}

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

function waveBarColor(idx: number, len: number): string {
  const pos = Math.round(
    (idx / Math.max(1, len - 1)) * (WAVE_COLORS.length - 1),
  );
  return WAVE_COLORS[pos] ?? "#7d6eff";
}

export function TopBar() {
  const qc = useQueryClient();
  const [config, setConfig] = useState<TopBarConfig>(DEFAULT_TOP_BAR_CONFIG);
  const configRef = useRef<TopBarConfig>(DEFAULT_TOP_BAR_CONFIG);
  const confirmedConfigRef = useRef<TopBarConfig>(DEFAULT_TOP_BAR_CONFIG);
  const configLoaded = config !== DEFAULT_TOP_BAR_CONFIG;
  const configQuery = useQuery({
    queryKey: ["top-bar-config"],
    queryFn: loadTopBarConfig,
    enabled: !configLoaded,
    retry: true,
    retryDelay: 3000,
    gcTime: 0,
  });
  const configReadFailed = !configLoaded && configQuery.failureCount > 0;
  const [saveFailed, setSaveFailed] = useState(false);
  const [displayInfo, setDisplayInfo] = useState<TopBarDisplayInfo>({
    hasNotch: false,
    notchWidth: 0,
    menuBarHeight: 28,
    platform: "macos",
    monitorId: "",
    monitorName: "",
    monitors: [],
  });
  const [drawerMounted, setDrawerMounted] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const drawerMountedRef = useRef(false);
  const drawerOpenRef = useRef(false);
  const animatingRef = useRef(false);
  const [syncing, setSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState("");
  const [flashPulse, setFlashPulse] = useState(false);
  const [dayKey, syncDayKey] = useLocalDayKey();
  const [visible, setVisible] = useState(
    document.visibilityState === "visible",
  );
  // Auto-hide: while hidden the window shrinks to a thin hot strip; touching it reveals the bar.
  const [revealed, setRevealed] = useState(false);
  const [revealAnim, setRevealAnim] = useState(false);
  const revealTimer = useRef<number | null>(null);
  const hideTimer = useRef<number | null>(null);
  const revealAnimTimer = useRef<number | null>(null);
  /** Width of the collapsed bar, reused for the hot strip so it sits where the bar was. */
  const shownWidthRef = useRef(readShownWidth());
  // Clock for "x 分钟前" and reset countdowns.
  const [nowMs, setNowMs] = useState(() => Date.now());

  const rootRef = useRef<HTMLDivElement>(null);
  const primaryBarRef = useRef<HTMLDivElement>(null);
  const drawerButtonRef = useRef<HTMLButtonElement>(null);
  const focusAfterReveal = useRef(false);
  const drawerId = useId();
  const floatingMetricsRef = useRef<HTMLDivElement>(null);
  const drawerClipRef = useRef<HTMLDivElement>(null);
  const lastSizeRef = useRef<{ w: number; h: number; exp: boolean } | null>(
    null,
  );
  const lastReqCountRef = useRef<number | null>(null);
  const hoverOpenTimer = useRef<number | null>(null);
  const hoverCloseTimer = useRef<number | null>(null);
  const openRaf1 = useRef<number | null>(null);
  const openRaf2 = useRef<number | null>(null);
  const animTimer = useRef<number | null>(null);
  const dragRafRef = useRef<number | null>(null);
  const syncWindowSizeRef = useRef<() => void>(() => {});

  const clearHoverTimers = useCallback(() => {
    if (hoverOpenTimer.current !== null) {
      window.clearTimeout(hoverOpenTimer.current);
      hoverOpenTimer.current = null;
    }
    if (hoverCloseTimer.current !== null) {
      window.clearTimeout(hoverCloseTimer.current);
      hoverCloseTimer.current = null;
    }
  }, []);

  const clearAnimTimers = useCallback(() => {
    if (openRaf1.current !== null) {
      window.cancelAnimationFrame(openRaf1.current);
      openRaf1.current = null;
    }
    if (openRaf2.current !== null) {
      window.cancelAnimationFrame(openRaf2.current);
      openRaf2.current = null;
    }
    if (animTimer.current !== null) {
      window.clearTimeout(animTimer.current);
      animTimer.current = null;
    }
  }, []);

  const openDrawer = useCallback(() => {
    clearAnimTimers();
    if (!configRef.current.enabled) return;
    if (drawerMountedRef.current) {
      drawerOpenRef.current = true;
      animatingRef.current = true;
      setDrawerOpen(true);
      animTimer.current = window.setTimeout(() => {
        animTimer.current = null;
        animatingRef.current = false;
        syncWindowSizeRef.current();
      }, 300);
      return;
    }
    drawerMountedRef.current = true;
    drawerOpenRef.current = false;
    animatingRef.current = true;
    setDrawerMounted(true);

    // Phase 1: measure final expanded size and enlarge the transparent OS window
    // ONCE before starting the CSS spring transition so nothing clips or jitters.
    openRaf1.current = window.requestAnimationFrame(() => {
      openRaf1.current = null;
      const rootEl = rootRef.current;
      const barEl = primaryBarRef.current;
      const clipEl = drawerClipRef.current;
      const mode = configRef.current.mode;
      if (rootEl && barEl) {
        const rootRect = rootEl.getBoundingClientRect();
        const barRect = barEl.getBoundingClientRect();
        const drawerH = Math.max(210, clipEl?.scrollHeight ?? 230);
        const minExpandedW =
          mode === "notch" ? 480 : mode === "strip" ? 600 : 460;
        const targetW =
          mode === "strip"
            ? Math.max(600, Math.ceil(rootRect.width))
            : Math.max(minExpandedW, Math.ceil(barRect.width)) + 28;
        const targetH = Math.ceil(barRect.height) + drawerH + 28;
        lastSizeRef.current = { w: targetW, h: targetH, exp: true };
        void resizeTopBarWindow(targetW, targetH, true);
      }
      // Phase 2: trigger smooth CSS spring unfurl on the next frame.
      openRaf2.current = window.requestAnimationFrame(() => {
        openRaf2.current = null;
        drawerOpenRef.current = true;
        setDrawerOpen(true);
        animTimer.current = window.setTimeout(() => {
          animTimer.current = null;
          animatingRef.current = false;
          syncWindowSizeRef.current();
        }, 320);
      });
    });
  }, [clearAnimTimers]);

  const closeDrawer = useCallback(
    (immediate = false) => {
      clearAnimTimers();
      if (immediate) {
        animatingRef.current = false;
        drawerOpenRef.current = false;
        drawerMountedRef.current = false;
        setDrawerOpen(false);
        setDrawerMounted(false);
        return;
      }
      if (!drawerMountedRef.current) return;
      // Hold OS window at expanded bounds while CSS collapses smoothly, then
      // shrink the window silently once the 270ms animation finishes.
      animatingRef.current = true;
      drawerOpenRef.current = false;
      setDrawerOpen(false);
      animTimer.current = window.setTimeout(() => {
        animTimer.current = null;
        animatingRef.current = false;
        drawerMountedRef.current = false;
        setDrawerMounted(false);
      }, 290);
    },
    [clearAnimTimers],
  );

  const toggleDrawer = useCallback(() => {
    if (drawerOpenRef.current) closeDrawer(false);
    else openDrawer();
  }, [closeDrawer, openDrawer]);

  const expanded = drawerMounted;
  const autoHidden =
    config.enabled && config.autoHide && !revealed && !drawerMounted;
  const autoHiddenRef = useRef(autoHidden);
  autoHiddenRef.current = autoHidden;

  useEffect(() => {
    if (
      !configQuery.data ||
      confirmedConfigRef.current !== DEFAULT_TOP_BAR_CONFIG
    )
      return;
    confirmedConfigRef.current = configQuery.data;
    configRef.current = configQuery.data;
    setConfig(configQuery.data);
  }, [configQuery.data]);

  useEffect(() => {
    let active = true;
    const refreshDisplay = () => {
      void getTopBarDisplayInfo().then((info) => {
        if (active) setDisplayInfo(info);
      });
    };
    refreshDisplay();

    const unlisteners: (() => void)[] = [];
    if (window.__TAURI_INTERNALS__) {
      void import("@tauri-apps/api/event")
        .then(async ({ listen }) => {
          const track = (unlisten: () => void) => {
            if (active) unlisteners.push(unlisten);
            else unlisten();
          };
          await Promise.all([
            listen<unknown>("top-bar-config-changed", (event) => {
              if (!active) return;
              const next = normalizeTopBarConfig(event.payload);
              confirmedConfigRef.current = next;
              if (hasPendingTopBarConfigSave()) return;
              const prev = configRef.current;
              configRef.current = next;
              setConfig(next);
              if (prev.mode !== next.mode || !next.enabled) {
                closeDrawer(true);
              }
              if (
                prev.displayMode !== next.displayMode ||
                prev.monitorId !== next.monitorId
              ) {
                refreshDisplay();
              }
            }).then(track),
            listen("top-bar-display-changed", () => {
              if (active) refreshDisplay();
            }).then(track),
            listen("usage-cycles-changed", () => {
              if (active)
                void qc.invalidateQueries({ queryKey: ["top-bar", "cycles"] });
            }).then(track),
          ]);
        })
        .catch(() => {});
    }

    const onVisibility = () => {
      const nextVis = document.visibilityState === "visible";
      setVisible(nextVis);
      if (nextVis) syncDayKey();
      else closeDrawer(true);
    };
    const onBlur = () => {
      clearHoverTimers();
      closeDrawer(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        clearHoverTimers();
        if (drawerMountedRef.current) drawerButtonRef.current?.focus();
        closeDrawer(false);
      }
    };

    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("blur", onBlur);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      active = false;
      clearHoverTimers();
      clearAnimTimers();
      unlisteners.forEach((unlisten) => unlisten());
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [clearAnimTimers, clearHoverTimers, closeDrawer, qc, syncDayKey]);

  const status = useQuery({
    queryKey: ["top-bar", "status"],
    queryFn: () => usageCall<NativeStatus>("status"),
    enabled: visible && config.enabled,
    refetchInterval: visible && config.enabled ? 30000 : false,
    retry: false,
  });
  // While tucked away the bar polls slowly; revealing it refreshes at once.
  const hiddenNow = config.enabled && config.autoHide && !revealed;

  const lan = useQuery({
    queryKey: ["top-bar", "lan"],
    queryFn: () => usageCall<LanStatus>("lan_status"),
    enabled: visible && config.enabled && !!status.data,
    refetchInterval: visible && config.enabled ? 30000 : false,
    retry: false,
  });

  const cyclesQuery = useQuery({
    queryKey: ["top-bar", "cycles"],
    queryFn: () => usageCall<Partial<UsageCyclePlan>[]>("usage_cycles_get"),
    enabled:
      visible &&
      config.enabled &&
      (config.modules.quota || config.range === "cycle" || expanded),
    staleTime: 60_000,
    refetchInterval: visible && config.enabled ? 60_000 : false,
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

  const cycleWindow = useMemo(() => {
    return computeCycleWindow(activePlan, new Date(nowMs), 0);
  }, [activePlan, nowMs]);
  const cycleEndMs = cycleWindow.end.getTime();
  // Queries stop at "now" so the open cycle never reaches into the future. The
  // cap is applied when a request is sent, not in the query key: a key that
  // changed with every clock tick would empty the bar each time.
  const capAtNow = (endDate: number) =>
    Math.min(endDate, Math.floor(Date.now() / 1000));

  useEffect(() => {
    if (visible && config.enabled) setNowMs(Date.now());
  }, [visible, config.enabled, hiddenNow, dayKey]);

  useEffect(() => {
    if (!visible || !config.enabled) return;
    const refreshMs = hiddenNow ? 60_000 : 30_000;
    const delay =
      activePlan.type === "rolling"
        ? refreshMs
        : Math.min(refreshMs, Math.max(0, cycleEndMs - Date.now()));
    const timer = window.setTimeout(() => setNowMs(Date.now()), delay);
    return () => window.clearTimeout(timer);
  }, [visible, config.enabled, hiddenNow, activePlan.type, cycleEndMs, nowMs]);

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
  const cycleRange = config.range === "cycle";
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
    enabled:
      visible &&
      config.enabled &&
      !!status.data &&
      (!cycleRange || !!cyclesQuery.data),
    refetchInterval:
      visible && config.enabled ? (hiddenNow ? 60000 : 15000) : false,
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
      visible &&
      config.enabled &&
      !!status.data &&
      !cycleRange &&
      (config.modules.quota || expanded),
    refetchInterval:
      visible && config.enabled ? (hiddenNow ? 120000 : 30000) : false,
    retry: false,
  });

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

  useEffect(() => {
    const reqs = summary?.totalRequests;
    if (typeof reqs !== "number") return;
    if (lastReqCountRef.current !== null && reqs > lastReqCountRef.current) {
      setFlashPulse(true);
      const t = window.setTimeout(() => setFlashPulse(false), 700);
      lastReqCountRef.current = reqs;
      return () => window.clearTimeout(t);
    }
    lastReqCountRef.current = reqs;
  }, [summary?.totalRequests]);

  const { apps, totalAppCost } = useMemo(() => {
    const ranked = (stats.data?.byApp ?? [])
      .map((app) => ({
        appType: app.appType,
        cost: Math.max(0, Number(app.summary.totalCost) || 0),
        color: appBarColor(app.appType),
      }))
      .sort((a, b) => b.cost - a.cost);
    const otherCost = ranked.slice(4).reduce((sum, app) => sum + app.cost, 0);
    const apps = [
      ...ranked.slice(0, 4),
      ...(otherCost > 0
        ? [{ appType: null, cost: otherCost, color: "var(--tb-muted)" }]
        : []),
    ];
    return {
      apps,
      totalAppCost: ranked.reduce((sum, app) => sum + app.cost, 0),
    };
  }, [stats.data?.byApp]);

  const recentTrend = useMemo(
    () => (stats.data?.trends ?? []).slice(-10),
    [stats.data?.trends],
  );
  const trendPoints = useMemo(
    () => recentTrend.map(trendTokens),
    [recentTrend],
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

  const live = stats.data?.live;
  const hourly = hourlyCost(live);
  const projection =
    config.range === "today"
      ? projectTodayCost(Number(summary?.totalCost), nowMs)
      : null;
  const latest = live?.latest ?? null;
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

  const updateConfig = useCallback((patch: Partial<TopBarConfig>) => {
    if (confirmedConfigRef.current === DEFAULT_TOP_BAR_CONFIG) return;
    const previous = configRef.current;
    const next = normalizeTopBarConfig({ ...previous, ...patch });
    configRef.current = next;
    setConfig(next);
    setSaveFailed(false);
    void saveAndSyncTopBarConfig(next, previous)
      .then((saved) => {
        confirmedConfigRef.current = saved;
        if (configRef.current !== next) return;
        configRef.current = saved;
        setConfig(saved);
      })
      .catch(() => {
        if (configRef.current !== next) return;
        configRef.current = confirmedConfigRef.current;
        setConfig(confirmedConfigRef.current);
        setSaveFailed(true);
      });
  }, []);

  const handleManualSync = useCallback(async () => {
    if (syncing) return;
    setSyncing(true);
    setSyncMessage("");
    try {
      const result = await usageCall<SyncResult>("sync");
      const failures = countSyncFailures(result);
      setSyncMessage(
        failures ? `同步未全部完成（${failures} 项失败）` : "同步完成",
      );
      await qc.invalidateQueries({ queryKey: ["top-bar"] });
    } catch (error) {
      setSyncMessage(`刷新失败 · ${friendlyError(error)}`);
    } finally {
      setSyncing(false);
    }
  }, [qc, syncing]);

  // Keep native transparent OS window tightly wrapped to rendered content so
  // invisible areas never swallow clicks on windows underneath. Skips updates
  // mid-animation so macOS NSWindow stays rock-steady while CSS animates at 120fps.
  const syncWindowSize = useCallback(() => {
    if (!config.enabled || animatingRef.current || autoHiddenRef.current)
      return;
    if (drawerMountedRef.current && !drawerOpenRef.current) return;
    const rootEl = rootRef.current;
    const barEl = primaryBarRef.current;
    if (!rootEl || !barEl) return;

    const isOpen = drawerMountedRef.current && drawerOpenRef.current;
    const rootRect = rootEl.getBoundingClientRect();
    const barRect = barEl.getBoundingClientRect();

    let nextW: number;
    let nextH: number;
    if (config.mode === "strip") {
      nextW = Math.max(600, Math.ceil(rootRect.width));
      nextH = isOpen ? Math.ceil(rootRect.height) + 8 : 38;
    } else if (config.mode === "notch") {
      nextW = Math.max(240, Math.ceil(barRect.width) + 20);
      nextH = isOpen
        ? Math.ceil(rootRect.height) + 8
        : Math.max(36, Math.ceil(barRect.height) + 10);
    } else {
      // The visible metrics shrink to reserve the controls. Their scroll
      // width still tells the desktop window how much room it can grow into.
      const metrics = floatingMetricsRef.current;
      const clipped = metrics ? metrics.scrollWidth - metrics.clientWidth : 0;
      nextW = Math.max(200, Math.ceil(barRect.width + clipped) + 20);
      nextH = isOpen
        ? Math.ceil(rootRect.height) + 8
        : Math.max(38, Math.ceil(barRect.height) + 10);
    }

    const prev = lastSizeRef.current;
    if (
      prev &&
      Math.abs(prev.w - nextW) <= 1 &&
      Math.abs(prev.h - nextH) <= 1 &&
      prev.exp === isOpen
    ) {
      return;
    }
    lastSizeRef.current = { w: nextW, h: nextH, exp: isOpen };
    if (!isOpen && Math.abs(shownWidthRef.current - nextW) > 1) {
      shownWidthRef.current = nextW;
      saveShownWidth(nextW);
    }
    void resizeTopBarWindow(nextW, nextH, isOpen);
  }, [config.enabled, config.mode]);
  syncWindowSizeRef.current = syncWindowSize;

  useLayoutEffect(() => {
    syncWindowSize();
    const ro = new ResizeObserver(() => syncWindowSize());
    if (rootRef.current) ro.observe(rootRef.current);
    if (primaryBarRef.current) ro.observe(primaryBarRef.current);
    return () => ro.disconnect();
  }, [
    syncWindowSize,
    config,
    drawerMounted,
    drawerOpen,
    stats.data,
    displayInfo,
    autoHidden,
  ]);

  // The hot strip: notch-sized and black on a notched screen in notch mode (so it disappears
  // into the notch), otherwise a 5px line where the bar was.
  const notchHot = config.mode === "notch" && displayInfo.hasNotch;
  const hotW = notchHot
    ? Math.max(120, Math.round(displayInfo.notchWidth))
    : Math.max(200, shownWidthRef.current);
  const hotH = notchHot
    ? Math.max(4, Math.round(displayInfo.menuBarHeight))
    : 5;
  useLayoutEffect(() => {
    if (!autoHidden) return;
    // Forget the bar's size so revealing resizes the window back.
    lastSizeRef.current = null;
    void resizeTopBarWindow(hotW, hotH, false);
  }, [autoHidden, hotW, hotH]);

  useEffect(
    () => () => {
      for (const t of [revealTimer, hideTimer, revealAnimTimer]) {
        if (t.current !== null) window.clearTimeout(t.current);
      }
    },
    [],
  );

  const scheduleAutoHide = useCallback((delay: number) => {
    if (hideTimer.current !== null) window.clearTimeout(hideTimer.current);
    hideTimer.current = null;
    if (!configRef.current.autoHide) return;
    hideTimer.current = window.setTimeout(() => {
      hideTimer.current = null;
      // Keyboard focus keeps the bar up; leaving it (or the window) hides it again.
      if (
        document.hasFocus() &&
        rootRef.current?.querySelector(":focus-visible")
      )
        return;
      // Waits for an open drawer to finish closing (autoHidden needs it unmounted).
      setRevealed(false);
    }, delay);
  }, []);

  const revealBar = useCallback(() => {
    if (revealTimer.current !== null) {
      window.clearTimeout(revealTimer.current);
      revealTimer.current = null;
    }
    setRevealed(true);
    setRevealAnim(true);
    if (revealAnimTimer.current !== null)
      window.clearTimeout(revealAnimTimer.current);
    revealAnimTimer.current = window.setTimeout(() => {
      revealAnimTimer.current = null;
      setRevealAnim(false);
    }, 260);
    // A quick pass along the edge may never enter the revealed bar.
    scheduleAutoHide(2000);
    void qc.invalidateQueries({ queryKey: ["top-bar", "dashboard"] });
  }, [qc, scheduleAutoHide]);

  const handleHotEnter = useCallback(() => {
    if (revealTimer.current !== null) return;
    revealTimer.current = window.setTimeout(revealBar, 120);
  }, [revealBar]);

  useLayoutEffect(() => {
    if (autoHidden || !focusAfterReveal.current) return;
    focusAfterReveal.current = false;
    drawerButtonRef.current?.focus({ preventScroll: true });
  }, [autoHidden]);

  const handleFocusLeave = useCallback(
    (event: ReactFocusEvent<HTMLDivElement>) => {
      const next = event.relatedTarget;
      if (next instanceof Node && event.currentTarget.contains(next)) return;
      // A click on plain text inside the bar also drops focus; the pointer is still there.
      if (document.hasFocus() && event.currentTarget.matches(":hover")) return;
      scheduleAutoHide(800);
    },
    [scheduleAutoHide],
  );

  const handleHotLeave = useCallback(() => {
    if (revealTimer.current !== null) {
      window.clearTimeout(revealTimer.current);
      revealTimer.current = null;
    }
  }, []);

  const handleDragStart = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      if (config.mode !== "floating" || e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const startScreenX = e.screenX;
      const startOffset = config.dragOffsetX;
      let latestOffset = startOffset;

      const onMove = (ev: PointerEvent) => {
        latestOffset = Math.max(
          -2000,
          Math.min(2000, Math.round(startOffset + (ev.screenX - startScreenX))),
        );
        if (dragRafRef.current !== null) return;
        dragRafRef.current = window.requestAnimationFrame(() => {
          dragRafRef.current = null;
          void setTopBarDragOffset(latestOffset);
        });
      };

      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        if (dragRafRef.current !== null) {
          window.cancelAnimationFrame(dragRafRef.current);
          dragRafRef.current = null;
        }
        if (latestOffset !== startOffset) {
          updateConfig({ dragOffsetX: latestOffset });
        }
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    },
    [config.dragOffsetX, config.mode, updateConfig],
  );

  const handleMouseEnter = useCallback(() => {
    if (hideTimer.current !== null) {
      window.clearTimeout(hideTimer.current);
      hideTimer.current = null;
    }
    if (!config.hoverExpand) return;
    if (hoverCloseTimer.current !== null) {
      window.clearTimeout(hoverCloseTimer.current);
      hoverCloseTimer.current = null;
    }
    if (
      !drawerOpenRef.current &&
      (config.mode === "notch" || config.mode === "floating")
    ) {
      hoverOpenTimer.current = window.setTimeout(() => {
        hoverOpenTimer.current = null;
        openDrawer();
      }, 150);
    }
  }, [config.hoverExpand, config.mode, openDrawer]);

  const handleMouseLeave = useCallback(() => {
    if (hoverOpenTimer.current !== null) {
      window.clearTimeout(hoverOpenTimer.current);
      hoverOpenTimer.current = null;
    }
    scheduleAutoHide(800);
    if (config.hoverExpand && drawerMountedRef.current) {
      hoverCloseTimer.current = window.setTimeout(() => {
        hoverCloseTimer.current = null;
        closeDrawer(false);
      }, 240);
    }
  }, [closeDrawer, config.hoverExpand, scheduleAutoHide]);

  const costText = summary ? formatMoney(summary.totalCost) : "—";
  const tokensText = summary ? formatTokens(summary.realTotalTokens) : "—";
  const quotaPct = cyclePace
    ? Math.round(cyclePace.hasQuota ? cyclePace.usagePct : cyclePace.timePct)
    : null;
  const quotaText =
    quotaPct === null
      ? quotaUnavailable
        ? "额度不可用"
        : "—"
      : `${quotaPct}%`;
  const quotaMessage = quotaUnavailable
    ? "额度数据暂不可用"
    : "正在读取额度数据";
  const quotaClamped = Math.max(0, Math.min(100, quotaPct ?? 0));
  const quotaWarn =
    cyclePace?.status === "fast" || cyclePace?.status === "over";
  const saveNotice = (
    <span className="tb-save-error" role="status">
      {configReadFailed
        ? "设置读取失败，正在重试"
        : saveFailed
          ? "设置保存失败"
          : ""}
    </span>
  );
  const topApp = apps[0];
  const topAppPct =
    topApp && totalAppCost > 0
      ? Math.round((topApp.cost / totalAppCost) * 100)
      : 0;

  const paceText = hourly !== null ? `${formatMoney(String(hourly))}/h` : "—/h";
  const renderPace = (withProjection: boolean) => (
    <span className="tb-num" title="近 1 小时花费">
      {paceText}
      {withProjection && projection !== null && (
        <span className="tb-muted">
          {" "}
          · 预计 {formatMoney(String(projection))}
        </span>
      )}
    </span>
  );
  const renderLive = (withModel: boolean) =>
    latest ? (
      <span
        className={`tb-live-text${liveActive ? " is-active" : ""}`}
        title={`最近一次请求：${sourceName(latest.appType)} · ${latest.model || "未知模型"} · ${formatAgo(latestAgo ?? 0)}`}
      >
        <span className="tb-live-pip" />
        {sourceName(latest.appType)}
        {withModel && latest.model ? ` · ${shortModelName(latest.model)}` : ""}
        <span className="tb-muted"> {formatAgo(latestAgo ?? 0)}</span>
      </span>
    ) : null;

  const renderWave = (barCount: number) => {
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
  };

  const renderAppBar = (widthPx: number) => (
    <span
      className="tb-appbar"
      style={{ width: `${widthPx}px` }}
      title={apps
        .map((a) => `${sourceName(a.appType)} ${formatMoney(String(a.cost))}`)
        .join(" · ")}
    >
      {apps.map((a) => {
        const share = totalAppCost > 0 ? (a.cost / totalAppCost) * 100 : 0;
        return (
          <span
            key={a.appType ?? "other"}
            style={{
              width: `${share.toFixed(1)}%`,
              background: a.color,
            }}
          />
        );
      })}
    </span>
  );

  const show = (key: Parameters<typeof shouldShowTopBarModule>[1]) =>
    shouldShowTopBarModule(config, key);
  const full = config.density === "full";
  const costNode = <span className="tb-num tb-cost">{costText}</span>;
  const tokensNode = (
    <span className="tb-num">
      {tokensText} <span className="tb-muted">tok</span>
    </span>
  );
  const renderApps = (widthPx: number) => (
    <>
      {renderAppBar(widthPx)}
      {full && topApp && (
        <span className="tb-muted">
          {sourceName(topApp.appType)} {topAppPct}%
        </span>
      )}
    </>
  );
  const cacheNode = (
    <span className="tb-num">
      <span className="tb-muted">缓存</span>{" "}
      {cacheHitPct !== null ? `${cacheHitPct}%` : "—"}
      {full && summary ? ` · ${summary.totalRequests}次` : ""}
    </span>
  );
  const quotaNode = (
    <span
      className="tb-quota-inline tb-num"
      title={cyclePace ? activePlan.name : quotaMessage}
    >
      {cyclePace && (
        <span className="tb-quota-track">
          <span
            className={`tb-quota-fill${quotaWarn ? " is-warn" : ""}`}
            style={{ width: `${quotaClamped}%` }}
          />
        </span>
      )}
      <span>{quotaText}</span>
      <span className="tb-muted" title={rollingLabel ?? "距离周期重置"}>
        {rollingLabel ?? formatShortCountdown(resetMs)}
      </span>
    </span>
  );
  const speedNode = (
    <span className="tb-num">
      {speedInfo
        ? `${speedInfo.estimated ? "≈" : ""}${Math.round(speedInfo.value)} t/s`
        : "— t/s"}
    </span>
  );
  /** Separates the metrics that are shown, so a hidden one never leaves a stray divider. */
  const withSeps = (items: ReactNode[], lead = false) =>
    items
      .filter((item) => item !== false && item !== null && item !== undefined)
      .map((item, i) => (
        <Fragment key={i}>
          {(lead || i > 0) && <span className="tb-sep" />}
          {item}
        </Fragment>
      ));

  const renderDrawerInner = () => (
    <>
      <div className="tb-kpi-grid">
        <div className="tb-card">
          <div className="tb-card-label">
            {cycleApp
              ? `${sourceName(cycleApp)} · 周期`
              : TOP_BAR_RANGE_LABELS[config.range]}
            估算费用
          </div>
          <div className="tb-card-val tb-num">{costText}</div>
        </div>
        <div className="tb-card">
          <div className="tb-card-label">Token / 请求</div>
          <div className="tb-card-val tb-num">
            {tokensText}
            <span className="tb-card-sub">
              · {summary ? `${summary.totalRequests}次` : "—"}
            </span>
          </div>
        </div>
        <div className="tb-card">
          <div className="tb-card-label">近 1 小时</div>
          <div className="tb-card-val tb-num">
            {paceText}
            <span className="tb-card-sub">
              {live ? ` · ${live.lastHour.totalRequests}次` : ""}
            </span>
          </div>
        </div>
        <div className="tb-card">
          <div className="tb-card-label">缓存命中 / 速率</div>
          <div className="tb-card-val tb-num">
            {cacheHitPct !== null ? `${cacheHitPct}%` : "—"}
            <span className="tb-card-sub">
              {speedInfo
                ? `· ${speedInfo.estimated ? "≈" : ""}${Math.round(speedInfo.value)} t/s`
                : ""}
            </span>
          </div>
        </div>
      </div>

      {(latest || projection !== null) && (
        <div className="tb-live-line">
          {renderLive(true)}
          {projection !== null && (
            <span className="tb-muted">
              按今日平均速率，预计今日 {formatMoney(String(projection))}
            </span>
          )}
        </div>
      )}

      <div className="tb-body-grid">
        <div className="tb-card">
          <div className="tb-section-head">
            <span>工具消耗构成</span>
            <span>{scopeLabel}</span>
          </div>
          <div className="tb-app-rows">
            {apps.length > 0 ? (
              apps.map((a) => {
                const pct =
                  totalAppCost > 0
                    ? Math.round((a.cost / totalAppCost) * 100)
                    : 0;
                return (
                  <div className="tb-app-row" key={a.appType ?? "other"}>
                    <span
                      className="tb-app-dot"
                      style={{ background: a.color }}
                    />
                    <span className="tb-app-name">{sourceName(a.appType)}</span>
                    <div className="tb-app-meter">
                      <span
                        style={{
                          width: `${pct}%`,
                          background: a.color,
                        }}
                      />
                    </div>
                    <span className="tb-app-cost tb-num">
                      {formatMoney(String(a.cost))}
                    </span>
                    <span className="tb-app-pct tb-num">{pct}%</span>
                  </div>
                );
              })
            ) : (
              <div className="tb-card-label">当前时段暂无用量记录</div>
            )}
          </div>
        </div>

        <div className="tb-card">
          <div className="tb-section-head">
            <span>趋势分布</span>
            <span className="tb-num">
              {speedInfo
                ? `${speedInfo.estimated ? "≈" : ""}${Math.round(speedInfo.value)} t/s`
                : TOP_BAR_RANGE_LABELS[config.range]}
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
                {cyclePace?.hasQuota && `${quotaText} · `}
                {rollingLabel ?? `距重置 ${formatCountdown(resetMs)}`}
              </span>
            </div>
            {!cyclePace && (
              <div className="tb-quota-sub tb-muted">{quotaMessage}</div>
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
                  className={`tb-quota-fill${quotaWarn ? " is-warn" : ""}`}
                  style={{ width: `${quotaClamped}%` }}
                />
              </div>
            )}
          </div>
        </div>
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
            {scopeLabel}
          </button>
          <button
            type="button"
            className="tb-chip"
            onClick={() => void handleManualSync()}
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

  const matClass = `tb-mat-${config.material}`;
  const fadeClass = config.autoFade && !drawerOpen ? " tb-auto-fade" : "";
  const pulseClass = flashPulse ? " tb-pulse-flash" : "";
  const openClass = drawerOpen ? " is-open" : "";
  const revealClass = revealAnim ? " tb-reveal" : "";

  const drawerLabel = drawerOpen ? "收起详情" : "展开详情";
  const drawerButtonProps = {
    ref: drawerButtonRef,
    type: "button" as const,
    "aria-label": drawerLabel,
    "aria-controls": drawerId,
    "aria-expanded": drawerOpen,
    title: drawerLabel,
    onClick: toggleDrawer,
  };
  const renderAnimatedDrawer = (innerClass: string) => (
    <div
      id={drawerId}
      className={`tb-collapse${openClass}`}
      hidden={!drawerMounted}
      {...(!drawerOpen ? { inert: "" } : {})}
    >
      {drawerMounted && (
        <div ref={drawerClipRef} className="tb-collapse-clip">
          <div className={innerClass}>{renderDrawerInner()}</div>
        </div>
      )}
    </div>
  );

  if (autoHidden) {
    return (
      <div className="tb-root tb-hot-root">
        <button
          type="button"
          className={`tb-hot${notchHot ? " is-notch" : ""}`}
          style={{
            width: config.mode === "strip" ? "100%" : `${hotW}px`,
            height: `${hotH}px`,
          }}
          onMouseEnter={handleHotEnter}
          onMouseLeave={handleHotLeave}
          onClick={() => {
            focusAfterReveal.current = true;
            revealBar();
          }}
          title="显示用量信息栏"
          aria-label="显示用量信息栏"
        />
      </div>
    );
  }

  if (config.mode === "notch") {
    // The grid gaps (8px each side) plus this width leave a small margin
    // around the hardware notch so no text touches its edges.
    const notchGapWidth = displayInfo.hasNotch
      ? Math.max(132, Math.round(displayInfo.notchWidth)) + 4
      : 0;
    const notchBarHeight = displayInfo.hasNotch
      ? Math.max(32, Math.round(displayInfo.menuBarHeight))
      : 30;
    return (
      <div
        ref={rootRef}
        className="tb-root is-notch"
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        onBlur={handleFocusLeave}
      >
        <div
          ref={primaryBarRef}
          className={`tb-notch${openClass}${fadeClass}${pulseClass}${revealClass}`}
        >
          <button
            {...drawerButtonProps}
            className="tb-notch-head"
            style={{ height: `${notchBarHeight}px` }}
          >
            <span className="tb-notch-wing">
              <img className="tb-logo" src={observatoryMark} alt="" />
              {saveNotice}
              {shouldShowTopBarModule(config, "cost") && (
                <span className="tb-num tb-cost">{costText}</span>
              )}
              {shouldShowTopBarModule(config, "pace") && renderPace(false)}
              {config.density === "full" && (
                <span className="tb-muted">
                  {TOP_BAR_RANGE_LABELS[config.range]}
                </span>
              )}
            </span>

            {notchGapWidth > 0 ? (
              <span
                className="tb-notch-gap"
                style={{ width: `${notchGapWidth}px` }}
              />
            ) : (
              <span className="tb-sep" style={{ margin: "0 9px" }} />
            )}

            <span className="tb-notch-wing">
              {show("tokens") && <span className="tb-num">{tokensText}</span>}
              {show("wave") && renderWave(5)}
              {show("quota") && (
                <span
                  className="tb-num"
                  title={cyclePace ? activePlan.name : quotaMessage}
                >
                  {quotaText}
                </span>
              )}
              <span className={`tb-chevron tb-muted${openClass}`}>
                <ChevronDown size={12} />
              </span>
            </span>
          </button>
          {renderAnimatedDrawer("tb-drawer-inline")}
        </div>
      </div>
    );
  }

  if (config.mode === "strip") {
    return (
      <div
        ref={rootRef}
        className={`tb-root is-strip ${matClass}`}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        onBlur={handleFocusLeave}
      >
        <div
          ref={primaryBarRef}
          className={`tb-surface tb-strip-shell${openClass}${fadeClass}${pulseClass}${revealClass}`}
        >
          <div className="tb-strip">
            <div className="tb-strip-group tb-strip-controls">
              <img className="tb-logo" src={observatoryMark} alt="" />
              <span
                className={`tb-live-dot${stats.isError ? " is-offline" : ""}`}
              />
              {saveNotice}
              <button
                type="button"
                className="tb-chip"
                onClick={() =>
                  updateConfig({
                    scope: config.scope === "all" ? "local" : "all",
                  })
                }
              >
                {scopeLabel}
              </button>
              <button
                type="button"
                className="tb-chip"
                onClick={() =>
                  updateConfig({ range: nextTopBarRange(config.range) })
                }
              >
                {TOP_BAR_RANGE_LABELS[config.range]}
              </button>
            </div>

            <div className="tb-strip-group">
              {withSeps([
                show("cost") && costNode,
                show("pace") && renderPace(full),
                show("tokens") && tokensNode,
                show("wave") && renderWave(10),
                show("apps") && apps.length > 0 && renderApps(66),
              ])}
            </div>

            <div className="tb-strip-group">
              {withSeps([
                show("cache") && cacheNode,
                show("quota") && quotaNode,
                show("speed") && speedNode,
                show("live") && renderLive(full),
              ])}
            </div>
            <button {...drawerButtonProps} className="tb-chip">
              {drawerOpen ? "收起" : "详情"}
              <span className={`tb-chevron${openClass}`}>
                <ChevronDown size={12} />
              </span>
            </button>
          </div>
          {renderAnimatedDrawer("tb-drawer-inline tb-strip-drawer")}
        </div>
      </div>
    );
  }

  // Default: "floating" Touch Bar Capsule (persistent morphing container)
  const floatingDockedAtTop =
    config.topPosition === "screen-top" && !displayInfo.hasNotch;
  return (
    <div
      ref={rootRef}
      className={`tb-root is-floating${floatingDockedAtTop ? "" : " is-below-bar"} ${matClass}`}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      onBlur={handleFocusLeave}
    >
      <div
        ref={primaryBarRef}
        className={`tb-surface tb-pill${floatingDockedAtTop ? " is-top-docked" : ""}${openClass}${fadeClass}${pulseClass}${revealClass}`}
      >
        <div className="tb-floating-head">
          <div className="tb-floating-head-items">
            <span
              className="tb-drag-handle"
              onPointerDown={handleDragStart}
              title="按住可左右拖动信息栏位置"
            >
              <img className="tb-logo" src={observatoryMark} alt="" />
              <span
                className={`tb-live-dot${stats.isError ? " is-offline" : ""}`}
              />
            </span>
            {saveNotice}

            <button
              type="button"
              className="tb-chip"
              title="点击切换全部设备 / 仅本机"
              onClick={() =>
                updateConfig({
                  scope: config.scope === "all" ? "local" : "all",
                })
              }
            >
              {scopeLabel}
            </button>

            <button
              type="button"
              className="tb-chip"
              title="点击切换时间范围"
              onClick={() =>
                updateConfig({ range: nextTopBarRange(config.range) })
              }
            >
              {TOP_BAR_RANGE_LABELS[config.range]}
            </button>

            <div className="tb-floating-metrics" ref={floatingMetricsRef}>
              {withSeps(
                [
                  show("cost") && costNode,
                  show("pace") && renderPace(full),
                  show("tokens") && tokensNode,
                  show("wave") &&
                    renderWave(config.density === "compact" ? 6 : 8),
                  show("apps") && apps.length > 0 && renderApps(full ? 60 : 44),
                  show("cache") && cacheNode,
                  show("quota") && quotaNode,
                  show("speed") && speedNode,
                  show("live") && renderLive(full),
                ],
                true,
              )}
            </div>
          </div>

          <button {...drawerButtonProps} className="tb-icon-btn">
            <span className={`tb-chevron${openClass}`}>
              <ChevronDown size={13} />
            </span>
          </button>
        </div>
        {renderAnimatedDrawer("tb-drawer-inline")}
      </div>
    </div>
  );
}
