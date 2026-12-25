use crate::{
    database::{lock_conn, Database},
    error::AppError,
    lan_usage::{self, identity, storage},
    services::{
        model_pricing, session_usage,
        usage_stats::{self, LogFilters},
    },
};
use chrono::TimeZone;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{path::PathBuf, sync::Arc, sync::Mutex};

pub const APPS: &[(&str, &str, bool)] = &[
    ("claude", "Claude Code", true),
    ("codex", "Codex", true),
    ("opencode", "OpenCode", true),
    ("agy", "Antigravity", true),
    ("dsh", "DeepSeek Harness", true),
    ("zcode", "ZCode", true),
    ("gemini", "Gemini CLI", true),
    ("grokbuild", "Grok Build", true),
    ("pi", "Pi", true),
    ("mcode", "MiniMax Code", true),
    ("kimi", "Kimi Code", true),
    ("claude-desktop", "Claude Desktop", false),
    ("openclaw", "OpenClaw", false),
    ("hermes", "Hermes", false),
];
#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Query {
    #[serde(flatten)]
    filters: LogFilters,
    multi_device: bool,
    device_ids: Option<Vec<String>>,
    page: u32,
    page_size: u32,
    request_id: String,
}

pub struct UsageBackend {
    pub db: Arc<Database>,
    scan_lock: Arc<tokio::sync::Mutex<()>>,
    _instance_lock: Option<std::fs::File>,
}

/// Cache for the two full-table aggregates of `status`, keyed by the write epoch
/// of this connection (any row-level write increments it, see `Database::write_epoch`);
/// `None` means the value still has to be computed.
static STATUS_COUNTS: Mutex<Option<(u64, StatusCounts)>> = Mutex::new(None);

#[derive(Clone)]
struct StatusCounts {
    detail_records: i64,
    /// (app_type, total_requests)。
    per_app: Vec<(String, u64)>,
}

/// Result cache for dashboard-style queries: keyed by (database instance, write epoch, query).
///
/// While the write epoch is unchanged the result of the same query cannot differ, yet the
/// tray panel, the overview and the usage page keep requesting the same dashboard when the
/// data has not changed (polling, remounting on tab switch), and each request scans the detail
/// table seven or eight times -- twice as much data in the multi-device view. Every rebuilt
/// projection is a new instance (`Database::instance_id`), so entries of old projections
/// naturally stop matching.
type ResultKey = (u64, u64, String);
static RESULT_CACHE: Mutex<std::collections::VecDeque<(ResultKey, Value)>> =
    Mutex::new(std::collections::VecDeque::new());
const RESULT_CACHE_CAPACITY: usize = 16;

/// Build the cache key. `epoch` must be read before the read snapshot is opened
/// (it has to be the same value that is used for computing the result).
/// A query without an end time uses "now" as its end: ranges within 24 hours emit hourly
/// buckets (so the key tracks the local hour), while longer or unbounded ranges emit daily
/// buckets (so the key tracks the local date).
fn result_key(db: &Database, epoch: u64, op: &str, args: &Value) -> ResultKey {
    result_key_at(db, epoch, op, args, chrono::Local::now())
}

fn result_key_at(
    db: &Database,
    epoch: u64,
    op: &str,
    args: &Value,
    now: chrono::DateTime<chrono::Local>,
) -> ResultKey {
    let open_ended = args.get("endDate").is_none_or(Value::is_null);
    let bucket = if open_ended {
        let start = args.get("startDate").and_then(Value::as_i64);
        let hourly = start.is_some_and(|s| now.timestamp().saturating_sub(s) <= 24 * 60 * 60);
        if hourly {
            now.format("%Y-%m-%dT%H").to_string()
        } else {
            now.format("%Y-%m-%d").to_string()
        }
    } else {
        String::new()
    };
    (db.instance_id, epoch, format!("{op}|{bucket}|{args}"))
}

fn cached_result(key: &ResultKey) -> Option<Value> {
    let cache = RESULT_CACHE.lock().ok()?;
    cache
        .iter()
        .find(|(cached, _)| cached == key)
        .map(|(_, value)| value.clone())
}

fn store_result(key: ResultKey, value: &Value) {
    if let Ok(mut cache) = RESULT_CACHE.lock() {
        cache.retain(|(cached, _)| cached != &key);
        if cache.len() >= RESULT_CACHE_CAPACITY {
            cache.pop_front();
        }
        cache.push_back((key, value.clone()));
    }
}

fn include_latest_request_in_key(
    conn: &rusqlite::Connection,
    key: &mut ResultKey,
    end: i64,
) -> Result<(), AppError> {
    // A future-dated record may cross the cutoff without a data write.
    let latest: Option<i64> = conn.query_row(
        "SELECT MAX(created_at) FROM proxy_request_logs WHERE created_at <= ?1",
        [end],
        |row| row.get(0),
    )?;
    key.2.push_str(&format!("|{latest:?}"));
    Ok(())
}

/// The data directory holds usage history and the optional Artificial Analysis API
/// key, so only the owning account may open it (0700 on Unix). Best effort: a
/// failure is logged and does not stop the app.
fn restrict_to_owner(dir: &std::path::Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(e) = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700)) {
            log::warn!("无法限制数据目录权限 {}: {e}", dir.display());
        }
    }
    // Windows profile folders are already private to the user.
    #[cfg(not(unix))]
    let _ = dir;
}

impl UsageBackend {
    /// Changes whenever usage data is written (never for logs or bookkeeping), so a
    /// caller can tell cheaply that its figures are out of date.
    pub fn data_epoch(&self) -> u64 {
        self.db.data_epoch()
    }

    /// Cache key for the tray's today summary: changes only when data is written
    /// (`data_epoch`) or when the local calendar date rolls over.
    pub fn today_cache_key(&self) -> (u64, i64) {
        let now = chrono::Local::now();
        let day_key = i64::from(chrono::Datelike::num_days_from_ce(&now.date_naive()));
        (self.db.data_epoch(), day_key)
    }

    pub fn today_summary(&self) -> Result<usage_stats::UsageSummary, AppError> {
        self.today_summary_for_scope(false)
    }

    pub fn today_summary_for_scope(
        &self,
        multi_device: bool,
    ) -> Result<usage_stats::UsageSummary, AppError> {
        if self.db.get_setting("usage_initial_import_error")?.is_some() {
            return Err(AppError::Message("历史用量导入未完成".into()));
        }
        let now = chrono::Local::now();
        let midnight = now
            .date_naive()
            .and_hms_opt(0, 0, 0)
            .and_then(|time| chrono::Local.from_local_datetime(&time).earliest())
            .ok_or_else(|| AppError::Message("无法确定今日开始时间".into()))?;
        let use_multi = multi_device
            && self
                .db
                .with_read_connection(lan_usage::projection::has_peer_snapshots)?;
        let target_db = Self::query_database(&self.db, use_multi)?;
        target_db.get_usage_summary(
            Some(midnight.timestamp()),
            Some(now.timestamp()),
            None,
            None,
            None,
        )
    }

    /// Whether any enabled paired device has synced usage (otherwise "all devices" is just this one).
    pub fn has_peer_snapshots(&self) -> Result<bool, AppError> {
        self.db
            .with_read_connection(lan_usage::projection::has_peer_snapshots)
    }

    fn tray_dashboard_at(
        db: &Database,
        query: &Query,
        args: &Value,
        now: chrono::DateTime<chrono::Local>,
    ) -> Result<Value, AppError> {
        let (start, requested_end) = (query.filters.start_date, query.filters.end_date);
        let end = requested_end.unwrap_or_else(|| now.timestamp());
        let app = query.filters.app_type.as_deref().filter(|a| !a.is_empty());
        let epoch = db.data_epoch();
        let mut key = result_key_at(db, epoch, "tray_dashboard", args, now);
        let mut value = db.with_read_connection(|conn| {
            if requested_end.is_none() {
                include_latest_request_in_key(conn, &mut key, end)?;
            }
            if let Some(hit) = cached_result(&key) {
                return Ok(hit);
            }
            let summary =
                Database::usage_summary_impl(conn, start, Some(end), app, None, None, false)?;
            let by_app = match app {
                Some(app) if summary.total_requests > 0 => vec![usage_stats::UsageSummaryByApp {
                    app_type: app.to_owned(),
                    summary: summary.clone(),
                }],
                Some(_) => Vec::new(),
                None => Database::usage_summary_by_app_on_conn(conn, start, Some(end), None, None)?,
            };
            let trend_start = match start {
                Some(s) => Some(s),
                None => Database::first_usage_date_on_conn(conn, app, None, None)?
                    .as_deref()
                    .and_then(|date| chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d").ok())
                    .and_then(|day| day.and_hms_opt(0, 0, 0))
                    .and_then(|day| chrono::Local.from_local_datetime(&day).earliest())
                    .map(|time| time.timestamp()),
            };
            let trends = if (requested_end.is_none() && start.is_some_and(|start| start > end))
                || (start.is_none() && trend_start.is_none())
            {
                Vec::new()
            } else {
                Database::daily_trends_impl(conn, trend_start, Some(end), app, None, None, false)?
            };
            let mut value = json!({"summary":summary,"byApp":by_app,"trends":trends});
            if args
                .get("includeSpeed")
                .and_then(Value::as_bool)
                .unwrap_or(false)
            {
                value["speed"] = json!(Database::usage_speed_on_conn(conn, start, Some(end), app)?);
            }
            if args
                .get("includeModels")
                .and_then(Value::as_bool)
                .unwrap_or(false)
            {
                let models = Database::model_stats_with_effort_impl(
                    conn,
                    start,
                    Some(end),
                    app,
                    None,
                    None,
                    None,
                    false,
                )?;
                let model_efforts = Database::model_effort_stats_impl(
                    conn,
                    start,
                    Some(end),
                    app,
                    None,
                    None,
                    None,
                    false,
                )?;
                let model_trends = if (requested_end.is_none()
                    && start.is_some_and(|start| start > end))
                    || (start.is_none() && trend_start.is_none())
                {
                    Vec::new()
                } else {
                    Database::model_trends_with_effort_impl(
                        conn,
                        trend_start,
                        Some(end),
                        app,
                        None,
                        None,
                        None,
                        false,
                    )?
                };
                value["models"] = json!(models);
                value["modelEfforts"] = json!(model_efforts);
                value["modelTrends"] = json!(model_trends);
            }
            store_result(key, &value);
            Ok::<_, AppError>(value)
        })?;
        if args
            .get("includeLive")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            // The hourly rate can change without a write as older requests age out.
            value["live"] = Self::live_usage(db, app)?;
        }
        Ok(value)
    }

    fn overview_model_usage_at(
        db: &Database,
        start: Option<i64>,
        now: chrono::DateTime<chrono::Local>,
    ) -> Result<Value, AppError> {
        let end = now.timestamp();
        let key_args = match start {
            Some(s) => json!({ "startDate": s }),
            None => json!({}),
        };
        let mut key = result_key_at(db, db.data_epoch(), "overview_model_usage", &key_args, now);
        db.with_read_connection(|conn| {
            include_latest_request_in_key(conn, &mut key, end)?;
            if let Some(hit) = cached_result(&key) {
                return Ok(hit);
            }
            let result = to_json(Database::overview_model_usage_on_conn(conn, start, end)?)?;
            store_result(key, &result);
            Ok(result)
        })
    }

    /// Spend over the last hour and the newest record (which app and model ran, and when).
    fn live_usage(db: &Database, app: Option<&str>) -> Result<Value, AppError> {
        use rusqlite::OptionalExtension;
        let now = chrono::Local::now().timestamp();
        db.with_read_connection(|conn| {
            let hour = Database::usage_summary_impl(
                conn,
                Some(now - 3600),
                Some(now),
                app,
                None,
                None,
                false,
            )?;
            let latest = conn
                .query_row(
                    &format!(
                        "SELECT app_type, model, created_at FROM proxy_request_logs
                     WHERE created_at <= ?1 AND (?2 IS NULL OR {} = ?2)
                     ORDER BY created_at DESC LIMIT 1",
                        usage_stats::app_type_filter_sql("app_type", false)
                    ),
                    rusqlite::params![now, app],
                    |r| {
                        Ok(json!({
                            "appType": r.get::<_, String>(0)?,
                            "model": r.get::<_, Option<String>>(1)?.unwrap_or_default(),
                            "createdAt": r.get::<_, i64>(2)?,
                        }))
                    },
                )
                .optional()?;
            Ok(json!({
                "lastHour": {"totalCost": hour.total_cost, "totalRequests": hour.total_requests},
                "latest": latest,
                "now": now,
            }))
        })
    }

    pub fn top_bar_config_json(&self) -> Result<Option<String>, AppError> {
        self.db.get_setting("top_bar_config_v1")
    }

    pub fn save_top_bar_config_json(&self, raw: &str) -> Result<(), AppError> {
        self.db.set_setting_quietly("top_bar_config_v1", raw)
    }
    pub fn open() -> Result<Self, AppError> {
        let home = crate::config::get_app_config_dir();
        std::fs::create_dir_all(&home).map_err(|e| AppError::io(&home, e))?;
        restrict_to_owner(&home);
        let lock_path = home.join("engine.lock");
        let lock = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(&lock_path)
            .map_err(|e| AppError::io(&lock_path, e))?;
        fs2::FileExt::try_lock_exclusive(&lock).map_err(|_| {
            AppError::Message(
                "另一个观测台实例正在使用该数据目录，请先关闭原实例或开发服务。".into(),
            )
        })?;
        let db = Arc::new(Database::open(home.join("observatory.db"))?);
        if db.get_setting("lan_share_port")?.is_none() {
            db.set_setting("lan_share_port", "17891")?;
        }
        // The startup chain only replays the pricing file; the full-table backfill is deferred to the
        // gap after the first scan (see apply_local_model_pricing_deferring_backfill).
        model_pricing::apply_local_model_pricing_deferring_backfill(&db)?;
        // Only checks whether the database holds any detail records, short-circuiting with EXISTS instead of running a full-table aggregate at startup.
        let empty = !db.has_any_request_logs()?;
        let source = Self::cc_switch_path();
        if empty && db.get_setting("cc_switch_import_complete")?.is_none() && source.is_file() {
            match db.import_cc_switch(&source, None) {
                Ok(result) => {
                    db.delete_setting("usage_initial_import_error")?;
                    db.set_setting(
                        "usage_initial_import_notice",
                        &format!(
                            "已从 CC Switch 只读迁移 {} 条明细与 {} 条日汇总。{}",
                            result.requests,
                            result.rollups,
                            result.warnings.join("；")
                        ),
                    )?;
                }
                Err(error) => {
                    db.set_setting("usage_initial_import_error", &error.to_string())?;
                }
            }
        }
        // Before anything can recalculate costs or change prices, and after the initial import.
        match db.restore_cache_1h_tokens() {
            Ok(0) => {}
            Ok(rows) => log::info!("已补回 {rows} 条历史用量的 1 小时缓存写入 Token"),
            Err(e) => log::warn!("补回 1 小时缓存写入 Token 失败，下次启动重试: {e}"),
        }
        Ok(Self {
            db,
            scan_lock: Arc::new(tokio::sync::Mutex::new(())),
            _instance_lock: Some(lock),
        })
    }
    pub fn with_database(db: Arc<Database>) -> Self {
        Self {
            db,
            scan_lock: Arc::new(tokio::sync::Mutex::new(())),
            _instance_lock: None,
        }
    }
    pub fn start_background(&self) {
        lan_usage::start_background(self.db.clone(), self.scan_lock.clone());
        #[cfg(not(target_os = "android"))]
        {
            let db = self.db.clone();
            let lock = self.scan_lock.clone();
            tokio::spawn(async move {
                let mut ticker = tokio::time::interval(std::time::Duration::from_secs(5));
                let mut last_maintenance = std::time::Instant::now();
                // Cache (data_epoch, refresh_interval, import_failed) so the 5s ticker
                // does zero SQLite reads or spawn_blocking work while settings are unchanged.
                let mut cached_prefs: Option<(u64, String, bool)> = None;
                ticker.tick().await;
                loop {
                    ticker.tick().await;
                    let epoch = db.data_epoch();
                    let (interval, import_failed) = match &cached_prefs {
                        Some((e, interval, failed)) if *e == epoch => (interval.clone(), *failed),
                        _ => {
                            let source = db.clone();
                            let Ok((interval, import_failed)) =
                                tokio::task::spawn_blocking(move || {
                                    let interval = source
                                        .get_setting("usage_refresh_interval")
                                        .ok()
                                        .flatten()
                                        .unwrap_or_else(|| "30".into());
                                    let import_failed = source
                                        .get_setting("usage_initial_import_error")
                                        .ok()
                                        .flatten()
                                        .is_some();
                                    (interval, import_failed)
                                })
                                .await
                            else {
                                continue;
                            };
                            cached_prefs = Some((epoch, interval.clone(), import_failed));
                            (interval, import_failed)
                        }
                    };
                    if interval == "manual" || import_failed {
                        continue;
                    }
                    let seconds = interval.parse::<i64>().unwrap_or(30).max(10);
                    let elapsed = chrono::Utc::now().timestamp_millis()
                        - session_usage::last_sync_completed_at().unwrap_or(0);
                    if elapsed < seconds * 1000 {
                        continue;
                    }
                    let Ok(_guard) = lock.clone().try_lock_owned() else {
                        continue;
                    };
                    let elapsed = chrono::Utc::now().timestamp_millis()
                        - session_usage::last_sync_completed_at().unwrap_or(0);
                    if elapsed < seconds * 1000 {
                        continue;
                    }
                    let source = db.clone();
                    if let Err(e) = tokio::task::spawn_blocking(move || {
                        if let Ok(enabled) = read_enabled_sources(&source) {
                            scan_database(
                                &source,
                                &enabled,
                                crate::activity::ScanTrigger::Background,
                            );
                        }
                    })
                    .await
                    {
                        log::warn!("Background usage scan failed: {e}");
                    }
                    // Low-frequency maintenance: move the WAL reclamation and the statistics update into the gap right
                    // after a scan finishes, so the checkpoint stall after a large transaction does not land on the query peak.
                    if last_maintenance.elapsed() >= std::time::Duration::from_secs(3600) {
                        let source = db.clone();
                        let _ =
                            tokio::task::spawn_blocking(move || source.maintenance_checkpoint())
                                .await;
                        last_maintenance = std::time::Instant::now();
                    }
                }
            });
        }
    }
    pub fn cc_switch_path() -> PathBuf {
        std::env::var_os("CC_SWITCH_DB")
            .filter(|v| !v.is_empty())
            .map(Into::into)
            .unwrap_or_else(|| crate::config::get_home_dir().join(".cc-switch/cc-switch.db"))
    }
    #[cfg(not(target_os = "android"))]
    fn enabled_sources(&self) -> Result<Vec<String>, AppError> {
        read_enabled_sources(&self.db)
    }
    /// Run one local scan under the same lock used by background scans.
    /// This deliberately never contacts other devices.
    pub async fn scan_local(
        &self,
        automatic: bool,
    ) -> Result<session_usage::SessionSyncResult, AppError> {
        #[cfg(target_os = "android")]
        {
            let _ = automatic;
            Ok(session_usage::SessionSyncResult::default())
        }
        #[cfg(not(target_os = "android"))]
        {
            let _guard = self.scan_lock.lock().await;
            let recent = session_usage::last_sync_completed_at()
                .is_some_and(|at| chrono::Utc::now().timestamp_millis() - at < 5000);
            if automatic && recent {
                return Ok(session_usage::SessionSyncResult::default());
            }
            let enabled = self.enabled_sources()?;
            let db = self.db.clone();
            let trigger = if automatic {
                crate::activity::ScanTrigger::Auto
            } else {
                crate::activity::ScanTrigger::Manual
            };
            tokio::task::spawn_blocking(move || scan_database(&db, &enabled, trigger))
                .await
                .map_err(|e| AppError::Message(e.to_string()))
        }
    }
    /// The actual computation of `status`, split into an associated function so it can run in spawn_blocking.
    ///
    /// Two of the full-table aggregates (the detail COUNT and the request count per application) are
    /// cached per scan revision: `status` is invalidated by the revision poll and called at high frequency
    /// by the tray thread, while the row count only changes after a scan (pruning included) or a CC Switch
    /// import. The remaining settings-like fields are computed on every call and are unaffected by the cache.
    fn status_impl(db: &Database) -> Result<Value, AppError> {
        let source = Self::cc_switch_path();
        let info = identity::device_info(db)?;
        let enabled = read_enabled_sources(db)?;
        let initial_import_error = db.get_setting("usage_initial_import_error")?;
        let initial_import_notice = db.get_setting("usage_initial_import_notice")?;
        let refresh_interval = db
            .get_setting("usage_refresh_interval")?
            .unwrap_or_else(|| "30".into());
        // The cache key uses the write epoch instead of scan_revision: the revision increments on every scan
        // round (even without new data), which would blow the cache every 30 seconds; the epoch only changes
        // on real row-level writes, so `status` is a full cache hit during empty scans. Display fields such as
        // lastScanAt are computed outside the cache and are unaffected.
        let epoch = db.write_epoch.load(std::sync::atomic::Ordering::Relaxed);
        let cached = STATUS_COUNTS.lock().ok().and_then(|guard| {
            guard
                .as_ref()
                .filter(|(cached_epoch, _)| *cached_epoch == epoch)
                .map(|(_, counts)| counts.clone())
        });
        let counts = match cached {
            Some(counts) => counts,
            None => {
                let (stats, detail_records) = db.with_read_connection(|conn| {
                    let stats =
                        Database::usage_summary_by_app_on_conn(conn, None, None, None, None)?;
                    let detail_records: i64 =
                        conn.query_row("SELECT COUNT(*) FROM proxy_request_logs", [], |r| {
                            r.get(0)
                        })?;
                    Ok::<_, AppError>((stats, detail_records))
                })?;
                let counts = StatusCounts {
                    detail_records,
                    per_app: stats
                        .iter()
                        .map(|s| (s.app_type.clone(), s.summary.total_requests))
                        .collect(),
                };
                if let Ok(mut guard) = STATUS_COUNTS.lock() {
                    *guard = Some((epoch, counts.clone()));
                }
                counts
            }
        };
        let detail_records = counts.detail_records;
        let per_app = counts.per_app;
        Ok(
            json!({"version":env!("CARGO_PKG_VERSION"),"dataDir":crate::config::get_app_config_dir(),"databasePath":crate::config::get_app_config_dir().join("observatory.db"),"device":info,"ccSwitchPath":source,"ccSwitchAvailable":source.is_file(),"detailRecords":detail_records,"lastScanAt":session_usage::last_sync_completed_at(),"initialImportError":initial_import_error,"initialImportNotice":initial_import_notice,"refreshInterval":refresh_interval,"sources":APPS.iter().map(|(id,name,native)|json!({"id":id,"name":name,"nativeSupported":native,"enabled":enabled.iter().any(|v|v==id),"requests":per_app.iter().find(|(app,_)|app==id).map(|(_,requests)|*requests).unwrap_or(0)})).collect::<Vec<_>>() }),
        )
    }
    fn query_database(db: &Arc<Database>, multi: bool) -> Result<Arc<Database>, AppError> {
        if multi {
            lan_usage::projection::database(db)
        } else {
            Ok(db.clone())
        }
    }
    fn query_selected_database(db: &Arc<Database>, q: &Query) -> Result<Arc<Database>, AppError> {
        if !q.multi_device {
            return Ok(db.clone());
        }
        let Some(ids) = &q.device_ids else {
            return Self::query_database(db, true);
        };
        if ids.is_empty() {
            return Err(AppError::InvalidInput("请至少选择一台设备".into()));
        }
        let local = ids.iter().any(|id| id == "local");
        let peers: Vec<String> = ids
            .iter()
            .filter(|id| id.as_str() != "local")
            .cloned()
            .collect();
        if local && peers.is_empty() {
            return Ok(db.clone());
        }
        if local {
            lan_usage::projection::database_for_peers(db, &peers)
        } else {
            lan_usage::projection::database_for_peers_only(db, &peers)
        }
    }
    /// Purely synchronous local database operations all go to spawn_blocking: these ops can hold the
    /// connection lock for seconds (full-table aggregates, projection rebuilds) and must not occupy a
    /// tokio worker -- the LAN service and the revision poll share the same runtime.
    async fn call_blocking<T, F>(&self, f: F) -> Result<T, AppError>
    where
        T: Send + 'static,
        F: FnOnce(&Arc<Database>) -> Result<T, AppError> + Send + 'static,
    {
        let db = self.db.clone();
        tokio::task::spawn_blocking(move || f(&db))
            .await
            .map_err(|e| AppError::Message(e.to_string()))?
    }
    /// The multi-way aggregates of the dashboard, split into an associated function so they can run in spawn_blocking.
    ///
    /// All sub-aggregates are collected into a single `with_connection` (one lock, one snapshot): this
    /// saves the repeated locking and de-duplicated row estimates of each path and also guarantees that
    /// the totals, the trend and the groupings cannot be skewed by a background scan running in between.
    fn dashboard_impl(db: &Arc<Database>, q: &Query, args: &Value) -> Result<Value, AppError> {
        let db = Self::query_selected_database(db, q)?;
        let f = &q.filters;
        let (s, e, a, p, m, ef) = (
            f.start_date,
            f.end_date,
            f.app_type.as_deref(),
            f.provider_name.as_deref(),
            f.model.as_deref(),
            f.reasoning_effort
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty()),
        );
        // The epoch must be read before the read snapshot is opened, see `with_read_connection`.
        let epoch = db.write_epoch.load(std::sync::atomic::Ordering::Relaxed);
        let key = result_key(&db, epoch, "dashboard", args);
        if let Some(hit) = cached_result(&key) {
            return Ok(hit);
        }
        let value = db.with_read_connection(|conn| {
            let summary =
                Database::usage_summary_with_effort_impl(conn, s, e, a, p, m, ef, false)?;
            let first_date =
                Database::first_usage_date_with_effort_on_conn(conn, a, p, m, ef)?;
            let trend_start = s.or_else(|| {
                first_date
                    .as_deref()
                    .and_then(|date| chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d").ok())
                    .and_then(|day| day.and_hms_opt(0, 0, 0))
                    .and_then(|day| chrono::Local.from_local_datetime(&day).earliest())
                    .map(|time| time.timestamp())
            });
            let trends = Database::daily_trends_with_effort_impl(
                conn,
                trend_start,
                Some(e.unwrap_or_else(|| chrono::Utc::now().timestamp())),
                a,
                p,
                m,
                ef,
                false,
            )?;
            let model_trends = Database::model_trends_with_effort_impl(
                conn,
                trend_start,
                Some(e.unwrap_or_else(|| chrono::Utc::now().timestamp())),
                a,
                p,
                m,
                ef,
                false,
            )?;
            let providers =
                Database::provider_stats_with_effort_impl(conn, s, e, a, p, m, ef, true)?;
            let models = Database::model_stats_with_effort_impl(conn, s, e, a, p, m, ef, true)?;
            let model_providers =
                Database::model_provider_stats_with_effort_impl(conn, s, e, a, p, m, ef, true)?;
            let model_efforts =
                Database::model_effort_stats_impl(conn, s, e, a, p, m, ef, true)?;
            let mut count_cache = db
                .log_count_cache
                .lock()
                .map_err(|err| AppError::Message(format!("Database lock failed: {err}")))?;
            let mut logs = Database::request_logs_on_conn(
                conn,
                &mut count_cache,
                epoch,
                f,
                q.page.max(1) - 1,
                q.page_size.clamp(1, 200).max(20),
            )?;
            drop(count_cache);
            logs.page = q.page.max(1);
            let by_app =
                Database::usage_summary_by_app_with_effort_on_conn(conn, s, e, p, m, ef)?;
            // The dropdown only needs the names and is not affected by the provider/model/effort filters. Without those
            // filters the statistics above and the dropdown use the same conditions, so the names are taken
            // directly, saving two scans; only when a filter is present is a separate (lighter, without the
            // median) variant computed.
            let (option_models, option_providers): (Vec<String>, std::collections::BTreeSet<String>) =
                if p.is_none() && m.is_none() && ef.is_none() {
                    (
                        models.iter().map(|row| row.model.clone()).collect(),
                        providers.iter().map(|row| row.provider_name.clone()).collect(),
                    )
                } else {
                    (
                        Database::model_stats_impl(conn, s, e, a, None, None, false)?
                            .into_iter()
                            .map(|row| row.model)
                            .collect(),
                        Database::provider_stats_impl(conn, s, e, a, None, None, false)?
                            .into_iter()
                            .map(|row| row.provider_name)
                            .collect(),
                    )
                };
            let option_efforts = Database::effort_options_on_conn(conn, s, e, a)?;
            let effort_skips_rollups = ef.is_some()
                && usage_stats::rollups_without_effort_in_range(conn, s, e, a)?;
            Ok::<_, AppError>(
                json!({"summary":summary,"trends":trends,"modelTrends":model_trends,"providers":providers,"models":models,"modelProviders":model_providers,"modelEfforts":model_efforts,"logs":logs,"byApp":by_app,"firstDate":first_date,"effortSkipsRollups":effort_skips_rollups,"options":{"models":option_models,"providers":option_providers,"efforts":option_efforts}}),
            )
        })?;
        store_result(key, &value);
        Ok(value)
    }
    fn insights_impl(db: &Arc<Database>, q: &Query, args: &Value) -> Result<Value, AppError> {
        let local_epoch = db.write_epoch.load(std::sync::atomic::Ordering::Relaxed);
        let local_subs = crate::subscriptions::load(db).unwrap_or_default();
        let target_db = Self::query_selected_database(db, q)?;
        let f = &q.filters;
        let (s, e, a) = (f.start_date, f.end_date, f.app_type.as_deref());
        let target_epoch = target_db
            .write_epoch
            .load(std::sync::atomic::Ordering::Relaxed);
        let epoch = target_epoch.wrapping_mul(31).wrapping_add(local_epoch);
        let key = result_key(&target_db, epoch, "insights", args);
        if let Some(hit) = cached_result(&key) {
            return Ok(hit);
        }
        let data = target_db.with_read_connection(|conn| {
            crate::insights::query_insights_on_conn(conn, s, e, a, &local_subs)
        })?;
        let value = to_json(data)?;
        store_result(key, &value);
        Ok(value)
    }
    /// Unified command entry point. Key operations that change data or issue external requests (see
    /// `activity::action_label`) are recorded in the activity log here: sensitive fields are stripped
    /// from the arguments and only a summary of the result is kept; the record is written asynchronously
    /// on the blocking thread pool so the response is not slowed down.
    pub async fn call(&self, op: &str, args: Value) -> Result<Value, AppError> {
        if let Some(label) = crate::activity::api_out_label(op) {
            let req_args = args.clone();
            let started = std::time::Instant::now();
            let (result, http_calls) =
                crate::activity::capture_http_traces(self.dispatch(op, args)).await;
            let duration_ms = started.elapsed().as_millis() as i64;
            let status = match &result {
                Ok(_) if http_calls.is_empty() || http_calls.iter().any(|c| c.error.is_none()) => {
                    "ok"
                }
                _ => "error",
            };
            if !crate::activity::should_log_api_out(op, &req_args, status) {
                return result;
            }
            let resp_body = result.as_ref().ok().cloned();
            let err_text = result.as_ref().err().map(ToString::to_string);
            let db = self.db.clone();
            let op_name = op.to_string();
            let title = label.to_string();
            tokio::task::spawn_blocking(move || {
                crate::activity::record_api_out(
                    &db,
                    &op_name,
                    &title,
                    status,
                    duration_ms,
                    &req_args,
                    resp_body.as_ref(),
                    err_text.as_deref(),
                    &http_calls,
                );
            });
            return result;
        }
        let Some(label) = crate::activity::action_label(op, &args) else {
            return self.dispatch(op, args).await;
        };
        let safe_args = crate::activity::sanitize_args(&args);
        let started = std::time::Instant::now();
        let result = self.dispatch(op, args).await;
        let duration_ms = started.elapsed().as_millis() as i64;
        let (status, outcome) = match &result {
            Ok(value) => (
                "ok",
                json!({"result": crate::activity::result_brief(value)}),
            ),
            Err(error) => ("error", json!({"error": error.to_string()})),
        };
        let db = self.db.clone();
        let op = op.to_string();
        tokio::task::spawn_blocking(move || {
            let mut summary = json!({"op": op, "args": safe_args});
            if let (Some(target), Value::Object(extra)) = (summary.as_object_mut(), outcome) {
                target.extend(extra);
            }
            crate::activity::record(
                &db,
                crate::activity::Event {
                    kind: "action",
                    title: label.to_string(),
                    status,
                    duration_ms: Some(duration_ms),
                    summary,
                    detail: None,
                },
            );
        });
        result
    }

    async fn dispatch(&self, op: &str, args: Value) -> Result<Value, AppError> {
        match op {
            "activity_list" => {
                let kind = args
                    .get("kind")
                    .and_then(Value::as_str)
                    .filter(|v| !v.is_empty())
                    .map(str::to_string);
                let before = args.get("beforeId").and_then(Value::as_i64);
                let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(100) as u32;
                let hide_polling = args
                    .get("hidePolling")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let hide_routine = args
                    .get("hideRoutine")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                self.call_blocking(move |db| {
                    to_json(crate::activity::list(
                        db,
                        kind.as_deref(),
                        before,
                        limit,
                        hide_polling,
                        hide_routine,
                    )?)
                })
                .await
            }
            "activity_detail" => {
                let id = args
                    .get("id")
                    .and_then(Value::as_i64)
                    .ok_or_else(|| AppError::InvalidInput("Missing id".into()))?;
                self.call_blocking(move |db| {
                    Ok(crate::activity::detail(db, id)?.unwrap_or(Value::Null))
                })
                .await
            }
            "subscriptions_get" => {
                self.call_blocking(move |db| to_json(crate::subscriptions::load(db)?))
                    .await
            }
            "subscriptions_save" => {
                let records = serde_json::from_value(
                    args.get("subscriptions").cloned().unwrap_or(Value::Null),
                )
                .map_err(|_| AppError::InvalidInput("订阅列表无效".into()))?;
                self.call_blocking(move |db| {
                    crate::subscriptions::save(db, records)?;
                    Ok(json!(true))
                })
                .await
            }
            "usage_cycles_get" => {
                self.call_blocking(move |db| {
                    let raw = db.get_setting("usage_cycles_v1")?;
                    let parsed: Value = match raw {
                        Some(text) => serde_json::from_str(&text).unwrap_or_else(|_| json!([])),
                        None => json!([]),
                    };
                    if parsed.is_array() {
                        Ok(parsed)
                    } else {
                        Ok(json!([]))
                    }
                })
                .await
            }
            "usage_cycles_save" => {
                let plans = args
                    .get("plans")
                    .and_then(Value::as_array)
                    .ok_or_else(|| AppError::InvalidInput("周期方案列表无效".into()))?;
                if plans.len() > 50 {
                    return Err(AppError::InvalidInput("周期方案数量不能超过 50 个".into()));
                }
                let encoded = serde_json::to_string(plans)
                    .map_err(|e| AppError::InvalidInput(e.to_string()))?;
                self.call_blocking(move |db| {
                    db.set_setting("usage_cycles_v1", &encoded)?;
                    Ok(json!(true))
                })
                .await
            }
            "usage_cycle_history" => {
                #[derive(Deserialize)]
                #[serde(rename_all = "camelCase")]
                struct WindowBound {
                    start_date: i64,
                    end_date: i64,
                }
                let q: Query = serde_json::from_value(args.clone())
                    .map_err(|e| AppError::InvalidInput(e.to_string()))?;
                let windows: Vec<WindowBound> = serde_json::from_value(
                    args.get("windows").cloned().unwrap_or_else(|| json!([])),
                )
                .map_err(|e| AppError::InvalidInput(e.to_string()))?;
                if windows.len() > 8 {
                    return Err(AppError::InvalidInput("周期窗口数量超出限制".into()));
                }
                let cache_args = args.clone();
                self.call_blocking(move |db| {
                    let target_db = Self::query_selected_database(db, &q)?;
                    let epoch = target_db
                        .write_epoch
                        .load(std::sync::atomic::Ordering::Relaxed);
                    let key = result_key(&target_db, epoch, "usage_cycle_history", &cache_args);
                    if let Some(hit) = cached_result(&key) {
                        return Ok(hit);
                    }
                    let f = &q.filters;
                    let a = f.app_type.as_deref();
                    let p = f.provider_name.as_deref();
                    let m = f.model.as_deref();
                    let ef = f
                        .reasoning_effort
                        .as_deref()
                        .map(str::trim)
                        .filter(|v| !v.is_empty());
                    let summaries = target_db.with_read_connection(|conn| {
                        let mut out = Vec::with_capacity(windows.len());
                        for w in &windows {
                            let summary = Database::usage_summary_with_effort_impl(
                                conn,
                                Some(w.start_date),
                                Some(w.end_date),
                                a,
                                p,
                                m,
                                ef,
                                false,
                            )?;
                            out.push(summary);
                        }
                        Ok::<_, AppError>(out)
                    })?;
                    let value = to_json(summaries)?;
                    store_result(key, &value);
                    Ok(value)
                })
                .await
            }
            "subscription_usage" => {
                // `dailyLimit` only affects the length of the returned daily series, not the aggregation,
                // so it must not be folded into `SummaryQuery` (that is the public contract of the HTTP API).
                let mut query_args = args.clone();
                let daily_limit = query_args
                    .as_object_mut()
                    .and_then(|map| map.remove("dailyLimit"))
                    .and_then(|value| value.as_u64())
                    .map(|value| value.min(366) as usize);
                let query = serde_json::from_value(query_args)
                    .map_err(|e| AppError::InvalidInput(e.to_string()))?;
                let db = self.db.clone();
                let mut value = tokio::task::spawn_blocking(move || {
                    lan_usage::public_api::local_summary(&db, query)
                })
                .await
                .map_err(|e| AppError::Message(e.to_string()))?
                .map_err(structured_usage_error)?;
                if let Some(limit) = daily_limit {
                    if let Some(daily) = value.get_mut("daily").and_then(Value::as_array_mut) {
                        if daily.len() > limit {
                            let start = daily.len() - limit;
                            daily.drain(0..start);
                        }
                    }
                }
                Ok(value)
            }
            "subscription_cycle_usage" => {
                // The usage within the current quota cycle; the response body matches `subscription_usage`.
                let query = serde_json::from_value(args)
                    .map_err(|e| AppError::InvalidInput(e.to_string()))?;
                let db = self.db.clone();
                tokio::task::spawn_blocking(move || {
                    lan_usage::public_api::local_cycle_summary(&db, query)
                })
                .await
                .map_err(|e| AppError::Message(e.to_string()))?
                .map_err(structured_usage_error)
            }
            "subscription_cycle_series" => {
                // The usage series of the last few quota cycles (grouped by calendar day).
                let query = serde_json::from_value(args)
                    .map_err(|e| AppError::InvalidInput(e.to_string()))?;
                let db = self.db.clone();
                tokio::task::spawn_blocking(move || {
                    lan_usage::public_api::local_cycle_series(&db, query)
                })
                .await
                .map_err(|e| AppError::Message(e.to_string()))?
                .map_err(structured_usage_error)
            }
            // Every op below that touches the database goes through call_blocking: the connection lock is a
            // std::sync::Mutex, and calling it directly from async while a scan batch holds the lock would
            // stall a tokio worker and slow down the LAN service and the revision poll on the same runtime.
            "usage_api_key_status" => {
                self.call_blocking(|db| {
                    Ok(json!({"configured":lan_usage::public_api::key_configured(db)?}))
                })
                .await
            }
            "usage_api_key_rotate" => {
                self.call_blocking(|db| Ok(json!({"key":lan_usage::public_api::rotate_key(db)?})))
                    .await
            }
            "usage_api_key_revoke" => {
                self.call_blocking(|db| {
                    lan_usage::public_api::revoke_key(db)?;
                    Ok(json!(true))
                })
                .await
            }
            "scan_revision" => Ok(
                json!({"revision":session_usage::scan_revision(),"epoch":self.db.write_epoch.load(std::sync::atomic::Ordering::Relaxed)}),
            ),
            "tray_dashboard" => {
                let q: Query = serde_json::from_value(args.clone())
                    .map_err(|e| AppError::InvalidInput(e.to_string()))?;
                let peer = args
                    .get("deviceId")
                    .and_then(Value::as_str)
                    .filter(|v| !v.is_empty())
                    .map(str::to_string);
                self.call_blocking(move |db| {
                    // Summary, per-app and daily totals don't depend on the projection's namespaced
                    // provider ids, so with no peer snapshots the all-device view is the local one
                    // and the projection (a full copy of the local records) need not be rebuilt.
                    let multi = q.multi_device
                        && db.with_read_connection(lan_usage::projection::has_peer_snapshots)?;
                    let db = if let Some(peer) = peer {
                        lan_usage::projection::database_for_peer(db, &peer)?
                    } else {
                        Self::query_database(db, multi)?
                    };
                    Self::tray_dashboard_at(&db, &q, &args, chrono::Local::now())
                })
                .await
            }
            "overview_model_usage" => {
                let start = match args.get("startDate") {
                    None | Some(Value::Null) => None,
                    Some(v) => Some(
                        v.as_i64()
                            .ok_or_else(|| AppError::InvalidInput("Invalid startDate".into()))?,
                    ),
                };
                let multi_device = args
                    .get("multiDevice")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                self.call_blocking(move |db| {
                    let multi = multi_device
                        && db.with_read_connection(lan_usage::projection::has_peer_snapshots)?;
                    let db = Self::query_database(db, multi)?;
                    Self::overview_model_usage_at(&db, start, chrono::Local::now())
                })
                .await
            }
            "model_usage_breakdown" => {
                let q: Query = serde_json::from_value(args.clone())
                    .map_err(|e| AppError::InvalidInput(e.to_string()))?;
                let cache_args = args.clone();
                self.call_blocking(move |db| {
                    let multi = q.multi_device
                        && db.with_read_connection(lan_usage::projection::has_peer_snapshots)?;
                    let target_db = if multi {
                        Self::query_selected_database(db, &q)?
                    } else {
                        db.clone()
                    };
                    let epoch = target_db.data_epoch();
                    let now = chrono::Local::now();
                    let mut key =
                        result_key_at(&target_db, epoch, "model_usage_breakdown", &cache_args, now);
                    let f = &q.filters;
                    let (s, requested_end) = (f.start_date, f.end_date);
                    let end = requested_end.unwrap_or_else(|| now.timestamp());
                    let a = f.app_type.as_deref().filter(|v| !v.is_empty());
                    let p = f.provider_name.as_deref().filter(|v| !v.is_empty());
                    let m = f.model.as_deref().filter(|v| !v.is_empty());
                    let ef = f
                        .reasoning_effort
                        .as_deref()
                        .map(str::trim)
                        .filter(|v| !v.is_empty());
                    target_db.with_read_connection(|conn| {
                        if requested_end.is_none() {
                            include_latest_request_in_key(conn, &mut key, end)?;
                        }
                        if let Some(hit) = cached_result(&key) {
                            return Ok(hit);
                        }
                        if s.is_some_and(|start| start > end) {
                            let empty = json!({"models":[],"modelEfforts":[],"modelTrends":[]});
                            store_result(key, &empty);
                            return Ok(empty);
                        }
                        let models = Database::model_stats_with_effort_impl(
                            conn,
                            s,
                            Some(end),
                            a,
                            p,
                            m,
                            ef,
                            false,
                        )?;
                        let model_efforts = Database::model_effort_stats_impl(
                            conn,
                            s,
                            Some(end),
                            a,
                            p,
                            m,
                            ef,
                            false,
                        )?;
                        let trend_start =
                            match s {
                                Some(start) => Some(start),
                                None => Database::first_usage_date_with_effort_on_conn(
                                    conn, a, p, m, ef,
                                )?
                                .as_deref()
                                .and_then(|date| {
                                    chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d").ok()
                                })
                                .and_then(|day| day.and_hms_opt(0, 0, 0))
                                .and_then(|day| chrono::Local.from_local_datetime(&day).earliest())
                                .map(|time| time.timestamp()),
                            };
                        let model_trends = if s.is_none() && trend_start.is_none() {
                            Vec::new()
                        } else {
                            Database::model_trends_with_effort_impl(
                                conn,
                                trend_start,
                                Some(end),
                                a,
                                p,
                                m,
                                ef,
                                false,
                            )?
                        };
                        let value = json!({
                            "models": models,
                            "modelEfforts": model_efforts,
                            "modelTrends": model_trends,
                        });
                        store_result(key, &value);
                        Ok(value)
                    })
                })
                .await
            }
            "network_international_ipv4" => crate::network_overview::international_ipv4().await,
            "network_snapshot" => {
                let force = args
                    .get("refreshMetadata")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                tokio::task::spawn_blocking(move || crate::network_overview::snapshot(force))
                    .await
                    .map_err(|e| AppError::Message(e.to_string()))
            }
            "markets_config_get" => {
                self.call_blocking(move |db| to_json(crate::markets::load_config(db)?))
                    .await
            }
            "markets_config_save" => {
                let cfg: crate::markets::MarketsConfig = serde_json::from_value(args)
                    .map_err(|e| AppError::InvalidInput(e.to_string()))?;
                self.call_blocking(move |db| {
                    crate::markets::save_config(db, &cfg)?;
                    to_json(cfg)
                })
                .await
            }
            "markets_quotes" => {
                let items: Vec<crate::markets::WatchItem> = args
                    .get("items")
                    .cloned()
                    .ok_or_else(|| AppError::InvalidInput("items is required".into()))
                    .and_then(|v| {
                        serde_json::from_value(v).map_err(|e| AppError::InvalidInput(e.to_string()))
                    })?;
                if items.len() > crate::markets::MAX_QUOTE_ITEMS {
                    return Err(AppError::InvalidInput(format!(
                        "一次最多查询 {} 个代码",
                        crate::markets::MAX_QUOTE_ITEMS
                    )));
                }
                let skip_sparkline = args
                    .get("skipSparkline")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                to_json(crate::markets::fetch_quotes(items, skip_sparkline).await)
            }
            "markets_chart" => {
                let symbol = args
                    .get("symbol")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let range = args
                    .get("range")
                    .and_then(Value::as_str)
                    .unwrap_or("1d")
                    .to_string();
                to_json(crate::markets::fetch_chart(&symbol, &range).await?)
            }
            "markets_search" => {
                let query = args
                    .get("query")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                to_json(crate::markets::search_symbols(&query).await)
            }
            "markets_fx" => to_json(crate::markets::fetch_fx_rates().await?),
            "markets_sparklines" => {
                let symbols: Vec<String> = args
                    .get("symbols")
                    .cloned()
                    .and_then(|v| serde_json::from_value(v).ok())
                    .unwrap_or_default();
                to_json(crate::markets::fetch_sparklines(symbols).await)
            }
            "markets_extremes" => {
                let symbols: Vec<String> = args
                    .get("symbols")
                    .cloned()
                    .and_then(|v| serde_json::from_value(v).ok())
                    .unwrap_or_default();
                let batch_limit =
                    args.get("batchLimit").and_then(Value::as_u64).unwrap_or(16) as usize;
                let cached = self
                    .call_blocking(move |db| crate::markets::load_extremes_cache(db))
                    .await?;
                let (updates, response) =
                    crate::markets::fetch_extremes_batch(cached, symbols, batch_limit).await;
                if !updates.is_empty() {
                    self.call_blocking(move |db| {
                        crate::markets::merge_and_save_extremes(db, updates)?;
                        Ok(())
                    })
                    .await?;
                }
                to_json(response)
            }
            "markets_financials" => {
                let symbol = args
                    .get("symbol")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let cached = self
                    .call_blocking(move |db| crate::markets::load_financials_cache(db))
                    .await?;
                let (updated, response) = crate::markets::fetch_financials(cached, &symbol).await?;
                if let Some(entry) = updated {
                    let sym_for_save = symbol.clone();
                    self.call_blocking(move |db| {
                        crate::markets::save_financials_entry(db, &sym_for_save, entry)?;
                        Ok(())
                    })
                    .await?;
                }
                to_json(response)
            }
            "benchmarks_get" => {
                self.call_blocking(move |db| to_json(crate::benchmarks::load_state(db)?))
                    .await
            }
            "benchmarks_config_save" => {
                let input: crate::benchmarks::BenchmarksConfigSave =
                    serde_json::from_value(args)
                        .map_err(|e| AppError::InvalidInput(e.to_string()))?;
                self.call_blocking(move |db| to_json(crate::benchmarks::save_config(db, &input)?))
                    .await
            }
            "benchmarks_fetch" => {
                let (api_key, tier) = self
                    .call_blocking(move |db| crate::benchmarks::load_api_key_and_tier(db))
                    .await?;
                let key = api_key.ok_or_else(|| {
                    AppError::InvalidInput("请先配置 Artificial Analysis API Key".into())
                })?;
                let snapshot = crate::benchmarks::fetch_artificial_analysis(&key, &tier).await?;
                let to_save = snapshot.clone();
                self.call_blocking(move |db| crate::benchmarks::save_snapshot(db, &to_save))
                    .await?;
                to_json(snapshot)
            }
            "status" => self.call_blocking(move |db| Self::status_impl(db)).await,
            "top_bar_config_get" => {
                self.call_blocking(move |db| {
                    let raw = db.get_setting("top_bar_config_v1")?;
                    let parsed = raw
                        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                        .filter(Value::is_object)
                        .unwrap_or(Value::Null);
                    Ok(parsed)
                })
                .await
            }
            "top_bar_config_save" => {
                if !args.is_object() {
                    return Err(AppError::InvalidInput(
                        "Top bar config must be a JSON object".into(),
                    ));
                }
                let encoded = serde_json::to_string(&args)
                    .map_err(|e| AppError::InvalidInput(e.to_string()))?;
                let saved = args.clone();
                self.call_blocking(move |db| {
                    db.set_setting_quietly("top_bar_config_v1", &encoded)?;
                    Ok(saved)
                })
                .await
            }
            "preferences_save" => {
                let interval = args
                    .get("refreshInterval")
                    .and_then(Value::as_str)
                    .ok_or_else(|| AppError::InvalidInput("Refresh interval required".into()))?;
                if !["30", "60", "manual"].contains(&interval) {
                    return Err(AppError::InvalidInput(
                        "Unsupported refresh interval".into(),
                    ));
                }
                let interval = interval.to_string();
                self.call_blocking(move |db| {
                    db.set_setting("usage_refresh_interval", &interval)?;
                    Self::status_impl(db)
                })
                .await
            }
            "dashboard" => {
                let q: Query = serde_json::from_value(args.clone())
                    .map_err(|e| AppError::InvalidInput(e.to_string()))?;
                self.call_blocking(move |db| Self::dashboard_impl(db, &q, &args))
                    .await
            }
            "insights" => {
                let q: Query = serde_json::from_value(args.clone())
                    .map_err(|e| AppError::InvalidInput(e.to_string()))?;
                self.call_blocking(move |db| Self::insights_impl(db, &q, &args))
                    .await
            }
            "token_audit" => {
                let q: crate::token_audit::TokenAuditQuery = serde_json::from_value(args)
                    .map_err(|e| AppError::InvalidInput(e.to_string()))?;
                self.call_blocking(move |db| to_json(crate::token_audit::run_audit(db, &q)?))
                    .await
            }
            "token_audit_config_save" => {
                let dirs: Vec<String> =
                    serde_json::from_value(args.get("scanDirs").cloned().unwrap_or(json!([])))
                        .map_err(|e| AppError::InvalidInput(e.to_string()))?;
                self.call_blocking(move |db| {
                    let saved = crate::token_audit::save_scan_dirs(db, &dirs)?;
                    Ok(json!({ "scanDirs": saved }))
                })
                .await
            }
            "token_audit_config_get" => {
                self.call_blocking(|db| {
                    Ok(json!({ "scanDirs": crate::token_audit::load_scan_dirs(db)? }))
                })
                .await
            }
            "token_audit_config_update" => {
                let dir = string_arg(&args, "dir")?.to_owned();
                let add = args
                    .get("add")
                    .and_then(Value::as_bool)
                    .ok_or_else(|| AppError::InvalidInput("Missing add setting".into()))?;
                self.call_blocking(move |db| {
                    let saved = crate::token_audit::update_scan_dir(db, dir, add)?;
                    Ok(json!({ "scanDirs": saved }))
                })
                .await
            }
            "session_turns" => {
                let q: Query = serde_json::from_value(args.clone())
                    .map_err(|e| AppError::InvalidInput(e.to_string()))?;
                let session_id = args
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                self.call_blocking(move |db| {
                    let target_db = Self::query_selected_database(db, &q)?;
                    let f = &q.filters;
                    let data = target_db.with_read_connection(|conn| {
                        crate::insights::query_session_turns_on_conn(
                            conn,
                            &session_id,
                            f.app_type.as_deref(),
                            f.start_date,
                            f.end_date,
                        )
                    })?;
                    to_json(data)
                })
                .await
            }
            "session_trace" => {
                let q: Query = serde_json::from_value(args.clone())
                    .map_err(|e| AppError::InvalidInput(e.to_string()))?;
                let session_id = args
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                // With only peers selected the session cannot be on this machine, so its
                // transcript files must not be looked up locally.
                let peers_only = q.multi_device
                    && q.device_ids
                        .as_ref()
                        .is_some_and(|ids| !ids.iter().any(|id| id == "local"));
                self.call_blocking(move |db| {
                    let target_db = Self::query_selected_database(db, &q)?;
                    let f = &q.filters;
                    let data = target_db.with_read_connection(|conn| {
                        crate::trace::query_session_trace_on_conn(
                            conn,
                            &session_id,
                            f.app_type.as_deref(),
                            f.start_date,
                            f.end_date,
                            peers_only,
                        )
                    })?;
                    to_json(data)
                })
                .await
            }
            "request_detail" => {
                let q: Query = serde_json::from_value(args)
                    .map_err(|e| AppError::InvalidInput(e.to_string()))?;
                self.call_blocking(move |db| {
                    let db = Self::query_selected_database(db, &q)?;
                    to_json(db.get_request_detail(&q.request_id)?)
                })
                .await
            }
            "sources_save" => {
                let selected: Vec<String> =
                    serde_json::from_value(args.get("enabled").cloned().unwrap_or(json!([])))
                        .map_err(|e| AppError::InvalidInput(e.to_string()))?;
                if selected.iter().any(|id| !APPS.iter().any(|a| a.0 == id)) {
                    return Err(AppError::InvalidInput("Unknown application source".into()));
                }
                let encoded = serde_json::to_string(&selected)
                    .map_err(|e| AppError::Message(e.to_string()))?;
                self.call_blocking(move |db| {
                    db.set_setting("usage_enabled_sources", &encoded)?;
                    Self::status_impl(db)
                })
                .await
            }
            "sync" => {
                let result = self
                    .scan_local(
                        args.get("automatic")
                            .and_then(Value::as_bool)
                            .unwrap_or(false),
                    )
                    .await?;
                let skipped_read_only = self
                    .call_blocking(|db| {
                        let own = identity::device_id(db)?;
                        Ok(storage::list_devices(db)?
                            .into_iter()
                            .filter(|d| d.enabled && !d.sync_enabled && d.device_id != own)
                            .count())
                    })
                    .await?;
                let mut peers = Vec::new();
                for (id, result) in lan_usage::client::sync_all(&self.db).await {
                    peers.push(match result {
                        Ok(count) => json!({"deviceId":id,"imported":count}),
                        Err(e) => json!({"deviceId":id,"error":e.to_string()}),
                    });
                }
                Ok(json!({"scan":result,"peers":peers,"skippedReadOnly":skipped_read_only}))
            }
            "import_cc_switch" => {
                let _guard = self.scan_lock.lock().await;
                let path = args
                    .get("path")
                    .and_then(Value::as_str)
                    .filter(|v| !v.trim().is_empty())
                    .map(PathBuf::from)
                    .unwrap_or_else(Self::cc_switch_path);
                let db = self.db.clone();
                let imported =
                    tokio::task::spawn_blocking(move || db.import_cc_switch(&path, None))
                        .await
                        .map_err(|e| AppError::Message(e.to_string()))??;
                self.call_blocking(|db| db.delete_setting("usage_initial_import_error"))
                    .await?;
                to_json(imported)
            }
            "pricing_list" => {
                self.call_blocking(move |db| {
                    db.ensure_model_pricing_seeded()?;
                    model_pricing::sync_local_model_pricing(db)?;
                    let conn = lock_conn!(db.conn);
                    let mut out = Vec::new();
                    {
                        let mut stmt = conn.prepare(
                            "SELECT provider_id, model_id, display_name,
                                    input_cost_per_million, output_cost_per_million,
                                    cache_read_cost_per_million, cache_creation_cost_per_million
                             FROM provider_model_pricing
                             ORDER BY provider_id, model_id",
                        )?;
                        let rows = stmt.query_map([], |r| {
                            Ok(model_pricing::ModelPricingInfo {
                                provider_id: Some(r.get(0)?),
                                model_id: r.get(1)?,
                                display_name: r.get(2)?,
                                input_cost_per_million: r.get(3)?,
                                output_cost_per_million: r.get(4)?,
                                cache_read_cost_per_million: r.get(5)?,
                                cache_creation_cost_per_million: r.get(6)?,
                                imported_prices: None,
                            })
                        })?;
                        for row in rows {
                            out.push(row?);
                        }
                    }
                    {
                        let mut stmt = conn.prepare(
                            "SELECT model_id, display_name,
                                    input_cost_per_million, output_cost_per_million,
                                    cache_read_cost_per_million, cache_creation_cost_per_million
                             FROM model_pricing
                             ORDER BY model_id",
                        )?;
                        let rows = stmt.query_map([], |r| {
                            Ok(model_pricing::ModelPricingInfo {
                                provider_id: None,
                                model_id: r.get(0)?,
                                display_name: r.get(1)?,
                                input_cost_per_million: r.get(2)?,
                                output_cost_per_million: r.get(3)?,
                                cache_read_cost_per_million: r.get(4)?,
                                cache_creation_cost_per_million: r.get(5)?,
                                imported_prices: None,
                            })
                        })?;
                        for row in rows {
                            out.push(row?);
                        }
                    }
                    to_json(out)
                })
                .await
            }
            "known_providers" => {
                self.call_blocking(move |db| {
                    db.with_read_connection(|conn| to_json(Database::known_providers_impl(conn)?))
                })
                .await
            }
            "pricing_update" => {
                let previous = args
                    .get("previousModelId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|model_id| model_pricing::PricingKeyRef {
                        provider_id: args
                            .get("previousProviderId")
                            .and_then(Value::as_str)
                            .map(str::to_string),
                        model_id: model_id.to_string(),
                    });
                let entry = serde_json::from_value(args)
                    .map_err(|e| AppError::InvalidInput(e.to_string()))?;
                // Changing a price backfills historical costs (possibly a large batch UPDATE), so it has to leave the async thread.
                self.call_blocking(move |db| {
                    to_json(model_pricing::update_model_pricing_with_previous(
                        db, entry, previous,
                    )?)
                })
                .await
            }
            "pricing_batch" => {
                let entries =
                    serde_json::from_value(args.get("entries").cloned().unwrap_or(json!([])))
                        .map_err(|e| AppError::InvalidInput(e.to_string()))?;
                let options = model_pricing::BatchUpdateOptions {
                    skip_deleted: args
                        .get("skipDeleted")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                    skip_existing: args
                        .get("skipExisting")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                    // Only the models.dev sync and catalog import use the batch call.
                    imported: true,
                };
                self.call_blocking(move |db| {
                    to_json(model_pricing::update_model_pricing_batch_with_options(
                        db, entries, options,
                    )?)
                })
                .await
            }
            "pricing_delete" => {
                let id = args
                    .get("modelId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| AppError::InvalidInput("Model ID is required".into()))?
                    .to_string();
                let provider_id = args
                    .get("providerId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(str::to_string);
                self.call_blocking(move |db| {
                    model_pricing::delete_model_pricing_scoped(db, provider_id.as_deref(), &id)?;
                    Ok(json!(true))
                })
                .await
            }
            "pricing_backfill" => {
                // Recompute historical costs (either missing-only or full scoped recalculation).
                let preview = args
                    .get("preview")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let include_priced = args
                    .get("includePriced")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let provider_id = args
                    .get("providerId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(str::to_string);
                let model_id = args
                    .get("modelId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(str::to_string);
                self.call_blocking(move |db| {
                    to_json(db.recalculate_usage_costs(
                        provider_id.as_deref(),
                        model_id.as_deref(),
                        include_priced,
                        preview,
                    )?)
                })
                .await
            }
            "history_repair" => {
                let preview = args
                    .get("preview")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let repair_providers = args
                    .get("repairProviders")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                let repair_efforts = args
                    .get("repairEfforts")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                let recalculate_costs = args
                    .get("recalculateCosts")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                let overwrite_existing_costs = args
                    .get("overwriteExistingCosts")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                self.call_blocking(move |db| {
                    let mut warnings: Vec<String> = Vec::new();
                    let mut simulated_providers = std::collections::HashMap::<String, String>::new();
                    let mut simulated_rollup_providers =
                        crate::services::usage_costs::SimulatedRollupProviders::new();
                    let mut opencode_count = 0usize;
                    let mut codex_count = 0usize;
                    let mut kimi_count = 0usize;
                    let mut mcode_count = 0usize;
                    let mut rollup_count = 0usize;
                    let mut claude_efforts = 0usize;
                    let mut codex_efforts = 0usize;
                    let mut opencode_efforts = 0usize;
                    let mut pi_efforts = 0usize;
                    let mut agy_efforts = 0usize;

                    if repair_providers {
                        match crate::services::session_usage_opencode::backfill_opencode_providers(
                            db, preview,
                        ) {
                            Ok((count, map)) => {
                                opencode_count = count;
                                if preview {
                                    simulated_providers.extend(map);
                                }
                            }
                            Err(e) => warnings.push(format!("OpenCode: {e}")),
                        }
                        match crate::services::session_usage_codex::backfill_codex_providers(
                            db, preview,
                        ) {
                            Ok((count, map)) => {
                                codex_count = count;
                                if preview {
                                    simulated_providers.extend(map);
                                }
                            }
                            Err(e) => warnings.push(format!("Codex: {e}")),
                        }
                        match crate::services::session_usage_kimi::backfill_kimi_providers(
                            db, preview,
                        ) {
                            Ok((count, map)) => {
                                kimi_count = count;
                                if preview {
                                    simulated_providers.extend(map);
                                }
                            }
                            Err(e) => warnings.push(format!("Kimi Code: {e}")),
                        }
                        match crate::services::session_usage_mcode::backfill_mcode_providers(
                            db, preview,
                        ) {
                            Ok((count, map)) => {
                                mcode_count = count;
                                if preview {
                                    simulated_providers.extend(map);
                                }
                            }
                            Err(e) => warnings.push(format!("MiniMax Code: {e}")),
                        }
                        match db.remap_placeholder_rollup_providers(preview, &simulated_providers) {
                            Ok((count, map)) => {
                                rollup_count = count;
                                if preview {
                                    simulated_rollup_providers.extend(map);
                                }
                            }
                            Err(e) => warnings.push(format!("日汇总平台: {e}")),
                        }
                    }

                    if repair_efforts {
                        match session_usage::backfill_claude_efforts(db, preview) {
                            Ok(count) => claude_efforts = count,
                            Err(e) => warnings.push(format!("Claude 等级: {e}")),
                        }
                        match crate::services::session_usage_codex::backfill_codex_efforts(
                            db, preview,
                        ) {
                            Ok(count) => codex_efforts = count,
                            Err(e) => warnings.push(format!("Codex 等级: {e}")),
                        }
                        match crate::services::session_usage_opencode::backfill_opencode_efforts(
                            db, preview,
                        ) {
                            Ok(count) => opencode_efforts = count,
                            Err(e) => warnings.push(format!("OpenCode 等级: {e}")),
                        }
                        match crate::services::session_usage_pi::backfill_pi_efforts(db, preview) {
                            Ok(count) => pi_efforts = count,
                            Err(e) => warnings.push(format!("Pi 等级: {e}")),
                        }
                        match crate::services::session_usage_agy::backfill_agy_and_gemini_efforts(
                            db, preview,
                        ) {
                            Ok(count) => agy_efforts = count,
                            Err(e) => warnings.push(format!("Antigravity/Gemini 等级: {e}")),
                        }
                    }

                    let costs = if recalculate_costs {
                        db.recalculate_usage_costs_detailed_with_rollups(
                            None,
                            None,
                            overwrite_existing_costs,
                            preview,
                            preview.then_some(&simulated_providers),
                            preview.then_some(&simulated_rollup_providers),
                        )?
                    } else {
                        usage_stats::RecalculateCostBreakdown::default()
                    };

                    let provider_total = opencode_count + codex_count + kimi_count + mcode_count + rollup_count;
                    let effort_total =
                        claude_efforts + codex_efforts + opencode_efforts + pi_efforts + agy_efforts;
                    if !preview && (provider_total > 0 || effort_total > 0 || costs.total > 0) {
                        log::info!(
                            "[HISTORY-REPAIR] 已修复历史数据: 回刷平台 {} 条 (opencode={}, codex={}, kimi={}, mcode={}, rollups={}), 补齐等级 {} 条 (claude={}, codex={}, opencode={}, pi={}, agy={}), 重算费用 {} 条 (明细={}, 日汇总={})",
                            provider_total,
                            opencode_count,
                            codex_count,
                            kimi_count,
                            mcode_count,
                            rollup_count,
                            effort_total,
                            claude_efforts,
                            codex_efforts,
                            opencode_efforts,
                            pi_efforts,
                            agy_efforts,
                            costs.total,
                            costs.detail_rows,
                            costs.rollup_rows
                        );
                    }

                    Ok(json!({
                        "preview": preview,
                        "providers": {
                            "total": provider_total,
                            "opencode": opencode_count,
                            "codex": codex_count,
                            "kimi": kimi_count,
                            "mcode": mcode_count,
                            "rollups": rollup_count,
                        },
                        "efforts": {
                            "total": effort_total,
                            "claude": claude_efforts,
                            "codex": codex_efforts,
                            "opencode": opencode_efforts,
                            "pi": pi_efforts,
                            "agy": agy_efforts,
                        },
                        "costs": costs,
                        "warnings": warnings,
                    }))
                })
                .await
            }
            "modelsdev_config_get" => {
                self.call_blocking(|db| to_json(model_pricing::get_models_dev_sync_state(db)?))
                    .await
            }
            "modelsdev_config_save" => {
                let config = serde_json::from_value(args.get("config").cloned().unwrap_or(args))
                    .map_err(|e| AppError::InvalidInput(e.to_string()))?;
                self.call_blocking(move |db| {
                    model_pricing::save_models_dev_sync_config(db, config)?;
                    to_json(model_pricing::get_models_dev_sync_state(db)?)
                })
                .await
            }
            "modelsdev_record_result" => {
                let synced_at = args.get("syncedAt").and_then(Value::as_i64);
                let error = args
                    .get("error")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                self.call_blocking(move |db| {
                    model_pricing::record_models_dev_sync_result(db, synced_at, error)?;
                    Ok(json!(true))
                })
                .await
            }
            "modelsdev_fetch" => {
                let url = "https://models.dev/api.json";
                let started = std::time::Instant::now();
                let client = reqwest::Client::builder()
                    .timeout(std::time::Duration::from_secs(30))
                    .build()
                    .map_err(|e| AppError::Message(e.to_string()))?;
                let response = match client.get(url).send().await {
                    Ok(resp) => resp,
                    Err(e) => {
                        let msg = e.to_string();
                        crate::activity::record_http_trace(crate::activity::OutboundHttpTrace {
                            provider: "models.dev".into(),
                            method: "GET".into(),
                            url: url.into(),
                            http_status: None,
                            duration_ms: started.elapsed().as_millis() as i64,
                            response_bytes: 0,
                            error: Some(msg.clone()),
                        });
                        return Err(AppError::Message(msg));
                    }
                };
                let status_code = response.status().as_u16();
                if !response.status().is_success() {
                    let msg = format!("models.dev returned HTTP {}", response.status());
                    crate::activity::record_http_trace(crate::activity::OutboundHttpTrace {
                        provider: "models.dev".into(),
                        method: "GET".into(),
                        url: url.into(),
                        http_status: Some(status_code),
                        duration_ms: started.elapsed().as_millis() as i64,
                        response_bytes: 0,
                        error: Some(msg.clone()),
                    });
                    return Err(AppError::Message(msg));
                }
                let bytes = response
                    .bytes()
                    .await
                    .map_err(|e| AppError::Message(e.to_string()))?;
                crate::activity::record_http_trace(crate::activity::OutboundHttpTrace {
                    provider: "models.dev".into(),
                    method: "GET".into(),
                    url: url.into(),
                    http_status: Some(status_code),
                    duration_ms: started.elapsed().as_millis() as i64,
                    response_bytes: bytes.len(),
                    error: None,
                });
                serde_json::from_slice::<Value>(&bytes)
                    .map_err(|e| AppError::Message(e.to_string()))
            }
            "lan_status" => {
                self.call_blocking(move |db| {
                    let code = lan_usage::pairing::code_status(db)?;
                    Ok(json!({
                        "settings": identity::share_settings(db),
                        "local": identity::device_info(db)?,
                        "devices": storage::list_devices(db)?,
                        "localAddresses": lan_usage::local_addresses(),
                        "pairCodeActive": code.expires_at.is_some(),
                        "pairCodeExpiresAt": code.expires_at,
                        "pairCodeId": code.id,
                        "pairCodeUsedId": code.used_id,
                    }))
                })
                .await
            }
            "lan_pair_code" => {
                let previous = self
                    .call_blocking(|db| Ok(identity::share_settings(db)))
                    .await?;
                let mut settings = previous.clone();
                if !settings.enabled {
                    settings.enabled = true;
                    let saved = settings.clone();
                    self.call_blocking(move |db| identity::save_share_settings(db, &saved))
                        .await?;
                }
                if let Err(err) =
                    lan_usage::ensure_server(self.db.clone(), self.scan_lock.clone()).await
                {
                    if !previous.enabled {
                        let _ = self
                            .call_blocking(move |db| identity::save_share_settings(db, &previous))
                            .await;
                    }
                    return Err(err);
                }
                self.call_blocking(|db| {
                    let (code, expires_at, id) = lan_usage::pairing::generate_tracked(db)?;
                    Ok(json!({"code":code,"expiresAt":expires_at,"id":id}))
                })
                .await
            }
            "lan_incoming_list" => {
                self.call_blocking(|db| to_json(lan_usage::pairing::incoming(db)?))
                    .await
            }
            "lan_incoming_revoke" => {
                let id = string_arg(&args, "deviceId")?.to_string();
                self.call_blocking(move |db| {
                    lan_usage::pairing::revoke(db, &id)?;
                    Ok(json!(true))
                })
                .await
            }
            "scan_local_only" => to_json(self.scan_local(false).await?),
            "scan_remote_start" | "scan_remote_status" => {
                let id = string_arg(&args, "deviceId")?;
                let key = string_arg(&args, "key")?;
                lan_usage::client::scan_request(&self.db, id, key, op == "scan_remote_start").await
            }
            "scan_remote_sync" => {
                let id = string_arg(&args, "deviceId")?;
                let count = lan_usage::client::sync_device(&self.db, id).await?;
                Ok(json!({"imported":count}))
            }
            "lan_settings_save" => {
                let previous = self
                    .call_blocking(|db| Ok(identity::share_settings(db)))
                    .await?;
                let settings: lan_usage::LanShareSettings = serde_json::from_value(args)
                    .map_err(|e| AppError::InvalidInput(e.to_string()))?;
                self.call_blocking(move |db| identity::save_share_settings(db, &settings))
                    .await?;
                if let Err(err) =
                    lan_usage::ensure_server(self.db.clone(), self.scan_lock.clone()).await
                {
                    let _ = self
                        .call_blocking(move |db| identity::save_share_settings(db, &previous))
                        .await;
                    return Err(err);
                }
                self.call_blocking(|db| to_json(identity::share_settings(db)))
                    .await
            }
            "lan_discover" => {
                let port = self
                    .call_blocking(|db| Ok(identity::share_settings(db).port))
                    .await?;
                // Probe both ports in parallel: each round has to wait out the full 1200ms deadline, so probing them serially is pure dead time.
                let mut found = if port == 17890 {
                    lan_usage::discovery::discover(port, 1200)
                        .await
                        .map_err(AppError::Message)?
                } else {
                    let (own_port, cc_switch_port) = tokio::join!(
                        lan_usage::discovery::discover(port, 1200),
                        lan_usage::discovery::discover(17890, 1200)
                    );
                    let mut merged = own_port.map_err(AppError::Message)?;
                    merged.extend(cc_switch_port.map_err(AppError::Message)?);
                    merged
                };
                let (own, old) = self
                    .call_blocking(|db| {
                        Ok((
                            identity::device_id(db)?,
                            db.get_setting("cc_switch_local_device_id")?
                                .unwrap_or_default(),
                        ))
                    })
                    .await?;
                found.retain(|d| d.device_id != own && d.device_id != old);
                let mut ids = std::collections::HashSet::new();
                found.retain(|d| ids.insert(d.device_id.clone()));
                to_json(found)
            }
            "lan_connect" => {
                // Alternate database steps and network requests: every database read or write goes through
                // call_blocking on its own, so waiting on the network holds no blocking thread and never
                // grabs the connection lock from async.
                let raw_host = args
                    .get("host")
                    .and_then(Value::as_str)
                    .ok_or_else(|| AppError::InvalidInput("Device address required".into()))?;
                let explicit_port = args
                    .get("port")
                    .and_then(Value::as_u64)
                    .and_then(|v| u16::try_from(v).ok());
                let (host, port) = parse_lan_host(raw_host, explicit_port)?;
                let read_only_after_sync = args
                    .get("readOnlyAfterSync")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let info = lan_usage::client::fetch_info(&host, port).await?;
                let previous_settings = self
                    .call_blocking(|db| Ok(identity::share_settings(db)))
                    .await?;
                let mut settings = previous_settings.clone();
                if !settings.enabled {
                    settings.enabled = true;
                    let saved = settings.clone();
                    self.call_blocking(move |db| identity::save_share_settings(db, &saved))
                        .await?;
                }
                if let Err(err) =
                    lan_usage::ensure_server(self.db.clone(), self.scan_lock.clone()).await
                {
                    if !previous_settings.enabled {
                        let _ = self
                            .call_blocking(move |db| {
                                identity::save_share_settings(db, &previous_settings)
                            })
                            .await;
                    }
                    return Err(err);
                }
                let code = string_arg(&args, "code")?;
                let reverse_token = lan_usage::pairing::new_token();
                // Self-connection check + local identity lookup without pre-authorizing `reverse_token`
                // before the remote pairing handshake succeeds (prevents unauthenticated exfiltration
                // during the request timeout and preserves any existing grant on failed re-pair).
                let local_info = {
                    let peer_id = info.device_id.clone();
                    self.call_blocking(move |db| {
                        if peer_id == identity::device_id(db)?
                            || Some(peer_id.as_str())
                                == db.get_setting("cc_switch_local_device_id")?.as_deref()
                        {
                            return Err(AppError::InvalidInput(
                                "This device is already included as local usage".into(),
                            ));
                        }
                        identity::device_info(db)
                    })
                    .await?
                };
                let token = lan_usage::client::pair(
                    &host,
                    port,
                    &local_info,
                    settings.port,
                    code,
                    &reverse_token,
                )
                .await?;
                {
                    let peer = info.clone();
                    self.call_blocking(move |db| {
                        lan_usage::pairing::store_grant(db, &peer.device_id, &reverse_token)?;
                        storage::register_paired_device(
                            db,
                            &peer,
                            &host,
                            port,
                            &token,
                            read_only_after_sync,
                        )
                    })
                    .await?;
                }
                let db = self.db.clone();
                let device_id = info.device_id.clone();
                tokio::spawn(async move {
                    if let Err(error) = lan_usage::client::sync_device(&db, &device_id).await {
                        log::warn!("首次设备同步失败: {error}");
                    }
                });
                Ok(
                    json!({"device":info,"syncPending":true,"readOnlyAfterSync":read_only_after_sync}),
                )
            }
            "lan_device_enabled" => {
                let id = string_arg(&args, "deviceId")?.to_string();
                let enabled = args
                    .get("enabled")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                self.call_blocking(move |db| {
                    storage::set_device_enabled(db, &id, enabled)?;
                    Ok(json!(true))
                })
                .await
            }
            "lan_device_mode" => {
                let id = string_arg(&args, "deviceId")?.to_string();
                let mode = args.get("mode").and_then(Value::as_str);
                let (enabled, sync_enabled) = match mode {
                    Some("sync") => (true, Some(true)),
                    Some("readonly") => (true, Some(false)),
                    Some("disabled") => (false, None),
                    Some(other) => {
                        return Err(AppError::InvalidInput(format!(
                            "Invalid device mode: {other}"
                        )))
                    }
                    None => {
                        let enabled =
                            args.get("enabled")
                                .and_then(Value::as_bool)
                                .ok_or_else(|| {
                                    AppError::InvalidInput("Missing mode or enabled".into())
                                })?;
                        let sync_enabled = args.get("syncEnabled").and_then(Value::as_bool);
                        (enabled, sync_enabled)
                    }
                };
                self.call_blocking(move |db| {
                    match sync_enabled {
                        Some(sync) => storage::set_device_mode(db, &id, enabled, sync)?,
                        None => storage::set_device_enabled(db, &id, enabled)?,
                    }
                    Ok(json!(true))
                })
                .await
            }
            "lan_disconnect" => {
                let id = string_arg(&args, "deviceId")?.to_string();
                let remote_revoked = lan_usage::client::revoke_remote(&self.db, &id)
                    .await
                    .is_ok();
                self.call_blocking(move |db| {
                    db.delete_setting(&format!("lan_outgoing_token_v1:{id}"))?;
                    lan_usage::pairing::revoke(db, &id)?;
                    storage::remove_device(db, &id)?;
                    Ok(json!({"remoteRevoked":remote_revoked}))
                })
                .await
            }
            _ => Err(AppError::InvalidInput(format!(
                "Unknown usage operation: {op}"
            ))),
        }
    }
}
fn to_json(value: impl Serialize) -> Result<Value, AppError> {
    serde_json::to_value(value).map_err(|e| AppError::Message(e.to_string()))
}
/// Encode a structured error into an envelope the frontend can parse.
///
/// The error channel of `usage_call` is a plain string: the Tauri command returns
/// `Result<Value, String>` and the browser bridge flattens the Rust-side `AppError` into text in
/// an `error` field as well. To keep `code` and `details` (for example the affected dates of a 422)
/// the command has to carry its own envelope, which the frontend unwraps via the
/// `observatoryError` marker.
///
/// The envelope uses a dedicated marker field instead of "parse it if it happens to be JSON",
/// so that a plain error message that is valid JSON is not misdetected.
fn structured_usage_error(error: lan_usage::public_api::ApiError) -> AppError {
    AppError::Message(serde_json::json!({ "observatoryError": error.to_json() }).to_string())
}
fn string_arg<'a>(args: &'a Value, key: &str) -> Result<&'a str, AppError> {
    args.get(key)
        .and_then(Value::as_str)
        .filter(|v| !v.is_empty())
        .ok_or_else(|| AppError::InvalidInput(format!("Missing {key}")))
}

fn parse_lan_host(raw: &str, explicit_port: Option<u16>) -> Result<(String, u16), AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::InvalidInput("Device address required".into()));
    }
    let lowered = trimmed.to_ascii_lowercase();
    let candidate = if lowered.starts_with("http://") || lowered.starts_with("https://") {
        trimmed.to_string()
    } else {
        format!("http://{trimmed}")
    };
    let url = url::Url::parse(&candidate)
        .map_err(|_| AppError::InvalidInput("Invalid device address".into()))?;
    if !matches!(url.scheme(), "http" | "https")
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(AppError::InvalidInput(
            "Enter an IP or hostname, optionally followed by :port".into(),
        ));
    }
    let host = url
        .host_str()
        .ok_or_else(|| AppError::InvalidInput("Invalid hostname".into()))?
        .to_string();
    let port = explicit_port.or(url.port()).unwrap_or(17891);
    Ok((host, port))
}

pub(crate) fn read_enabled_sources(db: &Database) -> Result<Vec<String>, AppError> {
    match db.get_setting("usage_enabled_sources")? {
        Some(value) => serde_json::from_str(&value)
            .map_err(|e| AppError::Config(format!("Invalid source selection: {e}"))),
        None => Ok(APPS.iter().map(|a| a.0.to_string()).collect()),
    }
}

/// Number of days detail records are retained: older detail records are aggregated by day into
/// `usage_daily_rollups` at the end of every scan and then deleted ([`Database::rollup_and_prune`]).
const PRUNE_RETENTION_DAYS: i64 = 30;

pub(crate) fn scan_database(
    db: &Database,
    enabled: &[String],
    trigger: crate::activity::ScanTrigger,
) -> session_usage::SessionSyncResult {
    let started = std::time::Instant::now();
    let mut result = session_usage::SessionSyncResult::default();
    type Scanner = fn(&Database) -> Result<session_usage::SessionSyncResult, AppError>;
    let scanners: &[(&str, Scanner)] = &[
        ("claude", session_usage::sync_claude_session_logs),
        (
            "codex",
            crate::services::session_usage_codex::sync_codex_usage,
        ),
        (
            "gemini",
            crate::services::session_usage_gemini::sync_gemini_usage,
        ),
        (
            "opencode",
            crate::services::session_usage_opencode::sync_opencode_usage,
        ),
        (
            "grokbuild",
            crate::services::session_usage_grokbuild::sync_grokbuild_usage,
        ),
        ("pi", crate::services::session_usage_pi::sync_pi_usage),
        (
            "mcode",
            crate::services::session_usage_mcode::sync_mcode_usage,
        ),
        ("agy", crate::services::session_usage_agy::sync_agy_usage),
        ("kimi", crate::services::session_usage_kimi::sync_kimi_usage),
        ("dsh", crate::services::session_usage_dsh::sync_dsh_usage),
        (
            "zcode",
            crate::services::session_usage_zcode::sync_zcode_usage,
        ),
    ];
    // Take the cursor and detail high-water marks once before and once after each collector, so the activity log can derive per-file read records.
    let mut probe = crate::activity::probe(db);
    let mut sources = Vec::new();
    for (id, scan) in scanners {
        if !enabled.iter().any(|v| v == id) {
            continue;
        }
        let source_started = std::time::Instant::now();
        let outcome = scan(db);
        let after = crate::activity::probe(db);
        let logged = match &outcome {
            Ok(r) => Ok(r.clone()),
            Err(e) => Err(e.to_string()),
        };
        match outcome {
            Ok(r) => result.merge(r),
            Err(e) => result.errors.push(format!("{id}: {e}")),
        }
        sources.push(crate::activity::SourceScan {
            id,
            name: APPS.iter().find(|app| app.0 == *id).map_or(id, |app| app.1),
            duration_ms: source_started.elapsed().as_millis() as i64,
            result: logged,
            rows: crate::activity::new_rows(db, probe.max_rowid(), after.max_rowid()),
            before: std::mem::replace(&mut probe, after.clone()),
            after,
        });
    }
    // Aggregate the detail records outside the retention window into the per-day table and then delete
    // them. There is an EXISTS early exit inside, so in steady state each round is just one index
    // probe; pruning does not count towards imported (that means "newly imported"), and the data
    // changes caused by pruning are covered by the revision and the write epoch of
    // record_sync_completed. A failed pruning does not block the result of this scan round.
    if let Err(e) = db.rollup_and_prune(PRUNE_RETENTION_DAYS) {
        result.errors.push(format!("剪枝: {e}"));
    }
    // If the pricing file changed at startup, run the missing full-table backfill here; on failure the flag is kept so the next round retries.
    if model_pricing::backfill_pending() {
        match db.backfill_missing_usage_costs() {
            Ok(updated) => {
                model_pricing::clear_backfill_pending();
                if updated > 0 {
                    log::info!("启动定价变更后已回填 {updated} 条缺失的用量成本");
                }
            }
            Err(e) => result.errors.push(format!("定价回填: {e}")),
        }
    }
    session_usage::notify_sync_result(&result);
    session_usage::record_sync_completed(chrono::Utc::now().timestamp_millis());
    crate::activity::record_scan(db, &trigger, started, sources);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn open_ended_result_key_uses_hour_for_intraday_and_day_for_multiday() {
        let db = Database::memory().unwrap();
        let morning = chrono::Local
            .with_ymd_and_hms(2026, 12, 1, 9, 15, 0)
            .earliest()
            .unwrap();
        let noon = chrono::Local
            .with_ymd_and_hms(2026, 12, 1, 12, 15, 0)
            .earliest()
            .unwrap();
        let today_start = chrono::Local
            .with_ymd_and_hms(2026, 12, 1, 0, 0, 0)
            .earliest()
            .unwrap()
            .timestamp();
        let week_start = today_start - 6 * 24 * 60 * 60;

        let today_args = json!({ "startDate": today_start });
        assert_ne!(
            result_key_at(&db, 1, "tray_dashboard", &today_args, morning),
            result_key_at(&db, 1, "tray_dashboard", &today_args, noon),
            "open-ended intraday query must roll over cache key when the hour changes"
        );
        let same_hour = chrono::Local
            .with_ymd_and_hms(2026, 12, 1, 9, 45, 0)
            .earliest()
            .unwrap();
        assert_eq!(
            result_key_at(&db, 1, "tray_dashboard", &today_args, morning),
            result_key_at(&db, 1, "tray_dashboard", &today_args, same_hour),
            "open-ended intraday query hits cache within the same hour"
        );

        let week_args = json!({ "startDate": week_start });
        assert_eq!(
            result_key_at(&db, 1, "tray_dashboard", &week_args, morning),
            result_key_at(&db, 1, "tray_dashboard", &week_args, noon),
            "open-ended multi-day query stays cached across hours of the same day"
        );
    }

    #[test]
    fn open_tray_dashboard_uses_one_cutoff_and_updates_when_later_records_age_in() {
        let db = Database::memory().unwrap();
        let now = chrono::Local
            .with_ymd_and_hms(2026, 12, 1, 9, 15, 0)
            .earliest()
            .unwrap();
        let ts = now.timestamp();
        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO proxy_request_logs
                 (request_id, provider_id, app_type, model, output_tokens, latency_ms, first_token_ms, status_code, is_streaming, created_at, total_cost_usd)
                 VALUES ('past', 'p', 'claude', 'm', 1200, 2100, 100, 200, 1, ?1, '4'),
                        ('boundary', 'p', 'claude', 'm', 2400, 4100, 100, 200, 1, ?2, '6'),
                        ('future', 'p', 'claude', 'm', 600, 1100, 100, 200, 1, ?3, '2')",
                rusqlite::params![ts - 60, ts, ts + 10],
            )
            .map_err(AppError::from)
        })
        .unwrap();
        let args = json!({ "startDate": ts - 3600, "includeSpeed": true });
        let query: Query = serde_json::from_value(args.clone()).unwrap();
        let before = UsageBackend::tray_dashboard_at(&db, &query, &args, now).unwrap();
        let models_before =
            UsageBackend::overview_model_usage_at(&db, Some(ts - 3600), now).unwrap();
        let after = UsageBackend::tray_dashboard_at(
            &db,
            &query,
            &args,
            now + chrono::Duration::seconds(10),
        )
        .unwrap();
        let models_after = UsageBackend::overview_model_usage_at(
            &db,
            Some(ts - 3600),
            now + chrono::Duration::seconds(10),
        )
        .unwrap();
        assert_eq!(models_before["totalRequests"], 2);
        assert_eq!(models_after["totalRequests"], 3);
        for (result, requests, cost, speed_tokens) in [
            (before, 2, "10.000000", 3600),
            (after, 3, "12.000000", 4200),
        ] {
            assert_eq!(result["summary"]["totalRequests"], requests);
            assert_eq!(result["summary"]["totalCost"], cost);
            assert_eq!(result["byApp"][0]["summary"]["totalRequests"], requests);
            assert_eq!(result["speed"]["speedOutputTokens"], speed_tokens);
            let trend_requests: u64 = result["trends"]
                .as_array()
                .unwrap()
                .iter()
                .map(|row| row["requestCount"].as_u64().unwrap())
                .sum();
            assert_eq!(trend_requests, requests);
        }
    }

    #[tokio::test]
    async fn overview_uses_exact_model_ids_and_matches_dashboard_in_both_device_scopes() {
        let local = Arc::new(Database::memory().unwrap());
        let peer = Database::memory().unwrap();
        let now = chrono::Local::now();
        let start = chrono::Local
            .from_local_datetime(
                &(now.date_naive() - chrono::Days::new(6))
                    .and_hms_opt(0, 0, 0)
                    .unwrap(),
            )
            .earliest()
            .unwrap()
            .timestamp();
        let yesterday = (now.date_naive() - chrono::Days::new(1)).to_string();
        local.with_connection(|conn| {
            conn.execute(
                "INSERT INTO proxy_request_logs
                 (request_id, provider_id, app_type, model, request_model, pricing_model,
                  input_tokens, output_tokens, cache_read_tokens, input_token_semantics,
                  status_code, latency_ms, created_at, total_cost_usd)
                 VALUES ('first', 'p', 'codex', 'model-a', 'alias', 'shared-price',
                         100, 25, 70, 1, 200, 1, ?1, '2'),
                        ('second', 'p', 'codex', 'model-b', 'alias', 'shared-price',
                         10, 40, 0, 2, 200, 1, ?1, '1')",
                [now.timestamp() - 60],
            )?;
            conn.execute(
                "INSERT INTO usage_daily_rollups
                 (date, app_type, provider_id, model, pricing_model, request_count, success_count,
                  input_tokens, output_tokens, cache_creation_tokens, input_token_semantics, total_cost_usd)
                 VALUES (?1, 'codex', 'p', 'model-a', 'shared-price', 2, 2, 20, 6, 4, 2, '3')",
                [yesterday],
            )?;
            Ok::<_, AppError>(())
        }).unwrap();
        peer.with_connection(|conn| {
            conn.execute(
                "INSERT INTO proxy_request_logs
                 (request_id, provider_id, app_type, model, input_tokens, output_tokens, status_code,
                  latency_ms, created_at, total_cost_usd)
                 VALUES ('peer', 'p', 'codex', 'model-a', 25, 10, 200, 1, ?1, '5')",
                [now.timestamp() - 60],
            )?;
            Ok::<_, AppError>(())
        }).unwrap();
        let export = storage::export_local_usage(&peer).unwrap();
        let id = &export.device.device_id;
        storage::register_device(&local, id, "Fixture", "127.0.0.1", 1).unwrap();
        local
            .set_setting(&format!("lan_outgoing_token_v1:{id}"), "fixture")
            .unwrap();
        storage::store_authorized_export(&local, &export, "fixture").unwrap();
        let backend = UsageBackend::with_database(local);

        for (multi, requests, tokens, cost, model_a_cost) in [
            (false, 4, 205, "6.000000", "5.000000"),
            (true, 5, 240, "11.000000", "10.000000"),
        ] {
            let args = json!({"startDate": start, "multiDevice": multi});
            let report = backend
                .call("overview_model_usage", args.clone())
                .await
                .unwrap();
            let dashboard = backend.call("tray_dashboard", args).await.unwrap();
            let summary = &dashboard["summary"];
            assert_eq!(report["totalRequests"], summary["totalRequests"]);
            assert_eq!(report["totalTokens"], summary["realTotalTokens"]);
            assert_eq!(report["totalCost"], summary["totalCost"]);
            assert_eq!(report["totalRequests"], requests);
            assert_eq!(report["totalTokens"], tokens);
            assert_eq!(report["totalCost"], cost);
            let models = report["models"].as_array().unwrap();
            assert_eq!(models.len(), 2);
            assert_eq!(models[0]["modelId"], "model-a");
            assert_eq!(models[0]["totalCost"], model_a_cost);
            assert!(models[0]["inputTokens"].as_u64().unwrap() > 0);
            assert!(models[0]["outputTokens"].as_u64().unwrap() > 0);
            let effort_models: std::collections::BTreeSet<&str> = report["modelEfforts"]
                .as_array()
                .unwrap()
                .iter()
                .map(|row| row["model"].as_str().unwrap())
                .collect();
            assert_eq!(
                effort_models.into_iter().collect::<Vec<_>>(),
                ["model-a", "model-b"]
            );
            assert_eq!(models[1]["modelId"], "model-b");

            let expected_effective = if multi { 2 } else { 1 };
            let breakdown = backend
                .call(
                    "model_usage_breakdown",
                    json!({"startDate": start, "multiDevice": multi}),
                )
                .await
                .unwrap();
            assert_eq!(
                breakdown["models"].as_array().unwrap().len(),
                expected_effective
            );
            assert!(!breakdown["modelTrends"].as_array().unwrap().is_empty());

            let tray_with_models = backend
                .call(
                    "tray_dashboard",
                    json!({"startDate": start, "multiDevice": multi, "includeModels": true}),
                )
                .await
                .unwrap();
            assert_eq!(
                tray_with_models["models"].as_array().unwrap().len(),
                expected_effective
            );
            assert!(!tray_with_models["modelTrends"]
                .as_array()
                .unwrap()
                .is_empty());
        }
    }

    #[test]
    fn live_usage_reports_the_last_hour_and_the_newest_record() {
        let db = Database::memory().unwrap();
        let now = chrono::Local::now().timestamp();
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO proxy_request_logs (request_id, provider_id, app_type, model, input_tokens, output_tokens, total_cost_usd, latency_ms, status_code, created_at, data_source)
                 VALUES ('old', 'p', 'codex', 'gpt-5', 1, 1, '5', 1, 200, ?1, 'proxy'),
                        ('new', 'p', 'claude', 'claude-opus-4-7', 1, 1, '2', 1, 200, ?2, 'proxy'),
                        ('future', 'p', 'codex', 'gpt-5', 1, 1, '9', 1, 200, ?3, 'proxy')",
                rusqlite::params![now - 7200, now - 60, now + 3600],
            )
            .unwrap();
        let live = UsageBackend::live_usage(&db, None).unwrap();
        assert_eq!(live["lastHour"]["totalRequests"], 1);
        assert_eq!(
            live["lastHour"]["totalCost"]
                .as_str()
                .unwrap()
                .parse::<f64>()
                .unwrap(),
            2.0
        );
        assert_eq!(live["latest"]["appType"], "claude");
        assert_eq!(live["latest"]["model"], "claude-opus-4-7");
        assert_eq!(live["latest"]["createdAt"], now - 60);
        // Narrowing the scope also picks the newest record for the specified app.
        let codex = UsageBackend::live_usage(&db, Some("codex")).unwrap();
        assert_eq!(codex["lastHour"]["totalRequests"], 0);
        assert_eq!(codex["latest"]["createdAt"], now - 7200);
    }

    #[test]
    fn saving_top_bar_config_quietly_leaves_data_epoch_unchanged() {
        let db = Database::memory().unwrap();
        let before = db.data_epoch();
        db.set_setting_quietly("top_bar_config_v1", r#"{"enabled":true,"mode":"notch"}"#)
            .unwrap();
        assert_eq!(
            db.data_epoch(),
            before,
            "saving top bar UI preferences must not advance data_epoch"
        );
        let stored = db.get_setting("top_bar_config_v1").unwrap().unwrap();
        let parsed: Value = serde_json::from_str(&stored).unwrap();
        assert_eq!(parsed["mode"], "notch");
    }

    #[tokio::test]
    async fn tray_dashboard_uses_one_app_scope_for_cost_breakdown_and_speed() {
        let db = Arc::new(Database::memory().unwrap());
        let now = chrono::Local::now().timestamp();
        db.conn.lock().unwrap().execute(
            "INSERT INTO proxy_request_logs
             (request_id, provider_id, app_type, model, output_tokens, latency_ms, first_token_ms, status_code, is_streaming, created_at, total_cost_usd)
             VALUES ('claude', 'p', 'claude', 'm', 1200, 2100, 100, 200, 1, ?1, '4'),
                    ('codex', 'p', 'codex', 'm', 2400, 4100, 100, 200, 1, ?2, '6')",
            rusqlite::params![now - 60, now - 30],
        ).unwrap();
        let result = UsageBackend::with_database(db)
            .call(
                "tray_dashboard",
                json!({
                    "startDate": now - 3600, "endDate": now, "appType": "claude",
                    "includeSpeed": true, "includeLive": true
                }),
            )
            .await
            .unwrap();
        assert_eq!(result["summary"]["totalRequests"], 1);
        assert_eq!(result["byApp"].as_array().unwrap().len(), 1);
        assert_eq!(result["byApp"][0]["appType"], "claude");
        assert_eq!(result["byApp"][0]["summary"], result["summary"]);
        assert_eq!(result["speed"]["speedOutputTokens"], 1200);
        assert_eq!(result["live"]["latest"]["appType"], "claude");
    }

    #[test]
    fn parse_lan_host_strips_http_scheme_and_rejects_paths() {
        assert_eq!(
            parse_lan_host("192.168.1.10", None).unwrap(),
            ("192.168.1.10".to_string(), 17891)
        );
        assert_eq!(
            parse_lan_host("http://192.168.1.10:17890/", None).unwrap(),
            ("192.168.1.10".to_string(), 17890)
        );
        assert_eq!(
            parse_lan_host("HTTPS://workstation.local:19000", Some(17891)).unwrap(),
            ("workstation.local".to_string(), 17891)
        );
        assert!(parse_lan_host("http://192.168.1.10:17891/api/lan/info", None).is_err());
        assert!(parse_lan_host("user@192.168.1.10:17891", None).is_err());
    }

    #[tokio::test]
    async fn lan_device_mode_switches_between_sync_readonly_and_disabled() {
        let db = Arc::new(Database::memory().unwrap());
        storage::register_device(&db, "peer-a", "Mac mini", "192.168.1.22", 17891).unwrap();
        storage::record_sync_result(&db, "peer-a", 0, Some("连接超时")).unwrap();
        let backend = UsageBackend::with_database(db);

        backend
            .call(
                "lan_device_mode",
                json!({ "deviceId": "peer-a", "mode": "readonly" }),
            )
            .await
            .unwrap();
        let status = backend.call("lan_status", json!({})).await.unwrap();
        let peer = &status["devices"][0];
        assert_eq!(peer["enabled"], true);
        assert_eq!(peer["syncEnabled"], false);
        assert!(peer["lastError"].is_null());

        backend
            .call(
                "lan_device_mode",
                json!({ "deviceId": "peer-a", "mode": "disabled" }),
            )
            .await
            .unwrap();
        let status = backend.call("lan_status", json!({})).await.unwrap();
        assert_eq!(status["devices"][0]["enabled"], false);

        backend
            .call(
                "lan_device_mode",
                json!({ "deviceId": "peer-a", "mode": "sync" }),
            )
            .await
            .unwrap();
        let status = backend.call("lan_status", json!({})).await.unwrap();
        assert_eq!(status["devices"][0]["enabled"], true);
        assert_eq!(status["devices"][0]["syncEnabled"], true);
        assert!(status["localAddresses"].is_array());
        assert_eq!(status["pairCodeActive"], false);
    }

    #[test]
    fn read_only_pairing_commits_on_the_first_successful_export() {
        let db = Database::memory().unwrap();
        let peer_db = Database::memory().unwrap();
        let export = storage::export_local_usage(&peer_db).unwrap();
        let peer = &export.device;
        storage::register_paired_device(&db, peer, "127.0.0.1", 1, "new-token", true).unwrap();
        // A failed attempt leaves the preference intact for the next sync.
        assert!(storage::store_authorized_export(&db, &export, "old-token").is_err());
        assert!(storage::awaits_read_only_sync(&db, &peer.device_id).unwrap());
        assert_eq!(
            storage::device_sync_state(&db, &peer.device_id).unwrap(),
            Some((true, true))
        );
        storage::store_authorized_export(&db, &export, "new-token").unwrap();
        assert!(!storage::awaits_read_only_sync(&db, &peer.device_id).unwrap());
        assert_eq!(
            storage::device_sync_state(&db, &peer.device_id).unwrap(),
            Some((true, false))
        );
        assert!(storage::list_devices(&db).unwrap()[0].has_snapshot);
    }

    #[tokio::test]
    async fn overview_and_tray_support_all_time_range() {
        let db = Arc::new(Database::memory().unwrap());
        let now = chrono::Local::now();
        let old_ts = now.timestamp() - 45 * 86_400;
        let recent_ts = now.timestamp() - 60;
        let rollup_day = (now.date_naive() - chrono::Days::new(60)).to_string();
        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO proxy_request_logs
                 (request_id, provider_id, app_type, model, input_tokens, output_tokens,
                  status_code, latency_ms, created_at, total_cost_usd)
                 VALUES ('old', 'p', 'claude', 'model-old', 100, 20, 200, 10, ?1, '2.5'),
                        ('new', 'p', 'codex', 'model-new', 200, 40, 200, 10, ?2, '3.5')",
                rusqlite::params![old_ts, recent_ts],
            )?;
            conn.execute(
                "INSERT INTO usage_daily_rollups
                 (date, app_type, provider_id, model, request_count, success_count,
                  input_tokens, output_tokens, total_cost_usd)
                 VALUES (?1, 'claude', 'p', 'model-rollup', 3, 3, 300, 60, '4.0')",
                [&rollup_day],
            )?;
            Ok::<_, AppError>(())
        })
        .unwrap();
        let backend = UsageBackend::with_database(db);

        let models = backend
            .call("overview_model_usage", json!({ "multiDevice": false }))
            .await
            .unwrap();
        assert_eq!(models["totalRequests"], 5);
        assert_eq!(models["totalCost"], "10.000000");
        assert_eq!(models["models"].as_array().unwrap().len(), 3);

        let tray = backend
            .call("tray_dashboard", json!({ "multiDevice": false }))
            .await
            .unwrap();
        assert_eq!(tray["summary"]["totalRequests"], 5);
        assert_eq!(tray["summary"]["totalCost"], "10.000000");
        assert_eq!(tray["byApp"].as_array().unwrap().len(), 2);
        // Trends span from the 60-day-old rollup through today (daily buckets, not 24 hourly).
        let trends = tray["trends"].as_array().unwrap();
        assert!(trends.len() >= 60);
        assert!(trends[0]["date"].as_str().unwrap().starts_with(&rollup_day));
    }
}
