//! Project invitation links and administrator-issued password-reset links.

use std::time::Instant;

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use tower_sessions::Session as TowerSession;

use super::account::login_account;
use super::{Answer, App, Fail, Json, Need, Path, admin, member, signed_in, valid};
use crate::api::{
    AcceptInvitation, AcceptMode, CompletePasswordReset, CreatedInvitation, ErrorCode,
    NewInvitation, PasswordResetLink, User,
};
use crate::auth::{AuthSession, random_token};
use crate::limits::INVITATION_TTL;
use crate::store::{InvitationRefusal, ResetRefusal};

fn invitation_ttl_secs() -> i64 {
    i64::try_from(INVITATION_TTL.as_secs()).unwrap_or(7 * 24 * 3600)
}

fn invitation_refusal(r: InvitationRefusal) -> Fail {
    match r {
        InvitationRefusal::NotFound => Fail::not_found("invitation"),
        InvitationRefusal::Expired => {
            Fail::new(ErrorCode::InvitationExpired, "this invitation has expired")
        }
        InvitationRefusal::Used => Fail::new(
            ErrorCode::InvitationUsed,
            "this invitation has already been used",
        ),
        InvitationRefusal::EmailTaken => {
            let mut fail = Fail::new(ErrorCode::EmailTaken, "another account has this email");
            fail.0.field = Some("email".into());
            fail
        }
    }
}

fn reset_refusal(r: ResetRefusal) -> Fail {
    match r {
        ResetRefusal::NotFound => Fail::not_found("password-reset link"),
        ResetRefusal::Expired => Fail::new(
            ErrorCode::ResetExpired,
            "this password-reset link has expired",
        ),
        ResetRefusal::Used => Fail::new(
            ErrorCode::ResetUsed,
            "this password-reset link has already been used",
        ),
    }
}

pub async fn list(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
    Path(project): Path<String>,
) -> Answer {
    member(&app, &auth_session, &session, &project, Need::Owner).await?;
    let list = app.store_ref().list_invitations(&project)?;
    Ok(axum::Json(list).into_response())
}

pub async fn create(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
    Path(project): Path<String>,
    Json(body): Json<NewInvitation>,
) -> Answer {
    let (caller, _) = member(&app, &auth_session, &session, &project, Need::Owner).await?;
    let token = random_token();
    let (id, created_at, expires_at) = app.store_ref().create_invitation(
        &project,
        body.role,
        &caller.user.id,
        &token,
        invitation_ttl_secs(),
    )?;
    let url = format!("{}/invite/{token}", app.inner.public.origin());
    tracing::info!(by = %caller.user.id, project, invitation = %id, "invitation created");
    Ok((
        StatusCode::CREATED,
        axum::Json(CreatedInvitation {
            id,
            project_id: project,
            role: body.role,
            created_at,
            expires_at,
            url,
        }),
    )
        .into_response())
}

pub async fn revoke(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
    Path((project, invitation)): Path<(String, String)>,
) -> Answer {
    let (caller, _) = member(&app, &auth_session, &session, &project, Need::Owner).await?;
    match app.store_ref().revoke_invitation(&project, &invitation)? {
        Ok(()) => {
            tracing::info!(by = %caller.user.id, project, invitation, "invitation revoked");
            Ok(StatusCode::NO_CONTENT.into_response())
        }
        Err(refused) => Err(invitation_refusal(refused)),
    }
}

pub async fn get(State(app): State<App>, Path(token): Path<String>) -> Answer {
    let info = app
        .store_ref()
        .invitation_info(&token)?
        .ok_or_else(|| Fail::not_found("invitation"))?;
    Ok(axum::Json(info).into_response())
}

pub async fn accept(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
    Path(token): Path<String>,
    Json(body): Json<AcceptInvitation>,
) -> Answer {
    if let Ok(caller) = signed_in(&auth_session, &session).await {
        let accepted = app
            .store_ref()
            .accept_invitation_existing(&token, &caller.user.id)?
            .map_err(invitation_refusal)?;
        tracing::info!(
            user = %caller.user.id,
            project = %accepted.project_id,
            "invitation accepted by signed-in user"
        );
        return Ok(axum::Json(accepted).into_response());
    }

    app.store_ref()
        .check_invitation(&token)?
        .map_err(invitation_refusal)?;

    match body.mode {
        Some(AcceptMode::Register) => {
            accept_register(&app, &auth_session, &session, &token, &body).await
        }
        Some(AcceptMode::Login) => accept_login(&app, &auth_session, &session, &token, &body).await,
        None => Err(Fail::field(
            "mode",
            "sign in first, or choose register or login",
        )),
    }
}

async fn accept_register(
    app: &App,
    auth_session: &AuthSession,
    session: &TowerSession,
    token: &str,
    body: &AcceptInvitation,
) -> Answer {
    let email = valid::email("email", body.email.as_deref().unwrap_or(""))?;
    let password = body.password.as_deref().unwrap_or("");
    valid::password("password", password)?;
    let name = valid::name("name", body.name.as_deref().unwrap_or(""), Some(&email))?;
    let hash = app
        .passwords()
        .hash(password.to_owned())
        .await?
        .map_err(Fail::internal)?;
    let user = User {
        id: crate::store::new_id(),
        email,
        name,
        is_admin: false,
        has_password: true,
    };
    let accepted = app
        .store_ref()
        .accept_invitation_register(token, &user, &hash)?
        .map_err(invitation_refusal)?;
    login_account(auth_session, session, &user, &hash).await?;
    tracing::info!(
        user = %user.id,
        project = %accepted.project_id,
        "invitation accepted with new account"
    );
    Ok(axum::Json(accepted).into_response())
}

async fn accept_login(
    app: &App,
    auth_session: &AuthSession,
    session: &TowerSession,
    token: &str,
    body: &AcceptInvitation,
) -> Answer {
    let email = body.email.as_deref().unwrap_or("").trim().to_lowercase();
    let password = body.password.as_deref().unwrap_or("").to_owned();
    let passwords = app.passwords();
    if let Err(wait) = passwords.check(&email, Instant::now()) {
        return Err(Fail::new(
            ErrorCode::TooManyAttempts,
            "too many failed sign-ins for this email; wait and try again",
        )
        .retry(wait));
    }
    let found = app.store_ref().credentials(&email)?;
    let hash = found.as_ref().and_then(|(_, hash)| hash.clone());
    let matches = passwords.verify(password.clone(), hash.clone()).await?;
    let (Some((user, _)), true, Some(mut active_hash)) = (found, matches, hash) else {
        passwords.failed(&email, Instant::now());
        return Err(Fail::new(
            ErrorCode::WrongCredentials,
            "wrong email or password",
        ));
    };
    passwords.succeeded(&email);
    if passwords.outdated(&active_hash)
        && let Ok(Ok(new)) = passwords.hash(password).await
        && app
            .store_ref()
            .rehash_password(&user.id, &active_hash, &new)?
    {
        tracing::info!(user = %user.id, "stored a password hash with the current parameters");
        active_hash = new;
    }
    let accepted = app
        .store_ref()
        .accept_invitation_existing(token, &user.id)?
        .map_err(invitation_refusal)?;
    login_account(auth_session, session, &user, &active_hash).await?;
    tracing::info!(
        user = %user.id,
        project = %accepted.project_id,
        "invitation accepted after sign-in"
    );
    Ok(axum::Json(accepted).into_response())
}

pub async fn create_reset_link(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
    Path(user): Path<String>,
) -> Answer {
    let caller = admin(&auth_session, &session).await?;
    let token = random_token();
    let Some((id, expires_at)) = app.store_ref().create_password_reset(
        &user,
        &caller.user.id,
        &token,
        invitation_ttl_secs(),
    )?
    else {
        return Err(Fail::not_found("account"));
    };
    let url = format!("{}/reset/{token}", app.inner.public.origin());
    tracing::info!(by = %caller.user.id, user, reset = %id, "password-reset link created");
    Ok((
        StatusCode::CREATED,
        axum::Json(PasswordResetLink {
            id,
            expires_at,
            url,
        }),
    )
        .into_response())
}

pub async fn get_reset(State(app): State<App>, Path(token): Path<String>) -> Answer {
    let info = app
        .store_ref()
        .password_reset_info(&token)?
        .map_err(reset_refusal)?;
    Ok(axum::Json(info).into_response())
}

pub async fn complete_reset(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
    Path(token): Path<String>,
    Json(body): Json<CompletePasswordReset>,
) -> Answer {
    app.store_ref()
        .password_reset_info(&token)?
        .map_err(reset_refusal)?;
    valid::password("password", &body.password)?;
    let hash = app
        .passwords()
        .hash(body.password)
        .await?
        .map_err(Fail::internal)?;
    let user = app
        .store_ref()
        .complete_password_reset(&token, &hash)?
        .map_err(reset_refusal)?;
    login_account(&auth_session, &session, &user, &hash).await?;
    tracing::info!(user = %user.id, "password reset completed");
    Ok(axum::Json(user).into_response())
}
