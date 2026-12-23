//! Project archive export and import HTTP handlers.

use axum::extract::State;
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::IntoResponse;
use tower_sessions::Session as TowerSession;

use super::files::refused_update;
use super::{Answer, App, Fail, Need, Path, Query, Raw, member, signed_in, valid};
use crate::api::{ArchiveQuery, ErrorCode, ImportProjectQuery};
use crate::archive::{self, ArchiveError};
use crate::auth::AuthSession;
use crate::project;
use crate::store::now_secs;
use crate::workspace_disk;

fn archive_fail(e: ArchiveError) -> Fail {
    match e {
        ArchiveError::Invalid(msg) => Fail::new(ErrorCode::InvalidRequest, msg),
        ArchiveError::TooLarge(msg) => Fail::new(ErrorCode::PayloadTooLarge, msg),
        ArchiveError::ProjectFull(msg) => Fail::new(ErrorCode::ProjectFull, msg),
    }
}

pub async fn export(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
    Path(project): Path<String>,
    Query(q): Query<ArchiveQuery>,
) -> Answer {
    let (caller, _) = member(&app, &auth_session, &session, &project, Need::Member).await?;
    let meta = app
        .store_ref()
        .project_for(&project, &caller.user.id)?
        .ok_or_else(|| Fail::not_found("project"))?;
    let include_history = q.history.unwrap_or(true);
    let room = app.rooms().get(&project).await.map_err(refused_update)?;
    let doc_snapshot = room.snapshot().map_err(refused_update)?;
    let store = app.store_ref().clone();
    let project_id = project.clone();
    let project_name = meta.name.clone();
    let exported_at = now_secs();

    let zip_bytes = tokio::task::spawn_blocking(move || {
        let doc = loro::LoroDoc::new();
        nisaba_sync::configure_text_styles(&doc);
        doc.import(&doc_snapshot).map_err(|e| e.to_string())?;
        archive::build_archive(&doc, &project_name, exported_at, include_history, |hash| {
            store
                .project_asset(&project_id, hash)
                .map_err(|e| e.to_string())
        })
    })
    .await
    .map_err(Fail::internal)?
    .map_err(Fail::internal)?;

    let filename = archive::archive_filename(&meta.name);
    let disposition = HeaderValue::from_str(&format!("attachment; filename=\"{filename}\""))
        .unwrap_or_else(|_| HeaderValue::from_static("attachment; filename=\"project.zip\""));

    let mut response = ([(header::CONTENT_TYPE, "application/zip")], zip_bytes).into_response();
    response
        .headers_mut()
        .insert(header::CONTENT_DISPOSITION, disposition);
    Ok(response)
}

pub async fn import_new(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
    Query(q): Query<ImportProjectQuery>,
    Raw(body): Raw,
) -> Answer {
    let caller = signed_in(&auth_session, &session).await?;
    let imported = tokio::task::spawn_blocking(move || archive::parse_archive(&body))
        .await
        .map_err(Fail::internal)?
        .map_err(archive_fail)?;

    let raw_name = q
        .name
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(&imported.name);
    let name = valid::project_name(raw_name)?;

    let store = app.store_ref().clone();
    let assets = imported.assets;
    let held = tokio::task::spawn_blocking(move || {
        let mut held = Vec::with_capacity(assets.len());
        for (_hash, bytes) in &assets {
            held.push((store.write_asset_file(bytes)?, bytes.len() as u64));
        }
        Ok::<_, crate::store::StoreError>(held)
    })
    .await
    .map_err(Fail::internal)??;

    let id = format!("{:032x}", rand::random::<u128>());
    app.store_ref().create_project_with(
        &id,
        &name,
        &caller.user.id,
        Some(&imported.snapshot),
        &held,
    )?;
    if let Ok(room) = app.rooms().get(&id).await {
        let files = room.read(project::files);
        let store_mat = app.store_ref().clone();
        let projects_root = app.projects_root().map(std::path::Path::to_path_buf);
        let pid = id.clone();
        let _ = tokio::task::spawn_blocking(move || {
            workspace_disk::materialize(&store_mat, projects_root.as_deref(), &pid, None, &files)
        })
        .await;
    }
    tracing::info!(project = %id, user = %caller.user.id, "project imported from archive");
    let project = app
        .store_ref()
        .project_for(&id, &caller.user.id)?
        .ok_or_else(|| Fail::internal("the imported project is gone"))?;
    Ok((StatusCode::CREATED, axum::Json(project)).into_response())
}

pub async fn import_replace(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
    Path(project): Path<String>,
    Raw(body): Raw,
) -> Answer {
    let (caller, _) = member(&app, &auth_session, &session, &project, Need::Owner).await?;
    let imported = tokio::task::spawn_blocking(move || archive::parse_archive(&body))
        .await
        .map_err(Fail::internal)?
        .map_err(archive_fail)?;

    let store = app.store_ref().clone();
    let assets = imported.assets;
    let held = tokio::task::spawn_blocking(move || {
        let mut held = Vec::with_capacity(assets.len());
        for (_hash, bytes) in &assets {
            held.push((store.write_asset_file(bytes)?, bytes.len() as u64));
        }
        Ok::<_, crate::store::StoreError>(held)
    })
    .await
    .map_err(Fail::internal)??;

    let store = app.store_ref().clone();
    let project_id = project.clone();
    let author_id = caller.user.id.clone();
    let new_snapshot = imported.snapshot;
    let replaced = tokio::task::spawn_blocking(move || {
        store.replace_project_document(&project_id, &author_id, &new_snapshot, &held)
    })
    .await
    .map_err(Fail::internal)??;
    if replaced.is_none() {
        return Err(Fail::not_found("project"));
    }
    app.rooms().evict(&project).await;
    if let Ok(Some((_, disk_path))) = app.store_ref().project_location(&project)
        && let Ok(room) = app.rooms().get(&project).await
    {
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

    tracing::info!(project, user = %caller.user.id, "project replaced from archive");
    let updated = app
        .store_ref()
        .project_for(&project, &caller.user.id)?
        .ok_or_else(|| Fail::not_found("project"))?;
    Ok(axum::Json(updated).into_response())
}
