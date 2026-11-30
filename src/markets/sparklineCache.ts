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
