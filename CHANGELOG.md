# Changelog

Release notes for each version. The release workflow publishes the section whose
heading matches the pushed tag, so add an entry under **Unreleased** as you work and
rename it to the new version (`## [x.y.z] - YYYY-MM-DD`) before tagging.

## Unreleased

## [0.1.57] - 2026-12-25

- Model prices: recalculating history with "include records that already have a cost" no longer lowers older Claude costs. Records from before the 1-hour share of cache writes was stored get it back from their saved cost, once, on the next start.

## [0.1.56] - 2026-12-25

- Model leaderboard: usage without a recorded reasoning effort is no longer added to the model's highest-scoring tier. It appears as "effort unknown" at the end of the chart table, in chart tooltips and in the model details. It counts toward usage shares but is not ranked.
- Usage history: the reasoning effort is now kept when records older than 30 days are combined into daily totals, on this device and in device sync. Effort filters and breakdowns include that history. Totals combined by earlier versions have no effort and stay unknown.

## [0.1.55] - 2026-12-23

- Model prices: the automatic models.dev sync updates prices it imported earlier and still leaves prices you set yourself alone. For models imported by older versions whose price has changed since, run one manual sync.
- Usage and top bar: switching app, device, range or plan no longer shows the previous selection's figures under the new label while the data loads.
- Usage: the model trend chart covers the whole range. Long ranges combine several days into one bar instead of dropping everything before the last 31 days.
- Overview: models that share a price entry show their reasoning-effort breakdown again.
- Token audit: history copied into a forked Claude session is counted once.
- Devices: a newly paired device is no longer unpaired when its first sync arrives before the other side has finished saving the pairing.
- Markets: all-time highs and lows are corrected after a stock split. During a CoinGecko outage, charts no longer switch to an unrelated coin with the same ticker.

## [0.1.54] - 2026-12-17

- The model leaderboard now defaults to all-time usage across synced devices. Hover over a usage line point or scatter point to see requests, tokens, and cost together. Token counts use compact K, M, and B units in charts and tables.

## [0.1.53] - 2026-12-17

- Model leaderboard: compare benchmark scores with requests, tokens, or cost across synced devices. Choose today, the last 7 or 30 days, or all time. Select a model to see its usage rank and share across matched models. The chart table lists both rankings and all three usage metrics.

## [0.1.52] - 2026-12-17

- Restored vendor colors and legends in the model leaderboard's bar and scatter charts. Green outlines, checkmarks, and rings still identify models used on this device or any synced device.

## [0.1.51] - 2026-12-17

- Model leaderboard charts now highlight models used on any synced device in green and show other models in gray when matches are available. Used bars have a separate green outline and a checkmark below the baseline.

## [0.1.50] - 2026-12-17

- Model leaderboard: green checks on bars and green rings on scatter plots highlight models used on this device or any synced device. The usage filter, model details, and comparisons now include synced history.

## [0.1.49] - 2026-12-06

- Model usage across five surfaces: added unified model analytics to AI Usage, Overview, Subscriptions, the Top Bar drawer, and the Tray panel, including four-part token breakdown (`input`, `output`, `cache write`, `cache read`), cache hit rate, stacked model share bars, reasoning-effort breakdown, and per-model usage trends.
- Insights — Token & Cost distribution pie charts: added interactive donut pie charts for Token distribution (by model, token mix, and app) and Cost distribution (by model, app, and project), with matching interactive SVG charts in exported HTML reports and breakdown tables in exported Markdown reports.
- All-time range in Insights and Overview: added an All Time (`全部时间`) option to Insights (both Panorama Insights and Token Audit) and Overview (page-level `今天` / `近 7 天` / `近 30 天` / `全部时间` switcher synced with the Model Usage panel, KPI cards, app cost ranking, and adaptive bucketed trend bars), with accurate 30-day run-rate projection and full-history trend anchoring.

## [0.1.48] - 2026-12-05

- Model leaderboard: each country flag now sits just above its bar instead of covering the top of it, so the whole bar shows its vendor color and its height is only the score. Flags have a fixed small size, centered over the bar.

## [0.1.47] - 2026-12-05

- Model leaderboard: bars and scatter points are colored by vendor again, with the vendor legend back under each chart (0.1.46 had colored them by country, so most bars looked the same). Country flags, codes and the country legend stay.

## [0.1.46] - 2026-12-05

- Model leaderboard: ranking bars and their legend now show the developer's country flag using bundled artwork. Bar height still represents the score, and flags sit above bars that are too short to hold them. Both scatter plots use the same country colors and show country codes on labeled points.

## [0.1.45] - 2026-12-05

- Model leaderboard: select multiple vendor countries or regions in one click per option and combine them with vendor filters. Model rows show the developer's country or region, with an Unknown option for unverified origins.

## [0.1.44] - 2026-12-05

- Model leaderboard shows every vendor in the loaded benchmark data, including vendors without a score in the selected category. Vendor filters wrap on narrow screens so every option is visible.

## [0.1.43] - 2026-12-04

- Overview: added per-model usage with the original model IDs, request counts, total tokens, estimated cost, and cost share. Switch between today and the last seven days, or between this device and all devices, and sort by requests, tokens, or estimated cost.

## [0.1.42] - 2026-12-04

- Security & crash hardening: enforced canonical root-containment and symlink checks before deleting Grok Build and Gemini session files, validated session IDs against shell/flag injection in resume commands, bounded zstd rollout decompression (512 MiB) and JSONL line reads (32 MiB), redacted sensitive pairing codes from activity log summaries, capped instant-range HTTP API queries to 366 days, and allowlisted external market quote/financial symbol encoders against URL/query injection.
- LAN multi-device sync & HTTP API: eliminated pre-authorization of reverse pairing tokens prior to peer handshake, switched API key/token checks to constant-time comparison, added per-IP auth-failure rate limiting and atomic revocation without wiping archived peer snapshots, serialized per-device syncs and server restarts (including graceful UDP discovery shutdown and port-rebind rollback), included process boot IDs in sync fingerprints, and fixed re-pair port overrides and optimistic settings races in the Device Manager UI.
- Usage accuracy, rollups & pricing: added `cache_creation_1h_tokens` storage and recalculation to preserve Claude 1h cache-write pricing, wrote `session_usage_dedup` tombstones during `rollup_and_prune` to prevent >30-day session double-counting, fixed Claude stream `message_delta` double-counting and same-tick incremental log skipping, stopped `$0` models from looping cost repairs or bumping epochs during checkpoints, and protected manual pricing overrides/deletions during automatic Models.dev sync.
- Token Audit, Insights & Trace: excluded output tokens from average context-per-turn calculations, guarded non-inspectable DB fallback rows, filtered Codex forked parent replay outputs and strict time windows, aligned cache-savings multipliers and subscription ROI calculations, fixed session trace turn totals/matching for large sessions, and added hourly chart labels and Markdown range-cost reporting.
- Markets, Subscriptions, Benchmarks, Usage Cycles & Top Bar: fixed Tencent A-share intraday volume lot scaling (`×100`), US Eastern DST offsets, OHLCV downsampling, SEC EDGAR `ifrs-full` fallback, flat RSI (`50`), single-candle bullish drawdown math, KDJ sub-chart bounds, background auto-refresh recovery, and dual-DOM sparkline tracking; fixed DST-safe weekly/custom-day cycles, expired/future subscription navigation, billing-week query storms, benchmark tier prefix collisions (`o3-mini` vs. `o3`), macOS identical dual-monitor matching, and coalesced Top Bar drag layout scheduling.

## [0.1.41] - 2026-12-03

- Insights — Token & Context Bloat Audit (`Token 审计`): added a strictly local, read-only auditor (inspired by `arkheiaai/agent-token-audit`, with MIT attribution) inside Insights to diagnose context bloat across Claude Code, Codex (`.jsonl` and `.jsonl.zst`), and Observatory's other local tools. Surfaces a 0–100 context health score with exact deduction breakdown, avg context per turn vs. a 100k baseline, immortal multi-day/oversized sessions with direct jump to the call-chain waterfall, `>= 10 KB` tool outputs attributed to tool names (including Codex `custom_tool_call` / `local_shell_call`), always-on instruction/board Markdown files across global and saved workspace scan directories, Codex automation and Claude auto-memory bloat, dynamic threshold checks, and copyable `CONTEXT-HYGIENE.md` rules (Chinese & English).
- Multi-device & Markets polish: hardened `readOnlyAfterSync` commit persistence and single-use pairing code consumption tracking (`pairCodeId` / `pairCodeUsedId`), surfaced CoinGecko 365-day chart coverage limits cleanly, and tightened copy and layout consistency across desktop and tray views.

## [0.1.40] - 2026-12-03

- Markets: added live cryptocurrency quotes, K-line candlestick charts, coin search, and a built-in 60-coin pool backed by Binance, CoinGecko, CoinPaprika, and Yahoo Finance fallbacks.
- Multi-device: separated peers into **Sync (同步)**, **Read-only (只读)**, and **Disabled (停用)** modes — read-only peers remain queryable from local snapshots (including archived or offline machines) while being skipped during automatic, manual, and multi-device syncs. Redesigned the Multi-device page with a local node hero card (inline rename, copyable LAN `IP:port`, live 5-minute pairing countdown with automatic consumption detection), grouped device lists with optimistic mode switches and inline confirmations, a unified Add/Re-pair modal with 6-box code input and optional post-sync read-only switch, visibility-gated polling, and tabbed sharing/API/inbound settings.
- Usage & desktop polish: standardized modal dialogs on native `<dialog>` behavior and kept usage statistics, cycle navigation, insights, tray, and top bar updates consistent across windows.

## [0.1.39] - 2026-12-01

- Instant updates across the app: the usage, insights and subscription pages, the overview, the tray panel and the macOS menu bar text now refresh within about a second of new usage being recorded, using the same signal as the top bar. Background checks drop from every 2 seconds to a 30-second fallback, so the app does less work while idle.
- Release builds: the macOS app can now be signed with a Developer ID and notarized automatically once the Apple signing secrets are configured; until then releases stay ad-hoc signed as before.

## [0.1.38] - 2026-12-01

- Top bar updates instantly: the desktop app now tells the bar as soon as new usage is recorded, so figures and the latest request refresh within about a second instead of on the next poll. Regular polling remains only as a fallback (every minute, every two minutes while auto-hidden), which also means less background work.
- Top bar details: the tool cost panel shows each tool's request and token counts, and a total line for cost, requests and tokens.
- Internal: the top bar component is split into a data hook, shared metric pieces, the details panel and one view per mode, so the three modes keep the same metrics and order.

## [0.1.37] - 2026-12-01

- Top bar quotas: the quota figure (and every figure in the cycle range) no longer blanks to "—" every 30 seconds. A cycle tied to one app now limits the cost breakdown, speed and latest request to that app as well, and an open bar reloads quotas as soon as cycles are saved.
- Top bar settings: a failed read retries and says so instead of showing defaults; a failed save rolls back with a notice; the settings dialog stays locked until the saved settings have loaded; modules a layout cannot show are explained and greyed out.
- Top bar layout: all three modes show metrics in one order with the same separators, device-scope label, quota style, notice placement and focus ring. The details button stays reachable on narrow screens, tool shares beyond the top four are grouped as 其他, and the device count includes only paired peers.
- Top bar keyboard use: the auto-hide strip and the notch head are buttons, Escape returns focus to the details button, and an auto-hidden bar tucks away again once focus leaves it.

## [0.1.36] - 2026-12-01

- Top bar: added hourly spend, a projected end-of-day cost for today's range, and the latest recorded tool and model with its activity time. Records dated in the future are excluded from recent activity.
- Top bar quotas: fixed-cycle usage switches at the configured reset time. Rolling plans show their window length and update as time advances.
- Top bar settings: rapid edits save in order, desktop windows save only the fields they edit, and changes to display scale or available work area reposition the bar.

## [0.1.35] - 2026-12-01

- Top bar auto-hide: a new **自动隐藏** setting tucks the bar into a thin strip where it sits (in notch mode on a notched screen, a black area that disappears into the notch). Resting the pointer on the strip slides the bar out; it tucks away about a second after the pointer leaves, and waits for an open details panel to close first.

## [0.1.34] - 2026-12-01

- Top bar on Windows: turning the bar on from the settings or the tray menu no longer hangs; the bar window is now created on a background thread (Windows deadlocks when a window is created inside a synchronous command or an event handler).
- Top bar notch mode: the gap for the camera notch stays centred whatever each side shows, with a small margin, so figures are no longer hidden behind the notch.
- Top bar position: new setups default to just below the menu bar, since docking at the screen top covers the system menu bar (fully in strip mode); the settings now say so. Saved settings are unchanged.

## [0.1.33] - 2026-12-01

- Windows & cross-platform effort backfill: normalized `ScanMemo` file-path keys via `Path::components` so mixed `/` and `\` separators map consistently to `fs::read_dir` paths on Windows, fixing the `codex_effort_scan_memo_retains_unchanged_files_across_thread_filters` check that blocked `v0.1.31` / `v0.1.32`.
- Includes all changes since `v0.1.30`: the Touch Bar / Dynamic Notch top usage bar (`top-bar`) with three live-switchable layouts, three materials, customizable modules, macOS menu bar summary text, multi-monitor placement, KVO-safe top-edge docking, and spring expand/collapse animations (`v0.1.32`), plus daily rollup Decimal merge fixes, legacy peer snapshot detection, LRU projection caching, intraday hour-bucket cache keys, pending-set `ScanMemo` hashing, and atomic model-pricing edits (`v0.1.31`).

## [0.1.32] - 2026-12-01

- Top Usage Bar (Touch Bar / Dynamic Notch): added an always-on-top, non-activating desktop usage bar (`top-bar`) with three live-switchable layouts in Settings — **Floating Touch Bar Capsule** (draggable horizontally), **Dynamic Notch Island** (auto-detects MacBook hardware notch width and height via `NSScreen`), and **Ultra-thin Top Strip** — plus three materials (**OLED Black**, **Dark Glass**, **Light Glass**), three information densities (**Compact / Standard / Full**), and smooth two-phase spring expand/collapse animations with unified bar-to-drawer width sync.
- Customizable modules & macOS menu bar text: choose any combination of live cost, normalized tokens, spectrum trend sparkline, per-tool stacked share bar, cache hit rate & request count, active quota cycle progress, output speed (`t/s`), and optional inline macOS menu bar summary text (`$xx.xx · x.xM`) alongside tray menu quick toggles.
- Multi-monitor & true top-edge docking: added **Display Placement** switching (**Primary Display**, **Follow Mouse Display**, **All Displays Simultaneously**, or **Specific Display** with live per-monitor notch/resolution detection and hot-plug sync) and **Top Docking Position** (**Flush at Screen Top** via KVO-safe macOS top-edge placement, or **Below Menu Bar**).

## [0.1.31] - 2026-12-01

- History repair & daily rollups: merging daily rollups now normalizes mixed input-token semantics and adds costs in fixed-point `Decimal` (avoiding SQLite float scientific notation and latency-sum overflow), and dry-run previews simulate placeholder rollup provider remaps so previewed rollup recalculations match execution.
- Multi-device sync & projection: peer detection now recognizes legacy `lan_usage_events` and `lan_usage_daily` tables while excluding the local device ID; projection and peer-base caches release locks during rebuilds and use LRU eviction so hot all-device bases stay cached.
- Caching & effort backfills: open-ended intraday queries now key the result cache by local hour and keep exact `00:00:00` queries on today; effort scan memos fingerprint the exact pending set rather than row counts, and Codex backfills retain unchanged files skipped by thread filters.
- Markets & Pricing: partial sparkline hits with a refused fetch preserve the stale cooldown on returned symbols and run cache updates outside React state updaters; renaming a model price or moving it across providers now replaces the previous entry atomically in one transaction.

## [0.1.30] - 2026-12-01

- Multi-device performance: the paired devices' synced usage is kept as a cached base, so a local write (every few seconds while a coding tool is in use) rebuilds the all-device view by copying that base and re-adding local records instead of parsing and importing every peer snapshot again; a peer sync replaces the base.
- Overview: the "today" cards leave the end time open, so polls with no new usage are answered from the engine's result cache instead of recomputing.

## [0.1.29] - 2026-11-30

- Markets: list sparklines whose request failed are retried as soon as the source back-off ends instead of staying blank for 5 minutes, symbols answered without points are retried after a minute, and the sparkline cache keeps at most 300 symbols (dropping off-screen ones first) so long scrolls through large pools no longer grow memory without limit.
- Startup: the device manager and the tray panel load on demand, shrinking the main window's startup bundle from about 328 KB to 256 KB.
- Overview: with no paired device holding a synced snapshot, the **全部设备今日费用** card reads the local database directly instead of rebuilding the multi-device projection (a full in-memory copy of local records) after every new write.

## [0.1.28] - 2026-11-30

- AI Usage: when a reasoning-level filter is active and the range includes history older than the detail window, a notice explains that those daily totals keep no level and are not counted.
- Insights: the cache-savings estimate now uses provider-specific prices first, matching how the stored costs were calculated.
- History repair speed: the Claude Code, Codex, and Pi effort backfills remember which log files they have already read in full and skip them while unchanged (rereading everything when more rows are missing a level than before), so repeated **修复历史数据** detection no longer rescans every log.
- Cost recalculation: provider-scoped recalculation and the reasoning-level filter now use their indexes, and updates reuse prepared statements.
- Maintenance: historical cost recalculation moved into its own module (`usage_costs.rs`), and UI tests cover history repair detection, provider price edits, and the reasoning-level notice.

## [0.1.27] - 2026-11-30

- History repair & cost recalculation: recalculating daily rollups (history older than 30 days) now keeps each provider's cost multiplier instead of resetting it to 1×; **回刷历史平台** also moves daily rollups off the `_codex_session` / `_opencode_session` / `_kimi_session` / `_mcode_session` placeholders when the model maps to exactly one real provider (shown as **30 天前日汇总** in the preview); the Antigravity/Gemini tier backfill renames daily rollups together with detail rows (merging into existing rows) so one model no longer appears under two names.
- Sync robustness: the one-time provider/effort backfills for Claude Code, Codex, OpenCode, Pi, Kimi Code, and MiniMax Code no longer fail the sync they run in (errors are logged and skipped), and Codex runs them after the regular import so new usage is not held back by the full log scan.
- Pricing: editing a price's provider or model ID now removes the row it was edited from (giving a global price a provider still adds a separate override), and saving over an existing price asks for confirmation first.
- Performance: the reasoning-level filter now uses the `reasoning_effort` index (levels from paired devices are normalized on import), and the **修复历史数据** dialog scans local logs once on open and on **重新检测** instead of on every option change and after each repair.
- Markets: a chart response without a symbol no longer crashes the page.

## [0.1.26] - 2026-11-30

- Model reasoning/effort tiers (`reasoning_effort`): added `proxy_request_logs.reasoning_effort` with safe SQLite auto-migration and backward-compatible LAN sync; extracted reasoning/thinking tiers across Claude Code (`perTurnEffort`/`effort`), Codex/GPT (`turn_context`/`thread_settings_applied`), OpenCode (`model.variant`), Pi (`thinking_level_change`), and Antigravity/Gemini (splitting tier-suffixed models such as `gemini-4-neon-xhigh` and `Gemini 3.8 Flash (High)` into base model ID + `reasoning_effort` while preserving raw `request_model` and pricing compatibility), backed by automatic first-sync backfill and one-click **补齐历史模型等级** in **修复历史** (`history_repair`).
- AI Usage & Benchmarks UI: added effort filtering (`全部等级`), log-row effort badges (fixing inline wrapping under app names), **模型 × 等级** stats grouping, a `推理等级` CSV column, and exact per-tier local usage correlation in Model Benchmarks (`matchLocalUsage` via `modelEfforts`).
- Interaction & UX polish: hardened modal busy-close and unsaved-edit guards, filter/date/pagination state handling, keyboard accessibility, mobile responsive layouts, and UI test coverage across Usage, Pricing, Subscriptions, Markets, Insights, and Benchmarks.

## [0.1.25] - 2026-11-29

- Insights: wait for the selected range before enabling export, keep report data and filters together while previewing, and return keyboard focus to the export button when the report closes.
- Markets: save consecutive stock-pool edits in order and show saving progress and errors.
- Usage and subscriptions: pause queries when the last selected device becomes unavailable, clear previous usage when switching subscription context, and report partial sync failures on the overview.

## [0.1.24] - 2026-11-29

- Benchmarks multi-select filtering: upgraded both creator (`厂商`) and reasoning/effort tier (`等级`) filters to additive multi-select with quick clear badges, allowing side-by-side filtering across multiple providers (e.g., OpenAI + Anthropic + DeepSeek) and multiple effort tiers (e.g., Max + Xhigh + High) simultaneously.
- Benchmarks multi-model comparison & chart sync: added row checkboxes across grouped family view, flat variant view, mobile cards, and the detail panel's sibling-tier table (plus `Cmd/Ctrl` click on tier chips, bars, and scatter dots), a selected-models bar with a **仅看已选** focus toggle that narrows charts and rankings to picked models, synchronized multi-selection highlights across the bar chart and price/speed Pareto scatter plots, and a side-by-side **多模型横向对比** panel highlighting row winners across all 9 benchmark dimensions, pricing, speed, latency, and local usage.

## [0.1.23] - 2026-11-29

- Provider extraction & one-click historical repair: extracted real cloud/platform `provider_id` across session scanners — OpenCode V1/V2 (`providerID`), Kimi Code (`/model/provider`), MiniMax Code (`provider/model` prefixes), and Codex (`model_provider` and model prefixes) — and added a one-click **修复历史数据** (`history_repair`) tool with live dry-run preview that backfills historical `provider_id` across all four scanners and recalculates historical costs (both `proxy_request_logs` and `usage_daily_rollups`) on any machine, automatically propagating fixes to paired LAN devices on next sync.
- Per-provider model pricing: added independent `(provider_id, model_id)` pricing (`provider_model_pricing`, persisted alongside global defaults in `model-pricing.json`) with two-tier cost resolution (provider-specific exact/prefix match first, falling back to global `model_pricing`), plus scoped historical cost recalculation (missing-only backfill for details & rollups, or full overwrite with preview).
- Usage, Pricing & Built-in Config Guide UI: added a **模型 × 平台** breakdown tab in AI Usage to compare the same model across platforms, upgraded Model Pricing with a provider column & filter, known-provider autocomplete, dual **按平台导入 / 全局导入** actions for `models.dev`, and one-click per-row historical recalculation, and added an in-app **配置说明** guide covering per-provider pricing setup, `provider_id` mapping, historical repair, and multi-device sync.

## [0.1.22] - 2026-11-28

- Android: added Tauri 2 Android (`arm64-v8a`) support and build script (`npm run android:build`), embedding the native Rust `observatory-usage-core` engine with platform-safe data storage, native Android `WindowInsets` edge-to-edge safe-area handling, and LAN cleartext support for companion sync.
- Mobile UI: added an adaptive mobile shell with 5-tab bottom navigation (`行情 / 用量 / 订阅 / 榜单 / 更多`), compact mobile-first Markets list & detail view with touch-scrubbed price and financial charts, full AI Usage time-range (`今天 / 昨天 / 近3天 / 近7天 / 近30天 / 全部 / 按周期 / 自定义`) & device/app/provider/model filters, and mobile card layouts for Subscriptions and Model Benchmarks.
- Multi-device sync: refactored device connection (`DeviceManager`) into a streamlined discovery-first workflow that auto-scans the LAN on open, supports inline 6-digit pairing right on discovered devices, auto-enables the local LAN listener during `lan_connect` and `lan_pair_code`, and tucks port/app-sharing/HTTP API controls into a collapsed Advanced Settings panel (hiding desktop-only options on Android).

## [0.1.21] - 2026-11-28

- Subscriptions & Quota: expanded supported currencies from 2 to 30 major ISO 4217 market currencies (USD, CNY, TWD, HKD, JPY, EUR, GBP, KRW, SGD, AUD, CAD, CHF, and more) with locale-aware `Intl.NumberFormat` formatting, zero-decimal integer display for JPY/KRW/VND/IDR, and frontend/backend currency-list sync tests.
- Markets: added All-Time High Market Cap (`历史最高市值`) and drawdown-from-peak display across the detail panel, watchlist table, heatmap tooltips, and expanded modal, combining observed historical peaks with ATH-price-scaled estimates and currency-safe snapshot fallback for Taiwan stocks.
- Markets financials: added an interactive multi-market financial statements chart (`财报`) supporting Annual/Quarterly views, `营收与利润` (with right-axis gross/net margin lines), `现金流`, `每股收益`, PE/PS/PB badges, and `近 5 期 / 近 10 期 / 全部` window switching, backed by concurrent long-history sources (SEC EDGAR up to 20 years for US, Eastmoney 15–20 years for CN/HK, FinMind 10–16+ years for TW) merged with Yahoo Finance and cached locally in SQLite (`markets_financials`).
- Markets charts: added smooth cursor-following floating tooltips with automatic edge flipping and clamping for both price charts (K-line, line, intraday, benchmark Alpha overlay, MA & MACD/RSI/KDJ indicators) and financial statement charts.

## [0.1.20] - 2026-11-26

- AI Usage: added standalone quota-cycle querying (`按周期查询`) tailored for AI Plans, with full support for adding, editing, saving, and deleting independent cycle profiles in local SQLite (`usage_cycles_v1`).
- AI Usage cycles support 4 reset rules: weekly fixed reset (weekday + exact local `HH:mm`), rolling windows (`5h` / `24h` / `7d` / custom hours), monthly anchor day (1–31 with month-end clamping), and custom day intervals, plus optional linked app filtering and reference quotas (USD / Token / requests).
- AI Usage cycle navigation includes previous/next cycle stepping, live reset countdown, elapsed-time vs usage pace progress & projection alerts, period-over-period KPI deltas, and a clickable 4-cycle history comparison (`usage_cycle_history`).

## [0.1.19] - 2026-11-25

- Markets: the CSI 300 pool is updated to the current constituents (62 stocks swapped), and `npm run universes:refresh` now writes only real changes, formatted.
- Markets list: the trend column loads intraday charts for the rows on screen, a few at a time, so big pools no longer show "—" for every stock.
- Browser UI tests now cover the benchmarks page without a key, editing and restoring a stock pool, and the heat map's complete-snapshot swap.

## [0.1.18] - 2026-11-25

- Markets: all-time highs and lows load gradually (a few stocks per round, stopping when the sources refuse) instead of a burst of ~600 history requests per pool, and the Tencent fallback respects its back-off; these requests are now logged in the Activity Log.
- Markets: Taiwan stocks missing a live quote during trading hours no longer show yesterday's close and change as today's; the TWSE daily summary only fills gaps outside the session.
- Markets: a pool or watchlist stops at 600 stocks (the per-request quote limit) instead of failing to load.
- Benchmarks: saving the API key, tier or a refreshed leaderboard no longer clears usage caches or makes paired devices re-sync.
- The data folder (`~/.observatory`) is now readable only by your account, since it holds the optional Artificial Analysis API key.

## [0.1.17] - 2026-11-24

- Markets: added All-Time High drawdown (`距历史高点`) and All-Time Low rebound (`距历史低点`) backed by a 7-day SQLite cache + live intraday breakout updates (`markets_extremes`), displayed with multi-column sorting in list view and switchable color modes (`今日涨跌` / `距历史高点` / `距历史低点`) + tooltip details in the heatmap.
- Markets charts: upgraded individual stock charts with extended timeframes (`6月` / `2年` / `5年` / `全部`), true OHLC candlesticks & volume bars, `MA5/10/20/60` moving averages, ATH/ATL/52W reference lines, live range stats (max drawdown, amplitude, avg volume), `MACD` / `RSI` / `KDJ` sub-indicators, normalized market-benchmark overlay (Alpha vs S&P 500 / CSI 300 / HSI / TWII), wheel zoom & drag pan, a wide expanded-chart modal, and 1:1 responsive full-width SVG rendering.

## [0.1.16] - 2026-11-24

- Benchmarks: added a new "模型榜单" (Model Benchmarks) page powered by Artificial Analysis API v2 (multi-page ingestion, local SQLite caching, outbound HTTP logging to Activity Log, masked API key storage, 9-dimension rankings, interactive Pareto frontier scatter charts for price & speed, full effort-tier family grouping & comparison for Max/Xhigh/High/Medium/Low variants, and side-by-side comparison against your local measured speed and spending).
- Markets: Taiwan pools (`TWSE 150`) now automatically fill pre-market / off-hours / MIS-gap quotes via a single cached TWSE OpenAPI `STOCK_DAY_ALL` request (with exact closing prices, change %, volume, and TWD turnover) and use larger MIS batches (50 per call, concurrency 2 with retry), preventing 140+ Taiwan stocks from blanking out before the 09:00 market open.
- Markets: stock pools (both built-in universes and custom pools) can now be edited directly — search and add companies into any sub-sector, remove companies, move a company between sectors, restore removed defaults, or create/rename/delete custom pools, with edits saved locally as deltas so future universe refreshes remain intact.
- Markets fullscreen: added the full sub-sector / market filter bar and pool editing controls inside fullscreen mode, measured real canvas height cleanly below the top bars, and made the corner K-line chart drawer easy to dismiss via a pinned top-right "关闭" button, clicking the selected tile again, switching pools/sectors, or pressing Esc.
- Markets pools: audited and corrected sector classifications across CSI 300 (95 stocks fixed, e.g. East Money moved to 银行与金融, Cambrian/Innolight/GigaDevice to 电子与半导体, telecom/software split into 通信与软件, solar/battery/power equipment unified into 新能源与电气), TWSE Top 150, and HKEX Core 105.

## [0.1.15] - 2026-11-24

- Markets: Tencent's batch quote service and its per-stock intraday service now back off independently. A blocked intraday service had paused the working batch service too, so every quote fell back to Yahoo and lost its market cap and traded value (shown as "—", with equal-sized heat-map tiles).
- Markets: small watchlists get market cap as well as traded value from one Tencent batch request when their prices come from Yahoo.
- Markets list: a stock without intraday points shows a labelled "—" in the trend column instead of a flat dashed line that looked like an unchanged price.

- Markets heat map: a stock without a market cap (Yahoo fallback quotes) no longer gets an oversized tile; it takes the median size, and the engine reuses its last known market cap scaled by price. AMD no longer outsizes NVIDIA.
- Markets heat map and list swap in a pool's quotes as one complete snapshot: the previous map stays (dimmed, with a progress bar) until every quote has arrived, the first load shows a shimmer instead of empty tiles, the new map fades in, and on refresh tiles glide to their new sizes and colors fade (off when the system asks for reduced motion).

- Markets heat map fits the window: it takes the height left below the controls (which stay on single rows in heat-map view), so every stock is visible without scrolling; fullscreen is unchanged.
- Markets: Tencent batch requests run two at a time and a refused batch is retried, so a firewall response (HTTP 501) no longer blanks whole sectors such as S&P 500 Financials.

## [0.1.14] - 2026-11-24

- Startup is lighter: pages other than the overview load on first visit (the startup bundle went from 1 MB to about 320 KB), and the ZCode icon is no longer bundled at 1024 px.
- Markets compares market cap and traded value across currencies with live daily exchange rates (ExchangeRate-API), falling back to built-in rates; small watchlists now show exact traded value for US stocks too.
- Markets copes with a blocked quote source: after a Tencent failure it pauses requests with a growing back-off and routes CN / HK quotes through Yahoo, and a failed quote shows the last good one marked "（缓存）" instead of an error.
- Activity Log records a repeated successful market poll once every 10 minutes per request (failures and recoveries always), instead of every few seconds.
- `npm run mac:install` no longer builds the signed update package, so local builds finish without the missing-key error.
- Release notes now live in `CHANGELOG.md` (the release takes the section matching its tag), and `npm run version:bump` turns the Unreleased notes into the new version's section.
- Faster releases: the check job is split into three parallel jobs, and a new workflow keeps Rust build caches warm on `main` so tag builds no longer compile everything from scratch.
- `npm run universes:refresh` checks the S&P 500 and CSI 300 pools against their current constituents and can apply the changes.
- Browser UI tests (`npm run test:ui`, Playwright in the installed Chrome) cover page navigation, time ranges, Markets pools and Activity Log filters.

## [0.1.13] - 2026-11-24

- Markets: new **中概股** pool of 53 US-listed Chinese companies in 9 sectors. Exact traded value (成交额) for A-shares, Hong Kong and US stocks in the detail panel, heat-map tooltip and "按成交额" sizing (Taiwan shows a "≈" estimate). Stocks with no trade for over 10 days are flagged as possibly suspended or delisted and left out of the up/down counts.
- AI usage: the model speed chart sorts by usage or speed, shows 8 models with "show all", and grays low-sample models.
- Multi-device: an unreachable device now says why (port not listening, timeout or firewall, unreachable network, dropped connection).
- The local database releases free space automatically (incremental vacuum, switched once on existing databases).
- Maintenance: large pages split into smaller modules, new tests for the heat map and report builder, zero clippy warnings, docs checked by Prettier, `npm run version:bump`, and release actions on checkout/setup-node v7.

## [0.1.12] - 2026-11-24

- Insights: the time range adds **今天** (today), **昨天** (yesterday) and **近 3 天** (last 3 days). Yesterday is a closed day compared against the day before.
- All preset time ranges (labels and day spans) are now defined in one table shared by the AI usage page, Insights and the tray panel, so they stay consistent. The AI usage dropdown uses the shorter "近 N 天" labels; previously saved selections still load.
- Insights counts records up to and including the last second of a closed range, matching the usage statistics.

## [0.1.11] - 2026-11-24

- AI usage: the time filter adds **昨天** (yesterday) and **最近 3 天** (last 3 days).
- Dropdowns now share one height and chevron in the macOS app (WebKit ignored the height of native selects), including the multi-device picker.
- Activity Log: successful market polls no longer flood the combined view (hidden with "hide routine"; the 接口请求 filter still lists them), and polls store short previews so the database no longer churns tens of MB.
- Insights: the change versus the previous period compares the same elapsed length instead of a partial period against a full one.
- Markets: watchlist saves no longer reset usage caches or make paired devices re-sync; quick successive edits are kept; duplicate spellings of a symbol all get batch quotes; US share classes survive search (BRK-B); quote requests are capped at 600 symbols.
- Agent trace skips local transcript lookups when only peer devices are selected; the tray quick panel is created at startup so it never opens blank.
- `npm run mac:install` no longer installs a stale bundle after a failed build.

## [0.1.10] - 2026-11-23

- Added outbound external API call logging (`api_out` / **接口请求**) to the Activity Log module, automatically capturing all market quote/chart/search calls (`qt.gtimg.cn`, `web.ifzq.gtimg.cn`, `smartbox.gtimg.cn`, `mis.twse.com.tw`, Yahoo Finance), `models.dev` pricing fetches, and `ipify` IP lookups.
- Recorded full sanitized request parameters, per-request upstream HTTP trace details (provider, method, full URL, HTTP status, response bytes, latency, errors), and formatted response payloads (lazy-loaded with bounded 500-entry retention).
- Enhanced the Activity Log UI with a dedicated **接口请求** filter, upstream HTTP breakdown table, and side-by-side scrollable Request Params & Response Body viewers with one-click copy.

## [0.1.9] - 2026-11-23

- Added a new **Markets (市场行情)** page with zero-API-key, zero-registration live multi-market quotes routed per market for maximum freshness: Tencent Finance real-time + batch quotes (1–3s lag with live market cap) for A-shares, Hong Kong, and US universes, official TWSE/TPEx MIS batch real-time (5s lag) for Taiwan equities, and Yahoo Finance v8 Chart (with US pre/post-market and multi-range intraday/historical charts).
- Added full-market Finviz-style Squarified Treemap heatmaps covering 1,058 live-verified global companies across five built-in sector-grouped universes: **S&P 500 (503)**, **CSI 300 (300)**, **TWSE Top 150**, **HKEX Core (105)**, and **Global AI Supply Chain (49)**, alongside a customizable personal watchlist with one-click starring and global symbol search.
- Added native **Fullscreen Heatmap** mode (`F` / `Esc`) with dynamic viewport-resolution layout, click-to-zoom sector headers, live market breadth counters, market-cap / turnover / move / equal weighting, in-pool filtering, and a floating corner live chart drawer.
- Fixed a flaky parallel Rust database test race by serializing `opening_an_old_database_folds_the_case_duplicate_pricing_rows`.

## [0.1.8] - 2026-11-23

- Fixed stale relative time ranges ("Today", "Last 7/14/30 days", "This month") across AI Usage, Insights, Overview, Tray Panel, and Subscriptions when leaving the app running past midnight or waking from sleep: added a zero-polling `useLocalDayKey` tracker that advances automatically at local midnight, on window focus/visibility restore, and on manual refresh.
- Fixed Insights queries and session trace modals freezing `endDate` at initial page mount time, so newly scanned requests are always included immediately on refresh.
- Updated README, product guide, and architecture documentation for Insights, Agent call-chain waterfalls, HTML reports, and v0.1.7+ optimizations.

## [0.1.7] - 2026-11-22

- Added Agent single-task call-chain waterfall (`session_trace`) inside Insights session drill-down: extracts hierarchical User Task → LLM → Tool/Subagent call trees with parallel tool union timing, LLM vs tool duration attribution, top tools breakdown, and TTFT segments for Antigravity, Claude Code, Codex, OpenCode, and Gemini CLI (with graceful DB turn waterfall fallback for other platforms and remote devices).
- Added project / repository cost ranking (`Project Cost`), searchable & sortable Sessions Explorer with cross-platform session title, project directory, git branch, and one-click resume command copy, plus Subscription ROI gauge and multi-device toggle in Insights.
- Added daily & monthly budget alerts (80% warning / 100% over-budget banners) and rich visual report preview & export supporting standalone offline HTML (with embedded interactive SVG charts, total token consumption breakdown, and hover tooltips) alongside Markdown.
- Added interactive hover tooltips across all report charts, Insights charts (30-day forecast curve, model stability dumbbell, token mix, status bar, project ranking, waterfall spans, context growth sparkline), AI usage trend chart, and network throughput chart.
- Added estimated latency & output speed backfill for DeepSeek Harness and Gemini CLI, wired proxy-shadow deduplication into Insights, and reduced idle background overhead (lazy tray WebView creation, cached 5s ticker checks, and visibility-gated frontend polling).

## [0.1.6] - 2026-11-21

- Fixed Insights cache savings calculation for tiered and dated model IDs (such as Antigravity `gemini-*-high`/`medium`) by reusing `find_model_pricing` resolution.
- Fixed 30-day cost forecast burn rate to anchor on each platform's effective active span (never diluted by unused days before first usage) and aligned period-over-period delta boundaries to whole local days.
- Auto-selected output speed stability dumbbell on platforms without TTFT (such as Antigravity).

## [0.1.5] - 2026-11-21

- Added the new Insights page with cache savings, 30-day cost forecast & budget tracking, 7x24 coding rhythm heatmap, session health scatter plot, model P50-P95 stability dumbbells, token mix stacked area, and status health breakdown.
- Added estimated latency & output speed for Antigravity tool-calling steps, with streaming low-memory transcript parsing and one-time backfill.
- Fixed macOS fullscreen close leaving an empty black Space; closing now exits fullscreen before hiding to the menu bar.
- Updated app ordering, set the macOS Utility app category, and reduced background CPU/SQLite overhead in the tray and scan loops.

## [0.1.4] - 2026-11-21

- Refreshed the dashboard and usage views with widget-style cards, updated charts, and a new app icon.
- Added model output speed and first-token latency to the usage view.
- Local scans read this device only. Scan feedback stays with the local or multi-device view that started it.
- The Windows tray icon follows the taskbar color mode. Secondary text is easier to read in light mode.

## [0.1.3] - 2026-11-19

- Sidebar redesign.

## [0.1.2] - 2026-11-13

- Pricing correctness and a working quick panel.

## [0.1.1] - 2026-11-10

- Use the English product name for the installer and app bundle.

## [0.1.0] - 2026-11-10

- Replace the updater public key with a new signing key.
