//! OIDC settings and external identities in `SQLite`.

use rusqlite::{Connection, OptionalExtension, params};

use super::accounts::{USER_COLUMNS, insert_user, user_from_row};
use super::invitations::insert_session_in_tx;
use super::{Store, StoreResult, now_secs};
use crate::api::User;
use crate::store::SessionInfo;
use crate::store::projects::Refusal;

const OIDC_ISSUER: &str = "oidc.issuer";
const OIDC_CLIENT_ID: &str = "oidc.client_id";
const OIDC_CLIENT_SECRET: &str = "oidc.client_secret";
const OIDC_OPEN_SIGNUP: &str = "oidc.open_signup";

/// Stored OIDC configuration. Never serialize or log `client_secret`.
#[derive(Clone)]
pub struct OidcConfig {
    pub issuer: String,
    pub client_id: String,
    pub client_secret: String,
    pub open_signup: bool,
}

impl std::fmt::Debug for OidcConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OidcConfig")
            .field("issuer", &self.issuer)
            .field("client_id", &self.client_id)
            .field("client_secret", &"<redacted>")
            .field("open_signup", &self.open_signup)
            .finish()
    }
}

fn read_setting_str(c: &Connection, key: &str) -> rusqlite::Result<Option<String>> {
    let raw: Option<Vec<u8>> = c
        .query_row("SELECT value FROM settings WHERE key = ?1", [key], |r| {
            r.get(0)
        })
        .optional()?;
    Ok(raw.and_then(|b| String::from_utf8(b).ok()))
}

fn write_setting_str(c: &Connection, key: &str, value: &str) -> rusqlite::Result<()> {
    c.execute(
        "INSERT INTO settings (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value.as_bytes()],
    )?;
    Ok(())
}

impl Store {
    /// Reads the stored OIDC configuration, or `None` when OIDC is disabled.
    pub fn oidc_config(&self) -> StoreResult<Option<OidcConfig>> {
        self.read(|c| {
            let issuer = read_setting_str(c, OIDC_ISSUER)?.unwrap_or_default();
            let client_id = read_setting_str(c, OIDC_CLIENT_ID)?.unwrap_or_default();
            let client_secret = read_setting_str(c, OIDC_CLIENT_SECRET)?.unwrap_or_default();
            let open_signup = read_setting_str(c, OIDC_OPEN_SIGNUP)?.as_deref() == Some("1");
            if issuer.is_empty() || client_id.is_empty() {
                return Ok(None);
            }
            Ok(Some(OidcConfig {
                issuer,
                client_id,
                client_secret,
                open_signup,
            }))
        })
    }

    /// Whether OIDC single sign-on is configured and enabled.
    pub fn oidc_enabled(&self) -> StoreResult<bool> {
        Ok(self.oidc_config()?.is_some())
    }

    /// Saves OIDC configuration in one transaction.
    ///
    /// - `client_secret: Some("")` clears any saved secret (public PKCE client).
    /// - `client_secret: Some(s)` stores the new secret `s`.
    /// - `client_secret: None` preserves the previously stored secret, or stores
    ///   an empty secret when configuring a public PKCE client.
    pub fn set_oidc_config(
        &self,
        issuer: &str,
        client_id: &str,
        client_secret: Option<&str>,
        open_signup: bool,
    ) -> StoreResult<OidcConfig> {
        self.write(|c| {
            let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let secret = match client_secret {
                Some(s) => s.to_owned(),
                None => read_setting_str(&tx, OIDC_CLIENT_SECRET)?.unwrap_or_default(),
            };
            write_setting_str(&tx, OIDC_ISSUER, issuer)?;
            write_setting_str(&tx, OIDC_CLIENT_ID, client_id)?;
            if secret.is_empty() {
                tx.execute("DELETE FROM settings WHERE key = ?1", [OIDC_CLIENT_SECRET])?;
            } else {
                write_setting_str(&tx, OIDC_CLIENT_SECRET, &secret)?;
            }
            write_setting_str(&tx, OIDC_OPEN_SIGNUP, if open_signup { "1" } else { "0" })?;
            tx.commit()?;
            Ok(OidcConfig {
                issuer: issuer.to_owned(),
                client_id: client_id.to_owned(),
                client_secret: secret,
                open_signup,
            })
        })
    }

    /// Disables OIDC and removes all stored OIDC settings.
    pub fn clear_oidc_config(&self) -> StoreResult<()> {
        self.write(|c| {
            let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            for key in [
                OIDC_ISSUER,
                OIDC_CLIENT_ID,
                OIDC_CLIENT_SECRET,
                OIDC_OPEN_SIGNUP,
            ] {
                tx.execute("DELETE FROM settings WHERE key = ?1", [key])?;
            }
            tx.commit()?;
            Ok(())
        })
    }

    /// Looks up a user linked to `(issuer, subject)`.
    pub fn find_identity(&self, issuer: &str, subject: &str) -> StoreResult<Option<User>> {
        self.read(|c| {
            Ok(c.query_row(
                "SELECT u.id, u.email, u.name, u.is_admin, u.password_hash IS NOT NULL
                 FROM identities i
                 JOIN users u ON u.id = i.user_id
                 WHERE i.issuer = ?1 AND i.subject = ?2",
                params![issuer, subject],
                user_from_row,
            )
            .optional()?)
        })
    }

    /// Creates a new OIDC-only user (`password_hash = NULL`), links `(issuer, subject)`,
    /// and creates a session in one transaction. Refuses with [`Refusal::EmailTaken`] if
    /// an account with `user.email` already exists (never silently links by email).
    pub fn create_oidc_user_and_session(
        &self,
        user: &User,
        issuer: &str,
        subject: &str,
        session_token: &str,
    ) -> StoreResult<Result<SessionInfo, Refusal>> {
        self.write(|c| {
            let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let now = now_secs();
            match insert_user(&tx, user, None, false) {
                Ok(()) => {}
                Err(rusqlite::Error::SqliteFailure(f, _))
                    if f.code == rusqlite::ErrorCode::ConstraintViolation =>
                {
                    return Ok(Err(Refusal::EmailTaken));
                }
                Err(e) => return Err(e.into()),
            }
            tx.execute(
                "INSERT INTO identities (issuer, subject, user_id, created_at)
                 VALUES (?1, ?2, ?3, ?4)",
                params![issuer, subject, user.id, now],
            )?;
            let session = insert_session_in_tx(&tx, session_token, &user.id, now)?;
            tx.commit()?;
            Ok(Ok(session))
        })
    }
}

#[allow(dead_code)]
const _USER_COLS: &str = USER_COLUMNS;
