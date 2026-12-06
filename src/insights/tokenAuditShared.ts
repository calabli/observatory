export interface ModelBurnRow {
  model: string;
  turns: number;
  tokens: number;
}

export interface ToolAuditSummary {
  appType: string;
  sourceKind: "raw_logs" | "database" | string;
  filesScanned: number;
  totalTokens: number;
  turns: number;
  avgContextTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  uncachedInputTokens: number;
  outputTokens: number;
  largeToolCalls: number;
  largeToolBytes: number;
}

export interface SessionAuditRow {
  sessionId: string;
  appType: string;
  displayPath: string;
  projectLabel?: string | null;
  ageDays: number;
  fileBytes: number;
  turns: number;
  totalTokens: number;
  avgContextTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  uncachedInputTokens: number;
  outputTokens: number;
  largeToolCalls: number;
  largeToolBytes: number;
  immortal: boolean;
  canInspect?: boolean;
  models: ModelBurnRow[];
}

export interface LargeToolRow {
  appType: string;
  toolName: string;
  calls: number;
  bytes: number;
  estimatedTokens: number;
  avgBytes: number;
}

export interface MarkdownAuditRow {
  path: string;
  fileName: string;
  bytes: number;
  lines: number;
  maxLineBytes: number;
  estimatedTokens: number;
  severity: "critical" | "warning" | "ok" | string;
}

export interface AutomationMemoryRow {
  source: string;
  name: string;
  status: string;
  bytes: number;
  estimatedTokens: number;
  path: string;
  severity: "critical" | "warning" | "ok" | string;
}

export interface AuditCheckItem {
  id: string;
  status: "ok" | "warning" | "critical" | string;
  metricValue: string;
  summary: string;
}

export interface ScoreDeduction {
  id: string;
  label: string;
  points: number;
}

export interface TokenAuditReport {
  days: number;
  scannedAt: number;
  scanDurationMs: number;
  filesScanned: number;
  scanDirs: string[];
  healthScore: number;
  scoreBreakdown?: ScoreDeduction[];
  totalTokens: number;
  totalTurns: number;
  avgContextTokens: number;
  cacheHitRate: number;
  largeToolCalls: number;
  largeToolBytes: number;
  staticMarkdownBytes: number;
  automationMemoryBytes: number;
  tools: ToolAuditSummary[];
  topSessions: SessionAuditRow[];
  largeTools: LargeToolRow[];
  markdownFiles: MarkdownAuditRow[];
  automations: AutomationMemoryRow[];
  checks: AuditCheckItem[];
}

export const AUDIT_DAY_OPTIONS = [3, 7, 14, 30, 0] as const;

export function fmtAuditTokens(n: number): string {
  if (n >= 1e9) return (n / 1e9).toFixed(2) + "B";
  if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "k";
  return String(Math.round(n));
}

export function fmtAuditBytes(bytes: number): string {
  if (bytes >= 1e9) return (bytes / 1e9).toFixed(2) + " GB";
  if (bytes >= 1e6) return (bytes / 1e6).toFixed(1) + " MB";
  if (bytes >= 1e3) return (bytes / 1e3).toFixed(1) + " KB";
  return `${Math.round(bytes)} B`;
}

export function auditScoreMeta(score: number): {
  tone: "critical" | "warning" | "ok";
  label: string;
} {
  if (score < 60) return { tone: "critical", label: "高膨胀风险" };
  if (score < 85) return { tone: "warning", label: "存在优化空间" };
  return { tone: "ok", label: "上下文健康" };
}

export function auditIssueCounts(checks: AuditCheckItem[]): {
  critical: number;
  warning: number;
  ok: number;
} {
  let critical = 0;
  let warning = 0;
  let ok = 0;
  for (const c of checks) {
    if (c.status === "critical") critical += 1;
    else if (c.status === "warning") warning += 1;
    else ok += 1;
  }
  return { critical, warning, ok };
}

export function formatScoreSummary(
  report: Pick<TokenAuditReport, "scoreBreakdown" | "checks" | "healthScore">,
): string {
  const breakdown = report.scoreBreakdown;
  if (breakdown && breakdown.length > 0) {
    return breakdown.map((d) => `${d.label} -${d.points}`).join(" · ");
  }
  const counts = auditIssueCounts(report.checks);
  if (counts.critical > 0 || counts.warning > 0) {
    const parts: string[] = [];
    if (counts.critical > 0) parts.push(`${counts.critical} 项严重`);
    if (counts.warning > 0) parts.push(`${counts.warning} 项提醒`);
    if (counts.ok > 0) parts.push(`${counts.ok} 项达标`);
    return parts.join(" · ");
  }
  return "4 项核心基线全部达标，无膨胀扣分";
}

export function largeToolHint(toolName: string): string {
  const lower = toolName.toLowerCase();
  if (lower === "read" || lower.includes("read_file")) {
    return "按起止行号分片读取；大截图改用短会话排查后立即 /compact。";
  }
  if (
    lower === "bash" ||
    lower.includes("shell") ||
    lower.includes("exec") ||
    lower.includes("command") ||
    lower === "function_call_output"
  ) {
    return "通过 `| tail -n 80`、`--tb=short` 或重定向到临时文件截断冗长日志。";
  }
  if (lower === "grep" || lower.includes("search") || lower.includes("find")) {
    return "先限制目录与 glob，仅返回匹配文件路径列表后再精读目标片段。";
  }
  if (lower.startsWith("mcp__") || lower.includes("browser")) {
    return "避免在长会话内反复抓取完整 DOM / 大图快照，用完即在新会话继续。";
  }
  return "避免单次倾倒 >10 KB 原始结果进长对话，优先提取摘要或写入临时文件。";
}

export function estimateRotationSavingsPct(avgContextTokens: number): number {
  if (avgContextTokens <= 100_000) return 0;
  return Math.max(
    0,
    Math.min(85, Math.round((1 - 75_000 / avgContextTokens) * 100)),
  );
}

export const HANDOVER_PROMPT =
  "请用不超过 10 行总结当前任务进度（涉及文件路径、最新 commit SHA、已完成项、待处理阻塞项与下一步行动），方便我在全新会话中无损接续。";

export const CONTEXT_HYGIENE_RULES: Record<"zh" | "en", string> = {
  zh: `## 上下文卫生与按需读取（Context Hygiene）

上下文窗口是「工作内存」，不是「文件柜」。能切片定位就绝不整文件加载。

1. **禁止整文件读取大型任务板 / 状态文件**：先用 \`rg -n '<ID>' <file>\` 定位条目并只读匹配片段；活跃条目控制在 ~1,500 字符内，历史流水归档到独立文件。
2. **禁止冷启动全量加载大型规范文档**：为大文档维护 ≤150 行的章节行号索引，先读索引再按需读取目标行区间。
3. **截断进入上下文的冗长工具输出**：测试、构建、日志或 git 输出一律管道过滤（如 \`| tail -n 80\`、\`--tb=short\`、\`jq\` 或重定向至临时文件后只看报错），避免单次倾倒 >10 KB 原始日志。
4. **不要在长会话里长期挂载截图或大文件**：检查截图/多 MB 产物使用短会话，提取结论后立即结束或 \`/compact\`，避免重复读取同一大图。
5. **杜绝跨周“不朽会话”**：按独立任务/PR 新开会话；当上下文超过 ~100k 或完成里程碑时，输出 10 行交接摘要（文件路径、commit SHA、下一步）后新开会话或执行 \`/compact\`。
6. **限制定时自动化 \`memory.md\` 体积**：定时任务的 \`memory.md\` 滚动控制在 ~10 KB（仅保留最近 10 次运行），更早记录归档至独立 archive 文件。
7. **约束并行子代理上下文扇出**：避免多个子代理各自冷读同一批大文件；派发任务时明确给出文件路径、行号区间与 diff 范围，并保持子代理短生命周期。`,
  en: `## Context Hygiene & On-Demand Reading

The context window is working memory, not a filing cabinet. Read on demand; never load whole reference files or raw command dumps when a targeted slice will do.

1. **Never load large tracking or board files whole.** Locate the target item with \`rg -n '<ID>' <file>\` and read or edit only the matching slice. Keep active lines compact (under ~1,500 chars: current state, latest commit/verdict, next action) and link verbose history to a separate archive or per-item log.
2. **Never load large spec/contract files whole.** Maintain a short index file (<=150 lines) mapping section headings to line ranges. Read the index first, then fetch only the line range that applies to the current task.
3. **Cap every tool output entering context.** Pipe verbose test, build, log, git, or JSON commands through a filter (\`| tail -n 80\`, \`--tb=short\`, \`jq\`, or redirect full stdout to a scratch file and inspect only failures/summary lines). Avoid dumping >10 KB of raw stdout into chat unless diagnosing a specific failure slice.
4. **Never keep large artifacts or screenshots pinned in long threads.** Inspect screenshots or multi-MB files in a short disposable session (or compact immediately after extracting findings). Do not re-read the same PNG or large file repeatedly in one thread.
5. **No immortal threads.** Start a fresh session per distinct task or PR review. When a thread crosses ~100k context or finishes a milestone, write a 10-line handover note (file paths, commit SHA, next step) and start fresh (or \`/compact\`) instead of carrying 200k+ tokens across days.
6. **Keep scheduled/automation memory bounded.** Cap any recurring automation's \`memory.md\` at ~10 KB (rolling last 10 runs) and rotate older entries into an archive file.
7. **Bound subagent fan-out.** Do not spawn parallel subagents that each cold-read the same large files from scratch. Pass exact file paths, line ranges, and diff hashes in the subagent brief; keep subagents short-lived.`,
};
