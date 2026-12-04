import { useCallback, useEffect, useRef } from "react";
import { useQueryClient, type QueryKey } from "@tanstack/react-query";
import { IS_ANDROID } from "../mobile";

/**
 * In the desktop app the shell sends `usage-data-changed` as soon as the engine
 * writes usage data (at most once a second), so pages refresh at once and
 * polling is only a fallback. The browser preview has no such signal and polls.
 */
export const USAGE_PUSHED =
  typeof window !== "undefined" && !!window.__TAURI_INTERNALS__ && !IS_ANDROID;

/** How often to read the engine's cheap write revision, which pages use to refetch. */
export function scanRevisionInterval(): number | false {
  if (document.visibilityState !== "visible") return false;
  return USAGE_PUSHED ? 30_000 : 2_000;
}

/** Usage figures that refetch when new data arrives (the top bar handles its own). */
const REFRESHED_ON_CHANGE: readonly QueryKey[] = [
  // Pages watch this revision and invalidate their own figures when it moves.
  ["usage", "scan-revision"],
  ["usage", "overview"],
  ["usage", "overview-week"],
  ["usage", "overview-all"],
  ["usage", "overview-models"],
  ["tray", "dashboard"],
];

const alwaysRefetch = () => true;

/** Let in-flight reads finish and coalesce writes during them into one follow-up read. */
export function useUsageRefresh(
  queryKeys: readonly QueryKey[],
  canRefetch = alwaysRefetch,
) {
  const qc = useQueryClient();
  const refreshes = useRef(new Map<QueryKey, boolean>());
  useEffect(() => {
    const active = new Map<QueryKey, boolean>();
    refreshes.current = active;
    return () => {
      active.clear();
    };
  }, []);

  return useCallback(() => {
    const active = refreshes.current;
    for (const queryKey of queryKeys) {
      if (active.has(queryKey)) {
        active.set(queryKey, true);
        continue;
      }
      void (async () => {
        try {
          let needsFollowUp: boolean;
          do {
            const refetchType = canRefetch() ? "active" : "none";
            // A mount or poll may already have started a read before the first event.
            const wasFetching =
              refetchType === "active" &&
              qc.isFetching({ queryKey, type: "active" }) > 0;
            active.set(queryKey, false);
            await qc.invalidateQueries(
              { queryKey, refetchType },
              { cancelRefetch: false },
            );
            needsFollowUp =
              active.has(queryKey) && (wasFetching || active.get(queryKey) === true);
          } while (needsFollowUp);
        } finally {
          active.delete(queryKey);
        }
      })();
    }
  }, [canRefetch, qc, queryKeys]);
}

/** Listens once per window for the shell's change signal. */
export function useUsageDataEvents(refresh: () => void) {
  useEffect(() => {
    if (!USAGE_PUSHED) return;
    let active = true;
    let unlisten: (() => void) | null = null;
    void import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen("usage-data-changed", () => {
          if (active) refresh();
        }),
      )
      .then((fn) => {
        if (active) unlisten = fn;
        else fn();
      })
      .catch(() => {});
    return () => {
      active = false;
      unlisten?.();
    };
  }, [refresh]);
}

export function UsageDataEvents() {
  useUsageDataEvents(useUsageRefresh(REFRESHED_ON_CHANGE));
  return null;
}
