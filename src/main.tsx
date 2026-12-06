import React, {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { UsageDataEvents } from "./native/usageEvents";
import { createRoot } from "react-dom/client";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  BookOpen,
  Boxes,
  Check,
  ChevronRight,
  Clock3,
  Info,
  Laptop,
  Menu,
  Monitor,
  Moon,
  Network,
  PanelLeftClose,
  PanelLeftOpen,
  PanelTop,
  Radio,
  Radar,
  RefreshCw,
  ScrollText,
  ShieldCheck,
  Sparkles,
  Sun,
  Tags,
  TrendingUp,
  TriangleAlert,
  Trophy,
  Wifi,
  Wrench,
  X,
  type LucideIcon,
} from "lucide-react";
import { IS_ANDROID, isMobilePlatform, useIsMobile } from "./mobile";
const IS_WINDOWS = /Windows/i.test(navigator.userAgent);
import codex from "./assets/codex.svg";
import observatoryMark from "./assets/observatory-mark.svg";
import claude from "./assets/claude.svg";
import deepseek from "./assets/deepseek.svg";
import zcode from "./assets/zcode.png";
import "./styles.css";
import "./usage/usage.css";
import "./usage/modelUsage.css";
import "./theme/ccSwitchTheme.css";
import "./theme/redesign.css";
import {
  QueryClient,
  QueryClientProvider,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
// Page stylesheets are imported here, not in the lazily loaded pages, so they stay
// in the main bundle in this order and widget.css (imported last) still overrides them.
import "./usage/multiDeviceScan.css";
import { localDayStart, useLocalDayKey } from "./usage/useLocalDayKey";
import { presetRange, RANGE_PRESETS } from "./usage/timeRange";
import "./insights/insights.css";
import "./markets/markets.css";
import "./benchmarks/benchmarks.css";
import "./subscriptions/subscriptions.css";
import "./network/network.css";
import { UpdateControl } from "./UpdateControl";
import packageInfo from "../package.json";
import { usageCall } from "./native/usageClient";
import "./activity/activity.css";
import { waveColor } from "./theme/wave";
import {
  ModelUsagePanel,
  OVERVIEW_MODEL_RANGES,
  type OverviewModelRange,
} from "./overview/ModelUsagePanel";
import {
  buildOverviewBars,
  downsampleSeries,
  pickAxisLabels,
} from "./overview/overviewTrends";
import {
  countSyncFailures,
  usagePeers,
  type SyncResult,
} from "./usage/usageShared";
// Loaded last so it overrides every page stylesheet imported above.
import "./theme/widget.css";
import "./theme/mobile.css";
import type { NativeStatus, Dashboard, LanStatus } from "./usage/types";

// Pages other than the overview load on first visit, keeping their code out of the
// startup bundle (and out of the tray panel, which shares this entry).
const UsageWorkspace = lazy(() =>
  import("./usage/UsageWorkspace").then((m) => ({ default: m.UsageWorkspace })),
);
const InsightsWorkspace = lazy(() =>
  import("./insights/InsightsWorkspace").then((m) => ({
    default: m.InsightsWorkspace,
  })),
);
const MarketsWorkspace = lazy(() =>
  import("./markets/MarketsWorkspace").then((m) => ({
    default: m.MarketsWorkspace,
  })),
);
const BenchmarksWorkspace = lazy(() =>
  import("./benchmarks/BenchmarksWorkspace").then((m) => ({
    default: m.BenchmarksWorkspace,
  })),
);
const SubscriptionWorkspace = lazy(() =>
  import("./subscriptions/SubscriptionWorkspace").then((m) => ({
    default: m.SubscriptionWorkspace,
  })),
);
const NetworkOverview = lazy(() =>
  import("./network/NetworkOverview").then((m) => ({
    default: m.NetworkOverview,
  })),
);
const ActivityLog = lazy(() =>
  import("./activity/ActivityLog").then((m) => ({ default: m.ActivityLog })),
);
const DeviceManager = lazy(() =>
  import("./usage/DeviceManager").then((m) => ({ default: m.DeviceManager })),
);
// The tray panel and top bar are their own windows; the main window never needs their code.
const TrayPanel = lazy(() =>
  import("./tray/TrayPanel").then((m) => ({ default: m.TrayPanel })),
);
const TopBar = lazy(() =>
  import("./topbar/TopBar").then((m) => ({ default: m.TopBar })),
);
const TopBarSettingsDialog = lazy(() =>
  import("./topbar/TopBarSettingsDialog").then((m) => ({
    default: m.TopBarSettingsDialog,
  })),
);
const ConfigGuideDialog = lazy(() =>
  import("./components/ConfigGuideDialog").then((m) => ({
    default: m.ConfigGuideDialog,
  })),
);
const HistoryRepairDialog = lazy(() =>
  import("./usage/HistoryRepairDialog").then((m) => ({
    default: m.HistoryRepairDialog,
  })),
);
const PricingManager = lazy(() =>
  import("./usage/PricingManager").then((m) => ({ default: m.PricingManager })),
);
const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
});

/** Return body of `tray_dashboard`: the dashboard summary, trends and the per-app grouping subset. */
type OverviewUsage = Pick<Dashboard, "summary" | "trends" | "byApp">;
type Page =
  | "overview"
  | "usage"
  | "insights"
  | "subscriptions"
  | "benchmarks"
  | "markets"
  | "network"
  | "devices"
  | "activity"
  | "more";

const brandIcons: Record<string, string> = {
  codex,
  claude,
  dsh: deepseek,
  zcode,
};
type NavItem = {
  id: Page;
  label: string;
  icon: LucideIcon;
};
const navGroups: { label: string; items: NavItem[] }[] = [
  {
    label: "AI 观测",
    items: [
      { id: "overview", label: "总览", icon: Radar },
      { id: "usage", label: "AI 用量", icon: Boxes },
      { id: "insights", label: "洞察", icon: Sparkles },
      { id: "subscriptions", label: "订阅与额度", icon: Clock3 },
    ],
  },
  {
    label: "情报与行情",
    items: [
      { id: "benchmarks", label: "模型榜单", icon: Trophy },
      { id: "markets", label: "市场行情", icon: TrendingUp },
    ],
  },
  {
    label: "系统与设备",
    items: [
      { id: "devices", label: "多设备", icon: Monitor },
      { id: "network", label: "网络诊断", icon: Network },
      { id: "activity", label: "活动日志", icon: ScrollText },
    ],
  },
];
const SIDEBAR_KEY = "observatory.sidebar-collapsed";
function readSidebarCollapsed() {
  try {
    return localStorage.getItem(SIDEBAR_KEY) === "1";
  } catch {
    return false;
  }
}
const titles: Record<Page, string> = {
  overview: "运行总览",
  usage: "AI 用量",
  insights: "洞察",
  subscriptions: "订阅与额度",
  benchmarks: "模型榜单",
  markets: "市场行情",
  activity: "活动日志",
  network: "网络诊断",
  devices: "多设备",
  more: "更多与设置",
};
const money = (n: number) => "$" + n.toFixed(2);
function BrandIcon({ id }: { id: string }) {
  return (
    <span className="brand-icon">
      <img src={brandIcons[id]} alt="" />
    </span>
  );
}
function Badge({
  children,
  tone = "neutral",
}: {
  children: ReactNode;
  tone?: "neutral" | "good" | "blue" | "warning";
}) {
  return <span className={"badge " + tone}>{children}</span>;
}
function Panel({
  title,
  sub,
  actions,
  children,
  className = "",
}: {
  title: string;
  sub?: string;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={"panel " + className}>
      <div className="panel-head">
        <div>
          <h2>{title}</h2>
          {sub && <p>{sub}</p>}
        </div>
        <div className="panel-actions">{actions}</div>
      </div>
      {children}
    </section>
  );
}
/** Thin bars for a short series; the peak fills the height. */
function Bars({
  values,
  accent,
  className = "",
  titles,
}: {
  values: number[];
  accent?: string;
  className?: string;
  titles?: string[];
}) {
  const peak = Math.max(...values, 0) || 1;
  return (
    <div
      className={"bars " + className}
      aria-hidden={titles ? undefined : true}
    >
      {values.map((v, i) => (
        <i
          key={i}
          title={titles?.[i]}
          style={{
            height: `${Math.max(4, (v / peak) * 100)}%`,
            background: waveColor(i, values.length, accent),
          }}
        />
      ))}
    </div>
  );
}
function Stat({
  label,
  value,
  unit,
  detail,
  icon: Icon,
  values,
  accent,
  className = "",
}: {
  label: string;
  value: ReactNode;
  unit?: string;
  detail: ReactNode;
  icon: LucideIcon;
  values?: number[];
  accent?: string;
  className?: string;
}) {
  return (
    <div className={"stat " + className}>
      <div className="stat-label">
        {label}
        <Icon size={15} />
      </div>
      <div className="stat-value">
        {value}
        {unit && <small>{unit}</small>}
      </div>
      <div className="stat-detail">{detail}</div>
      {values && values.length > 0 && <Bars values={values} accent={accent} />}
    </div>
  );
}
function KeyValues({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="key-values">
      {rows.map(([key, val]) => (
        <div key={key}>
          <dt>{key}</dt>
          <dd>{val}</dd>
        </div>
      ))}
    </dl>
  );
}
function Dialog({
  title,
  children,
  onClose,
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const pointerDownOnBackdrop = useRef(false);
  useEffect(() => {
    const el = ref.current;
    if (el && !el.open) {
      el.showModal();
      el.focus();
    }
    return () => {
      if (el?.open) el.close();
    };
  }, []);
  return (
    <dialog
      ref={ref}
      tabIndex={-1}
      aria-label={title}
      className="dialog"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onPointerDown={(e) => {
        pointerDownOnBackdrop.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (pointerDownOnBackdrop.current && e.target === e.currentTarget) {
          onClose();
        }
        pointerDownOnBackdrop.current = false;
      }}
    >
      <div className="dialog-head">
        <h2>{title}</h2>
        <button
          type="button"
          className="icon-button"
          aria-label="关闭对话框"
          onClick={onClose}
        >
          <X size={17} />
        </button>
      </div>
      {children}
    </dialog>
  );
}

function readInitialDark() {
  try {
    const saved = localStorage.getItem("observatory.color-scheme");
    if (saved === "dark") return true;
    if (saved === "light") return false;
  } catch {
    // Fall back to system preference when storage is unavailable.
  }
  return window.matchMedia("(prefers-color-scheme:dark)").matches;
}

function App() {
  const isMobile = useIsMobile();
  const [aboutOpen, setAboutOpen] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const [repairOpen, setRepairOpen] = useState(false);
  const [pricingOpen, setPricingOpen] = useState(false);
  const [topBarSettingsOpen, setTopBarSettingsOpen] = useState(false);
  const [topBarEnabled, setTopBarEnabled] = useState(false);
  const [updateTarget, setUpdateTarget] = useState<HTMLDivElement | null>(null);
  const [updateAvailable, setUpdateAvailable] = useState(false);

  useEffect(() => {
    if (IS_ANDROID) return;
    let active = true;
    void usageCall<unknown>("top_bar_config_get")
      .then((raw) => {
        if (!active || !raw || typeof raw !== "object") return;
        const enabled = (raw as { enabled?: unknown }).enabled;
        if (typeof enabled === "boolean") setTopBarEnabled(enabled);
      })
      .catch(() => {});

    let unlistenOpen: (() => void) | null = null;
    let unlistenChanged: (() => void) | null = null;
    if (window.__TAURI_INTERNALS__) {
      void import("@tauri-apps/api/event")
        .then(async ({ listen }) => {
          const fnOpen = await listen("open-top-bar-settings", () => {
            if (active) setTopBarSettingsOpen(true);
          });
          const fnChanged = await listen<unknown>(
            "top-bar-config-changed",
            (event) => {
              if (
                !active ||
                !event.payload ||
                typeof event.payload !== "object"
              )
                return;
              const enabled = (event.payload as { enabled?: unknown }).enabled;
              if (typeof enabled === "boolean") setTopBarEnabled(enabled);
            },
          );
          if (active) {
            unlistenOpen = fnOpen;
            unlistenChanged = fnChanged;
          } else {
            fnOpen();
            fnChanged();
          }
        })
        .catch(() => {});
    }
    return () => {
      active = false;
      unlistenOpen?.();
      unlistenChanged?.();
    };
  }, []);
  const [page, setPage] = useState<Page>(() =>
    isMobilePlatform() ? "markets" : "overview",
  );
  const [dark, setDark] = useState(readInitialDark);
  useEffect(() => {
    if (!isMobile && page === "more") setPage("overview");
  }, [isMobile, page]);
  const [sidebarCollapsed, setSidebarCollapsed] =
    useState(readSidebarCollapsed);
  const toggleSidebar = () =>
    setSidebarCollapsed((collapsed) => {
      try {
        localStorage.setItem(SIDEBAR_KEY, collapsed ? "0" : "1");
      } catch {
        // Not remembering the sidebar state is harmless.
      }
      return !collapsed;
    });
  useEffect(() => {
    const theme = dark ? "dark" : "light";
    document.documentElement.style.colorScheme = theme;
    // Lets CSS pick per-theme assets, such as the dark-mode app icons.
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem("observatory.color-scheme", theme);
    } catch {
      // In private mode or with storage disabled the theme is simply not
      // remembered, which does not affect usage.
    }
    if (window.__TAURI_INTERNALS__ && !IS_ANDROID) {
      void getCurrentWindow()
        .setTheme(theme)
        .catch((error) => {
          console.error("系统标题栏主题同步失败", error);
        });
    }
  }, [dark]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{
    text: string;
    tone: "ok" | "error";
  } | null>(null);
  const noticeTimer = useRef<ReturnType<typeof setTimeout>>();
  const [refreshInterval, setRefreshInterval] = useState("30");
  const qc = useQueryClient();
  const usageRefresh = useRef<() => Promise<void>>(async () => {});
  const registerRefresh = useCallback((fn: () => Promise<void>) => {
    usageRefresh.current = fn;
  }, []);
  const [nativeStatus, setNativeStatus] = useState<NativeStatus | undefined>();
  const nativeInfo = useQuery({
    queryKey: ["usage", "status"],
    queryFn: () => usageCall<NativeStatus>("status"),
    enabled: page === "overview",
    staleTime: 10000,
  });
  useEffect(() => {
    if (nativeInfo.data) {
      setNativeStatus(nativeInfo.data);
      if (nativeInfo.data.refreshInterval)
        setRefreshInterval(nativeInfo.data.refreshInterval);
    }
  }, [nativeInfo.data]);
  const [dayKey, syncDayKey] = useLocalDayKey();
  const [overviewRange, setOverviewRange] =
    useState<OverviewModelRange>("today");
  const [modelUsageRange, setModelUsageRange] =
    useState<OverviewModelRange>("today");
  const selectOverviewRange = (next: OverviewModelRange) => {
    setOverviewRange(next);
    setModelUsageRange(next);
  };
  const overviewRangeArgs = (r: OverviewModelRange) =>
    r === "all" ? {} : presetRange(r, localDayStart(dayKey), "open");
  const overviewRangeTitle = (r: OverviewModelRange) =>
    r === "today" ? "今日" : r === "all" ? "全部时间" : RANGE_PRESETS[r].label;
  // The overview only needs the summary, trends and per-app grouping: use
  // the lightweight tray_dashboard so the backend does not also compute
  // request pagination, provider/model stats with medians and the filter
  // dropdowns.
  // Open-ended queries leave endDate unset: the engine then counts up to now and keys its
  // result cache by date/hour, so polls with no new data are cache hits.
  const overviewUsage = useQuery({
    queryKey: ["usage", "overview", overviewRange, dayKey],
    queryFn: () =>
      usageCall<OverviewUsage>(
        "tray_dashboard",
        overviewRangeArgs(overviewRange),
      ),
    enabled: page === "overview",
    staleTime: 30000,
    refetchInterval:
      refreshInterval === "manual" ? false : Number(refreshInterval) * 1000,
  });
  const overviewDevices = useQuery({
    queryKey: ["usage", "lan"],
    queryFn: () => usageCall<LanStatus>("lan_status"),
    enabled: page === "overview",
    staleTime: 10000,
    refetchInterval: 30000,
    retry: false,
  });
  const overviewWeek = useQuery({
    queryKey: ["usage", "overview-week", dayKey],
    queryFn: () =>
      usageCall<OverviewUsage>(
        "tray_dashboard",
        presetRange("7d", localDayStart(dayKey), "open"),
      ),
    enabled: page === "overview" && overviewRange === "today",
    staleTime: 60000,
  });
  const overviewAllDevices = useQuery({
    queryKey: ["usage", "overview-all", overviewRange, dayKey],
    queryFn: () =>
      usageCall<Pick<Dashboard, "summary" | "trends">>("tray_dashboard", {
        ...overviewRangeArgs(overviewRange),
        multiDevice: true,
      }),
    enabled: page === "overview",
    staleTime: 30000,
  });
  // The overview uses a low-frequency passive snapshot (no forced metadata
  // refresh); live rate sampling lives on the network page.
  const overviewNet = useQuery({
    queryKey: ["usage", "overview-net"],
    queryFn: () =>
      usageCall<{
        interfaces: {
          name: string;
          defaultRoute: boolean;
          state: string;
          ipv4: string[];
          gateways: string[];
          dns: string[];
        }[];
      }>("network_snapshot", { refreshMetadata: false }),
    enabled: page === "overview",
    staleTime: 15000,
    refetchInterval: 30000,
    retry: false,
  });
  const toast = (text: string, tone: "ok" | "error" = "ok") => {
    setNotice({ text, tone });
    clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(null), 3500);
  };
  // Only the overview shows the header refresh button; the other pages own
  // their refresh controls.
  const refreshOverview = () => {
    syncDayKey();
    setBusy(true);
    void usageCall<SyncResult>("sync")
      .then(async (result) => {
        await qc.invalidateQueries({ queryKey: ["usage"] });
        const failures = countSyncFailures(result);
        toast(
          failures ? `同步未全部完成（${failures} 项失败）。` : "AI 用量已更新",
          failures ? "error" : "ok",
        );
      })
      .catch((e) => toast(e instanceof Error ? e.message : String(e), "error"))
      .finally(() => setBusy(false));
  };
  const go = (p: Page) => setPage(p);
  const activeDevices = usagePeers(overviewDevices.data);
  const errorDevices = activeDevices.filter((x) => x.lastError).length;
  const latestSync = activeDevices.reduce<number | null>(
    (acc, x) =>
      x.lastSyncAt && (acc === null || x.lastSyncAt > acc) ? x.lastSyncAt : acc,
    null,
  );
  const sources = nativeInfo.data?.sources ?? [];
  const enabledSources = sources.filter((s) => s.enabled);
  const netInterfaces = overviewNet.data?.interfaces ?? [];
  const defaultInterface =
    netInterfaces.find((x) => x.defaultRoute) ?? netInterfaces[0];
  // `lastSyncAt` of a device is in seconds, `lastScanAt` in milliseconds.
  const clock = (ms?: number | null) =>
    ms
      ? new Date(ms).toLocaleTimeString("zh-CN", {
          hour12: false,
          hour: "2-digit",
          minute: "2-digit",
        })
      : "尚未同步";
  const trendSource =
    overviewRange === "today"
      ? (overviewWeek.data?.trends ?? [])
      : (overviewUsage.data?.trends ?? []);
  const trendSeries = buildOverviewBars(trendSource, 30);
  const trendAxis = pickAxisLabels(
    trendSeries.bars.map((b) => b.label),
    6,
  );
  const trendTitle =
    overviewRange === "all"
      ? "全部时间用量"
      : overviewRange === "30d"
        ? "近 30 天用量"
        : "近 7 天用量";
  const trendSub = trendSeries.bucketed
    ? "分段总 Token · 本机"
    : "每日总 Token · 本机";
  const overviewRangeLabel = overviewRangeTitle(overviewRange);
  const overviewRangeSelector = (
    <div
      className="segmented overview-range-control"
      role="group"
      aria-label="运行总览时间范围"
    >
      {OVERVIEW_MODEL_RANGES.map((preset) => (
        <button
          key={preset}
          type="button"
          aria-pressed={overviewRange === preset}
          onClick={() => selectOverviewRange(preset)}
        >
          {preset === "all" ? "全部时间" : RANGE_PRESETS[preset].label}
        </button>
      ))}
    </div>
  );
  const overviewTopApps =
    overviewUsage.data?.byApp
      .filter((a) => a.summary.totalRequests > 0)
      .sort((a, b) => Number(b.summary.totalCost) - Number(a.summary.totalCost))
      .slice(0, 4) ?? [];
  const overview = (
    <>
      {isMobile && (
        <div className="overview-mobile-range">{overviewRangeSelector}</div>
      )}
      <div className="stats-grid">
        <Stat
          className="ov-cost"
          label={`本机${overviewRangeLabel} AI 费用`}
          value={
            overviewUsage.data
              ? "$" + Number(overviewUsage.data.summary.totalCost).toFixed(2)
              : "—"
          }
          detail={
            <>
              <span className="positive">
                {overviewUsage.data?.summary.totalRequests ?? "—"} 次调用
              </span>
            </>
          }
          icon={Boxes}
          values={
            overviewUsage.data
              ? downsampleSeries(
                  overviewUsage.data.trends.map((t) => Number(t.totalCost)),
                  24,
                )
              : undefined
          }
        />
        <Stat
          label={`全部设备${overviewRangeLabel}费用`}
          value={
            overviewAllDevices.data
              ? "$" +
                Number(overviewAllDevices.data.summary.totalCost).toFixed(2)
              : "—"
          }
          detail={
            <>
              <span className="positive">
                {overviewAllDevices.data?.summary.totalRequests ?? "—"} 次
              </span>{" "}
              · 含已纳入设备的最近同步快照
            </>
          }
          icon={Laptop}
          className="ov-all"
          accent="var(--accent-cyan)"
          values={
            overviewAllDevices.data
              ? downsampleSeries(
                  overviewAllDevices.data.trends.map((t) =>
                    Number(t.totalCost),
                  ),
                  24,
                )
              : undefined
          }
        />
        <Stat
          label="采集健康"
          value={`${enabledSources.length}/${sources.length}`}
          unit="来源启用"
          detail={
            nativeInfo.data?.initialImportError ? (
              <span className="negative">历史导入报错，见数据来源页</span>
            ) : (
              <>最近本机扫描 {clock(nativeInfo.data?.lastScanAt)}</>
            )
          }
          icon={Radar}
        />
        <Stat
          label="多设备同步"
          value={activeDevices.length}
          unit="台纳入汇总"
          detail={
            <>
              最新同步 {clock(latestSync && latestSync * 1000)}
              {errorDevices > 0 ? (
                <span className="negative"> · {errorDevices} 台报错</span>
              ) : (
                ""
              )}
            </>
          }
          icon={Radio}
        />
      </div>
      <ModelUsagePanel
        dayKey={dayKey}
        refreshInterval={refreshInterval}
        range={modelUsageRange}
        onRangeChange={setModelUsageRange}
      />
      <div className="overview-grid">
        <Panel title={trendTitle} sub={trendSub}>
          {trendSeries.bars.length ? (
            <>
              <Bars
                className={
                  trendSeries.bars.length > 10
                    ? "week-bars is-dense"
                    : "week-bars"
                }
                values={trendSeries.bars.map((b) => b.tokens)}
                titles={trendSeries.bars.map((b) => b.title)}
              />
              <div
                className={
                  trendAxis.sparse ? "week-labels is-sparse" : "week-labels"
                }
              >
                {trendAxis.items.map((label, idx) => (
                  <span key={`${label}-${idx}`}>{label}</span>
                ))}
              </div>
            </>
          ) : (
            <p className="hint">暂无用量数据；扫描与历史迁移后显示。</p>
          )}
          <div className="panel-foot">
            <span className="muted">
              共 <b className="foreground">{trendSeries.totalRequests}</b>{" "}
              次请求
            </span>
            <button className="text-button" onClick={() => go("usage")}>
              查看用量明细
              <ArrowUpRight size={13} />
            </button>
          </div>
        </Panel>
        <Panel
          title="网络状态"
          actions={
            defaultInterface ? (
              <Badge
                tone={defaultInterface.state === "up" ? "good" : "blue"}
                key="netbadge"
              >
                <span className="status-dot" />
                {defaultInterface.state === "up"
                  ? "已连接"
                  : defaultInterface.state}
              </Badge>
            ) : undefined
          }
        >
          {defaultInterface ? (
            <KeyValues
              rows={[
                [
                  "接口",
                  <span className="inline" key="if">
                    <Wifi size={13} />
                    {defaultInterface.name}
                  </span>,
                ],
                [
                  "IPv4",
                  <code key="ip">{defaultInterface.ipv4[0] ?? "未获取"}</code>,
                ],
                [
                  "网关",
                  <code key="gw">
                    {defaultInterface.gateways[0] ?? "未获取"}
                  </code>,
                ],
                [
                  "DNS",
                  <code key="dns">
                    {defaultInterface.dns.slice(0, 2).join(" / ") || "未获取"}
                  </code>,
                ],
              ]}
            />
          ) : (
            <p className="hint">正在读取网络信息…</p>
          )}
          <div className="panel-foot">
            <button className="text-button" onClick={() => go("network")}>
              网络概况
              <ArrowRight size={13} />
            </button>
          </div>
        </Panel>
      </div>
      <div className="bottom-grid">
        <Panel
          title="本机应用费用前四"
          sub={`${overviewRangeLabel} · 本机`}
          actions={
            <button className="text-button" onClick={() => go("usage")}>
              用量明细
              <ArrowUpRight size={13} />
            </button>
          }
        >
          <div className="app-costs">
            {overviewTopApps.map((a) => (
              <div key={a.appType}>
                <div className="app-cost-label">
                  <span className="inline">
                    {brandIcons[a.appType] && <BrandIcon id={a.appType} />}{" "}
                    {nativeStatus?.sources.find((s) => s.id === a.appType)
                      ?.name ?? a.appType}
                  </span>
                  <code>{money(Number(a.summary.totalCost))}</code>
                </div>
                <div className="meter">
                  <span
                    style={{
                      width:
                        Math.max(
                          1,
                          (Number(a.summary.totalCost) /
                            Math.max(
                              0.0001,
                              Number(overviewUsage.data?.summary.totalCost),
                            )) *
                            100,
                        ) + "%",
                    }}
                  />
                </div>
              </div>
            ))}
            {overviewUsage.data && overviewTopApps.length === 0 && (
              <p className="hint">所选范围暂无应用费用记录。</p>
            )}
            {!overviewUsage.data && (
              <p className="hint">本地统计尚未连接，请打开 AI 用量页。</p>
            )}
          </div>
        </Panel>
      </div>
    </>
  );
  const usage = (
    <UsageWorkspace
      interval={refreshInterval}
      onRefreshReady={registerRefresh}
      onBusy={setBusy}
      onStatus={setNativeStatus}
    />
  );
  const devices = <DeviceManager />;
  const mobilePrimaryTabs: NavItem[] = [
    { id: "markets", label: "行情", icon: TrendingUp },
    { id: "usage", label: "用量", icon: Boxes },
    { id: "subscriptions", label: "订阅", icon: Clock3 },
    { id: "benchmarks", label: "榜单", icon: Trophy },
    { id: "more", label: "更多", icon: Menu },
  ];
  const isMobileSubpage =
    isMobile &&
    (page === "devices" ||
      page === "insights" ||
      page === "activity" ||
      page === "overview" ||
      page === "network");
  const mobileMore = (
    <div className="mobile-more-page">
      <div className="mobile-more-card">
        <button
          type="button"
          className="mobile-more-row"
          onClick={() => go("devices")}
        >
          <span className="mobile-more-row-left">
            <span className="mobile-more-icon">
              <Monitor size={16} />
            </span>
            <span className="mobile-more-text">
              <strong>多设备</strong>
            </span>
          </span>
          <ChevronRight size={16} />
        </button>
        <button
          type="button"
          className="mobile-more-row"
          onClick={() => go("insights")}
        >
          <span className="mobile-more-row-left">
            <span className="mobile-more-icon">
              <Sparkles size={16} />
            </span>
            <span className="mobile-more-text">
              <strong>洞察</strong>
            </span>
          </span>
          <ChevronRight size={16} />
        </button>
        <button
          type="button"
          className="mobile-more-row"
          onClick={() => go("overview")}
        >
          <span className="mobile-more-row-left">
            <span className="mobile-more-icon">
              <Radar size={16} />
            </span>
            <span className="mobile-more-text">
              <strong>运行总览</strong>
            </span>
          </span>
          <ChevronRight size={16} />
        </button>
        <button
          type="button"
          className="mobile-more-row"
          onClick={() => go("activity")}
        >
          <span className="mobile-more-row-left">
            <span className="mobile-more-icon">
              <ScrollText size={16} />
            </span>
            <span className="mobile-more-text">
              <strong>活动日志</strong>
            </span>
          </span>
          <ChevronRight size={16} />
        </button>
      </div>
      <div className="mobile-more-card">
        <button
          type="button"
          className="mobile-more-row"
          onClick={() => setPricingOpen(true)}
        >
          <span className="mobile-more-row-left">
            <span className="mobile-more-icon">
              <Tags size={16} />
            </span>
            <span className="mobile-more-text">
              <strong>模型价格管理</strong>
            </span>
          </span>
          <ChevronRight size={16} />
        </button>
        <button
          type="button"
          className="mobile-more-row"
          onClick={() => setGuideOpen(true)}
        >
          <span className="mobile-more-row-left">
            <span className="mobile-more-icon">
              <BookOpen size={16} />
            </span>
            <span className="mobile-more-text">
              <strong>配置说明</strong>
            </span>
          </span>
          <ChevronRight size={16} />
        </button>
        <button
          type="button"
          className="mobile-more-row"
          onClick={() => setRepairOpen(true)}
        >
          <span className="mobile-more-row-left">
            <span className="mobile-more-icon">
              <Wrench size={16} />
            </span>
            <span className="mobile-more-text">
              <strong>一键修复历史数据</strong>
              <small>回刷历史平台并重算明细与日汇总费用</small>
            </span>
          </span>
          <ChevronRight size={16} />
        </button>
        <button
          type="button"
          className="mobile-more-row"
          onClick={() => setDark(!dark)}
        >
          <span className="mobile-more-row-left">
            <span className="mobile-more-icon">
              {dark ? <Sun size={16} /> : <Moon size={16} />}
            </span>
            <span className="mobile-more-text">
              <strong>外观主题</strong>
              <small>当前：{dark ? "深色模式" : "浅色模式"}</small>
            </span>
          </span>
          <ChevronRight size={16} />
        </button>
        <button
          type="button"
          className="mobile-more-row"
          onClick={() => setAboutOpen(true)}
        >
          <span className="mobile-more-row-left">
            <span className="mobile-more-icon">
              <Info size={16} />
            </span>
            <span className="mobile-more-text">
              <strong>关于观测台</strong>
              <small>v{packageInfo.version} · Tauri 2</small>
            </span>
          </span>
          <ChevronRight size={16} />
        </button>
      </div>
    </div>
  );
  return (
    <div
      className={`obs-shell${IS_WINDOWS ? " windows-polish" : ""}${isMobile ? " mobile-shell" : ""}${isMobilePlatform() ? " android-platform" : ""}`}
      data-sidebar={sidebarCollapsed ? "collapsed" : "expanded"}
      style={{ colorScheme: dark ? "dark" : "light" }}
    >
      <header className="mobile-top-bar">
        <div className="mobile-top-brand">
          <span className="mobile-top-mark">
            <img src={observatoryMark} alt="" />
          </span>
          <span className="mobile-top-title">
            <strong>{titles[page]}</strong>
          </span>
        </div>
        <div className="mobile-top-actions">
          <button
            type="button"
            className="mobile-icon-btn"
            aria-label="配置说明"
            onClick={() => setGuideOpen(true)}
          >
            <BookOpen size={16} />
          </button>
          <button
            type="button"
            className="mobile-icon-btn"
            aria-label="切换明暗外观"
            onClick={() => setDark(!dark)}
          >
            {dark ? <Sun size={16} /> : <Moon size={16} />}
          </button>
          <button
            type="button"
            className="mobile-icon-btn"
            aria-label="关于观测台"
            onClick={() => setAboutOpen(true)}
          >
            <Info size={16} />
          </button>
        </div>
      </header>
      <aside className="app-sidebar">
        <button
          className="brand"
          onClick={() => go("overview")}
          aria-label="观测台首页"
          title="观测台"
        >
          <span className="brand-mark">
            <img src={observatoryMark} alt="" />
          </span>
          <span className="brand-text">
            观测台<small>Observatory</small>
          </span>
        </button>
        <nav aria-label="主导航">
          {navGroups.map((group) => (
            <div className="nav-group" key={group.label}>
              <div className="nav-group-label">{group.label}</div>
              {group.items.map((n) => (
                <button
                  key={n.id}
                  aria-current={page === n.id ? "page" : undefined}
                  onClick={() => go(n.id)}
                  title={n.label}
                >
                  <n.icon size={16} />
                  <span className="nav-label">{n.label}</span>
                </button>
              ))}
            </div>
          ))}
        </nav>
        <div className="sidebar-foot">
          <button
            className="sidebar-action"
            aria-label="配置说明"
            title="配置说明（价格、平台与多设备）"
            onClick={() => setGuideOpen(true)}
          >
            <BookOpen size={16} />
          </button>
          <button
            className="sidebar-action"
            aria-label="一键修复历史数据"
            title="一键修复历史数据"
            onClick={() => setRepairOpen(true)}
          >
            <Wrench size={16} />
          </button>
          {!IS_ANDROID && (
            <button
              className="sidebar-action"
              aria-label="顶部用量信息栏设置"
              title={
                topBarEnabled
                  ? "顶部用量信息栏（已启用）"
                  : "顶部用量信息栏设置"
              }
              onClick={() => setTopBarSettingsOpen(true)}
            >
              <PanelTop size={16} />
              {topBarEnabled && (
                <span className="about-update-dot" aria-label="已启用" />
              )}
            </button>
          )}
          <button
            className="sidebar-action"
            aria-label="关于观测台"
            title="关于观测台"
            onClick={() => setAboutOpen(true)}
          >
            <Info size={16} />
            {updateAvailable && (
              <span className="about-update-dot" aria-label="有新版本" />
            )}
          </button>
          <button
            className="sidebar-action"
            aria-label="切换明暗外观"
            title={dark ? "切换为浅色" : "切换为深色"}
            onClick={() => setDark(!dark)}
          >
            {dark ? <Sun size={16} /> : <Moon size={16} />}
          </button>
          <button
            className="sidebar-action sidebar-collapse"
            aria-label={sidebarCollapsed ? "展开侧边栏" : "收起侧边栏"}
            title={sidebarCollapsed ? "展开侧边栏" : "收起侧边栏"}
            aria-expanded={!sidebarCollapsed}
            onClick={toggleSidebar}
          >
            {sidebarCollapsed ? (
              <PanelLeftOpen size={16} />
            ) : (
              <PanelLeftClose size={16} />
            )}
          </button>
        </div>
      </aside>
      {aboutOpen && (
        <Dialog title="关于观测台" onClose={() => setAboutOpen(false)}>
          <div className="about-details">
            <div className="about-brand">
              <img className="about-mark" src={observatoryMark} alt="" />
              <strong>观测台 · Observatory</strong>
            </div>
            <p>AI 用量与设备观测工作台</p>
            <dl>
              <div>
                <dt>软件版本</dt>
                <dd>v{packageInfo.version}</dd>
              </div>
              <div>
                <dt>构建时间</dt>
                <dd>
                  <time dateTime={__OBS_BUILD_TIME__}>
                    {new Date(__OBS_BUILD_TIME__).toLocaleString("zh-CN", {
                      dateStyle: "medium",
                      timeStyle: "medium",
                    })}
                  </time>
                </dd>
              </div>
            </dl>
            <small>构建时间按当前设备的本地时区显示。</small>
            <p className="hint">
              关闭窗口后继续后台运行；可从系统托盘或菜单栏重新打开、查看本机今日用量或退出。
            </p>
            <div className="about-update" ref={setUpdateTarget} />
          </div>
        </Dialog>
      )}
      {pricingOpen && (
        <Suspense fallback={null}>
          <PricingManager
            close={() => setPricingOpen(false)}
            openGuide={() => {
              setPricingOpen(false);
              setGuideOpen(true);
            }}
            openRepair={() => {
              setPricingOpen(false);
              setRepairOpen(true);
            }}
          />
        </Suspense>
      )}
      {guideOpen && (
        <Suspense fallback={null}>
          <ConfigGuideDialog
            close={() => setGuideOpen(false)}
            openPricing={() => {
              setGuideOpen(false);
              setPricingOpen(true);
            }}
            openRepair={() => {
              setGuideOpen(false);
              setRepairOpen(true);
            }}
          />
        </Suspense>
      )}
      {repairOpen && (
        <Suspense fallback={null}>
          <HistoryRepairDialog
            close={() => setRepairOpen(false)}
            openPricing={() => {
              setRepairOpen(false);
              setPricingOpen(true);
            }}
            openGuide={() => {
              setRepairOpen(false);
              setGuideOpen(true);
            }}
          />
        </Suspense>
      )}
      {topBarSettingsOpen && (
        <Suspense fallback={null}>
          <TopBarSettingsDialog
            close={() => setTopBarSettingsOpen(false)}
            onConfigChange={(cfg) => setTopBarEnabled(cfg.enabled)}
          />
        </Suspense>
      )}
      <UpdateControl target={updateTarget} onAvailable={setUpdateAvailable} />
      <main>
        {isMobileSubpage && (
          <div className="mobile-subpage-bar">
            <button
              type="button"
              className="mobile-back-btn"
              onClick={() => go("more")}
            >
              <ArrowLeft size={14} />
              <span>返回更多</span>
            </button>
          </div>
        )}
        {!isMobile && (
          <div className="page-heading">
            <div>
              <h1>{titles[page]}</h1>
            </div>
            <div className="page-controls">
              {page === "overview" && (
                <>
                  {overviewRangeSelector}
                  <button
                    className="icon-button"
                    aria-label="刷新当前指标"
                    onClick={refreshOverview}
                    disabled={busy}
                  >
                    <RefreshCw size={15} className={busy ? "refreshing" : ""} />
                  </button>
                </>
              )}
            </div>
          </div>
        )}
        {!isMobile &&
          page !== "network" &&
          page !== "subscriptions" &&
          page !== "insights" &&
          page !== "benchmarks" &&
          page !== "markets" &&
          page !== "activity" &&
          page !== "more" && (
            <div className="context-bar">
              {page === "usage" || page === "devices" ? (
                <div className="inline">
                  <span className="status-dot" />
                  <span>
                    {nativeStatus?.device.deviceName ?? "本机真实用量"}
                  </span>
                  <span className="separator" />
                  <span>本机日志 · 只读历史导入</span>
                </div>
              ) : (
                <div className="inline">
                  <span className="status-dot" />
                  <span>
                    {overviewDevices.data?.local.deviceName ?? "本机"}
                  </span>
                  <span className="separator" />
                  <span>
                    {defaultInterface
                      ? defaultInterface.name
                      : "网络信息读取中"}
                  </span>
                  {defaultInterface?.ipv4[0] && (
                    <>
                      <span className="separator" />
                      <code>{defaultInterface.ipv4[0]}</code>
                    </>
                  )}
                </div>
              )}
              <div className="inline">
                <span>
                  {page === "usage" || page === "devices"
                    ? nativeStatus?.lastScanAt
                      ? "最近扫描 " +
                        new Date(nativeStatus.lastScanAt).toLocaleTimeString(
                          "zh-CN",
                          { hour12: false },
                        )
                      : "等待本机扫描"
                    : nativeInfo.data?.lastScanAt
                      ? "最近扫描 " +
                        new Date(nativeInfo.data.lastScanAt).toLocaleTimeString(
                          "zh-CN",
                          { hour12: false },
                        )
                      : "等待本机扫描"}
                </span>
                <select
                  value={refreshInterval}
                  onChange={(e) => {
                    const prev = refreshInterval;
                    const value = e.target.value;
                    setRefreshInterval(value);
                    void usageCall("preferences_save", {
                      refreshInterval: value,
                    })
                      .then(() =>
                        qc.invalidateQueries({ queryKey: ["usage", "status"] }),
                      )
                      .catch((error) => {
                        setRefreshInterval(prev);
                        toast(String(error), "error");
                      });
                  }}
                  aria-label="自动刷新间隔"
                >
                  <option value="30">每 30 秒</option>
                  <option value="60">每 60 秒</option>
                  <option value="manual">手动刷新</option>
                </select>
              </div>
            </div>
          )}
        <Suspense fallback={<div className="panel page-loading">加载中…</div>}>
          {page === "overview" ? (
            overview
          ) : page === "usage" ? (
            usage
          ) : page === "insights" ? (
            <InsightsWorkspace
              sources={nativeStatus?.sources ?? nativeInfo.data?.sources ?? []}
            />
          ) : page === "subscriptions" ? (
            <SubscriptionWorkspace />
          ) : page === "benchmarks" ? (
            <BenchmarksWorkspace />
          ) : page === "markets" ? (
            <MarketsWorkspace />
          ) : page === "network" ? (
            <NetworkOverview />
          ) : page === "activity" ? (
            <ActivityLog />
          ) : page === "more" ? (
            mobileMore
          ) : (
            devices
          )}
        </Suspense>
        <footer className="app-footer">
          <span className="inline">
            <ShieldCheck size={13} />
            指标本地采集 · 自主选择共享
          </span>
          <span>数据只保存在本机 · 局域网共享默认关闭</span>
        </footer>
      </main>
      <nav className="mobile-bottom-nav" aria-label="移动端主导航">
        {mobilePrimaryTabs.map((n) => {
          const active = page === n.id || (n.id === "more" && isMobileSubpage);
          return (
            <button
              key={n.id}
              type="button"
              className={`mobile-nav-btn${active ? " active" : ""}`}
              aria-current={active ? "page" : undefined}
              onClick={() => go(n.id)}
            >
              <span className="mobile-nav-pill">
                <n.icon size={18} />
              </span>
              <span>{n.label}</span>
            </button>
          );
        })}
      </nav>
      {notice && (
        <div
          className={`toast${notice.tone === "error" ? " is-error" : ""}`}
          role={notice.tone === "error" ? "alert" : "status"}
        >
          {notice.tone === "error" ? (
            <TriangleAlert size={15} />
          ) : (
            <Check size={15} />
          )}
          {notice.text}
        </div>
      )}
    </div>
  );
}
const surface = new URLSearchParams(window.location.search).get("surface");
const isTrayPanel = surface === "tray";
const isTopBar = surface === "top-bar";
if (isTrayPanel) {
  document.documentElement.classList.add("tray-window");
  document.body.classList.add("tray-window");
} else if (isTopBar) {
  document.documentElement.classList.add("top-bar-window");
  document.body.classList.add("top-bar-window");
}
createRoot(document.getElementById("observatory-root")!).render(
  <QueryClientProvider client={queryClient}>
    {!isTopBar && <UsageDataEvents />}
    {isTrayPanel ? (
      <Suspense fallback={null}>
        <TrayPanel />
      </Suspense>
    ) : isTopBar ? (
      <Suspense fallback={null}>
        <TopBar />
      </Suspense>
    ) : (
      <App />
    )}
  </QueryClientProvider>,
);
