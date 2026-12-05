//! Project checkpoints: listing, manual creation, version inspection, and
//! non-destructive restore through the live room.

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;

use super::files::refused_update;
use super::{Answer, App, Fail, Json, Need, Path, member, valid};
use crate::api::{
    CheckpointDetail, CheckpointKind, CheckpointRestoreResult, ErrorCode, NewCheckpoint,
};
use crate::project;

/// `GET /api/projects/{project}/checkpoints`.
pub async fn list(
    State(app): State<App>,
    headers: HeaderMap,
    Path(project): Path<String>,
) -> Answer {
    member(&app, &headers, &project, Need::Member)?;
    let list = app.store_ref().list_checkpoints(&project)?;
    Ok(axum::Json(list).into_response())
}

/// `POST /api/projects/{project}/checkpoints`.
pub async fn create(
    State(app): State<App>,
    headers: HeaderMap,
    Path(project): Path<String>,
    Json(body): Json<NewCheckpoint>,
) -> Answer {
    let (caller, _) = member(&app, &headers, &project, Need::Editor)?;
    let name = valid::checkpoint_name(&body.name)?;
    let room = app.rooms().get(&project).await.map_err(refused_update)?;
    let frontiers = room.frontiers();
    let edits = room.edits();
    let checkpoint = app
        .store_ref()
        .create_checkpoint(
            &project,
            Some(&name),
            &frontiers,
            Some(&caller.user.id),
            CheckpointKind::Manual,
        )?
        .ok_or_else(|| Fail::not_found("project"))?;
    app.rooms().note_checkpointed(&project, edits);
    tracing::info!(project, user = %caller.user.id, checkpoint = %checkpoint.id, "checkpoint saved");
    Ok((StatusCode::CREATED, axum::Json(checkpoint)).into_response())
}

/// `GET /api/projects/{project}/checkpoints/{checkpoint}`.
pub async fn get(
    State(app): State<App>,
    headers: HeaderMap,
    Path((project, checkpoint_id)): Path<(String, String)>,
) -> Answer {
    member(&app, &headers, &project, Need::Member)?;
    let (checkpoint, frontiers) = app
        .store_ref()
        .get_checkpoint(&project, &checkpoint_id)?
        .ok_or_else(|| Fail::not_found("checkpoint"))?;
    let room = app.rooms().get(&project).await.map_err(refused_update)?;
    let (files, diffs) = room
        .read(|doc| project::diff_checkpoint(doc, &frontiers))
        .map_err(Fail::internal)?;
    Ok(axum::Json(CheckpointDetail {
        checkpoint,
        files,
        diffs,
    })
    .into_response())
}

/// `POST /api/projects/{project}/checkpoints/{checkpoint}/restore`.
pub async fn restore(
    State(app): State<App>,
    headers: HeaderMap,
    Path((project, checkpoint_id)): Path<(String, String)>,
) -> Answer {
    let (caller, _) = member(&app, &headers, &project, Need::Editor)?;
    let store = app.store_ref();
    let grant = store
        .grant(&caller.token, &project)?
        .map_err(|_| Fail::not_found("project"))?;
    let (checkpoint, target_frontiers) = store
        .get_checkpoint(&project, &checkpoint_id)?
        .ok_or_else(|| Fail::not_found("checkpoint"))?;
    let room = app.rooms().get(&project).await.map_err(refused_update)?;
    let current_frontiers = room.frontiers();
    let snapshot = room.snapshot().map_err(refused_update)?;
    let update = project::build_restore_update(&snapshot, &target_frontiers, |hash| {
        store
            .has_project_asset(&project, hash)
            .map_err(|e| e.to_string())
    })
    .map_err(|e| match e {
        project::RestoreError::MissingAsset(_) => Fail::new(
            ErrorCode::InvalidRequest,
            "an asset referenced by this checkpoint is no longer available",
        ),
        project::RestoreError::Internal(msg) => Fail::internal(msg),
    })?;
    let safety_checkpoint = store.create_checkpoint_if_changed(
        &project,
        Some("Before restore"),
        &current_frontiers,
        Some(&caller.user.id),
        CheckpointKind::Restore,
    )?;
    if !update.is_empty() {
        room.apply(&update, &grant.access())
            .await
            .map_err(refused_update)?;
    }
    app.rooms().note_checkpointed(&project, room.edits());
    tracing::info!(project, user = %caller.user.id, checkpoint = %checkpoint.id, "checkpoint restored");
    Ok(axum::Json(CheckpointRestoreResult {
        restored: checkpoint,
        safety_checkpoint,
    })
    .into_response())
}
