import assert from "node:assert/strict";
import test from "node:test";
import {
  OTHER_MODELS_ID,
  aggregateEffortTotals,
  buildModelSeries,
  buildStackedModelSeries,
  extractTokenParts,
  groupEffortsByModel,
  modelCacheHitRate,
} from "../src/usage/modelUsageShared.ts";

test("modelCacheHitRate uses fresh input + cache write + cache read as denominator", () => {
  const parts = extractTokenParts({
    inputTokens: 100,
    outputTokens: 500,
    cacheCreationTokens: 100,
    cacheReadTokens: 800,
  });
  assert.equal(modelCacheHitRate(parts), 80);
  assert.equal(
    modelCacheHitRate(extractTokenParts({ outputTokens: 200 })),
    null,
  );
});

test("buildModelSeries assigns top colors and folds remaining into other", () => {
  const models = [
    { model: "m1", totalCost: "50", totalTokens: 500, requestCount: 10 },
    { model: "m2", totalCost: "30", totalTokens: 300, requestCount: 6 },
    { model: "m3", totalCost: "15", totalTokens: 150, requestCount: 3 },
    { model: "m4", totalCost: "5", totalTokens: 50, requestCount: 1 },
  ];
  const { series, colorByModel, total } = buildModelSeries(
    models,
    "cost",
    (id) => id.toUpperCase(),
    2,
  );
  assert.equal(total, 100);
  assert.equal(series.length, 3);
  assert.equal(series[0].id, "m1");
  assert.equal(series[0].sharePct, 50);
  assert.equal(series[1].id, "m2");
  assert.equal(series[2].id, OTHER_MODELS_ID);
  assert.equal(series[2].value, 20);
  assert.equal(series[2].sharePct, 20);
  assert.ok(colorByModel.has("m1"));
  assert.ok(!colorByModel.has("m3"));
});

test("buildStackedModelSeries aggregates folded models and computes bucket shares", () => {
  const models = [
    { model: "opus", totalCost: "80", totalTokens: 800, requestCount: 8 },
    { model: "sonnet", totalCost: "20", totalTokens: 200, requestCount: 4 },
    { model: "haiku", totalCost: "10", totalTokens: 100, requestCount: 2 },
  ];
  const { series } = buildModelSeries(models, "cost", (id) => id, 1);
  const bars = buildStackedModelSeries(
    [
      {
        date: "2026-12-05T00:00:00+08:00",
        models: [
          { model: "opus", totalCost: "60", totalTokens: 600, requestCount: 6 },
          {
            model: "sonnet",
            totalCost: "30",
            totalTokens: 300,
            requestCount: 3,
          },
          {
            model: "haiku",
            totalCost: "10",
            totalTokens: 100,
            requestCount: 1,
          },
        ],
      },
    ],
    series,
    "cost",
  );
  assert.equal(bars.length, 1);
  assert.equal(bars[0].total, 100);
  assert.equal(bars[0].segments.length, 2);
  assert.equal(bars[0].segments[0].id, "opus");
  assert.equal(bars[0].segments[0].pct, 60);
  assert.equal(bars[0].segments[1].id, OTHER_MODELS_ID);
  assert.equal(bars[0].segments[1].value, 40);
  assert.equal(bars[0].segments[1].pct, 40);
});

test("aggregateEffortTotals rolls up reasoning efforts and computes high-tier share", () => {
  const efforts = [
    {
      model: "opus",
      reasoningEffort: "max",
      requestCount: 10,
      totalTokens: 500,
      totalCost: "60",
      avgCostPerRequest: "6",
      successRate: 100,
    },
    {
      model: "sonnet",
      reasoningEffort: "high",
      requestCount: 5,
      totalTokens: 200,
      totalCost: "20",
      avgCostPerRequest: "4",
      successRate: 100,
    },
    {
      model: "sonnet",
      reasoningEffort: "medium",
      requestCount: 5,
      totalTokens: 200,
      totalCost: "20",
      avgCostPerRequest: "4",
      successRate: 100,
    },
  ];
  const agg = aggregateEffortTotals(efforts, "cost");
  assert.equal(agg.hasRecordedEfforts, true);
  assert.equal(agg.totalValue, 100);
  assert.equal(agg.highTierSharePct, 80);
  assert.equal(agg.items[0].key, "max");
  assert.equal(agg.items[0].sharePct, 60);

  const grouped = groupEffortsByModel(efforts);
  assert.equal(grouped.get("sonnet")?.length, 2);
});

test("buildStackedModelSeries combines long ranges so the bars add up to the total", () => {
  const models = [
    { model: "opus", totalCost: "120", totalTokens: 120, requestCount: 120 },
  ];
  const { series, total } = buildModelSeries(models, "cost", (id) => id, 5);
  const day = (i) =>
    new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
  const buckets = Array.from({ length: 120 }, (_, i) => ({
    date: `${day(i)}T00:00:00+08:00`,
    models: [
      { model: "opus", totalCost: "1", totalTokens: 1, requestCount: 1 },
    ],
  }));
  const bars = buildStackedModelSeries(buckets, series, "cost");
  assert.equal(bars.length, 31);
  assert.equal(
    bars.reduce((sum, bar) => sum + bar.total, 0),
    total,
  );
  assert.equal(bars[0].title, "01/01 – 01/03");
  assert.ok(bars.at(-1).title.endsWith("04/30"));
});
