//! Historical cost recalculation: re-pricing stored detail rows and daily rollups when
//! prices change (missing-only backfill or a full scoped recalculation), and moving
//! daily rollups to a new provider or model name during history repair.

use crate::database::{lock_conn, Database};
use crate::error::AppError;
use crate::services::sql_helpers::{
    is_cache_inclusive_app, INPUT_TOKEN_SEMANTICS_FRESH, INPUT_TOKEN_SEMANTICS_LEGACY,
    INPUT_TOKEN_SEMANTICS_TOTAL,
};
use crate::services::usage_stats::{
    find_model_pricing_row_for_provider, is_placeholder_pricing_model, log_pricing_scope_matches,
    model_pricing_candidates, row_to_request_log_detail, should_try_pricing_prefix_match,
    RecalculateCostBreakdown, RequestLogDetail,
};
use rusqlite::{params, Connection, OptionalExtension};
use std::collections::{BTreeMap, HashMap};
use std::str::FromStr;

/// Simulated rollup provider remaps for dry-run previews:
/// `(app_type, from_provider_id, model) -> to_provider_id`.
pub(crate) type SimulatedRollupProviders = HashMap<(String, String, String), String>;

fn parse_cost_decimal(raw: &str) -> rust_decimal::Decimal {
    let trimmed = raw.trim();
    rust_decimal::Decimal::from_str(trimmed)
        .or_else(|_| rust_decimal::Decimal::from_scientific(trimmed))
        .unwrap_or(rust_decimal::Decimal::ZERO)
}

/// How many of `tokens` cache writes were 1-hour writes, given what all of them cost together
/// (USD x 1,000,000) and the standard price. `None` when there were none or when the cost does
/// not fit the price (it changed since).
fn one_hour_share(
    tokens: i64,
    cost: rust_decimal::Decimal,
    price: rust_decimal::Decimal,
) -> Option<i64> {
    use rust_decimal::prelude::ToPrimitive;
    if price <= rust_decimal::Decimal::ZERO {
        return None;
    }
    let extra = cost - rust_decimal::Decimal::from(tokens) * price;
    let one_hour = (extra / (price * rust_decimal::Decimal::new(6, 1)))
        .round()
        .to_i64()?;
    // Stored costs are rounded to 6 decimals; allow for 1% plus that rounding.
    let slack = tokens / 100 + (rust_decimal::Decimal::from(2) / price).ceil().to_i64()?;
    (one_hour > slack && one_hour <= tokens + slack).then_some(one_hour.min(tokens))
}

/// Mirror `sql_helpers::fresh_input_sql` in Rust so merged daily rollups never mix
/// TOTAL/LEGACY/FRESH `input_token_semantics`.
fn normalize_rollup_fresh_input(
    app_type: &str,
    input_tokens: i64,
    cache_read_tokens: i64,
    cache_creation_tokens: i64,
    semantics: i64,
) -> i64 {
    if semantics == INPUT_TOKEN_SEMANTICS_FRESH || !is_cache_inclusive_app(app_type) {
        return input_tokens;
    }
    if semantics == INPUT_TOKEN_SEMANTICS_TOTAL
        && input_tokens >= cache_read_tokens.saturating_add(cache_creation_tokens)
    {
        return input_tokens - cache_read_tokens - cache_creation_tokens;
    }
    if semantics == INPUT_TOKEN_SEMANTICS_LEGACY && input_tokens >= cache_read_tokens {
        return input_tokens - cache_read_tokens;
    }
    input_tokens
}

#[derive(Clone)]
struct PricingInfo {
    input: rust_decimal::Decimal,
    output: rust_decimal::Decimal,
    cache_read: rust_decimal::Decimal,
    cache_creation: rust_decimal::Decimal,
}

impl Database {
    /// Recalculate stored zero-cost usage rows once pricing becomes available.
    pub(crate) fn backfill_missing_usage_costs(&self) -> Result<u64, AppError> {
        let conn = lock_conn!(self.conn);
        Ok(
            Self::recalculate_usage_costs_on_conn(&conn, None, None, false, false, None, None)?
                .total,
        )
    }

    /// Only backfill the zero-cost rows that belong to the given model_id; it is used for the precise backfill after a single pricing update.
    pub(crate) fn backfill_missing_usage_costs_for_model(
        &self,
        model_id: &str,
    ) -> Result<u64, AppError> {
        let conn = lock_conn!(self.conn);
        Ok(Self::recalculate_usage_costs_on_conn(
            &conn,
            None,
            Some(model_id),
            false,
            false,
            None,
            None,
        )?
        .total)
    }

    /// Only backfill zero-cost rows that belong to a specific `(provider_id, model_id)`.
    pub(crate) fn backfill_missing_usage_costs_for_provider_model(
        &self,
        provider_id: &str,
        model_id: &str,
    ) -> Result<u64, AppError> {
        let conn = lock_conn!(self.conn);
        Ok(Self::recalculate_usage_costs_on_conn(
            &conn,
            Some(provider_id),
            Some(model_id),
            false,
            false,
            None,
            None,
        )?
        .total)
    }

    /// Recalculate (or preview) historical usage costs for optional `(provider_id, model_id)`.
    /// When `include_priced` is true, rows with existing non-zero costs (and daily rollups)
    /// are also re-evaluated against the current provider/global pricing table.
    pub fn recalculate_usage_costs(
        &self,
        provider_id: Option<&str>,
        model_id: Option<&str>,
        include_priced: bool,
        preview: bool,
    ) -> Result<u64, AppError> {
        Ok(self
            .recalculate_usage_costs_detailed(provider_id, model_id, include_priced, preview, None)?
            .total)
    }

    /// Detailed breakdown variant returning separate detail-row and rollup-row counts,
    /// optionally overlaying in-memory `simulated_providers` (`request_id -> provider_id`)
    /// during dry-run previews without mutating the database.
    pub fn recalculate_usage_costs_detailed(
        &self,
        provider_id: Option<&str>,
        model_id: Option<&str>,
        include_priced: bool,
        preview: bool,
        simulated_providers: Option<&HashMap<String, String>>,
    ) -> Result<RecalculateCostBreakdown, AppError> {
        self.recalculate_usage_costs_detailed_with_rollups(
            provider_id,
            model_id,
            include_priced,
            preview,
            simulated_providers,
            None,
        )
    }

    /// Detailed breakdown variant that also accepts simulated daily-rollup provider remaps
    /// during dry-run history-repair previews so provider-scoped rollup pricing matches execution.
    pub(crate) fn recalculate_usage_costs_detailed_with_rollups(
        &self,
        provider_id: Option<&str>,
        model_id: Option<&str>,
        include_priced: bool,
        preview: bool,
        simulated_providers: Option<&HashMap<String, String>>,
        simulated_rollup_providers: Option<&SimulatedRollupProviders>,
    ) -> Result<RecalculateCostBreakdown, AppError> {
        let conn = lock_conn!(self.conn);
        Self::recalculate_usage_costs_on_conn(
            &conn,
            provider_id,
            model_id,
            include_priced,
            preview,
            simulated_providers,
            simulated_rollup_providers,
        )
    }

    /// How many rows a backfill would still recalculate.
    ///
    /// The rows of a model without a public price are left alone by the
    /// backfill, so they are not part of its scope.
    pub fn pending_backfill_count(&self) -> Result<u64, AppError> {
        let conn = lock_conn!(self.conn);
        let mut sql = String::from(
            "SELECT COUNT(*) FROM proxy_request_logs
             WHERE CAST(total_cost_usd AS REAL) <= 0
               AND (input_tokens > 0 OR output_tokens > 0
                    OR cache_read_tokens > 0 OR cache_creation_tokens > 0)",
        );
        let mut params: Vec<String> = Vec::new();
        if !crate::services::model_pricing::NON_BILLABLE_MODELS.is_empty() {
            let placeholders = crate::services::model_pricing::NON_BILLABLE_MODELS
                .iter()
                .map(|_| "?")
                .collect::<Vec<_>>()
                .join(", ");
            sql.push_str(&format!(" AND LOWER(model) NOT IN ({placeholders})"));
            params = crate::services::model_pricing::NON_BILLABLE_MODELS
                .iter()
                .map(|model| model.to_ascii_lowercase())
                .collect();
        }
        let count: i64 =
            conn.query_row(&sql, rusqlite::params_from_iter(params), |row| row.get(0))?;
        Ok(count.max(0) as u64)
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn recalculate_usage_costs_on_conn(
        conn: &Connection,
        only_provider_id: Option<&str>,
        only_model_id: Option<&str>,
        include_priced: bool,
        preview: bool,
        simulated_providers: Option<&HashMap<String, String>>,
        simulated_rollup_providers: Option<&SimulatedRollupProviders>,
    ) -> Result<RecalculateCostBreakdown, AppError> {
        let mut sql = String::from(
            "SELECT request_id, provider_id, NULL AS provider_name, app_type, model, request_model,
                        cost_multiplier,
                        input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
                        input_cost_usd, output_cost_usd, cache_read_cost_usd,
                        cache_creation_cost_usd, total_cost_usd, is_streaming, latency_ms,
                        first_token_ms, duration_ms, status_code, error_message, created_at,
                        data_source, pricing_model, input_token_semantics, reasoning_effort
             FROM proxy_request_logs
             WHERE (input_tokens > 0 OR output_tokens > 0
                    OR cache_read_tokens > 0 OR cache_creation_tokens > 0)",
        );
        if !include_priced {
            sql.push_str(" AND CAST(total_cost_usd AS REAL) <= 0");
        }
        let provider_filter = only_provider_id
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(|value| value.to_ascii_lowercase());
        let filter_provider_in_sql = provider_filter.is_some() && simulated_providers.is_none();
        if filter_provider_in_sql {
            // Resolve the stored spellings of the provider id over the (provider_id, app_type)
            // index first, so the outer filter is an exact match that can use it too.
            sql.push_str(&format!(" AND provider_id IN ({PROVIDER_SPELLINGS_SQL})"));
        }

        let mut logs = {
            let mut stmt = conn.prepare(&sql)?;
            if filter_provider_in_sql {
                let pid = provider_filter.as_deref().unwrap_or_default();
                let rows = stmt.query_map([pid], row_to_request_log_detail)?;
                rows.collect::<Result<Vec<_>, _>>()?
            } else {
                let rows = stmt.query_map([], row_to_request_log_detail)?;
                rows.collect::<Result<Vec<_>, _>>()?
            }
        };

        if let Some(sim_map) = simulated_providers {
            if !sim_map.is_empty() {
                for log in &mut logs {
                    if let Some(sim_pid) = sim_map.get(&log.request_id) {
                        log.provider_id = sim_pid.clone();
                    }
                }
            }
            if let Some(ref pid) = provider_filter {
                logs.retain(|log| log.provider_id.to_ascii_lowercase() == *pid);
            }
        }

        // The row filter of the precise backfill has to share the candidates normalization of the
        // price lookup layer: an exact SQL match misses the
        // rows that were stored under their raw alias (for example openrouter/anthropic/claude-sonnet-4.5:free),
        // those rows do normalize to a hit of the new pricing during the price lookup but are blocked
        // at the filter layer, so that after a pricing import
        // the historical costs only get updated at the next full backfill. A false positive is
        // harmless -- the rows without a price are skipped.
        let target_candidates = only_model_id.map(model_pricing_candidates);
        if let Some(ref target) = target_candidates {
            logs.retain(|log| log_pricing_scope_matches(log, target));
        }

        let mut detail_rows = 0u64;
        let mut pricing_cache: HashMap<(String, String), PricingInfo> = HashMap::new();

        if preview {
            for log in &mut logs {
                if Self::recompute_log_costs_in_place(
                    conn,
                    log,
                    &mut pricing_cache,
                    include_priced,
                    false,
                )? {
                    detail_rows += 1;
                }
            }
            let rollup_rows = Self::recalculate_rollup_costs_on_conn(
                conn,
                provider_filter.as_deref(),
                target_candidates.as_deref(),
                include_priced,
                &mut pricing_cache,
                true,
                simulated_rollup_providers,
            )?;
            return Ok(RecalculateCostBreakdown {
                detail_rows,
                rollup_rows,
                total: detail_rows + rollup_rows,
            });
        }

        let tx = conn
            .unchecked_transaction()
            .map_err(|e| AppError::Database(format!("启动用量成本回填事务失败: {e}")))?;

        for log in &mut logs {
            if Self::recompute_log_costs_in_place(
                &tx,
                log,
                &mut pricing_cache,
                include_priced,
                true,
            )? {
                detail_rows += 1;
            }
        }
        let rollup_rows = Self::recalculate_rollup_costs_on_conn(
            &tx,
            provider_filter.as_deref(),
            target_candidates.as_deref(),
            include_priced,
            &mut pricing_cache,
            false,
            None,
        )?;
        tx.commit()
            .map_err(|e| AppError::Database(format!("提交用量成本回填事务失败: {e}")))?;

        let total = detail_rows + rollup_rows;
        if total > 0 {
            log::info!(
                "已重算 {total} 条历史用量成本（明细 {detail_rows} 条，日汇总 {rollup_rows} 条）"
            );
        }

        Ok(RecalculateCostBreakdown {
            detail_rows,
            rollup_rows,
            total,
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn recalculate_rollup_costs_on_conn(
        conn: &Connection,
        only_provider_id: Option<&str>,
        target_candidates: Option<&[String]>,
        include_priced: bool,
        pricing_cache: &mut HashMap<(String, String), PricingInfo>,
        preview: bool,
        simulated_rollup_providers: Option<&SimulatedRollupProviders>,
    ) -> Result<u64, AppError> {
        let mut sql = String::from(
            "SELECT date, app_type, provider_id, model, request_model, pricing_model,
                    input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
                    cache_creation_1h_tokens, input_token_semantics, total_cost_usd,
                    reasoning_effort
             FROM usage_daily_rollups
             WHERE (input_tokens > 0 OR output_tokens > 0
                    OR cache_read_tokens > 0 OR cache_creation_tokens > 0)",
        );
        if !include_priced {
            sql.push_str(" AND CAST(total_cost_usd AS REAL) <= 0");
        }
        let filter_provider_in_sql =
            only_provider_id.is_some() && simulated_rollup_providers.is_none();
        if filter_provider_in_sql {
            sql.push_str(
                " AND provider_id IN (SELECT DISTINCT provider_id FROM usage_daily_rollups
                                      WHERE LOWER(provider_id) = ?1)",
            );
        }

        struct RollupRow {
            date: String,
            app_type: String,
            provider_id: String,
            model: String,
            request_model: String,
            pricing_model: String,
            input_tokens: i64,
            output_tokens: i64,
            cache_read_tokens: i64,
            cache_creation_tokens: i64,
            cache_creation_1h_tokens: i64,
            input_token_semantics: i64,
            total_cost_usd: String,
            reasoning_effort: String,
        }

        let rows = {
            let mut stmt = conn.prepare(&sql)?;
            let map_row = |row: &rusqlite::Row| {
                Ok(RollupRow {
                    date: row.get(0)?,
                    app_type: row.get(1)?,
                    provider_id: row.get(2)?,
                    model: row.get(3)?,
                    request_model: row.get(4)?,
                    pricing_model: row.get(5)?,
                    input_tokens: row.get(6)?,
                    output_tokens: row.get(7)?,
                    cache_read_tokens: row.get(8)?,
                    cache_creation_tokens: row.get(9)?,
                    cache_creation_1h_tokens: row.get(10)?,
                    input_token_semantics: row.get(11)?,
                    total_cost_usd: row.get(12)?,
                    reasoning_effort: row.get(13)?,
                })
            };
            if filter_provider_in_sql {
                let pid = only_provider_id.unwrap_or_default();
                stmt.query_map([pid], map_row)?
                    .collect::<Result<Vec<_>, _>>()?
            } else {
                stmt.query_map([], map_row)?
                    .collect::<Result<Vec<_>, _>>()?
            }
        };

        let million = rust_decimal::Decimal::from(1_000_000u64);
        let mut updated = 0u64;
        // A daily rollup keeps no cost multiplier of its own: the totals were summed from
        // detail rows that already had it applied. Reuse the multiplier of the provider's
        // most recent detail row (the same provider config the rollup came from), or 1
        // when none remains, so a recalculation does not drop a discount or markup.
        let mut multipliers: HashMap<(String, String), rust_decimal::Decimal> = HashMap::new();
        for row in rows {
            if crate::services::model_pricing::is_non_billable_model(&row.model) {
                continue;
            }
            let effective_provider = simulated_rollup_providers
                .and_then(|sim| {
                    sim.get(&(
                        row.app_type.clone(),
                        row.provider_id.clone(),
                        row.model.clone(),
                    ))
                })
                .map(String::as_str)
                .unwrap_or(row.provider_id.as_str());
            if !filter_provider_in_sql {
                if let Some(pid) = only_provider_id {
                    if effective_provider.to_ascii_lowercase() != pid {
                        continue;
                    }
                }
            }
            if let Some(target) = target_candidates {
                let matches = [
                    Some(row.model.as_str()),
                    (!row.request_model.is_empty()).then_some(row.request_model.as_str()),
                    (!row.pricing_model.is_empty()).then_some(row.pricing_model.as_str()),
                ]
                .into_iter()
                .flatten()
                .any(|field| {
                    model_pricing_candidates(field).iter().any(|candidate| {
                        target.iter().any(|t| {
                            t == candidate
                                || (should_try_pricing_prefix_match(candidate)
                                    && t.strip_prefix(candidate.as_str())
                                        .is_some_and(|rest| rest.starts_with('-')))
                        })
                    })
                });
                if !matches {
                    continue;
                }
            }

            let effective = if !is_placeholder_pricing_model(&row.pricing_model) {
                row.pricing_model.as_str()
            } else if !is_placeholder_pricing_model(&row.model) {
                row.model.as_str()
            } else if !is_placeholder_pricing_model(&row.request_model) {
                row.request_model.as_str()
            } else {
                continue;
            };

            let Some(pricing) =
                Self::get_model_pricing_cached(conn, pricing_cache, effective_provider, effective)?
            else {
                continue;
            };

            let cache_inclusive_app =
                crate::services::sql_helpers::is_cache_inclusive_app(row.app_type.as_str());
            let billable_input_tokens = if !cache_inclusive_app
                || row.input_token_semantics == INPUT_TOKEN_SEMANTICS_FRESH
            {
                row.input_tokens.max(0) as u64
            } else if row.input_token_semantics == INPUT_TOKEN_SEMANTICS_TOTAL {
                (row.input_tokens.max(0) as u64)
                    .saturating_sub(row.cache_read_tokens.max(0) as u64)
                    .saturating_sub(row.cache_creation_tokens.max(0) as u64)
            } else {
                (row.input_tokens.max(0) as u64).saturating_sub(row.cache_read_tokens.max(0) as u64)
            };
            let cache_creation_component = if row.cache_creation_tokens > 0
                && matches!(row.app_type.as_str(), "claude" | "claude-desktop")
            {
                let total_creation = row.cache_creation_tokens.max(0) as u64;
                let one_hour = (row.cache_creation_1h_tokens.max(0) as u64).min(total_creation);
                let standard = total_creation.saturating_sub(one_hour);
                rust_decimal::Decimal::from(standard) * pricing.cache_creation
                    + rust_decimal::Decimal::from(one_hour)
                        * pricing.cache_creation
                        * rust_decimal::Decimal::new(16, 1)
            } else {
                rust_decimal::Decimal::from(row.cache_creation_tokens.max(0) as u64)
                    * pricing.cache_creation
            };
            let total = (rust_decimal::Decimal::from(billable_input_tokens) * pricing.input
                + rust_decimal::Decimal::from(row.output_tokens.max(0) as u64) * pricing.output
                + rust_decimal::Decimal::from(row.cache_read_tokens.max(0) as u64)
                    * pricing.cache_read
                + cache_creation_component)
                / million;
            let multiplier =
                match multipliers.entry((row.app_type.clone(), effective_provider.to_string())) {
                    std::collections::hash_map::Entry::Occupied(entry) => *entry.get(),
                    std::collections::hash_map::Entry::Vacant(entry) => *entry.insert(
                        Self::latest_cost_multiplier(conn, &row.app_type, effective_provider)?,
                    ),
                };
            let total = total * multiplier;
            let new_total = format!("{total:.6}");
            let old_decimal = parse_cost_decimal(&row.total_cost_usd);
            if format!("{old_decimal:.6}") == new_total {
                continue;
            }
            if !preview {
                conn.prepare_cached(
                    "UPDATE usage_daily_rollups
                     SET total_cost_usd = ?1
                     WHERE date = ?2 AND app_type = ?3 AND provider_id = ?4
                       AND model = ?5 AND request_model = ?6 AND pricing_model = ?7
                       AND reasoning_effort = ?8",
                )?
                .execute(params![
                    new_total,
                    row.date,
                    row.app_type,
                    row.provider_id,
                    row.model,
                    row.request_model,
                    row.pricing_model,
                    row.reasoning_effort
                ])?;
            }
            updated += 1;
        }
        Ok(updated)
    }

    /// Restore the 1-hour share of Claude cache writes for rows stored before it was recorded.
    ///
    /// Those rows were priced correctly (1-hour writes cost 1.6 times the standard rate), but
    /// only the total token count was kept, so a full recalculation would price everything at
    /// the standard rate and lower the cost. The share follows from the stored cost. Rows whose
    /// cost does not fit the current price are left alone. Runs once per database; returns the
    /// number of rows updated.
    pub(crate) fn restore_cache_1h_tokens(&self) -> Result<u64, AppError> {
        const DONE_KEY: &str = "usage_cache_1h_restored";
        if self.get_setting(DONE_KEY)?.is_some() {
            return Ok(0);
        }
        let mut conn = lock_conn!(self.conn);
        let tx = conn.transaction()?;
        let mut cache: HashMap<(String, String), PricingInfo> = HashMap::new();
        let mut updated = 0u64;

        struct Row {
            rowid: i64,
            app_type: String,
            provider_id: String,
            model: String,
            request_model: String,
            pricing_model: String,
            input_tokens: i64,
            output_tokens: i64,
            cache_read_tokens: i64,
            cache_creation_tokens: i64,
            cost: String,
        }
        // The detail rows keep the cost of the cache writes on its own (without the multiplier);
        // the daily rollups only have the total.
        for (table, cost_column, is_rollup) in [
            ("proxy_request_logs", "cache_creation_cost_usd", false),
            ("usage_daily_rollups", "total_cost_usd", true),
        ] {
            let rows = tx
                .prepare(&format!(
                    "SELECT rowid, app_type, provider_id, model, COALESCE(request_model, ''),
                            COALESCE(pricing_model, ''), input_tokens, output_tokens,
                            cache_read_tokens, cache_creation_tokens, {cost_column}
                     FROM {table}
                     WHERE app_type IN ('claude', 'claude-desktop')
                       AND cache_creation_tokens > 0 AND cache_creation_1h_tokens = 0
                       AND CAST({cost_column} AS REAL) > 0"
                ))?
                .query_map([], |r| {
                    Ok(Row {
                        rowid: r.get(0)?,
                        app_type: r.get(1)?,
                        provider_id: r.get(2)?,
                        model: r.get(3)?,
                        request_model: r.get(4)?,
                        pricing_model: r.get(5)?,
                        input_tokens: r.get(6)?,
                        output_tokens: r.get(7)?,
                        cache_read_tokens: r.get(8)?,
                        cache_creation_tokens: r.get(9)?,
                        cost: r.get(10)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            let mut update = tx.prepare(&format!(
                "UPDATE {table} SET cache_creation_1h_tokens = ?1 WHERE rowid = ?2"
            ))?;
            for row in rows {
                let Some(model) = [&row.pricing_model, &row.model, &row.request_model]
                    .into_iter()
                    .find(|model| !is_placeholder_pricing_model(model))
                else {
                    continue;
                };
                let Some(pricing) =
                    Self::get_model_pricing_cached(&tx, &mut cache, &row.provider_id, model)?
                else {
                    continue;
                };
                // In USD per million tokens, like the prices.
                let mut write_cost =
                    parse_cost_decimal(&row.cost) * rust_decimal::Decimal::from(1_000_000u64);
                if is_rollup {
                    write_cost = write_cost
                        / Self::latest_cost_multiplier(&tx, &row.app_type, &row.provider_id)?
                        - rust_decimal::Decimal::from(row.input_tokens) * pricing.input
                        - rust_decimal::Decimal::from(row.output_tokens) * pricing.output
                        - rust_decimal::Decimal::from(row.cache_read_tokens) * pricing.cache_read;
                }
                if let Some(one_hour) = one_hour_share(
                    row.cache_creation_tokens,
                    write_cost,
                    pricing.cache_creation,
                ) {
                    update.execute(params![one_hour, row.rowid])?;
                    updated += 1;
                }
            }
        }
        tx.execute(
            "INSERT OR REPLACE INTO settings(key, value) VALUES (?1, '1')",
            [DONE_KEY],
        )?;
        tx.commit()?;
        Ok(updated)
    }

    /// The cost multiplier of the provider's most recent detail row, 1 when there is none.
    fn latest_cost_multiplier(
        conn: &Connection,
        app_type: &str,
        provider_id: &str,
    ) -> Result<rust_decimal::Decimal, AppError> {
        let raw: Option<String> = conn
            .query_row(
                "SELECT cost_multiplier FROM proxy_request_logs
                 WHERE app_type = ?1 AND provider_id = ?2
                 ORDER BY created_at DESC LIMIT 1",
                params![app_type, provider_id],
                |row| row.get(0),
            )
            .optional()?;
        Ok(raw
            .and_then(|value| rust_decimal::Decimal::from_str(value.trim()).ok())
            .filter(|value| *value > rust_decimal::Decimal::ZERO)
            .unwrap_or(rust_decimal::Decimal::ONE))
    }

    /// Try to backfill or recompute the cost fields of a single log.
    /// Returns whether the cost changed (and writes to SQLite when `write` is true).
    fn recompute_log_costs_in_place(
        conn: &Connection,
        log: &mut RequestLogDetail,
        pricing_cache: &mut HashMap<(String, String), PricingInfo>,
        include_priced: bool,
        write: bool,
    ) -> Result<bool, AppError> {
        let existing_cost = parse_cost_decimal(&log.total_cost_usd);
        let has_cost = existing_cost > rust_decimal::Decimal::ZERO;
        let has_usage = log.input_tokens > 0
            || log.output_tokens > 0
            || log.cache_read_tokens > 0
            || log.cache_creation_tokens > 0;

        if (!include_priced && has_cost) || !has_usage {
            return Ok(false);
        }

        // A model without a public price is not a missing price: its cost is
        // zero by design, and a backfill would never find anything for it.
        if log.not_billable {
            return Ok(false);
        }

        let pricing = match Self::get_log_model_pricing_cached(conn, pricing_cache, log)? {
            Some(info) => info,
            None => return Ok(false),
        };
        let multiplier =
            rust_decimal::Decimal::from_str(&log.cost_multiplier).unwrap_or_else(|e| {
                log::warn!(
                    "历史用量倍率解析失败 request_id={}: {} - {e}",
                    log.request_id,
                    log.cost_multiplier
                );
                rust_decimal::Decimal::ONE
            });

        let million = rust_decimal::Decimal::from(1_000_000u64);

        // The computation stays consistent with CostCalculator::calculate_for_app:
        // 1. A historical cache-inclusive row only contains the cache read; a new total row also
        //    contains the cache write.
        // 2. The input_tokens of Claude/Anthropic are already fresh input and must not be subtracted
        //    again
        // 3. The individual costs are the base costs (without the multiplier) and the multiplier only
        //    applies to the final total
        let cache_inclusive_app =
            crate::services::sql_helpers::is_cache_inclusive_app(log.app_type.as_str());
        let billable_input_tokens =
            if !cache_inclusive_app || log.input_token_semantics == INPUT_TOKEN_SEMANTICS_FRESH {
                log.input_tokens as u64
            } else if log.input_token_semantics == INPUT_TOKEN_SEMANTICS_TOTAL {
                (log.input_tokens as u64)
                    .saturating_sub(log.cache_read_tokens as u64)
                    .saturating_sub(log.cache_creation_tokens as u64)
            } else {
                // v12 and earlier: input included cache reads but excluded cache writes.
                (log.input_tokens as u64).saturating_sub(log.cache_read_tokens as u64)
            };
        let input_cost =
            rust_decimal::Decimal::from(billable_input_tokens) * pricing.input / million;
        let output_cost =
            rust_decimal::Decimal::from(log.output_tokens as u64) * pricing.output / million;
        let cache_read_cost = rust_decimal::Decimal::from(log.cache_read_tokens as u64)
            * pricing.cache_read
            / million;
        let cache_creation_cost = if log.cache_creation_tokens > 0
            && matches!(log.app_type.as_str(), "claude" | "claude-desktop")
        {
            let one_hour_raw: i64 = conn
                .prepare_cached(
                    "SELECT COALESCE(cache_creation_1h_tokens, 0) FROM proxy_request_logs WHERE request_id = ?1",
                )
                .and_then(|mut stmt| stmt.query_row([&log.request_id], |r| r.get(0)))
                .unwrap_or(0);
            let total_creation = log.cache_creation_tokens as u64;
            let one_hour = (one_hour_raw.max(0) as u64).min(total_creation);
            let standard = total_creation.saturating_sub(one_hour);
            (rust_decimal::Decimal::from(standard) * pricing.cache_creation
                + rust_decimal::Decimal::from(one_hour)
                    * pricing.cache_creation
                    * rust_decimal::Decimal::new(16, 1))
                / million
        } else {
            rust_decimal::Decimal::from(log.cache_creation_tokens as u64) * pricing.cache_creation
                / million
        };
        // The total cost = the sum of the base costs x the multiplier
        let base_total = input_cost + output_cost + cache_read_cost + cache_creation_cost;
        let total_cost = base_total * multiplier;

        let new_input = format!("{input_cost:.6}");
        let new_output = format!("{output_cost:.6}");
        let new_cache_read = format!("{cache_read_cost:.6}");
        let new_cache_creation = format!("{cache_creation_cost:.6}");
        let new_total = format!("{total_cost:.6}");

        if format!("{existing_cost:.6}") == new_total {
            return Ok(false);
        }

        if write {
            log.input_cost_usd = new_input;
            log.output_cost_usd = new_output;
            log.cache_read_cost_usd = new_cache_read;
            log.cache_creation_cost_usd = new_cache_creation;
            log.total_cost_usd = new_total;

            conn.prepare_cached(
                "UPDATE proxy_request_logs
                 SET input_cost_usd = ?1,
                     output_cost_usd = ?2,
                     cache_read_cost_usd = ?3,
                     cache_creation_cost_usd = ?4,
                     total_cost_usd = ?5
                 WHERE request_id = ?6",
            )
            .and_then(|mut stmt| {
                stmt.execute(params![
                    log.input_cost_usd,
                    log.output_cost_usd,
                    log.cache_read_cost_usd,
                    log.cache_creation_cost_usd,
                    log.total_cost_usd,
                    log.request_id
                ])
            })
            .map_err(|e| AppError::Database(format!("更新请求成本失败: {e}")))?;
        }

        Ok(true)
    }

    fn get_model_pricing_cached(
        conn: &Connection,
        cache: &mut HashMap<(String, String), PricingInfo>,
        provider_id: &str,
        model: &str,
    ) -> Result<Option<PricingInfo>, AppError> {
        let key = (provider_id.trim().to_ascii_lowercase(), model.to_string());
        if let Some(info) = cache.get(&key) {
            return Ok(Some(info.clone()));
        }

        let row = find_model_pricing_row_for_provider(conn, Some(provider_id), model)?;
        let Some((input, output, cache_read, cache_creation)) = row else {
            return Ok(None);
        };

        let pricing = PricingInfo {
            input: rust_decimal::Decimal::from_str(&input)
                .map_err(|e| AppError::Database(format!("解析输入价格失败: {e}")))?,
            output: rust_decimal::Decimal::from_str(&output)
                .map_err(|e| AppError::Database(format!("解析输出价格失败: {e}")))?,
            cache_read: rust_decimal::Decimal::from_str(&cache_read)
                .map_err(|e| AppError::Database(format!("解析缓存读取价格失败: {e}")))?,
            cache_creation: rust_decimal::Decimal::from_str(&cache_creation)
                .map_err(|e| AppError::Database(format!("解析缓存写入价格失败: {e}")))?,
        };

        cache.insert(key, pricing.clone());
        Ok(Some(pricing))
    }

    fn get_log_model_pricing_cached(
        conn: &Connection,
        cache: &mut HashMap<(String, String), PricingInfo>,
        log: &RequestLogDetail,
    ) -> Result<Option<PricingInfo>, AppError> {
        // The pricing base at write time is already stored (v11+): the backfill only recomputes with
        // it and keeps the cost at 0 when it cannot be found,
        // waiting for a price. It must not be switched to model/request_model to guess -- in the
        // router takeover with the request pricing mode
        // the three of them can differ (model = the echo of the upstream, request_model = the client
        // alias,
        // pricing_model = the model that actually went out) and switching the base would permanently
        // freeze the row at the wrong price.
        // A placeholder ("" = an unpriced error row / "unknown") counts as missing and follows the
        // logic of the historical rows.
        if let Some(pricing_model) = log
            .pricing_model
            .as_deref()
            .filter(|pm| !is_placeholder_pricing_model(pm))
        {
            return Self::get_model_pricing_cached(conn, cache, &log.provider_id, pricing_model);
        }

        if let Some(pricing) =
            Self::get_model_pricing_cached(conn, cache, &log.provider_id, &log.model)?
        {
            return Ok(Some(pricing));
        }

        // The fallback to the request_model pricing only happens when the model column is a
        // placeholder (the "" / "unknown" that a failed parse left behind).
        // When the model is a real model name but the pricing is missing, the cost has to stay at 0
        // and wait for a price: under a router takeover the request_model is the client alias (for
        // example claude-sonnet-4-6) and
        // a backfill with the alias would permanently freeze the tokens of the real upstream model
        // at the wrong price (a row that has a cost does not
        // enter the backfill range any more).
        if !is_placeholder_pricing_model(&log.model) {
            return Ok(None);
        }

        let Some(request_model) = log.request_model.as_deref() else {
            return Ok(None);
        };
        if request_model == log.model {
            return Ok(None);
        }

        Self::get_model_pricing_cached(conn, cache, &log.provider_id, request_model)
    }
}

/// Move the daily rollups of `(app_type, from_provider, from_model)` to
/// `(to_provider, to_model)`, merging into rows that already exist under the new key.
/// Merged rows normalize `input_tokens` to fresh-input semantics (`INPUT_TOKEN_SEMANTICS_FRESH`)
/// and accumulate `total_cost_usd` with fixed-point `Decimal` math (never SQLite scientific
/// notation). With `keep_old_model` the old model name is kept as `request_model` when that is
/// empty, the same way the detail rows are renamed. Returns the number of rows moved.
pub(crate) fn move_rollup_rows(
    conn: &Connection,
    app_type: &str,
    from_provider: &str,
    from_model: &str,
    to_provider: &str,
    to_model: &str,
    keep_old_model: bool,
) -> Result<usize, AppError> {
    if from_provider == to_provider && from_model == to_model {
        return Ok(0);
    }

    #[derive(Clone)]
    struct MergedRollup {
        request_count: i64,
        success_count: i64,
        fresh_input_tokens: i64,
        output_tokens: i64,
        cache_read_tokens: i64,
        cache_creation_tokens: i64,
        total_cost: rust_decimal::Decimal,
        weighted_latency_sum: i128,
        raw_input_tokens: i64,
        raw_semantics: i64,
        merged: bool,
    }

    impl MergedRollup {
        fn from_row(
            app_type: &str,
            row: &rusqlite::Row<'_>,
            offset: usize,
        ) -> rusqlite::Result<Self> {
            let request_count: i64 = row.get(offset)?;
            let success_count: i64 = row.get(offset + 1)?;
            let input_tokens: i64 = row.get(offset + 2)?;
            let output_tokens: i64 = row.get(offset + 3)?;
            let cache_read_tokens: i64 = row.get(offset + 4)?;
            let cache_creation_tokens: i64 = row.get(offset + 5)?;
            let semantics: i64 = row.get(offset + 6)?;
            let total_cost_usd: String = row.get(offset + 7)?;
            let avg_latency_ms: i64 = row.get(offset + 8)?;
            let fresh_input_tokens = normalize_rollup_fresh_input(
                app_type,
                input_tokens,
                cache_read_tokens,
                cache_creation_tokens,
                semantics,
            );
            Ok(Self {
                request_count,
                success_count,
                fresh_input_tokens,
                output_tokens,
                cache_read_tokens,
                cache_creation_tokens,
                total_cost: parse_cost_decimal(&total_cost_usd),
                weighted_latency_sum: i128::from(avg_latency_ms) * i128::from(request_count),
                raw_input_tokens: input_tokens,
                raw_semantics: semantics,
                merged: false,
            })
        }

        fn merge(&mut self, other: Self) {
            self.request_count = self.request_count.saturating_add(other.request_count);
            self.success_count = self.success_count.saturating_add(other.success_count);
            self.fresh_input_tokens = self
                .fresh_input_tokens
                .saturating_add(other.fresh_input_tokens);
            self.output_tokens = self.output_tokens.saturating_add(other.output_tokens);
            self.cache_read_tokens = self
                .cache_read_tokens
                .saturating_add(other.cache_read_tokens);
            self.cache_creation_tokens = self
                .cache_creation_tokens
                .saturating_add(other.cache_creation_tokens);
            self.total_cost += other.total_cost;
            self.weighted_latency_sum = self
                .weighted_latency_sum
                .saturating_add(other.weighted_latency_sum);
            self.merged = true;
        }

        fn stored_input_and_semantics(&self) -> (i64, i64) {
            if self.merged {
                (self.fresh_input_tokens, INPUT_TOKEN_SEMANTICS_FRESH)
            } else {
                (self.raw_input_tokens, self.raw_semantics)
            }
        }

        fn avg_latency_ms(&self) -> i64 {
            let denom = i128::from(self.request_count.max(1));
            (self.weighted_latency_sum / denom).clamp(0, i128::from(i64::MAX)) as i64
        }

        fn cost_string(&self) -> String {
            format!("{:.6}", self.total_cost)
        }
    }

    // (date, target_request_model, pricing_model, reasoning_effort)
    type TargetKey = (String, String, String, String);
    let mut grouped: BTreeMap<TargetKey, MergedRollup> = BTreeMap::new();
    let mut source_count = 0usize;
    {
        let mut stmt = conn.prepare(
            "SELECT date, request_model, pricing_model,
                    request_count, success_count, input_tokens, output_tokens,
                    cache_read_tokens, cache_creation_tokens, input_token_semantics,
                    total_cost_usd, avg_latency_ms, reasoning_effort
             FROM usage_daily_rollups
             WHERE app_type = ?1 AND provider_id = ?2 AND model = ?3",
        )?;
        let rows = stmt.query_map(params![app_type, from_provider, from_model], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(12)?,
                MergedRollup::from_row(app_type, row, 3)?,
            ))
        })?;
        for row in rows {
            let (date, request_model, pricing_model, effort, entry) = row?;
            source_count += 1;
            let target_request_model = if keep_old_model && request_model.is_empty() {
                from_model.to_string()
            } else {
                request_model
            };
            grouped
                .entry((date, target_request_model, pricing_model, effort))
                .and_modify(|existing| existing.merge(entry.clone()))
                .or_insert(entry);
        }
    }
    if source_count == 0 {
        return Ok(0);
    }

    let moved = conn.execute(
        "DELETE FROM usage_daily_rollups WHERE app_type = ?1 AND provider_id = ?2 AND model = ?3",
        params![app_type, from_provider, from_model],
    )?;

    for ((date, request_model, pricing_model, effort), incoming) in grouped {
        let existing: Option<MergedRollup> = conn
            .query_row(
                "SELECT request_count, success_count, input_tokens, output_tokens,
                        cache_read_tokens, cache_creation_tokens, input_token_semantics,
                        total_cost_usd, avg_latency_ms
                 FROM usage_daily_rollups
                 WHERE date = ?1 AND app_type = ?2 AND provider_id = ?3
                   AND model = ?4 AND request_model = ?5 AND pricing_model = ?6
                   AND reasoning_effort = ?7",
                params![
                    date,
                    app_type,
                    to_provider,
                    to_model,
                    request_model,
                    pricing_model,
                    effort
                ],
                |row| MergedRollup::from_row(app_type, row, 0),
            )
            .optional()?;

        if let Some(mut target_row) = existing {
            target_row.merge(incoming);
            let (input_tokens, semantics) = target_row.stored_input_and_semantics();
            conn.execute(
                "UPDATE usage_daily_rollups
                 SET request_count = ?1, success_count = ?2, input_tokens = ?3,
                     output_tokens = ?4, cache_read_tokens = ?5, cache_creation_tokens = ?6,
                     input_token_semantics = ?7, total_cost_usd = ?8, avg_latency_ms = ?9
                 WHERE date = ?10 AND app_type = ?11 AND provider_id = ?12
                   AND model = ?13 AND request_model = ?14 AND pricing_model = ?15
                   AND reasoning_effort = ?16",
                params![
                    target_row.request_count,
                    target_row.success_count,
                    input_tokens,
                    target_row.output_tokens,
                    target_row.cache_read_tokens,
                    target_row.cache_creation_tokens,
                    semantics,
                    target_row.cost_string(),
                    target_row.avg_latency_ms(),
                    date,
                    app_type,
                    to_provider,
                    to_model,
                    request_model,
                    pricing_model,
                    effort,
                ],
            )?;
        } else {
            let (input_tokens, semantics) = incoming.stored_input_and_semantics();
            // Always format cost cleanly so no legacy scientific-notation text survives a move.
            let cost = incoming.cost_string();
            let avg_latency = incoming.avg_latency_ms();
            conn.execute(
                "INSERT INTO usage_daily_rollups (
                    date, app_type, provider_id, model, request_model, pricing_model,
                    request_count, success_count, input_tokens, output_tokens,
                    cache_read_tokens, cache_creation_tokens, input_token_semantics,
                    total_cost_usd, avg_latency_ms, reasoning_effort
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)",
                params![
                    date,
                    app_type,
                    to_provider,
                    to_model,
                    request_model,
                    pricing_model,
                    incoming.request_count,
                    incoming.success_count,
                    input_tokens,
                    incoming.output_tokens,
                    incoming.cache_read_tokens,
                    incoming.cache_creation_tokens,
                    semantics,
                    cost,
                    avg_latency,
                    effort,
                ],
            )?;
        }
    }

    Ok(moved)
}

/// The stored spellings of the provider id `?1` (lower-case), read from the
/// (provider_id, app_type) index so the outer filter can be an exact match.
const PROVIDER_SPELLINGS_SQL: &str =
    "SELECT DISTINCT provider_id FROM proxy_request_logs WHERE LOWER(provider_id) = ?1";

/// Session placeholders the provider backfills replace, by app, and whether that app's
/// backfill also reads the provider from a `provider/model` prefix.
const PLACEHOLDER_PROVIDERS: &[(&str, &str, bool)] = &[
    ("codex", "_codex_session", true),
    ("opencode", "_opencode_session", false),
    ("kimi", "_kimi_session", false),
    ("mcode", "_mcode_session", true),
];

fn provider_prefix_of(app_type: &str, model: &str) -> Option<String> {
    let (prefix, _) = if app_type == "mcode" {
        model.split_once('/')?
    } else {
        model.rsplit_once('/')?
    };
    let prefix = prefix.trim();
    (!prefix.is_empty() && !prefix.eq_ignore_ascii_case("unknown") && !prefix.starts_with('_'))
        .then(|| prefix.chars().take(128).collect())
}

impl Database {
    /// Reattribute the daily rollups (history older than the detail window) still filed
    /// under a session placeholder provider. The detail rows can be matched to their source
    /// logs one by one, the rollups cannot, so a rollup is only moved when its model maps to
    /// exactly one real provider: a `provider/model` prefix, or the single provider that the
    /// app's session rows of that model use (including `planned`, the request_id -> provider
    /// assignments of a dry run). Ambiguous models are left alone. Returns the rollup rows
    /// moved (or that would be moved, when `preview`).
    pub(crate) fn remap_placeholder_rollup_providers(
        &self,
        preview: bool,
        planned: &HashMap<String, String>,
    ) -> Result<(usize, SimulatedRollupProviders), AppError> {
        let mut conn = lock_conn!(self.conn);
        let tx = conn.transaction()?;
        let mut moved = 0usize;
        let mut simulated = SimulatedRollupProviders::new();
        for (app_type, placeholder, use_prefix) in PLACEHOLDER_PROVIDERS {
            let models: Vec<(String, i64)> = {
                let mut stmt = tx.prepare(
                    "SELECT model, COUNT(*) FROM usage_daily_rollups
                     WHERE app_type = ?1 AND provider_id = ?2 GROUP BY model",
                )?;
                let rows = stmt.query_map(params![app_type, placeholder], |row| {
                    Ok((row.get(0)?, row.get(1)?))
                })?;
                rows.collect::<Result<_, _>>()?
            };
            if models.is_empty() {
                continue;
            }
            let mut providers_by_model: HashMap<String, std::collections::BTreeSet<String>> =
                HashMap::new();
            {
                let mut stmt = tx.prepare(
                    "SELECT DISTINCT model, provider_id FROM proxy_request_logs
                     WHERE app_type = ?1 AND provider_id <> ?2
                       AND COALESCE(data_source, 'proxy') <> 'proxy'
                       AND TRIM(provider_id) <> '' AND SUBSTR(provider_id, 1, 1) <> '_'",
                )?;
                let rows = stmt.query_map(params![app_type, placeholder], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })?;
                for row in rows {
                    let (model, provider) = row?;
                    providers_by_model
                        .entry(model)
                        .or_default()
                        .insert(provider);
                }
            }
            if !planned.is_empty() {
                let mut stmt = tx.prepare(
                    "SELECT request_id, model FROM proxy_request_logs
                     WHERE app_type = ?1 AND provider_id = ?2",
                )?;
                let rows = stmt.query_map(params![app_type, placeholder], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })?;
                for row in rows {
                    let (request_id, model) = row?;
                    if let Some(provider) = planned.get(&request_id) {
                        providers_by_model
                            .entry(model)
                            .or_default()
                            .insert(provider.clone());
                    }
                }
            }
            for (model, count) in models {
                let target = use_prefix
                    .then(|| provider_prefix_of(app_type, &model))
                    .flatten()
                    .or_else(|| {
                        providers_by_model
                            .get(&model)
                            .filter(|set| set.len() == 1)
                            .and_then(|set| set.iter().next().cloned())
                    });
                let Some(target) = target else {
                    continue;
                };
                if preview {
                    moved += count.max(0) as usize;
                    simulated.insert(
                        ((*app_type).to_string(), (*placeholder).to_string(), model),
                        target,
                    );
                } else {
                    moved += move_rollup_rows(
                        &tx,
                        app_type,
                        placeholder,
                        &model,
                        &target,
                        &model,
                        false,
                    )?;
                }
            }
        }
        if !preview {
            tx.commit()?;
        }
        Ok((moved, simulated))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restored_cache_1h_tokens_keep_the_cost_on_a_full_recalculation() -> Result<(), AppError> {
        let db = Database::memory()?;
        {
            let conn = lock_conn!(db.conn);
            conn.execute_batch(
                "INSERT OR REPLACE INTO model_pricing VALUES ('test-claude', 'Test', '4', '20', '0.4', '5');
                 INSERT INTO proxy_request_logs (request_id, provider_id, app_type, model,
                    input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
                    input_cost_usd, output_cost_usd, cache_read_cost_usd, cache_creation_cost_usd,
                    total_cost_usd, cost_multiplier, latency_ms, status_code, created_at)
                 VALUES
                    ('all-1h', 'p', 'claude', 'test-claude', 1000, 100, 0, 100000, '0.004', '0.002', '0', '0.8', '0.403', '0.5', 0, 200, 1790000000),
                    ('mixed', 'p', 'claude', 'test-claude', 0, 0, 0, 100000, '0', '0', '0', '0.65', '0.325', '0.5', 0, 200, 1790000001),
                    ('standard', 'p', 'claude', 'test-claude', 0, 0, 0, 100000, '0', '0', '0', '0.5', '0.25', '0.5', 0, 200, 1790000002),
                    ('other-price', 'p', 'claude', 'test-claude', 0, 0, 0, 100000, '0', '0', '0', '2', '1', '0.5', 0, 200, 1790000003);
                 INSERT INTO usage_daily_rollups (date, app_type, provider_id, model, request_count,
                    input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, total_cost_usd)
                 VALUES ('2026-01-01', 'claude', 'p', 'test-claude', 9, 1000000, 100000, 1000000, 1000000, '7.2');",
            )?;
        }
        assert_eq!(db.restore_cache_1h_tokens()?, 3);
        let one_hour = |sql: &str| -> i64 {
            db.conn
                .lock()
                .unwrap()
                .query_row(sql, [], |r| r.get(0))
                .unwrap()
        };
        for (id, expected) in [
            ("all-1h", 100_000),
            ("mixed", 50_000),
            ("standard", 0),
            ("other-price", 0),
        ] {
            assert_eq!(
                one_hour(&format!(
                    "SELECT cache_creation_1h_tokens FROM proxy_request_logs WHERE request_id = '{id}'"
                )),
                expected,
                "{id}"
            );
        }
        assert_eq!(
            one_hour("SELECT cache_creation_1h_tokens FROM usage_daily_rollups"),
            1_000_000
        );
        // Only the row stored at another price is still recalculated.
        assert_eq!(db.recalculate_usage_costs(None, None, true, true)?, 1);
        assert_eq!(db.restore_cache_1h_tokens()?, 0, "runs once");
        Ok(())
    }
}
