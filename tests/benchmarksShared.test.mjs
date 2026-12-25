import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const source = await readFile(
  new URL("../src/benchmarks/benchmarksShared.ts", import.meta.url),
  "utf8",
);
const code = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.ESNext,
    target: ts.ScriptTarget.ES2022,
  },
}).outputText;

const {
  blendedPrice1m,
  computeParetoFrontier,
  normalizeModelSlug,
  baseModelSlug,
  matchLocalUsage,
  parseModelVariant,
  groupModelFamilies,
  toggleMultiSelection,
  matchesMultiCreators,
  matchesMultiTiers,
  pickRepresentativeVariant,
  findBestCompareModelIds,
} = await import(
  "data:text/javascript;base64," + Buffer.from(code).toString("base64")
);

test("blendedPrice1m uses 3:1 input/output weighting with fallbacks", () => {
  assert.equal(blendedPrice1m({ priceInput1m: 4, priceOutput1m: 20 }), 8);
  assert.equal(blendedPrice1m({ priceInput1m: 2, priceOutput1m: null }), 2);
  assert.equal(blendedPrice1m({ priceInput1m: null, priceOutput1m: 12 }), 12);
  assert.equal(
    blendedPrice1m({ priceInput1m: null, priceOutput1m: null }),
    null,
  );
});

test("computeParetoFrontier finds non-dominated models for price and speed", () => {
  const pts = [
    { id: "cheap-weak", x: 1, y: 30 },
    { id: "mid-dominated", x: 5, y: 28 },
    { id: "mid-good", x: 5, y: 50 },
    { id: "expensive-best", x: 20, y: 59 },
    { id: "expensive-worse", x: 25, y: 55 },
  ];
  assert.deepEqual(
    computeParetoFrontier(pts, "price").map((p) => p.id),
    ["cheap-weak", "mid-good", "expensive-best"],
  );

  const speedPts = [
    { id: "slow-smart", x: 40, y: 59 },
    { id: "mid-dominated", x: 80, y: 40 },
    { id: "fast-smart", x: 110, y: 55 },
    { id: "fastest-ok", x: 200, y: 42 },
  ];
  assert.deepEqual(
    computeParetoFrontier(speedPts, "speed").map((p) => p.id),
    ["slow-smart", "fast-smart", "fastest-ok"],
  );
});

test("normalizeModelSlug and matchLocalUsage correlate local model IDs cleanly", () => {
  assert.equal(
    normalizeModelSlug("anthropic/claude-opus-5-5-20260901[1m]"),
    "claude-opus-5-5",
  );
  assert.equal(baseModelSlug("claude-opus-5-5-max"), "claude-opus-5-5");

  const benchmarks = [
    {
      id: "bm-opus-low",
      name: "Claude Opus 5.5 (Low)",
      slug: "claude-opus-5-5-low",
      creatorName: "Anthropic",
      intelligenceIndex: 48.0,
    },
    {
      id: "bm-opus-max",
      name: "Claude Opus 5.5 (Max)",
      slug: "claude-opus-5-5-max",
      creatorName: "Anthropic",
      intelligenceIndex: 59.1,
    },
    {
      id: "bm-gemini",
      name: "Gemini 4 Carbon (Medium)",
      slug: "gemini-4-carbon",
      creatorName: "Google",
      intelligenceIndex: 58.3,
    },
  ];

  const localModels = [
    {
      model: "claude-opus-5-5-20261001",
      requestCount: 42,
      totalTokens: 120000,
      totalCost: "12.50",
      avgCostPerRequest: "0.30",
      successRate: 1,
      speedOutputTokens: 10000,
      speedGenerationMs: 100000,
      firstTokenMedianMs: 1800,
    },
    {
      model: "google/gemini-4-carbon",
      requestCount: 15,
      totalTokens: 50000,
      totalCost: "3.20",
      avgCostPerRequest: "0.21",
      successRate: 1,
    },
  ];

  const { matches: matched, unknownTier } = matchLocalUsage(
    benchmarks,
    localModels,
  );
  assert.equal(matched.size, 1);
  assert.equal(unknownTier.size, 1);
  const opus = unknownTier.get("anthropic::claude opus 5.5");
  assert.ok(
    opus,
    "usage without an effort is not assigned to one of the tiers",
  );
  assert.equal(opus.requests, 42);
  assert.equal(opus.totalCostUsd, 12.5);
  assert.equal(opus.localSpeedTps, 100);
  assert.equal(opus.localTtftS, 1.8);

  const gemini = matched.get("bm-gemini");
  assert.ok(gemini);
  assert.equal(gemini.requests, 15);
});

test("parseModelVariant and groupModelFamilies expose all effort tiers cleanly", () => {
  const maxFallback = parseModelVariant({
    name: "Claude Fable 5.2 (Max, Default Fallback)",
    creatorName: "Anthropic",
  });
  assert.equal(maxFallback.familyName, "Claude Fable 5.2");
  assert.equal(maxFallback.tierKey, "max");
  assert.equal(maxFallback.tierLabel, "Max");
  assert.equal(maxFallback.extraNote, "Default Fallback");

  const nonReasoningHigh = parseModelVariant({
    name: "Claude Opus 4.6 (Non-reasoning, High)",
    creatorName: "Anthropic",
  });
  assert.equal(nonReasoningHigh.familyName, "Claude Opus 4.6");
  assert.equal(nonReasoningHigh.tierKey, "non-reasoning");
  assert.equal(nonReasoningHigh.tierLabel, "Non-reasoning · High");

  const dated = parseModelVariant({
    name: "GPT-4o (Dec '24)",
    creatorName: "OpenAI",
  });
  assert.equal(dated.familyName, "GPT-4o (Dec '24)");
  assert.equal(dated.tierKey, "standard");

  const families = groupModelFamilies(
    [
      {
        id: "1",
        name: "Claude Opus 5 (Low)",
        slug: "claude-opus-5-low",
        creatorName: "Anthropic",
        intelligenceIndex: null,
      },
      {
        id: "2",
        name: "Claude Opus 5 (Max)",
        slug: "claude-opus-5-max",
        creatorName: "Anthropic",
        intelligenceIndex: 44.2,
      },
      {
        id: "3",
        name: "Claude Opus 5 (High)",
        slug: "claude-opus-5-high",
        creatorName: "Anthropic",
        intelligenceIndex: null,
      },
      {
        id: "4",
        name: "Claude Opus 5 (Medium)",
        slug: "claude-opus-5-medium",
        creatorName: "Anthropic",
        intelligenceIndex: null,
      },
    ],
    "intelligenceIndex",
  );
  assert.equal(families.length, 1);
  assert.equal(families[0].familyName, "Claude Opus 5");
  assert.equal(families[0].bestScore, 44.2);
  assert.deepEqual(
    families[0].variants.map((v) => v.parsed.tierKey),
    ["max", "high", "medium", "low"],
  );
});

test("multi-select helpers support toggling, multi-creator/tier filtering, and compare winners", () => {
  assert.deepEqual(toggleMultiSelection(["OpenAI"], "Anthropic"), [
    "OpenAI",
    "Anthropic",
  ]);
  assert.deepEqual(toggleMultiSelection(["OpenAI", "Anthropic"], "OpenAI"), [
    "Anthropic",
  ]);

  assert.equal(matchesMultiCreators("OpenAI", []), true);
  assert.equal(matchesMultiCreators("OpenAI", ["OpenAI", "DeepSeek"]), true);
  assert.equal(matchesMultiCreators("Google", ["OpenAI", "DeepSeek"]), false);

  assert.equal(matchesMultiTiers("high", []), true);
  assert.equal(matchesMultiTiers("high", ["max", "high"]), true);
  assert.equal(matchesMultiTiers("low", ["max", "high"]), false);

  const [family] = groupModelFamilies(
    [
      {
        id: "m-max",
        name: "Model X (Max)",
        slug: "model-x-max",
        creatorName: "OpenAI",
        intelligenceIndex: 72.0,
        priceInput1m: 15,
        priceOutput1m: 60,
      },
      {
        id: "m-high",
        name: "Model X (High)",
        slug: "model-x-high",
        creatorName: "OpenAI",
        intelligenceIndex: 68.5,
        priceInput1m: 5,
        priceOutput1m: 20,
      },
      {
        id: "m-low",
        name: "Model X (Low)",
        slug: "model-x-low",
        creatorName: "OpenAI",
        intelligenceIndex: 61.0,
        priceInput1m: 1,
        priceOutput1m: 4,
      },
    ],
    "intelligenceIndex",
  );

  // When both "high" and "low" are selected, representative prefers the higher-scoring matching tier ("high")
  const rep = pickRepresentativeVariant(family, ["low", "high"], true);
  assert.equal(rep.model.id, "m-high");

  const models = family.variants.map((v) => v.model);
  assert.deepEqual(
    [...findBestCompareModelIds(models, (m) => m.intelligenceIndex, "max")],
    ["m-max"],
  );
  assert.deepEqual(
    [...findBestCompareModelIds(models, (m) => blendedPrice1m(m), "min")],
    ["m-low"],
  );
  // Fewer than 2 valid values yields no winner highlight
  assert.equal(
    findBestCompareModelIds([models[0]], (m) => m.intelligenceIndex, "max")
      .size,
    0,
  );
  // Unanimous tie across all valid values yields no winner highlight
  assert.equal(findBestCompareModelIds(models, () => 10, "min").size, 0);
  // Partial tie (2 of 3 tied for best) highlights the tied winners
  assert.deepEqual(
    [
      ...findBestCompareModelIds(
        models,
        (m) => (m.id === "m-low" ? 5 : 10),
        "max",
      ),
    ],
    ["m-max", "m-high"],
  );
});

test("matchLocalUsage matches local reasoningEffort to exact benchmark tier variants", () => {
  const benchmarks = [
    {
      id: "astra-high",
      name: "GPT-6.2 Astra (High)",
      slug: "gpt-6.2-astra-high",
      creatorName: "OpenAI",
      intelligenceIndex: 74.0,
    },
    {
      id: "astra-med",
      name: "GPT-6.2 Astra (Medium)",
      slug: "gpt-6.2-astra-medium",
      creatorName: "OpenAI",
      intelligenceIndex: 71.0,
    },
    {
      id: "opus-max",
      name: "Claude Opus 5.5 (Max)",
      slug: "claude-opus-5-5-max",
      creatorName: "Anthropic",
      intelligenceIndex: 69.0,
    },
  ];
  const { matches: matched } = matchLocalUsage(benchmarks, [
    {
      model: "gpt-6.2-astra",
      reasoningEffort: "high",
      requestCount: 12,
      totalTokens: 50000,
      totalCost: "3.20",
      avgCostPerRequest: "0.26",
      successRate: 100,
    },
    {
      model: "gpt-6.2-astra",
      reasoningEffort: "medium",
      requestCount: 8,
      totalTokens: 20000,
      totalCost: "1.10",
      avgCostPerRequest: "0.14",
      successRate: 100,
    },
    {
      model: "claude-opus-5-5",
      reasoningEffort: null,
      requestCount: 5,
      totalTokens: 12000,
      totalCost: "0.90",
      avgCostPerRequest: "0.18",
      successRate: 100,
    },
  ]);

  assert.equal(matched.get("astra-high")?.requests, 12);
  assert.deepEqual(matched.get("astra-high")?.matchedLocalNames, [
    "gpt-6.2-astra (high)",
  ]);
  assert.equal(matched.get("astra-med")?.requests, 8);
  assert.deepEqual(matched.get("astra-med")?.matchedLocalNames, [
    "gpt-6.2-astra (medium)",
  ]);
  assert.equal(matched.get("opus-max")?.requests, 5);
});

test("matchLocalUsage keeps usage without an effort apart from the tiers", () => {
  const tier = (id, name, slug, intelligenceIndex) => ({
    id,
    name,
    slug,
    creatorName: "OpenAI",
    intelligenceIndex,
  });
  const usage = (model, requestCount, reasoningEffort) => ({
    model,
    reasoningEffort,
    requestCount,
    totalTokens: requestCount * 10,
    totalCost: "1",
  });
  const { matches, unknownTier } = matchLocalUsage(
    [
      tier("max", "GPT-6.2 Astra (Max)", "gpt-6-2-astra-max", 74),
      tier("low", "GPT-6.2 Astra (Low)", "gpt-6-2-astra", 60),
      tier("single", "GPT-5", "gpt-5", 50),
    ],
    [
      usage("gpt-6.2-astra", 100, null),
      usage("openai/gpt-6.2-astra", 5, null),
      usage("gpt-6.2-astra", 7, "low"),
      usage("gpt-6.2-astra-max", 3, null),
      usage("gpt-5", 9, null),
    ],
  );
  assert.equal(matches.get("max").requests, 3, "tier named in the model ID");
  assert.equal(matches.get("low").requests, 7);
  assert.equal(matches.get("single").requests, 9, "only one tier exists");
  assert.equal(unknownTier.size, 1);
  assert.equal(unknownTier.get("openai::gpt-6.2 astra").requests, 105);
});

test("matchLocalUsage does not conflate distinct model tiers and weights measured speed accurately", () => {
  const benchmarks = [
    {
      id: "o3-base",
      name: "o3",
      slug: "o3",
      creatorName: "OpenAI",
      intelligenceIndex: 70,
    },
    {
      id: "gpt-5-base",
      name: "GPT-5",
      slug: "gpt-5",
      creatorName: "OpenAI",
      intelligenceIndex: 75,
    },
  ];
  const { matches: matched } = matchLocalUsage(benchmarks, [
    {
      model: "o3-mini",
      requestCount: 10,
      totalTokens: 10000,
      totalCost: "0.50",
      avgCostPerRequest: "0.05",
      successRate: 100,
    },
    {
      model: "gpt-5-mini",
      requestCount: 10,
      totalTokens: 10000,
      totalCost: "0.50",
      avgCostPerRequest: "0.05",
      successRate: 100,
    },
    // First bucket has 100 requests without speed measurements
    {
      model: "gpt-5",
      reasoningEffort: "high",
      requestCount: 100,
      totalTokens: 100000,
      totalCost: "5.00",
      avgCostPerRequest: "0.05",
      successRate: 100,
    },
    // Second bucket has 10 measured requests at 100 tok/s (exact)
    {
      model: "gpt-5",
      reasoningEffort: "medium",
      requestCount: 10,
      totalTokens: 10000,
      totalCost: "1.00",
      avgCostPerRequest: "0.10",
      successRate: 100,
      speedOutputTokens: 10000,
      speedGenerationMs: 100000,
    },
    // Third bucket has 10 estimated requests at 60 tok/s (estimated)
    {
      model: "gpt-5",
      reasoningEffort: "low",
      requestCount: 10,
      totalTokens: 10000,
      totalCost: "1.00",
      avgCostPerRequest: "0.10",
      successRate: 100,
      estSpeedOutputTokens: 6000,
      estSpeedDurationMs: 100000,
    },
  ]);

  assert.equal(matched.has("o3-base"), false);
  const g5 = matched.get("gpt-5-base");
  assert.ok(g5);
  assert.equal(g5.requests, 120);
  // Weighted over the 10 + 10 = 20 measured requests -> 80 tok/s (not diluted by 100 unmeasured)
  assert.ok(Math.abs(g5.localSpeedTps - 80) < 0.01);
  // Estimated flag stays true because one contributing bucket was estimated
  assert.equal(g5.localSpeedEstimated, true);
});
