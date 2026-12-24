//! A person's agents: listing them, making one with its key, revoking one.

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use tower_sessions::Session as TowerSession;

use super::{Answer, App, Fail, Json, Path, signed_in, valid};
use crate::api::{AgentKey, NewAgent};
use crate::auth::{AuthSession, random_token};

pub async fn list(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
) -> Answer {
    let caller = signed_in(&auth_session, &session).await?;
    Ok(axum::Json(app.store_ref().agents(&caller.user.id)?).into_response())
}

pub async fn create(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
    Json(body): Json<NewAgent>,
) -> Answer {
    let caller = signed_in(&auth_session, &session).await?;
    let store = app.store_ref();
    let name = valid::name("name", &body.name, None)?;
    if let Some(projects) = &body.projects {
        if projects.is_empty() {
            return Err(Fail::field("projects", "choose at least one project"));
        }
        for project in projects {
            if store.role(project, &caller.user.id)?.is_none() {
                return Err(Fail::field("projects", "you are not in this project"));
            }
        }
    }
    let token = format!("nisaba_{}", random_token());
    let agent = store.create_agent(
        &caller.user.id,
        &name,
        body.access,
        body.projects.as_deref(),
        &token,
    )?;
    tracing::info!(user = %caller.user.id, agent = %agent.id, "agent created");
    let url = format!("{}/mcp", app.inner.public.origin());
    let key = AgentKey { agent, token, url };
    Ok((StatusCode::CREATED, axum::Json(key)).into_response())
}

pub async fn revoke(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
    Path(agent): Path<String>,
) -> Answer {
    let caller = signed_in(&auth_session, &session).await?;
    if !app.store_ref().revoke_agent(&caller.user.id, &agent)? {
        return Err(Fail::not_found("agent"));
    }
    tracing::info!(user = %caller.user.id, agent, "agent revoked");
    Ok(StatusCode::NO_CONTENT.into_response())
}
