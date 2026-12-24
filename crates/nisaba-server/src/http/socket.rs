//! The sync upgrade for both authenticated project members and share-link guests.

use std::sync::Arc;

use axum::extract::{State, WebSocketUpgrade};
use axum::http::HeaderMap;
use axum::response::Response;
use nisaba_sync::close;
use tower_sessions::Session as TowerSession;

use super::{Answer, App, Fail, Path, Query, active_guest, signed_in};
use crate::api::{ErrorCode, SyncQuery};
use crate::auth::AuthSession;
use crate::limits::SOCKETS_PER_ACCOUNT;

pub(super) struct SocketSlot {
    app: App,
    user: String,
}

impl SocketSlot {
    pub(super) fn take(app: &App, user: &str) -> Option<Self> {
        let mut sockets = app
            .inner
            .sockets
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let n = sockets.entry(user.to_owned()).or_default();
        if *n >= SOCKETS_PER_ACCOUNT {
            return None;
        }
        *n += 1;
        let total = sockets.values().sum();
        app.inner.open_sockets.send_replace(total);
        Some(Self {
            app: app.clone(),
            user: user.to_owned(),
        })
    }
}

impl Drop for SocketSlot {
    fn drop(&mut self) {
        let mut sockets = self
            .app
            .inner
            .sockets
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(n) = sockets.get_mut(&self.user) {
            *n -= 1;
            if *n == 0 {
                sockets.remove(&self.user);
            }
        }
        let total = sockets.values().sum();
        self.app.inner.open_sockets.send_replace(total);
    }
}

pub async fn upgrade(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
    headers: HeaderMap,
    Path(project): Path<String>,
    Query(q): Query<SyncQuery>,
    ws: Result<WebSocketUpgrade, axum::extract::ws::rejection::WebSocketUpgradeRejection>,
) -> Answer {
    if !app.inner.public.same_origin(&headers) {
        return Err(Fail::new(
            ErrorCode::CrossOrigin,
            "a sync socket must come from a page of this server",
        ));
    }
    let ws = ws.map_err(|e| Fail::new(ErrorCode::InvalidRequest, e.to_string()))?;
    let max = nisaba_sync::PART + 64;
    let ws = ws.max_message_size(max).max_frame_size(max);
    if app.is_stopping() {
        return Ok(refuse(ws, close::RESTARTING, "the server is stopping"));
    }

    // Prefer a registered project member grant; otherwise fall back to an active share-link guest.
    let grant_result = if let Ok(caller) = signed_in(&auth_session, &session).await {
        let user_grant =
            app.store_ref()
                .grant_with_epoch(&caller.session_id, &project, q.epoch.as_deref())?;
        match user_grant {
            Err(code) if code == close::NOT_FOUND => {
                if let Some(guest) = active_guest(&app, &session, Some(&project)).await? {
                    app.store_ref().grant_guest(
                        &caller.session_id,
                        &guest.id,
                        &project,
                        q.epoch.as_deref(),
                    )?
                } else {
                    Err(code)
                }
            }
            other => other,
        }
    } else if let Some(guest) = active_guest(&app, &session, Some(&project)).await?
        && let Some(sid) = session.id()
    {
        app.store_ref()
            .grant_guest(&sid.to_string(), &guest.id, &project, q.epoch.as_deref())?
    } else {
        return Ok(refuse(ws, close::SIGNED_OUT, "sign in first"));
    };

    let grant = match grant_result {
        Ok(grant) => grant,
        Err(code) if code == close::NOT_FOUND => {
            return Ok(refuse(ws, code, "no such project"));
        }
        Err(code) if code == close::REPLACED => {
            return Ok(refuse(
                ws,
                code,
                "this project was replaced by an archive import",
            ));
        }
        Err(code) => return Ok(refuse(ws, code, "sign in again")),
    };
    let Some(slot) = SocketSlot::take(&app, &grant.user.id) else {
        return Ok(refuse(
            ws,
            close::FULL,
            "too many open connections for this account",
        ));
    };
    let rooms = app.rooms().clone();
    let slot = Arc::new(slot);
    Ok(ws.on_upgrade(move |socket| async move {
        crate::sync::run(socket, rooms, project, grant).await;
        drop(slot);
    }))
}

pub(super) fn refuse(ws: WebSocketUpgrade, code: u16, reason: &'static str) -> Response {
    ws.on_upgrade(move |mut socket| async move {
        crate::sync::close_with(&mut socket, code, reason).await;
    })
}
