import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";

/**
 * In the desktop app the shell sends `usage-data-changed` as soon as the engine
 * writes usage data (at most once a second), so pages refresh at once and
 * polling is only a fallback. The browser preview has no such signal and polls.
 */
export const USAGE_PUSHED =
  typeof window !== "undefined" && !!window.__TAURI_INTERNALS__;

/** How often to read the engine's cheap write revision, which pages use to refetch. */
export function scanRevisionInterval(): number | false {
  if (document.visibilityState !== "visible") return false;
  return USAGE_PUSHED ? 30_000 : 2_000;
}

/** Usage figures that refetch when new data arrives (the top bar handles its own). */
const REFRESHED_ON_CHANGE: readonly (readonly string[])[] = [
  // Pages watch this revision and invalidate their own figures when it moves.
  ["usage", "scan-revision"],
  ["usage", "overview"],
  ["usage", "overview-week"],
  ["usage", "overview-all"],
  ["tray", "dashboard"],
];

/** Listens once per window for the shell's change signal. */
export function useUsageDataEvents() {
  const qc = useQueryClient();
  useEffect(() => {
    if (!USAGE_PUSHED) return;
    let active = true;
    let unlisten: (() => void) | null = null;
    void import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen("usage-data-changed", () => {
          if (!active) return;
          for (const queryKey of REFRESHED_ON_CHANGE) {
            void qc.invalidateQueries({ queryKey: [...queryKey], exact: false });
          }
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
  }, [qc]);
}

export function UsageDataEvents() {
  useUsageDataEvents();
  return null;
}
