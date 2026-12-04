//! Simple one-use pairing codes for trusted LANs. This is not an encrypted protocol.
use crate::{
    database::{lock_conn, Database},
    error::AppError,
};
use rusqlite::{params, OptionalExtension};
use sha2::{Digest, Sha256};

const CODE_KEY: &str = "lan_pairing_code_v1";
const USED_CODE_ID_KEY: &str = "lan_used_pairing_code_id";

/// Generate a new one-use code, valid for five minutes. Calling this replaces
/// the previous code; the UI must ask the user to share it deliberately.
pub fn generate(db: &Database) -> Result<(String, i64), AppError> {
    let (code, expiry, _) = generate_tracked(db)?;
    Ok((code, expiry))
}

pub(crate) fn generate_tracked(db: &Database) -> Result<(String, i64, String), AppError> {
    let random = uuid::Uuid::new_v4();
    let number = u32::from_be_bytes(random.as_bytes()[..4].try_into().unwrap()) % 1_000_000;
    let code = format!("{number:06}");
    let expiry = chrono::Utc::now().timestamp() + 300;
    // The public status ID must not reveal any of the code's entropy.
    let id = uuid::Uuid::new_v4().to_string();
    db.set_setting(CODE_KEY, &format!("{code}:{expiry}:0:{id}"))?;
    Ok((code, expiry, id))
}

pub(crate) struct PairCodeStatus {
    pub id: Option<String>,
    pub expires_at: Option<i64>,
    pub used_id: Option<String>,
}

pub(crate) fn code_status(db: &Database) -> Result<PairCodeStatus, AppError> {
    db.with_read_connection(|conn| {
        let raw: Option<String> = conn
            .query_row("SELECT value FROM settings WHERE key=?1", [CODE_KEY], |r| {
                r.get(0)
            })
            .optional()?;
        let parts: Vec<_> = raw.as_deref().unwrap_or_default().split(':').collect();
        let expires = parts
            .get(1)
            .and_then(|v| v.parse::<i64>().ok())
            .unwrap_or(0);
        let attempts = parts
            .get(2)
            .and_then(|v| v.parse::<u32>().ok())
            .unwrap_or(5);
        let used_id = conn
            .query_row(
                "SELECT value FROM settings WHERE key=?1",
                [USED_CODE_ID_KEY],
                |r| r.get(0),
            )
            .optional()?;
        Ok(PairCodeStatus {
            id: parts
                .get(3)
                .filter(|id| !id.is_empty())
                .map(|id| id.to_string()),
            expires_at: (expires > chrono::Utc::now().timestamp() && attempts < 5)
                .then_some(expires),
            used_id,
        })
    })
}

pub(crate) fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    std::hint::black_box(diff) == 0
}

pub(crate) fn has_active_code(db: &Database) -> bool {
    code_status(db)
        .map(|status| status.expires_at.is_some())
        .unwrap_or(false)
}

fn digest(token: &str) -> String {
    format!("{:x}", Sha256::digest(token.as_bytes()))
}

pub fn new_token() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}

pub fn store_grant(db: &Database, peer: &str, token: &str) -> Result<(), AppError> {
    db.set_setting(&format!("lan_grant_v1:{peer}"), &digest(token))
}

pub fn restore_grant(
    db: &Database,
    peer: &str,
    token: &str,
    old: Option<&str>,
) -> Result<(), AppError> {
    let conn = lock_conn!(db.conn);
    let key = format!("lan_grant_v1:{peer}");
    match old {
        Some(value) => {
            conn.execute(
                "UPDATE settings SET value=?3 WHERE key=?1 AND value=?2",
                params![key, digest(token), value],
            )?;
        }
        None => {
            conn.execute(
                "DELETE FROM settings WHERE key=?1 AND value=?2",
                params![key, digest(token)],
            )?;
        }
    }
    Ok(())
}

/// A correct code grants a single remote device access. Code consumption and
/// credential creation are atomic and concurrent reuse cannot succeed.
pub fn accept(db: &Database, code: &str, peer: &str) -> Result<String, AppError> {
    accept_inner(db, code, peer, None)
}

pub fn accept_bidirectional(
    db: &Database,
    code: &str,
    peer: &str,
    name: &str,
    host: &str,
    port: u16,
    reverse_token: &str,
) -> Result<String, AppError> {
    if name.is_empty()
        || name.len() > 256
        || port == 0
        || reverse_token.len() != 64
        || !reverse_token.bytes().all(|v| v.is_ascii_hexdigit())
    {
        return Err(AppError::InvalidInput("对方设备信息无效".into()));
    }
    accept_inner(db, code, peer, Some((name, host, port, reverse_token)))
}

fn accept_inner(
    db: &Database,
    code: &str,
    peer: &str,
    reverse: Option<(&str, &str, u16, &str)>,
) -> Result<String, AppError> {
    if peer.is_empty()
        || peer.len() > 128
        || code.len() != 6
        || !code.bytes().all(|c| c.is_ascii_digit())
    {
        return Err(AppError::InvalidInput("配对码无效".into()));
    }
    let mut conn = lock_conn!(db.conn);
    let tx = conn.transaction()?;
    let own_id: Option<String> = tx
        .query_row(
            "SELECT value FROM settings WHERE key = 'lan_device_id'",
            [],
            |r| r.get(0),
        )
        .optional()?;
    if own_id.as_deref().map(str::trim) == Some(peer) {
        return Err(AppError::InvalidInput("不能与本机配对".into()));
    }
    let raw: Option<String> = tx
        .query_row("SELECT value FROM settings WHERE key=?1", [CODE_KEY], |r| {
            r.get(0)
        })
        .optional()?;
    let Some(raw) = raw else {
        return Err(AppError::InvalidInput("配对码无效或已过期".into()));
    };
    let parts: Vec<_> = raw.split(':').collect();
    let expires = parts
        .get(1)
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(0);
    let attempts = parts
        .get(2)
        .and_then(|v| v.parse::<u32>().ok())
        .unwrap_or(5);
    if expires <= chrono::Utc::now().timestamp() || attempts >= 5 {
        return Err(AppError::InvalidInput("配对码无效或已过期".into()));
    }
    let id = parts.get(3).copied().filter(|id| !id.is_empty());
    let expected_code = parts.first().copied().unwrap_or_default();
    if !constant_time_eq(expected_code.as_bytes(), code.as_bytes()) {
        tx.execute(
            "UPDATE settings SET value=?2 WHERE key=?1",
            params![
                CODE_KEY,
                format!(
                    "{}:{expires}:{}:{}",
                    parts[0],
                    attempts + 1,
                    id.unwrap_or_default()
                )
            ],
        )?;
        tx.commit()?;
        return Err(AppError::InvalidInput("配对码无效或已过期".into()));
    }
    let token = new_token();
    tx.execute("DELETE FROM settings WHERE key=?1", [CODE_KEY])?;
    if let Some(id) = id {
        tx.execute(
            "INSERT OR REPLACE INTO settings(key, value) VALUES (?1, ?2)",
            params![USED_CODE_ID_KEY, id],
        )?;
    }
    tx.execute("INSERT INTO settings(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value", params![format!("lan_grant_v1:{peer}"), digest(&token)])?;
    if let Some((name, host, port, reverse_token)) = reverse {
        let now = chrono::Utc::now().timestamp();
        tx.execute("INSERT INTO lan_devices (device_id,device_name,host,port,enabled,auto_sync,last_seen_at,created_at) VALUES (?1,?2,?3,?4,1,1,?5,?5) ON CONFLICT(device_id) DO UPDATE SET device_name=excluded.device_name,host=excluded.host,port=excluded.port,enabled=1,auto_sync=1,last_error=NULL,last_seen_at=excluded.last_seen_at", params![peer,name,host,port,now])?;
        tx.execute("INSERT INTO settings(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value", params![format!("lan_outgoing_token_v1:{peer}"), reverse_token])?;
        tx.execute(
            "DELETE FROM settings WHERE key IN (?1, ?2)",
            params![
                format!("lan_last_snapshot_epoch:{peer}"),
                format!("lan_read_only_after_sync:{peer}"),
            ],
        )?;
    }
    tx.commit()?;
    Ok(token)
}

pub fn authorized(db: &Database, peer: &str, token: &str) -> Result<bool, AppError> {
    if peer.is_empty() || peer.len() > 128 || token.len() != 64 {
        return Ok(false);
    }
    let expected = digest(token);
    Ok(db
        .get_setting(&format!("lan_grant_v1:{peer}"))?
        .is_some_and(|saved| constant_time_eq(saved.as_bytes(), expected.as_bytes())))
}

pub fn revoke(db: &Database, peer: &str) -> Result<(), AppError> {
    db.delete_setting(&format!("lan_grant_v1:{peer}"))
}

/// Atomically revoke both incoming and outgoing pairing credentials for `peer`
/// without deleting locally cached snapshots or the `lan_devices` record.
pub(crate) fn revoke_both_atomic(db: &Database, peer: &str) -> Result<(), AppError> {
    let mut conn = lock_conn!(db.conn);
    let tx = conn.transaction()?;
    tx.execute(
        "DELETE FROM settings WHERE key IN (?1, ?2)",
        params![
            format!("lan_grant_v1:{peer}"),
            format!("lan_outgoing_token_v1:{peer}"),
        ],
    )?;
    tx.commit()?;
    Ok(())
}

pub fn incoming(db: &Database) -> Result<Vec<String>, AppError> {
    let conn = lock_conn!(db.conn);
    let mut stmt = conn.prepare("SELECT substr(key, 14) FROM settings WHERE substr(key, 1, 13) = 'lan_grant_v1:' ORDER BY key")?;
    let rows = stmt.query_map([], |r| r.get(0))?;
    let mut result = Vec::new();
    for row in rows {
        result.push(row?);
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_distinguishes_a_used_code_from_an_exhausted_code() {
        let db = Database::memory().unwrap();
        assert_eq!(code_status(&db).unwrap().expires_at, None);
        let (code, expiry, id) = generate_tracked(&db).unwrap();
        assert_eq!(code_status(&db).unwrap().expires_at, Some(expiry));
        let _token = accept(&db, &code, "peer-1").unwrap();
        let status = code_status(&db).unwrap();
        assert_eq!(status.expires_at, None);
        assert_eq!(status.used_id.as_deref(), Some(id.as_str()));

        let (code, _, next_id) = generate_tracked(&db).unwrap();
        let wrong = if code == "000000" { "000001" } else { "000000" };
        for _ in 0..5 {
            assert!(accept(&db, wrong, "peer-2").is_err());
        }
        let status = code_status(&db).unwrap();
        assert_eq!(status.expires_at, None);
        assert_eq!(status.id.as_deref(), Some(next_id.as_str()));
        assert_eq!(status.used_id.as_deref(), Some(id.as_str()));
    }
}
