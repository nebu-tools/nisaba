//! OIDC admin configuration and Authorization Code + PKCE sign-in routes.

use std::time::Instant;

use axum::extract::State;
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use sha2::{Digest, Sha256};

use super::account::session_cookie;
use super::{Answer, App, Fail, Json, Query, admin};
use crate::api::{AdminOidc, OidcCallbackQuery, OidcStartQuery, OidcUpdate, User};
use crate::limits::{EMAIL_MAX, NAME_MAX, OIDC_STATE_TTL};
use crate::oidc::{
    self, OIDC_COOKIE_NAME, PendingAuth, binding_cookie, build_authorize_url, discover,
    exchange_and_verify, pkce_challenge, random_token, validate_issuer,
};
use crate::store::{InvitationRefusal, OidcConfig, Refusal, hex, now_secs};

fn admin_view(config: Option<&OidcConfig>) -> AdminOidc {
    match config {
        Some(c) => AdminOidc {
            enabled: true,
            issuer: c.issuer.clone(),
            client_id: c.client_id.clone(),
            client_secret_set: !c.client_secret.is_empty(),
            open_signup: c.open_signup,
        },
        None => AdminOidc {
            enabled: false,
            issuer: String::new(),
            client_id: String::new(),
            client_secret_set: false,
            open_signup: false,
        },
    }
}

/// `GET /api/admin/oidc` (admin only).
pub async fn get_config(State(app): State<App>, headers: HeaderMap) -> Answer {
    admin(&app, &headers)?;
    let config = app.store_ref().oidc_config()?;
    Ok(axum::Json(admin_view(config.as_ref())).into_response())
}

/// `PUT /api/admin/oidc` (admin only).
pub async fn put_config(
    State(app): State<App>,
    headers: HeaderMap,
    Json(body): Json<OidcUpdate>,
) -> Answer {
    let caller = admin(&app, &headers)?;
    let issuer = validate_issuer(&body.issuer, app.inner.allow_insecure_http)
        .map_err(|msg| Fail::field("issuer", msg))?;
    let client_id = body.client_id.trim();
    if client_id.is_empty()
        || client_id.chars().count() > 512
        || client_id.chars().any(char::is_control)
    {
        return Err(Fail::field(
            "client_id",
            "enter a client ID of 1 to 512 characters",
        ));
    }
    let client_secret = match body.client_secret.as_deref() {
        Some(s) if !s.is_empty() => {
            if s.len() > 4096 || s.chars().any(char::is_control) {
                return Err(Fail::field(
                    "client_secret",
                    "client secret must be at most 4096 bytes with no control characters",
                ));
            }
            Some(s)
        }
        _ => None,
    };
    let saved = match app.store_ref().set_oidc_config(
        &issuer,
        client_id,
        client_secret,
        body.open_signup,
    )? {
        Ok(c) => c,
        Err(field) => {
            return Err(Fail::field(field, "enter a client secret"));
        }
    };
    tracing::info!(by = %caller.user.id, open_signup = saved.open_signup, "OIDC settings updated");
    Ok(axum::Json(admin_view(Some(&saved))).into_response())
}

/// `DELETE /api/admin/oidc` (admin only).
pub async fn delete_config(State(app): State<App>, headers: HeaderMap) -> Answer {
    let caller = admin(&app, &headers)?;
    app.store_ref().clear_oidc_config()?;
    tracing::info!(by = %caller.user.id, "OIDC settings cleared");
    Ok(StatusCode::NO_CONTENT.into_response())
}

fn redirect(location: &str, cookies: &[String]) -> Response {
    let mut res = (StatusCode::FOUND, [(header::LOCATION, location)]).into_response();
    for cookie in cookies {
        if let Ok(val) = HeaderValue::from_str(cookie) {
            res.headers_mut().append(header::SET_COOKIE, val);
        }
    }
    res
}

fn oidc_cookie_value(headers: &HeaderMap) -> Option<String> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .filter_map(|kv| kv.trim().split_once('='))
        .find(|(k, _)| *k == OIDC_COOKIE_NAME)
        .map(|(_, v)| v.to_owned())
}

fn callback_redirect_uri(app: &App) -> String {
    format!("{}/api/oidc/callback", app.inner.public.origin())
}

/// `GET /api/oidc/start` (public): begins Authorization Code + PKCE S256 flow.
pub async fn start(State(app): State<App>, Query(query): Query<OidcStartQuery>) -> Answer {
    let Some(config) = app.store_ref().oidc_config()? else {
        return Ok(redirect("/?oidc_error=not_configured", &[]));
    };
    let discovery = match discover(&config.issuer, app.inner.allow_insecure_http).await {
        Ok(d) => d,
        Err(why) => {
            tracing::warn!(reason = %why, "OIDC discovery failed");
            return Ok(redirect("/?oidc_error=provider_error", &[]));
        }
    };
    let state = random_token();
    let nonce = random_token();
    let code_verifier = random_token();
    let code_challenge = pkce_challenge(&code_verifier);
    let cookie_bind = random_token();
    let invite_token = query.invite.filter(|s| !s.is_empty());

    let auth_url = match build_authorize_url(
        &discovery.authorization_endpoint,
        &config.client_id,
        &callback_redirect_uri(&app),
        &state,
        &nonce,
        &code_challenge,
    ) {
        Ok(u) => u,
        Err(why) => {
            tracing::warn!(reason = %why, "OIDC authorize URL build failed");
            return Ok(redirect("/?oidc_error=provider_error", &[]));
        }
    };

    app.inner.oidc_pending.insert(
        state,
        PendingAuth {
            issuer: config.issuer,
            nonce,
            code_verifier,
            cookie_bind: cookie_bind.clone(),
            invite_token,
            created_at: Instant::now(),
        },
    );

    let max_age = i64::try_from(OIDC_STATE_TTL.as_secs()).unwrap_or(600);
    let bind_cookie = binding_cookie(&cookie_bind, max_age, app.inner.public.is_https());
    Ok(redirect(&auth_url, &[bind_cookie]))
}

/// `GET /api/oidc/callback` (public): validates state + cookie, exchanges code,
/// verifies ID token, and resolves identity.
pub async fn callback(
    State(app): State<App>,
    headers: HeaderMap,
    Query(query): Query<OidcCallbackQuery>,
) -> Answer {
    let clear_bind = binding_cookie("", 0, app.inner.public.is_https());
    if query.error.is_some() {
        return Ok(redirect("/?oidc_error=auth_failed", &[clear_bind]));
    }
    let (Some(code), Some(state)) = (
        query.code.filter(|s| !s.is_empty()),
        query.state.filter(|s| !s.is_empty()),
    ) else {
        return Ok(redirect("/?oidc_error=invalid_state", &[clear_bind]));
    };
    let Some(cookie_bind) = oidc_cookie_value(&headers) else {
        return Ok(redirect("/?oidc_error=invalid_state", &[clear_bind]));
    };
    let Some(pending) = app.inner.oidc_pending.take(&state, &cookie_bind) else {
        return Ok(redirect("/?oidc_error=invalid_state", &[clear_bind]));
    };

    let Some(config) = app.store_ref().oidc_config()? else {
        return Ok(redirect("/?oidc_error=not_configured", &[clear_bind]));
    };
    if pending.issuer != config.issuer {
        tracing::warn!("OIDC issuer changed during pending sign-in");
        return Ok(redirect("/?oidc_error=invalid_state", &[clear_bind]));
    }
    if let Some(ref callback_iss) = query.iss
        && callback_iss != &pending.issuer
    {
        tracing::warn!("OIDC callback issuer mismatch");
        return Ok(redirect("/?oidc_error=auth_failed", &[clear_bind]));
    }
    let discovery = match discover(&config.issuer, app.inner.allow_insecure_http).await {
        Ok(d) => d,
        Err(why) => {
            tracing::warn!(reason = %why, "OIDC discovery failed on callback");
            return Ok(redirect("/?oidc_error=provider_error", &[clear_bind]));
        }
    };
    let verified = match exchange_and_verify(
        &config,
        &discovery,
        &callback_redirect_uri(&app),
        &code,
        &pending.code_verifier,
        &pending.nonce,
        now_secs(),
    )
    .await
    {
        Ok(id) => id,
        Err(why) => {
            tracing::warn!(reason = %why, "OIDC token verification failed");
            return Ok(redirect("/?oidc_error=auth_failed", &[clear_bind]));
        }
    };

    // 1. Existing linked identity.
    if let Some(user) = app
        .store_ref()
        .find_identity(&verified.issuer, &verified.subject)?
    {
        return sign_in_existing_identity(
            &app,
            &user,
            pending.invite_token.as_deref(),
            &clear_bind,
        );
    }

    // 2. Unknown identity: only allowed with a valid invitation or open_signup.
    sign_in_new_identity(
        &app,
        &verified,
        &config,
        pending.invite_token.as_deref(),
        &clear_bind,
    )
}

fn sign_in_existing_identity(
    app: &App,
    user: &User,
    invite_token: Option<&str>,
    clear_bind: &str,
) -> Answer {
    let session_tok = random_token();
    if let Some(inv_tok) = invite_token {
        return match app.store_ref().accept_invitation_existing(
            inv_tok,
            &user.id,
            Some(&session_tok),
        )? {
            Ok((accepted, Some(session_info))) => {
                tracing::info!(
                    user = %user.id,
                    project = %accepted.project_id,
                    "OIDC user signed in and accepted invitation"
                );
                let sess_cookie = session_cookie(app, &session_tok, session_info.expires_at);
                let dest = format!("/p/{}", accepted.project_id);
                Ok(redirect(&dest, &[clear_bind.to_owned(), sess_cookie]))
            }
            Ok((_, None)) => Err(Fail::internal("missing session")),
            Err(_) => {
                let session_info = app.store_ref().create_session(&session_tok, &user.id)?;
                let sess_cookie = session_cookie(app, &session_tok, session_info.expires_at);
                Ok(redirect(
                    "/?oidc_error=invitation_invalid",
                    &[clear_bind.to_owned(), sess_cookie],
                ))
            }
        };
    }
    let session_info = app.store_ref().create_session(&session_tok, &user.id)?;
    tracing::info!(user = %user.id, "OIDC user signed in");
    let sess_cookie = session_cookie(app, &session_tok, session_info.expires_at);
    Ok(redirect("/", &[clear_bind.to_owned(), sess_cookie]))
}

fn sign_in_new_identity(
    app: &App,
    verified: &oidc::VerifiedIdentity,
    config: &OidcConfig,
    invite_token: Option<&str>,
    clear_bind: &str,
) -> Answer {
    let (email, name) = derive_profile(verified);
    let new_user = User {
        id: crate::store::new_id(),
        email,
        name,
        is_admin: false,
        has_password: false,
    };
    let session_tok = random_token();

    if let Some(inv_tok) = invite_token {
        return match app.store_ref().accept_invitation_register(
            inv_tok,
            &new_user,
            None,
            Some((&verified.issuer, &verified.subject)),
            &session_tok,
        )? {
            Ok((accepted, session_info)) => {
                tracing::info!(
                    user = %new_user.id,
                    project = %accepted.project_id,
                    "OIDC account created via invitation"
                );
                let sess_cookie = session_cookie(app, &session_tok, session_info.expires_at);
                let dest = format!("/p/{}", accepted.project_id);
                Ok(redirect(&dest, &[clear_bind.to_owned(), sess_cookie]))
            }
            Err(InvitationRefusal::EmailTaken) => Ok(redirect(
                "/?oidc_error=email_taken",
                &[clear_bind.to_owned()],
            )),
            Err(_) => Ok(redirect(
                "/?oidc_error=invitation_invalid",
                &[clear_bind.to_owned()],
            )),
        };
    }

    if config.open_signup {
        return match app.store_ref().create_oidc_user_and_session(
            &new_user,
            &verified.issuer,
            &verified.subject,
            &session_tok,
        )? {
            Ok(session_info) => {
                tracing::info!(user = %new_user.id, "OIDC account created via open sign-up");
                let sess_cookie = session_cookie(app, &session_tok, session_info.expires_at);
                Ok(redirect("/", &[clear_bind.to_owned(), sess_cookie]))
            }
            Err(Refusal::EmailTaken) => Ok(redirect(
                "/?oidc_error=email_taken",
                &[clear_bind.to_owned()],
            )),
            Err(_) => Ok(redirect(
                "/?oidc_error=auth_failed",
                &[clear_bind.to_owned()],
            )),
        };
    }

    Ok(redirect(
        "/?oidc_error=invitation_required",
        &[clear_bind.to_owned()],
    ))
}

/// Derives a valid, length-bounded email and display name from verified ID token claims.
fn derive_profile(id: &oidc::VerifiedIdentity) -> (String, String) {
    let email = id
        .email
        .as_deref()
        .map(|e| e.trim().to_lowercase())
        .filter(|e| {
            e.len() <= EMAIL_MAX
                && e.split_once('@')
                    .is_some_and(|(l, d)| !l.is_empty() && !d.is_empty())
                && !e.chars().any(|c| c.is_whitespace() || c.is_control())
        })
        .unwrap_or_else(|| {
            let mut hasher = Sha256::new();
            hasher.update(id.issuer.as_bytes());
            hasher.update(b"\0");
            hasher.update(id.subject.as_bytes());
            let digest = hex(&hasher.finalize());
            format!("oidc-{}@oidc.invalid", &digest[..16])
        });

    let clean_name: String = id
        .name
        .as_deref()
        .unwrap_or("")
        .trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(NAME_MAX)
        .collect();
    let name = if clean_name.is_empty() {
        email.chars().take(NAME_MAX).collect()
    } else {
        clean_name
    };
    (email, name)
}
