import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Monitor, RefreshCw, RotateCcw } from "lucide-react";
import { UsageDialog } from "../usage/ui";
import {
  DEFAULT_TOP_BAR_CONFIG,
  normalizeTopBarConfig,
  supportsTopBarModule,
  type TopBarConfig,
  type TopBarDensity,
  type TopBarDisplayInfo,
  type TopBarDisplayMode,
  type TopBarMaterial,
  type TopBarMode,
  type TopBarModules,
  type TopBarRange,
  type TopBarScope,
  type TopBarTopPosition,
} from "./topBarConfig";
import {
  getTopBarDisplayInfo,
  loadTopBarConfig,
  hasPendingTopBarConfigSave,
  saveAndSyncTopBarConfig,
} from "./topBarBridge";
import "./topBar.css";

const MODE_OPTIONS: { id: TopBarMode; title: string; desc: string }[] = [
  {
    id: "floating",
    title: "悬浮 Touch Bar 胶囊",
    desc: "居中悬浮在菜单栏下方，支持左右拖拽定位",
  },
  {
    id: "notch",
    title: "刘海灵动条",
    desc: "贴顶融合刘海两侧，悬停/点击平滑展开",
  },
  {
    id: "strip",
    title: "顶部极简细条",
    desc: "紧贴菜单栏下沿全宽排布，适合大屏常驻",
  },
];

const DISPLAY_MODE_OPTIONS: {
  id: TopBarDisplayMode;
  title: string;
  desc: string;
}[] = [
  { id: "primary", title: "主显示器", desc: "固定在系统主屏" },
  { id: "active", title: "跟随鼠标", desc: "自动切到鼠标所在屏" },
  { id: "all", title: "所有显示器", desc: "每块屏顶部各放一条" },
  { id: "specific", title: "指定显示器", desc: "固定在所选单块屏" },
];

const MATERIAL_OPTIONS: { id: TopBarMaterial; title: string; desc: string }[] =
  [
    { id: "oled", title: "OLED 纯黑", desc: "高对比 Touch Bar 硬件质感" },
    { id: "glass-dark", title: "深色毛玻璃", desc: "半透明磨砂深色底" },
    { id: "glass-light", title: "浅色毛玻璃", desc: "适合浅色桌面壁纸" },
  ];

const DENSITY_OPTIONS: { id: TopBarDensity; title: string; desc: string }[] = [
  { id: "compact", title: "精简", desc: "仅核心费用、Token 与微图" },
  { id: "standard", title: "标准", desc: "均衡显示已勾选模块" },
  { id: "full", title: "完整", desc: "附带工具名占比与请求数" },
];

const RANGE_OPTIONS: { id: TopBarRange; title: string }[] = [
  { id: "today", title: "今日" },
  { id: "7d", title: "近 7 天" },
  { id: "30d", title: "近 30 天" },
  { id: "cycle", title: "当前周期" },
];

const MODULE_OPTIONS: {
  key: keyof TopBarModules;
  label: string;
  desc: string;
}[] = [
  { key: "cost", label: "估算费用 ($)", desc: "当前时段总估算花费" },
  { key: "tokens", label: "Token 总量", desc: "含缓存归一后的真实总量" },
  { key: "wave", label: "光谱趋势微图", desc: "近期活跃度迷你柱状图" },
  { key: "apps", label: "工具占比彩条", desc: "按费用展示各 AI 工具占比" },
  { key: "cache", label: "缓存命中 & 请求", desc: "缓存命中率与请求次数" },
  {
    key: "quota",
    label: "配额周期进度",
    desc: "联动已配置的配额周期方案，附重置倒计时",
  },
  { key: "speed", label: "生成速率 (t/s)", desc: "平均输出速度（优先精确值）" },
  {
    key: "pace",
    label: "花费速率 ($/h)",
    desc: "近 1 小时花费；完整密度另显示按今日平均速率的今日预计",
  },
  {
    key: "live",
    label: "实时状态",
    desc: "最近一次请求的工具、模型与时间，2 分钟内高亮显示",
  },
  {
    key: "menubarText",
    label: "系统菜单栏同步文字",
    desc: "macOS 托盘图标旁常驻 $xx · xM（可独立开启）",
  },
];

export function TopBarSettingsDialog({
  close,
  onConfigChange,
}: {
  close: () => void;
  onConfigChange?: (config: TopBarConfig) => void;
}) {
  const [config, setConfig] = useState<TopBarConfig>(DEFAULT_TOP_BAR_CONFIG);
  const configRef = useRef<TopBarConfig>(DEFAULT_TOP_BAR_CONFIG);
  const confirmedConfigRef = useRef<TopBarConfig>(DEFAULT_TOP_BAR_CONFIG);
  const [loaded, setLoaded] = useState(false);
  const configQuery = useQuery({
    queryKey: ["top-bar-config"],
    queryFn: loadTopBarConfig,
    enabled: !loaded,
    retry: true,
    retryDelay: 3000,
    gcTime: 0,
  });
  const [displayInfo, setDisplayInfo] = useState<TopBarDisplayInfo | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const onConfigChangeRef = useRef(onConfigChange);
  onConfigChangeRef.current = onConfigChange;

  const refreshMonitors = useCallback(() => {
    void getTopBarDisplayInfo().then((info) => {
      setDisplayInfo(info);
    });
  }, []);

  useEffect(() => {
    if (!configQuery.data || configRef.current !== DEFAULT_TOP_BAR_CONFIG)
      return;
    confirmedConfigRef.current = configQuery.data;
    configRef.current = configQuery.data;
    setConfig(configQuery.data);
    setLoaded(true);
    onConfigChangeRef.current?.(configQuery.data);
  }, [configQuery.data]);

  useEffect(() => {
    let active = true;
    void getTopBarDisplayInfo().then((info) => {
      if (active) setDisplayInfo(info);
    });

    let unlistenConfig: (() => void) | null = null;
    let unlistenDisplay: (() => void) | null = null;
    if (window.__TAURI_INTERNALS__) {
      void import("@tauri-apps/api/event")
        .then(async ({ listen }) => {
          const fnConfig = await listen<unknown>(
            "top-bar-config-changed",
            (event) => {
              if (!active) return;
              const next = normalizeTopBarConfig(event.payload);
              confirmedConfigRef.current = next;
              if (hasPendingTopBarConfigSave()) return;
              configRef.current = next;
              setConfig(next);
              setLoaded(true);
              onConfigChangeRef.current?.(next);
            },
          );
          const fnDisplay = await listen("top-bar-display-changed", () => {
            if (active) {
              void getTopBarDisplayInfo().then((info) => {
                if (active) setDisplayInfo(info);
              });
            }
          });
          if (active) {
            unlistenConfig = fnConfig;
            unlistenDisplay = fnDisplay;
          } else {
            fnConfig();
            fnDisplay();
          }
        })
        .catch(() => {});
    }

    return () => {
      active = false;
      unlistenConfig?.();
      unlistenDisplay?.();
    };
  }, []);

  const commit = useCallback(
    (updater: (prev: TopBarConfig) => TopBarConfig) => {
      if (configRef.current === DEFAULT_TOP_BAR_CONFIG) return;
      setError(null);
      const previous = configRef.current;
      const next = normalizeTopBarConfig(updater(previous));
      configRef.current = next;
      setConfig(next);
      onConfigChangeRef.current?.(next);
      void saveAndSyncTopBarConfig(next, previous)
        .then((saved) => {
          confirmedConfigRef.current = saved;
          if (configRef.current !== next) return;
          configRef.current = saved;
          setConfig(saved);
          onConfigChangeRef.current?.(saved);
        })
        .catch((err) => {
          if (configRef.current !== next) return;
          const confirmed = confirmedConfigRef.current;
          configRef.current = confirmed;
          setConfig(confirmed);
          onConfigChangeRef.current?.(confirmed);
          setError(err instanceof Error ? err.message : String(err));
        });
    },
    [],
  );

  const setMode = (mode: TopBarMode) =>
    commit((prev) => ({
      ...prev,
      mode,
      dragOffsetX: mode === "floating" ? prev.dragOffsetX : 0,
    }));

  const setMaterial = (material: TopBarMaterial) =>
    commit((prev) => ({ ...prev, material }));

  const setDensity = (density: TopBarDensity) =>
    commit((prev) => ({ ...prev, density }));

  const setScope = (scope: TopBarScope) =>
    commit((prev) => ({ ...prev, scope }));

  const setRange = (range: TopBarRange) =>
    commit((prev) => ({ ...prev, range }));

  const setTopPosition = (topPosition: TopBarTopPosition) =>
    commit((prev) => ({ ...prev, topPosition }));

  const toggleModule = (key: keyof TopBarModules) =>
    commit((prev) => ({
      ...prev,
      modules: { ...prev.modules, [key]: !prev.modules[key] },
    }));

  const setDisplayMode = (displayMode: TopBarDisplayMode) =>
    commit((prev) => {
      const nextMonitorId =
        displayMode === "specific" && !prev.monitorId
          ? (displayInfo?.monitors[0]?.id ?? "")
          : prev.monitorId;
      return { ...prev, displayMode, monitorId: nextMonitorId };
    });

  const selectMonitor = (monitorId: string) =>
    commit((prev) => ({
      ...prev,
      displayMode: "specific",
      monitorId,
    }));

  const monitors = displayInfo?.monitors ?? [];
  const notchCount = monitors.filter((m) => m.hasNotch).length;
  const displayHint =
    monitors.length > 1
      ? `已检测到 ${monitors.length} 台显示器${notchCount > 0 ? `（含 ${notchCount} 台刘海屏）` : ""}`
      : displayInfo
        ? displayInfo.hasNotch
          ? `已检测到刘海屏（刘海宽约 ${Math.round(displayInfo.notchWidth)}px）`
          : displayInfo.platform === "macos"
            ? "当前主屏无刘海（刘海灵动条将以顶部黑色小岛显示）"
            : "当前为桌面悬浮窗口模式"
        : "自动适配当前显示器";

  return (
    <UsageDialog title="顶部用量信息栏" close={close} wide>
      {/* Every option waits for the saved settings: an edit before then would be lost. */}
      <fieldset className="tb-settings" disabled={!loaded}>
        {/* Master switch */}
        <div className="tb-setting-banner">
          <div>
            <strong>启用顶部用量信息栏</strong>
            <span>
              常驻屏幕最上方显示 AI 用量，不抢当前编辑器焦点；{displayHint}
            </span>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={config.enabled}
            aria-label="启用顶部用量信息栏"
            className="tb-switch"
            onClick={() =>
              commit((prev) => ({ ...prev, enabled: !prev.enabled }))
            }
          >
            <span className="tb-switch-thumb" />
          </button>
        </div>

        {/* Mode */}
        <div className="tb-setting-group">
          <div className="tb-setting-title">
            <span>显示形态</span>
            <span>切换后实时生效</span>
          </div>
          <div className="tb-seg-row">
            {MODE_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                className="tb-seg-option"
                aria-pressed={config.mode === opt.id}
                onClick={() => setMode(opt.id)}
              >
                <strong>{opt.title}</strong>
                <small>{opt.desc}</small>
              </button>
            ))}
          </div>
        </div>

        {/* Top Edge Docking Position */}
        <div className="tb-setting-group">
          <div className="tb-setting-title">
            <span>贴顶位置</span>
            <span>
              {config.mode === "notch"
                ? "刘海灵动条始终贴合屏幕物理最顶边"
                : "无刘海屏可直接贴合屏幕顶边覆盖菜单栏空白区"}
            </span>
          </div>
          <div
            className="tb-seg-row cols-2"
            style={
              config.mode === "notch"
                ? { opacity: 0.5, pointerEvents: "none" }
                : undefined
            }
          >
            <button
              type="button"
              className="tb-seg-option"
              aria-pressed={config.topPosition === "screen-top"}
              onClick={() => setTopPosition("screen-top")}
            >
              <strong>贴合屏幕最顶部</strong>
              <small>
                紧贴物理顶边，会盖住菜单栏：横条模式下菜单栏无法点击（刘海屏的悬浮胶囊自动避让到刘海下沿）
              </small>
            </button>
            <button
              type="button"
              className="tb-seg-option"
              aria-pressed={config.topPosition === "below-menubar"}
              onClick={() => setTopPosition("below-menubar")}
            >
              <strong>紧贴菜单栏下方</strong>
              <small>零间隙贴在系统菜单栏下沿，不覆盖菜单栏区域</small>
            </button>
          </div>
        </div>

        {/* Multi-Monitor Display Placement */}
        <div className="tb-setting-group">
          <div className="tb-setting-title">
            <span>显示屏幕（多显示器）</span>
            <button
              type="button"
              className="tb-inline-refresh"
              onClick={refreshMonitors}
              title="重新检测已连接的显示器"
            >
              <RefreshCw size={11} />
              <span>重新检测（{monitors.length || 1} 屏）</span>
            </button>
          </div>
          <div className="tb-seg-row cols-4">
            {DISPLAY_MODE_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                className="tb-seg-option"
                aria-pressed={config.displayMode === opt.id}
                onClick={() => setDisplayMode(opt.id)}
              >
                <strong>{opt.title}</strong>
                <small>{opt.desc}</small>
              </button>
            ))}
          </div>
          {(config.displayMode === "specific" || monitors.length > 1) &&
            monitors.length > 0 && (
              <div className="tb-monitor-list">
                {monitors.map((m, idx) => {
                  const selected =
                    config.displayMode === "specific" &&
                    (config.monitorId === m.id ||
                      (!config.monitorId && m.isPrimary));
                  return (
                    <button
                      key={m.id}
                      type="button"
                      className="tb-monitor-card"
                      aria-pressed={selected}
                      onClick={() => selectMonitor(m.id)}
                    >
                      <Monitor size={14} className="tb-monitor-icon" />
                      <span className="tb-monitor-meta">
                        <strong>
                          {m.name || `显示器 ${idx + 1}`}
                          {m.isPrimary && (
                            <em className="tb-monitor-tag">主屏</em>
                          )}
                          {m.hasNotch && (
                            <em className="tb-monitor-tag is-notch">刘海屏</em>
                          )}
                        </strong>
                        <small>
                          {m.width} × {m.height}
                          {m.scaleFactor > 1
                            ? ` · ${Number(m.scaleFactor.toFixed(1))}x`
                            : ""}
                        </small>
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
        </div>

        {/* Material */}
        <div className="tb-setting-group">
          <div className="tb-setting-title">
            <span>外观材质</span>
            <span>
              {config.mode === "notch"
                ? "刘海灵动条固定采用 OLED 纯黑以融合刘海"
                : "适用于悬浮胶囊与顶部细条"}
            </span>
          </div>
          <div
            className="tb-seg-row"
            style={
              config.mode === "notch"
                ? { opacity: 0.5, pointerEvents: "none" }
                : undefined
            }
          >
            {MATERIAL_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                className="tb-seg-option"
                aria-pressed={config.material === opt.id}
                onClick={() => setMaterial(opt.id)}
              >
                <strong>{opt.title}</strong>
                <small>{opt.desc}</small>
              </button>
            ))}
          </div>
        </div>

        {/* Density */}
        <div className="tb-setting-group">
          <div className="tb-setting-title">
            <span>信息密度</span>
            <span>控制常驻条的宽度与详略</span>
          </div>
          <div className="tb-seg-row">
            {DENSITY_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                className="tb-seg-option"
                aria-pressed={config.density === opt.id}
                onClick={() => setDensity(opt.id)}
              >
                <strong>{opt.title}</strong>
                <small>{opt.desc}</small>
              </button>
            ))}
          </div>
        </div>

        {/* Default Scope & Range */}
        <div className="tb-setting-group">
          <div className="tb-setting-title">
            <span>默认统计维度</span>
            <span>也可在顶部信息栏上直接点选切换</span>
          </div>
          <div className="tb-seg-row cols-2">
            <button
              type="button"
              className="tb-seg-option"
              aria-pressed={config.scope === "all"}
              onClick={() => setScope("all")}
            >
              <strong>全部设备</strong>
              <small>汇总本机与已配对的局域网设备</small>
            </button>
            <button
              type="button"
              className="tb-seg-option"
              aria-pressed={config.scope === "local"}
              onClick={() => setScope("local")}
            >
              <strong>仅本机</strong>
              <small>仅统计当前电脑的 AI 用量</small>
            </button>
          </div>
          <div className="tb-seg-row cols-4">
            {RANGE_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                className="tb-seg-option"
                aria-pressed={config.range === opt.id}
                onClick={() => setRange(opt.id)}
              >
                <strong>{opt.title}</strong>
              </button>
            ))}
          </div>
        </div>

        {/* Module Checkboxes */}
        <div className="tb-setting-group">
          <div className="tb-setting-title">
            <span>显示模块定制</span>
            <span>自由勾选常驻指标</span>
          </div>
          <div className="tb-mod-grid">
            {MODULE_OPTIONS.map((mod) => {
              const supported = supportsTopBarModule(config, mod.key);
              return (
                <label key={mod.key} className="tb-check-item">
                  <span>
                    {mod.label}
                    <small>
                      {supported ? mod.desc : "当前布局或密度下不常驻显示"}
                    </small>
                  </span>
                  <input
                    type="checkbox"
                    checked={config.modules[mod.key]}
                    disabled={!supported}
                    onChange={() => toggleModule(mod.key)}
                  />
                </label>
              );
            })}
          </div>
        </div>

        {/* Ergonomics & Interaction */}
        <div className="tb-setting-group">
          <div className="tb-setting-title">
            <span>交互与防遮挡</span>
          </div>
          <div className="tb-mod-grid">
            <label className="tb-check-item">
              <span>
                鼠标悬停自动展开
                <small>悬停刘海条/胶囊展开今日详情，移开收回</small>
              </span>
              <input
                type="checkbox"
                checked={config.hoverExpand}
                onChange={() =>
                  commit((prev) => ({
                    ...prev,
                    hoverExpand: !prev.hoverExpand,
                  }))
                }
              />
            </label>
            <label className="tb-check-item">
              <span>
                空闲半透明避让
                <small>平时淡化至 28%，鼠标移近恢复清晰</small>
              </span>
              <input
                type="checkbox"
                checked={config.autoFade}
                onChange={() =>
                  commit((prev) => ({ ...prev, autoFade: !prev.autoFade }))
                }
              />
            </label>
            <label className="tb-check-item">
              <span>
                自动隐藏
                <small>
                  平时收成屏幕顶边一条细线（刘海模式藏进刘海），鼠标碰到时滑出，移开后自动收起
                </small>
              </span>
              <input
                type="checkbox"
                checked={config.autoHide}
                onChange={() =>
                  commit((prev) => ({ ...prev, autoHide: !prev.autoHide }))
                }
              />
            </label>
          </div>
        </div>

        {/* Footer */}
        <div className="tb-settings-foot">
          <span role="status">
            {error
              ? `保存失败：${error}`
              : !loaded
                ? configQuery.failureCount > 0
                  ? "设置读取失败，正在重试"
                  : "正在读取设置"
                : "所有修改自动保存并实时同步到顶部信息栏与托盘菜单"}
          </span>
          <div style={{ display: "inline-flex", gap: "8px" }}>
            {config.mode === "floating" && config.dragOffsetX !== 0 && (
              <button
                type="button"
                className="secondary"
                onClick={() => commit((prev) => ({ ...prev, dragOffsetX: 0 }))}
              >
                重置居中位置
              </button>
            )}
            <button
              type="button"
              className="secondary"
              onClick={() =>
                commit((prev) => ({
                  ...DEFAULT_TOP_BAR_CONFIG,
                  enabled: prev.enabled,
                }))
              }
            >
              <RotateCcw size={13} />
              恢复默认
            </button>
          </div>
        </div>
      </fieldset>
    </UsageDialog>
  );
}
