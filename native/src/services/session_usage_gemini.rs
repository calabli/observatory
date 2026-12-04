//! Usage tracking for the Gemini CLI session logs
//!
//! Extracts the exact token usage from
//! ~/.gemini/tmp/<project_hash>/chats/session-*.json(l).
//!
//! ## Data flow
//! ```text
//! ~/.gemini/tmp/*/chats/session-*.json(l) -> full parse -> cost calculation -> proxy_request_logs table
//! ```
//!
//! ## Differences to the Claude/Codex parsers
//! - The old JSON is a single object; the new JSONL is replayed record by record into the same messages array
//!   (see [`crate::session_manager::providers::gemini::parse_session_document`])
//! - No delta computation needed: the tokens fields are independent per-message values
//! - No state recovery needed: they do not depend on the accumulated values of the previous message
//! - Deduplication comes for free: every message has a unique id field

use crate::database::{lock_conn, Database};
use crate::error::AppError;
use crate::gemini_config::get_gemini_dir;
use crate::proxy::usage::calculator::CostCalculator;
use crate::proxy::usage::parser::TokenUsage;
use crate::services::session_usage::{
    estimated_latency_ms, metadata_modified_nanos, parse_timestamp_millis,
    update_sync_state_on_conn, SessionPricingCache, SessionSyncResult,
};
use crate::services::usage_stats::{should_skip_session_insert, DedupKey};
use crate::session_manager::providers::gemini::{is_session_file, parse_session_document};
use rust_decimal::Decimal;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

/// The token data extracted from a Gemini message
#[derive(Debug)]
struct GeminiTokens {
    input: u32,
    output: u32,
    cached: u32,
    thoughts: u32,
}

const LATENCY_BACKFILL_KEY: &str = "gemini:latency-backfill-v1";
const EFFORT_BACKFILL_SETTING: &str = "gemini_effort_backfill_v1";

/// Sync the Gemini usage data (from the JSON session logs)
pub fn sync_gemini_usage(db: &Database) -> Result<SessionSyncResult, AppError> {
    let gemini_dir = get_gemini_dir();

    let files = collect_gemini_session_files(&gemini_dir);

    let mut result = SessionSyncResult {
        imported: 0,
        skipped: 0,
        files_scanned: files.len() as u32,
        suspected_duplicates: 0,
        deferred_files: 0,
        errors: vec![],
    };

    if db.get_setting(EFFORT_BACKFILL_SETTING)?.is_none() {
        let backfilled =
            crate::services::session_usage_agy::backfill_agy_and_gemini_efforts(db, false)?;
        result.imported += backfilled as u32;
        db.set_setting(EFFORT_BACKFILL_SETTING, "1")?;
    }

    if files.is_empty() {
        return Ok(result);
    }

    let cursors = crate::services::session_usage::load_sync_cursors(db)?;
    let needs_latency_backfill = !cursors.contains_key(LATENCY_BACKFILL_KEY);

    for file_path in &files {
        let cursor = if needs_latency_backfill {
            None
        } else {
            cursors.get(file_path.to_string_lossy().as_ref())
        };
        match sync_single_gemini_file(db, file_path, cursor) {
            Ok((imported, skipped)) => {
                result.imported += imported;
                result.skipped += skipped;
            }
            Err(e) => {
                let msg = format!("Gemini 会话文件解析失败 {}: {e}", file_path.display());
                log::warn!("[GEMINI-SYNC] {msg}");
                result.errors.push(msg);
            }
        }
    }
    if needs_latency_backfill && result.errors.is_empty() {
        let conn = lock_conn!(db.conn);
        update_sync_state_on_conn(&conn, LATENCY_BACKFILL_KEY, 0, 0)?;
    }

    if result.imported > 0 {
        log::info!(
            "[GEMINI-SYNC] 同步完成: 导入 {} 条, 跳过 {} 条, 扫描 {} 个文件",
            result.imported,
            result.skipped,
            result.files_scanned
        );
    }

    Ok(result)
}

/// Collect all the Gemini session JSON files
fn collect_gemini_session_files(gemini_dir: &Path) -> Vec<PathBuf> {
    let mut files = Vec::new();

    let tmp_dir = gemini_dir.join("tmp");
    if !tmp_dir.is_dir() {
        return files;
    }

    // Walk tmp/<project_hash>/chats/session-*.json(l)
    let project_dirs = match fs::read_dir(&tmp_dir) {
        Ok(entries) => entries,
        Err(_) => return files,
    };

    for entry in project_dirs.flatten() {
        let chats_dir = entry.path().join("chats");
        if !chats_dir.is_dir() {
            continue;
        }

        let chat_files = match fs::read_dir(&chats_dir) {
            Ok(entries) => entries,
            Err(_) => continue,
        };

        for file_entry in chat_files.flatten() {
            let path = file_entry.path();
            let is_session = path
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with("session-"))
                && is_session_file(&path);
            if is_session {
                files.push(path);
            }
        }
    }

    files
}

/// Sync a single Gemini session JSON file and return (imported, skipped).
///
/// `last_modified` comes from the cursors the caller prefetched in bulk (see
/// [`crate::services::session_usage::load_sync_cursors`]).
fn sync_single_gemini_file(
    db: &Database,
    file_path: &Path,
    cursor: Option<&crate::services::session_usage::SyncCursor>,
) -> Result<(u32, u32), AppError> {
    let file_path_str = file_path.to_string_lossy().to_string();

    // Fetch the file metadata
    let metadata = fs::metadata(file_path)
        .map_err(|e| AppError::Config(format!("无法读取文件元数据: {e}")))?;
    let file_modified = metadata_modified_nanos(&metadata);
    let file_size = metadata.len() as i64;
    let last_modified = cursor.map_or(0, |c| c.last_modified);
    let last_byte_offset = cursor.and_then(|c| c.last_byte_offset);

    // Skip the file only when mtime and file size both match (or legacy cursor with no recorded size).
    if file_modified <= last_modified
        && (last_byte_offset.is_none() || last_byte_offset == Some(file_size))
    {
        return Ok((0, 0));
    }

    // Read and parse the whole JSON file
    let content = fs::read_to_string(file_path)
        .map_err(|e| AppError::Config(format!("无法读取文件: {e}")))?;
    let value = parse_session_document(&content)
        .ok_or_else(|| AppError::Config("JSON 解析失败".to_string()))?;

    // Extract the top level sessionId
    let session_id = value
        .get("sessionId")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    // Walk the messages array
    let messages = match value.get("messages").and_then(|v| v.as_array()) {
        Some(msgs) => msgs,
        None => return Ok((0, 0)),
    };

    let mut imported: u32 = 0;
    let mut skipped: u32 = 0;
    let mut gemini_msg_count: i64 = 0;

    // Writing: one file is one transaction and the lock is taken once. Before it was one lock
    // acquisition plus an autocommit per message, which meant O(N) lock round trips when an
    // active session was fully re-read in every round; the cursor and the data advance atomically
    // in the same transaction, a failure in between rolls both back and the next round is
    // covered by the request_id conflict update that re-imports the rows.
    let conn = lock_conn!(db.conn);
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| AppError::Database(format!("启动 Gemini 会话导入事务失败: {e}")))?;
    // The same file repeatedly hits a few models: cache the price lookups per transaction (including the misses).
    let mut pricing_cache = SessionPricingCache::default();
    let mut prev_user_ms: Option<i64> = None;
    for msg in messages {
        let msg_type = msg.get("type").and_then(|t| t.as_str());
        if msg_type == Some("user") {
            prev_user_ms = msg
                .get("timestamp")
                .and_then(|v| v.as_str())
                .and_then(parse_timestamp_millis);
            continue;
        }
        // Only messages with type == "gemini" are processed
        if msg_type != Some("gemini") {
            prev_user_ms = None;
            continue;
        }

        let start_ms = prev_user_ms.take();

        // Extract the tokens object
        let tokens_obj = match msg.get("tokens") {
            Some(t) if t.is_object() => t,
            _ => continue,
        };

        let tokens = parse_gemini_tokens(tokens_obj);
        if tokens.input == 0 && tokens.output == 0 && tokens.thoughts == 0 && tokens.cached == 0 {
            continue; // Skip the empty token messages that are all zero
        }

        gemini_msg_count += 1;

        // Extract the message id and the model
        let message_id = msg.get("id").and_then(|v| v.as_str()).unwrap_or("unknown");
        let model = msg
            .get("model")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown");
        let timestamp = msg.get("timestamp").and_then(|v| v.as_str());
        // Skip latency estimation when `toolCalls` are attached because Gemini CLI writes
        // a single message timestamp that may include local shell/tool execution time.
        let has_tool_calls = msg
            .get("toolCalls")
            .and_then(|v| v.as_array())
            .is_some_and(|calls| !calls.is_empty());
        let latency_ms = if has_tool_calls {
            0
        } else {
            start_ms
                .zip(timestamp.and_then(parse_timestamp_millis))
                .and_then(|(s, e)| estimated_latency_ms(s, e))
                .unwrap_or(0)
        };

        // Generate a unique request_id
        let session_id_str = session_id.as_deref().unwrap_or("unknown");
        let request_id = format!("gemini_session:{session_id_str}:{message_id}");

        match insert_gemini_session_entry_on_conn(
            &tx,
            &request_id,
            &tokens,
            model,
            session_id.as_deref(),
            timestamp,
            latency_ms,
            &mut pricing_cache,
        ) {
            Ok(true) => imported += 1,
            Ok(false) => skipped += 1,
            Err(e) => {
                log::warn!("[GEMINI-SYNC] 插入失败 ({}): {e}", request_id);
                skipped += 1;
            }
        }
    }

    // Update the sync state: committed atomically in the same transaction as the data.
    crate::services::session_usage::update_sync_state_with_size_on_conn(
        &tx,
        &file_path_str,
        file_modified,
        gemini_msg_count,
        Some(file_size),
    )?;
    tx.commit()
        .map_err(|e| AppError::Database(format!("提交 Gemini 会话导入事务失败: {e}")))?;

    Ok((imported, skipped))
}

/// Extract the token data from a tokens JSON object
fn parse_gemini_tokens(tokens: &serde_json::Value) -> GeminiTokens {
    GeminiTokens {
        input: tokens.get("input").and_then(|v| v.as_u64()).unwrap_or(0) as u32,
        output: tokens.get("output").and_then(|v| v.as_u64()).unwrap_or(0) as u32,
        cached: tokens.get("cached").and_then(|v| v.as_u64()).unwrap_or(0) as u32,
        thoughts: tokens.get("thoughts").and_then(|v| v.as_u64()).unwrap_or(0) as u32,
    }
}

/// Insert a single Gemini session record into proxy_request_logs (a convenience wrapper that
/// takes the lock itself, used by the tests;
/// the production path uses [`insert_gemini_session_entry_on_conn`] and reuses the
/// file-level transaction and the pricing cache)
#[cfg(test)]
fn insert_gemini_session_entry(
    db: &Database,
    request_id: &str,
    tokens: &GeminiTokens,
    model: &str,
    session_id: Option<&str>,
    timestamp: Option<&str>,
) -> Result<bool, AppError> {
    let conn = lock_conn!(db.conn);
    let mut pricing_cache = SessionPricingCache::default();
    insert_gemini_session_entry_on_conn(
        &conn,
        request_id,
        tokens,
        model,
        session_id,
        timestamp,
        0,
        &mut pricing_cache,
    )
}

/// Insert a single Gemini session record; the caller is responsible for the lock / transaction.
#[allow(clippy::too_many_arguments)]
fn insert_gemini_session_entry_on_conn(
    conn: &rusqlite::Connection,
    request_id: &str,
    tokens: &GeminiTokens,
    model: &str,
    session_id: Option<&str>,
    timestamp: Option<&str>,
    latency_ms: i64,
    pricing_cache: &mut SessionPricingCache,
) -> Result<bool, AppError> {
    let created_at = timestamp
        .and_then(|ts| {
            chrono::DateTime::parse_from_rfc3339(ts)
                .ok()
                .map(|dt| dt.timestamp())
        })
        .unwrap_or_else(|| {
            SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0)
        });

    // Merge the thoughts into the output (the thinking tokens are billed as output)
    let output_tokens = tokens.output + tokens.thoughts;
    let (base_model, reasoning_effort) =
        crate::services::session_usage_agy::split_model_and_effort(model);
    let stored_model = if base_model.is_empty() {
        model.to_string()
    } else {
        base_model
    };

    let dedup_key = DedupKey {
        app_type: "gemini",
        model: &stored_model,
        input_tokens: tokens.input,
        output_tokens,
        cache_read_tokens: tokens.cached,
        cache_creation_tokens: 0,
        created_at,
    };
    if should_skip_session_insert(conn, request_id, &dedup_key)? {
        return Ok(false);
    }

    // Compute the cost
    let usage = TokenUsage {
        input_tokens: tokens.input,
        output_tokens,
        cache_read_tokens: tokens.cached,
        cache_creation_tokens: 0,
        cache_creation_1h_tokens: 0,
        model: Some(stored_model.clone()),
        message_id: None,
    };

    let pricing = pricing_cache
        .get_for_provider(conn, "_gemini_session", model)
        .cloned()
        .or_else(|| {
            if stored_model != model {
                pricing_cache
                    .get_for_provider(conn, "_gemini_session", &stored_model)
                    .cloned()
            } else {
                None
            }
        });
    let multiplier = Decimal::from(1);
    let (input_cost, output_cost, cache_read_cost, cache_creation_cost, total_cost) =
        match pricing.as_ref() {
            Some(p) => {
                let cost = CostCalculator::calculate_for_app("gemini", &usage, p, multiplier);
                (
                    cost.input_cost.to_string(),
                    cost.output_cost.to_string(),
                    cost.cache_read_cost.to_string(),
                    cost.cache_creation_cost.to_string(),
                    cost.total_cost.to_string(),
                )
            }
            None => (
                "0".to_string(),
                "0".to_string(),
                "0".to_string(),
                "0".to_string(),
                "0".to_string(),
            ),
        };

    // Use an UPSERT: a new record is inserted, an existing one gets its tokens and cost updated (a full re-read of Gemini may carry updated values)
    conn.execute(
        "INSERT INTO proxy_request_logs (
            request_id, provider_id, app_type, model, request_model, reasoning_effort,
            input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
            input_cost_usd, output_cost_usd, cache_read_cost_usd, cache_creation_cost_usd, total_cost_usd,
            latency_ms, first_token_ms, status_code, error_message, session_id,
            provider_type, is_streaming, cost_multiplier, created_at, data_source
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25)
        ON CONFLICT(request_id) DO UPDATE SET
            model = excluded.model,
            request_model = excluded.request_model,
            reasoning_effort = excluded.reasoning_effort,
            input_tokens = excluded.input_tokens,
            output_tokens = excluded.output_tokens,
            cache_read_tokens = excluded.cache_read_tokens,
            input_cost_usd = excluded.input_cost_usd,
            output_cost_usd = excluded.output_cost_usd,
            cache_read_cost_usd = excluded.cache_read_cost_usd,
            cache_creation_cost_usd = excluded.cache_creation_cost_usd,
            total_cost_usd = excluded.total_cost_usd,
            latency_ms = CASE WHEN excluded.latency_ms > 0 THEN excluded.latency_ms ELSE latency_ms END
        WHERE input_tokens != excluded.input_tokens
           OR output_tokens != excluded.output_tokens
           OR cache_read_tokens != excluded.cache_read_tokens
           OR model != excluded.model
           OR COALESCE(reasoning_effort, '') != COALESCE(excluded.reasoning_effort, '')
           OR (excluded.latency_ms > 0 AND latency_ms != excluded.latency_ms)",
        rusqlite::params![
            request_id,
            "_gemini_session",   // provider_id
            "gemini",            // app_type
            stored_model,
            model,               // request_model keeps raw requested model
            reasoning_effort,
            tokens.input,
            output_tokens,
            tokens.cached,
            0i64,                // cache_creation_tokens
            input_cost,
            output_cost,
            cache_read_cost,
            cache_creation_cost,
            total_cost,
            latency_ms,          // latency_ms
            Option::<i64>::None, // first_token_ms
            200i64,              // status_code
            Option::<String>::None, // error_message
            session_id.map(|s| s.to_string()),
            Some("gemini_session"), // provider_type
            1i64,                // is_streaming
            "1.0",               // cost_multiplier
            created_at,
            "gemini_session",    // data_source
        ],
    )
    .map_err(|e| AppError::Database(format!("插入 Gemini 会话日志失败: {e}")))?;

    // changes() > 0 means a row was inserted or updated, == 0 means the values are exactly the same (no actual change)
    let changed = conn.changes() > 0;
    Ok(changed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_collect_gemini_session_files_nonexistent() {
        let files = collect_gemini_session_files(Path::new("/nonexistent/path"));
        assert!(files.is_empty());
    }

    #[test]
    fn test_insert_gemini_session_skips_matching_proxy_log() -> Result<(), AppError> {
        let db = Database::memory()?;
        {
            let conn = lock_conn!(db.conn);
            conn.execute(
                "INSERT INTO proxy_request_logs (
                    request_id, provider_id, app_type, model, request_model,
                    input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
                    total_cost_usd, latency_ms, status_code, created_at, data_source
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                rusqlite::params![
                    "gemini-proxy",
                    "google",
                    "gemini",
                    "gemini-2.5-pro",
                    "gemini-2.5-pro",
                    10,
                    7,
                    1,
                    0,
                    "0.01",
                    100,
                    200,
                    1000,
                    "proxy"
                ],
            )?;
        }

        let tokens = GeminiTokens {
            input: 10,
            output: 2,
            cached: 1,
            thoughts: 5,
        };
        let inserted = insert_gemini_session_entry(
            &db,
            "gemini-session-dup",
            &tokens,
            "gemini-2.5-pro",
            Some("session-1"),
            Some("1970-01-01T00:16:45Z"),
        )?;
        assert!(!inserted);

        let conn = lock_conn!(db.conn);
        let count: i64 = conn.query_row("SELECT COUNT(*) FROM proxy_request_logs", [], |row| {
            row.get(0)
        })?;
        assert_eq!(count, 1);

        Ok(())
    }

    #[test]
    fn test_parse_gemini_tokens() {
        let json: serde_json::Value = serde_json::json!({
            "input": 8522,
            "output": 29,
            "cached": 3138,
            "thoughts": 405,
            "tool": 0,
            "total": 8956
        });
        let tokens = parse_gemini_tokens(&json);
        assert_eq!(tokens.input, 8522);
        assert_eq!(tokens.output, 29);
        assert_eq!(tokens.cached, 3138);
        assert_eq!(tokens.thoughts, 405);
        // output + thoughts = 29 + 405 = 434 (used for the billing)
        assert_eq!(tokens.output + tokens.thoughts, 434);
    }

    #[test]
    fn test_parse_gemini_tokens_missing_fields() {
        // Missing fields should return 0
        let json: serde_json::Value = serde_json::json!({
            "input": 100,
            "output": 50
        });
        let tokens = parse_gemini_tokens(&json);
        assert_eq!(tokens.input, 100);
        assert_eq!(tokens.output, 50);
        assert_eq!(tokens.cached, 0);
        assert_eq!(tokens.thoughts, 0);
    }

    #[test]
    fn test_parse_gemini_tokens_all_zero() {
        let json: serde_json::Value = serde_json::json!({
            "input": 0,
            "output": 0,
            "cached": 0,
            "thoughts": 0,
            "tool": 0,
            "total": 0
        });
        let tokens = parse_gemini_tokens(&json);
        assert_eq!(tokens.input, 0);
        assert_eq!(tokens.output, 0);
        // All zeros (including cached=0) are skipped by the sync logic
        assert!(
            tokens.input == 0 && tokens.output == 0 && tokens.thoughts == 0 && tokens.cached == 0
        );
    }

    #[test]
    fn test_parse_gemini_tokens_cache_only_not_skipped() {
        // A pure cache hit message (input/output/thoughts=0 but cached>0) must not be skipped
        let json: serde_json::Value = serde_json::json!({
            "input": 0,
            "output": 0,
            "cached": 5000,
            "thoughts": 0
        });
        let tokens = parse_gemini_tokens(&json);
        assert_eq!(tokens.cached, 5000);
        // The skip condition: it is only skipped when all four fields are 0
        let should_skip =
            tokens.input == 0 && tokens.output == 0 && tokens.thoughts == 0 && tokens.cached == 0;
        assert!(!should_skip, "纯缓存命中记录不应被跳过");
    }

    #[test]
    fn test_gemini_estimates_latency_only_without_tool_calls() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("session-timing.json");
        fs::write(
            &file,
            r#"{
              "sessionId": "gem-s1",
              "messages": [
                {"id":"u1","type":"user","timestamp":"2026-11-21T10:00:00.000Z","content":"hi"},
                {"id":"g1","type":"gemini","timestamp":"2026-11-21T10:00:05.500Z","model":"gemini-2.5-pro","tokens":{"input":1000,"output":300,"cached":0,"thoughts":100}},
                {"id":"u2","type":"user","timestamp":"2026-11-21T10:01:00.000Z","content":"run build"},
                {"id":"g2","type":"gemini","timestamp":"2026-11-21T10:01:20.000Z","model":"gemini-2.5-pro","toolCalls":[{"name":"run_shell_command"}],"tokens":{"input":1000,"output":250,"cached":0,"thoughts":0}}
              ]
            }"#,
        )
        .unwrap();
        let db = Database::memory().unwrap();
        let (imported, _) = sync_single_gemini_file(&db, &file, None).unwrap();
        assert_eq!(imported, 2);
        let conn = db.conn.lock().unwrap();
        let mut stmt = conn
            .prepare("SELECT request_id, latency_ms FROM proxy_request_logs ORDER BY request_id")
            .unwrap();
        let rows: Vec<(String, i64)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(
            rows,
            vec![
                ("gemini_session:gem-s1:g1".to_string(), 5_500),
                ("gemini_session:gem-s1:g2".to_string(), 0),
            ]
        );
    }
}
