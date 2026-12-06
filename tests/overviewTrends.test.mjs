import test from "node:test";
import assert from "node:assert/strict";
import {
  buildOverviewBars,
  downsampleSeries,
  pickAxisLabels,
} from "../src/overview/overviewTrends.ts";

const makeDay = (date, tokens, requestCount = 1) => ({
  date,
  requestCount,
  totalCost: "1",
  totalTokens: tokens,
  totalInputTokens: tokens,
  totalOutputTokens: 0,
  totalCacheCreationTokens: 0,
  totalCacheReadTokens: 0,
});

test("buildOverviewBars keeps short ranges 1:1 with MM-DD titles", () => {
  const result = buildOverviewBars([
    {
      date: "2026-12-01",
      requestCount: 1,
      totalCost: "1",
      totalTokens: 30,
      totalInputTokens: 10,
      totalOutputTokens: 20,
      totalCacheReadTokens: 800,
      totalCacheCreationTokens: 100,
    },
  ]);
  assert.equal(result.bucketed, false);
  assert.equal(result.totalRequests, 1);
  assert.equal(result.bars.length, 1);
  assert.equal(result.bars[0].label, "12-01");
  assert.equal(result.bars[0].title, "12-01 · 930");
});

test("buildOverviewBars buckets long all-time history while preserving totals", () => {
  const start = new Date(Date.UTC(2025, 10, 1));
  const days = Array.from({ length: 90 }, (_, idx) => {
    const d = new Date(start.getTime() + idx * 86_400_000);
    return makeDay(d.toISOString().slice(0, 10), 1000, 2);
  });
  const result = buildOverviewBars(days, 30);
  assert.equal(result.bucketed, true);
  assert.equal(result.bars.length, 30);
  assert.equal(result.totalRequests, 180);
  assert.equal(
    result.bars.reduce((sum, b) => sum + b.tokens, 0),
    90_000,
  );
  // Spans 2025 -> 2026 so labels include the year.
  assert.match(result.bars[0].label, /^2025-/);
  assert.match(result.bars[0].title, /~/);
});

test("downsampleSeries preserves total sum and caps bucket count", () => {
  const values = Array.from({ length: 120 }, () => 5);
  const sampled = downsampleSeries(values, 24);
  assert.equal(sampled.length, 24);
  assert.equal(
    sampled.reduce((a, b) => a + b, 0),
    600,
  );
});

test("pickAxisLabels keeps <=10 labels verbatim and thins longer series", () => {
  const short = ["12-01", "12-02", "12-03"];
  assert.deepEqual(pickAxisLabels(short), { items: short, sparse: false });

  const long = Array.from(
    { length: 30 },
    (_, i) => `11-${String(i + 1).padStart(2, "0")}`,
  );
  const picked = pickAxisLabels(long, 6);
  assert.equal(picked.sparse, true);
  assert.equal(picked.items.length, 6);
  assert.equal(picked.items[0], "11-01");
  assert.equal(picked.items[picked.items.length - 1], "11-30");
});
