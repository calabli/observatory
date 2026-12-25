//! A cached, in-memory statistical projection. Native usage queries run unchanged on
//! local records plus peer snapshots. No remote record is written into native logs.
use std::sync::{Arc, LazyLock, Mutex};

use rusqlite::{params, params_from_iter, types::Value, Connection};
use serde::de::DeserializeOwned;

use crate::database::Database;
use crate::error::AppError;
use crate::services::usage_stats::provider_name_coalesce;

use super::{identity, DeviceInfo, UsageExport};

struct CachedProjection {
    /// The cache key has to distinguish "all paired devices" from "none at all",
    /// otherwise the empty selection would hit the projection that contains every device
    /// and other people's usage would be counted in.
    key: (u64, String, u64, bool, Option<Vec<String>>),
    db: Arc<Database>,
}

// Keep aggregate and one selected peer projection to avoid rebuilding each when both windows are open.
static CACHE: LazyLock<Mutex<Vec<CachedProjection>>> = LazyLock::new(|| Mutex::new(Vec::new()));

/// The paired devices' records imported into the projection schema, before this machine's
/// records are added and providers are grouped. Local writes (every few seconds while a tool is
/// in use) invalidate the projection but leave peer snapshots alone, so a rebuild copies this base
/// page by page instead of parsing and importing every snapshot again.
struct PeerBase {
    /// (database instance, local device id, peer selection, fingerprint of the peer data).
    key: (u64, String, Option<Vec<String>>, u64),
    conn: Connection,
}

static PEER_BASES: LazyLock<Mutex<Vec<PeerBase>>> = LazyLock::new(|| Mutex::new(Vec::new()));
const PEER_BASE_CAPACITY: usize = 4;

/// A selected peer as read for the projection: id, name and its snapshot payload, if any.
type PeerRow = (String, String, Option<String>);

/// Fingerprint of everything the peer import reads: each selected peer's id, name and snapshot
/// payload, or for a peer without a snapshot the size and last row of its legacy tables.
fn peer_fingerprint(read: &Connection, rows: &[PeerRow]) -> Result<u64, AppError> {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    for (id, name, payload) in rows {
        (id, name).hash(&mut hasher);
        match payload {
            Some(payload) => {
                1u8.hash(&mut hasher);
                payload.hash(&mut hasher);
            }
            None => {
                0u8.hash(&mut hasher);
                for table in ["lan_usage_events", "lan_usage_daily"] {
                    let (count, last): (i64, i64) = read
                        .query_row(
                            &format!("SELECT COUNT(*), COALESCE(MAX(rowid), 0) FROM {table} WHERE device_id = ?1"),
                            [id],
                            |r| Ok((r.get(0)?, r.get(1)?)),
                        )
                        .map_err(sql_error)?;
                    (count, last).hash(&mut hasher);
                }
            }
        }
    }
    Ok(hasher.finish())
}

/// Builds the peer base: the projection tables with the selected peers imported.
fn build_peer_base(read: &Connection, rows: Vec<PeerRow>) -> Result<Connection, AppError> {
    let mut base = Connection::open_in_memory().map_err(sql_error)?;
    let tx = base.transaction().map_err(sql_error)?;
    // Only statistics and display names are copied. No settings, keys, messages or
    // provider configurations enter the projection. Empty pricing avoids repricing
    // remote records with the receiving machine's local price list.
    for table in [
        "proxy_request_logs",
        "usage_daily_rollups",
        "providers",
        "model_pricing",
    ] {
        create_table(read, &tx, table)?;
    }
    for (id, name, payload) in rows {
        let export = if let Some(payload) = payload {
            serde_json::from_str::<UsageExport>(&payload)
                .map_err(|e| AppError::Message(e.to_string()))?
        } else {
            UsageExport {
                snapshot_version: 0,
                device: DeviceInfo {
                    device_id: id.clone(),
                    device_name: name,
                    app_version: String::new(),
                    platform: String::new(),
                    started_at: 0,
                },
                shared_app_types: None,
                events: legacy_rows(read, "lan_usage_events", &id)?,
                daily: legacy_rows(read, "lan_usage_daily", &id)?,
                daily_by_effort: None,
            }
        };
        import_peer(&tx, &export)?;
    }
    tx.commit().map_err(sql_error)?;
    Ok(base)
}

fn sql_error(error: rusqlite::Error) -> AppError {
    AppError::Database(error.to_string())
}

fn namespace(device: &str) -> String {
    let hex: String = device
        .as_bytes()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    format!("lan@{hex}|")
}

fn create_table(source: &Connection, target: &Connection, table: &str) -> Result<(), AppError> {
    let sql: String = source
        .query_row(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?1",
            [table],
            |row| row.get(0),
        )
        .map_err(sql_error)?;
    target.execute_batch(&sql).map_err(sql_error)
}

fn copy_usage_table(
    source: &Connection,
    target: &Connection,
    table: &str,
    origin: &str,
) -> Result<(), AppError> {
    let mut stmt = source
        .prepare(&format!("SELECT * FROM {table}"))
        .map_err(sql_error)?;
    let columns: Vec<String> = stmt
        .column_names()
        .iter()
        .map(|name| (*name).to_string())
        .collect();
    let placeholders = vec!["?"; columns.len()].join(",");
    let mut insert = target
        .prepare(&format!("INSERT INTO {table} VALUES ({placeholders})"))
        .map_err(sql_error)?;
    let mut rows = stmt.query([]).map_err(sql_error)?;
    while let Some(row) = rows.next().map_err(sql_error)? {
        let mut values = Vec::with_capacity(columns.len());
        for (index, name) in columns.iter().enumerate() {
            let value: Value = row.get(index).map_err(sql_error)?;
            values.push(match (name.as_str(), value) {
                // An empty provider_id has to be written the same way as in [`add_provider`],
                // otherwise the later merge by provider does not find the matching row, the provider_id
                // ends up NULL, the NOT NULL constraint is violated and building the projection fails
                // outright.
                ("provider_id", Value::Text(value)) => Value::Text(format!(
                    "{origin}{}",
                    if value.is_empty() { "_legacy" } else { &value }
                )),
                ("request_id" | "session_id", Value::Text(value)) => {
                    Value::Text(format!("{origin}{value}"))
                }
                (_, value) => value,
            });
        }
        insert
            .execute(params_from_iter(values))
            .map_err(sql_error)?;
    }
    Ok(())
}

fn add_provider(
    target: &Connection,
    origin: &str,
    id: &str,
    app: &str,
    name: &str,
) -> Result<String, AppError> {
    let provider = format!("{origin}{}", if id.is_empty() { "_legacy" } else { id });
    target
        .prepare_cached(
            "INSERT OR IGNORE INTO providers (id, app_type, name, settings_config) VALUES (?1, ?2, ?3, '{}')",
        )
        .map_err(sql_error)?
        .execute(params![
            provider,
            app,
            if name.is_empty() { "Unknown provider (legacy peer)" } else { name }
        ])
        .map_err(sql_error)?;
    Ok(provider)
}

fn import_peer(target: &Connection, export: &UsageExport) -> Result<(), AppError> {
    let origin = namespace(&export.device.device_id);
    let selection = export
        .shared_app_types
        .as_ref()
        .map(|apps| super::normalize_shared_app_types(apps));
    // Import row by row with prepared statements: for a large snapshot with tens of thousands of rows this saves the SQL parsing of every single row.
    let mut insert_event = target
        .prepare_cached(
            "INSERT OR REPLACE INTO proxy_request_logs (
                request_id, provider_id, app_type, model, request_model, pricing_model,
                session_id, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
                input_token_semantics, input_cost_usd, output_cost_usd, cache_read_cost_usd,
                cache_creation_cost_usd, total_cost_usd, latency_ms, first_token_ms, duration_ms,
                status_code, created_at, data_source, is_streaming, cost_multiplier, reasoning_effort)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22,?23,?24,?25,?26)",
        )
        .map_err(sql_error)?;
    let mut insert_daily = target
        .prepare_cached(
            "INSERT OR REPLACE INTO usage_daily_rollups (
                date, app_type, provider_id, model, request_model, pricing_model,
                request_count, success_count, input_tokens, output_tokens, cache_read_tokens,
                cache_creation_tokens, input_token_semantics, total_cost_usd, avg_latency_ms,
                reasoning_effort)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16)",
        )
        .map_err(sql_error)?;
    for row in &export.events {
        if selection
            .as_ref()
            .is_some_and(|apps| !apps.contains(&row.app_type))
        {
            continue;
        }
        let meta = &row.metadata;
        let provider = add_provider(
            target,
            &origin,
            &meta.provider_id,
            &row.app_type,
            &meta.provider_name,
        )?;
        insert_event
            .execute(params![
                format!("{origin}{}", row.request_id),
                provider,
                row.app_type,
                row.model,
                meta.request_model,
                meta.pricing_model,
                row.session_id.as_ref().map(|id| format!("{origin}{id}")),
                row.input_tokens,
                row.output_tokens,
                row.cache_read_tokens,
                row.cache_creation_tokens,
                row.input_token_semantics,
                row.input_cost_usd,
                row.output_cost_usd,
                row.cache_read_cost_usd,
                row.cache_creation_cost_usd,
                row.total_cost_usd,
                row.latency_ms,
                meta.first_token_ms,
                meta.duration_ms,
                row.status_code,
                row.created_at,
                row.data_source,
                meta.is_streaming,
                meta.cost_multiplier.as_deref().unwrap_or("1"),
                // Stored normalized so the effort filter can compare it directly.
                meta.reasoning_effort
                    .as_deref()
                    .and_then(crate::services::session_usage::normalize_reasoning_effort)
            ])
            .map_err(sql_error)?;
    }
    for row in export.daily_by_effort.as_ref().unwrap_or(&export.daily) {
        if selection
            .as_ref()
            .is_some_and(|apps| !apps.contains(&row.app_type))
        {
            continue;
        }
        let meta = &row.metadata;
        let provider = add_provider(
            target,
            &origin,
            &meta.provider_id,
            &row.app_type,
            &meta.provider_name,
        )?;
        insert_daily
            .execute(params![
                row.date,
                row.app_type,
                provider,
                row.model,
                meta.request_model.as_deref().unwrap_or(""),
                meta.pricing_model.as_deref().unwrap_or(""),
                row.request_count,
                row.success_count,
                row.input_tokens,
                row.output_tokens,
                row.cache_read_tokens,
                row.cache_creation_tokens,
                row.input_token_semantics,
                row.total_cost_usd,
                row.avg_latency_ms,
                meta.reasoning_effort
                    .as_deref()
                    .and_then(crate::services::session_usage::normalize_reasoning_effort)
                    .unwrap_or_default()
            ])
            .map_err(sql_error)?;
    }
    Ok(())
}

/// Older installed versions stored only the legacy tables. Keep that offline history
/// visible until the next successful sync replaces it with a richer snapshot.
fn legacy_rows<T: DeserializeOwned>(
    source: &Connection,
    table: &str,
    device: &str,
) -> Result<Vec<T>, AppError> {
    let mut stmt = source
        .prepare(&format!("SELECT * FROM {table} WHERE device_id = ?1"))
        .map_err(sql_error)?;
    let names: Vec<String> = stmt
        .column_names()
        .iter()
        .map(|name| {
            let mut parts = name.split('_');
            let mut camel = parts.next().unwrap_or_default().to_string();
            for part in parts {
                let mut chars = part.chars();
                if let Some(first) = chars.next() {
                    camel.extend(first.to_uppercase());
                    camel.extend(chars);
                }
            }
            camel
        })
        .collect();
    let mut rows = stmt.query([device]).map_err(sql_error)?;
    let mut result = Vec::new();
    while let Some(row) = rows.next().map_err(sql_error)? {
        let mut object = serde_json::Map::new();
        for (index, name) in names.iter().enumerate() {
            let value: Value = row.get(index).map_err(sql_error)?;
            let value = match value {
                Value::Null => serde_json::Value::Null,
                Value::Integer(value) => serde_json::json!(value),
                Value::Real(value) => serde_json::json!(value),
                Value::Text(value) => serde_json::Value::String(value),
                Value::Blob(_) => continue,
            };
            object.insert(name.clone(), value);
        }
        result.push(
            serde_json::from_value(serde_json::Value::Object(object))
                .map_err(|e| AppError::Message(e.to_string()))?,
        );
    }
    Ok(result)
}

pub fn database(db: &Database) -> Result<Arc<Database>, AppError> {
    database_selected(db, true, None)
}

/// Whether any enabled paired device has synced data (either a snapshot payload or legacy
/// event/daily tables). Without any peer data, the all-device projection holds only this
/// machine's records, so totals can come from the local database instead of rebuilding the
/// projection.
pub fn has_peer_snapshots(conn: &Connection) -> Result<bool, AppError> {
    let queryable = super::queryable_device_sql("d");
    conn.query_row(
        &format!(
            "SELECT EXISTS(
                SELECT 1 FROM lan_devices d
                WHERE {queryable}
                  AND d.device_id <> COALESCE((SELECT value FROM settings WHERE key = 'lan_device_id'), '')
                  AND (
                      EXISTS (SELECT 1 FROM lan_usage_snapshots s WHERE s.device_id = d.device_id AND s.payload IS NOT NULL)
                      OR EXISTS (SELECT 1 FROM lan_usage_events e WHERE e.device_id = d.device_id)
                      OR EXISTS (SELECT 1 FROM lan_usage_daily y WHERE y.device_id = d.device_id)
                  )
            )"
        ),
        [],
        |r| r.get(0),
    )
    .map_err(sql_error)
}

pub fn database_for_peer(db: &Database, peer_id: &str) -> Result<Arc<Database>, AppError> {
    database_selected(db, false, Some(std::slice::from_ref(&peer_id.to_owned())))
}

/// This machine plus the given paired devices.
pub fn database_for_peers(db: &Database, peers: &[String]) -> Result<Arc<Database>, AppError> {
    database_selected(db, true, Some(peers))
}

/// The given paired devices (without this machine).
pub fn database_for_peers_only(db: &Database, peers: &[String]) -> Result<Arc<Database>, AppError> {
    database_selected(db, false, Some(peers))
}

/// `peers` being `None` means "all enabled paired devices".
fn database_selected(
    db: &Database,
    include_local: bool,
    peers: Option<&[String]>,
) -> Result<Arc<Database>, AppError> {
    let device_id = identity::device_id(db)?;
    // A change of the write epoch (maintained by update_hook) means the local or the synced peer
    // data changed and the projection has to be rebuilt; it must be read before the read snapshot
    // is opened (see `Database::with_read_connection`).
    // The engine holds the instance lock and is the only writer of the database, so data_version is
    // no longer needed; on an independent read connection it would change with every commit
    // (including bookkeeping writes that do not affect the statistics) and trigger pointless
    // rebuilds.
    let epoch = db.write_epoch.load(std::sync::atomic::Ordering::Relaxed);
    // Building reads the full local detail records and the peer snapshots (a few hundred
    // milliseconds), so it runs on an independent read-only snapshot: it does not hold the write
    // connection (scans and syncs keep writing) and it does not hold the shared read
    // connection either (dashboard queries do not queue).
    db.with_private_read_snapshot(|read| {
        build_or_reuse(db, read, device_id, epoch, include_local, peers)
    })
}

fn build_or_reuse(
    db: &Database,
    read: &Connection,
    device_id: String,
    epoch: u64,
    include_local: bool,
    peers: Option<&[String]>,
) -> Result<Arc<Database>, AppError> {
    // The key holds the selected device list directly instead of encoding it as a string:
    // `None` (all) and `Some(vec![])` (none at all) are two different selections and would
    // collide once concatenated into a string.
    let key = (
        db.instance_id,
        device_id.clone(),
        epoch,
        include_local,
        peers.map(|list| list.to_vec()),
    );
    let queryable = super::queryable_device_sql("d");
    if let Some(peers) = peers {
        for peer in peers {
            let exists: bool = read
                .query_row(
                    &format!("SELECT EXISTS(SELECT 1 FROM lan_devices d WHERE d.device_id = ?1 AND {queryable})"),
                    [peer],
                    |r| r.get(0),
                )
                .map_err(sql_error)?;
            if !exists {
                return Err(AppError::Message("设备不存在或未启用".into()));
            }
        }
    }
    {
        let mut cache = CACHE.lock().map_err(|e| AppError::Message(e.to_string()))?;
        if let Some(index) = cache.iter().position(|cached| cached.key == key) {
            let entry = cache.remove(index);
            let hit = entry.db.clone();
            cache.push(entry);
            return Ok(hit);
        }
    }

    // Device set filter: `None` means all enabled queryable devices (sync + read-only).
    let peer_filter = match peers {
        None => String::new(),
        Some(list) => format!(
            " AND d.device_id IN ({})",
            list.iter()
                .map(|id| format!("'{}'", id.replace('\'', "''")))
                .collect::<Vec<_>>()
                .join(", ")
        ),
    };
    let peer_rows: Vec<PeerRow> = {
        let mut stmt = read
            .prepare(&format!(
                "SELECT d.device_id, d.device_name, s.payload FROM lan_devices d LEFT JOIN lan_usage_snapshots s ON d.device_id = s.device_id WHERE {queryable} AND d.device_id <> ?1{peer_filter} ORDER BY d.device_id"
            ))
            .map_err(sql_error)?;
        let rows = stmt
            .query_map(params![device_id], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })
            .map_err(sql_error)?;
        rows.collect::<Result<_, _>>().map_err(sql_error)?
    };
    let base_key = (
        db.instance_id,
        device_id.clone(),
        peers.map(|list| list.to_vec()),
        peer_fingerprint(read, &peer_rows)?,
    );
    let mut target = Connection::open_in_memory().map_err(sql_error)?;
    let copied_from_cache = {
        let mut bases = PEER_BASES
            .lock()
            .map_err(|e| AppError::Message(e.to_string()))?;
        if let Some(index) = bases.iter().position(|base| base.key == base_key) {
            // Promote hit to MRU so the hottest peer selection is never evicted first.
            let entry = bases.remove(index);
            bases.push(entry);
            let done = rusqlite::backup::Backup::new(&bases.last().unwrap().conn, &mut target)
                .and_then(|backup| backup.step(-1))
                .map_err(sql_error)?;
            if done != rusqlite::backup::StepResult::Done {
                return Err(AppError::Message("复制设备快照失败，请稍后重试".into()));
            }
            true
        } else {
            false
        }
    };
    if !copied_from_cache {
        // Parse and import peer snapshots outside the global cache locks so concurrent
        // projections for other device selections do not stall behind this build.
        let built = build_peer_base(read, peer_rows)?;
        let mut bases = PEER_BASES
            .lock()
            .map_err(|e| AppError::Message(e.to_string()))?;
        if let Some(index) = bases.iter().position(|base| base.key == base_key) {
            let entry = bases.remove(index);
            bases.push(entry);
        } else {
            // A base for the same selection with older peer data is never used again.
            bases.retain(|base| {
                base.key.0 != base_key.0 || base.key.1 != base_key.1 || base.key.2 != base_key.2
            });
            if bases.len() >= PEER_BASE_CAPACITY {
                bases.remove(0);
            }
            bases.push(PeerBase {
                key: base_key,
                conn: built,
            });
        }
        // One step of -1 pages copies the whole in-memory base at once.
        let done = rusqlite::backup::Backup::new(&bases.last().unwrap().conn, &mut target)
            .and_then(|backup| backup.step(-1))
            .map_err(sql_error)?;
        if done != rusqlite::backup::StepResult::Done {
            return Err(AppError::Message("复制设备快照失败，请稍后重试".into()));
        }
    }
    let tx = target.transaction().map_err(sql_error)?;
    let origin = namespace(&device_id);
    for table in ["proxy_request_logs", "usage_daily_rollups"]
        .into_iter()
        .filter(|_| include_local)
    {
        copy_usage_table(read, &tx, table, &origin)?;
        let name = provider_name_coalesce("l", "p");
        let mut providers = read.prepare(&format!("SELECT DISTINCT l.provider_id, l.app_type, {name} FROM {table} l LEFT JOIN providers p ON p.id = l.provider_id AND p.app_type = l.app_type")).map_err(sql_error)?;
        let rows = providers
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })
            .map_err(sql_error)?;
        for row in rows {
            let (id, app, name) = row.map_err(sql_error)?;
            add_provider(&tx, &origin, &id, &app, &name)?;
        }
    }
    // Provider selectors are display-name based. Combine matching names/apps across
    // machines, preserving all model/alias dimensions and normalizing mixed cache semantics.
    let fresh = crate::services::sql_helpers::fresh_input_sql("r");
    tx.execute_batch(&format!("INSERT OR IGNORE INTO providers (id, app_type, name, settings_config)
        SELECT 'group@' || hex(name), app_type, name, '{{}}' FROM providers;
        UPDATE proxy_request_logs SET provider_id = (
            SELECT 'group@' || hex(p.name) FROM providers p
            WHERE p.id = proxy_request_logs.provider_id AND p.app_type = proxy_request_logs.app_type);
        CREATE TEMP TABLE merged_rollups AS
        SELECT r.date, r.app_type, 'group@' || hex(p.name) AS provider_id,
            r.model, r.request_model, r.pricing_model,
            SUM(r.request_count) AS request_count, SUM(r.success_count) AS success_count,
            SUM({fresh}) AS input_tokens, SUM(r.output_tokens) AS output_tokens,
            SUM(r.cache_read_tokens) AS cache_read_tokens, SUM(r.cache_creation_tokens) AS cache_creation_tokens,
            2 AS input_token_semantics, CAST(SUM(CAST(r.total_cost_usd AS REAL)) AS TEXT) AS total_cost_usd,
            CAST(COALESCE(SUM(CAST(r.avg_latency_ms AS REAL) * r.request_count) / NULLIF(SUM(r.request_count), 0), 0) AS INTEGER) AS avg_latency_ms,
            r.reasoning_effort
        FROM usage_daily_rollups r JOIN providers p ON r.provider_id = p.id AND r.app_type = p.app_type
        GROUP BY r.date, r.app_type, p.name, r.model, r.request_model, r.pricing_model, r.reasoning_effort;
        DELETE FROM usage_daily_rollups;
        INSERT INTO usage_daily_rollups (date,app_type,provider_id,model,request_model,pricing_model,
            request_count,success_count,input_tokens,output_tokens,cache_read_tokens,cache_creation_tokens,
            input_token_semantics,total_cost_usd,avg_latency_ms,reasoning_effort)
        SELECT * FROM merged_rollups;
        DROP TABLE merged_rollups;"))
        .map_err(sql_error)?;
    // Preserve the native indexes used by the original filtering and dedup queries.
    let mut indexes = read.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name IN ('proxy_request_logs', 'usage_daily_rollups') AND sql IS NOT NULL").map_err(sql_error)?;
    for sql in indexes
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(sql_error)?
    {
        tx.execute_batch(&sql.map_err(sql_error)?)
            .map_err(sql_error)?;
    }
    drop(indexes);
    tx.commit().map_err(sql_error)?;
    // The projection database is read-only, its write epoch is always 0.
    let projection = Arc::new(Database::detached(target));
    let mut cache = CACHE.lock().map_err(|e| AppError::Message(e.to_string()))?;
    if let Some(index) = cache.iter().position(|cached| cached.key == key) {
        let entry = cache.remove(index);
        let existing = entry.db.clone();
        cache.push(entry);
        return Ok(existing);
    }
    // The old projection of the same database and the same device selection was evicted by a data change.
    cache.retain(|cached| cached.key.0 != key.0 || cached.key.3 != key.3 || cached.key.4 != key.4);
    // There are more device combinations now (the full tray projection plus various device subsets), so keep a few more of them to avoid rebuilding back and forth.
    if cache.len() >= 8 {
        cache.remove(0);
    }
    cache.push(CachedProjection {
        key,
        db: projection.clone(),
    });
    Ok(projection)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lan_usage::storage;
    use crate::services::usage_stats::LogFilters;

    fn seed(db: &Database, source: &str) {
        let conn = db.conn.lock().unwrap();
        conn.execute("INSERT INTO providers (id, app_type, name, settings_config) VALUES ('shared', 'codex', 'Shared', '{\"apiKey\":\"must-not-copy\"}')", []).unwrap();
        conn.execute(
            "INSERT INTO proxy_request_logs (
            request_id, provider_id, app_type, model, request_model, pricing_model,
            input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
            input_token_semantics, total_cost_usd, latency_ms, first_token_ms, duration_ms,
            is_streaming, status_code, created_at, data_source)
            VALUES ('same-request', 'shared', 'codex', 'raw-model', 'alias', 'priced-model',
                100, 50, 20, 10, 1, '3', 1000, 100, 1000, 1, 200, 1714651200, ?1)",
            [source],
        )
        .unwrap();
    }

    fn connect(db: &Database, peer: &Database) -> UsageExport {
        let export = storage::export_local_usage(peer).unwrap();
        storage::register_device(db, &export.device.device_id, "Peer", "127.0.0.1", 17890).unwrap();
        // The projection only includes paired devices (those holding an outbound token), simulating a completed pairing.
        db.set_setting(
            &format!("lan_outgoing_token_v1:{}", export.device.device_id),
            "test-token",
        )
        .unwrap();
        storage::store_export(db, &export).unwrap();
        export
    }

    fn peer_bases_of(db: &Database) -> Vec<u64> {
        PEER_BASES
            .lock()
            .unwrap()
            .iter()
            .filter(|base| base.key.0 == db.instance_id)
            .map(|base| base.key.3)
            .collect()
    }

    fn total_requests(db: &Database) -> u64 {
        database(db)
            .unwrap()
            .get_usage_summary(None, None, None, None, None)
            .unwrap()
            .total_requests
    }

    #[test]
    #[serial_test::serial]
    fn local_writes_reuse_the_peer_base_and_peer_syncs_replace_it() {
        let local = Database::memory().unwrap();
        let peer = Database::memory().unwrap();
        seed(&local, "proxy");
        seed(&peer, "proxy");
        connect(&local, &peer);
        assert_eq!(total_requests(&local), 2);
        let bases = peer_bases_of(&local);
        assert_eq!(bases.len(), 1);

        // A local write rebuilds the projection from the same peer base and includes the new row.
        local.conn.lock().unwrap().execute(
            "INSERT INTO proxy_request_logs (request_id, provider_id, app_type, model, input_tokens, output_tokens, total_cost_usd, latency_ms, status_code, created_at, data_source)
             VALUES ('local-2', 'shared', 'codex', 'raw-model', 1, 1, '1', 1, 200, 1714651300, 'proxy')",
            [],
        ).unwrap();
        assert_eq!(total_requests(&local), 3);
        assert_eq!(peer_bases_of(&local), bases);

        // A new snapshot from the peer replaces the base.
        peer.conn.lock().unwrap().execute(
            "INSERT INTO proxy_request_logs (request_id, provider_id, app_type, model, input_tokens, output_tokens, total_cost_usd, latency_ms, status_code, created_at, data_source)
             VALUES ('peer-2', 'shared', 'codex', 'raw-model', 1, 1, '1', 1, 200, 1714651300, 'proxy')",
            [],
        ).unwrap();
        storage::store_export(&local, &storage::export_local_usage(&peer).unwrap()).unwrap();
        assert_eq!(total_requests(&local), 4);
        let replaced = peer_bases_of(&local);
        assert_eq!(replaced.len(), 1);
        assert_ne!(replaced, bases);
    }

    #[test]
    fn peer_snapshots_are_seen_only_for_enabled_paired_devices() {
        let local = Database::memory().unwrap();
        let peer = Database::memory().unwrap();
        seed(&peer, "proxy");
        let has = |db: &Database| db.with_read_connection(has_peer_snapshots).unwrap();
        assert!(!has(&local));
        let export = connect(&local, &peer);
        assert!(has(&local));
        local
            .conn
            .lock()
            .unwrap()
            .execute(
                "UPDATE lan_devices SET enabled = 0 WHERE device_id = ?1",
                [&export.device.device_id],
            )
            .unwrap();
        assert!(!has(&local));
    }

    #[test]
    fn has_peer_snapshots_recognizes_legacy_peer_tables() {
        let local = Database::memory().unwrap();
        let peer_id = "legacy-peer-1";
        let has = |db: &Database| db.with_read_connection(has_peer_snapshots).unwrap();
        super::super::storage::register_device(&local, peer_id, "Legacy Peer", "127.0.0.1", 1)
            .unwrap();
        {
            let conn = local.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO settings (key, value) VALUES (?1, 'tok')",
                [format!("lan_outgoing_token_v1:{peer_id}")],
            )
            .unwrap();
        }
        assert!(
            !has(&local),
            "paired peer without snapshot or legacy rows has no synced data yet"
        );
        {
            let conn = local.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO lan_usage_daily (
                    device_id, date, app_type, model, request_count, success_count,
                    input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
                    input_token_semantics, total_cost_usd, avg_latency_ms, synced_at
                 ) VALUES (?1, '2026-01-01', 'codex', 'gpt-6', 1, 1, 10, 5, 0, 0, 1, '0.01', 100, 1)",
                [peer_id],
            )
            .unwrap();
        }
        assert!(
            has(&local),
            "legacy lan_usage_daily peer must not be bypassed in all-device view"
        );

        // If the row belongs to the local device id itself, it must not count as a peer.
        {
            let conn = local.conn.lock().unwrap();
            conn.execute(
                "INSERT OR REPLACE INTO settings (key, value) VALUES ('lan_device_id', ?1)",
                [peer_id],
            )
            .unwrap();
        }
        assert!(
            !has(&local),
            "local device id must be excluded even if a stale lan_devices row exists"
        );
    }

    #[test]
    #[serial_test::serial]
    fn peer_base_cache_uses_lru_eviction() {
        let local = Database::memory().unwrap();
        seed(&local, "proxy");
        let mut peer_ids = Vec::new();
        for _ in 0..4 {
            let peer = Database::memory().unwrap();
            seed(&peer, "proxy");
            let export = connect(&local, &peer);
            peer_ids.push(export.device.device_id);
        }

        // Fill PEER_BASES with 4 selections: None (all), [p0], [p1], [p2].
        let _ = database(&local).unwrap();
        let _ = database_for_peer(&local, &peer_ids[0]).unwrap();
        let _ = database_for_peer(&local, &peer_ids[1]).unwrap();
        let _ = database_for_peer(&local, &peer_ids[2]).unwrap();

        // Trigger a local write so `database(&local)` misses `CACHE` and hits `PEER_BASES` for `None`,
        // promoting `None` to MRU while `[p0]` becomes the LRU entry.
        local
            .conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO proxy_request_logs (request_id, provider_id, app_type, model, input_tokens, output_tokens, total_cost_usd, latency_ms, status_code, created_at, data_source)
                 VALUES ('local-lru', 'shared', 'codex', 'raw-model', 1, 1, '1', 1, 200, 1714651300, 'proxy')",
                [],
            )
            .unwrap();
        let _ = database(&local).unwrap();

        // Adding a 5th selection `[p3]` must evict `[p0]` (LRU), NOT `None` (hot).
        let _ = database_for_peer(&local, &peer_ids[3]).unwrap();

        let selections: Vec<Option<Vec<String>>> = PEER_BASES
            .lock()
            .unwrap()
            .iter()
            .filter(|base| base.key.0 == local.instance_id)
            .map(|base| base.key.2.clone())
            .collect();
        assert!(
            selections.contains(&None),
            "hot all-device base must survive LRU eviction"
        );
        assert!(
            !selections.contains(&Some(vec![peer_ids[0].clone()])),
            "least-recently-used single-peer base should be evicted first"
        );
    }

    #[test]
    fn every_native_query_uses_the_same_combined_filters_and_cache_semantics() {
        let local = Database::memory().unwrap();
        let peer = Database::memory().unwrap();
        seed(&local, "proxy");
        seed(&peer, "proxy");
        peer.conn.lock().unwrap().execute("INSERT INTO usage_daily_rollups (
            date, app_type, provider_id, model, request_model, pricing_model, request_count,
            success_count, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
            input_token_semantics, total_cost_usd, avg_latency_ms)
            VALUES ('2024-05-01','codex','shared','raw-model','alias','priced-model',4,4,400,200,80,40,1,'12',1000)", []).unwrap();
        let export = connect(&local, &peer);
        let projected = database(&local).unwrap();
        let again = database(&local).unwrap();
        assert!(Arc::ptr_eq(&projected, &again));
        let summary = projected
            .get_usage_summary(
                None,
                None,
                Some("codex"),
                Some("Shared"),
                Some("priced-model"),
            )
            .unwrap();
        assert_eq!(summary.total_requests, 6);
        assert_eq!(summary.total_input_tokens, 420);
        assert_eq!(summary.total_output_tokens, 300);
        assert_eq!(summary.total_cache_read_tokens, 120);
        assert_eq!(summary.total_cache_creation_tokens, 60);
        assert_eq!(summary.real_total_tokens, 900);
        assert_eq!(summary.total_cost.parse::<f64>().unwrap(), 18.0);
        assert_eq!(summary.success_rate, 100.0);
        assert!((summary.cache_hit_rate - 0.2).abs() < 1e-9);
        let by_app = projected
            .get_usage_summary_by_app(None, None, Some("Shared"), Some("priced-model"))
            .unwrap();
        assert_eq!(by_app[0].summary.total_requests, 6);
        let providers = projected
            .get_provider_stats(
                None,
                None,
                Some("codex"),
                Some("Shared"),
                Some("priced-model"),
            )
            .unwrap();
        // Provider IDs are device-local; rows still add up to the same filtered total.
        assert_eq!(providers.len(), 1);
        assert_eq!(
            providers.iter().map(|row| row.request_count).sum::<u64>(),
            6
        );
        let models = projected
            .get_model_stats(
                None,
                None,
                Some("codex"),
                Some("Shared"),
                Some("priced-model"),
            )
            .unwrap();
        assert_eq!(models[0].request_count, 6);
        let trends = projected
            .get_daily_trends(
                Some(1714435200),
                Some(1714780800),
                Some("codex"),
                Some("Shared"),
                Some("priced-model"),
            )
            .unwrap();
        assert_eq!(trends.iter().map(|row| row.request_count).sum::<u64>(), 6);
        assert_eq!(
            projected
                .get_first_usage_date(Some("codex"), Some("Shared"), Some("priced-model"))
                .unwrap()
                .as_deref(),
            Some("2024-05-01")
        );
        let filters = LogFilters {
            app_type: Some("codex".into()),
            provider_name: Some("Shared".into()),
            model: Some("priced-model".into()),
            ..Default::default()
        };
        let first = projected.get_request_logs(&filters, 0, 1).unwrap();
        let second = projected.get_request_logs(&filters, 1, 1).unwrap();
        assert_eq!(first.total, 2);
        assert_ne!(first.data[0].request_id, second.data[0].request_id);
        let detail = projected
            .get_request_detail(&first.data[0].request_id)
            .unwrap()
            .unwrap();
        assert_eq!(detail.pricing_model.as_deref(), Some("priced-model"));
        assert_eq!(detail.first_token_ms, Some(100));
        assert_eq!(
            projected
                .get_usage_summary(None, None, None, Some("Other"), None)
                .unwrap()
                .total_requests,
            0
        );
        // Original tables never receive remote copies; configs and price lists stay local.
        assert_eq!(
            local
                .get_usage_summary(None, None, None, None, None)
                .unwrap()
                .total_requests,
            1
        );
        assert_eq!(
            projected
                .conn
                .lock()
                .unwrap()
                .query_row(
                    "SELECT COUNT(*) FROM providers WHERE settings_config <> '{}'",
                    [],
                    |row| row.get::<_, i64>(0)
                )
                .unwrap(),
            0
        );
        storage::store_export(&local, &export).unwrap();
        assert_eq!(
            database(&local)
                .unwrap()
                .get_usage_summary(None, None, None, None, None)
                .unwrap()
                .total_requests,
            6
        );
        storage::set_device_enabled(&local, &export.device.device_id, false).unwrap();
        assert_eq!(
            database(&local)
                .unwrap()
                .get_usage_summary(None, None, None, None, None)
                .unwrap()
                .total_requests,
            1
        );
        storage::set_device_enabled(&local, &export.device.device_id, true).unwrap();
        let mut revoked = export.clone();
        revoked.shared_app_types = Some(vec![]);
        storage::store_export(&local, &revoked).unwrap();
        assert_eq!(
            database(&local)
                .unwrap()
                .get_usage_summary(None, None, None, None, None)
                .unwrap()
                .total_requests,
            1
        );
    }

    #[test]
    fn identical_records_on_different_devices_do_not_cross_deduplicate() {
        let local = Database::memory().unwrap();
        let peer = Database::memory().unwrap();
        seed(&local, "codex_session");
        seed(&peer, "proxy");
        connect(&local, &peer);
        assert_eq!(
            database(&local)
                .unwrap()
                .get_usage_summary(None, None, None, None, None)
                .unwrap()
                .total_requests,
            2
        );
        local.conn.lock().unwrap().execute("INSERT INTO proxy_request_logs (
            request_id,provider_id,app_type,model,input_tokens,output_tokens,cache_read_tokens,
            cache_creation_tokens,input_token_semantics,total_cost_usd,latency_ms,status_code,created_at,data_source)
            VALUES ('local-proxy','shared','codex','raw-model',100,50,20,10,1,'3',1000,200,1714651200,'proxy')",[]).unwrap();
        // Local proxy/session duplicates still collapse, independently of the remote proxy.
        assert_eq!(
            database(&local)
                .unwrap()
                .get_usage_summary(None, None, None, None, None)
                .unwrap()
                .total_requests,
            2
        );
        let export = storage::export_local_usage(&local).unwrap();
        assert_eq!(
            export.events.len(),
            1,
            "do not re-export remote copies or native duplicates"
        );
    }

    #[test]
    fn same_device_is_never_added_back_into_its_own_totals() {
        let db = Database::memory().unwrap();
        seed(&db, "proxy");
        connect(&db, &db);
        assert_eq!(
            database(&db)
                .unwrap()
                .get_usage_summary(None, None, None, None, None)
                .unwrap()
                .total_requests,
            1
        );
    }

    #[test]
    fn rollup_efforts_reach_peers_without_breaking_older_versions() {
        let peer = Database::memory().unwrap();
        seed(&peer, "proxy");
        peer.conn.lock().unwrap().execute_batch("INSERT INTO usage_daily_rollups (date,app_type,provider_id,model,
                request_model,pricing_model,reasoning_effort,request_count,success_count,input_token_semantics,total_cost_usd)
            VALUES ('2024-04-01','codex','shared','raw-model','','','high',4,4,2,'4'),
                   ('2024-04-01','codex','shared','raw-model','','','',3,3,2,'3');").unwrap();
        let efforts = |db: &Database| {
            let projected = database(db).unwrap();
            let conn = projected.conn.lock().unwrap();
            let mut rows: Vec<(String, i64)> = conn
                .prepare("SELECT reasoning_effort, request_count FROM usage_daily_rollups")
                .unwrap()
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            rows.sort();
            rows
        };
        let receiver = Database::memory().unwrap();
        let export = connect(&receiver, &peer);
        // Older versions read `daily` only: one row per key with the full total.
        assert_eq!(export.daily.len(), 1);
        assert_eq!(export.daily[0].request_count, 7);
        assert_eq!(efforts(&receiver), [("".into(), 3), ("high".into(), 4)]);

        // An export of an older version has no `dailyByEffort`.
        let mut json = serde_json::to_value(&export).unwrap();
        json.as_object_mut()
            .unwrap()
            .remove("dailyByEffort")
            .unwrap();
        storage::store_export(&receiver, &serde_json::from_value(json).unwrap()).unwrap();
        assert_eq!(efforts(&receiver), [("".into(), 7)]);
    }

    #[test]
    fn exported_totals_preserve_late_details_on_a_day_that_already_has_rollups() {
        let peer = Database::memory().unwrap();
        seed(&peer, "proxy");
        {
            let conn = peer.conn.lock().unwrap();
            conn.execute("UPDATE proxy_request_logs SET created_at = 1714564800", [])
                .unwrap();
            conn.execute("INSERT INTO usage_daily_rollups (date,app_type,provider_id,model,request_model,pricing_model,
                request_count,success_count,input_tokens,input_token_semantics,total_cost_usd)
                VALUES ('2024-05-01','codex','shared','raw-model','alias','priced-model',4,4,280,2,'12')", []).unwrap();
        }
        let native = peer
            .get_usage_summary(None, None, None, Some("Shared"), Some("priced-model"))
            .unwrap();
        let receiver = Database::memory().unwrap();
        let export = connect(&receiver, &peer);
        assert_eq!(export.events.len(), 1);
        assert_eq!(export.daily.len(), 1);
        let combined = database(&receiver)
            .unwrap()
            .get_usage_summary(None, None, None, Some("Shared"), Some("priced-model"))
            .unwrap();
        assert_eq!(combined.total_requests, native.total_requests);
        assert_eq!(combined.total_input_tokens, native.total_input_tokens);
        assert_eq!(combined.total_cost, native.total_cost);
    }

    #[tokio::test]
    #[serial_test::serial]
    async fn read_only_devices_remain_queryable_but_are_skipped_during_sync() {
        let local = Arc::new(Database::memory().unwrap());
        let peer = Database::memory().unwrap();
        seed(&local, "proxy");
        seed(&peer, "proxy");
        let export = connect(&local, &peer);
        let peer_id = export.device.device_id.clone();

        // Switch peer to read-only (enabled=true, sync_enabled=false): still queryable in all-device and single-peer views.
        storage::set_device_mode(&local, &peer_id, true, false).unwrap();
        assert!(local.with_read_connection(has_peer_snapshots).unwrap());
        assert_eq!(total_requests(&local), 2);
        assert_eq!(
            database_for_peer(&local, &peer_id)
                .unwrap()
                .get_usage_summary(None, None, None, None, None)
                .unwrap()
                .total_requests,
            1
        );

        // Authorized export writes and sync_all must skip / reject read-only devices.
        let mut updated = export.clone();
        updated.events[0].request_id = "updated-after-readonly".into();
        assert!(storage::store_authorized_export(&local, &updated, "test-token").is_err());
        assert!(super::super::client::sync_all(&local).await.is_empty());
        assert!(super::super::client::sync_device(&local, &peer_id)
            .await
            .is_err());

        // Even after revoking outbound pairing token, an archived read-only device with cached snapshots stays queryable.
        local
            .delete_setting(&format!("lan_outgoing_token_v1:{peer_id}"))
            .unwrap();
        assert!(local.with_read_connection(has_peer_snapshots).unwrap());
        assert_eq!(total_requests(&local), 2);
        assert_eq!(
            database_for_peer(&local, &peer_id)
                .unwrap()
                .get_usage_summary(None, None, None, None, None)
                .unwrap()
                .total_requests,
            1
        );

        // Switching an unpaired device back to sync mode hides it from queries until re-paired.
        storage::set_device_mode(&local, &peer_id, true, true).unwrap();
        assert!(!local.with_read_connection(has_peer_snapshots).unwrap());
        assert_eq!(total_requests(&local), 1);
    }
}
