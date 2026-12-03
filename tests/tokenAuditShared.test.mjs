import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const source = await readFile(
  new URL("../src/insights/tokenAuditShared.ts", import.meta.url),
  "utf8",
);
const code = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.ESNext,
    target: ts.ScriptTarget.ES2022,
  },
}).outputText;
const {
  fmtAuditTokens,
  fmtAuditBytes,
  auditScoreMeta,
  auditIssueCounts,
  formatScoreSummary,
  largeToolHint,
  estimateRotationSavingsPct,
  CONTEXT_HYGIENE_RULES,
} = await import(
  "data:text/javascript;base64," + Buffer.from(code).toString("base64")
);

test("fmtAuditTokens and fmtAuditBytes scale across units cleanly", () => {
  assert.equal(fmtAuditTokens(12_700_000_000), "12.70B");
  assert.equal(fmtAuditTokens(45_600_000), "45.6M");
  assert.equal(fmtAuditTokens(193_400), "193.4k");
  assert.equal(fmtAuditTokens(850), "850");

  assert.equal(fmtAuditBytes(1_340_000_000), "1.34 GB");
  assert.equal(fmtAuditBytes(5_130_000), "5.1 MB");
  assert.equal(fmtAuditBytes(39_100), "39.1 KB");
  assert.equal(fmtAuditBytes(512), "512 B");
});

test("auditScoreMeta, issueCounts, and rotation savings classify bloat thresholds", () => {
  assert.deepEqual(auditScoreMeta(42), {
    tone: "critical",
    label: "高膨胀风险",
  });
  assert.deepEqual(auditScoreMeta(74), {
    tone: "warning",
    label: "存在优化空间",
  });
  assert.deepEqual(auditScoreMeta(94), { tone: "ok", label: "上下文健康" });

  assert.deepEqual(
    auditIssueCounts([
      { id: "a", status: "critical", metricValue: "", summary: "" },
      { id: "b", status: "warning", metricValue: "", summary: "" },
      { id: "c", status: "ok", metricValue: "", summary: "" },
      { id: "d", status: "ok", metricValue: "", summary: "" },
    ]),
    { critical: 1, warning: 1, ok: 2 },
  );

  assert.equal(estimateRotationSavingsPct(80_000), 0);
  assert.equal(estimateRotationSavingsPct(250_000), 70);
  assert.equal(
    formatScoreSummary({
      healthScore: 54,
      checks: [],
      scoreBreakdown: [
        { id: "avg_context", label: "单轮上下文 ≥180k", points: 28 },
        { id: "immortal_sessions", label: "4 个不朽会话", points: 18 },
      ],
    }),
    "单轮上下文 ≥180k -28 · 4 个不朽会话 -18",
  );
  assert.equal(
    formatScoreSummary({ healthScore: 100, checks: [], scoreBreakdown: [] }),
    "4 项核心基线全部达标，无膨胀扣分",
  );
  assert.match(largeToolHint("Bash"), /tail -n 80/);
  assert.match(largeToolHint("Read"), /行号/);
  assert.ok(CONTEXT_HYGIENE_RULES.zh.includes("100k"));
  assert.ok(CONTEXT_HYGIENE_RULES.en.includes("No immortal threads"));
});
