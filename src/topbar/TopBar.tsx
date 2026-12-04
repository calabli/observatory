import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { usageCall } from "../native/usageClient";
import { friendlyError } from "../usage/ui";
import { countSyncFailures, type SyncResult } from "../usage/usageShared";
import { useLocalDayKey } from "../usage/useLocalDayKey";
import {
  DEFAULT_TOP_BAR_CONFIG,
  normalizeTopBarConfig,
  type TopBarConfig,
  type TopBarDisplayInfo,
} from "./topBarConfig";
import {
  getTopBarDisplayInfo,
  loadTopBarConfig,
  hasPendingTopBarConfigSave,
  resizeTopBarWindow,
  saveAndSyncTopBarConfig,
  setTopBarDragOffset,
} from "./topBarBridge";
import { TopBarDrawer } from "./TopBarDrawer";
import {
  FloatingView,
  NotchView,
  StripView,
  type DrawerButtonProps,
  type TopBarViewProps,
} from "./TopBarViews";
import { useTopBarData } from "./useTopBarData";
import "./topBar.css";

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
  }, [clearAnimTimers, clearHoverTimers, closeDrawer, syncDayKey]);

  // While tucked away the bar polls slowly; revealing it refreshes at once.
  const hiddenNow = config.enabled && config.autoHide && !revealed;
  const model = useTopBarData({
    config,
    visible,
    expanded,
    hiddenNow,
    dayKey,
  });
  const summary = model.summary;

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
    model.stats.data,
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

  const hasKeyboardFocus = useCallback(
    () =>
      document.hasFocus() && !!rootRef.current?.querySelector(":focus-visible"),
    [],
  );

  const scheduleAutoHide = useCallback(
    (delay: number) => {
      if (hideTimer.current !== null) window.clearTimeout(hideTimer.current);
      hideTimer.current = null;
      if (!configRef.current.autoHide) return;
      hideTimer.current = window.setTimeout(() => {
        hideTimer.current = null;
        // Keyboard focus keeps the bar up; leaving it (or the window) hides it again.
        if (hasKeyboardFocus()) return;
        // Waits for an open drawer to finish closing (autoHidden needs it unmounted).
        setRevealed(false);
      }, delay);
    },
    [hasKeyboardFocus],
  );

  const scheduleHoverClose = useCallback(() => {
    if (!configRef.current.hoverExpand || !drawerMountedRef.current) return;
    if (hoverCloseTimer.current !== null)
      window.clearTimeout(hoverCloseTimer.current);
    hoverCloseTimer.current = window.setTimeout(() => {
      hoverCloseTimer.current = null;
      if (!hasKeyboardFocus()) closeDrawer(false);
    }, 240);
  }, [closeDrawer, hasKeyboardFocus]);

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
  }, [scheduleAutoHide]);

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
      scheduleHoverClose();
    },
    [scheduleAutoHide, scheduleHoverClose],
  );

  const handleHotLeave = useCallback(() => {
    if (revealTimer.current !== null) {
      window.clearTimeout(revealTimer.current);
      revealTimer.current = null;
    }
  }, []);

  const dragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(
    () => () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    },
    [],
  );

  const handleDragStart = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      if (config.mode !== "floating" || e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      dragCleanupRef.current?.();
      const startScreenX = e.screenX;
      const startOffset = config.dragOffsetX;
      let latestOffset = startOffset;
      let settled = false;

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

      const cleanup = (commit: boolean) => {
        if (settled) return;
        settled = true;
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onEnd);
        window.removeEventListener("pointercancel", onEnd);
        window.removeEventListener("blur", onEnd);
        if (dragCleanupRef.current === teardown) {
          dragCleanupRef.current = null;
        }
        if (dragRafRef.current !== null) {
          window.cancelAnimationFrame(dragRafRef.current);
          dragRafRef.current = null;
        }
        if (commit && latestOffset !== startOffset) {
          updateConfig({ dragOffsetX: latestOffset });
        }
      };

      const onEnd = () => cleanup(true);
      const teardown = () => cleanup(false);
      dragCleanupRef.current = teardown;

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onEnd);
      window.addEventListener("pointercancel", onEnd);
      window.addEventListener("blur", onEnd);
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
    scheduleHoverClose();
  }, [scheduleAutoHide, scheduleHoverClose]);

  const saveNotice = (
    <span className="tb-save-error" role="status">
      {configReadFailed
        ? "设置读取失败，正在重试"
        : saveFailed
          ? "设置保存失败"
          : ""}
    </span>
  );

  const fadeClass = config.autoFade && !drawerOpen ? " tb-auto-fade" : "";
  const pulseClass = flashPulse ? " tb-pulse-flash" : "";
  const openClass = drawerOpen ? " is-open" : "";
  const revealClass = revealAnim ? " tb-reveal" : "";

  const drawerLabel = drawerOpen ? "收起详情" : "展开详情";
  const drawerButtonProps: DrawerButtonProps = {
    ref: drawerButtonRef,
    type: "button",
    "aria-label": drawerLabel,
    "aria-controls": drawerId,
    "aria-expanded": drawerOpen,
    title: drawerLabel,
    onClick: toggleDrawer,
  };
  const renderDrawer = (innerClass: string) => (
    <div
      id={drawerId}
      className={`tb-collapse${openClass}`}
      hidden={!drawerMounted}
      {...(!drawerOpen ? { inert: "" } : {})}
    >
      {drawerMounted && (
        <div ref={drawerClipRef} className="tb-collapse-clip">
          <div className={innerClass}>
            <TopBarDrawer
              model={model}
              config={config}
              updateConfig={updateConfig}
              syncing={syncing}
              syncMessage={syncMessage}
              onSync={() => void handleManualSync()}
            />
          </div>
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

  const viewProps: TopBarViewProps = {
    model,
    config,
    displayInfo,
    updateConfig,
    rootRef,
    primaryBarRef,
    rootHandlers: {
      onMouseEnter: handleMouseEnter,
      onMouseLeave: handleMouseLeave,
      onBlur: handleFocusLeave,
    },
    stateClass: `${openClass}${fadeClass}${pulseClass}${revealClass}`,
    drawerOpen,
    drawerButtonProps,
    renderDrawer,
    saveNotice,
  };
  if (config.mode === "notch") return <NotchView {...viewProps} />;
  if (config.mode === "strip") return <StripView {...viewProps} />;
  return (
    <FloatingView
      {...viewProps}
      metricsRef={floatingMetricsRef}
      onDragStart={handleDragStart}
    />
  );
}
