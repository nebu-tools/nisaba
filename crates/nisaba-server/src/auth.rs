//! Authentication backend built on `axum-login` and `tower-sessions`.
//!
//! `AuthBackend` delegates credential verification to [`Passwords`] (Argon2id
//! with bounded worker pool and per-email backoff) and reads accounts from
//! [`Store`]. `session_auth_hash` is the SHA-256 of the account's password
//! hash, so changing or resetting a password immediately invalidates every
//! other session both via SQL deletion and via `axum-login`'s hash check.

use std::sync::Arc;
use std::time::Instant;

use axum_login::{AuthUser, AuthnBackend, UserId};
use base64::Engine as _;
use sha2::{Digest, Sha256};

use crate::api::User;
use crate::passwords::{Busy, Passwords};
use crate::store::{Store, StoreError};

/// A high-entropy URL-safe random token (256 bits).
#[must_use]
pub fn random_token() -> String {
    let raw: [u8; 32] = rand::random();
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(raw)
}

/// Authenticated user type stored inside `axum-login`.
///
/// Implements a redacted `Debug` because `axum-login` instruments `user()` and
/// `authenticate()` with `ret`, which logs the returned `Debug` value at DEBUG level.
#[derive(Clone)]
pub struct AuthAccount {
    pub user: User,
    auth_hash: Vec<u8>,
}

impl std::fmt::Debug for AuthAccount {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AuthAccount")
            .field("id", &self.user.id)
            .field("is_admin", &self.user.is_admin)
            .finish_non_exhaustive()
    }
}

impl AuthAccount {
    #[must_use]
    pub fn from_user(user: User, password_hash: Option<&str>) -> Self {
        let auth_hash =
            password_hash.map_or_else(Vec::new, |h| Sha256::digest(h.as_bytes()).to_vec());
        Self { user, auth_hash }
    }
}

impl AuthUser for AuthAccount {
    type Id = String;

    fn id(&self) -> Self::Id {
        self.user.id.clone()
    }

    fn session_auth_hash(&self) -> &[u8] {
        &self.auth_hash
    }
}

/// Credentials passed to `axum_login::AuthSession::authenticate`.
#[derive(Clone)]
pub struct AuthCredentials {
    pub email: String,
    pub password: String,
}

impl std::fmt::Debug for AuthCredentials {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AuthCredentials").finish_non_exhaustive()
    }
}

/// Errors produced by [`AuthBackend`].
#[derive(Debug)]
pub enum AuthError {
    TooManyAttempts(std::time::Duration),
    Busy,
    Store(String),
}

impl std::fmt::Display for AuthError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::TooManyAttempts(_) => {
                f.write_str("too many failed sign-ins for this email; wait and try again")
            }
            Self::Busy => f.write_str("the server is busy; try again in a moment"),
            Self::Store(e) => write!(f, "storage error: {e}"),
        }
    }
}

impl std::error::Error for AuthError {}

impl From<StoreError> for AuthError {
    fn from(e: StoreError) -> Self {
        Self::Store(e.to_string())
    }
}

impl From<Busy> for AuthError {
    fn from(Busy: Busy) -> Self {
        Self::Busy
    }
}

/// The `axum-login` backend shared across all HTTP requests.
#[derive(Clone)]
pub struct AuthBackend {
    store: Store,
    passwords: Arc<Passwords>,
}

impl AuthBackend {
    #[must_use]
    pub fn new(store: Store, passwords: Arc<Passwords>) -> Self {
        Self { store, passwords }
    }
}

impl AuthnBackend for AuthBackend {
    type User = AuthAccount;
    type Credentials = AuthCredentials;
    type Error = AuthError;

    async fn authenticate(
        &self,
        creds: Self::Credentials,
    ) -> Result<Option<Self::User>, Self::Error> {
        let email = creds.email.trim().to_lowercase();
        if let Err(wait) = self.passwords.check(&email, Instant::now()) {
            return Err(AuthError::TooManyAttempts(wait));
        }
        let found = self.store.credentials(&email)?;
        let hash = found.as_ref().and_then(|(_, h)| h.clone());
        let matches = self
            .passwords
            .verify(creds.password.clone(), hash.clone())
            .await?;
        let (Some((user, _)), true, Some(hash)) = (found, matches, hash) else {
            self.passwords.failed(&email, Instant::now());
            return Ok(None);
        };
        self.passwords.succeeded(&email);
        let mut active_hash = hash;
        if self.passwords.outdated(&active_hash)
            && let Ok(Ok(new_hash)) = self.passwords.hash(creds.password).await
            && self
                .store
                .rehash_password(&user.id, &active_hash, &new_hash)?
        {
            tracing::info!(user = %user.id, "stored a password hash with the current parameters");
            active_hash = new_hash;
        }
        Ok(Some(AuthAccount::from_user(user, Some(&active_hash))))
    }

    async fn get_user(&self, user_id: &UserId<Self>) -> Result<Option<Self::User>, Self::Error> {
        Ok(self
            .store
            .user_with_hash(user_id)?
            .map(|(user, hash)| AuthAccount::from_user(user, hash.as_deref())))
    }
}

pub type AuthSession = axum_login::AuthSession<AuthBackend>;
