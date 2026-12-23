//! Revocable share links and instant guest access handlers.

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use tower_sessions::Session as TowerSession;

use super::{Answer, App, Fail, Json, Need, Path, member, valid};
use crate::api::{JoinShareRequest, JoinedShare, NewShareLink, ShareRole};
use crate::auth::{AuthSession, random_token};
use crate::store::{GUEST_SESSION_KEY, ShareRefusal};

fn to_share_role(role: crate::api::Role) -> ShareRole {
    match role {
        crate::api::Role::Editor | crate::api::Role::Owner => ShareRole::Editor,
        crate::api::Role::Commenter => ShareRole::Commenter,
        crate::api::Role::Viewer => ShareRole::Viewer,
    }
}

/// `GET /api/share/{token}` (`Auth::Anyone`).
pub async fn public_get(State(app): State<App>, Path(token): Path<String>) -> Answer {
    let info = app
        .store_ref()
        .share_link_info(&token)?
        .ok_or_else(|| Fail::not_found("share link"))?;
    Ok(axum::Json(info).into_response())
}

/// `POST /api/share/{token}/join` (`Auth::Anyone`).
pub async fn join(
    State(app): State<App>,
    session: TowerSession,
    Path(token): Path<String>,
    Json(body): Json<JoinShareRequest>,
) -> Answer {
    let name = valid::guest_name(&body.name)?;
    // Check that the link exists before touching the session store.
    let Some(info) = app.store_ref().share_link_info(&token)? else {
        return Err(Fail::not_found("share link"));
    };
    let guest_id = crate::store::new_id();
    // Ensure a session row & ID exist before inserting `share_guests.session_id`.
    let guest_placeholder = crate::api::GuestSession {
        id: guest_id.clone(),
        name: name.clone(),
        project_id: info.project_id.clone(),
        role: info.role.to_role(),
        share_link_id: String::new(),
    };
    session
        .insert(GUEST_SESSION_KEY, &guest_placeholder)
        .await
        .map_err(Fail::internal)?;
    session.save().await.map_err(Fail::internal)?;
    let session_id = session
        .id()
        .map(|id| id.to_string())
        .ok_or_else(|| Fail::internal("missing session id after save"))?;

    let guest = app
        .store_ref()
        .join_share_link(&token, &guest_id, &name, &session_id)?
        .map_err(|ShareRefusal::NotFound| Fail::not_found("share link"))?;
    // Persist the real `share_link_id` into the session record.
    session
        .insert(GUEST_SESSION_KEY, &guest)
        .await
        .map_err(Fail::internal)?;
    session.save().await.map_err(Fail::internal)?;

    tracing::info!(
        project = %guest.project_id,
        share_link = %guest.share_link_id,
        guest = %guest.id,
        "guest joined via share link"
    );
    Ok(axum::Json(JoinedShare {
        project_id: guest.project_id,
        role: to_share_role(guest.role),
        guest_id: guest.id,
        name: guest.name,
    })
    .into_response())
}

/// `GET /api/projects/{project}/share-links` (`Auth::Owner`).
pub async fn list(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
    Path(project): Path<String>,
) -> Answer {
    member(&app, &auth_session, &session, &project, Need::Owner).await?;
    let links = app.store_ref().list_share_links(&project)?;
    Ok(axum::Json(links).into_response())
}

/// `POST /api/projects/{project}/share-links` (`Auth::Owner`).
pub async fn create(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
    Path(project): Path<String>,
    Json(body): Json<NewShareLink>,
) -> Answer {
    let (caller, _) = member(&app, &auth_session, &session, &project, Need::Owner).await?;
    let label = match body.label {
        Some(raw) => valid::share_label(&raw)?,
        None => None,
    };
    let token = random_token();
    let link = app.store_ref().create_share_link(
        &project,
        body.role,
        label.as_deref(),
        &caller.user.id,
        &token,
    )?;
    tracing::info!(by = %caller.user.id, project, link = %link.id, "share link created");
    Ok((StatusCode::CREATED, axum::Json(link)).into_response())
}

/// `DELETE /api/projects/{project}/share-links/{link}` (`Auth::Owner`).
pub async fn revoke(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
    Path((project, link)): Path<(String, String)>,
) -> Answer {
    let (caller, _) = member(&app, &auth_session, &session, &project, Need::Owner).await?;
    match app.store_ref().revoke_share_link(&project, &link)? {
        Ok(()) => {
            tracing::info!(by = %caller.user.id, project, link, "share link revoked");
            Ok(StatusCode::NO_CONTENT.into_response())
        }
        Err(ShareRefusal::NotFound) => Err(Fail::not_found("share link")),
    }
}
