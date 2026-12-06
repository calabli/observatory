import { useEffect, useId, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Markdown from "markdown-to-jsx/react";
import auditLicense from "../../licenses/Agent-Token-Audit-MIT.txt?raw";
import {
  Check,
  Copy,
  FileText,
  FolderPlus,
  Layers3,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";
import { ModalDialog } from "../components/ModalDialog";
import { usageCall } from "../native/usageClient";
import { AppGlyph } from "../usage/AppGlyph";
import type { SourceStatus } from "../usage/types";
import { friendlyError } from "../usage/ui";
import {
  AUDIT_DAY_OPTIONS,
  auditIssueCounts,
  auditScoreMeta,
  CONTEXT_HYGIENE_RULES,
  estimateRotationSavingsPct,
  fmtAuditBytes,
  fmtAuditTokens,
  formatScoreSummary,
  HANDOVER_PROMPT,
  largeToolHint,
  type SessionAuditRow,
  type TokenAuditReport,
} from "./tokenAuditShared";

type AuditTab = "sessions" | "tools" | "markdown" | "automations";

const NUM_FORMAT = new Intl.NumberFormat("zh-CN");
const AUDIT_CONFIG_KEY = ["usage", "token-audit-config"] as const;

const CHECK_TITLES: Record<string, string> = {
  context_per_turn: "单轮平均上下文 ≤ 100k",
  markdown_size: "常驻 Markdown ≤ 50 KB",
  automation_memory: "自动化 / 项目记忆 ≤ 20 KB",
  large_tool_outputs: "大工具输出 (≥10 KB) 受控",
};

function HygieneModal({
  onClose,
  onCopy,
}: {
  onClose: () => void;
  onCopy: (text: string, label: string) => void;
}) {
  const titleId = useId();
  const [lang, setLang] = useState<"zh" | "en">("zh");
  const text = CONTEXT_HYGIENE_RULES[lang];

  return (
    <ModalDialog
      labelledBy={titleId}
      className="dialog usage-dialog ta-modal wide"
      onClose={onClose}
    >
      <div className="dialog-head">
        <div>
          <h2 id={titleId}>上下文卫生规则（CONTEXT-HYGIENE.md）</h2>
          <p className="ta-modal-sub">
            复制到项目或全局的 CLAUDE.md / AGENTS.md
          </p>
        </div>
        <button
          type="button"
          className="icon-button"
          aria-label="关闭"
          onClick={onClose}
        >
          <X size={17} />
        </button>
      </div>

      <div className="ta-modal-bar">
        <div
          className="insights-pill-group"
          role="tablist"
          aria-label="规则语言"
        >
          <button
            type="button"
            role="tab"
            aria-selected={lang === "zh"}
            className={`insights-pill-btn${lang === "zh" ? " active" : ""}`}
            onClick={() => setLang("zh")}
          >
            中文精简版
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={lang === "en"}
            className={`insights-pill-btn${lang === "en" ? " active" : ""}`}
            onClick={() => setLang("en")}
          >
            English 原版
          </button>
        </div>
      </div>

      <section
        className="ta-rules-preview"
        aria-label="Markdown 预览"
        lang={lang}
        tabIndex={0}
      >
        <Markdown options={{ disableParsingRawHTML: true }}>{text}</Markdown>
      </section>
      <details className="ta-rules-license">
        <summary>来源与许可证</summary>
        <p>arkheiaai/agent-token-audit</p>
        <pre>{auditLicense}</pre>
      </details>

      <div className="ta-modal-foot">
        <button type="button" className="button" onClick={onClose}>
          关闭
        </button>
        <button
          type="button"
          className="button primary"
          onClick={() =>
            onCopy(
              text,
              lang === "zh"
                ? "已复制 7 条上下文卫生规则（中文版）"
                : "已复制 7 条上下文卫生规则（English 原版）",
            )
          }
        >
          <Copy size={13} />
          <span>复制到剪贴板</span>
        </button>
      </div>
    </ModalDialog>
  );
}

function SessionAuditModal({
  session,
  appLabel,
  onClose,
  onCopy,
  onInspectSession,
}: {
  session: SessionAuditRow;
  appLabel: string;
  onClose: () => void;
  onCopy: (text: string, label: string) => void;
  onInspectSession?: (sessionId: string, appType: string) => void;
}) {
  const titleId = useId();
  const savings = estimateRotationSavingsPct(session.avgContextTokens);

  return (
    <ModalDialog
      labelledBy={titleId}
      className="dialog usage-dialog ta-modal"
      onClose={onClose}
    >
      <div className="dialog-head">
        <div className="ta-session-head">
          <div className="ta-badges-row">
            <span className="ta-pill neutral">
              <AppGlyph app={session.appType} />
              <span>{appLabel}</span>
            </span>
            <span className={`ta-pill ${session.immortal ? "critical" : "ok"}`}>
              {session.immortal
                ? `不朽会话告警 · 跨度 ${session.ageDays} 天`
                : `短周期 · ${session.ageDays} 天`}
            </span>
          </div>
          <h2 id={titleId}>
            {session.projectLabel
              ? `${session.projectLabel} · ${session.sessionId.slice(0, 12)}`
              : session.sessionId || "未命名会话"}
          </h2>
          <p className="ta-modal-sub ta-mono">{session.displayPath}</p>
        </div>
        <button
          type="button"
          className="icon-button"
          aria-label="关闭"
          onClick={onClose}
        >
          <X size={17} />
        </button>
      </div>

      <div className="ta-detail-grid">
        <div className="ta-detail-stat">
          <span>总消耗</span>
          <strong>{fmtAuditTokens(session.totalTokens)}</strong>
        </div>
        <div className="ta-detail-stat">
          <span>单轮均值</span>
          <strong
            className={session.avgContextTokens >= 100_000 ? "ta-err" : "ta-ok"}
          >
            {fmtAuditTokens(session.avgContextTokens)}/轮
          </strong>
        </div>
        <div className="ta-detail-stat">
          <span>日志体积</span>
          <strong>
            {session.fileBytes > 0
              ? fmtAuditBytes(session.fileBytes)
              : "数据库汇总"}
          </strong>
        </div>
        <div className="ta-detail-stat">
          <span>大工具输出</span>
          <strong>
            {session.largeToolCalls > 0
              ? `${session.largeToolCalls} 次 (${fmtAuditBytes(session.largeToolBytes)})`
              : "0 次"}
          </strong>
        </div>
      </div>

      {session.models.length > 0 && (
        <div className="ta-detail-section">
          <h3>模型消耗分布</h3>
          <div className="ta-model-list">
            {session.models.map((m) => (
              <div className="ta-model-row" key={m.model}>
                <code className="ta-mono">{m.model}</code>
                <span>
                  {NUM_FORMAT.format(m.turns)} 轮 ·{" "}
                  <strong>{fmtAuditTokens(m.tokens)}</strong>
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className={`ta-callout ${session.immortal ? "warning" : "ok"}`}>
        <strong>{session.immortal ? "瘦身预估与操作建议" : "状态良好"}</strong>
        <p>
          {session.immortal
            ? savings > 0
              ? `该会话每轮平均携带 ${fmtAuditTokens(session.avgContextTokens)} 上下文并跨度 ${session.ageDays} 天。按任务拆分为 ~75k 上下文的短会话，预计可减少约 ${savings}% 的重复 Prefill 消耗并显著提升响应速度。`
              : `该会话日志文件较大或持续周期较长（${session.ageDays} 天），建议生成交接摘要后新开会话。`
            : "当前会话上下文基数与周期处于健康范围。"}
        </p>
      </div>

      <div className="ta-modal-foot">
        <button
          type="button"
          className="button"
          onClick={() =>
            onCopy(
              HANDOVER_PROMPT,
              "已复制交接提示词，发给当前会话总结后再新开会话即可",
            )
          }
        >
          <Copy size={13} />
          <span>复制交接提示词</span>
        </button>
        {onInspectSession &&
          session.sessionId &&
          session.canInspect !== false && (
            <button
              type="button"
              className="button primary"
              onClick={() => {
                onClose();
                onInspectSession(session.sessionId, session.appType);
              }}
            >
              <Sparkles size={13} />
              <span>查看调用链</span>
            </button>
          )}
      </div>
    </ModalDialog>
  );
}

export function TokenAuditPanel({
  sources,
  onInspectSession,
}: {
  sources: SourceStatus[];
  onInspectSession?: (sessionId: string, appType: string) => void;
}) {
  const qc = useQueryClient();
  const [days, setDays] = useState<number>(7);
  const [appFilter, setAppFilter] = useState<string>("");
  const [availableApps, setAvailableApps] = useState(["claude", "codex"]);
  const [activeTab, setActiveTab] = useState<AuditTab>("sessions");
  const [addingDir, setAddingDir] = useState(false);
  const [dirDraft, setDirDraft] = useState("");
  const [hygieneOpen, setHygieneOpen] = useState(false);
  const [selectedSession, setSelectedSession] =
    useState<SessionAuditRow | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const showToast = (msg: string) => {
    setToast(msg);
    window.setTimeout(() => {
      setToast((curr) => (curr === msg ? null : curr));
    }, 3600);
  };

  const copyText = (text: string, label: string) => {
    void navigator.clipboard
      ?.writeText(text)
      .then(() => showToast(label))
      .catch(() => showToast("无法写入剪贴板，请手动复制。"));
  };

  const sourceName = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of sources) map.set(s.id, s.name);
    if (!map.has("claude")) map.set("claude", "Claude Code");
    if (!map.has("codex")) map.set("codex", "Codex");
    return map;
  }, [sources]);

  const config = useQuery({
    queryKey: AUDIT_CONFIG_KEY,
    queryFn: () => usageCall<{ scanDirs: string[] }>("token_audit_config_get"),
  });
  const scanDirs = config.data?.scanDirs;
  const query = useQuery({
    queryKey: ["usage", "token-audit", days, appFilter, scanDirs],
    queryFn: () =>
      usageCall<TokenAuditReport>("token_audit", {
        days,
        top: 12,
        appType: appFilter || undefined,
        scanDirs,
      }),
    enabled: !!scanDirs,
    staleTime: 60_000,
    placeholderData: (prev) => prev,
  });

  const saveDirs = useMutation({
    mutationFn: (change: { dir: string; add: boolean }) =>
      usageCall<{ scanDirs: string[] }>("token_audit_config_update", change),
    onMutate: () => qc.cancelQueries({ queryKey: AUDIT_CONFIG_KEY }),
    onSuccess: (saved, { add }) => {
      qc.setQueryData(AUDIT_CONFIG_KEY, saved);
      if (add) {
        setDirDraft("");
        setAddingDir(false);
      }
      showToast(add ? "已添加目录" : "已移除目录");
    },
    onError: (err) => {
      showToast(`保存扫描目录失败：${friendlyError(err)}`);
    },
  });

  const report = query.data;
  useEffect(() => {
    if (!report || query.isPlaceholderData) return;
    // A scoped report only describes the selected tool. Keep earlier choices.
    setAvailableApps((current) => {
      const ids = new Set(current);
      for (const tool of report.tools) ids.add(tool.appType);
      return ids.size === current.length ? current : [...ids];
    });
  }, [report, query.isPlaceholderData]);

  const handleAddDir = () => {
    const cleaned = dirDraft.trim();
    if (!cleaned || !scanDirs || saveDirs.isPending) return;
    saveDirs.mutate({ dir: cleaned, add: true });
  };

  const scoreMeta = auditScoreMeta(report?.healthScore ?? 100);
  const issueCounts = auditIssueCounts(report?.checks ?? []);
  const immortalCount = (report?.topSessions ?? []).filter(
    (s) => s.immortal,
  ).length;
  const oversizedMdCount = (report?.markdownFiles ?? []).filter(
    (m) => m.severity === "critical",
  ).length;
  const bloatedAutoCount = (report?.automations ?? []).filter(
    (a) => a.severity === "critical",
  ).length;

  const dashLen = 138.2;
  const score = report?.healthScore ?? 100;
  const dashOffset = dashLen * (1 - score / 100);
  const avgCtx = report?.avgContextTokens ?? 0;
  const ctxPct = Math.min(100, (avgCtx / 250_000) * 100);
  const ctxTone =
    avgCtx > 150_000 ? "critical" : avgCtx > 100_000 ? "warning" : "ok";
  const staticTotal =
    (report?.staticMarkdownBytes ?? 0) + (report?.automationMemoryBytes ?? 0);

  return (
    <div className="ta-root">
      {/* Control Toolbar */}
      <section className="ta-toolbar-card">
        <div className="ta-toolbar-top">
          <div
            className="insights-app-pills"
            role="group"
            aria-label="按工具筛选"
          >
            <button
              type="button"
              aria-pressed={appFilter === ""}
              className={`insights-app-pill${appFilter === "" ? " active" : ""}`}
              onClick={() => setAppFilter("")}
            >
              <span className="app-glyph" aria-hidden="true">
                <Layers3 size={14} />
              </span>
              <span>全部工具</span>
            </button>
            {availableApps.map((id) => (
              <button
                key={id}
                type="button"
                aria-pressed={appFilter === id}
                className={`insights-app-pill${appFilter === id ? " active" : ""}`}
                onClick={() => setAppFilter(id)}
              >
                <AppGlyph app={id} />
                <span>{sourceName.get(id) ?? id}</span>
              </button>
            ))}
          </div>

          <div className="ta-toolbar-right">
            <div
              className="insights-pill-group"
              role="group"
              aria-label="审计时间窗口"
            >
              {AUDIT_DAY_OPTIONS.map((d) => (
                <button
                  key={d}
                  type="button"
                  className={`insights-pill-btn${days === d ? " active" : ""}`}
                  onClick={() => setDays(d)}
                >
                  {d === 0 ? "全部时间" : `近 ${d} 天`}
                </button>
              ))}
            </div>

            <button
              type="button"
              className="insights-export-btn"
              onClick={() => setHygieneOpen(true)}
            >
              <FileText size={13} />
              <span>瘦身规则模板</span>
            </button>

            <button
              type="button"
              className="button primary ta-rescan-btn"
              disabled={!scanDirs || query.isFetching}
              onClick={() => void query.refetch()}
            >
              <RefreshCw
                size={13}
                className={query.isFetching ? "ta-spin" : undefined}
              />
              <span>{query.isFetching ? "扫描中…" : "重新审计"}</span>
            </button>
          </div>
        </div>

        {/* Scan Directories & Privacy Meta */}
        <div className="ta-toolbar-sub">
          <div className="ta-dirs-row">
            <span className="ta-dirs-label">自定义扫描目录</span>
            {config.isError && (
              <>
                <span role="alert">目录读取失败</span>
                <button
                  className="text-button"
                  onClick={() => void config.refetch()}
                >
                  重试
                </button>
              </>
            )}
            {scanDirs?.map((dir) => (
              <span className="ta-dir-chip" key={dir}>
                <code className="ta-mono">{dir}</code>
                <button
                  type="button"
                  aria-label={`移除目录 ${dir}`}
                  disabled={saveDirs.isPending}
                  onClick={() => saveDirs.mutate({ dir, add: false })}
                >
                  ×
                </button>
              </span>
            ))}

            {addingDir ? (
              <span className="ta-dir-form">
                <input
                  className="usage-input ta-dir-input"
                  aria-label="新增扫描目录"
                  placeholder="例如 ~/code 或 ~/Desktop"
                  autoFocus
                  value={dirDraft}
                  readOnly={saveDirs.isPending}
                  onChange={(e) => setDirDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") handleAddDir();
                    if (e.key === "Escape") {
                      setAddingDir(false);
                      setDirDraft("");
                    }
                  }}
                />
                <button
                  type="button"
                  className="button primary ta-mini-btn"
                  disabled={!dirDraft.trim() || saveDirs.isPending}
                  onClick={handleAddDir}
                >
                  添加
                </button>
                <button
                  type="button"
                  className="button ta-mini-btn"
                  disabled={saveDirs.isPending}
                  onClick={() => {
                    setAddingDir(false);
                    setDirDraft("");
                  }}
                >
                  取消
                </button>
              </span>
            ) : (
              <button
                type="button"
                className="ta-add-dir-btn"
                disabled={!scanDirs || saveDirs.isPending}
                onClick={() => setAddingDir(true)}
              >
                <FolderPlus size={12} />
                <span>添加目录</span>
              </button>
            )}
          </div>

          <div className="ta-meta-right">
            <span className="ta-privacy-pill">
              <ShieldCheck size={12} aria-hidden="true" />
              <span>仅本机 · 不展示会话正文</span>
            </span>
          </div>
        </div>
      </section>

      {toast && (
        <div className="ta-toast" role="status">
          <span>{toast}</span>
          <button
            type="button"
            aria-label="关闭提示"
            onClick={() => setToast(null)}
          >
            <X size={13} />
          </button>
        </div>
      )}

      {query.isError && (
        <div className="insights-card" role="alert">
          <div className="insights-empty">
            <div>Token 审计失败：{friendlyError(query.error)}</div>
            <button
              type="button"
              className="button"
              onClick={() => void query.refetch()}
              style={{ marginTop: 10 }}
            >
              <RefreshCw size={13} />
              <span>重试</span>
            </button>
          </div>
        </div>
      )}

      {(config.isPending || (scanDirs && query.isPending)) && !report && (
        <p className="insights-empty" role="status">
          正在扫描…
        </p>
      )}

      {report && (
        <>
          {/* Row 1: 4 Diagnostic KPI Cards */}
          <section className="ta-kpi-grid">
            {/* 1. Health Score */}
            <article className="ta-kpi-card">
              <div className="ta-kpi-head">
                <span>上下文健康评分</span>
                <span className={`ta-pill ${scoreMeta.tone}`}>
                  {scoreMeta.label}
                </span>
              </div>
              <div className="ta-score-row">
                <svg className="ta-ring" viewBox="0 0 56 56" aria-hidden="true">
                  <circle
                    cx="28"
                    cy="28"
                    r="22"
                    fill="none"
                    stroke="var(--line)"
                    strokeWidth="5"
                  />
                  <circle
                    cx="28"
                    cy="28"
                    r="22"
                    fill="none"
                    className={`ta-ring-arc ${scoreMeta.tone}`}
                    strokeWidth="5"
                    strokeLinecap="round"
                    strokeDasharray={dashLen}
                    strokeDashoffset={dashOffset}
                    transform="rotate(-90 28 28)"
                  />
                  <text
                    x="28"
                    y="32.5"
                    textAnchor="middle"
                    fill="var(--text)"
                    fontSize="14"
                    fontWeight="700"
                  >
                    {report.healthScore}
                  </text>
                </svg>
                <div className="ta-score-stats">
                  <strong>
                    {fmtAuditTokens(report.totalTokens)}{" "}
                    <small>
                      {report.days === 0 ? "全部时间" : `近 ${report.days} 天`}
                    </small>
                  </strong>
                  <span>
                    {NUM_FORMAT.format(report.totalTurns)} 轮 · 缓存命中{" "}
                    {report.cacheHitRate.toFixed(1)}%
                  </span>
                </div>
              </div>
              <p
                className={`ta-kpi-foot${(report.scoreBreakdown?.length ?? 0) > 0 ? " ta-score-foot" : ""}`}
                title={formatScoreSummary(report)}
              >
                {formatScoreSummary(report)}
              </p>
            </article>

            {/* 2. Avg Context / Turn */}
            <article className="ta-kpi-card">
              <div className="ta-kpi-head">
                <span>单轮平均上下文</span>
                <span className="ta-kpi-sub">基线 ≤ 100k</span>
              </div>
              <div className="ta-big-value">
                <strong className={`ta-val-${ctxTone}`}>
                  {report.totalTurns > 0 ? fmtAuditTokens(avgCtx) : "—"}
                </strong>
                <span>tok / 轮</span>
              </div>
              <div className="ta-baseline-track" title="竖线为 100k 健康基线">
                <div
                  className={`ta-baseline-fill ${ctxTone}`}
                  style={{ width: `${ctxPct}%` }}
                />
                <span className="ta-baseline-mark" style={{ left: "40%" }} />
              </div>
              <div className="ta-tool-split">
                {report.tools.length > 0 ? (
                  report.tools.slice(0, 3).map((t) => (
                    <div className="ta-tool-split-row" key={t.appType}>
                      <span>{sourceName.get(t.appType) ?? t.appType}</span>
                      <strong>
                        {fmtAuditTokens(t.avgContextTokens)}/轮 ·{" "}
                        {fmtAuditTokens(t.totalTokens)}
                      </strong>
                    </div>
                  ))
                ) : (
                  <span className="ta-muted">所选窗口内暂无本地会话记录</span>
                )}
              </div>
            </article>

            {/* 3. Oversized Tool Outputs */}
            <article className="ta-kpi-card">
              <div className="ta-kpi-head">
                <span>工具大输出（≥10 KB）</span>
                <span
                  className={`ta-pill ${report.largeToolBytes >= 50_000_000 ? "critical" : report.largeToolBytes >= 5_000_000 ? "warning" : "ok"}`}
                >
                  {NUM_FORMAT.format(report.largeToolCalls)} 次
                </span>
              </div>
              <div className="ta-big-value">
                <strong>{fmtAuditBytes(report.largeToolBytes)}</strong>
              </div>
              <p className="ta-kpi-mid">
                约 {fmtAuditTokens(Math.floor(report.largeToolBytes / 4))} Token
              </p>
              <p className="ta-kpi-foot">
                {report.largeTools.length > 0
                  ? `最大来源：${report.largeTools[0].toolName}（${fmtAuditBytes(report.largeTools[0].bytes)}）`
                  : "未检测到 ≥10 KB 的冗长工具输出。"}
              </p>
            </article>

            {/* 4. Static Markdown + Automation Memory */}
            <article className="ta-kpi-card">
              <div className="ta-kpi-head">
                <span>常驻文档与记忆开销</span>
                <span
                  className={`ta-pill ${oversizedMdCount + bloatedAutoCount > 0 ? "critical" : "ok"}`}
                >
                  {oversizedMdCount + bloatedAutoCount > 0
                    ? `${oversizedMdCount + bloatedAutoCount} 项超标`
                    : "受控"}
                </span>
              </div>
              <div className="ta-big-value">
                <strong>{fmtAuditBytes(staticTotal)}</strong>
              </div>
              <p className="ta-kpi-mid">
                约 {fmtAuditTokens(Math.floor(staticTotal / 4))} Token
              </p>
              <div className="ta-kpi-foot ta-foot-split">
                <span>
                  规则/任务板 {fmtAuditBytes(report.staticMarkdownBytes)}
                </span>
                <span>
                  记忆文件 {fmtAuditBytes(report.automationMemoryBytes)}
                </span>
              </div>
            </article>
          </section>

          {/* Row 2: 4-Multiplier Deep Audit Card */}
          <section className="ta-panel-card">
            <div className="ta-tabs-head">
              <div className="ta-tabs" role="tablist" aria-label="四大膨胀维度">
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "sessions"}
                  className={`ta-tab${activeTab === "sessions" ? " active" : ""}`}
                  onClick={() => setActiveTab("sessions")}
                >
                  <span>不朽会话 / Top 消耗</span>
                  <span
                    className={`ta-tab-count${immortalCount > 0 ? " critical" : ""}`}
                  >
                    {report.topSessions.length}
                  </span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "tools"}
                  className={`ta-tab${activeTab === "tools" ? " active" : ""}`}
                  onClick={() => setActiveTab("tools")}
                >
                  <span>工具大输出 (≥10 KB)</span>
                  <span
                    className={`ta-tab-count${report.largeToolBytes >= 5_000_000 ? " critical" : ""}`}
                  >
                    {NUM_FORMAT.format(report.largeToolCalls)}
                  </span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "markdown"}
                  className={`ta-tab${activeTab === "markdown" ? " active" : ""}`}
                  onClick={() => setActiveTab("markdown")}
                >
                  <span>常驻 Markdown</span>
                  <span
                    className={`ta-tab-count${oversizedMdCount > 0 ? " critical" : ""}`}
                  >
                    {report.markdownFiles.length}
                  </span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "automations"}
                  className={`ta-tab${activeTab === "automations" ? " active" : ""}`}
                  onClick={() => setActiveTab("automations")}
                >
                  <span>自动化 / 项目记忆</span>
                  <span
                    className={`ta-tab-count${bloatedAutoCount > 0 ? " critical" : ""}`}
                  >
                    {report.automations.length}
                  </span>
                </button>
              </div>
            </div>

            <div className="ta-tab-body">
              {activeTab === "sessions" &&
                (report.topSessions.length > 0 ? (
                  <div className="ta-session-list">
                    {report.topSessions.map((s) => {
                      const maxTok = Math.max(
                        1,
                        report.topSessions[0]?.totalTokens ?? 1,
                      );
                      const barPct = Math.max(
                        4,
                        (s.totalTokens / maxTok) * 100,
                      );
                      const crPct =
                        s.totalTokens > 0
                          ? (s.cacheReadTokens / s.totalTokens) * 100
                          : 0;
                      const cwPct =
                        s.totalTokens > 0
                          ? (s.cacheWriteTokens / s.totalTokens) * 100
                          : 0;
                      return (
                        <button
                          key={`${s.appType}:${s.displayPath}:${s.sessionId}`}
                          type="button"
                          className="ta-session-row"
                          onClick={() => setSelectedSession(s)}
                        >
                          <div className="ta-session-top">
                            <div className="ta-session-title">
                              <span className="ta-pill neutral">
                                <AppGlyph app={s.appType} />
                                <span>
                                  {sourceName.get(s.appType) ?? s.appType}
                                </span>
                              </span>
                              <strong>
                                {s.projectLabel
                                  ? `${s.projectLabel} · ${s.sessionId.slice(0, 12)}`
                                  : s.sessionId || s.displayPath}
                              </strong>
                              <span
                                className={`ta-pill ${s.immortal ? "critical" : "ok"}`}
                              >
                                {s.immortal
                                  ? `不朽会话 · ${s.ageDays}天`
                                  : `短周期 · ${s.ageDays}天`}
                              </span>
                            </div>

                            <div className="ta-session-nums">
                              <strong>{fmtAuditTokens(s.totalTokens)}</strong>
                              <span
                                className={`ta-pill ${s.avgContextTokens >= 100_000 ? "critical" : "ok"}`}
                              >
                                均值 {fmtAuditTokens(s.avgContextTokens)}/轮
                              </span>
                            </div>
                          </div>

                          <div className="ta-session-meta">
                            <span className="ta-mono ta-path-clip">
                              {s.displayPath}
                            </span>
                            <div className="ta-session-meta-nums">
                              <span>{NUM_FORMAT.format(s.turns)} 轮</span>
                              {s.fileBytes > 0 && (
                                <span
                                  className={
                                    s.fileBytes >= 50_000_000
                                      ? "ta-err-strong"
                                      : undefined
                                  }
                                >
                                  日志 {fmtAuditBytes(s.fileBytes)}
                                </span>
                              )}
                              {s.largeToolCalls > 0 && (
                                <span>大输出 {s.largeToolCalls} 次</span>
                              )}
                            </div>
                          </div>

                          <div
                            className="ta-burn-bar"
                            style={{ width: `${barPct}%` }}
                            aria-hidden="true"
                          >
                            <span
                              className="ta-seg-cr"
                              style={{ width: `${crPct}%` }}
                            />
                            <span
                              className="ta-seg-cw"
                              style={{ width: `${cwPct}%` }}
                            />
                            <span className="ta-seg-rest" />
                          </div>
                        </button>
                      );
                    })}
                    <div className="ta-legend-foot">
                      <div className="ta-legend-items">
                        <span>
                          <i className="ta-dot-cr" />
                          Cache Read
                        </span>
                        <span>
                          <i className="ta-dot-cw" />
                          Cache Write
                        </span>
                        <span>
                          <i className="ta-dot-rest" />
                          新增输入 &amp; 输出
                        </span>
                      </div>
                      <span>
                        判定红线：单轮均值 ≥ 100k 或日志 ≥ 50 MB 或跨度 ≥ 7 天
                      </span>
                    </div>
                  </div>
                ) : (
                  <p className="ta-empty-box">
                    {report.days === 0
                      ? "未发现本地会话记录。"
                      : `近 ${report.days} 天内未发现本地会话记录。`}
                  </p>
                ))}

              {activeTab === "tools" &&
                (report.largeTools.length > 0 ? (
                  <div className="ta-bar-list">
                    {report.largeTools.map((t) => {
                      const maxB = Math.max(
                        1,
                        report.largeTools[0]?.bytes ?? 1,
                      );
                      const pct = Math.max(4, (t.bytes / maxB) * 100);
                      return (
                        <div
                          className="ta-bar-card"
                          key={`${t.appType}:${t.toolName}`}
                        >
                          <div className="ta-bar-head">
                            <div className="ta-bar-title">
                              <span className="ta-pill neutral">
                                <AppGlyph app={t.appType} />
                                <span>
                                  {sourceName.get(t.appType) ?? t.appType}
                                </span>
                              </span>
                              <code className="ta-mono">{t.toolName}</code>
                            </div>
                            <div className="ta-bar-metrics">
                              <span>
                                <strong>{NUM_FORMAT.format(t.calls)}</strong> 次
                              </span>
                              <strong className="ta-err-strong">
                                {fmtAuditBytes(t.bytes)}
                              </strong>
                              <span className="ta-muted">
                                ~{fmtAuditTokens(t.estimatedTokens)} 原始 tok
                              </span>
                            </div>
                          </div>
                          <div className="ta-progress-track">
                            <div
                              className={`ta-progress-fill ${t.bytes >= 20_000_000 ? "critical" : "warning"}`}
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                          <div className="ta-bar-foot">
                            <span>建议：{largeToolHint(t.toolName)}</span>
                            <span>单次均值 {fmtAuditBytes(t.avgBytes)}</span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <p className="ta-empty-box">
                    {report.days === 0
                      ? "未检测到 ≥10 KB 的冗长工具输出。"
                      : `近 ${report.days} 天内未检测到 ≥10 KB 的冗长工具输出。`}
                  </p>
                ))}

              {activeTab === "markdown" &&
                (report.markdownFiles.length > 0 ? (
                  <div className="ta-table-wrap">
                    <table className="ta-table">
                      <thead>
                        <tr>
                          <th>状态</th>
                          <th>文件路径（点击复制）</th>
                          <th className="num">体积</th>
                          <th className="num">行数</th>
                          <th className="num">估算 Token</th>
                          <th>诊断说明</th>
                        </tr>
                      </thead>
                      <tbody>
                        {report.markdownFiles.map((f) => (
                          <tr key={f.path}>
                            <td>
                              <span className={`ta-pill ${f.severity}`}>
                                {f.severity === "critical"
                                  ? "禁止整读"
                                  : f.severity === "warning"
                                    ? "偏大"
                                    : "健康"}
                              </span>
                            </td>
                            <td>
                              <button
                                type="button"
                                className="ta-path-btn ta-mono"
                                onClick={() =>
                                  copyText(f.path, `已复制路径：${f.path}`)
                                }
                              >
                                {f.path}
                              </button>
                            </td>
                            <td className="num">
                              <strong>{fmtAuditBytes(f.bytes)}</strong>
                            </td>
                            <td className="num">
                              {NUM_FORMAT.format(f.lines)}
                            </td>
                            <td className="num">
                              ~{fmtAuditTokens(f.estimatedTokens)}
                            </td>
                            <td className="ta-md-note">
                              {f.severity === "critical"
                                ? "超过 50 KB，建议拆分为 ≤150 行索引并按需切片读取"
                                : f.severity === "warning"
                                  ? "超过 20 KB，建议清理过期记录并保持精简"
                                  : "体积健康"}
                              {f.maxLineBytes >= 50_000 && (
                                <span className="ta-pill critical ta-inline-tag">
                                  异常单行 {fmtAuditBytes(f.maxLineBytes)}
                                </span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <p className="ta-empty-box">
                    未在全局配置与当前扫描目录中发现 AGENTS.md / CLAUDE.md /
                    DONE.md / BOARD.md / MEMORY.md，可在上方添加工作区目录。
                  </p>
                ))}

              {activeTab === "automations" &&
                (report.automations.length > 0 ? (
                  <div className="ta-bar-list">
                    {report.automations.map((a) => {
                      const maxB = Math.max(
                        50_000,
                        report.automations[0]?.bytes ?? 50_000,
                      );
                      const pct = Math.max(3, (a.bytes / maxB) * 100);
                      return (
                        <div
                          className="ta-bar-card"
                          key={`${a.source}:${a.path}`}
                        >
                          <div className="ta-bar-head">
                            <div className="ta-bar-title">
                              <span className="ta-pill neutral">
                                <AppGlyph app={a.source} />
                                <span>
                                  {a.source === "codex"
                                    ? "Codex 自动化"
                                    : "Claude 自动记忆"}
                                </span>
                              </span>
                              <code className="ta-mono">{a.name}</code>
                              <span
                                className={`ta-pill ${a.status === "active" ? "info" : "neutral"}`}
                              >
                                {a.status === "active"
                                  ? "运行中"
                                  : a.status === "paused"
                                    ? "已暂停"
                                    : a.status}
                              </span>
                              <span className={`ta-pill ${a.severity}`}>
                                {a.severity === "critical"
                                  ? "严重膨胀"
                                  : a.severity === "warning"
                                    ? "建议归档"
                                    : "健康"}
                              </span>
                            </div>
                            <div className="ta-bar-metrics">
                              <strong>{fmtAuditBytes(a.bytes)}</strong>
                              <span className="ta-muted">
                                ~{fmtAuditTokens(a.estimatedTokens)} tok
                              </span>
                            </div>
                          </div>
                          <div className="ta-progress-track">
                            <div
                              className={`ta-progress-fill ${a.severity}`}
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                          <div className="ta-bar-foot">
                            <button
                              type="button"
                              className="ta-path-btn ta-mono"
                              onClick={() =>
                                copyText(a.path, `已复制路径：${a.path}`)
                              }
                            >
                              {a.path}
                            </button>
                            <span>
                              {a.bytes >= 20_000
                                ? "建议保留最近 10 次滚动记录（≤10 KB）并归档旧内容"
                                : "滚动窗口体积健康"}
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <p className="ta-empty-box">
                    未在 ~/.codex/automations 或 ~/.claude/projects/*/memory
                    中发现自动化或项目记忆文件。
                  </p>
                ))}
            </div>
          </section>

          <section className="ta-panel-card ta-checklist-card">
            <div className="ta-section-head">
              <div>
                <h3>阈值检查</h3>
              </div>
              <span
                className={`ta-pill ${issueCounts.ok === report.checks.length ? "ok" : issueCounts.critical > 0 ? "critical" : "warning"}`}
              >
                {issueCounts.ok} / {report.checks.length} 项达标
              </span>
            </div>
            <div className="ta-checks-grid">
              {report.checks.map((c) => (
                <div className="ta-check-item" key={c.id}>
                  <div className="ta-check-top">
                    <span className={`ta-check-dot ${c.status}`}>
                      {c.status === "ok" ? (
                        <Check size={11} />
                      ) : c.status === "warning" ? (
                        "!"
                      ) : (
                        "×"
                      )}
                    </span>
                    <strong>{CHECK_TITLES[c.id] ?? c.id}</strong>
                    <span className={`ta-check-val ${c.status}`}>
                      {c.metricValue}
                    </span>
                  </div>
                  <p>{c.summary}</p>
                </div>
              ))}
            </div>
          </section>
        </>
      )}

      {hygieneOpen && (
        <HygieneModal onClose={() => setHygieneOpen(false)} onCopy={copyText} />
      )}

      {selectedSession && (
        <SessionAuditModal
          session={selectedSession}
          appLabel={
            sourceName.get(selectedSession.appType) ?? selectedSession.appType
          }
          onClose={() => setSelectedSession(null)}
          onCopy={copyText}
          onInspectSession={onInspectSession}
        />
      )}
    </div>
  );
}
