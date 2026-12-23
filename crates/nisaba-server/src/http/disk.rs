//! Disk workspace status and reconciliation endpoints.

use std::collections::BTreeSet;

use axum::extract::State;
use axum::response::IntoResponse;
use tower_sessions::Session as TowerSession;

use super::files::refused_update;
use super::{Answer, App, Fail, Json, Need, Path, member};
use crate::api::{
    CheckpointKind, DiskReconcileRequest, DiskReconcileResult, DiskResolutionAction, ErrorCode,
};
use crate::auth::AuthSession;
use crate::project;
use crate::store::CheckpointInsert;
use crate::workspace_disk;

/// `GET /api/projects/{project}/disk/status` (`Auth::Member`, no guests).
pub async fn status(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
    Path(project): Path<String>,
) -> Answer {
    member(&app, &auth_session, &session, &project, Need::Member).await?;
    let (_, disk_path) = app
        .store_ref()
        .project_location(&project)?
        .ok_or_else(|| Fail::not_found("project"))?;
    let room = app.rooms().get(&project).await.map_err(refused_update)?;
    let files = room.read(project::files);
    let store = app.store_ref().clone();
    let projects_root = app.projects_root().map(std::path::Path::to_path_buf);
    let project_id = project.clone();
    let status = tokio::task::spawn_blocking(move || {
        workspace_disk::status(
            &store,
            projects_root.as_deref(),
            &project_id,
            disk_path.as_deref(),
            &files,
        )
    })
    .await
    .map_err(Fail::internal)?
    .map_err(|msg| Fail::new(ErrorCode::InvalidRequest, msg))?;
    Ok(axum::Json(status).into_response())
}

struct AtomicFail(Fail);

impl From<nisaba_sync::SyncError> for AtomicFail {
    fn from(e: nisaba_sync::SyncError) -> Self {
        Self(refused_update(e))
    }
}

impl From<Fail> for AtomicFail {
    fn from(f: Fail) -> Self {
        Self(f)
    }
}

/// `POST /api/projects/{project}/disk/reconcile` (`Auth::Editor`, no guests).
pub async fn reconcile(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
    Path(project): Path<String>,
    Json(body): Json<DiskReconcileRequest>,
) -> Answer {
    let (caller, _) = member(&app, &auth_session, &session, &project, Need::Editor).await?;
    for (i, res) in body.resolutions.iter().enumerate() {
        project::check_path(&res.path)
            .map_err(|why| Fail::field(&format!("resolutions[{i}].path"), why))?;
    }
    let store = app.store_ref();
    let (_, disk_path) = store
        .project_location(&project)?
        .ok_or_else(|| Fail::not_found("project"))?;
    let grant = store
        .grant(&caller.session_id, &project)?
        .map_err(|_| Fail::not_found("project"))?;
    let room = app.rooms().get(&project).await.map_err(refused_update)?;
    let room_epoch = room.epoch().to_owned();
    let store_clone = store.clone();
    let projects_root = app.projects_root().map(std::path::Path::to_path_buf);
    let project_id = project.clone();
    let caller_id = caller.user.id.clone();
    let disk_path_for_task = disk_path.clone();
    let keep_nisaba_paths: BTreeSet<String> = body
        .resolutions
        .iter()
        .filter(|r| r.action == DiskResolutionAction::KeepNisaba)
        .filter_map(|r| project::check_path(&r.path).ok())
        .collect();
    let resolutions = body.resolutions;

    let ((checkpoint_id, applied), edits_after) = room
        .apply_atomic(&grant.access(), move |snapshot, current_frontiers, _| {
            let store = store_clone;
            let projects_root = projects_root;
            let project_id = project_id;
            let caller_id = caller_id;
            let disk_path = disk_path_for_task;
            let room_epoch = room_epoch;
            async move {
                tokio::task::spawn_blocking(move || {
                    let (update, applied) = workspace_disk::build_reconcile_update(
                        &store,
                        projects_root.as_deref(),
                        &project_id,
                        disk_path.as_deref(),
                        &snapshot,
                        &resolutions,
                    )
                    .map_err(|msg| Fail::new(ErrorCode::InvalidRequest, msg))?;
                    let checkpoint_id = if update.is_empty() {
                        None
                    } else {
                        match store.ensure_safety_checkpoint(
                            &project_id,
                            &room_epoch,
                            Some("Before disk reconcile"),
                            &current_frontiers,
                            Some(&caller_id),
                            CheckpointKind::Auto,
                        )? {
                            CheckpointInsert::Created(cp) => Some(cp.id),
                            CheckpointInsert::Unchanged(id) => Some(id),
                            CheckpointInsert::EpochMismatch => {
                                return Err(Fail::new(
                                    ErrorCode::ProjectReplaced,
                                    "this project was replaced by an archive import; reload and try again",
                                ));
                            }
                            CheckpointInsert::NotFound => return Err(Fail::not_found("project")),
                        }
                    };
                    Ok::<_, Fail>((update, (checkpoint_id, applied)))
                })
                .await
                .map_err(|e| AtomicFail(Fail::internal(e.to_string())))?
                .map_err(AtomicFail)
            }
        })
        .await
        .map_err(|e| e.0)?;

    app.rooms().note_checkpointed(&project, &room, edits_after);
    // Materialize the reconciled state back to disk (including any `keep_nisaba` entries).
    let files = room.read(project::files);
    let store_mat = app.store_ref().clone();
    let projects_root_mat = app.projects_root().map(std::path::Path::to_path_buf);
    let project_mat = project.clone();
    let _ = tokio::task::spawn_blocking(move || {
        workspace_disk::materialize_with_force(
            &store_mat,
            projects_root_mat.as_deref(),
            &project_mat,
            disk_path.as_deref(),
            &files,
            &keep_nisaba_paths,
        )
    })
    .await;

    Ok(axum::Json(DiskReconcileResult {
        checkpoint_id,
        applied,
    })
    .into_response())
}
