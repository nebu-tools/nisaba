//! Health, sessions, setup, sign-in and accounts using `axum-login` and `tower-sessions`.

use std::time::Instant;

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use tower_sessions::Session as TowerSession;

use super::{Answer, App, Fail, Json, Path, active_guest, admin, signed_in, valid};
use crate::api::{
    AccountChange, Credentials, ErrorCode, Health, HealthStatus, NewAccount, PasswordChange,
    Session, SetupRequest, User,
};
use crate::auth::{AuthAccount, AuthCredentials, AuthError, AuthSession};
use crate::store::{CREATED_AT_SESSION_KEY, Refusal, Setup, USER_ID_SESSION_KEY, now_secs};

pub async fn health(State(app): State<App>) -> Response {
    let status = if app.is_stopping() {
        HealthStatus::Stopping
    } else if let Err(e) = app.store_ref().healthy() {
        tracing::error!(error = %e, "the health check cannot read the database");
        HealthStatus::Failing
    } else {
        HealthStatus::Ok
    };
    let code = if status == HealthStatus::Ok {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    let body = Health {
        status,
        version: env!("CARGO_PKG_VERSION").into(),
        web_client: crate::web::built(),
        exports: app.exporter().mode(),
    };
    (code, axum::Json(body)).into_response()
}

/// Completes sign-in inside `axum-login` and records our indexed metadata keys.
pub(super) async fn login_account(
    auth_session: &AuthSession,
    session: &TowerSession,
    user: &User,
    password_hash: &str,
) -> Result<(), Fail> {
    let account = AuthAccount::from_user(user.clone(), Some(password_hash));
    auth_session.login(&account).await.map_err(Fail::internal)?;
    session
        .insert(USER_ID_SESSION_KEY, user.id.clone())
        .await
        .map_err(Fail::internal)?;
    session
        .insert(CREATED_AT_SESSION_KEY, now_secs())
        .await
        .map_err(Fail::internal)?;
    session.save().await.map_err(Fail::internal)?;
    Ok(())
}

pub async fn session(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
) -> Answer {
    let store = app.store_ref();
    let setup_needed = store.user_count()? == 0;
    let setup_code_needed = setup_needed && store.setup_code_needed()?;
    let guest = active_guest(&app, &session, None).await?;
    let user = auth_session.user().await.map(|a| a.user);
    let expires_at = if user.is_some() || guest.is_some() {
        if let Some(id) = session.id() {
            let id_str = id.to_string();
            if let Some((_, info)) = store.session(&id_str)? {
                let renewed = store.renew_session(&id_str, info)?;
                Some(renewed.unwrap_or(info.expires_at))
            } else {
                store.session_expiry(&id_str)?
            }
        } else {
            None
        }
    } else {
        None
    };
    Ok(axum::Json(Session {
        setup_needed,
        setup_code_needed,
        user,
        guest,
        expires_at,
    })
    .into_response())
}

fn setup_refusal(setup: &Setup) -> Fail {
    match setup {
        Setup::Created => Fail::internal("setup worked"),
        Setup::Taken => Fail::new(
            ErrorCode::SetupDone,
            "this server already has an administrator",
        ),
        Setup::WrongCode => Fail::new(
            ErrorCode::WrongSetupCode,
            "wrong setup code; the server printed it to its log when it started",
        ),
    }
}

pub async fn setup(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
    Json(body): Json<SetupRequest>,
) -> Answer {
    let store = app.store_ref();
    if let Some(refused) = store.setup_refused(body.setup_code.as_deref())? {
        return Err(setup_refusal(&refused));
    }
    let email = valid::email("email", &body.email)?;
    valid::password("password", &body.password)?;
    let name = valid::name("name", &body.name, Some(&email))?;
    let hash = app
        .passwords()
        .hash(body.password)
        .await?
        .map_err(Fail::internal)?;
    let user = User {
        id: crate::store::new_id(),
        email,
        name,
        is_admin: true,
        has_password: true,
    };
    match store.create_owner(&user, &hash, Some(body.setup_code.as_deref()))? {
        Setup::Created => {
            tracing::info!(user = %user.id, "the first account was made");
            login_account(&auth_session, &session, &user, &hash).await?;
            Ok((StatusCode::CREATED, axum::Json(user)).into_response())
        }
        refused => Err(setup_refusal(&refused)),
    }
}

pub async fn login(
    auth_session: AuthSession,
    session: TowerSession,
    Json(body): Json<Credentials>,
) -> Answer {
    let creds = AuthCredentials {
        email: body.email,
        password: body.password,
    };
    let account = match auth_session.authenticate(creds).await {
        Ok(Some(account)) => account,
        Ok(None) => {
            return Err(Fail::new(
                ErrorCode::WrongCredentials,
                "wrong email or password",
            ));
        }
        Err(axum_login::Error::Backend(AuthError::TooManyAttempts(wait))) => {
            return Err(Fail::new(
                ErrorCode::TooManyAttempts,
                "too many failed sign-ins for this email; wait and try again",
            )
            .retry(wait));
        }
        Err(axum_login::Error::Backend(AuthError::Busy)) => {
            return Err(Fail::from(crate::passwords::Busy));
        }
        Err(e) => return Err(Fail::internal(e)),
    };
    auth_session.login(&account).await.map_err(Fail::internal)?;
    session
        .insert(USER_ID_SESSION_KEY, account.user.id.clone())
        .await
        .map_err(Fail::internal)?;
    session
        .insert(CREATED_AT_SESSION_KEY, now_secs())
        .await
        .map_err(Fail::internal)?;
    session.save().await.map_err(Fail::internal)?;
    Ok(axum::Json(account.user).into_response())
}

pub async fn logout(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
) -> Answer {
    if let Some(id) = session.id() {
        app.store_ref().delete_session(&id.to_string())?;
    }
    let _ = auth_session.logout().await;
    let _ = session.flush().await;
    Ok(StatusCode::NO_CONTENT.into_response())
}

pub async fn logout_everywhere(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
) -> Answer {
    let caller = signed_in(&auth_session, &session).await?;
    app.store_ref().delete_sessions(&caller.user.id)?;
    let _ = auth_session.logout().await;
    let _ = session.flush().await;
    Ok(StatusCode::NO_CONTENT.into_response())
}

pub async fn rename(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
    Json(body): Json<AccountChange>,
) -> Answer {
    let caller = signed_in(&auth_session, &session).await?;
    let name = valid::name("name", &body.name, None)?;
    let user = app
        .store_ref()
        .rename_account(&caller.user.id, &name)?
        .ok_or_else(|| Fail::new(ErrorCode::NotSignedIn, "sign in first"))?;
    Ok(axum::Json(user).into_response())
}

pub async fn change_password(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
    Json(body): Json<PasswordChange>,
) -> Answer {
    let caller = signed_in(&auth_session, &session).await?;
    let passwords = app.passwords();
    let email = caller.user.email.clone();
    if let Err(wait) = passwords.check(&email, Instant::now()) {
        return Err(Fail::new(
            ErrorCode::TooManyAttempts,
            "too many wrong passwords for this account; wait and try again",
        )
        .retry(wait));
    }
    valid::password("new_password", &body.new_password)?;
    let hash = app.store_ref().password_hash(&caller.user.id)?;
    let Some(existing_hash) = hash else {
        let mut fail = Fail::new(
            ErrorCode::WrongCredentials,
            "this account has no password; ask an administrator for a reset link",
        );
        fail.0.field = Some("current_password".into());
        return Err(fail);
    };
    if !passwords
        .verify(body.current_password, Some(existing_hash))
        .await?
    {
        passwords.failed(&email, Instant::now());
        let mut fail = Fail::new(ErrorCode::WrongCredentials, "the current password is wrong");
        fail.0.field = Some("current_password".into());
        return Err(fail);
    }
    passwords.succeeded(&email);
    let new = passwords
        .hash(body.new_password)
        .await?
        .map_err(Fail::internal)?;
    app.store_ref()
        .change_password(&caller.user.id, &new, &caller.session_id)?;
    // Refresh axum-login's session_auth_hash so this active session stays valid.
    let refreshed = AuthAccount::from_user(caller.user.clone(), Some(&new));
    auth_session
        .login(&refreshed)
        .await
        .map_err(Fail::internal)?;
    session
        .insert(USER_ID_SESSION_KEY, caller.user.id.clone())
        .await
        .map_err(Fail::internal)?;
    session.save().await.map_err(Fail::internal)?;
    tracing::info!(user = %caller.user.id, "password changed");
    Ok(StatusCode::NO_CONTENT.into_response())
}

pub async fn users(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
) -> Answer {
    admin(&auth_session, &session).await?;
    Ok(axum::Json(app.store_ref().accounts()?).into_response())
}

pub async fn create_user(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
    Json(body): Json<NewAccount>,
) -> Answer {
    let caller = admin(&auth_session, &session).await?;
    let email = valid::email("email", &body.email)?;
    valid::password("password", &body.password)?;
    let name = valid::name("name", &body.name, Some(&email))?;
    let hash = app
        .passwords()
        .hash(body.password)
        .await?
        .map_err(Fail::internal)?;
    let user = User {
        id: crate::store::new_id(),
        email,
        name,
        is_admin: body.is_admin,
        has_password: true,
    };
    if app.store_ref().create_account(&user, &hash)?.is_err() {
        let mut fail = Fail::new(ErrorCode::EmailTaken, "another account has this email");
        fail.0.field = Some("email".into());
        return Err(fail);
    }
    tracing::info!(by = %caller.user.id, user = %user.id, "account made");
    Ok((StatusCode::CREATED, axum::Json(user)).into_response())
}

pub async fn delete_user(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
    Path(user): Path<String>,
) -> Answer {
    let caller = admin(&auth_session, &session).await?;
    match app.store_ref().delete_account(&user)? {
        Ok(()) => {
            tracing::info!(by = %caller.user.id, user, "account deleted");
            Ok(StatusCode::NO_CONTENT.into_response())
        }
        Err(Refusal::SoleOwner) => Err(Fail::new(
            ErrorCode::SoleOwner,
            "this account is the only owner of a project; delete its projects or give them another owner first",
        )),
        Err(Refusal::LastAdmin) => Err(Fail::new(
            ErrorCode::LastAdmin,
            "this is the last administrator; make another one first",
        )),
        Err(_) => Err(Fail::not_found("account")),
    }
}
