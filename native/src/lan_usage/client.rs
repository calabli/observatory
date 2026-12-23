//! Client: pulls the usage from the registered peer devices.

use super::{identity, storage, DeviceInfo, UsageExport};
use crate::database::Database;
use crate::error::AppError;
use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex};

/// Per-device async mutex serializing concurrent syncs so slower older exports cannot
/// overwrite newer snapshots or regress the persisted fingerprint.
static DEVICE_SYNC_LOCKS: LazyLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn device_sync_lock(device_id: &str) -> Arc<tokio::sync::Mutex<()>> {
    let mut map = DEVICE_SYNC_LOCKS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if map.len() > 256 {
        map.retain(|_, lock| Arc::strong_count(lock) > 1);
    }
    map.entry(device_id.to_string())
        .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
        .clone()
}

/// The HTTP client shared by all peer requests: it reuses the connection pool and saves the
/// repeated TCP handshake of every 300 second round. connect_timeout identifies unreachable
/// hosts quickly (on a LAN a refused connection is immediate anyway, the overall timeout is
/// only eaten up when a firewall silently drops packets); the overall timeout is raised --
/// the export of a peer with a big database plus the transfer can easily take much longer than
/// the old 20 seconds, and too short a timeout would keep that device from ever syncing.
static HTTP: LazyLock<reqwest::Client> = LazyLock::new(|| {
    reqwest::Client::builder()
        // LAN peers must never be forwarded through system/HTTP proxies.
        .no_proxy()
        // Do not follow redirects: the token travels in a custom header and reqwest strips only
        // standard headers such as Authorization/Cookie on a cross-origin redirect, so a custom
        // header would be carried to the new address.
        // The peer protocol never returns a 3xx, so any such response is treated as a failure.
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(std::time::Duration::from_secs(3))
        .timeout(std::time::Duration::from_secs(120))
        .build()
        .expect("LAN HTTP client 构建失败")
});

/// Upper bound for the response body of a usage export. A normal export of a big database is
/// tens of MB, so there is plenty of headroom; anything above that is treated as a rogue
/// peer (or a man in the middle), so that a single sync cannot eat up all the memory.
const MAX_EXPORT_BYTES: usize = 256 * 1024 * 1024;
/// Upper bound for the small responses (identity, pairing, fingerprint, scan status).
const MAX_SMALL_BYTES: usize = 1024 * 1024;

/// Why a request to a peer got no response, in words the user can act on, followed by
/// the underlying cause. reqwest's own message only says "error sending request", so the
/// I/O error is found by walking the source chain.
pub(crate) fn connect_failure(e: &reqwest::Error, host: &str, port: u16) -> String {
    use std::error::Error;
    use std::io::ErrorKind;
    let mut kind = None;
    let mut root = e.to_string();
    let mut source: Option<&dyn Error> = e.source();
    while let Some(err) = source {
        root = err.to_string();
        if let Some(io) = err.downcast_ref::<std::io::Error>() {
            kind.get_or_insert(io.kind());
        }
        source = err.source();
    }
    let hint = if e.is_timeout() || kind == Some(ErrorKind::TimedOut) {
        "连接超时：对方可能已休眠或断网，或被防火墙拦截（Windows 需在防火墙中允许观测台）"
            .to_string()
    } else {
        match kind {
            Some(ErrorKind::ConnectionRefused) => format!(
                "对方没有在端口 {port} 上响应：请确认对方已打开观测台并开启局域网共享，且端口没有改变"
            ),
            Some(ErrorKind::HostUnreachable | ErrorKind::NetworkUnreachable) => format!(
                "找不到 {host}：两台设备可能不在同一局域网，或对方的 IP 地址已变化"
            ),
            Some(ErrorKind::ConnectionReset | ErrorKind::ConnectionAborted) => {
                "连接被中断：可能是防火墙或代理拦截了请求".to_string()
            }
            _ => format!("无法连接 {host}:{port}"),
        }
    };
    format!("{hint}（{root}）")
}

/// Read the response body in chunks and abort as soon as the accumulated size exceeds
/// `limit`. Content-Length is checked first: a declared size above the limit is rejected right
/// away, and a missing or dishonest declaration is truncated while reading.
async fn read_limited(
    mut resp: reqwest::Response,
    limit: usize,
    url: &str,
) -> Result<Vec<u8>, AppError> {
    let too_large = || AppError::Message(format!("{url} 的响应超过 {} MB 上限", limit >> 20));
    if resp
        .content_length()
        .is_some_and(|length| length > limit as u64)
    {
        return Err(too_large());
    }
    // Cap initial pre-allocation so an untrusted Content-Length header cannot force a
    // 256 MB allocation before any payload bytes actually arrive.
    let mut body = Vec::with_capacity(
        resp.content_length()
            .map_or(0, |length| length.min(64 * 1024) as usize)
            .min(limit),
    );
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| AppError::Message(format!("读取 {url} 的响应失败: {e}")))?
    {
        if body.len() + chunk.len() > limit {
            return Err(too_large());
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

/// Read and parse a small JSON response (bounded by [`MAX_SMALL_BYTES`]).
async fn small_json<T: serde::de::DeserializeOwned>(
    resp: reqwest::Response,
    url: &str,
) -> Result<T, AppError> {
    let body = read_limited(resp, MAX_SMALL_BYTES, url).await?;
    serde_json::from_slice(&body)
        .map_err(|e| AppError::Message(format!("解析 {url} 的响应失败: {e}")))
}

/// Pull the usage export of a peer.
pub async fn fetch_export(
    host: &str,
    port: u16,
    own_id: &str,
    token: &str,
) -> Result<UsageExport, AppError> {
    fetch_export_sized(host, port, own_id, token)
        .await
        .map(|(export, _)| export)
}

/// Same as [`fetch_export`], but also returns the size of the response body in bytes (for the activity log).
async fn fetch_export_sized(
    host: &str,
    port: u16,
    own_id: &str,
    token: &str,
) -> Result<(UsageExport, usize), AppError> {
    let url = format!("http://{host}:{port}/api/lan/usage");
    let resp = HTTP
        .get(&url)
        .header("x-observatory-device", own_id)
        .header("x-observatory-token", token)
        .send()
        .await
        .map_err(|e| AppError::Message(connect_failure(&e, host, port)))?;
    if resp.status() == reqwest::StatusCode::FORBIDDEN {
        return Err(AppError::HttpStatus {
            status: 403,
            body: "对端已撤销授权，请重新配对".into(),
        });
    }
    if !resp.status().is_success() {
        return Err(AppError::Message(format!(
            "{url} 返回 HTTP {}",
            resp.status().as_u16()
        )));
    }
    // Parsing the whole export with serde costs seconds of CPU (a big database can be tens of MB):
    // buffer it into bytes and move the parsing to the blocking thread pool so that no tokio
    // worker is occupied.
    let body = read_limited(resp, MAX_EXPORT_BYTES, &url).await?;
    let size = body.len();
    tokio::task::spawn_blocking(move || {
        serde_json::from_slice::<UsageExport>(&body)
            .map(|export| (export, size))
            .map_err(|e| AppError::Message(format!("解析 {url} 的响应失败: {e}")))
    })
    .await
    .map_err(|e| AppError::Message(e.to_string()))?
}

pub async fn pair(
    host: &str,
    port: u16,
    own: &DeviceInfo,
    own_port: u16,
    code: &str,
    reverse_token: &str,
) -> Result<String, AppError> {
    let url = format!("http://{host}:{port}/api/lan/pair");
    let response = HTTP
        .post(url)
        .timeout(std::time::Duration::from_secs(10))
        .json(&serde_json::json!({"code":code,"deviceId":own.device_id,"deviceName":own.device_name,"port":own_port,"reverseToken":reverse_token}))
        .send()
        .await
        .map_err(|e| AppError::Message(connect_failure(&e, host, port)))?;
    if !response.status().is_success() {
        return Err(AppError::Message(
            if response.status() == reqwest::StatusCode::BAD_GATEWAY {
                "对端无法连接本机，请确认两台设备均开启局域网共享并检查防火墙"
            } else {
                "配对失败：请检查配对码或确认对方已升级"
            }
            .into(),
        ));
    }
    let value: serde_json::Value = small_json(response, "/api/lan/pair").await?;
    value
        .get("token")
        .and_then(|v| v.as_str())
        .filter(|v| v.len() == 64)
        .map(str::to_owned)
        .ok_or_else(|| AppError::Message("配对响应无效".into()))
}

pub async fn scan_request(
    db: &Arc<Database>,
    device_id: &str,
    key: &str,
    start: bool,
) -> Result<serde_json::Value, AppError> {
    let db_read = db.clone();
    let dev_id = device_id.to_string();
    let (host, port, token, own_id) =
        tokio::task::spawn_blocking(move || -> Result<(String, u16, String, String), AppError> {
            match storage::device_sync_state(&db_read, &dev_id)? {
                Some((true, true)) => {}
                Some((true, false)) => {
                    return Err(AppError::Message("设备当前为只读模式，不会参与同步".into()))
                }
                Some((false, _)) => {
                    return Err(AppError::Message("设备已停用，不会参与同步".into()))
                }
                None => return Err(AppError::Message("设备未登记".into())),
            }
            let (host, port) = storage::device_endpoint(&db_read, &dev_id)?
                .ok_or_else(|| AppError::Message("设备未登记".into()))?;
            let token = db_read
                .get_setting(&format!("lan_outgoing_token_v1:{dev_id}"))?
                .ok_or_else(|| AppError::Message("设备未配对".into()))?;
            let own_id = identity::device_id(&db_read)?;
            Ok((host, port, token, own_id))
        })
        .await
        .map_err(|e| AppError::Message(e.to_string()))??;
    let route = if start { "scan" } else { "scan-status" };
    let response = HTTP
        .post(format!("http://{host}:{port}/api/lan/{route}"))
        .timeout(std::time::Duration::from_secs(10))
        .header("x-observatory-device", own_id)
        .header("x-observatory-token", &token)
        .json(&serde_json::json!({"key":key}))
        .send()
        .await
        .map_err(|e| AppError::Message(connect_failure(&e, &host, port)))?;
    if response.status() == reqwest::StatusCode::FORBIDDEN {
        let db_clear = db.clone();
        let dev_id = device_id.to_string();
        let token_clone = token.clone();
        tokio::task::spawn_blocking(move || clear_revoked_token(&db_clear, &dev_id, &token_clone))
            .await
            .map_err(|e| AppError::Message(e.to_string()))??;
        return Err(AppError::Message("对端已撤销授权，请重新配对".into()));
    }
    if !response.status().is_success() {
        return Err(AppError::Message(format!(
            "设备未配对、任务不存在或版本不支持 (HTTP {})",
            response.status()
        )));
    }
    small_json(response, &format!("/api/lan/{route}")).await
}

pub async fn revoke_remote(db: &Arc<Database>, device_id: &str) -> Result<(), AppError> {
    let db_read = db.clone();
    let dev_id = device_id.to_string();
    let (host, port, token, own_id) =
        tokio::task::spawn_blocking(move || -> Result<(String, u16, String, String), AppError> {
            let (host, port) = storage::device_endpoint(&db_read, &dev_id)?
                .ok_or_else(|| AppError::Message("设备未登记".into()))?;
            let token = db_read
                .get_setting(&format!("lan_outgoing_token_v1:{dev_id}"))?
                .ok_or_else(|| AppError::Message("设备未配对".into()))?;
            let own_id = identity::device_id(&db_read)?;
            Ok((host, port, token, own_id))
        })
        .await
        .map_err(|e| AppError::Message(e.to_string()))??;
    let response = HTTP
        .post(format!("http://{host}:{port}/api/lan/revoke"))
        .timeout(std::time::Duration::from_secs(5))
        .header("x-observatory-device", own_id)
        .header("x-observatory-token", token)
        .send()
        .await
        .map_err(|e| AppError::Message(e.to_string()))?;
    if !response.status().is_success() {
        return Err(AppError::Message("对端未确认撤销".into()));
    }
    Ok(())
}

/// Read the identity information of a peer.
pub async fn fetch_info(host: &str, port: u16) -> Result<DeviceInfo, AppError> {
    let url = format!("http://{host}:{port}/api/lan/info");
    let resp = HTTP
        .get(&url)
        .timeout(std::time::Duration::from_secs(10))
        .send()
        .await
        .map_err(|e| AppError::Message(connect_failure(&e, host, port)))?;
    if !resp.status().is_success() {
        return Err(AppError::Message(format!(
            "{url} 返回 HTTP {}",
            resp.status().as_u16()
        )));
    }
    small_json(resp, &url).await
}

/// Sync one registered device: pull -> store -> update the sync state.
///
/// Every round first asks for the peer's write epoch fingerprint
/// (`/api/lan/usage/fingerprint`): if the content did not change the whole download and
/// import round is skipped -- in the vast majority of rounds the peer has no new data and the
/// fingerprint request is only a few hundred bytes. When the peer runs an older version the
/// request answers with 404, which is treated as "not supported" and the full pull happens as
/// usual.
pub async fn sync_device(db: &Arc<Database>, device_id: &str) -> Result<usize, AppError> {
    let device_lock = device_sync_lock(device_id);
    let _device_guard = device_lock.lock().await;
    let started = std::time::Instant::now();
    let mut trace = SyncTrace::default();
    let result = sync_device_inner(db, device_id, &mut trace).await;
    // Record one activity per sync: skipped (fingerprint identical), downloaded and written, or the reason for the failure.
    let duration_ms = started.elapsed().as_millis() as i64;
    let status = match &result {
        Ok(_) if trace.skipped => "skipped",
        Ok(_) => "ok",
        Err(_) => "error",
    };
    let mut summary = serde_json::json!({
        "deviceId": device_id,
        "host": trace.host,
        "port": trace.port,
        "skipped": trace.skipped,
        "downloadedBytes": trace.downloaded_bytes,
        "events": trace.events,
        "daily": trace.daily,
    });
    match &result {
        Ok(written) => summary["writtenRows"] = serde_json::json!(written),
        Err(error) => summary["error"] = serde_json::json!(error.to_string()),
    }
    let log_db = db.clone();
    let log_id = device_id.to_string();
    tokio::task::spawn_blocking(move || {
        let name = storage::device_label(&log_db, &log_id);
        summary["deviceName"] = serde_json::json!(name);
        crate::activity::record(
            &log_db,
            crate::activity::Event {
                kind: "sync",
                title: format!("同步设备 {name}"),
                status,
                duration_ms: Some(duration_ms),
                summary,
                detail: None,
            },
        );
    });
    result
}

/// The record of one sync round, used by the activity log.
#[derive(Default)]
struct SyncTrace {
    host: Option<String>,
    port: Option<u16>,
    /// The peer content fingerprint is identical to last time, skip the download for the whole round.
    skipped: bool,
    downloaded_bytes: Option<usize>,
    events: Option<usize>,
    daily: Option<usize>,
}

async fn sync_device_inner(
    db: &Arc<Database>,
    device_id: &str,
    trace: &mut SyncTrace,
) -> Result<usize, AppError> {
    struct SyncPreload {
        host: String,
        port: u16,
        token: String,
        own_id: String,
        last_fingerprint: Option<String>,
        awaits_read_only: bool,
    }
    let db_read = db.clone();
    let dev_id = device_id.to_string();
    let preload = tokio::task::spawn_blocking(move || -> Result<SyncPreload, AppError> {
        match storage::device_sync_state(&db_read, &dev_id)? {
            Some((true, true)) => {}
            Some((true, false)) => {
                return Err(AppError::Message("设备当前为只读模式，不会参与同步".into()));
            }
            Some((false, _)) => {
                return Err(AppError::Message("设备已停用，不会参与同步".into()));
            }
            None => {
                let _ = storage::record_sync_result(&db_read, &dev_id, 0, Some("设备未登记"));
                return Err(AppError::Message("设备未登记".to_string()));
            }
        }
        let (host, port) = match storage::device_endpoint(&db_read, &dev_id)? {
            Some(v) => v,
            None => {
                let _ = storage::record_sync_result(&db_read, &dev_id, 0, Some("设备未登记"));
                return Err(AppError::Message("设备未登记".to_string()));
            }
        };
        let token = db_read
            .get_setting(&format!("lan_outgoing_token_v1:{dev_id}"))?
            .ok_or_else(|| AppError::Message("设备未配对，请重新连接".into()))?;
        let own_id = identity::device_id(&db_read)?;
        let last_fingerprint = db_read.get_setting(&format!("lan_last_snapshot_epoch:{dev_id}"))?;
        let awaits_read_only = storage::awaits_read_only_sync(&db_read, &dev_id)?;
        Ok(SyncPreload {
            host,
            port,
            token,
            own_id,
            last_fingerprint,
            awaits_read_only,
        })
    })
    .await
    .map_err(|e| AppError::Message(e.to_string()))??;

    let SyncPreload {
        host,
        port,
        token,
        own_id,
        last_fingerprint,
        awaits_read_only,
    } = preload;

    trace.host = Some(host.clone());
    trace.port = Some(port);
    let peer_fingerprint = fetch_peer_fingerprint(&host, port, &own_id, &token).await;
    if let Some(ref fp) = peer_fingerprint {
        if last_fingerprint.as_deref() == Some(fp.as_str()) && !awaits_read_only {
            // Clear any prior transient error and refresh last_seen_at/last_sync_at on a
            // confirmed healthy fingerprint check.
            let blocking_db = db.clone();
            let blocking_device = device_id.to_string();
            let _ = tokio::task::spawn_blocking(move || {
                storage::record_sync_result(&blocking_db, &blocking_device, 0, None)
            })
            .await;
            trace.skipped = true;
            return Ok(0);
        }
    }
    match fetch_export_sized(&host, port, &own_id, &token).await {
        Ok((export, size)) => {
            trace.downloaded_bytes = Some(size);
            trace.events = Some(export.events.len());
            trace.daily = Some(export.daily.len());
            // The parsing is done, but the remaining validation, deep copy, serialization and the large
            // transaction are still heavy work: move them to the blocking thread pool together with the
            // database handle.
            let blocking_db = db.clone();
            let blocking_device = device_id.to_string();
            let outcome = tokio::task::spawn_blocking(move || -> Result<usize, AppError> {
                // The device_id of the peer is the authoritative one: it prevents somebody from pointing the
                // URL at another machine and mixing the data into the wrong device.
                if export.device.device_id != blocking_device {
                    let error = "设备身份不匹配，请重新连接设备";
                    storage::record_sync_result(&blocking_db, &blocking_device, 0, Some(error))?;
                    return Err(AppError::Message(error.to_string()));
                }
                let written = storage::store_authorized_export(&blocking_db, &export, &token)?;
                storage::record_sync_result(&blocking_db, &blocking_device, written as i64, None)?;
                // Remember the fingerprint that belongs to the content of this round: when the content was
                // written to between the download and the store, the peer epoch keeps advancing, so the next
                // round sees a different fingerprint, pulls again automatically and never skips by mistake.
                if let Some(fp) = peer_fingerprint {
                    blocking_db.set_setting_quietly(
                        &format!("lan_last_snapshot_epoch:{blocking_device}"),
                        &fp,
                    )?;
                }
                Ok(written)
            })
            .await
            .map_err(|e| AppError::Message(e.to_string()))?;
            outcome
        }
        Err(e) => {
            let err_text = e.to_string();
            let is_forbidden = matches!(e, AppError::HttpStatus { status: 403, .. });
            let blocking_db = db.clone();
            let blocking_device = device_id.to_string();
            let token_clone = token.clone();
            let _ = tokio::task::spawn_blocking(move || {
                if is_forbidden {
                    let _ = clear_revoked_token(&blocking_db, &blocking_device, &token_clone);
                }
                let _ =
                    storage::record_sync_result(&blocking_db, &blocking_device, 0, Some(&err_text));
            })
            .await;
            Err(e)
        }
    }
}

/// Query the peer's write epoch fingerprint; returns None when the peer does not support it
/// (404 on older versions) or the request fails, and the caller falls back to a full pull.
///
/// Modern servers include a per-process `boot` identifier alongside `epoch`, so restarting a peer
/// (which resets its in-memory `export_epoch` back to 0) produces a distinct fingerprint and never
/// triggers a false skip. Older servers that omit `boot` return `None` when `epoch == 0` so a
/// post-restart peer is always pulled at least once.
async fn fetch_peer_fingerprint(
    host: &str,
    port: u16,
    own_id: &str,
    token: &str,
) -> Option<String> {
    let url = format!("http://{host}:{port}/api/lan/usage/fingerprint");
    let resp = HTTP
        .get(&url)
        .timeout(std::time::Duration::from_secs(10))
        .header("x-observatory-device", own_id)
        .header("x-observatory-token", token)
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let value: serde_json::Value = small_json(resp, &url).await.ok()?;
    let epoch = value.get("epoch").and_then(|v| v.as_u64())?;
    match value
        .get("boot")
        .and_then(|v| v.as_str())
        .filter(|b| !b.is_empty())
    {
        Some(boot) => Some(format!("{boot}:{epoch}")),
        None if epoch > 0 => Some(epoch.to_string()),
        None => None,
    }
}

/// How long after answering a pairing request a 403 from the initiator is not a revocation.
const PAIRING_GRACE: std::time::Duration = std::time::Duration::from_secs(120);

static RECENT_PAIRINGS: LazyLock<Mutex<HashMap<String, std::time::Instant>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// The initiator stores our grant only after it received the pairing response, and its database
/// may be busy with an import. Until then it answers 403 although nothing was revoked.
pub(crate) fn note_accepted_pairing(device_id: &str) {
    let mut recent = RECENT_PAIRINGS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    recent.retain(|_, at| at.elapsed() < PAIRING_GRACE);
    recent.insert(device_id.to_string(), std::time::Instant::now());
}

fn in_pairing_grace(device_id: &str) -> bool {
    RECENT_PAIRINGS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .get(device_id)
        .is_some_and(|at| at.elapsed() < PAIRING_GRACE)
}

/// First pull after answering a pairing request: retries while the initiator still answers 403.
pub(crate) async fn sync_after_pairing(db: &Arc<Database>, device_id: &str) {
    let mut delay = std::time::Duration::from_millis(600);
    loop {
        tokio::time::sleep(delay).await;
        match sync_device(db, device_id).await {
            Err(AppError::HttpStatus { status: 403, .. }) if in_pairing_grace(device_id) => {
                delay = (delay * 2).min(std::time::Duration::from_secs(20));
            }
            _ => return,
        }
    }
}

fn clear_revoked_token(db: &Database, device_id: &str, token: &str) -> Result<(), AppError> {
    if in_pairing_grace(device_id) {
        return Ok(());
    }
    let conn = crate::database::lock_conn!(db.conn);
    conn.execute(
        "DELETE FROM settings WHERE key = ?1 AND value = ?2",
        rusqlite::params![format!("lan_outgoing_token_v1:{device_id}"), token],
    )?;
    Ok(())
}

/// Sync every enabled, paired sync-mode device (skipping read-only, disabled, unpaired, and local devices).
pub async fn sync_all(db: &Arc<Database>) -> Vec<(String, Result<usize, String>)> {
    let db_read = db.clone();
    let (devices, own_id) = match tokio::task::spawn_blocking(move || {
        let devices = storage::list_devices(&db_read)?;
        let own_id = identity::device_id(&db_read).unwrap_or_default();
        Ok::<_, AppError>((devices, own_id))
    })
    .await
    {
        Ok(Ok(pair)) => pair,
        Ok(Err(e)) => return vec![(String::new(), Err(e.to_string()))],
        Err(e) => return vec![(String::new(), Err(e.to_string()))],
    };
    let mut out = Vec::new();
    for device in devices {
        if !device.enabled || !device.sync_enabled || !device.paired {
            continue;
        }
        // Skip ourselves
        if device.device_id == own_id {
            continue;
        }
        let result = match sync_device(db, &device.device_id).await {
            Ok(n) => Ok(n),
            Err(e) => Err(e.to_string()),
        };
        out.push((device.device_id.clone(), result));
    }
    out
}

#[cfg(test)]
mod pairing_grace_tests {
    use super::*;

    #[test]
    fn a_403_right_after_pairing_keeps_the_token() {
        let db = Database::memory().unwrap();
        let stored = |peer: &str| {
            db.get_setting(&format!("lan_outgoing_token_v1:{peer}"))
                .unwrap()
        };
        for peer in ["grace-new-peer", "grace-old-peer"] {
            db.set_setting(&format!("lan_outgoing_token_v1:{peer}"), "token")
                .unwrap();
        }
        note_accepted_pairing("grace-new-peer");
        clear_revoked_token(&db, "grace-new-peer", "token").unwrap();
        clear_revoked_token(&db, "grace-old-peer", "token").unwrap();
        assert_eq!(stored("grace-new-peer").as_deref(), Some("token"));
        assert_eq!(stored("grace-old-peer"), None);
    }
}

#[cfg(test)]
mod connect_failure_tests {
    use super::*;

    #[tokio::test]
    async fn a_closed_port_is_explained() {
        // Bind and release a port so nothing is listening on it.
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let err = fetch_info("127.0.0.1", port).await.unwrap_err().to_string();
        assert!(err.contains(&format!("端口 {port}")), "{err}");
        assert!(err.contains("局域网共享"), "{err}");
    }
}
