//! Accounts, sessions and first-run setup.

use rusqlite::{Connection, OptionalExtension, Row, params};
use sha2::{Digest, Sha256};

use super::{Store, StoreError, StoreResult, hex, now_secs, session_key};
use crate::access::Grant;
use crate::api::User;
use crate::limits::{SESSION_MAX_AGE, SESSION_RENEW_EVERY, SESSION_TTL};
use crate::store::projects::Refusal;
use crate::store::sessions::{CREATED_AT_SESSION_KEY, USER_ID_SESSION_KEY};

/// The `settings` key of the SHA-256 of the first-run setup code.
const SETUP_CODE: &str = "setup_code_sha256";

/// What [`Store::create_owner`] did.
#[derive(Debug, PartialEq, Eq)]
pub enum Setup {
    Created,
    /// An account exists already.
    Taken,
    /// A setup code is required and this one is missing or wrong.
    WrongCode,
}

/// A session as the store holds it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SessionInfo {
    pub created_at: i64,
    pub expires_at: i64,
}

pub(super) const USER_COLUMNS: &str = "id, email, name, is_admin, password_hash IS NOT NULL";

fn user(r: &Row<'_>) -> rusqlite::Result<User> {
    Ok(User {
        id: r.get(0)?,
        email: r.get(1)?,
        name: r.get(2)?,
        is_admin: r.get(3)?,
        has_password: r.get(4)?,
    })
}

pub(super) fn secs(d: std::time::Duration) -> i64 {
    i64::try_from(d.as_secs()).unwrap_or(i64::MAX)
}

/// An account id: 64 random bits in hex.
#[must_use]
pub fn new_id() -> String {
    format!("{:016x}", rand::random::<u64>())
}

impl Store {
    pub fn user_count(&self) -> StoreResult<i64> {
        self.read(|c| Ok(c.query_row("SELECT count(*) FROM users", [], |r| r.get(0))?))
    }

    /// Makes the first account, the administrator, in one write transaction.
    pub fn create_owner(
        &self,
        user: &User,
        password_hash: &str,
        code: Option<Option<&str>>,
    ) -> StoreResult<Setup> {
        self.write(|c| {
            let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let refused = match code {
                Some(code) => setup_refused(&tx, code)?,
                None => setup_taken(&tx)?,
            };
            if let Some(refused) = refused {
                return Ok(refused);
            }
            insert_user(&tx, user, Some(password_hash), true)?;
            tx.execute("DELETE FROM settings WHERE key = ?1", [SETUP_CODE])?;
            tx.commit()?;
            Ok(Setup::Created)
        })
    }

    pub fn setup_refused(&self, code: Option<&str>) -> StoreResult<Option<Setup>> {
        self.read(|c| setup_refused(c, code))
    }

    pub fn prepare_setup(&self, needed: bool) -> StoreResult<Option<String>> {
        let raw: [u8; 16] = rand::random();
        let digits = hex(&raw);
        let code = digits
            .as_bytes()
            .chunks(4)
            .map(|c| String::from_utf8_lossy(c).into_owned())
            .collect::<Vec<_>>()
            .join("-");
        let hash = Sha256::digest(normalize_code(&code).as_bytes()).to_vec();
        self.write(|c| {
            let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let users: i64 = tx.query_row("SELECT count(*) FROM users", [], |r| r.get(0))?;
            tx.execute("DELETE FROM settings WHERE key = ?1", [SETUP_CODE])?;
            let code = if users == 0 && needed {
                tx.execute(
                    "INSERT INTO settings (key, value) VALUES (?1, ?2)",
                    params![SETUP_CODE, hash],
                )?;
                Some(code)
            } else {
                None
            };
            tx.commit()?;
            Ok(code)
        })
    }

    pub fn setup_code_needed(&self) -> StoreResult<bool> {
        self.read(|c| {
            Ok(c.query_row(
                "SELECT 1 FROM settings WHERE key = ?1",
                [SETUP_CODE],
                |_| Ok(()),
            )
            .optional()?
            .is_some())
        })
    }

    /// The account with this email and its password hash, if any.
    pub fn credentials(&self, email: &str) -> StoreResult<Option<(User, Option<String>)>> {
        self.read(|c| {
            Ok(c.query_row(
                &format!("SELECT {USER_COLUMNS}, password_hash FROM users WHERE email = ?1"),
                [email],
                |r| Ok((user(r)?, r.get(5)?)),
            )
            .optional()?)
        })
    }

    /// The account with this ID and its password hash, if any.
    pub fn user_with_hash(&self, user_id: &str) -> StoreResult<Option<(User, Option<String>)>> {
        self.read(|c| {
            Ok(c.query_row(
                &format!("SELECT {USER_COLUMNS}, password_hash FROM users WHERE id = ?1"),
                [user_id],
                |r| Ok((user(r)?, r.get(5)?)),
            )
            .optional()?)
        })
    }

    /// The password hash of an account.
    pub fn password_hash(&self, user_id: &str) -> StoreResult<Option<String>> {
        self.read(|c| {
            Ok(c.query_row(
                "SELECT password_hash FROM users WHERE id = ?1",
                [user_id],
                |r| r.get(0),
            )
            .optional()?
            .flatten())
        })
    }

    pub fn rehash_password(&self, user_id: &str, old: &str, new: &str) -> StoreResult<bool> {
        self.write(|c| {
            Ok(c.execute(
                "UPDATE users SET password_hash = ?3 WHERE id = ?1 AND password_hash = ?2",
                params![user_id, old, new],
            )? == 1)
        })
    }

    /// Sets a new password and ends every session of the account except
    /// `keep_session_id`. Their sync sockets close with 4401.
    pub fn change_password(
        &self,
        user_id: &str,
        hash: &str,
        keep_session_id: &str,
    ) -> StoreResult<()> {
        self.write(|c| {
            let tx = c.transaction()?;
            tx.execute(
                "UPDATE users SET password_hash = ?2 WHERE id = ?1",
                params![user_id, hash],
            )?;
            tx.execute(
                "DELETE FROM tower_sessions WHERE user_id = ?1 AND id != ?2",
                params![user_id, session_key(keep_session_id)],
            )?;
            tx.commit()?;
            self.grants()
                .signed_out_except(user_id, keep_session_id, "your password was changed");
            Ok(())
        })
    }

    pub fn create_account(
        &self,
        user: &User,
        password_hash: &str,
    ) -> StoreResult<Result<(), Refusal>> {
        self.write(
            |c| match insert_user(c, user, Some(password_hash), user.is_admin) {
                Ok(()) => Ok(Ok(())),
                Err(rusqlite::Error::SqliteFailure(f, _))
                    if f.code == rusqlite::ErrorCode::ConstraintViolation =>
                {
                    Ok(Err(Refusal::EmailTaken))
                }
                Err(e) => Err(e.into()),
            },
        )
    }

    pub fn rename_account(&self, user_id: &str, name: &str) -> StoreResult<Option<User>> {
        self.write(|c| {
            c.execute(
                "UPDATE users SET name = ?2 WHERE id = ?1",
                params![user_id, name],
            )?;
            Ok(c.query_row(
                &format!("SELECT {USER_COLUMNS} FROM users WHERE id = ?1"),
                [user_id],
                user,
            )
            .optional()?)
        })
    }

    pub fn accounts(&self) -> StoreResult<Vec<User>> {
        self.read(|c| {
            let mut stmt =
                c.prepare(&format!("SELECT {USER_COLUMNS} FROM users ORDER BY email"))?;
            let users = stmt.query_map([], user)?.collect::<Result<_, _>>()?;
            Ok(users)
        })
    }

    pub fn delete_account(&self, user_id: &str) -> StoreResult<Result<(), Refusal>> {
        self.write(|c| {
            let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let is_admin: Option<bool> = tx
                .query_row("SELECT is_admin FROM users WHERE id = ?1", [user_id], |r| {
                    r.get(0)
                })
                .optional()?;
            let Some(is_admin) = is_admin else {
                return Ok(Err(Refusal::NotFound));
            };
            let sole: i64 = tx.query_row(
                "SELECT count(*) FROM members m WHERE m.user_id = ?1 AND m.role = 'owner'
                 AND NOT EXISTS (SELECT 1 FROM members o WHERE o.project_id = m.project_id
                                 AND o.role = 'owner' AND o.user_id != ?1)",
                [user_id],
                |r| r.get(0),
            )?;
            if sole > 0 {
                return Ok(Err(Refusal::SoleOwner));
            }
            if is_admin {
                let admins: i64 =
                    tx.query_row("SELECT count(*) FROM users WHERE is_admin = 1", [], |r| {
                        r.get(0)
                    })?;
                if admins <= 1 {
                    return Ok(Err(Refusal::LastAdmin));
                }
            }
            tx.execute("DELETE FROM users WHERE id = ?1", [user_id])?;
            tx.commit()?;
            self.grants().user_removed(user_id);
            Ok(Ok(()))
        })
    }

    /// Creates a minimal `tower_sessions` row for a user (used in tests).
    pub fn create_session(&self, session_id: &str, user_id: &str) -> StoreResult<SessionInfo> {
        self.create_session_for(session_id, user_id, secs(SESSION_TTL))
    }

    pub fn create_session_for(
        &self,
        session_id: &str,
        user_id: &str,
        ttl: i64,
    ) -> StoreResult<SessionInfo> {
        let now = now_secs();
        let info = SessionInfo {
            created_at: now,
            expires_at: now.saturating_add(ttl),
        };
        let data = serde_json::json!({
            USER_ID_SESSION_KEY: user_id,
            CREATED_AT_SESSION_KEY: info.created_at,
        });
        let raw = serde_json::to_vec(&data).map_err(|e| StoreError::Other(e.to_string()))?;
        self.write(|c| {
            c.execute("DELETE FROM tower_sessions WHERE expiry_date <= ?1", [now])?;
            c.execute(
                "INSERT INTO tower_sessions (id, data, expiry_date, user_id, guest_id)
                 VALUES (?1, ?2, ?3, ?4, NULL)",
                params![session_key(session_id), raw, info.expires_at, user_id],
            )?;
            Ok(info)
        })
    }

    /// Reads the signed-in user and session timestamps for `session_id`.
    pub fn session(&self, session_id: &str) -> StoreResult<Option<(User, SessionInfo)>> {
        self.read(|c| {
            Ok(c.query_row(
                "SELECT u.id, u.email, u.name, u.is_admin, u.password_hash IS NOT NULL,
                        s.data, s.expiry_date
                 FROM tower_sessions s JOIN users u ON u.id = s.user_id
                 WHERE s.id = ?1 AND s.expiry_date > ?2",
                params![session_key(session_id), now_secs()],
                |r| {
                    let data: Vec<u8> = r.get(5)?;
                    let expires_at: i64 = r.get(6)?;
                    let created_at = serde_json::from_slice::<serde_json::Value>(&data)
                        .ok()
                        .and_then(|v| v.get(CREATED_AT_SESSION_KEY)?.as_i64())
                        .unwrap_or(expires_at - secs(SESSION_TTL));
                    Ok((
                        user(r)?,
                        SessionInfo {
                            created_at,
                            expires_at,
                        },
                    ))
                },
            )
            .optional()?)
        })
    }

    /// Moves a session's end forward once a day, up to 90 days after creation.
    pub fn renew_session(&self, session_id: &str, info: SessionInfo) -> StoreResult<Option<i64>> {
        let now = now_secs();
        let renewed = info.expires_at - secs(SESSION_TTL);
        let end = (now + secs(SESSION_TTL)).min(info.created_at + secs(SESSION_MAX_AGE));
        if now - renewed < secs(SESSION_RENEW_EVERY) || end <= info.expires_at {
            return Ok(None);
        }
        self.write(|c| {
            let changed = c.execute(
                "UPDATE tower_sessions SET expiry_date = ?2 WHERE id = ?1 AND expiry_date > ?3",
                params![session_key(session_id), end, now],
            )?;
            if changed == 0 {
                return Ok(None);
            }
            self.grants().renewed(session_id, end);
            Ok(Some(end))
        })
    }

    /// Lets a session act in `project` (member session).
    pub fn grant(&self, session_id: &str, project: &str) -> StoreResult<Result<Grant, u16>> {
        self.grant_with_epoch(session_id, project, None)
    }

    /// Like [`Store::grant`], optionally verifying `expected_epoch`.
    pub fn grant_with_epoch(
        &self,
        session_id: &str,
        project: &str,
        expected_epoch: Option<&str>,
    ) -> StoreResult<Result<Grant, u16>> {
        self.write(|c| {
            let found = c
                .query_row(
                    "SELECT u.id, u.email, u.name, u.is_admin, u.password_hash IS NOT NULL,
                            s.expiry_date, m.role, p.epoch
                     FROM tower_sessions s JOIN users u ON u.id = s.user_id
                     LEFT JOIN members m ON m.user_id = u.id AND m.project_id = ?3
                     LEFT JOIN projects p ON p.id = m.project_id
                     WHERE s.id = ?1 AND s.expiry_date > ?2",
                    params![session_key(session_id), now_secs(), project],
                    |r| {
                        Ok((
                            user(r)?,
                            r.get::<_, i64>(5)?,
                            r.get::<_, Option<String>>(6)?,
                            r.get::<_, Option<String>>(7)?,
                        ))
                    },
                )
                .optional()?;
            let Some((user, expires_at, role, epoch)) = found else {
                return Ok(Err(nisaba_sync::close::SIGNED_OUT));
            };
            let Some(role) = role.as_deref().and_then(crate::api::Role::parse) else {
                return Ok(Err(nisaba_sync::close::NOT_FOUND));
            };
            if let Some(expected) = expected_epoch
                && !expected.is_empty()
                && epoch.as_deref() != Some(expected)
            {
                return Ok(Err(nisaba_sync::close::REPLACED));
            }
            Ok(Ok(self.inner.grants.add(
                session_id.to_owned(),
                user,
                project,
                role,
                expires_at,
                None,
            )))
        })
    }

    /// Grants access in `project` to a guest session backed by an active share link.
    pub fn grant_guest(
        &self,
        session_id: &str,
        guest_id: &str,
        project: &str,
        expected_epoch: Option<&str>,
    ) -> StoreResult<Result<Grant, u16>> {
        self.write(|c| {
            let found = c
                .query_row(
                    "SELECT g.id, g.name, s.role, g.share_link_id, p.epoch, ts.expiry_date
                     FROM share_guests g
                     JOIN share_links s ON s.id = g.share_link_id
                     JOIN projects p ON p.id = g.project_id
                     JOIN tower_sessions ts ON ts.id = ?1 AND ts.expiry_date > ?4
                     WHERE g.id = ?2 AND g.project_id = ?3 AND s.revoked_at IS NULL",
                    params![session_key(session_id), guest_id, project, now_secs()],
                    |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, String>(3)?,
                            r.get::<_, String>(4)?,
                            r.get::<_, i64>(5)?,
                        ))
                    },
                )
                .optional()?;
            let Some((gid, name, role_str, share_link_id, epoch, expires_at)) = found else {
                return Ok(Err(nisaba_sync::close::NOT_FOUND));
            };
            if let Some(expected) = expected_epoch
                && !expected.is_empty()
                && epoch != expected
            {
                return Ok(Err(nisaba_sync::close::REPLACED));
            }
            let role = crate::api::Role::parse(&role_str).unwrap_or(crate::api::Role::Viewer);
            let user = User {
                id: format!("guest:{gid}"),
                email: String::new(),
                name,
                is_admin: false,
                has_password: false,
            };
            Ok(Ok(self.inner.grants.add(
                session_id.to_owned(),
                user,
                project,
                role,
                expires_at,
                Some(share_link_id),
            )))
        })
    }
}

pub(super) fn insert_user(
    c: &Connection,
    user: &User,
    hash: Option<&str>,
    is_admin: bool,
) -> rusqlite::Result<()> {
    c.execute(
        "INSERT INTO users (id, email, name, password_hash, is_admin, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![user.id, user.email, user.name, hash, is_admin, now_secs()],
    )
    .map(drop)
}

fn setup_taken(c: &Connection) -> StoreResult<Option<Setup>> {
    let users: i64 = c.query_row("SELECT count(*) FROM users", [], |r| r.get(0))?;
    Ok((users > 0).then_some(Setup::Taken))
}

fn setup_refused(c: &Connection, code: Option<&str>) -> StoreResult<Option<Setup>> {
    if let Some(taken) = setup_taken(c)? {
        return Ok(Some(taken));
    }
    let stored: Option<Vec<u8>> = c
        .query_row(
            "SELECT value FROM settings WHERE key = ?1",
            [SETUP_CODE],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(stored) = stored {
        use subtle::ConstantTimeEq as _;
        let given = Sha256::digest(normalize_code(code.unwrap_or("")).as_bytes());
        if !bool::from(given.as_slice().ct_eq(&stored)) {
            return Ok(Some(Setup::WrongCode));
        }
    }
    Ok(None)
}

fn normalize_code(code: &str) -> String {
    code.chars()
        .filter(char::is_ascii_hexdigit)
        .map(|c| c.to_ascii_lowercase())
        .collect()
}

impl From<StoreError> for String {
    fn from(e: StoreError) -> Self {
        e.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> (tempfile::TempDir, Store) {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        (dir, store)
    }

    fn person(id: &str, admin: bool) -> User {
        User {
            id: id.into(),
            email: format!("{id}@example.org"),
            name: id.into(),
            is_admin: admin,
            has_password: true,
        }
    }

    #[test]
    fn a_session_is_renewed_once_a_day_and_never_past_90_days() {
        let (_dir, store) = store();
        store
            .create_account(&person("u", false), "x")
            .unwrap()
            .unwrap();
        let info = store.create_session("t", "u").unwrap();
        assert_eq!(store.renew_session("t", info).unwrap(), None, "just made");
        let day = secs(SESSION_RENEW_EVERY);
        let ttl = secs(SESSION_TTL);
        let old = SessionInfo {
            created_at: info.created_at - 2 * day,
            expires_at: info.expires_at - 2 * day,
        };
        let end = store.renew_session("t", old).unwrap().expect("renewed");
        assert!((end - (now_secs() + ttl)).abs() <= 1);
        let ancient = SessionInfo {
            created_at: now_secs() - 89 * day,
            expires_at: now_secs() + day / 2,
        };
        let end = store.renew_session("t", ancient).unwrap().expect("renewed");
        assert_eq!(end, ancient.created_at + secs(SESSION_MAX_AGE));
        let past = SessionInfo {
            created_at: now_secs() - 90 * day,
            expires_at: now_secs() + 10,
        };
        assert_eq!(store.renew_session("t", past).unwrap(), None);
    }

    #[test]
    fn the_last_administrator_and_a_sole_owner_stay() {
        let (_dir, store) = store();
        store
            .create_account(&person("a", true), "x")
            .unwrap()
            .unwrap();
        store
            .create_account(&person("b", false), "x")
            .unwrap()
            .unwrap();
        assert_eq!(
            store.create_account(&person("b", false), "x").unwrap(),
            Err(Refusal::EmailTaken)
        );
        assert_eq!(store.delete_account("a").unwrap(), Err(Refusal::LastAdmin));
        store.create_project("p", "P", "b").unwrap();
        assert_eq!(store.delete_account("b").unwrap(), Err(Refusal::SoleOwner));
        assert_eq!(
            store.delete_account("nobody").unwrap(),
            Err(Refusal::NotFound)
        );
        store.delete_project("p").unwrap();
        assert_eq!(store.delete_account("b").unwrap(), Ok(()));
        assert_eq!(store.accounts().unwrap().len(), 1);
    }

    #[test]
    fn delete_expired_sessions_prunes_expired_sessions_and_orphaned_guests() {
        let (_dir, store) = store();
        store
            .create_account(&person("a", true), "x")
            .unwrap()
            .unwrap();
        store.create_project("p", "P", "a").unwrap();
        store
            .create_share_link("p", crate::api::ShareRole::Viewer, None, "a", "tok123")
            .unwrap();

        // Active session + active guest.
        store
            .upsert_tower_session("active-sess", b"{}", now_secs() + 3600, None, Some("g-ok"))
            .unwrap();
        store
            .join_share_link("tok123", "g-ok", "Active Guest", "active-sess")
            .unwrap()
            .unwrap();

        // Expired session + expired guest.
        store
            .upsert_tower_session("expired-sess", b"{}", now_secs() - 10, None, Some("g-old"))
            .unwrap();
        store
            .join_share_link("tok123", "g-old", "Expired Guest", "expired-sess")
            .unwrap()
            .unwrap();

        store.delete_expired_sessions().unwrap();

        assert!(store.active_guest("g-ok", "p").unwrap().is_some());
        assert!(store.active_guest("g-old", "p").unwrap().is_none());
        assert!(store.load_tower_session("active-sess").unwrap().is_some());
        assert!(store.load_tower_session("expired-sess").unwrap().is_none());
    }
}
