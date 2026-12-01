import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";
const source = await readFile(
  new URL("../src/markets/sparklineCache.ts", import.meta.url),
  "utf8",
);
const code = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.ESNext,
    target: ts.ScriptTarget.ES2022,
  },
}).outputText;
const { mergeSparklinePoints, scheduleSparklineRetries } = await import(
  "data:text/javascript;base64," + Buffer.from(code).toString("base64")
);

test("merging keeps everything under the cap and moves updates to the end", () => {
  const { next, dropped } = mergeSparklinePoints(
    { A: [1], B: [2] },
    { A: [9] },
    new Set(),
    5,
  );
  assert.deepEqual(Object.keys(next), ["B", "A"]);
  assert.deepEqual(next.A, [9]);
  assert.deepEqual(dropped, []);
});

test("over the cap the oldest off-screen symbols are dropped first", () => {
  const { next, dropped } = mergeSparklinePoints(
    { A: [1], B: [2], C: [3] },
    { D: [4], E: [5] },
    new Set(["A"]),
    3,
  );
  assert.deepEqual(dropped, ["B", "C"]);
  assert.deepEqual(Object.keys(next), ["A", "D", "E"]);
});

test("visible and fresh symbols are kept even past the cap", () => {
  const { next, dropped } = mergeSparklinePoints(
    { A: [1] },
    { B: [2], C: [3] },
    new Set(["A"]),
    1,
  );
  assert.deepEqual(dropped, []);
  assert.equal(Object.keys(next).length, 3);
});

test("partial cache hit plus refused fetch keeps stale cooldown on returned symbols", () => {
  const nextAt = new Map([
    ["CACHED", 100],
    ["REFUSED", 100],
  ]);
  const pause = scheduleSparklineRetries(
    ["CACHED", "REFUSED"],
    { CACHED: [1, 2] },
    1,
    0,
    nextAt,
    10_000,
    { staleMs: 300_000, missingRetryMs: 60_000, backoffMs: 30_000 },
  );
  assert.equal(pause, 40_000);
  assert.equal(nextAt.get("CACHED"), 310_000);
  assert.equal(nextAt.has("REFUSED"), false);
});

test("non-refused missing symbols retry after missingRetryMs", () => {
  const nextAt = new Map();
  const pause = scheduleSparklineRetries(
    ["HIT", "EMPTY"],
    { HIT: [1] },
    1,
    1,
    nextAt,
    20_000,
    { staleMs: 300_000, missingRetryMs: 60_000, backoffMs: 30_000 },
  );
  assert.equal(pause, null);
  assert.equal(nextAt.get("HIT"), 320_000);
  assert.equal(nextAt.get("EMPTY"), 80_000);
});
