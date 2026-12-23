//! Project checkpoints: listing, manual creation, version inspection, and
//! non-destructive restore through the live room.

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use tower_sessions::Session as TowerSession;

use super::files::refused_update;
use super::{Answer, App, Fail, Json, Need, Path, member, valid};
use crate::api::{
    CheckpointDetail, CheckpointKind, CheckpointRestoreResult, ErrorCode, NewCheckpoint,
};
use crate::auth::AuthSession;
use crate::project;
use crate::store::CheckpointInsert;
use crate::workspace_disk;

pub async fn list(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
    Path(project): Path<String>,
) -> Answer {
    member(&app, &auth_session, &session, &project, Need::Member).await?;
    let list = app.store_ref().list_checkpoints(&project)?;
    Ok(axum::Json(list).into_response())
}

pub async fn create(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
    Path(project): Path<String>,
    Json(body): Json<NewCheckpoint>,
) -> Answer {
    let (caller, _) = member(&app, &auth_session, &session, &project, Need::Editor).await?;
    let name = valid::checkpoint_name(&body.name)?;
    let room = app.rooms().get(&project).await.map_err(refused_update)?;
    let epoch = room.epoch();
    let (frontiers, edits) = room.frontiers_and_edits();
    let checkpoint = match app.store_ref().create_checkpoint(
        &project,
        epoch,
        Some(&name),
        &frontiers,
        Some(&caller.user.id),
        CheckpointKind::Manual,
    )? {
        CheckpointInsert::Created(cp) => cp,
        CheckpointInsert::EpochMismatch => {
            return Err(Fail::new(
                ErrorCode::ProjectReplaced,
                "this project was replaced by an archive import; reload and try again",
            ));
        }
        CheckpointInsert::NotFound | CheckpointInsert::Unchanged(_) => {
            return Err(Fail::not_found("project"));
        }
    };
    app.rooms().note_checkpointed(&project, &room, edits);
    tracing::info!(project, user = %caller.user.id, checkpoint = %checkpoint.id, "checkpoint saved");
    Ok((StatusCode::CREATED, axum::Json(checkpoint)).into_response())
}

pub async fn get(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
    Path((project, checkpoint_id)): Path<(String, String)>,
) -> Answer {
    member(&app, &auth_session, &session, &project, Need::Member).await?;
    let stored = app
        .store_ref()
        .get_checkpoint(&project, &checkpoint_id)?
        .ok_or_else(|| Fail::not_found("checkpoint"))?;
    let room = app.rooms().get(&project).await.map_err(refused_update)?;
    let (files, diffs) = room
        .read(|doc| project::diff_checkpoint(doc, &stored.frontiers, stored.snapshot.as_deref()))
        .map_err(Fail::internal)?;
    Ok(axum::Json(CheckpointDetail {
        checkpoint: stored.checkpoint,
        files,
        diffs,
    })
    .into_response())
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

#[expect(clippy::too_many_lines, reason = "atomic checkpoint restore handler")]
pub async fn restore(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
    Path((project, checkpoint_id)): Path<(String, String)>,
) -> Answer {
    let (caller, _) = member(&app, &auth_session, &session, &project, Need::Editor).await?;
    let store = app.store_ref();
    let grant = store
        .grant(&caller.session_id, &project)?
        .map_err(|_| Fail::not_found("project"))?;
    let stored = store
        .get_checkpoint(&project, &checkpoint_id)?
        .ok_or_else(|| Fail::not_found("checkpoint"))?;
    let checkpoint = stored.checkpoint;
    let target_frontiers = stored.frontiers;
    let target_snapshot = stored.snapshot;
    let room = app.rooms().get(&project).await.map_err(refused_update)?;
    let room_epoch = room.epoch().to_owned();
    let store_clone = store.clone();
    let project_id = project.clone();
    let caller_id = caller.user.id.clone();
    let checkpoint_id_for_task = checkpoint.id.clone();
    let ((safety_checkpoint, safety_checkpoint_id), edits_after) = room
        .apply_atomic(&grant.access(), move |snapshot, current_frontiers, _| {
            let store = store_clone;
            let project_id = project_id;
            let caller_id = caller_id;
            let checkpoint_id_for_task = checkpoint_id_for_task;
            let room_epoch = room_epoch;
            async move {
                tokio::task::spawn_blocking(move || {
                    let update = project::build_restore_update(
                        &snapshot,
                        &target_frontiers,
                        target_snapshot.as_deref(),
                        |hash| {
                            store
                                .has_project_asset(&project_id, hash)
                                .map_err(|e| e.to_string())
                        },
                    )
                    .map_err(|e| match e {
                        project::RestoreError::MissingAsset(_) => Fail::new(
                            ErrorCode::InvalidRequest,
                            "an asset referenced by this checkpoint is no longer available",
                        ),
                        project::RestoreError::Internal(msg) => Fail::internal(msg),
                    })?;
                    let (safety_checkpoint, safety_checkpoint_id) =
                        if target_snapshot.is_none() && current_frontiers == target_frontiers {
                            (None, None)
                        } else {
                            let (created, revert_id) = match store.ensure_safety_checkpoint(
                                &project_id,
                                &room_epoch,
                                Some("Before restore"),
                                &current_frontiers,
                                Some(&caller_id),
                                CheckpointKind::Restore,
                            )? {
                                CheckpointInsert::Created(cp) => {
                                    let id = cp.id.clone();
                                    (Some(cp), Some(id))
                                }
                                CheckpointInsert::Unchanged(id) => (None, Some(id)),
                                CheckpointInsert::EpochMismatch => {
                                    return Err(Fail::new(
                                        ErrorCode::ProjectReplaced,
                                        "this project was replaced by an archive import; reload and try again",
                                    ));
                                }
                                CheckpointInsert::NotFound => {
                                    return Err(Fail::not_found("project"));
                                }
                            };
                            (
                                created,
                                revert_id.filter(|id| id != &checkpoint_id_for_task),
                            )
                        };
                    Ok::<_, Fail>((update, (safety_checkpoint, safety_checkpoint_id)))
                })
                .await
                .map_err(|e| AtomicFail(Fail::internal(e.to_string())))?
                .map_err(AtomicFail)
            }
        })
        .await
        .map_err(|e| e.0)?;
    app.rooms().note_checkpointed(&project, &room, edits_after);
    // Immediately materialize restored files to disk.
    if let Ok(Some((_, disk_path))) = app.store_ref().project_location(&project) {
        let files = room.read(project::files);
        let store_mat = app.store_ref().clone();
        let projects_root = app.projects_root().map(std::path::Path::to_path_buf);
        let pid = project.clone();
        let _ = tokio::task::spawn_blocking(move || {
            workspace_disk::materialize(
                &store_mat,
                projects_root.as_deref(),
                &pid,
                disk_path.as_deref(),
                &files,
            )
        })
        .await;
    }
    tracing::info!(project, user = %caller.user.id, checkpoint = %checkpoint.id, "checkpoint restored");
    Ok(axum::Json(CheckpointRestoreResult {
        restored: checkpoint,
        safety_checkpoint,
        safety_checkpoint_id,
    })
    .into_response())
}
