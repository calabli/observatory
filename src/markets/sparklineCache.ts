/** Keep points for at most this many symbols; the oldest off-screen ones go first. */
export const MAX_CACHED = 300;

/**
 * Merges fresh points into the cache, moving updated symbols to the end so the
 * oldest entries come first, then drops the oldest symbols not in `keep` until at
 * most `max` remain. Returns the merged cache and the symbols it dropped.
 */
export function mergeSparklinePoints<T>(
  prev: Record<string, T>,
  items: Record<string, T>,
  keep: ReadonlySet<string>,
  max = MAX_CACHED,
): { next: Record<string, T>; dropped: string[] } {
  const next: Record<string, T> = {};
  for (const [k, v] of Object.entries(prev)) if (!(k in items)) next[k] = v;
  Object.assign(next, items);
  const dropped: string[] = [];
  let excess = Object.keys(next).length - max;
  for (const k of Object.keys(next)) {
    if (excess <= 0) break;
    if (keep.has(k) || k in items) continue;
    delete next[k];
    dropped.push(k);
    excess--;
  }
  return { next, dropped };
}

/**
 * Updates per-symbol retry timestamps after one `markets_sparklines` round completes.
 * Symbols that returned points always keep their full `staleMs` cooldown even when
 * remaining uncached symbols in the same batch were refused by upstream sources.
 * Returns the next `pausedUntil` timestamp when upstream refused the round, or `null`.
 */
export function scheduleSparklineRetries(
  due: readonly string[],
  items: Readonly<Record<string, unknown>>,
  attempted: number,
  fetched: number,
  nextAt: Map<string, number>,
  doneAt: number,
  opts: { staleMs: number; missingRetryMs: number; backoffMs: number },
): number | null {
  const refused = attempted > 0 && fetched === 0;
  for (const s of due) {
    if (s in items) {
      nextAt.set(s, doneAt + opts.staleMs);
    } else if (refused) {
      nextAt.delete(s);
    } else {
      nextAt.set(s, doneAt + opts.missingRetryMs);
    }
  }
  return refused ? doneAt + opts.backoffMs : null;
}
