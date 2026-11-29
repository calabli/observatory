//! Import MCode's committed token-usage projection without modifying its database.
use crate::database::{lock_conn, Database};
use crate::error::AppError;
use crate::proxy::usage::{calculator::CostCalculator, parser::TokenUsage};
use crate::services::session_usage::{SessionPricingCache, SessionSyncResult};
use crate::services::sql_helpers::INPUT_TOKEN_SEMANTICS_FRESH;
use crate::session_manager::providers::mcode;
use rusqlite::params;
use rust_decimal::Decimal;
use std::collections::HashMap;

pub fn sync_mcode_usage(db: &Database) -> Result<SessionSyncResult, AppError> {
    if !mcode::database_path().exists() {
        return Ok(SessionSyncResult::default());
    }
    let source = mcode::open_database()?;
    let mut backfilled = 0u32;
    if db.get_setting("mcode_provider_backfill_v1")?.is_none() {
        let (count, _) = backfill_mcode_providers_from_conn(db, Some(&source), false)?;
        db.set_setting("mcode_provider_backfill_v1", "1")?;
        backfilled = count as u32;
    }
    let key = format!("mcode:{}", mcode::database_path().display());
    let mut res = sync_from_database(db, &source, &key)?;
    res.imported = res.imported.saturating_add(backfilled);
    Ok(res)
}

/// Restore real `provider_id` for existing MCode rows (`_mcode_session`) using any
/// `provider/model` prefix in `proxy_request_logs` or `local_runtime_token_usage`.
pub(crate) fn backfill_mcode_providers(
    db: &Database,
    preview: bool,
) -> Result<(usize, HashMap<String, String>), AppError> {
    let source = if mcode::database_path().exists() {
        Some(mcode::open_database()?)
    } else {
        None
    };
    let res = backfill_mcode_providers_from_conn(db, source.as_ref(), preview)?;
    if !preview {
        db.set_setting("mcode_provider_backfill_v1", "1")?;
    }
    Ok(res)
}

fn extract_mcode_provider_prefix(raw: &str) -> Option<String> {
    let (provider, _) = raw.split_once('/')?;
    let trimmed = provider.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("unknown") || trimmed.starts_with('_') {
        return None;
    }
    Some(trimmed.chars().take(128).collect())
}

fn backfill_mcode_providers_from_conn(
    db: &Database,
    source: Option<&rusqlite::Connection>,
    preview: bool,
) -> Result<(usize, HashMap<String, String>), AppError> {
    let pending: Vec<(String, String, Option<String>)> = {
        let conn = lock_conn!(db.conn);
        let mut stmt = conn.prepare(
            "SELECT request_id, model, request_model FROM proxy_request_logs
             WHERE app_type = 'mcode' AND provider_id = '_mcode_session'",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
            ))
        })?;
        rows.collect::<Result<Vec<_>, _>>()?
    };
    if pending.is_empty() {
        return Ok((0, HashMap::new()));
    }

    let mut updates = Vec::new();
    let mut planned = HashMap::new();
    let mut unresolved = Vec::new();

    for (request_id, model, request_model) in pending {
        if let Some(pid) = extract_mcode_provider_prefix(&model).or_else(|| {
            request_model
                .as_deref()
                .and_then(extract_mcode_provider_prefix)
        }) {
            planned.insert(request_id.clone(), pid.clone());
            updates.push((pid, request_id));
        } else {
            unresolved.push(request_id);
        }
    }

    if !unresolved.is_empty() {
        if let Some(source_conn) = source {
            if let Ok(mut stmt) = source_conn.prepare(
                "SELECT id, session_id, model FROM local_runtime_token_usage WHERE model LIKE '%/%'",
            ) {
                let mut by_request_id = HashMap::<String, String>::new();
                if let Ok(rows) = stmt.query_map([], |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                }) {
                    for row in rows.flatten() {
                        let (id, session_id, native_model) = row;
                        if let Some(pid) = extract_mcode_provider_prefix(&native_model) {
                            by_request_id.insert(format!("mcode:{session_id}:{id}"), pid);
                        }
                    }
                }
                for request_id in unresolved {
                    if let Some(pid) = by_request_id.get(&request_id) {
                        planned.insert(request_id.clone(), pid.clone());
                        updates.push((pid.clone(), request_id));
                    }
                }
            }
        }
    }

    if updates.is_empty() {
        return Ok((0, planned));
    }
    if preview {
        return Ok((updates.len(), planned));
    }

    let mut conn = lock_conn!(db.conn);
    let tx = conn.transaction()?;
    let mut changed = 0usize;
    {
        let mut stmt = tx.prepare(
            "UPDATE proxy_request_logs
             SET provider_id = ?1
             WHERE request_id = ?2 AND app_type = 'mcode' AND provider_id = '_mcode_session'",
        )?;
        for (provider_id, request_id) in &updates {
            changed += stmt.execute(params![provider_id, request_id])?;
        }
    }
    tx.commit()?;
    Ok((changed, planned))
}

fn sync_from_database(
    db: &Database,
    source: &rusqlite::Connection,
    key: &str,
) -> Result<SessionSyncResult, AppError> {
    let mut result = SessionSyncResult::default();
    let mut conn = lock_conn!(db.conn);
    let tx = conn.transaction()?;
    let mut cursor = tx.query_row(
        "SELECT COALESCE(MAX(last_line_offset), 0) FROM session_log_sync WHERE file_path = ?1",
        [&key],
        |row| row.get::<_, i64>(0),
    )?;
    let mut query = source.prepare(
        "SELECT id, session_id, model, ts, input_tokens,
                output_tokens, reasoning_tokens, cache_read_tokens, cache_write_tokens, cost_usd
         FROM local_runtime_token_usage WHERE id > ?1 ORDER BY id",
    )?;
    let mut history = HistoryModels::prepare(source);
    // The same round repeatedly hits a few models: cache the pricing lookups per transaction.
    let mut pricing_cache = SessionPricingCache::default();
    let mut rows = query.query([cursor])?;
    result.files_scanned = 1;
    while let Some(row) = rows.next()? {
        let id: i64 = row.get(0)?;
        let session_id: String = row.get(1)?;
        let ts: i64 = row.get(3)?;
        let native_model: Option<String> = row.get(2)?;
        let (provider_id, model) = match native_model.as_deref() {
            Some(native) => match native.split_once('/') {
                Some((provider, model)) => {
                    let provider = provider.trim();
                    let pid = if !provider.is_empty() && !provider.eq_ignore_ascii_case("unknown") {
                        provider.chars().take(128).collect::<String>()
                    } else {
                        "_mcode_session".to_string()
                    };
                    (pid, model.to_string())
                }
                None => ("_mcode_session".to_string(), native.to_string()),
            },
            None => (
                "_mcode_session".to_string(),
                history
                    .lookup(&session_id, ts)
                    .unwrap_or_else(|| "unknown".into()),
            ),
        };
        let model = model.as_str();
        let usage = TokenUsage {
            input_tokens: row.get(4)?,
            output_tokens: row.get::<_, u32>(5)?.saturating_add(row.get(6)?),
            cache_read_tokens: row.get(7)?,
            cache_creation_tokens: row.get(8)?,
            cache_creation_1h_tokens: 0,
            model: Some(model.into()),
            message_id: None,
        };
        let native_cost: Option<f64> = row.get(9)?;
        let has_override = pricing_cache.has_provider_override(&tx, &provider_id, model);
        let cost = match native_cost {
            // The runtime records a native cost only when it has one. A zero
            // means "not recorded": the price list decides, like for every
            // other session source. An explicit provider override wins over native cost.
            Some(cost) if !has_override && cost.is_finite() && cost > 0.0 => cost.to_string(),
            _ => pricing_cache
                .get_for_provider(&tx, &provider_id, model)
                .map(|pricing| {
                    CostCalculator::calculate_for_app("mcode", &usage, pricing, Decimal::ONE)
                        .total_cost
                        .to_string()
                })
                .unwrap_or_else(|| "0".into()),
        };
        let request_id = format!("mcode:{session_id}:{id}");
        let changed = tx.execute(
            "INSERT OR IGNORE INTO proxy_request_logs (
                request_id, provider_id, app_type, model, request_model,
                input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
                input_cost_usd, output_cost_usd, cache_read_cost_usd, cache_creation_cost_usd,
                total_cost_usd, latency_ms, status_code, session_id, provider_type,
                is_streaming, cost_multiplier, created_at, data_source, input_token_semantics
             ) VALUES (?1, ?11, 'mcode', ?2, ?2, ?3, ?4, ?5, ?6,
                       '0', '0', '0', '0', ?7, 0, 200, ?8, 'mcode_session', 1, '1', ?9, 'mcode_session', ?10)",
            params![request_id, model, usage.input_tokens, usage.output_tokens,
                usage.cache_read_tokens, usage.cache_creation_tokens, cost, session_id,
                ts / 1000, INPUT_TOKEN_SEMANTICS_FRESH, provider_id],
        )?;
        result.imported += changed as u32;
        result.skipped += u32::from(changed == 0);
        cursor = id;
    }
    // Commit the watermark with the imported rows; pruned logs must never be reimported.
    tx.execute(
        "INSERT INTO session_log_sync (file_path, last_modified, last_line_offset, last_synced_at)
         VALUES (?1, 0, ?2, unixepoch()) ON CONFLICT(file_path) DO UPDATE SET
         last_line_offset = excluded.last_line_offset, last_synced_at = excluded.last_synced_at",
        params![key, cursor],
    )?;
    tx.commit()?;
    Ok(result)
}

/// MCode only fills the model column of a usage row when the turn carries an
/// executionModel; without it the column is NULL. The ts of a usage row is taken from
/// the timestamp of the assistant message that produced it, while the messages in the
/// pi history carry their own model, so the same message is looked up by
/// (session, timestamp). Newer histories live in pi_history_rows: when MCode writes a
/// row it copies the timestamp / role of the message into the created_at_ms / role
/// columns, so the match happens by column and only the matching message is parsed.
/// Older histories are stored as a whole in pi_history_json and are parsed once per
/// session. The desktop client additionally links
/// context_usage_telemetry.model of the display message uniquely by session and turn.
/// Whichever table does not exist is skipped.
struct HistoryModels<'a> {
    rows: Option<rusqlite::Statement<'a>>,
    legacy: Option<rusqlite::Statement<'a>>,
    desktop: Option<rusqlite::Statement<'a>>,
    legacy_by_session: HashMap<String, HashMap<i64, String>>,
}

impl<'a> HistoryModels<'a> {
    fn prepare(source: &'a rusqlite::Connection) -> Self {
        Self {
            rows: source
                .prepare(
                    "SELECT json_extract(data_json, '$.model') FROM local_runtime_pi_history_rows
                     WHERE session_id = ?1 AND created_at_ms = ?2 AND role = 'assistant'",
                )
                .ok(),
            legacy: source
                .prepare(
                    "SELECT json_extract(message.value, '$.timestamp'),
                            json_extract(message.value, '$.model')
                     FROM local_runtime_messages, json_each(pi_history_json) AS message
                     WHERE session_id = ?1 AND json_extract(message.value, '$.role') = 'assistant'",
                )
                .ok(),
            desktop: source
                .prepare(
                    "SELECT DISTINCT COALESCE(
                        NULLIF(TRIM(json_extract(m.data_json, '$.model')), ''),
                        NULLIF(TRIM(json_extract(m.data_json, '$.context_usage_telemetry.model')), '')
                     ) AS recovered_model
                     FROM local_runtime_message_rows m
                     JOIN local_runtime_token_usage u
                       ON u.session_id = m.session_id AND u.turn_id = m.turn_id
                     WHERE u.session_id = ?1 AND u.ts = ?2
                       AND u.turn_id IS NOT NULL AND TRIM(u.turn_id) <> ''
                       AND m.role = 'assistant' AND recovered_model IS NOT NULL",
                )
                .ok(),
            legacy_by_session: HashMap::new(),
        }
    }

    fn lookup(&mut self, session_id: &str, ts: i64) -> Option<String> {
        self.lookup_rows(session_id, ts)
            .or_else(|| self.lookup_legacy(session_id, ts))
            .or_else(|| self.lookup_desktop(session_id, ts))
    }

    fn lookup_rows(&mut self, session_id: &str, ts: i64) -> Option<String> {
        let mut rows = self.rows.as_mut()?.query(params![session_id, ts]).ok()?;
        while let Ok(Some(row)) = rows.next() {
            if let Some(model) = non_empty(row.get(0).ok().flatten()) {
                return Some(model);
            }
        }
        None
    }

    // Desktop display-message timestamps differ from usage timestamps. Recover only
    // when the same session and turn contain one distinct, nonempty model name.
    // A turn containing multiple models remains unknown instead of being guessed.
    fn lookup_desktop(&mut self, session_id: &str, ts: i64) -> Option<String> {
        let mut rows = self.desktop.as_mut()?.query(params![session_id, ts]).ok()?;
        let mut found: Option<String> = None;
        while let Some(row) = rows.next().ok()? {
            if let Some(model) = non_empty(row.get(0).ok().flatten()) {
                if found.as_ref().is_some_and(|previous| previous != &model) {
                    return None;
                }
                found = Some(model);
            }
        }
        found
    }

    fn lookup_legacy(&mut self, session_id: &str, ts: i64) -> Option<String> {
        if !self.legacy_by_session.contains_key(session_id) {
            let mut models = HashMap::new();
            if let Some(statement) = self.legacy.as_mut() {
                if let Ok(mut rows) = statement.query([session_id]) {
                    while let Ok(Some(row)) = rows.next() {
                        let ts = row
                            .get::<_, Option<f64>>(0)
                            .ok()
                            .flatten()
                            .filter(|ts| ts.is_finite());
                        if let (Some(ts), Some(model)) = (ts, non_empty(row.get(1).ok().flatten()))
                        {
                            models.entry(ts as i64).or_insert(model);
                        }
                    }
                }
            }
            self.legacy_by_session
                .insert(session_id.to_string(), models);
        }
        self.legacy_by_session.get(session_id)?.get(&ts).cloned()
    }
}

fn non_empty(model: Option<String>) -> Option<String> {
    model.filter(|model| !model.trim().is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn desktop_models_require_an_unambiguous_session_and_turn() {
        let source = rusqlite::Connection::open_in_memory().unwrap();
        source.execute_batch(r#"
            CREATE TABLE local_runtime_token_usage (session_id TEXT, turn_id TEXT, ts INTEGER);
            CREATE TABLE local_runtime_message_rows
                (session_id TEXT, turn_id TEXT, role TEXT, created_at_ms INTEGER, data_json TEXT);
            INSERT INTO local_runtime_token_usage VALUES
                ('s1','t1',1000),('s1','t2',2000),('s1','missing',3000),('s1','t3',4000);
            INSERT INTO local_runtime_message_rows VALUES
                ('s1','t1','assistant',900,'{"context_usage_telemetry":{"model":"MiniMax-M3.1-Flash"}}'),
                ('s1','t1','assistant',950,'{"context_usage_telemetry":{"model":"MiniMax-M3.1-Flash"}}'),
                ('s2','t1','assistant',900,'{"model":"other-session"}'),
                ('s1','t1','user',900,'{"model":"user-model"}'),
                ('s1','t2','assistant',1900,'{"model":"model-a"}'),
                ('s1','t2','assistant',1950,'{"context_usage_telemetry":{"model":"model-b"}}'),
                ('s1','t3','assistant',3900,'{"model":"  ","context_usage_telemetry":{"model":"fallback-model"}}');
        "#).unwrap();
        let mut history = HistoryModels::prepare(&source);
        assert_eq!(
            history.lookup("s1", 1000).as_deref(),
            Some("MiniMax-M3.1-Flash")
        );
        assert_eq!(history.lookup("s1", 2000), None);
        assert_eq!(history.lookup("s1", 3000), None);
        assert_eq!(
            history.lookup("s1", 4000).as_deref(),
            Some("fallback-model")
        );
    }

    #[test]
    fn mcode_usage_preserves_model_namespaces() {
        let source = rusqlite::Connection::open_in_memory().unwrap();
        source
            .execute_batch(
                "CREATE TABLE local_runtime_token_usage (
            id INTEGER PRIMARY KEY,session_id TEXT,model TEXT,ts INTEGER,input_tokens INTEGER,
            output_tokens INTEGER,reasoning_tokens INTEGER,cache_read_tokens INTEGER,
            cache_write_tokens INTEGER,cost_usd REAL);
            INSERT INTO local_runtime_token_usage VALUES
            (1,'s1','custom_provider:router/vendor/model',100000,1,2,0,0,0,0.25),
            (2,'s1','custom_provider:router/another/model',101000,1,2,0,0,0,0.5);",
            )
            .unwrap();
        let db = Database::memory().unwrap();
        assert_eq!(
            sync_from_database(&db, &source, "namespaces")
                .unwrap()
                .imported,
            2
        );
        let conn = db.conn.lock().unwrap();
        let mut query = conn.prepare("SELECT model, SUM(CAST(total_cost_usd AS REAL)) FROM proxy_request_logs GROUP BY model ORDER BY model").unwrap();
        let costs = query
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, f64>(1)?))
            })
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(
            costs,
            vec![("another/model".into(), 0.5), ("vendor/model".into(), 0.25)]
        );
    }
    #[test]
    fn mcode_usage_recovers_missing_model_from_pi_history() {
        let source = rusqlite::Connection::open_in_memory().unwrap();
        source
            .execute_batch(
                r#"CREATE TABLE local_runtime_token_usage (
            id INTEGER PRIMARY KEY,session_id TEXT,model TEXT,ts INTEGER,input_tokens INTEGER,
            output_tokens INTEGER,reasoning_tokens INTEGER,cache_read_tokens INTEGER,
            cache_write_tokens INTEGER,cost_usd REAL);
            CREATE TABLE local_runtime_pi_history_rows (
            id INTEGER PRIMARY KEY,session_id TEXT,role TEXT,created_at_ms INTEGER,data_json TEXT);
            CREATE TABLE local_runtime_messages (
            session_id TEXT PRIMARY KEY,display_messages_json TEXT,pi_history_json TEXT);
            INSERT INTO local_runtime_pi_history_rows VALUES
            (1,'s1','user',100000,'{"role":"user","timestamp":100000}'),
            (2,'s1','assistant',100000,'{"role":"assistant","provider":"minimax","model":"MiniMax-M3","timestamp":100000}');
            INSERT INTO local_runtime_messages VALUES ('s2','[]',
            '[{"role":"user","timestamp":200000},
              {"role":"assistant","model":"vendor/legacy-model","timestamp":200000},
              {"role":"assistant","model":"legacy-next","timestamp":250000}]');
            INSERT INTO local_runtime_token_usage VALUES
            (1,'s1',NULL,100000,1,2,0,0,0,NULL),
            (2,'s2',NULL,200000,1,2,0,0,0,NULL),
            (3,'s2',NULL,250000,1,2,0,0,0,NULL),
            (4,'s1',NULL,300000,1,2,0,0,0,NULL);"#,
            )
            .unwrap();
        let db = Database::memory().unwrap();
        assert_eq!(
            sync_from_database(&db, &source, "history")
                .unwrap()
                .imported,
            4
        );
        let conn = db.conn.lock().unwrap();
        let mut query = conn
            .prepare("SELECT model FROM proxy_request_logs ORDER BY created_at")
            .unwrap();
        let models = query
            .query_map([], |row| row.get::<_, String>(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        // The model name in the legacy JSON is kept as is (unlike the model column it does not strip the provider prefix); if it cannot be found it is still recorded as unknown
        assert_eq!(
            models,
            [
                "MiniMax-M3",
                "vendor/legacy-model",
                "legacy-next",
                "unknown"
            ]
        );
    }

    #[test]
    fn mcode_usage_without_a_price_stays_free_and_does_not_reimport_pruned_rows() {
        let source = rusqlite::Connection::open_in_memory().unwrap();
        source.execute_batch("CREATE TABLE local_runtime_token_usage (
            id INTEGER PRIMARY KEY,session_id TEXT,model TEXT,ts INTEGER,input_tokens INTEGER,
            output_tokens INTEGER,reasoning_tokens INTEGER,cache_read_tokens INTEGER,
            cache_write_tokens INTEGER,cost_usd REAL);
            INSERT INTO local_runtime_token_usage VALUES (1,'s1','custom_provider:test/model',100000,10,20,3,40,5,0);").unwrap();
        let db = Database::memory().unwrap();
        assert_eq!(
            sync_from_database(&db, &source, "mcode-test")
                .unwrap()
                .imported,
            1
        );
        {
            let conn = db.conn.lock().unwrap();
            let values=conn.query_row("SELECT input_tokens,output_tokens,cache_read_tokens,cache_creation_tokens,total_cost_usd FROM proxy_request_logs WHERE app_type='mcode'",[],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?,r.get::<_,i64>(2)?,r.get::<_,i64>(3)?,r.get::<_,String>(4)?))).unwrap();
            assert_eq!(values, (10, 23, 40, 5, "0".into()));
            let semantics: i64 = conn
                .query_row(
                    "SELECT input_token_semantics FROM proxy_request_logs WHERE app_type='mcode'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(semantics, INPUT_TOKEN_SEMANTICS_FRESH);
            conn.execute("DELETE FROM proxy_request_logs", []).unwrap();
        }
        assert_eq!(
            sync_from_database(&db, &source, "mcode-test")
                .unwrap()
                .imported,
            0
        );
        source.execute_batch("INSERT INTO local_runtime_token_usage VALUES (2,'s1','custom_provider:test/model',101000,1,2,0,0,0,0.25)").unwrap();
        assert_eq!(
            sync_from_database(&db, &source, "mcode-test")
                .unwrap()
                .imported,
            1
        );
    }

    /// The runtime records no cost of its own, so the price list has to decide.
    /// A record that is left free until the next backfill is a record the user
    /// sees as "unpriced".
    #[test]
    fn mcode_usage_uses_the_price_list_when_the_runtime_has_no_cost() {
        let source = rusqlite::Connection::open_in_memory().unwrap();
        source
            .execute_batch(
                "CREATE TABLE local_runtime_token_usage (
                    id INTEGER PRIMARY KEY,session_id TEXT,model TEXT,ts INTEGER,input_tokens INTEGER,
                    output_tokens INTEGER,reasoning_tokens INTEGER,cache_read_tokens INTEGER,
                    cache_write_tokens INTEGER,cost_usd REAL);
                INSERT INTO local_runtime_token_usage VALUES (1,'s1','test-priced-model',100000,10,20,3,40,5,0);",
            )
            .unwrap();
        let db = Database::memory().unwrap();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO model_pricing (model_id, display_name, input_cost_per_million,
                     output_cost_per_million, cache_read_cost_per_million,
                     cache_creation_cost_per_million)
                 VALUES ('test-priced-model', 'Test Priced Model', '1', '2', '0.1', '0.5')",
                [],
            )
            .unwrap();
        }
        assert_eq!(
            sync_from_database(&db, &source, "mcode-test")
                .unwrap()
                .imported,
            1
        );
        let conn = db.conn.lock().unwrap();
        let cost: String = conn
            .query_row(
                "SELECT total_cost_usd FROM proxy_request_logs WHERE app_type='mcode'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let cost = cost.parse::<f64>().unwrap();
        assert!(cost > 0.0, "the price list must decide, got {cost}");
    }

    /// A cost that the runtime really reports wins over the price list.
    #[test]
    fn mcode_usage_keeps_the_native_cost_when_the_runtime_reports_one() {
        let source = rusqlite::Connection::open_in_memory().unwrap();
        source
            .execute_batch(
                "CREATE TABLE local_runtime_token_usage (
                    id INTEGER PRIMARY KEY,session_id TEXT,model TEXT,ts INTEGER,input_tokens INTEGER,
                    output_tokens INTEGER,reasoning_tokens INTEGER,cache_read_tokens INTEGER,
                    cache_write_tokens INTEGER,cost_usd REAL);
                INSERT INTO local_runtime_token_usage VALUES (1,'s1','test-priced-model',100000,10,20,3,40,5,0.25);",
            )
            .unwrap();
        let db = Database::memory().unwrap();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO model_pricing (model_id, display_name, input_cost_per_million,
                     output_cost_per_million, cache_read_cost_per_million,
                     cache_creation_cost_per_million)
                 VALUES ('test-priced-model', 'Test Priced Model', '1', '2', '0.1', '0.5')",
                [],
            )
            .unwrap();
        }
        assert_eq!(
            sync_from_database(&db, &source, "mcode-test")
                .unwrap()
                .imported,
            1
        );
        let conn = db.conn.lock().unwrap();
        let cost: String = conn
            .query_row(
                "SELECT total_cost_usd FROM proxy_request_logs WHERE app_type='mcode'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(cost, "0.25");
    }

    #[test]
    fn mcode_backfill_restores_provider_id_from_source_db() {
        let source = rusqlite::Connection::open_in_memory().unwrap();
        source
            .execute_batch(
                "CREATE TABLE local_runtime_token_usage (
                    id INTEGER, session_id TEXT, model TEXT, ts INTEGER,
                    input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER,
                    cache_read_tokens INTEGER, cache_write_tokens INTEGER, cost_usd REAL
                 );
                 INSERT INTO local_runtime_token_usage VALUES (
                    42,'s-legacy','minimax-cn/MiniMax-M3.1-Flash',1700000000000,100,50,0,0,0,0.0
                 );",
            )
            .unwrap();
        let db = Database::memory().unwrap();
        db.execute_batch(
            "INSERT INTO proxy_request_logs (
                request_id, provider_id, app_type, model, request_model,
                input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
                input_cost_usd, output_cost_usd, cache_read_cost_usd, cache_creation_cost_usd,
                total_cost_usd, latency_ms, status_code, created_at, data_source
             ) VALUES
             ('mcode:s-legacy:42', '_mcode_session', 'mcode', 'MiniMax-M3.1-Flash', 'MiniMax-M3.1-Flash',
              100, 50, 0, 0, '0', '0', '0', '0', '0', 0, 200, 1700000000, 'mcode_session');",
        )
        .unwrap();

        let (preview_count, planned) =
            backfill_mcode_providers_from_conn(&db, Some(&source), true).unwrap();
        assert_eq!(preview_count, 1);
        assert_eq!(
            planned.get("mcode:s-legacy:42").map(String::as_str),
            Some("minimax-cn")
        );

        let (applied, _) = backfill_mcode_providers_from_conn(&db, Some(&source), false).unwrap();
        assert_eq!(applied, 1);

        let conn = db.conn.lock().unwrap();
        let pid: String = conn
            .query_row(
                "SELECT provider_id FROM proxy_request_logs WHERE request_id = 'mcode:s-legacy:42'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(pid, "minimax-cn");
    }
}

#[cfg(test)]
mod native_validation {
    use super::*;
    #[test]
    #[ignore = "requires the real MCode workflow in an isolated OBSERVATORY_TEST_HOME"]
    fn mcode_reads_real_sessions_and_usage() -> Result<(), AppError> {
        assert!(std::env::var("OBSERVATORY_TEST_HOME").is_ok());
        let sessions = mcode::scan_sessions();
        assert!(!sessions.is_empty());
        let mut messages = 0;
        for session in &sessions {
            messages += mcode::load_messages(session.source_path.as_deref().unwrap())
                .unwrap()
                .len();
        }
        assert!(messages >= 2);
        let db = Database::memory()?;
        let imported = sync_mcode_usage(&db)?;
        assert!(imported.imported > 0);
        assert_eq!(sync_mcode_usage(&db)?.imported, 0);
        let native = mcode::open_database()?;
        let expected=native.query_row("SELECT SUM(input_tokens), SUM(output_tokens + reasoning_tokens), SUM(cache_read_tokens), SUM(cache_write_tokens) FROM local_runtime_token_usage",[],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?,r.get::<_,i64>(2)?,r.get::<_,i64>(3)?)))?;
        let conn = lock_conn!(db.conn);
        let actual=conn.query_row("SELECT SUM(input_tokens), SUM(output_tokens), SUM(cache_read_tokens), SUM(cache_creation_tokens) FROM proxy_request_logs WHERE app_type='mcode'",[],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?,r.get::<_,i64>(2)?,r.get::<_,i64>(3)?)))?;
        assert_eq!(actual, expected);
        Ok(())
    }
}
