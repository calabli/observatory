use crate::config::{atomic_write, get_app_config_dir};
use crate::database::{lock_conn, Database};
use crate::error::AppError;
use rusqlite::{params, Transaction};
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::PathBuf;
use std::str::FromStr;
use std::sync::{Mutex, OnceLock};

const MODEL_PRICING_FILE_NAME: &str = "model-pricing.json";
const MODEL_PRICING_FILE_VERSION: u32 = 1;

/// The models that have no public price.
///
/// They are internal or included in a subscription, so their usage counts
/// but is not billed. Their cost is really zero, and it must not be reported
/// as a missing price: that would point at a price the model never had.
pub const NON_BILLABLE_MODELS: &[&str] = &["codex-auto-review"];

/// Whether the model has no public price by design.
pub fn is_non_billable_model(model_id: &str) -> bool {
    let normalized = model_id.trim().to_ascii_lowercase();
    NON_BILLABLE_MODELS.contains(&normalized.as_str())
}

static MODEL_PRICING_FILE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn file_lock() -> &'static Mutex<()> {
    MODEL_PRICING_FILE_LOCK.get_or_init(|| Mutex::new(()))
}

fn default_true() -> bool {
    true
}

fn default_file_version() -> u32 {
    MODEL_PRICING_FILE_VERSION
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelPricingInfo {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<String>,
    pub model_id: String,
    pub display_name: String,
    pub input_cost_per_million: String,
    pub output_cost_per_million: String,
    pub cache_read_cost_per_million: String,
    pub cache_creation_cost_per_million: String,
    /// The four prices models.dev supplied when it last wrote this entry. The entry counts as
    /// imported only while its prices still match them, so an edit made in the app or directly
    /// in the file turns it into a manual price. An empty list marks a price saved by hand;
    /// `None` is an entry from a version that did not record the origin.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub imported_prices: Option<Vec<String>>,
}

impl ModelPricingInfo {
    fn price_list(&self) -> Vec<String> {
        vec![
            self.input_cost_per_million.clone(),
            self.output_cost_per_million.clone(),
            self.cache_read_cost_per_million.clone(),
            self.cache_creation_cost_per_million.clone(),
        ]
    }

    /// Whether a background models.dev sync may replace this entry with `incoming`.
    fn accepts_background_sync(&self, incoming: &Self) -> bool {
        match &self.imported_prices {
            Some(imported) => *imported == self.price_list(),
            // Origin unknown: identical prices are safe to adopt, anything else may be manual.
            None => self.price_list() == incoming.price_list(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelsDevSyncConfig {
    #[serde(default = "default_true")]
    pub auto_sync_enabled: bool,
    #[serde(default = "default_true")]
    pub include_common_models: bool,
    #[serde(default)]
    pub selected_model_keys: Vec<String>,
    #[serde(default)]
    pub excluded_common_model_keys: Vec<String>,
    #[serde(default)]
    pub last_sync_at: Option<i64>,
    #[serde(default)]
    pub last_sync_error: Option<String>,
}

impl Default for ModelsDevSyncConfig {
    fn default() -> Self {
        Self {
            auto_sync_enabled: true,
            include_common_models: true,
            selected_model_keys: Vec::new(),
            excluded_common_model_keys: Vec::new(),
            last_sync_at: None,
            last_sync_error: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ModelPricingFile {
    #[serde(default = "default_file_version")]
    version: u32,
    #[serde(default)]
    models_dev_sync: ModelsDevSyncConfig,
    #[serde(default)]
    models: Vec<ModelPricingInfo>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    provider_models: Vec<ModelPricingInfo>,
    #[serde(default)]
    deleted_model_ids: Vec<String>,
}

impl Default for ModelPricingFile {
    fn default() -> Self {
        Self {
            version: MODEL_PRICING_FILE_VERSION,
            models_dev_sync: ModelsDevSyncConfig::default(),
            models: Vec::new(),
            provider_models: Vec::new(),
            deleted_model_ids: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelsDevSyncState {
    pub config: ModelsDevSyncConfig,
    pub config_path: String,
}

pub fn model_pricing_file_path() -> PathBuf {
    get_app_config_dir().join(MODEL_PRICING_FILE_NAME)
}

fn normalize_decimal(label: &str, value: &str) -> Result<String, AppError> {
    let value = value.trim();
    let parsed = Decimal::from_str(value).map_err(|error| {
        AppError::localized(
            "usage.invalidPrice",
            format!("{label} 价格无效: {value} - {error}"),
            format!("{label} price is invalid: {value} - {error}"),
        )
    })?;
    if parsed < Decimal::ZERO {
        return Err(AppError::localized(
            "usage.invalidPrice",
            format!("{label} 价格必须为非负数: {value}"),
            format!("{label} price must be non-negative: {value}"),
        ));
    }
    Ok(value.to_string())
}

fn normalize_provider_id(provider_id: Option<&str>) -> Option<String> {
    provider_id
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty())
}

fn normalize_pricing(entry: ModelPricingInfo) -> Result<ModelPricingInfo, AppError> {
    // The model id is a key, not a display value: the built-in prices, the
    // models.dev ids and the ids the user types by hand spell the same model
    // in different cases. They all address one row, so the id is kept in the
    // canonical lower-case form.
    let provider_id = normalize_provider_id(entry.provider_id.as_deref());
    let model_id = entry.model_id.trim().to_ascii_lowercase();
    let display_name = entry.display_name.trim().to_string();
    if model_id.is_empty() {
        return Err(AppError::localized(
            "usage.modelIdRequired",
            "模型 ID 不能为空",
            "Model ID is required",
        ));
    }
    if display_name.is_empty() {
        return Err(AppError::localized(
            "usage.displayNameRequired",
            "显示名称不能为空",
            "Display name is required",
        ));
    }

    Ok(ModelPricingInfo {
        provider_id,
        model_id,
        display_name,
        input_cost_per_million: normalize_decimal("input_cost", &entry.input_cost_per_million)?,
        output_cost_per_million: normalize_decimal("output_cost", &entry.output_cost_per_million)?,
        cache_read_cost_per_million: normalize_decimal(
            "cache_read_cost",
            &entry.cache_read_cost_per_million,
        )?,
        cache_creation_cost_per_million: normalize_decimal(
            "cache_creation_cost",
            &entry.cache_creation_cost_per_million,
        )?,
        imported_prices: entry.imported_prices,
    })
}

fn normalize_key_list(values: Vec<String>) -> Vec<String> {
    values
        .into_iter()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect()
}

/// The deletion list addresses the models by id, and the ids are matched
/// case-insensitively, so they are stored in the canonical lower-case form.
fn normalize_deleted_model_ids(values: Vec<String>) -> Vec<String> {
    values
        .into_iter()
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect()
}

fn normalize_sync_config(mut config: ModelsDevSyncConfig) -> ModelsDevSyncConfig {
    config.selected_model_keys = normalize_key_list(config.selected_model_keys);
    config.excluded_common_model_keys = normalize_key_list(config.excluded_common_model_keys);
    config.last_sync_error = config.last_sync_error.and_then(|error| {
        let trimmed = error.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.chars().take(1000).collect())
        }
    });
    config
}

fn normalize_file(mut file: ModelPricingFile) -> Result<ModelPricingFile, AppError> {
    if file.version > MODEL_PRICING_FILE_VERSION {
        return Err(AppError::Config(format!(
            "model-pricing.json version {} is newer than supported version {}",
            file.version, MODEL_PRICING_FILE_VERSION
        )));
    }

    let deleted = normalize_deleted_model_ids(file.deleted_model_ids)
        .into_iter()
        .collect::<BTreeSet<_>>();
    let mut models = BTreeMap::new();
    let mut provider_models = BTreeMap::new();
    for entry in file.models {
        let entry = normalize_pricing(entry)?;
        if let Some(provider_id) = entry.provider_id.clone() {
            provider_models.insert((provider_id, entry.model_id.clone()), entry);
        } else if !deleted.contains(&entry.model_id) {
            models.insert(entry.model_id.clone(), entry);
        }
    }
    for entry in file.provider_models {
        let entry = normalize_pricing(entry)?;
        if let Some(provider_id) = entry.provider_id.clone() {
            provider_models.insert((provider_id, entry.model_id.clone()), entry);
        }
    }

    file.version = MODEL_PRICING_FILE_VERSION;
    file.models_dev_sync = normalize_sync_config(file.models_dev_sync);
    file.models = models.into_values().collect();
    file.provider_models = provider_models.into_values().collect();
    file.deleted_model_ids = deleted.into_iter().collect();
    Ok(file)
}

fn read_file_unlocked() -> Result<Option<ModelPricingFile>, AppError> {
    let path = model_pricing_file_path();
    if !path.exists() {
        return Ok(None);
    }
    let content = fs::read_to_string(&path).map_err(|error| AppError::io(&path, error))?;
    let file = serde_json::from_str(&content).map_err(|error| AppError::json(&path, error))?;
    normalize_file(file).map(Some)
}

fn write_file_unlocked(file: &ModelPricingFile) -> Result<(), AppError> {
    let path = model_pricing_file_path();
    let mut data = serde_json::to_vec_pretty(file)
        .map_err(|error| AppError::Config(format!("序列化模型定价配置失败: {error}")))?;
    data.push(b'\n');
    atomic_write(&path, &data)
}

fn load_or_create_file_unlocked() -> Result<ModelPricingFile, AppError> {
    if let Some(file) = read_file_unlocked()? {
        return Ok(file);
    }

    // The local file stores user/models.dev overrides only. Exporting the
    // complete seeded table here would turn built-in prices into overrides and
    // roll back future repair_current_model_pricing corrections on startup.
    let file = ModelPricingFile::default();
    write_file_unlocked(&file)?;
    Ok(file)
}

fn upsert_pricing(
    transaction: &Transaction<'_>,
    entry: &ModelPricingInfo,
) -> Result<usize, AppError> {
    // This is the only path that writes the table, so the canonical id is
    // enforced here: the key of the table is case-insensitive and the stored
    // id is the lower-case form, so one model is one row.
    let model_id = entry.model_id.trim().to_ascii_lowercase();
    transaction
        .execute(
            "INSERT INTO model_pricing (
                model_id, display_name, input_cost_per_million, output_cost_per_million,
                cache_read_cost_per_million, cache_creation_cost_per_million
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
            ON CONFLICT(model_id) DO UPDATE SET
                display_name = excluded.display_name,
                input_cost_per_million = excluded.input_cost_per_million,
                output_cost_per_million = excluded.output_cost_per_million,
                cache_read_cost_per_million = excluded.cache_read_cost_per_million,
                cache_creation_cost_per_million = excluded.cache_creation_cost_per_million
            WHERE display_name <> excluded.display_name
               OR input_cost_per_million <> excluded.input_cost_per_million
               OR output_cost_per_million <> excluded.output_cost_per_million
               OR cache_read_cost_per_million <> excluded.cache_read_cost_per_million
               OR cache_creation_cost_per_million <> excluded.cache_creation_cost_per_million",
            params![
                model_id,
                entry.display_name,
                entry.input_cost_per_million,
                entry.output_cost_per_million,
                entry.cache_read_cost_per_million,
                entry.cache_creation_cost_per_million
            ],
        )
        .map_err(|error| AppError::Database(format!("更新模型定价失败: {error}")))
}

fn upsert_provider_pricing(
    transaction: &Transaction<'_>,
    provider_id: &str,
    entry: &ModelPricingInfo,
) -> Result<usize, AppError> {
    let provider_id = provider_id.trim().to_ascii_lowercase();
    let model_id = entry.model_id.trim().to_ascii_lowercase();
    transaction
        .execute(
            "INSERT INTO provider_model_pricing (
                provider_id, model_id, display_name, input_cost_per_million, output_cost_per_million,
                cache_read_cost_per_million, cache_creation_cost_per_million
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
            ON CONFLICT(provider_id, model_id) DO UPDATE SET
                display_name = excluded.display_name,
                input_cost_per_million = excluded.input_cost_per_million,
                output_cost_per_million = excluded.output_cost_per_million,
                cache_read_cost_per_million = excluded.cache_read_cost_per_million,
                cache_creation_cost_per_million = excluded.cache_creation_cost_per_million
            WHERE display_name <> excluded.display_name
               OR input_cost_per_million <> excluded.input_cost_per_million
               OR output_cost_per_million <> excluded.output_cost_per_million
               OR cache_read_cost_per_million <> excluded.cache_read_cost_per_million
               OR cache_creation_cost_per_million <> excluded.cache_creation_cost_per_million",
            params![
                provider_id,
                model_id,
                entry.display_name,
                entry.input_cost_per_million,
                entry.output_cost_per_million,
                entry.cache_read_cost_per_million,
                entry.cache_creation_cost_per_million
            ],
        )
        .map_err(|error| AppError::Database(format!("更新平台模型定价失败: {error}")))
}

fn apply_file_to_database(
    db: &Database,
    file: &ModelPricingFile,
) -> Result<(usize, usize), AppError> {
    let mut conn = lock_conn!(db.conn);
    let transaction = conn.transaction()?;
    let mut upserted = 0;
    for entry in &file.models {
        upserted += upsert_pricing(&transaction, entry)?;
    }
    for entry in &file.provider_models {
        if let Some(provider_id) = entry.provider_id.as_deref() {
            upserted += upsert_provider_pricing(&transaction, provider_id, entry)?;
        }
    }
    let mut deleted = 0;
    for model_id in &file.deleted_model_ids {
        deleted += transaction.execute(
            "DELETE FROM model_pricing WHERE model_id = ?1",
            params![model_id],
        )?;
    }
    transaction.commit()?;
    Ok((upserted, deleted))
}

/// Load user-maintained overrides from `~/.cc-switch/model-pricing.json`.
/// Built-in rows remain database-owned so application updates can repair them;
/// the file contains only explicit overrides and deletion tombstones.
/// The variant used by the startup chain: it only replays the pricing file and does not
/// trigger the full-table backfill -- the backfill is a full-table scan plus a
/// recomputation that takes seconds and must not run synchronously on the open path.
/// When something changed the pending flag is set and the background scan picks it up in
/// the gap between scans (see [`backfill_pending`]).
pub fn apply_local_model_pricing_deferring_backfill(db: &Database) -> Result<usize, AppError> {
    let (upserted, deleted) = apply_local_model_pricing_inner(db)?;
    if upserted > 0 {
        BACKFILL_PENDING.store(true, std::sync::atomic::Ordering::Relaxed);
    }
    Ok(upserted + deleted)
}

/// The pricing file really changed and a full-table backfill is pending in the background.
static BACKFILL_PENDING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Whether a full-table backfill is pending; queried by the background scheduler.
pub fn backfill_pending() -> bool {
    BACKFILL_PENDING.load(std::sync::atomic::Ordering::Relaxed)
}

/// The backfill has been done, clear the flag.
pub fn clear_backfill_pending() {
    BACKFILL_PENDING.store(false, std::sync::atomic::Ordering::Relaxed);
}

pub fn sync_local_model_pricing(db: &Database) -> Result<usize, AppError> {
    let (upserted, deleted) = apply_local_model_pricing_inner(db)?;

    // Deleting pricing cannot make a zero-cost usage row calculable. In
    // particular, seeded rows covered by tombstones may be reinserted and
    // deleted on every startup; they must not trigger a full-table backfill.
    if upserted > 0 {
        if let Err(error) = db.backfill_missing_usage_costs() {
            log::warn!("本地模型定价同步后回填历史用量成本失败: {error}");
        }
    }
    Ok(upserted + deleted)
}

fn apply_local_model_pricing_inner(db: &Database) -> Result<(usize, usize), AppError> {
    let _file_guard = file_lock()
        .lock()
        .map_err(|error| AppError::Config(format!("模型定价文件锁失败: {error}")))?;
    let file = load_or_create_file_unlocked()?;
    apply_file_to_database(db, &file)
}

pub fn get_models_dev_sync_state(_db: &Database) -> Result<ModelsDevSyncState, AppError> {
    // A read-only query does not replay the file into the database: the pricing file is
    // already applied at startup, in pricing_list and during a bulk update, so doing it
    // again here is pure duplication (one automatic sync round triggers it four times).
    let _file_guard = file_lock()
        .lock()
        .map_err(|error| AppError::Config(format!("模型定价文件锁失败: {error}")))?;
    let file = load_or_create_file_unlocked()?;
    Ok(ModelsDevSyncState {
        config: file.models_dev_sync,
        config_path: model_pricing_file_path().display().to_string(),
    })
}

pub fn save_models_dev_sync_config(
    _db: &Database,
    config: ModelsDevSyncConfig,
) -> Result<(), AppError> {
    let _file_guard = file_lock()
        .lock()
        .map_err(|error| AppError::Config(format!("模型定价文件锁失败: {error}")))?;
    let mut file = load_or_create_file_unlocked()?;
    file.models_dev_sync = normalize_sync_config(config);
    write_file_unlocked(&file)
}

/// Persist only the outcome of a models.dev sync. Keeping this separate from
/// `save_models_dev_sync_config` prevents a slow startup fetch from restoring
/// stale switches or model selections that the user changed in the meantime.
pub fn record_models_dev_sync_result(
    _db: &Database,
    synced_at: Option<i64>,
    error: Option<String>,
) -> Result<(), AppError> {
    // The bulk update just wrote the new prices into the database and to disk, replaying the file here again is pure duplication.
    let _file_guard = file_lock()
        .lock()
        .map_err(|lock_error| AppError::Config(format!("模型定价文件锁失败: {lock_error}")))?;
    let mut file = load_or_create_file_unlocked()?;
    if let Some(synced_at) = synced_at {
        file.models_dev_sync.last_sync_at = Some(synced_at);
    }
    file.models_dev_sync.last_sync_error = error;
    file.models_dev_sync = normalize_sync_config(file.models_dev_sync);
    write_file_unlocked(&file)
}

/// Identifies an existing global or provider-scoped pricing row to remove atomically
/// during an in-place key edit (model rename or provider move).
#[derive(Debug, Clone)]
pub struct PricingKeyRef {
    pub provider_id: Option<String>,
    pub model_id: String,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct BatchUpdateOptions {
    /// Do not resurrect global models recorded in `deleted_model_ids`.
    pub skip_deleted: bool,
    /// Do not overwrite global prices the user set by hand (background sync). Prices that an
    /// earlier sync imported are still refreshed.
    pub skip_existing: bool,
    /// The entries come from models.dev rather than from the price editor.
    pub imported: bool,
}

fn update_model_pricing_batch_inner(
    db: &Database,
    entries: Vec<ModelPricingInfo>,
    backfill_all: bool,
    remove_previous: Option<PricingKeyRef>,
    options: BatchUpdateOptions,
) -> Result<usize, AppError> {
    if entries.is_empty() {
        return Ok(0);
    }
    let mut global_normalized = BTreeMap::new();
    let mut provider_normalized = BTreeMap::new();
    for entry in entries {
        let mut entry = normalize_pricing(entry)?;
        entry.imported_prices = Some(if options.imported {
            entry.price_list()
        } else {
            Vec::new()
        });
        if let Some(provider_id) = entry.provider_id.clone() {
            provider_normalized.insert((provider_id, entry.model_id.clone()), entry);
        } else {
            global_normalized.insert(entry.model_id.clone(), entry);
        }
    }
    let remove_key = remove_previous.and_then(|prev| {
        let model_id = prev.model_id.trim().to_ascii_lowercase();
        if model_id.is_empty() {
            return None;
        }
        let provider_id = normalize_provider_id(prev.provider_id.as_deref());
        let same_as_target = match provider_id.as_ref() {
            Some(pid) => provider_normalized.contains_key(&(pid.clone(), model_id.clone())),
            None => global_normalized.contains_key(&model_id),
        };
        (!same_as_target).then_some((provider_id, model_id))
    });
    let global_entries = global_normalized.into_values().collect::<Vec<_>>();
    let provider_entries = provider_normalized.into_values().collect::<Vec<_>>();
    let global_model_ids = global_entries
        .iter()
        .map(|entry| entry.model_id.clone())
        .collect::<Vec<_>>();
    let provider_model_keys = provider_entries
        .iter()
        .filter_map(|entry| {
            entry
                .provider_id
                .as_ref()
                .map(|pid| (pid.clone(), entry.model_id.clone()))
        })
        .collect::<Vec<_>>();

    sync_local_model_pricing(db)?;
    let changed = {
        let _file_guard = file_lock()
            .lock()
            .map_err(|error| AppError::Config(format!("模型定价文件锁失败: {error}")))?;
        let mut file = load_or_create_file_unlocked()?;
        let mut file_models = file
            .models
            .into_iter()
            .map(|entry| (entry.model_id.clone(), entry))
            .collect::<BTreeMap<_, _>>();
        let mut file_provider_models = file
            .provider_models
            .into_iter()
            .filter_map(|entry| {
                entry
                    .provider_id
                    .clone()
                    .map(|pid| ((pid, entry.model_id.clone()), entry))
            })
            .collect::<BTreeMap<_, _>>();
        let deleted_set: BTreeSet<String> = file
            .deleted_model_ids
            .iter()
            .map(|id| id.trim().to_ascii_lowercase())
            .collect();
        let effective_global_entries: Vec<ModelPricingInfo> = global_entries
            .into_iter()
            .filter(|entry| {
                if options.skip_deleted && deleted_set.contains(&entry.model_id) {
                    return false;
                }
                !options.skip_existing
                    || file_models
                        .get(&entry.model_id)
                        .is_none_or(|existing| existing.accepts_background_sync(entry))
            })
            .collect();
        let updated_global_ids = effective_global_entries
            .iter()
            .map(|entry| entry.model_id.clone())
            .collect::<BTreeSet<_>>();
        for entry in &effective_global_entries {
            file_models.insert(entry.model_id.clone(), entry.clone());
        }
        for entry in &provider_entries {
            if let Some(pid) = entry.provider_id.clone() {
                file_provider_models.insert((pid, entry.model_id.clone()), entry.clone());
            }
        }
        if let Some((ref prev_provider, ref prev_model)) = remove_key {
            if let Some(pid) = prev_provider {
                file_provider_models.remove(&(pid.clone(), prev_model.clone()));
            } else {
                file_models.remove(prev_model);
                if !file.deleted_model_ids.contains(prev_model) {
                    file.deleted_model_ids.push(prev_model.clone());
                    file.deleted_model_ids.sort();
                }
            }
        }
        file.models = file_models.into_values().collect();
        file.provider_models = file_provider_models.into_values().collect();
        if !options.skip_deleted {
            file.deleted_model_ids
                .retain(|model_id| !updated_global_ids.contains(model_id));
        }

        let mut conn = lock_conn!(db.conn);
        let transaction = conn.transaction()?;
        let mut changed = 0;
        for entry in &effective_global_entries {
            changed += upsert_pricing(&transaction, entry)?;
        }
        for entry in &provider_entries {
            if let Some(pid) = entry.provider_id.as_deref() {
                changed += upsert_provider_pricing(&transaction, pid, entry)?;
            }
        }
        if let Some((ref prev_provider, ref prev_model)) = remove_key {
            if let Some(pid) = prev_provider {
                transaction.execute(
                    "DELETE FROM provider_model_pricing WHERE provider_id = ?1 AND model_id = ?2",
                    params![pid, prev_model],
                )?;
            } else {
                transaction.execute(
                    "DELETE FROM model_pricing WHERE model_id = ?1",
                    params![prev_model],
                )?;
            }
        }
        write_file_unlocked(&file)?;
        transaction.commit()?;
        changed
    };

    if changed > 0 {
        if backfill_all {
            if let Err(error) = db.backfill_missing_usage_costs() {
                log::warn!("批量更新模型定价后回填历史用量成本失败: {error}");
            }
        } else {
            for model_id in global_model_ids {
                if let Err(error) = db.backfill_missing_usage_costs_for_model(&model_id) {
                    log::warn!("模型定价更新后回填历史用量成本失败 (model_id={model_id}): {error}");
                }
            }
            for (provider_id, model_id) in provider_model_keys {
                if let Err(error) =
                    db.backfill_missing_usage_costs_for_provider_model(&provider_id, &model_id)
                {
                    log::warn!("平台模型定价更新后回填历史用量成本失败 (provider_id={provider_id}, model_id={model_id}): {error}");
                }
            }
        }
    }
    Ok(changed)
}

pub fn update_model_pricing(db: &Database, entry: ModelPricingInfo) -> Result<usize, AppError> {
    update_model_pricing_batch_inner(db, vec![entry], false, None, BatchUpdateOptions::default())
}

pub fn update_model_pricing_with_previous(
    db: &Database,
    entry: ModelPricingInfo,
    previous: Option<PricingKeyRef>,
) -> Result<usize, AppError> {
    update_model_pricing_batch_inner(
        db,
        vec![entry],
        false,
        previous,
        BatchUpdateOptions::default(),
    )
}

pub fn update_model_pricing_batch(
    db: &Database,
    entries: Vec<ModelPricingInfo>,
) -> Result<usize, AppError> {
    update_model_pricing_batch_inner(
        db,
        entries,
        true,
        None,
        BatchUpdateOptions {
            imported: true,
            ..BatchUpdateOptions::default()
        },
    )
}

pub fn update_model_pricing_batch_with_options(
    db: &Database,
    entries: Vec<ModelPricingInfo>,
    options: BatchUpdateOptions,
) -> Result<usize, AppError> {
    update_model_pricing_batch_inner(db, entries, true, None, options)
}

pub fn delete_model_pricing_scoped(
    db: &Database,
    provider_id: Option<&str>,
    model_id: &str,
) -> Result<(), AppError> {
    let Some(provider_id) = normalize_provider_id(provider_id) else {
        return delete_model_pricing(db, model_id);
    };
    let model_id = model_id.trim().to_ascii_lowercase();
    if model_id.is_empty() {
        return Err(AppError::localized(
            "usage.modelIdRequired",
            "模型 ID 不能为空",
            "Model ID is required",
        ));
    }

    sync_local_model_pricing(db)?;
    let _file_guard = file_lock()
        .lock()
        .map_err(|error| AppError::Config(format!("模型定价文件锁失败: {error}")))?;
    let mut file = load_or_create_file_unlocked()?;
    file.provider_models.retain(|entry| {
        !(entry.provider_id.as_deref() == Some(provider_id.as_str()) && entry.model_id == model_id)
    });

    let mut conn = lock_conn!(db.conn);
    let transaction = conn.transaction()?;
    transaction.execute(
        "DELETE FROM provider_model_pricing WHERE provider_id = ?1 AND model_id = ?2",
        params![provider_id, model_id],
    )?;
    write_file_unlocked(&file)?;
    transaction.commit()?;
    Ok(())
}

pub fn delete_model_pricing(db: &Database, model_id: &str) -> Result<(), AppError> {
    // The id is matched case-insensitively, so it is put into the canonical
    // lower-case form before it is compared with the file and the table.
    let model_id = model_id.trim().to_ascii_lowercase();
    if model_id.is_empty() {
        return Err(AppError::localized(
            "usage.modelIdRequired",
            "模型 ID 不能为空",
            "Model ID is required",
        ));
    }

    sync_local_model_pricing(db)?;
    let _file_guard = file_lock()
        .lock()
        .map_err(|error| AppError::Config(format!("模型定价文件锁失败: {error}")))?;
    let mut file = load_or_create_file_unlocked()?;
    file.models.retain(|entry| entry.model_id != model_id);
    if !file.deleted_model_ids.contains(&model_id) {
        file.deleted_model_ids.push(model_id.to_string());
        file.deleted_model_ids.sort();
    }

    let mut conn = lock_conn!(db.conn);
    let transaction = conn.transaction()?;
    transaction.execute(
        "DELETE FROM model_pricing WHERE model_id = ?1",
        params![model_id],
    )?;
    write_file_unlocked(&file)?;
    transaction.commit()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serial_test::serial;

    fn with_test_home(test: impl FnOnce(&Database, &PathBuf)) {
        let temp = tempfile::tempdir().expect("tempdir");
        let previous = std::env::var_os("OBSERVATORY_TEST_HOME");
        std::env::set_var("OBSERVATORY_TEST_HOME", temp.path());

        let db = Database::memory().expect("memory database");
        let path = model_pricing_file_path();
        test(&db, &path);

        match previous {
            Some(value) => std::env::set_var("OBSERVATORY_TEST_HOME", value),
            None => std::env::remove_var("OBSERVATORY_TEST_HOME"),
        }
    }

    fn sample_pricing() -> ModelPricingInfo {
        ModelPricingInfo {
            provider_id: None,
            model_id: "custom-model".to_string(),
            display_name: "Custom Model".to_string(),
            input_cost_per_million: "1.25".to_string(),
            output_cost_per_million: "5".to_string(),
            cache_read_cost_per_million: "0.1".to_string(),
            cache_creation_cost_per_million: "1.5".to_string(),
            imported_prices: None,
        }
    }

    #[test]
    #[serial]
    fn background_sync_refreshes_imported_prices_but_keeps_manual_ones() {
        with_test_home(|db, path| {
            let background = BatchUpdateOptions {
                skip_deleted: true,
                skip_existing: true,
                imported: true,
            };
            let priced = |input: &str| {
                let mut entry = sample_pricing();
                entry.input_cost_per_million = input.to_string();
                entry
            };
            let sync = |input: &str| {
                update_model_pricing_batch_with_options(db, vec![priced(input)], background)
                    .expect("background sync")
            };
            let stored = || -> String {
                db.conn
                    .lock()
                    .expect("lock test database")
                    .query_row(
                        "SELECT input_cost_per_million FROM model_pricing WHERE model_id = ?1",
                        params!["custom-model"],
                        |row| row.get(0),
                    )
                    .expect("query pricing")
            };

            // An imported price follows models.dev.
            sync("1");
            sync("2");
            assert_eq!(stored(), "2");

            // A price saved in the app stays, even after models.dev matched it once.
            update_model_pricing(db, priced("9")).expect("manual price");
            sync("9");
            sync("3");
            assert_eq!(stored(), "9");

            // A manual sync takes over again, then an edit in the file makes it manual.
            update_model_pricing_batch(db, vec![priced("4")]).expect("manual sync");
            sync("5");
            assert_eq!(stored(), "5");
            let mut file = read_file_unlocked().expect("read").expect("file");
            file.models[0].input_cost_per_million = "7".to_string();
            write_file_unlocked(&file).expect("edit file");
            sync("6");
            assert_eq!(stored(), "7");

            // Entries of older versions: adopted when identical, otherwise left alone.
            let mut file = read_file_unlocked().expect("read").expect("file");
            file.models[0].imported_prices = None;
            write_file_unlocked(&file).expect("legacy file");
            sync("8");
            assert_eq!(stored(), "7");
            sync("7");
            sync("8");
            assert_eq!(stored(), "8");
            assert!(path.exists());
        });
    }

    #[test]
    #[serial]
    fn creates_local_file_with_auto_sync_enabled_by_default() {
        with_test_home(|db, path| {
            let state = get_models_dev_sync_state(db).expect("sync state");
            assert!(path.exists());
            assert!(state.config.auto_sync_enabled);
            assert!(state.config.include_common_models);
            assert_eq!(state.config_path, path.display().to_string());

            let content = fs::read_to_string(path).expect("read pricing file");
            let file: ModelPricingFile = serde_json::from_str(&content).expect("parse file");
            assert!(file.models.is_empty());
        });
    }

    #[test]
    #[serial]
    fn existing_file_with_auto_sync_disabled_stays_disabled() {
        with_test_home(|db, path| {
            // Files written before the default flipped carry an explicit `false`.
            fs::create_dir_all(path.parent().expect("pricing file parent"))
                .expect("create config dir");
            fs::write(
                path,
                r#"{"version":1,"modelsDevSync":{"autoSyncEnabled":false}}"#,
            )
            .expect("write pricing file");

            let state = get_models_dev_sync_state(db).expect("sync state");
            assert!(!state.config.auto_sync_enabled);
        });
    }

    #[test]
    #[serial]
    fn empty_override_file_does_not_roll_back_builtin_pricing_repairs() {
        with_test_home(|db, path| {
            get_models_dev_sync_state(db).expect("create override file");
            {
                let conn = db.conn.lock().expect("lock test database");
                assert_eq!(
                    conn.execute(
                        "UPDATE model_pricing
                         SET input_cost_per_million = '99'
                         WHERE model_id = 'claude-sonnet-5'",
                        [],
                    )
                    .expect("simulate built-in pricing repair"),
                    1
                );
            }

            assert_eq!(sync_local_model_pricing(db).expect("reload overrides"), 0);

            let conn = db.conn.lock().expect("lock test database");
            let input: String = conn
                .query_row(
                    "SELECT input_cost_per_million
                     FROM model_pricing WHERE model_id = 'claude-sonnet-5'",
                    [],
                    |row| row.get(0),
                )
                .expect("query repaired pricing");
            drop(conn);
            assert_eq!(input, "99");

            let content = fs::read_to_string(path).expect("read override file");
            let file: ModelPricingFile = serde_json::from_str(&content).expect("parse file");
            assert!(file.models.is_empty());
        });
    }

    #[test]
    #[serial]
    fn models_dev_batch_sync_overwrites_existing_manual_pricing() {
        with_test_home(|db, path| {
            let mut manual = sample_pricing();
            manual.input_cost_per_million = "9".to_string();
            manual.output_cost_per_million = "18".to_string();
            update_model_pricing(db, manual).expect("save manual pricing");

            let synced = sample_pricing();
            update_model_pricing_batch(db, vec![synced.clone()]).expect("sync models.dev pricing");

            let conn = db.conn.lock().expect("lock test database");
            let input: String = conn
                .query_row(
                    "SELECT input_cost_per_million FROM model_pricing WHERE model_id = ?1",
                    params!["custom-model"],
                    |row| row.get(0),
                )
                .expect("query synced pricing");
            drop(conn);
            assert_eq!(input, synced.input_cost_per_million);

            let content = fs::read_to_string(path).expect("read pricing file");
            let file: ModelPricingFile = serde_json::from_str(&content).expect("parse file");
            let saved = file
                .models
                .iter()
                .find(|entry| entry.model_id == "custom-model")
                .expect("saved synced pricing");
            assert_eq!(saved.price_list(), synced.price_list());
            assert_eq!(saved.imported_prices, Some(synced.price_list()));
        });
    }

    #[test]
    #[serial]
    fn batch_update_and_delete_are_persisted_to_local_file() {
        with_test_home(|db, path| {
            assert_eq!(
                update_model_pricing_batch(db, vec![sample_pricing()]).expect("batch update"),
                1
            );
            let content = fs::read_to_string(path).expect("read pricing file");
            let file: ModelPricingFile = serde_json::from_str(&content).expect("parse file");
            assert!(file
                .models
                .iter()
                .any(|entry| entry.model_id == "custom-model"));

            delete_model_pricing(db, "custom-model").expect("delete pricing");
            let content = fs::read_to_string(path).expect("read updated file");
            let file: ModelPricingFile =
                serde_json::from_str(&content).expect("parse updated file");
            assert!(!file
                .models
                .iter()
                .any(|entry| entry.model_id == "custom-model"));
            assert!(file
                .deleted_model_ids
                .iter()
                .any(|entry| entry == "custom-model"));
        });
    }

    #[test]
    #[serial]
    fn reloads_manual_file_edits_and_deletion_tombstones() {
        with_test_home(|db, path| {
            get_models_dev_sync_state(db).expect("create pricing file");
            let content = fs::read_to_string(path).expect("read pricing file");
            let mut file: ModelPricingFile =
                serde_json::from_str(&content).expect("parse pricing file");
            file.models.push(sample_pricing());
            fs::write(
                path,
                serde_json::to_vec_pretty(&file).expect("serialize file"),
            )
            .expect("write manual edit");

            assert_eq!(sync_local_model_pricing(db).expect("reload file"), 1);
            {
                let conn = db.conn.lock().expect("lock test database");
                let input: String = conn
                    .query_row(
                        "SELECT input_cost_per_million FROM model_pricing WHERE model_id = ?1",
                        params!["custom-model"],
                        |row| row.get(0),
                    )
                    .expect("query manually added pricing");
                assert_eq!(input, "1.25");
            }

            let content = fs::read_to_string(path).expect("read updated pricing file");
            let mut file: ModelPricingFile =
                serde_json::from_str(&content).expect("parse updated pricing file");
            file.deleted_model_ids.push("custom-model".to_string());
            fs::write(
                path,
                serde_json::to_vec_pretty(&file).expect("serialize tombstone"),
            )
            .expect("write tombstone");

            assert_eq!(sync_local_model_pricing(db).expect("apply tombstone"), 1);
            let conn = db.conn.lock().expect("lock test database");
            let count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM model_pricing WHERE model_id = ?1",
                    params!["custom-model"],
                    |row| row.get(0),
                )
                .expect("query deleted pricing");
            assert_eq!(count, 0);
        });
    }

    #[test]
    #[serial]
    fn repeated_seeded_tombstone_deletion_does_not_backfill_unrelated_usage() {
        with_test_home(|db, _path| {
            get_models_dev_sync_state(db).expect("create override file");
            {
                let conn = db.conn.lock().expect("lock test database");
                conn.execute(
                    "INSERT INTO proxy_request_logs (
                        request_id, provider_id, app_type, model, request_model,
                        input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
                        input_cost_usd, output_cost_usd, cache_read_cost_usd,
                        cache_creation_cost_usd, total_cost_usd, latency_ms,
                        status_code, created_at, data_source
                    ) VALUES (
                        'pending-cost', 'test-provider', 'codex', 'gpt-5', 'gpt-5',
                        1000000, 0, 0, 0, '0', '0', '0', '0', '0', 100, 200, 1, 'proxy'
                    )",
                    [],
                )
                .expect("insert zero-cost usage");
            }

            delete_model_pricing(db, "claude-sonnet-5").expect("create tombstone");
            db.ensure_model_pricing_seeded()
                .expect("reseed built-in pricing");
            assert_eq!(sync_local_model_pricing(db).expect("apply tombstone"), 1);

            let conn = db.conn.lock().expect("lock test database");
            let deleted_count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM model_pricing
                     WHERE model_id = 'claude-sonnet-5'",
                    [],
                    |row| row.get(0),
                )
                .expect("query tombstoned pricing");
            let total_cost: f64 = conn
                .query_row(
                    "SELECT CAST(total_cost_usd AS REAL)
                     FROM proxy_request_logs WHERE request_id = 'pending-cost'",
                    [],
                    |row| row.get(0),
                )
                .expect("query pending usage cost");
            assert_eq!(deleted_count, 0);
            assert_eq!(total_cost, 0.0);
        });
    }

    #[test]
    #[serial]
    fn recording_sync_result_preserves_user_selection_and_switches() {
        with_test_home(|db, _path| {
            let config = ModelsDevSyncConfig {
                auto_sync_enabled: false,
                include_common_models: false,
                selected_model_keys: vec!["relay/custom-model".to_string()],
                excluded_common_model_keys: vec!["openai/gpt-5".to_string()],
                last_sync_at: Some(123),
                last_sync_error: Some("old error".to_string()),
            };
            save_models_dev_sync_config(db, config.clone()).expect("save sync config");

            record_models_dev_sync_result(db, Some(456), None).expect("record success");
            let state = get_models_dev_sync_state(db).expect("read sync state");
            assert_eq!(state.config.auto_sync_enabled, config.auto_sync_enabled);
            assert_eq!(
                state.config.include_common_models,
                config.include_common_models
            );
            assert_eq!(state.config.selected_model_keys, config.selected_model_keys);
            assert_eq!(
                state.config.excluded_common_model_keys,
                config.excluded_common_model_keys
            );
            assert_eq!(state.config.last_sync_at, Some(456));
            assert_eq!(state.config.last_sync_error, None);

            record_models_dev_sync_result(db, None, Some("offline".to_string()))
                .expect("record failure");
            let state = get_models_dev_sync_state(db).expect("read failure state");
            assert_eq!(state.config.last_sync_at, Some(456));
            assert_eq!(state.config.last_sync_error.as_deref(), Some("offline"));
        });
    }

    /// The built-in prices, the models.dev ids and the ids the user types by
    /// hand spell the same model in different cases. They all address one row.
    #[test]
    #[serial]
    fn model_ids_are_case_insensitive_and_share_one_row() {
        with_test_home(|db, _path| {
            let mut mixed = sample_pricing();
            mixed.model_id = "MiniMax-M3".to_string();
            update_model_pricing(db, mixed).expect("save mixed case pricing");

            let mut lower = sample_pricing();
            lower.model_id = "minimax-m3".to_string();
            lower.input_cost_per_million = "9".to_string();
            update_model_pricing(db, lower).expect("save lower case pricing");

            let conn = db.conn.lock().expect("lock test database");
            let count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM model_pricing WHERE model_id = ?1 COLLATE NOCASE",
                    params!["minimax-m3"],
                    |row| row.get(0),
                )
                .expect("count pricing rows");
            assert_eq!(count, 1);

            // The last write wins, and it is found under either spelling.
            for spelling in ["MiniMax-M3", "minimax-m3", "MINIMAX-M3"] {
                let input: String = conn
                    .query_row(
                        "SELECT input_cost_per_million FROM model_pricing
                         WHERE model_id = ?1 COLLATE NOCASE",
                        params![spelling],
                        |row| row.get(0),
                    )
                    .expect("query pricing row");
                assert_eq!(input, "9", "spelling {spelling} must find the row");
            }
        });
    }

    /// The local pricing file must not keep one entry per spelling.
    #[test]
    #[serial]
    fn pricing_file_folds_case_variants_of_the_same_model() {
        with_test_home(|db, path| {
            let mut mixed = sample_pricing();
            mixed.model_id = "MiniMax-M3".to_string();
            update_model_pricing(db, mixed).expect("save mixed case pricing");

            let mut lower = sample_pricing();
            lower.model_id = "minimax-m3".to_string();
            lower.input_cost_per_million = "9".to_string();
            update_model_pricing(db, lower).expect("save lower case pricing");

            let content = fs::read_to_string(path).expect("read pricing file");
            let file: ModelPricingFile = serde_json::from_str(&content).expect("parse file");
            let ids = file
                .models
                .iter()
                .map(|entry| entry.model_id.clone())
                .collect::<Vec<_>>();
            assert_eq!(ids, vec!["minimax-m3".to_string()]);
        });
    }

    /// A tombstone addresses the model by id, so it has to ignore the case too.
    #[test]
    #[serial]
    fn deleting_a_price_ignores_the_case_of_the_model_id() {
        with_test_home(|db, _path| {
            let mut mixed = sample_pricing();
            mixed.model_id = "MiniMax-M3".to_string();
            update_model_pricing(db, mixed).expect("save pricing");

            delete_model_pricing(db, "minimax-m3").expect("delete pricing");

            let conn = db.conn.lock().expect("lock test database");
            let count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM model_pricing WHERE model_id = ?1 COLLATE NOCASE",
                    params!["minimax-m3"],
                    |row| row.get(0),
                )
                .expect("count pricing rows");
            assert_eq!(count, 0);
        });
    }

    #[test]
    #[serial]
    fn provider_pricing_overrides_global_persists_and_recalculates_history() {
        with_test_home(|db, path| {
            let mut global = sample_pricing();
            global.model_id = "multi-cloud-model".to_string();
            global.input_cost_per_million = "2".to_string();
            global.output_cost_per_million = "4".to_string();
            update_model_pricing(db, global).expect("save global pricing");

            {
                let conn = db.conn.lock().expect("lock db");
                conn.execute_batch(
                    "INSERT INTO proxy_request_logs
                     (request_id, provider_id, app_type, model, request_model, input_tokens, output_tokens,
                      cache_read_tokens, cache_creation_tokens, input_cost_usd, output_cost_usd,
                      cache_read_cost_usd, cache_creation_cost_usd, total_cost_usd, latency_ms,
                      status_code, provider_type, is_streaming, cost_multiplier, created_at, data_source)
                     VALUES
                     ('r-or', 'openrouter', 'opencode', 'multi-cloud-model', 'multi-cloud-model', 1000000, 0, 0, 0, '2', '0', '0', '0', '2.000000', 10, 200, 'opencode_session', 1, '1', 1700000000, 'opencode_session'),
                     ('r-ds', 'deepseek', 'opencode', 'multi-cloud-model', 'multi-cloud-model', 1000000, 0, 0, 0, '2', '0', '0', '0', '2.000000', 10, 200, 'opencode_session', 1, '1', 1700000001, 'opencode_session');
                     INSERT INTO usage_daily_rollups
                     (date, app_type, provider_id, model, request_model, pricing_model, request_count, success_count,
                      input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, input_token_semantics,
                      total_cost_usd, avg_latency_ms)
                     VALUES
                     ('2025-01-01', 'opencode', 'openrouter', 'multi-cloud-model', '', '', 1, 1, 1000000, 0, 0, 0, 2, '2.000000', 10);",
                )
                .expect("seed logs");
            }

            let mut or_override = sample_pricing();
            or_override.provider_id = Some("OpenRouter".to_string());
            or_override.model_id = "Multi-Cloud-Model".to_string();
            or_override.input_cost_per_million = "8".to_string();
            or_override.output_cost_per_million = "16".to_string();
            update_model_pricing(db, or_override).expect("save provider override");

            // Check JSON persistence
            let content = fs::read_to_string(path).expect("read pricing file");
            let file: ModelPricingFile = serde_json::from_str(&content).expect("parse file");
            assert_eq!(file.provider_models.len(), 1);
            assert_eq!(
                file.provider_models[0].provider_id.as_deref(),
                Some("openrouter")
            );
            assert_eq!(file.provider_models[0].model_id, "multi-cloud-model");

            // Preview and recalculate priced history for openrouter only
            let preview = db
                .recalculate_usage_costs(Some("openrouter"), Some("multi-cloud-model"), true, true)
                .expect("preview recalculate");
            assert_eq!(preview, 2); // 1 detail log + 1 daily rollup

            let updated = db
                .recalculate_usage_costs(Some("openrouter"), Some("multi-cloud-model"), true, false)
                .expect("apply recalculate");
            assert_eq!(updated, 2);

            {
                let conn = db.conn.lock().expect("lock db");
                let or_cost: String = conn
                    .query_row(
                        "SELECT total_cost_usd FROM proxy_request_logs WHERE request_id = 'r-or'",
                        [],
                        |r| r.get(0),
                    )
                    .unwrap();
                let ds_cost: String = conn
                    .query_row(
                        "SELECT total_cost_usd FROM proxy_request_logs WHERE request_id = 'r-ds'",
                        [],
                        |r| r.get(0),
                    )
                    .unwrap();
                let rollup_cost: String = conn
                    .query_row(
                        "SELECT total_cost_usd FROM usage_daily_rollups WHERE provider_id = 'openrouter'",
                        [],
                        |r| r.get(0),
                    )
                    .unwrap();
                assert_eq!(or_cost, "8.000000");
                assert_eq!(ds_cost, "2.000000");
                assert_eq!(rollup_cost, "8.000000");
            }

            // Delete only the provider override; global pricing must remain untouched
            delete_model_pricing_scoped(db, Some("openrouter"), "multi-cloud-model")
                .expect("delete provider override");
            let conn = db.conn.lock().expect("lock db");
            let or_remaining: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM provider_model_pricing WHERE provider_id = 'openrouter'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            let global_remaining: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM model_pricing WHERE model_id = 'multi-cloud-model'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(or_remaining, 0);
            assert_eq!(global_remaining, 1);
        });
    }

    #[test]
    #[serial]
    fn atomic_pricing_update_renames_and_moves_provider_in_one_transaction() {
        with_test_home(|db, path| {
            update_model_pricing(
                db,
                ModelPricingInfo {
                    provider_id: Some("openrouter".to_string()),
                    model_id: "move-me".to_string(),
                    display_name: "Move Me".to_string(),
                    input_cost_per_million: "1".to_string(),
                    output_cost_per_million: "2".to_string(),
                    cache_read_cost_per_million: "0".to_string(),
                    cache_creation_cost_per_million: "0".to_string(),
                    imported_prices: None,
                },
            )
            .expect("seed provider price");

            // Atomically move from openrouter -> deepseek.
            update_model_pricing_with_previous(
                db,
                ModelPricingInfo {
                    provider_id: Some("deepseek".to_string()),
                    model_id: "move-me".to_string(),
                    display_name: "Move Me".to_string(),
                    input_cost_per_million: "3".to_string(),
                    output_cost_per_million: "4".to_string(),
                    cache_read_cost_per_million: "0".to_string(),
                    cache_creation_cost_per_million: "0".to_string(),
                    imported_prices: None,
                },
                Some(PricingKeyRef {
                    provider_id: Some("openrouter".to_string()),
                    model_id: "move-me".to_string(),
                }),
            )
            .expect("atomic provider move");

            {
                let conn = db.conn.lock().expect("lock db");
                let old_count: i64 = conn
                    .query_row(
                        "SELECT COUNT(*) FROM provider_model_pricing WHERE provider_id = 'openrouter' AND model_id = 'move-me'",
                        [],
                        |r| r.get(0),
                    )
                    .unwrap();
                let new_price: String = conn
                    .query_row(
                        "SELECT input_cost_per_million FROM provider_model_pricing WHERE provider_id = 'deepseek' AND model_id = 'move-me'",
                        [],
                        |r| r.get(0),
                    )
                    .unwrap();
                assert_eq!(old_count, 0);
                assert_eq!(new_price, "3");
            }

            let file_raw = fs::read_to_string(path).expect("read pricing file");
            assert!(!file_raw.contains("\"openrouter\""));
            assert!(file_raw.contains("\"deepseek\""));
        });
    }
}
