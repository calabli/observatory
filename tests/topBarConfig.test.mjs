import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_TOP_BAR_CONFIG,
  normalizeTopBarConfig,
  nextTopBarRange,
  shouldShowTopBarModule,
  computeSpeedTokensPerSec,
  appBarColor,
  formatAgo,
  formatShortCountdown,
  hourlyCost,
  projectTodayCost,
  shortModelName,
} from "../src/topbar/topBarConfig.ts";

test("normalizeTopBarConfig falls back cleanly on invalid or partial input", () => {
  const normalized = normalizeTopBarConfig({
    enabled: true,
    mode: "unknown",
    material: "neon",
    density: "giant",
    scope: "remote",
    range: "all-time",
    displayMode: "projector",
    monitorId: "Studio@5120x2880@3024,0",
    dragOffsetX: 9999,
    modules: { cost: false, menubarText: true },
  });
  assert.equal(normalized.enabled, true);
  assert.equal(normalized.mode, "floating");
  assert.equal(normalized.material, "oled");
  assert.equal(normalized.density, "standard");
  assert.equal(normalized.scope, "all");
  assert.equal(normalized.range, "today");
  assert.equal(normalized.displayMode, "primary");
  assert.equal(normalized.monitorId, "Studio@5120x2880@3024,0");
  assert.equal(normalized.dragOffsetX, 2000);
  assert.equal(normalized.modules.cost, false);
  assert.equal(normalized.modules.tokens, true);
  assert.equal(normalized.modules.menubarText, true);

  const multiAll = normalizeTopBarConfig({ displayMode: "all" });
  assert.equal(multiAll.displayMode, "all");
  const multiActive = normalizeTopBarConfig({ displayMode: "active" });
  assert.equal(multiActive.displayMode, "active");
  const multiSpecific = normalizeTopBarConfig({
    displayMode: "specific",
    monitorId: "Display-2",
    topPosition: "below-menubar",
  });
  assert.equal(multiSpecific.displayMode, "specific");
  assert.equal(multiSpecific.monitorId, "Display-2");
  assert.equal(multiSpecific.topPosition, "below-menubar");
  assert.equal(
    normalizeTopBarConfig({ topPosition: "bottom" }).topPosition,
    "below-menubar",
  );
  assert.equal(normalizeTopBarConfig({}).autoHide, false);
  assert.equal(normalizeTopBarConfig({ autoHide: true }).autoHide, true);
  assert.equal(normalizeTopBarConfig({ autoHide: "yes" }).autoHide, false);
});

test("compact density keeps only core metrics while standard and full honor all module flags", () => {
  const compact = normalizeTopBarConfig({
    ...DEFAULT_TOP_BAR_CONFIG,
    density: "compact",
    modules: {
      ...DEFAULT_TOP_BAR_CONFIG.modules,
      quota: true,
      speed: true,
    },
  });
  assert.equal(shouldShowTopBarModule(compact, "cost"), true);
  assert.equal(shouldShowTopBarModule(compact, "tokens"), true);
  assert.equal(shouldShowTopBarModule(compact, "wave"), true);
  assert.equal(shouldShowTopBarModule(compact, "apps"), false);
  assert.equal(shouldShowTopBarModule(compact, "cache"), false);
  assert.equal(shouldShowTopBarModule(compact, "quota"), false);

  const standard = { ...compact, density: "standard" };
  assert.equal(shouldShowTopBarModule(standard, "apps"), true);
  assert.equal(shouldShowTopBarModule(standard, "quota"), true);
  assert.equal(shouldShowTopBarModule(standard, "speed"), true);
});

test("nextTopBarRange cycles through all four presets", () => {
  assert.equal(nextTopBarRange("today"), "7d");
  assert.equal(nextTopBarRange("7d"), "30d");
  assert.equal(nextTopBarRange("30d"), "cycle");
  assert.equal(nextTopBarRange("cycle"), "today");
});

test("computeSpeedTokensPerSec prefers exact proxy speed over session estimates", () => {
  assert.deepEqual(
    computeSpeedTokensPerSec({
      speedOutputTokens: 500,
      speedGenerationMs: 5000,
      estSpeedOutputTokens: 400,
      estSpeedDurationMs: 8000,
    }),
    { value: 100, estimated: false },
  );
  assert.deepEqual(
    computeSpeedTokensPerSec({
      speedOutputTokens: 0,
      speedGenerationMs: 0,
      estSpeedOutputTokens: 400,
      estSpeedDurationMs: 8000,
    }),
    { value: 50, estimated: true },
  );
  assert.equal(
    computeSpeedTokensPerSec({
      speedOutputTokens: 0,
      speedGenerationMs: 0,
      estSpeedOutputTokens: 0,
      estSpeedDurationMs: 0,
    }),
    null,
  );
  assert.ok(appBarColor("claude").startsWith("#"));
  assert.ok(appBarColor("custom-tool-xyz").startsWith("#"));
});

test("live helpers format the hourly spend, projection, age, countdown and model", () => {
  assert.equal(hourlyCost(null), null);
  assert.equal(
    hourlyCost({
      lastHour: { totalCost: "4.2", totalRequests: 3 },
      latest: null,
      now: 0,
    }),
    4.2,
  );

  const noon = new Date();
  noon.setHours(12, 0, 0, 0);
  assert.equal(projectTodayCost(10, noon.getTime()), 20);
  const early = new Date();
  early.setHours(0, 30, 0, 0);
  assert.equal(projectTodayCost(10, early.getTime()), null);
  assert.equal(projectTodayCost(0, noon.getTime()), null);

  assert.equal(formatAgo(10), "刚刚");
  assert.equal(formatAgo(300), "5 分钟前");
  assert.equal(formatAgo(3 * 3600), "3 小时前");
  assert.equal(formatAgo(50 * 3600), "2 天前");

  assert.equal(formatShortCountdown(0), "即将重置");
  assert.equal(formatShortCountdown(12 * 60_000), "12分");
  assert.equal(formatShortCountdown((4 * 60 + 5) * 60_000), "4时05分");
  assert.equal(formatShortCountdown((2 * 1440 + 3 * 60) * 60_000), "2天3时");

  assert.equal(shortModelName("claude-opus-4-7"), "opus-4-7");
  assert.equal(shortModelName("openai/gpt-5-codex"), "gpt-5-codex");
  assert.equal(
    shortModelName("a-very-long-model-name-indeed", 10),
    "a-very-lo…",
  );
});

test("pace and live modules are on by default and honour saved choices", () => {
  assert.equal(normalizeTopBarConfig({}).modules.pace, true);
  assert.equal(normalizeTopBarConfig({}).modules.live, true);
  const off = normalizeTopBarConfig({ modules: { pace: false, live: false } });
  assert.equal(off.modules.pace, false);
  assert.equal(off.modules.live, false);
});
