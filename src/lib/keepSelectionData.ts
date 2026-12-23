/**
 * `placeholderData` for a query whose key contains `selection`: the previous result stays on
 * screen while the same selection is refetched under a new key (paging, a sliding window), but
 * never appears under the label of another app, device, range or plan.
 */
export const keepSelectionData =
  (selection: string) =>
  <T>(
    previous: T | undefined,
    previousQuery?: { queryKey: readonly unknown[] },
  ): T | undefined =>
    previousQuery?.queryKey.includes(selection) ? previous : undefined;
