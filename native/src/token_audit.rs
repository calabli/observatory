//! Read-only local Token & Context Bloat auditor inspired by `arkheiaai/agent-token-audit`.
//!
//! Strictly read-only, zero network calls, and never returns prompt text, secrets, or message
//! bodies — only token counts, byte sizes, line counts, model/tool names, and home-shortened paths.

use std::collections::{hash_map::Entry, BTreeMap, HashMap, HashSet};
use std::fs::File;
use std::io::BufReader;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use chrono::{DateTime, Utc};
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::codex_rollout_file;
use crate::config::{get_claude_config_dir, get_home_dir};
use crate::database::Database;
use crate::error::AppError;
use crate::services::session_usage::prefer_claude_snapshot;
use crate::services::session_usage_codex::{build_rollout_index, read_codex_audit_usage};
use crate::services::sql_helpers::fresh_input_sql;
use crate::services::usage_stats::derive_real_total_and_hit_rate;

pub const SCAN_DIRS_SETTING_KEY: &str = "token_audit_scan_dirs_v1";

const LARGE_TOOL_MIN_BYTES: u64 = 10_000;
const MD_WARN_BYTES: u64 = 20_000;
const MD_CRITICAL_BYTES: u64 = 50_000;
const AUTO_WARN_BYTES: u64 = 20_000;
const AUTO_CRITICAL_BYTES: u64 = 50_000;
const IMMORTAL_AVG_CTX: u64 = 100_000;
const IMMORTAL_FILE_BYTES: u64 = 50_000_000;
const IMMORTAL_AGE_DAYS: u64 = 7;
const MAX_SCAN_DIR_DEPTH: usize = 3;
const MAX_ENTRIES_PER_SCAN_DIR: usize = 25_000;
const MAX_SCAN_DIRS: usize = 16;

const TARGET_MD_NAMES: &[&str] = &[
    "AGENTS.MD",
    "CLAUDE.MD",
    "GEMINI.MD",
    "DONE.MD",
    "BOARD.MD",
    "MEMORY.MD",
    "COPILOT-INSTRUCTIONS.MD",
];

const SKIP_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    ".venv",
    "venv",
    "__pycache__",
    ".next",
    "dist",
    "build",
    "target",
    ".temporary-worktrees",
    "Library",
    "Applications",
    "Pictures",
    "Movies",
    "Music",
];

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenAuditQuery {
    pub days: Option<u32>,
    pub top: Option<usize>,
    pub app_type: Option<String>,
    pub scan_dirs: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScoreDeduction {
    pub id: String,
    pub label: String,
    pub points: u8,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenAuditReport {
    pub days: u32,
    pub scanned_at: i64,
    pub scan_duration_ms: u64,
    pub files_scanned: usize,
    pub scan_dirs: Vec<String>,
    pub health_score: u8,
    pub score_breakdown: Vec<ScoreDeduction>,
    pub total_tokens: u64,
    pub total_turns: u64,
    pub avg_context_tokens: u64,
    pub cache_hit_rate: f64,
    pub large_tool_calls: u64,
    pub large_tool_bytes: u64,
    pub static_markdown_bytes: u64,
    pub automation_memory_bytes: u64,
    pub tools: Vec<ToolAuditSummary>,
    pub top_sessions: Vec<SessionAuditRow>,
    pub large_tools: Vec<LargeToolRow>,
    pub markdown_files: Vec<MarkdownAuditRow>,
    pub automations: Vec<AutomationMemoryRow>,
    pub checks: Vec<AuditCheckItem>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolAuditSummary {
    pub app_type: String,
    pub source_kind: String,
    pub files_scanned: usize,
    pub total_tokens: u64,
    pub turns: u64,
    pub avg_context_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    pub uncached_input_tokens: u64,
    pub output_tokens: u64,
    pub large_tool_calls: u64,
    pub large_tool_bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelBurnRow {
    pub model: String,
    pub turns: u64,
    pub tokens: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionAuditRow {
    pub session_id: String,
    pub app_type: String,
    pub display_path: String,
    pub project_label: Option<String>,
    pub age_days: u64,
    pub file_bytes: u64,
    pub turns: u64,
    pub total_tokens: u64,
    pub avg_context_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    pub uncached_input_tokens: u64,
    pub output_tokens: u64,
    pub large_tool_calls: u64,
    pub large_tool_bytes: u64,
    pub immortal: bool,
    pub can_inspect: bool,
    pub models: Vec<ModelBurnRow>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LargeToolRow {
    pub app_type: String,
    pub tool_name: String,
    pub calls: u64,
    pub bytes: u64,
    pub estimated_tokens: u64,
    pub avg_bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MarkdownAuditRow {
    pub path: String,
    pub file_name: String,
    pub bytes: u64,
    pub lines: u64,
    pub max_line_bytes: u64,
    pub estimated_tokens: u64,
    pub severity: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationMemoryRow {
    pub source: String,
    pub name: String,
    pub status: String,
    pub bytes: u64,
    pub estimated_tokens: u64,
    pub path: String,
    pub severity: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditCheckItem {
    pub id: String,
    pub status: String,
    pub metric_value: String,
    pub summary: String,
}

pub fn load_scan_dirs(db: &Database) -> Result<Vec<String>, AppError> {
    decode_scan_dirs(db.get_setting(SCAN_DIRS_SETTING_KEY)?.as_deref())
}

fn decode_scan_dirs(raw: Option<&str>) -> Result<Vec<String>, AppError> {
    let parsed: Vec<String> = serde_json::from_str(raw.unwrap_or("[]"))
        .map_err(|error| AppError::Config(format!("读取扫描目录失败: {error}")))?;
    Ok(normalize_scan_dirs(&parsed))
}

pub fn save_scan_dirs(db: &Database, dirs: &[String]) -> Result<Vec<String>, AppError> {
    let normalized = normalize_scan_dirs(dirs);
    let encoded = serde_json::to_string(&normalized)
        .map_err(|e| AppError::Message(format!("序列化扫描目录失败: {e}")))?;
    db.set_setting_quietly(SCAN_DIRS_SETTING_KEY, &encoded)?;
    Ok(normalized)
}

pub fn update_scan_dir(db: &Database, dir: String, add: bool) -> Result<Vec<String>, AppError> {
    let dir = normalize_scan_dirs(&[dir])
        .pop()
        .ok_or_else(|| AppError::InvalidInput("请输入目录".into()))?;
    db.write_quietly(|conn| {
        let raw: Option<String> = conn
            .query_row(
                "SELECT value FROM settings WHERE key = ?1",
                [SCAN_DIRS_SETTING_KEY],
                |row| row.get(0),
            )
            .optional()?;
        let mut dirs = decode_scan_dirs(raw.as_deref())?;
        if !add {
            dirs.retain(|candidate| candidate != &dir);
        } else if !dirs.contains(&dir) {
            if dirs.len() >= MAX_SCAN_DIRS {
                return Err(AppError::InvalidInput(format!(
                    "最多可添加 {MAX_SCAN_DIRS} 个目录"
                )));
            }
            dirs.push(dir);
        }
        let value =
            serde_json::to_string(&dirs).map_err(|error| AppError::Config(error.to_string()))?;
        conn.execute(
            "INSERT INTO settings(key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            rusqlite::params![SCAN_DIRS_SETTING_KEY, value],
        )?;
        Ok(dirs)
    })
}

pub fn normalize_scan_dirs(dirs: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in dirs {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let cleaned = trimmed.trim_end_matches(['/', '\\']);
        let display = if cleaned.is_empty()
            || (cleaned.len() == 2
                && cleaned.as_bytes()[0].is_ascii_alphabetic()
                && cleaned.as_bytes()[1] == b':')
        {
            trimmed
        } else {
            cleaned
        };
        if seen.insert(display.to_string()) {
            out.push(display.to_string());
        }
        if out.len() >= MAX_SCAN_DIRS {
            break;
        }
    }
    out
}

pub fn expand_user_path(raw: &str, home: &Path) -> PathBuf {
    let trimmed = raw.trim();
    if trimmed == "~" {
        return home.to_path_buf();
    }
    if let Some(rest) = trimmed
        .strip_prefix("~/")
        .or_else(|| trimmed.strip_prefix("~\\"))
    {
        return home.join(rest);
    }
    PathBuf::from(trimmed)
}

fn strip_win_verbatim(path: &Path) -> String {
    let s = path.to_string_lossy();
    s.strip_prefix(r"\\?\").unwrap_or(&s).replace('\\', "/")
}

pub fn home_short(path: &Path, home: &Path) -> String {
    if let Ok(rel) = path.strip_prefix(home) {
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        return if rel_str.is_empty() {
            "~".to_string()
        } else {
            format!("~/{rel_str}")
        };
    }
    if let Ok(canon_home) = std::fs::canonicalize(home) {
        if let Ok(rel) = path.strip_prefix(&canon_home) {
            let rel_str = rel.to_string_lossy().replace('\\', "/");
            return if rel_str.is_empty() {
                "~".to_string()
            } else {
                format!("~/{rel_str}")
            };
        }
    }
    let path_norm = strip_win_verbatim(path);
    let home_norm = strip_win_verbatim(home);
    let home_trimmed = home_norm.trim_end_matches('/');
    if !home_trimmed.is_empty() {
        if path_norm == home_trimmed {
            return "~".to_string();
        }
        if let Some(rest) = path_norm
            .strip_prefix(home_trimmed)
            .and_then(|r| r.strip_prefix('/'))
        {
            return format!("~/{rest}");
        }
    }
    path_norm
}

fn parse_ts_secs(raw: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(raw)
        .ok()
        .map(|dt| dt.timestamp())
}

fn file_mtime_secs(meta: &std::fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

#[derive(Default)]
struct SessionAcc {
    session_id: String,
    project_label: Option<String>,
    file_bytes: u64,
    first_ts: Option<i64>,
    last_ts: Option<i64>,
    turns: u64,
    total_tokens: u64,
    cache_read: u64,
    cache_write: u64,
    uncached_in: u64,
    output: u64,
    large_tool_calls: u64,
    large_tool_bytes: u64,
    models: HashMap<String, (u64, u64)>,
}

impl SessionAcc {
    fn add_turn(&mut self, model: String, fresh: u64, read: u64, write: u64, output: u64) {
        let tokens = fresh
            .saturating_add(read)
            .saturating_add(write)
            .saturating_add(output);
        self.turns += 1;
        self.total_tokens = self.total_tokens.saturating_add(tokens);
        self.cache_read = self.cache_read.saturating_add(read);
        self.cache_write = self.cache_write.saturating_add(write);
        self.uncached_in = self.uncached_in.saturating_add(fresh);
        self.output = self.output.saturating_add(output);
        let model = self.models.entry(model).or_default();
        model.0 += 1;
        model.1 = model.1.saturating_add(tokens);
    }

    fn observe_ts(&mut self, ts: i64) {
        self.first_ts = Some(self.first_ts.map_or(ts, |prev| prev.min(ts)));
        self.last_ts = Some(self.last_ts.map_or(ts, |prev| prev.max(ts)));
    }

    fn into_row(
        self,
        app_type: &str,
        display_path: String,
        fallback_ts: i64,
        can_inspect: bool,
    ) -> SessionAuditRow {
        let context_tokens = self
            .uncached_in
            .saturating_add(self.cache_read)
            .saturating_add(self.cache_write);
        let avg_context_tokens = context_tokens.checked_div(self.turns).unwrap_or(0);
        let last = self.last_ts.unwrap_or(fallback_ts);
        let first = self.first_ts.unwrap_or(last);
        let span_secs = last.saturating_sub(first);
        let age_days = (span_secs / 86_400).max(0) as u64 + 1;
        let immortal = avg_context_tokens >= IMMORTAL_AVG_CTX
            || self.file_bytes >= IMMORTAL_FILE_BYTES
            || age_days >= IMMORTAL_AGE_DAYS;
        let mut models: Vec<ModelBurnRow> = self
            .models
            .into_iter()
            .map(|(model, (turns, tokens))| ModelBurnRow {
                model,
                turns,
                tokens,
            })
            .collect();
        models.sort_by_key(|a| std::cmp::Reverse(a.tokens));
        SessionAuditRow {
            session_id: self.session_id,
            app_type: app_type.to_string(),
            display_path,
            project_label: self.project_label,
            age_days,
            file_bytes: self.file_bytes,
            turns: self.turns,
            total_tokens: self.total_tokens,
            avg_context_tokens,
            cache_read_tokens: self.cache_read,
            cache_write_tokens: self.cache_write,
            uncached_input_tokens: self.uncached_in,
            output_tokens: self.output,
            large_tool_calls: self.large_tool_calls,
            large_tool_bytes: self.large_tool_bytes,
            immortal,
            can_inspect,
            models,
        }
    }
}

fn collect_files_recursive(
    root: &Path,
    predicate: &impl Fn(&Path) -> bool,
    out: &mut Vec<PathBuf>,
) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        let path = entry.path();
        if ft.is_dir() {
            collect_files_recursive(&path, predicate, out);
        } else if ft.is_file() && predicate(&path) {
            out.push(path);
        }
    }
}

fn label_from_cwd(cwd: &str) -> Option<String> {
    crate::session_manager::providers::utils::path_basename(cwd.trim())
}

struct ClaudeAuditTurn {
    model: String,
    finished: bool,
    fresh: u64,
    read: u64,
    write: u64,
    output: u64,
}

fn raw_tool_summary(
    app_type: &str,
    files_scanned: usize,
    sessions: &[SessionAuditRow],
    large_tools: &[LargeToolRow],
) -> Option<ToolAuditSummary> {
    let turns = sessions.iter().map(|session| session.turns).sum::<u64>();
    let total_tokens = sessions
        .iter()
        .map(|session| session.total_tokens)
        .sum::<u64>();
    let cache_read_tokens: u64 = sessions
        .iter()
        .map(|session| session.cache_read_tokens)
        .sum();
    let cache_write_tokens: u64 = sessions
        .iter()
        .map(|session| session.cache_write_tokens)
        .sum();
    let uncached_input_tokens: u64 = sessions
        .iter()
        .map(|session| session.uncached_input_tokens)
        .sum();
    let context_tokens = uncached_input_tokens
        .saturating_add(cache_read_tokens)
        .saturating_add(cache_write_tokens);
    Some(ToolAuditSummary {
        app_type: app_type.to_string(),
        source_kind: "raw_logs".to_string(),
        files_scanned,
        total_tokens,
        turns,
        avg_context_tokens: context_tokens.checked_div(turns)?,
        cache_read_tokens,
        cache_write_tokens,
        uncached_input_tokens,
        output_tokens: sessions.iter().map(|session| session.output_tokens).sum(),
        large_tool_calls: large_tools.iter().map(|tool| tool.calls).sum(),
        large_tool_bytes: large_tools.iter().map(|tool| tool.bytes).sum(),
    })
}

fn audit_claude_dir(
    claude_dir: &Path,
    home: &Path,
    cutoff_ts: i64,
    now_ts: i64,
) -> (
    Option<ToolAuditSummary>,
    Vec<SessionAuditRow>,
    Vec<LargeToolRow>,
) {
    let proj_root = claude_dir.join("projects");
    if !proj_root.is_dir() {
        return (None, Vec::new(), Vec::new());
    }

    let mut files = Vec::new();
    collect_files_recursive(
        &proj_root,
        &|p| p.extension().and_then(|e| e.to_str()) == Some("jsonl"),
        &mut files,
    );
    // A forked session starts with a copy of its parent's history. Reading the oldest file first
    // leaves the copied messages with the session that produced them.
    let mut files: Vec<_> = files
        .into_iter()
        .filter_map(|path| {
            let meta = std::fs::metadata(&path).ok()?;
            (file_mtime_secs(&meta) >= cutoff_ts).then_some((path, meta))
        })
        .collect();
    files.sort_by_cached_key(|(path, meta)| {
        (
            meta.created().or_else(|_| meta.modified()).ok(),
            path.clone(),
        )
    });

    let mut files_scanned = 0usize;
    let mut audited = Vec::new();
    // Both maps span all files: message and tool-result IDs are copied along with the history.
    let mut messages: HashMap<String, (usize, ClaudeAuditTurn)> = HashMap::new();
    let mut seen_tool_results: HashSet<String> = HashSet::new();

    for (path, meta) in files {
        let Ok(file) = File::open(&path) else {
            continue;
        };
        files_scanned += 1;

        let mut acc = SessionAcc {
            session_id: path
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or_default()
                .to_string(),
            file_bytes: meta.len(),
            ..Default::default()
        };
        let mut tool_id_to_name: HashMap<String, String> = HashMap::new();
        let mut file_large_by_tool: HashMap<String, (u64, u64)> = HashMap::new();
        let mut reader = BufReader::with_capacity(256 * 1024, file);
        let mut raw_buf = Vec::with_capacity(8192);
        let mut line_index = 0usize;

        while let Ok(Some(_)) = codex_rollout_file::read_line_capped(
            &mut reader,
            &mut raw_buf,
            codex_rollout_file::MAX_LINE_BYTES,
        ) {
            if raw_buf.is_empty() {
                continue;
            }
            line_index += 1;
            let line = String::from_utf8_lossy(&raw_buf);
            let inspect_head = line_index <= 3;
            let has_interesting = inspect_head
                || line.contains("\"usage\"")
                || line.contains("\"tool_use\"")
                || line.contains("\"tool_result\"");
            if !has_interesting {
                continue;
            }
            let Ok(obj) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            let ts_opt = obj
                .get("timestamp")
                .and_then(Value::as_str)
                .and_then(parse_ts_secs);
            if let Some(ts) = ts_opt {
                acc.observe_ts(ts);
            }
            if acc.project_label.is_none() {
                if let Some(cwd) = obj.get("cwd").and_then(Value::as_str) {
                    acc.project_label = label_from_cwd(cwd);
                }
            }
            if let Some(sid) = obj.get("sessionId").and_then(Value::as_str) {
                if !sid.is_empty() {
                    acc.session_id = sid.to_string();
                }
            }

            let Some(msg) = obj.get("message").and_then(Value::as_object) else {
                continue;
            };

            if let Some(content) = msg.get("content").and_then(Value::as_array) {
                for blk in content {
                    let Some(blk_obj) = blk.as_object() else {
                        continue;
                    };
                    match blk_obj.get("type").and_then(Value::as_str) {
                        Some("tool_use") => {
                            if let Some(id) = blk_obj.get("id").and_then(Value::as_str) {
                                let name = blk_obj
                                    .get("name")
                                    .and_then(Value::as_str)
                                    .unwrap_or("unknown");
                                tool_id_to_name.insert(id.to_string(), name.to_string());
                            }
                        }
                        Some("tool_result")
                            if ts_opt.is_some_and(|ts| (cutoff_ts..=now_ts).contains(&ts)) =>
                        {
                            let tool_use_id = blk_obj.get("tool_use_id").and_then(Value::as_str);
                            if tool_use_id
                                .is_some_and(|id| !seen_tool_results.insert(id.to_string()))
                            {
                                continue;
                            }
                            let tname = tool_use_id
                                .and_then(|id| tool_id_to_name.get(id))
                                .map(String::as_str)
                                .unwrap_or("unknown");
                            let sz = match blk_obj.get("content") {
                                Some(Value::String(s)) => s.len() as u64,
                                Some(other) if !other.is_null() => {
                                    serde_json::to_string(other).map_or(0, |s| s.len() as u64)
                                }
                                _ => 0,
                            };
                            if sz >= LARGE_TOOL_MIN_BYTES {
                                let entry = file_large_by_tool
                                    .entry(tname.to_string())
                                    .or_insert((0, 0));
                                entry.0 += 1;
                                entry.1 += sz;
                                acc.large_tool_calls += 1;
                                acc.large_tool_bytes += sz;
                            }
                        }
                        _ => {}
                    }
                }
            }

            if !ts_opt.is_some_and(|ts| (cutoff_ts..=now_ts).contains(&ts)) {
                continue;
            }
            let Some(u) = msg.get("usage").and_then(Value::as_object) else {
                continue;
            };
            let turn = ClaudeAuditTurn {
                model: msg
                    .get("model")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown")
                    .to_string(),
                finished: msg.get("stop_reason").and_then(Value::as_str).is_some(),
                fresh: u.get("input_tokens").and_then(Value::as_u64).unwrap_or(0),
                read: u
                    .get("cache_read_input_tokens")
                    .and_then(Value::as_u64)
                    .unwrap_or(0),
                write: u
                    .get("cache_creation_input_tokens")
                    .and_then(Value::as_u64)
                    .unwrap_or(0),
                output: u.get("output_tokens").and_then(Value::as_u64).unwrap_or(0),
            };
            if turn.fresh == 0 && turn.read == 0 && turn.write == 0 && turn.output == 0 {
                continue;
            }
            if let Some(id) = msg
                .get("id")
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
            {
                match messages.entry(id.to_string()) {
                    Entry::Vacant(slot) => {
                        slot.insert((audited.len(), turn));
                    }
                    Entry::Occupied(mut slot) => {
                        let old = &mut slot.get_mut().1;
                        if prefer_claude_snapshot(
                            turn.finished,
                            turn.output,
                            old.finished,
                            old.output,
                        ) {
                            *old = turn;
                        }
                    }
                }
            } else {
                acc.add_turn(turn.model, turn.fresh, turn.read, turn.write, turn.output);
            }
        }
        audited.push((path, acc, file_large_by_tool));
    }

    for (owner, turn) in messages.into_values() {
        audited[owner]
            .1
            .add_turn(turn.model, turn.fresh, turn.read, turn.write, turn.output);
    }
    let mut large_by_tool: HashMap<String, (u64, u64)> = HashMap::new();
    let mut sessions = Vec::new();
    for (path, acc, file_large_by_tool) in audited {
        if acc.turns > 0 {
            for (tname, (calls, bytes)) in file_large_by_tool {
                let entry = large_by_tool.entry(tname).or_insert((0, 0));
                entry.0 += calls;
                entry.1 += bytes;
            }
            sessions.push(acc.into_row("claude", home_short(&path, home), now_ts, true));
        }
    }

    let large_tools: Vec<LargeToolRow> = large_by_tool
        .into_iter()
        .map(|(tool_name, (calls, bytes))| LargeToolRow {
            app_type: "claude".to_string(),
            tool_name,
            calls,
            bytes,
            estimated_tokens: bytes / 4,
            avg_bytes: bytes.checked_div(calls).unwrap_or(0),
        })
        .collect();

    let summary = raw_tool_summary("claude", files_scanned, &sessions, &large_tools);
    (summary, sessions, large_tools)
}

fn audit_codex_dir(
    codex_dir: &Path,
    home: &Path,
    cutoff_ts: i64,
    now_ts: i64,
) -> (
    Option<ToolAuditSummary>,
    Vec<SessionAuditRow>,
    Vec<LargeToolRow>,
) {
    let mut files = Vec::new();
    for sub in ["sessions", "archived_sessions"] {
        let dir = codex_dir.join(sub);
        if dir.is_dir() {
            collect_files_recursive(&dir, &codex_rollout_file::is_rollout_file, &mut files);
        }
    }
    if files.is_empty() {
        return (None, Vec::new(), Vec::new());
    }
    let files = codex_rollout_file::dedupe_siblings(files);
    let rollout_index = build_rollout_index(&files);

    let mut files_scanned = 0usize;
    let mut large_by_tool: HashMap<String, (u64, u64)> = HashMap::new();
    let mut sessions = Vec::new();

    for path in files {
        let Ok(meta) = std::fs::metadata(&path) else {
            continue;
        };
        let mtime = file_mtime_secs(&meta);
        if mtime < cutoff_ts {
            continue;
        }
        let Ok(mut reader) = codex_rollout_file::open_reader(&path) else {
            continue;
        };
        files_scanned += 1;

        let mut acc = SessionAcc {
            session_id: path
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or_default()
                .trim_end_matches(".jsonl")
                .to_string(),
            file_bytes: meta.len(),
            ..Default::default()
        };
        let mut call_id_to_name: HashMap<String, String> = HashMap::new();
        let mut candidate_outputs: Vec<(i64, String, u64)> = Vec::new();
        let mut meta_ts: Option<i64> = None;
        let mut raw_buf = Vec::with_capacity(8192);
        let mut line_index = 0usize;

        while let Ok(Some(line_len_usize)) = codex_rollout_file::read_line_capped(
            &mut reader,
            &mut raw_buf,
            codex_rollout_file::MAX_LINE_BYTES,
        ) {
            if raw_buf.is_empty() {
                continue;
            }
            line_index += 1;
            let line_len = line_len_usize as u64;
            let line = String::from_utf8_lossy(&raw_buf);

            if line_index <= 3 || line.contains("\"session_meta\"") {
                if let Ok(obj) = serde_json::from_str::<Value>(&line) {
                    if obj.get("type").and_then(Value::as_str) == Some("session_meta") {
                        if let Some(ts) = obj
                            .get("timestamp")
                            .and_then(Value::as_str)
                            .and_then(parse_ts_secs)
                        {
                            meta_ts = Some(meta_ts.map_or(ts, |prev| prev.min(ts)));
                        }
                        if let Some(payload) = obj.get("payload").and_then(Value::as_object) {
                            if let Some(id) = payload.get("id").and_then(Value::as_str) {
                                if !id.is_empty() {
                                    acc.session_id = id.to_string();
                                }
                            }
                            if acc.project_label.is_none() {
                                if let Some(cwd) = payload.get("cwd").and_then(Value::as_str) {
                                    acc.project_label = label_from_cwd(cwd);
                                }
                            }
                        }
                    }
                }
            }

            let maybe_call = line.contains("\"function_call\"")
                || line.contains("\"custom_tool_call\"")
                || line.contains("\"local_shell_call\"");
            let maybe_large_output = line_len >= LARGE_TOOL_MIN_BYTES
                && (line.contains("\"function_call_output\"")
                    || line.contains("\"custom_tool_call_output\""));

            if maybe_call || maybe_large_output {
                if let Ok(obj) = serde_json::from_str::<Value>(&line) {
                    if let Some(payload) = obj.get("payload").and_then(Value::as_object) {
                        match payload.get("type").and_then(Value::as_str) {
                            Some("function_call" | "custom_tool_call") => {
                                if let (Some(cid), Some(name)) = (
                                    payload.get("call_id").and_then(Value::as_str),
                                    payload.get("name").and_then(Value::as_str),
                                ) {
                                    if !cid.is_empty() && !name.is_empty() {
                                        call_id_to_name.insert(cid.to_string(), name.to_string());
                                    }
                                }
                                continue;
                            }
                            Some("local_shell_call") => {
                                if let Some(cid) = payload.get("call_id").and_then(Value::as_str) {
                                    if !cid.is_empty() {
                                        call_id_to_name
                                            .insert(cid.to_string(), "local_shell".to_string());
                                    }
                                }
                                continue;
                            }
                            Some(ptype @ ("function_call_output" | "custom_tool_call_output"))
                                if line_len >= LARGE_TOOL_MIN_BYTES =>
                            {
                                let ts_opt = obj
                                    .get("timestamp")
                                    .and_then(Value::as_str)
                                    .and_then(parse_ts_secs);
                                if let Some(ts) =
                                    ts_opt.filter(|ts| (cutoff_ts..=now_ts).contains(ts))
                                {
                                    let tool_name = payload
                                        .get("call_id")
                                        .and_then(Value::as_str)
                                        .and_then(|cid| call_id_to_name.get(cid))
                                        .map(String::as_str)
                                        .unwrap_or(ptype);
                                    candidate_outputs.push((ts, tool_name.to_string(), line_len));
                                }
                                continue;
                            }
                            _ => {}
                        }
                    }
                }
            }
        }

        if let Ok((session_id, turns)) = read_codex_audit_usage(&path, &rollout_index) {
            if let Some(session_id) = session_id {
                acc.session_id = session_id;
            }
            if let Some(ts) = meta_ts {
                acc.observe_ts(ts);
            }
            // Earliest non-replayed turn timestamp (used to exclude forked parent replay outputs).
            let min_own_ts = meta_ts
                .or_else(|| turns.iter().map(|t| t.timestamp).min())
                .unwrap_or(cutoff_ts);
            for turn in turns {
                acc.observe_ts(turn.timestamp);
                if (cutoff_ts..=now_ts).contains(&turn.timestamp) {
                    acc.add_turn(
                        turn.model,
                        turn.fresh_input,
                        turn.cache_read,
                        turn.cache_write,
                        turn.output,
                    );
                }
            }
            if acc.turns > 0 {
                for (ts, tool_name, bytes) in candidate_outputs {
                    if ts < min_own_ts {
                        continue;
                    }
                    let entry = large_by_tool.entry(tool_name).or_insert((0, 0));
                    entry.0 += 1;
                    entry.1 += bytes;
                    acc.large_tool_calls += 1;
                    acc.large_tool_bytes += bytes;
                }
                sessions.push(acc.into_row("codex", home_short(&path, home), now_ts, true));
            }
        }
    }

    let large_tools: Vec<LargeToolRow> = large_by_tool
        .into_iter()
        .map(|(tool_name, (calls, bytes))| LargeToolRow {
            app_type: "codex".to_string(),
            tool_name,
            calls,
            bytes,
            estimated_tokens: bytes / 4,
            avg_bytes: bytes.checked_div(calls).unwrap_or(0),
        })
        .collect();

    let summary = raw_tool_summary("codex", files_scanned, &sessions, &large_tools);
    (summary, sessions, large_tools)
}

/// Supplement the audit with session-level context bloat metrics for Observatory's other local apps
/// (e.g., OpenCode, Gemini CLI, Pi, Antigravity, Kimi, MiniMax, etc.) from `proxy_request_logs`.
fn audit_db_apps(
    db: &Database,
    cutoff_ts: i64,
    now_ts: i64,
    exclude_apps: &HashSet<String>,
    app_filter: Option<&str>,
) -> Result<(Vec<ToolAuditSummary>, Vec<SessionAuditRow>), AppError> {
    let fresh_input = fresh_input_sql("l");
    let mut per_tool: BTreeMap<String, (u64, u64, u64, u64, u64, u64)> = BTreeMap::new();
    let mut per_session: HashMap<(String, String), (SessionAcc, bool)> = HashMap::new();

    db.with_read_connection(|conn| -> Result<(), AppError> {
        let effective = crate::services::usage_stats::effective_usage_log_filter_for_range(
            conn,
            "l",
            (cutoff_ts > 0).then_some(cutoff_ts),
            Some(now_ts),
        )?;
        let app_expr = "CASE WHEN l.app_type = 'claude-desktop' THEN 'claude' ELSE l.app_type END";
        let sql = format!(
            "SELECT {app_expr} AS app_norm,
                    COALESCE(NULLIF(TRIM(l.session_id), ''), l.request_id) AS sid,
                    NULLIF(TRIM(l.session_id), '') IS NOT NULL AS has_sid,
                    l.model,
                    ({fresh_input}) AS unc_in,
                    l.cache_read_tokens,
                    l.cache_creation_tokens,
                    l.output_tokens,
                    l.created_at
             FROM proxy_request_logs l
             WHERE l.created_at BETWEEN ?1 AND ?2 AND (?3 IS NULL OR {app_expr} = ?3) AND {effective}"
        );
        let mut stmt = conn
            .prepare(&sql)
            .map_err(|e| AppError::Database(e.to_string()))?;
        let mut rows = stmt
            .query(rusqlite::params![cutoff_ts, now_ts, app_filter])
            .map_err(|e| AppError::Database(e.to_string()))?;
        while let Some(row) = rows.next().map_err(|e| AppError::Database(e.to_string()))? {
            let app_type: String = row.get(0).map_err(|e| AppError::Database(e.to_string()))?;
            if exclude_apps.contains(app_type.as_str()) {
                continue;
            }
            let sid: String = row.get(1).map_err(|e| AppError::Database(e.to_string()))?;
            let has_sid: bool = row.get(2).unwrap_or(false);
            let model: String = row.get(3).map_err(|e| AppError::Database(e.to_string()))?;
            let unc = row.get::<_, i64>(4).unwrap_or(0).max(0) as u64;
            let cr = row.get::<_, i64>(5).unwrap_or(0).max(0) as u64;
            let cw = row.get::<_, i64>(6).unwrap_or(0).max(0) as u64;
            let out = row.get::<_, i64>(7).unwrap_or(0).max(0) as u64;
            let ts = row.get::<_, i64>(8).unwrap_or(now_ts);
            let tot = unc
                .saturating_add(cr)
                .saturating_add(cw)
                .saturating_add(out);

            let t_entry = per_tool
                .entry(app_type.clone())
                .or_insert((0, 0, 0, 0, 0, 0));
            t_entry.0 = t_entry.0.saturating_add(tot);
            t_entry.1 = t_entry.1.saturating_add(1);
            t_entry.2 = t_entry.2.saturating_add(cr);
            t_entry.3 = t_entry.3.saturating_add(cw);
            t_entry.4 = t_entry.4.saturating_add(unc);
            t_entry.5 = t_entry.5.saturating_add(out);

            let entry = per_session
                .entry((app_type, sid.clone()))
                .or_insert_with(|| {
                    (
                        SessionAcc {
                            session_id: sid,
                            ..Default::default()
                        },
                        has_sid,
                    )
                });
            entry.1 |= has_sid;
            entry.0.observe_ts(ts);
            entry.0.add_turn(model, unc, cr, cw, out);
        }
        Ok(())
    })?;

    let tools = per_tool
        .into_iter()
        .filter(|(_, (_, turns, ..))| *turns > 0)
        .map(|(app_type, (tot, turns, cr, cw, unc, out))| {
            let ctx = unc.saturating_add(cr).saturating_add(cw);
            ToolAuditSummary {
                app_type,
                source_kind: "database".to_string(),
                files_scanned: 0,
                total_tokens: tot,
                turns,
                avg_context_tokens: ctx / turns,
                cache_read_tokens: cr,
                cache_write_tokens: cw,
                uncached_input_tokens: unc,
                output_tokens: out,
                large_tool_calls: 0,
                large_tool_bytes: 0,
            }
        })
        .collect();

    let sessions = per_session
        .into_iter()
        .map(|((app_type, sid), (acc, has_sid))| {
            let display = format!("{app_type} · {sid}");
            acc.into_row(&app_type, display, now_ts, has_sid)
        })
        .collect();

    Ok((tools, sessions))
}

fn measure_markdown_file(path: &Path) -> Option<(u64, u64, u64)> {
    let meta = std::fs::metadata(path).ok()?;
    let bytes = meta.len();
    let file = File::open(path).ok()?;
    let mut reader = BufReader::with_capacity(64 * 1024, file);
    let mut buf = Vec::with_capacity(4096);
    let mut lines = 0u64;
    let mut max_line_bytes = 0u64;
    while let Ok(Some(total_len)) = codex_rollout_file::read_line_capped(
        &mut reader,
        &mut buf,
        codex_rollout_file::MAX_LINE_BYTES,
    ) {
        lines += 1;
        let line_len = if buf.is_empty() {
            total_len as u64
        } else {
            buf.iter()
                .rev()
                .skip_while(|&&b| b == b'\n' || b == b'\r')
                .count() as u64
        };
        if line_len > max_line_bytes {
            max_line_bytes = line_len;
        }
    }
    Some((bytes, lines, max_line_bytes))
}

fn severity_for_bytes(bytes: u64, warn: u64, critical: u64) -> &'static str {
    if bytes >= critical {
        "critical"
    } else if bytes >= warn {
        "warning"
    } else {
        "ok"
    }
}

fn audit_instruction_files(
    home: &Path,
    claude_dir: &Path,
    codex_dir: &Path,
    gemini_dir: &Path,
    scan_dirs: &[String],
) -> Vec<MarkdownAuditRow> {
    let global_candidates = [
        home.join("AGENTS.md"),
        home.join("CLAUDE.md"),
        home.join("GEMINI.md"),
        claude_dir.join("CLAUDE.md"),
        claude_dir.join("DONE.md"),
        codex_dir.join("AGENTS.md"),
        gemini_dir.join("GEMINI.md"),
    ];

    let mut canonical_paths: HashSet<PathBuf> = HashSet::new();
    for candidate in global_candidates {
        if candidate.is_file() {
            let resolved = std::fs::canonicalize(&candidate).unwrap_or(candidate);
            canonical_paths.insert(resolved);
        }
    }

    for raw_dir in scan_dirs {
        let base = expand_user_path(raw_dir, home);
        if !base.is_dir() {
            continue;
        }
        let mut visited = 0usize;
        let mut stack: Vec<(PathBuf, usize)> = vec![(base, 0)];
        'walk: while let Some((dir, depth)) = stack.pop() {
            let Ok(entries) = std::fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.flatten() {
                visited += 1;
                if visited > MAX_ENTRIES_PER_SCAN_DIR {
                    break 'walk;
                }
                let Ok(ft) = entry.file_type() else {
                    continue;
                };
                if ft.is_symlink() {
                    continue;
                }
                let name = entry.file_name();
                let name_str = name.to_string_lossy();
                let path = entry.path();
                if ft.is_dir() {
                    if depth < MAX_SCAN_DIR_DEPTH
                        && !name_str.starts_with('.')
                        && !SKIP_DIRS.contains(&name_str.as_ref())
                    {
                        stack.push((path, depth + 1));
                    }
                } else if ft.is_file() {
                    let upper = name_str.to_ascii_uppercase();
                    if TARGET_MD_NAMES.contains(&upper.as_str()) {
                        let resolved = std::fs::canonicalize(&path).unwrap_or(path);
                        canonical_paths.insert(resolved);
                    }
                }
            }
        }
    }

    let mut rows = Vec::new();
    for path in canonical_paths {
        let Some((bytes, lines, max_line_bytes)) = measure_markdown_file(&path) else {
            continue;
        };
        let file_name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default()
            .to_string();
        rows.push(MarkdownAuditRow {
            path: home_short(&path, home),
            file_name,
            bytes,
            lines,
            max_line_bytes,
            estimated_tokens: bytes / 4,
            severity: severity_for_bytes(bytes, MD_WARN_BYTES, MD_CRITICAL_BYTES).to_string(),
        });
    }
    rows.sort_by(|a, b| b.bytes.cmp(&a.bytes).then_with(|| a.path.cmp(&b.path)));
    rows
}

fn parse_automation_status(toml_path: &Path) -> String {
    const MAX_AUTOMATION_TOML_BYTES: u64 = 1024 * 1024;
    let Ok(meta) = std::fs::symlink_metadata(toml_path) else {
        return "unknown".to_string();
    };
    if !meta.file_type().is_file() || meta.len() > MAX_AUTOMATION_TOML_BYTES {
        return "unknown".to_string();
    }
    let Ok(text) = std::fs::read_to_string(toml_path) else {
        return "unknown".to_string();
    };
    if let Ok(parsed) = toml::from_str::<toml::Value>(&text) {
        if let Some(status) = parsed.get("status").and_then(|v| v.as_str()) {
            let clean = status.trim();
            if !clean.is_empty() {
                return clean.to_string();
            }
        }
    }
    for line in text.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("status") {
            if let Some((_, val)) = rest.split_once('=') {
                let clean = val.trim().trim_matches('"').trim_matches('\'');
                if !clean.is_empty() {
                    return clean.to_string();
                }
            }
        }
    }
    "unknown".to_string()
}

fn audit_memory_files(
    home: &Path,
    claude_dir: &Path,
    codex_dir: &Path,
) -> Vec<AutomationMemoryRow> {
    let mut rows = Vec::new();

    // 1. Codex automations: ~/.codex/automations/*/automation.toml + memory.md
    let auto_dir = codex_dir.join("automations");
    if let Ok(entries) = std::fs::read_dir(&auto_dir) {
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() || !ft.is_dir() {
                continue;
            }
            let dir = entry.path();
            let toml_path = dir.join("automation.toml");
            let mem_path = dir.join("memory.md");
            let toml_is_file =
                std::fs::symlink_metadata(&toml_path).is_ok_and(|m| m.file_type().is_file());
            let mem_meta = std::fs::symlink_metadata(&mem_path)
                .ok()
                .filter(|m| m.file_type().is_file());
            if !toml_is_file && mem_meta.is_none() {
                continue;
            }
            let name = dir
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("unknown")
                .to_string();
            let status = if toml_is_file {
                parse_automation_status(&toml_path)
            } else {
                "unknown".to_string()
            };
            let bytes = mem_meta.map(|m| m.len()).unwrap_or(0);
            rows.push(AutomationMemoryRow {
                source: "codex".to_string(),
                name,
                status,
                bytes,
                estimated_tokens: bytes / 4,
                path: home_short(&mem_path, home),
                severity: severity_for_bytes(bytes, AUTO_WARN_BYTES, AUTO_CRITICAL_BYTES)
                    .to_string(),
            });
        }
    }

    // 2. Claude Code project auto-memory: ~/.claude/projects/*/memory/*.md
    let claude_projects = claude_dir.join("projects");
    if let Ok(entries) = std::fs::read_dir(&claude_projects) {
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() || !ft.is_dir() {
                continue;
            }
            let proj_dir = entry.path();
            let mem_dir = proj_dir.join("memory");
            if !std::fs::symlink_metadata(&mem_dir).is_ok_and(|m| m.file_type().is_dir()) {
                continue;
            }
            let proj_name = proj_dir
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("project")
                .to_string();
            let Ok(mem_files) = std::fs::read_dir(&mem_dir) else {
                continue;
            };
            let mut total_bytes = 0u64;
            let mut file_count = 0usize;
            for mf in mem_files.flatten() {
                let Ok(mft) = mf.file_type() else {
                    continue;
                };
                if mft.is_symlink() || !mft.is_file() {
                    continue;
                }
                let mp = mf.path();
                if mp.extension().and_then(|e| e.to_str()) == Some("md") {
                    if let Ok(meta) = std::fs::symlink_metadata(&mp) {
                        total_bytes = total_bytes.saturating_add(meta.len());
                        file_count += 1;
                    }
                }
            }
            if file_count > 0 {
                rows.push(AutomationMemoryRow {
                    source: "claude".to_string(),
                    name: format!("{proj_name} ({file_count} files)"),
                    status: "active".to_string(),
                    bytes: total_bytes,
                    estimated_tokens: total_bytes / 4,
                    path: home_short(&mem_dir, home),
                    severity: severity_for_bytes(total_bytes, AUTO_WARN_BYTES, AUTO_CRITICAL_BYTES)
                        .to_string(),
                });
            }
        }
    }

    rows.sort_by(|a, b| b.bytes.cmp(&a.bytes).then_with(|| a.name.cmp(&b.name)));
    rows
}

fn fmt_tok_short(n: u64) -> String {
    if n >= 1_000_000_000 {
        format!("{:.2}B", n as f64 / 1e9)
    } else if n >= 1_000_000 {
        format!("{:.1}M", n as f64 / 1e6)
    } else if n >= 1_000 {
        format!("{:.1}k", n as f64 / 1e3)
    } else {
        n.to_string()
    }
}

fn fmt_bytes_short(b: u64) -> String {
    if b >= 1_000_000_000 {
        format!("{:.2} GB", b as f64 / 1e9)
    } else if b >= 1_000_000 {
        format!("{:.1} MB", b as f64 / 1e6)
    } else if b >= 1_000 {
        format!("{:.1} KB", b as f64 / 1e3)
    } else {
        format!("{b} B")
    }
}

/// Run a complete read-only local Token & Context Bloat audit.
pub fn run_audit(db: &Database, query: &TokenAuditQuery) -> Result<TokenAuditReport, AppError> {
    let home = get_home_dir();
    let claude_dir = get_claude_config_dir();
    let codex_dir = crate::codex_config::get_codex_config_dir();
    run_audit_with_roots(db, query, &home, &claude_dir, &codex_dir)
}

pub(crate) fn run_audit_with_roots(
    db: &Database,
    query: &TokenAuditQuery,
    home: &Path,
    claude_dir: &Path,
    codex_dir: &Path,
) -> Result<TokenAuditReport, AppError> {
    let started = Instant::now();
    let days = match query.days {
        Some(0) => 0,
        Some(d) => d.clamp(1, 90),
        None => 7,
    };
    let top_n = query.top.unwrap_or(10).clamp(3, 50);
    let app_filter = query
        .app_type
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let scan_dirs = match &query.scan_dirs {
        Some(custom) => normalize_scan_dirs(custom),
        None => load_scan_dirs(db)?,
    };

    let now_ts = Utc::now().timestamp();
    let cutoff_ts = if days == 0 {
        0
    } else {
        now_ts.saturating_sub((days as i64) * 86_400)
    };

    let mut tools = Vec::new();
    let mut sessions = Vec::new();
    let mut large_tools = Vec::new();
    let mut files_scanned = 0usize;

    // 1. Claude Code raw JSONL audit
    if app_filter.is_none_or(|a| a == "claude") {
        let (summary, s_rows, lt_rows) = audit_claude_dir(claude_dir, home, cutoff_ts, now_ts);
        if let Some(s) = summary {
            files_scanned += s.files_scanned;
            tools.push(s);
        }
        sessions.extend(s_rows);
        large_tools.extend(lt_rows);
    }

    // 2. Codex raw JSONL / .jsonl.zst audit
    if app_filter.is_none_or(|a| a == "codex") {
        let (summary, s_rows, lt_rows) = audit_codex_dir(codex_dir, home, cutoff_ts, now_ts);
        if let Some(s) = summary {
            files_scanned += s.files_scanned;
            tools.push(s);
        }
        sessions.extend(s_rows);
        large_tools.extend(lt_rows);
    }

    // Fall back to imported detail when the raw audit has no counts for that app.
    let raw_apps = tools
        .iter()
        .map(|tool| tool.app_type.clone())
        .collect::<HashSet<_>>();
    if app_filter.is_none_or(|app| !raw_apps.contains(app)) {
        let (db_tools, db_sessions) = audit_db_apps(db, cutoff_ts, now_ts, &raw_apps, app_filter)?;
        tools.extend(db_tools);
        sessions.extend(db_sessions);
    }

    tools.sort_by_key(|a| std::cmp::Reverse(a.total_tokens));
    sessions.sort_by_key(|a| std::cmp::Reverse(a.total_tokens));
    large_tools.sort_by_key(|a| std::cmp::Reverse(a.bytes));

    let immortal_count = sessions.iter().filter(|s| s.immortal).count();
    let top_sessions: Vec<SessionAuditRow> = sessions.into_iter().take(top_n).collect();
    let top_large_tools: Vec<LargeToolRow> = large_tools.iter().take(top_n).cloned().collect();

    let total_tokens: u64 = tools.iter().map(|t| t.total_tokens).sum();
    let total_turns: u64 = tools.iter().map(|t| t.turns).sum();
    let total_context_tokens: u64 = tools
        .iter()
        .map(|t| {
            t.uncached_input_tokens
                .saturating_add(t.cache_read_tokens)
                .saturating_add(t.cache_write_tokens)
        })
        .sum();
    let avg_context_tokens = total_context_tokens.checked_div(total_turns).unwrap_or(0);
    let (_, cache_hit_rate) = derive_real_total_and_hit_rate(
        tools.iter().map(|t| t.uncached_input_tokens).sum(),
        0,
        tools.iter().map(|t| t.cache_write_tokens).sum(),
        tools.iter().map(|t| t.cache_read_tokens).sum(),
    );
    let cache_hit_rate = cache_hit_rate * 100.0;
    let large_tool_calls: u64 = large_tools.iter().map(|t| t.calls).sum();
    let large_tool_bytes: u64 = large_tools.iter().map(|t| t.bytes).sum();

    // 4. Instruction & Shared Markdown files
    let gemini_dir = if home == get_home_dir().as_path() {
        crate::gemini_config::get_gemini_dir()
    } else {
        home.join(".gemini")
    };
    let markdown_files =
        audit_instruction_files(home, claude_dir, codex_dir, &gemini_dir, &scan_dirs);
    let static_markdown_bytes: u64 = markdown_files.iter().map(|m| m.bytes).sum();

    // 5. Codex Automation & Claude Auto-Memory files
    let automations = audit_memory_files(home, claude_dir, codex_dir);
    let automation_memory_bytes: u64 = automations.iter().map(|a| a.bytes).sum();

    let critical_md = markdown_files
        .iter()
        .filter(|m| m.severity == "critical")
        .count();
    let warn_md = markdown_files
        .iter()
        .filter(|m| m.severity == "warning")
        .count();
    let critical_auto = automations
        .iter()
        .filter(|a| a.severity == "critical")
        .count();
    let warn_auto = automations
        .iter()
        .filter(|a| a.severity == "warning")
        .count();

    // Compute 0..=100 Context Health Score and record exact deductions for UI display.
    let mut score: i32 = 100;
    let mut score_breakdown: Vec<ScoreDeduction> = Vec::new();
    let mut deduct = |id: &str, label: String, points: u8| {
        score -= points as i32;
        score_breakdown.push(ScoreDeduction {
            id: id.to_string(),
            label,
            points,
        });
    };

    if avg_context_tokens >= 180_000 {
        deduct("avg_context", "单轮上下文 ≥180k".to_string(), 28);
    } else if avg_context_tokens >= IMMORTAL_AVG_CTX {
        deduct("avg_context", "单轮上下文 ≥100k".to_string(), 16);
    } else if avg_context_tokens >= 70_000 {
        deduct("avg_context", "单轮上下文 ≥70k".to_string(), 6);
    }
    if immortal_count >= 3 {
        deduct(
            "immortal_sessions",
            format!("{immortal_count} 个不朽会话"),
            18,
        );
    } else if immortal_count >= 1 {
        deduct(
            "immortal_sessions",
            format!("{immortal_count} 个不朽会话"),
            9,
        );
    }
    if critical_md > 0 {
        deduct("markdown_size", format!("{critical_md} 个文档超 50 KB"), 18);
    } else if warn_md > 0 {
        deduct("markdown_size", format!("{warn_md} 个文档偏大"), 6);
    }
    if critical_auto > 0 {
        deduct(
            "automation_memory",
            format!("{critical_auto} 个记忆超 50 KB"),
            14,
        );
    } else if warn_auto > 0 {
        deduct(
            "automation_memory",
            format!("{warn_auto} 个记忆超 20 KB"),
            6,
        );
    }
    if large_tool_bytes >= 50_000_000 {
        deduct("large_tool_outputs", "大输出 ≥50 MB".to_string(), 16);
    } else if large_tool_bytes >= 5_000_000 {
        deduct("large_tool_outputs", "大输出 ≥5 MB".to_string(), 8);
    } else if large_tool_calls >= 20 {
        deduct("large_tool_outputs", "大输出 ≥20 次".to_string(), 4);
    }
    let health_score = score.clamp(12, 100) as u8;

    let checks = vec![
        AuditCheckItem {
            id: "context_per_turn".to_string(),
            status: if avg_context_tokens > 150_000 {
                "critical"
            } else if avg_context_tokens > IMMORTAL_AVG_CTX {
                "warning"
            } else {
                "ok"
            }
            .to_string(),
            metric_value: if total_turns > 0 {
                format!("{} / 轮", fmt_tok_short(avg_context_tokens))
            } else {
                "暂无数据".to_string()
            },
            summary: if avg_context_tokens > IMMORTAL_AVG_CTX {
                format!("检测到 {immortal_count} 个长周期/高基数会话，建议写 10 行交接后新开会话或执行 /compact。")
            } else {
                "单轮平均上下文处于健康水位，Prefill 速度与额度利用率良好。".to_string()
            },
        },
        AuditCheckItem {
            id: "markdown_size".to_string(),
            status: if critical_md > 0 {
                "critical"
            } else if warn_md > 0 {
                "warning"
            } else {
                "ok"
            }
            .to_string(),
            metric_value: if critical_md > 0 {
                format!(
                    "{critical_md} 个超 50 KB（最大 {}）",
                    fmt_bytes_short(markdown_files[0].bytes)
                )
            } else if warn_md > 0 {
                format!("{warn_md} 个偏大 (20–50 KB)")
            } else {
                "全部达标".to_string()
            },
            summary: if critical_md > 0 {
                "大型规则/任务板文档禁止冷启动整文件加载，建议改为 ≤150 行索引 + rg 按需切片。"
                    .to_string()
            } else {
                "全局与工作区常驻 Markdown 文档体积精简。".to_string()
            },
        },
        AuditCheckItem {
            id: "automation_memory".to_string(),
            status: if critical_auto > 0 {
                "critical"
            } else if warn_auto > 0 {
                "warning"
            } else {
                "ok"
            }
            .to_string(),
            metric_value: if critical_auto > 0 {
                format!("{critical_auto} 个超 50 KB")
            } else if warn_auto > 0 {
                format!("{warn_auto} 个超 20 KB")
            } else {
                "全部受控".to_string()
            },
            summary: if critical_auto + warn_auto > 0 {
                "定时任务 memory.md 或自动记忆体积过大，建议滚动保留最近 10 次运行并归档旧记录。"
                    .to_string()
            } else {
                "自动化任务记忆文件体量均在安全窗口内。".to_string()
            },
        },
        AuditCheckItem {
            id: "large_tool_outputs".to_string(),
            status: if large_tool_bytes >= 50_000_000 {
                "critical"
            } else if large_tool_bytes >= 5_000_000 {
                "warning"
            } else {
                "ok"
            }
            .to_string(),
            metric_value: if large_tool_calls > 0 {
                format!(
                    "{large_tool_calls} 次 · {}",
                    fmt_bytes_short(large_tool_bytes)
                )
            } else {
                "0 次大输出".to_string()
            },
            summary: if large_tool_bytes >= 5_000_000 {
                "大段测试/编译日志进入上下文后会在后续轮次反复重传，建议 `| tail -n 80` 或重定向到临时文件。".to_string()
            } else {
                "未发现大规模未过滤工具输出倾倒。".to_string()
            },
        },
    ];

    let elapsed = started.elapsed();
    let scan_duration_ms = elapsed.as_millis().min(u64::MAX as u128) as u64;
    let _ = Duration::from_millis(scan_duration_ms);

    Ok(TokenAuditReport {
        days,
        scanned_at: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(now_ts),
        scan_duration_ms,
        files_scanned,
        scan_dirs,
        health_score,
        score_breakdown,
        total_tokens,
        total_turns,
        avg_context_tokens,
        cache_hit_rate,
        large_tool_calls,
        large_tool_bytes,
        static_markdown_bytes,
        automation_memory_bytes,
        tools,
        top_sessions,
        large_tools: top_large_tools,
        markdown_files,
        automations,
        checks,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn copied_history_of_a_forked_claude_session_counts_once() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let project = home.join(".claude/projects/demo");
        std::fs::create_dir_all(&project).unwrap();
        let now = Utc::now();
        let message = |id: &str, session: &str| {
            serde_json::json!({
                "timestamp": (now - chrono::Duration::hours(1)).to_rfc3339(),
                "sessionId": session,
                "message": {
                    "id": id, "model": "claude-opus-4-6", "stop_reason": "end_turn",
                    "content": [{"type": "tool_result", "tool_use_id": format!("tool-{id}"), "content": "x".repeat(12_000)}],
                    "usage": {"input_tokens": 100, "output_tokens": 10}
                }
            })
            .to_string()
        };
        std::fs::write(
            project.join("parent.jsonl"),
            [message("m1", "parent"), message("m2", "parent")].join("\n"),
        )
        .unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        std::fs::write(
            project.join("fork.jsonl"),
            [
                message("m1", "fork"),
                message("m2", "fork"),
                message("m3", "fork"),
            ]
            .join("\n"),
        )
        .unwrap();

        let now_ts = now.timestamp();
        let (summary, sessions, large_tools) =
            audit_claude_dir(&home.join(".claude"), home, now_ts - 86_400, now_ts);
        let summary = summary.unwrap();
        assert_eq!(summary.turns, 3);
        assert_eq!(summary.total_tokens, 330);
        assert_eq!(large_tools.iter().map(|tool| tool.calls).sum::<u64>(), 3);
        let turns = |id: &str| {
            sessions
                .iter()
                .find(|session| session.session_id == id)
                .map(|session| session.turns)
        };
        assert_eq!((turns("parent"), turns("fork")), (Some(2), Some(1)));
    }

    #[test]
    fn audits_claude_codex_markdown_and_automations_read_only() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let claude_dir = home.join(".claude");
        let codex_dir = home.join(".codex");
        let workspace = home.join("code").join("demo");
        std::fs::create_dir_all(claude_dir.join("projects").join("demo-proj")).unwrap();
        std::fs::create_dir_all(codex_dir.join("sessions").join("2026")).unwrap();
        std::fs::create_dir_all(codex_dir.join("automations").join("nightly-triage")).unwrap();
        std::fs::create_dir_all(&workspace).unwrap();

        let now = Utc::now();
        let recent_ts = (now - chrono::Duration::hours(2)).to_rfc3339();
        let old_first_ts = (now - chrono::Duration::days(14)).to_rfc3339();

        // 1. Claude JSONL with 14-day span, deduplicated message id, and >=10KB tool_result
        let big_output = "x".repeat(12_000);
        let claude_log = claude_dir
            .join("projects")
            .join("demo-proj")
            .join("sess-1.jsonl");
        let mut f = File::create(&claude_log).unwrap();
        writeln!(
            f,
            "{}",
            serde_json::json!({
                "timestamp": old_first_ts,
                "sessionId": "claude-s1",
                "cwd": workspace.to_string_lossy(),
                "message": {
                    "content": [{"type": "tool_use", "id": "tu-1", "name": "Bash"}]
                }
            })
        )
        .unwrap();
        writeln!(
            f,
            "{}",
            serde_json::json!({
                "timestamp": recent_ts,
                "sessionId": "claude-s1",
                "message": {
                    "content": [{"type": "tool_result", "tool_use_id": "tu-1", "content": big_output}]
                }
            })
        )
        .unwrap();
        let usage_line = serde_json::json!({
            "timestamp": recent_ts,
            "sessionId": "claude-s1",
            "message": {
                "id": "msg-dup",
                "model": "claude-opus-4-6",
                "usage": {
                    "input_tokens": 5_000,
                    "cache_creation_input_tokens": 10_000,
                    "cache_read_input_tokens": 140_000,
                    "output_tokens": 2_000
                }
            }
        });
        // The final snapshot replaces the streamed one.
        writeln!(f, "{usage_line}").unwrap();
        let mut final_line = usage_line;
        final_line["message"]["stop_reason"] = serde_json::json!("end_turn");
        final_line["message"]["usage"]["output_tokens"] = serde_json::json!(9_000);
        writeln!(f, "{final_line}").unwrap();

        // 2. Codex JSONL with tool call name attribution, token_count dedupe, and >=10KB output
        let codex_log = codex_dir
            .join("sessions")
            .join("2026")
            .join("rollout-test.jsonl");
        let mut cf = File::create(&codex_log).unwrap();
        writeln!(
            cf,
            "{}",
            serde_json::json!({
                "timestamp": recent_ts,
                "type": "session_meta",
                "payload": {"id": "codex-s1", "cwd": workspace.to_string_lossy()}
            })
        )
        .unwrap();
        writeln!(
            cf,
            "{}",
            serde_json::json!({
                "timestamp": recent_ts,
                "type": "turn_context",
                "payload": {"model": "gpt-5.3-codex"}
            })
        )
        .unwrap();
        writeln!(
            cf,
            "{}",
            serde_json::json!({
                "timestamp": recent_ts,
                "payload": {"type": "function_call", "call_id": "call-1", "name": "shell_command"}
            })
        )
        .unwrap();
        writeln!(
            cf,
            "{}",
            serde_json::json!({
                "timestamp": recent_ts,
                "payload": {"type": "function_call_output", "call_id": "call-1", "output": big_output}
            })
        )
        .unwrap();
        let codex_tok = serde_json::json!({
            "timestamp": recent_ts,
            "type": "event_msg",
            "payload": {
                "type": "token_count",
                "info": {
                    "total_token_usage": {"input_tokens": 120_000, "cached_input_tokens": 110_000, "output_tokens": 1_500},
                    "last_token_usage": {"input_tokens": 120_000, "cached_input_tokens": 110_000, "output_tokens": 1_500}
                }
            }
        });
        writeln!(cf, "{codex_tok}").unwrap();
        writeln!(cf, "{codex_tok}").unwrap();
        let cumulative = serde_json::json!({
            "timestamp": recent_ts,
            "type": "event_msg",
            "payload": {"type": "token_count", "info": {
                "total_token_usage": {"input_tokens": 130_000, "cached_input_tokens": 112_000, "output_tokens": 2_000}
            }}
        });
        writeln!(cf, "{cumulative}").unwrap();
        let last_only = serde_json::json!({
            "timestamp": recent_ts,
            "type": "event_msg",
            "payload": {"type": "token_count", "info": {
                "last_token_usage": {"input_tokens": 500, "output_tokens": 20}
            }}
        });
        writeln!(cf, "{last_only}").unwrap();
        writeln!(cf, "{last_only}").unwrap();

        // 3. Oversized BOARD.md with a giant single line
        let board_md = workspace.join("BOARD.md");
        std::fs::write(&board_md, format!("# Board\n{}\n", "a".repeat(60_000))).unwrap();

        // 4. Bloated Codex automation memory.md
        let auto_dir = codex_dir.join("automations").join("nightly-triage");
        std::fs::write(auto_dir.join("automation.toml"), "status = \"active\"\n").unwrap();
        std::fs::write(auto_dir.join("memory.md"), "m".repeat(55_000)).unwrap();

        let db = Database::memory().unwrap();
        let report = run_audit_with_roots(
            &db,
            &TokenAuditQuery {
                days: Some(7),
                top: Some(8),
                app_type: None,
                scan_dirs: Some(vec!["~/code".to_string()]),
            },
            home,
            &claude_dir,
            &codex_dir,
        )
        .unwrap();

        assert_eq!(report.files_scanned, 2);
        assert_eq!(report.total_turns, 5);
        assert_eq!(report.total_tokens, 164_000 + 132_000 + 1_040);
        assert!((report.cache_hit_rate - (252_000.0 / 286_000.0 * 100.0)).abs() < 1e-9);
        assert_eq!(report.tools.len(), 2);
        assert_eq!(report.top_sessions.len(), 2);
        let claude_sess = report
            .top_sessions
            .iter()
            .find(|s| s.session_id == "claude-s1")
            .unwrap();
        assert!(claude_sess.immortal);
        assert!(claude_sess.age_days >= 14);
        assert_eq!(claude_sess.large_tool_calls, 1);

        assert_eq!(report.large_tool_calls, 2);
        assert!(report
            .large_tools
            .iter()
            .any(|t| t.app_type == "claude" && t.tool_name == "Bash"));
        assert!(report
            .large_tools
            .iter()
            .any(|t| t.app_type == "codex" && t.tool_name == "shell_command"));

        assert_eq!(report.markdown_files.len(), 1);
        assert_eq!(report.markdown_files[0].severity, "critical");
        assert_eq!(report.markdown_files[0].max_line_bytes, 60_000);

        assert_eq!(report.automations.len(), 1);
        assert_eq!(report.automations[0].status, "active");
        assert_eq!(report.automations[0].severity, "critical");
        assert!(report.health_score < 60);
        let deducted: i32 = report.score_breakdown.iter().map(|d| d.points as i32).sum();
        assert_eq!(
            report.health_score,
            (100 - deducted).clamp(12, 100) as u8,
            "score_breakdown must account for every deducted point"
        );
        assert!(report
            .score_breakdown
            .iter()
            .any(|d| d.id == "markdown_size"));
    }

    #[test]
    fn codex_custom_tool_call_attributes_large_output_name() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let claude_dir = home.join(".claude");
        let codex_dir = home.join(".codex");
        std::fs::create_dir_all(codex_dir.join("sessions").join("2026")).unwrap();

        let recent_ts = (Utc::now() - chrono::Duration::hours(1)).to_rfc3339();
        let codex_log = codex_dir
            .join("sessions")
            .join("2026")
            .join("rollout-custom.jsonl");
        let mut cf = File::create(&codex_log).unwrap();
        writeln!(
            cf,
            "{}",
            serde_json::json!({
                "timestamp": recent_ts,
                "type": "response_item",
                "payload": {"type": "custom_tool_call", "call_id": "c-patch", "name": "apply_patch", "input": "function_call_output mention"}
            })
        )
        .unwrap();
        writeln!(
            cf,
            "{}",
            serde_json::json!({
                "timestamp": recent_ts,
                "type": "response_item",
                "payload": {"type": "custom_tool_call_output", "call_id": "c-patch", "output": "z".repeat(12_000)}
            })
        )
        .unwrap();
        writeln!(
            cf,
            "{}",
            serde_json::json!({
                "timestamp": recent_ts,
                "type": "event_msg",
                "payload": {"type": "token_count", "info": {
                    "last_token_usage": {"input_tokens": 10_000, "output_tokens": 500}
                }}
            })
        )
        .unwrap();

        let db = Database::memory().unwrap();
        let report = run_audit_with_roots(
            &db,
            &TokenAuditQuery {
                days: Some(7),
                app_type: Some("codex".to_string()),
                scan_dirs: Some(vec![]),
                ..Default::default()
            },
            home,
            &claude_dir,
            &codex_dir,
        )
        .unwrap();
        assert_eq!(report.large_tool_calls, 1);
        assert_eq!(report.large_tools[0].tool_name, "apply_patch");
    }

    #[test]
    fn save_scan_dirs_persists_quietly_without_advancing_data_epoch() {
        let db = Database::memory().unwrap();
        let before = db.data_epoch();
        let saved = save_scan_dirs(
            &db,
            &[
                "~/code/".to_string(),
                "  ~/code ".to_string(),
                "~/work".to_string(),
            ],
        )
        .unwrap();
        assert_eq!(saved, vec!["~/code", "~/work"]);
        assert_eq!(load_scan_dirs(&db).unwrap(), vec!["~/code", "~/work"]);
        assert_eq!(db.data_epoch(), before);
    }

    #[test]
    fn uses_imported_codex_usage_when_the_logs_are_missing() {
        let home = tempfile::tempdir().unwrap();
        let db = Database::memory().unwrap();
        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO proxy_request_logs
                (request_id, provider_id, app_type, model, input_tokens, output_tokens,
                 latency_ms, status_code, created_at, cache_read_tokens)
                VALUES ('local', 'p', 'codex', 'gpt', 100, 30, 0, 200, ?1, 50)",
                [Utc::now().timestamp() - 60],
            )?;
            Ok::<_, AppError>(())
        })
        .unwrap();
        let result = run_audit_with_roots(
            &db,
            &TokenAuditQuery {
                app_type: Some("codex".to_string()),
                ..Default::default()
            },
            home.path(),
            &home.path().join(".claude"),
            &home.path().join(".codex"),
        )
        .unwrap();
        assert_eq!(result.total_turns, 1);
        assert_eq!(result.tools[0].source_kind, "database");
        assert_eq!(result.total_tokens, 130);
        assert_eq!(result.cache_hit_rate, 50.0);
    }

    #[test]
    fn zero_days_audits_all_time_history() {
        let home = tempfile::tempdir().unwrap();
        let db = Database::memory().unwrap();
        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO proxy_request_logs
                (request_id, provider_id, app_type, model, input_tokens, output_tokens,
                 latency_ms, status_code, created_at, cache_read_tokens)
                VALUES ('ancient', 'p', 'codex', 'gpt', 200, 40, 0, 200, ?1, 0)",
                [Utc::now().timestamp() - 120 * 86_400],
            )?;
            Ok::<_, AppError>(())
        })
        .unwrap();
        let bounded = run_audit_with_roots(
            &db,
            &TokenAuditQuery {
                days: Some(30),
                app_type: Some("codex".to_string()),
                ..Default::default()
            },
            home.path(),
            &home.path().join(".claude"),
            &home.path().join(".codex"),
        )
        .unwrap();
        assert_eq!(bounded.total_turns, 0);

        let all_time = run_audit_with_roots(
            &db,
            &TokenAuditQuery {
                days: Some(0),
                app_type: Some("codex".to_string()),
                ..Default::default()
            },
            home.path(),
            &home.path().join(".claude"),
            &home.path().join(".codex"),
        )
        .unwrap();
        assert_eq!(all_time.days, 0);
        assert_eq!(all_time.total_turns, 1);
        assert_eq!(all_time.total_tokens, 240);
    }
}
