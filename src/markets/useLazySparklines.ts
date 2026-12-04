import { useEffect, useRef, useState } from "react";
import { usageCall } from "../native/usageClient";
import type { ChartPoint } from "./marketsShared";
import {
  mergeSparklinePoints,
  scheduleSparklineRetries,
} from "./sparklineCache";

/** Requests at most this many symbols per round, one round per interval. */
const BATCH = 8;
const INTERVAL_MS = 1500;
/** Refetch a symbol's points after this long (the engine caches for 5 minutes too). */
const STALE_MS = 5 * 60_000;
/** Retry a symbol the sources answered without points after this long. */
const MISSING_RETRY_MS = 60_000;
/** Pause after a round in which the sources refused every symbol. */
const BACKOFF_MS = 30_000;
interface SparklinesResponse {
  items: Record<string, ChartPoint[]>;
  attempted: number;
  fetched: number;
}

/**
 * Intraday points for list rows whose quote has none (pools over 24 stocks fetch
 * batch quotes without them). Rows opt in by carrying `data-spark-symbol`; only the
 * rows on screen are loaded, a few per round, so a 500-stock pool never becomes a
 * burst of requests. Loading pauses while the window is hidden or the sources refuse.
 *
 * `rowsKey` must change whenever the set of opted-in rows changes, so the observer
 * picks up the new elements.
 */
export function useLazySparklines(
  container: React.RefObject<HTMLElement | null>,
  enabled: boolean,
  rowsKey: string,
): Record<string, ChartPoint[]> {
  const [points, setPoints] = useState<Record<string, ChartPoint[]>>({});
  const pointsRef = useRef<Record<string, ChartPoint[]>>({});
  const visible = useRef(new Set<string>());
  /** When each symbol may be requested again; absent means now. */
  const nextAt = useRef(new Map<string, number>());

  // Track which opted-in rows are on screen (with a margin, so scrolling is ahead).
  // Track intersecting DOM elements instead of bare symbol strings so responsive
  // dual-DOM rows (desktop + mobile) never evict a symbol while its other element is visible.
  useEffect(() => {
    const root = container.current;
    if (!enabled || !root) return;
    visible.current.clear();
    const visibleEls = new Set<Element>();
    const syncVisible = () => {
      const next = new Set<string>();
      for (const el of visibleEls) {
        const symbol = (el as HTMLElement).dataset.sparkSymbol;
        if (symbol) next.add(symbol);
      }
      visible.current = next;
    };
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) visibleEls.add(entry.target);
          else visibleEls.delete(entry.target);
        }
        syncVisible();
      },
      { rootMargin: "240px 0px" },
    );
    root
      .querySelectorAll<HTMLElement>("[data-spark-symbol]")
      .forEach((el) => observer.observe(el));
    return () => {
      observer.disconnect();
      visibleEls.clear();
      visible.current.clear();
    };
  }, [container, enabled, rowsKey]);

  // Load the visible ones a few at a time.
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let inFlight = false;
    let pausedUntil = 0;
    const timer = window.setInterval(async () => {
      const now = Date.now();
      if (
        cancelled ||
        inFlight ||
        now < pausedUntil ||
        document.visibilityState !== "visible"
      ) {
        return;
      }
      const due = [...visible.current]
        .filter((s) => now >= (nextAt.current.get(s) ?? 0))
        .slice(0, BATCH);
      if (due.length === 0) return;
      inFlight = true;
      // Hold these back while the request runs, so the next tick doesn't repeat them.
      for (const s of due) nextAt.current.set(s, now + STALE_MS);
      try {
        const res = await usageCall<SparklinesResponse>("markets_sparklines", {
          symbols: due,
        });
        if (cancelled) return;
        const doneAt = Date.now();
        const items = res.items ?? {};
        const nextPause = scheduleSparklineRetries(
          due,
          items,
          res.attempted,
          res.fetched,
          nextAt.current,
          doneAt,
          {
            staleMs: STALE_MS,
            missingRetryMs: MISSING_RETRY_MS,
            backoffMs: BACKOFF_MS,
          },
        );
        if (nextPause != null) pausedUntil = nextPause;
        if (Object.keys(items).length > 0) {
          const { next, dropped } = mergeSparklinePoints(
            pointsRef.current,
            items,
            visible.current,
          );
          pointsRef.current = next;
          for (const s of dropped) nextAt.current.delete(s);
          setPoints(next);
        }
      } catch {
        if (cancelled) return;
        const failAt = Date.now();
        for (const s of due) nextAt.current.delete(s);
        pausedUntil = failAt + BACKOFF_MS;
      } finally {
        inFlight = false;
      }
    }, INTERVAL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [enabled]);

  return points;
}
