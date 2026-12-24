//! `tower-sessions` backed by the single `nisaba.db` `SQLite` WAL database.

use async_trait::async_trait;
use rusqlite::{OptionalExtension, params};
use tower_sessions::session::{Id, Record};
use tower_sessions::session_store::{self, ExpiredDeletion, SessionStore};

use super::{Store, StoreResult, now_secs, session_key};
use crate::api::GuestSession;

/// Session data key holding the authenticated account's `user_id` (String).
pub const USER_ID_SESSION_KEY: &str = "nisaba.user_id";
/// Session data key holding an active [`GuestSession`].
pub const GUEST_SESSION_KEY: &str = "nisaba.guest";
/// Session data key holding the session creation unix timestamp (`i64`).
pub const CREATED_AT_SESSION_KEY: &str = "nisaba.created_at";

fn backend_err(e: impl std::fmt::Display) -> session_store::Error {
    session_store::Error::Backend(e.to_string())
}

type EncodedSession = (Vec<u8>, i64, Option<String>, Option<String>);

fn encode_record(record: &Record) -> Result<EncodedSession, session_store::Error> {
    let data = serde_json::to_vec(&record.data).map_err(backend_err)?;
    let expiry_date = record.expiry_date.unix_timestamp();
    let user_id = record
        .data
        .get(USER_ID_SESSION_KEY)
        .and_then(|v| v.as_str())
        .map(str::to_owned);
    let guest_id = record
        .data
        .get(GUEST_SESSION_KEY)
        .and_then(|v| serde_json::from_value::<GuestSession>(v.clone()).ok())
        .map(|g| g.id);
    Ok((data, expiry_date, user_id, guest_id))
}

impl Store {
    /// Creates a new `tower_sessions` row with a fresh session id (for tests and CLI flows).
    pub fn upsert_tower_session(
        &self,
        id: &str,
        data: &[u8],
        expiry_date: i64,
        user_id: Option<&str>,
        guest_id: Option<&str>,
    ) -> StoreResult<()> {
        self.write(|c| {
            c.execute(
                "INSERT INTO tower_sessions (id, data, expiry_date, user_id, guest_id)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT (id) DO UPDATE SET
                   data = excluded.data,
                   expiry_date = excluded.expiry_date,
                   user_id = excluded.user_id,
                   guest_id = excluded.guest_id",
                params![session_key(id), data, expiry_date, user_id, guest_id],
            )?;
            Ok(())
        })
    }

    pub fn load_tower_session(&self, id: &str) -> StoreResult<Option<(Vec<u8>, i64)>> {
        let now = now_secs();
        self.read(|c| {
            Ok(c.query_row(
                "SELECT data, expiry_date FROM tower_sessions WHERE id = ?1 AND expiry_date > ?2",
                params![session_key(id), now],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?)
        })
    }

    pub fn delete_expired_sessions(&self) -> StoreResult<()> {
        let now = now_secs();
        self.write(|c| {
            let tx = c.transaction()?;
            tx.execute("DELETE FROM tower_sessions WHERE expiry_date <= ?1", [now])?;
            tx.execute(
                "DELETE FROM share_guests
                 WHERE session_id NOT IN (SELECT id FROM tower_sessions)",
                [],
            )?;
            tx.commit()?;
            Ok(())
        })
    }

    pub fn session_expiry(&self, id: &str) -> StoreResult<Option<i64>> {
        let now = now_secs();
        self.read(|c| {
            Ok(c.query_row(
                "SELECT expiry_date FROM tower_sessions WHERE id = ?1 AND expiry_date > ?2",
                params![session_key(id), now],
                |r| r.get(0),
            )
            .optional()?)
        })
    }

    /// Removes the session row and ends every open sync grant belonging to it.
    pub fn delete_session(&self, session_id: &str) -> StoreResult<()> {
        self.write(|c| {
            c.execute(
                "DELETE FROM tower_sessions WHERE id = ?1",
                [session_key(session_id)],
            )?;
            self.grants().signed_out(session_id);
            Ok(())
        })
    }

    /// Removes every session row for `user_id` and ends all their sync grants.
    pub fn delete_sessions(&self, user_id: &str) -> StoreResult<()> {
        self.write(|c| {
            c.execute("DELETE FROM tower_sessions WHERE user_id = ?1", [user_id])?;
            self.grants()
                .signed_out_except(user_id, "", "signed out everywhere");
            Ok(())
        })
    }
}

#[async_trait]
impl SessionStore for Store {
    async fn create(&self, record: &mut Record) -> session_store::Result<()> {
        let store = self.clone();
        let (data, expiry_date, user_id, guest_id) = encode_record(record)?;
        let initial_id = record.id;
        let assigned = tokio::task::spawn_blocking(move || {
            let mut candidate = initial_id;
            store.write(|c| {
                loop {
                    let key = session_key(&candidate.to_string());
                    let exists: Option<i64> = c
                        .query_row("SELECT 1 FROM tower_sessions WHERE id = ?1", [&key], |r| {
                            r.get(0)
                        })
                        .optional()?;
                    if exists.is_none() {
                        c.execute(
                            "INSERT INTO tower_sessions (id, data, expiry_date, user_id, guest_id)
                             VALUES (?1, ?2, ?3, ?4, ?5)",
                            params![key, data, expiry_date, user_id, guest_id],
                        )?;
                        return Ok(candidate);
                    }
                    candidate = Id::default();
                }
            })
        })
        .await
        .map_err(backend_err)?
        .map_err(backend_err)?;
        record.id = assigned;
        Ok(())
    }

    async fn save(&self, record: &Record) -> session_store::Result<()> {
        let store = self.clone();
        let id_str = record.id.to_string();
        let (data, expiry_date, user_id, guest_id) = encode_record(record)?;
        tokio::task::spawn_blocking(move || {
            store.write(|c| {
                c.execute(
                    "INSERT INTO tower_sessions (id, data, expiry_date, user_id, guest_id)
                     VALUES (?1, ?2, ?3, ?4, ?5)
                     ON CONFLICT (id) DO UPDATE SET
                       data = excluded.data,
                       expiry_date = excluded.expiry_date,
                       user_id = excluded.user_id,
                       guest_id = excluded.guest_id",
                    params![session_key(&id_str), data, expiry_date, user_id, guest_id],
                )?;
                store.grants().renewed(&id_str, expiry_date);
                Ok(())
            })
        })
        .await
        .map_err(backend_err)?
        .map_err(backend_err)
    }

    async fn load(&self, session_id: &Id) -> session_store::Result<Option<Record>> {
        let store = self.clone();
        let id = *session_id;
        let id_str = id.to_string();
        tokio::task::spawn_blocking(move || store.load_tower_session(&id_str))
            .await
            .map_err(backend_err)?
            .map_err(backend_err)?
            .map(|(data, expiry_ts)| {
                let data = serde_json::from_slice(&data).map_err(backend_err)?;
                let expiry_date =
                    time::OffsetDateTime::from_unix_timestamp(expiry_ts).map_err(backend_err)?;
                Ok(Record {
                    id,
                    data,
                    expiry_date,
                })
            })
            .transpose()
    }

    async fn delete(&self, session_id: &Id) -> session_store::Result<()> {
        let store = self.clone();
        let id_str = session_id.to_string();
        tokio::task::spawn_blocking(move || store.delete_session(&id_str))
            .await
            .map_err(backend_err)?
            .map_err(backend_err)
    }
}

#[async_trait]
impl ExpiredDeletion for Store {
    async fn delete_expired(&self) -> session_store::Result<()> {
        let store = self.clone();
        tokio::task::spawn_blocking(move || store.delete_expired_sessions())
            .await
            .map_err(backend_err)?
            .map_err(backend_err)
    }
}
