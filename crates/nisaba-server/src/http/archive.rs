//! Project archive export and import HTTP handlers (DESIGN.md section 10).

use axum::extract::State;
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::IntoResponse;

use super::files::refused_update;
use super::{Answer, App, Fail, Need, Path, Query, Raw, member, signed_in, valid};
use crate::api::{ArchiveQuery, ErrorCode, ImportProjectQuery};
use crate::archive::{self, ArchiveError};
use crate::store::now_secs;

fn archive_fail(e: ArchiveError) -> Fail {
    match e {
        ArchiveError::Invalid(msg) => Fail::new(ErrorCode::InvalidRequest, msg),
        ArchiveError::TooLarge(msg) => Fail::new(ErrorCode::PayloadTooLarge, msg),
        ArchiveError::ProjectFull(msg) => Fail::new(ErrorCode::ProjectFull, msg),
    }
}

/// `GET /api/projects/{project}/archive.zip`.
pub async fn export(
    State(app): State<App>,
    headers: HeaderMap,
    Path(project): Path<String>,
    Query(q): Query<ArchiveQuery>,
) -> Answer {
    let (caller, _) = member(&app, &headers, &project, Need::Member)?;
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

/// `POST /api/projects/import`: creates a new project from a `.zip` archive.
pub async fn import_new(
    State(app): State<App>,
    headers: HeaderMap,
    Query(q): Query<ImportProjectQuery>,
    Raw(body): Raw,
) -> Answer {
    let caller = signed_in(&app, &headers)?;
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
    tracing::info!(project = %id, user = %caller.user.id, "project imported from archive");
    let project = app
        .store_ref()
        .project_for(&id, &caller.user.id)?
        .ok_or_else(|| Fail::internal("the imported project is gone"))?;
    Ok((StatusCode::CREATED, axum::Json(project)).into_response())
}

/// `POST /api/projects/{project}/import`: replaces an existing project's
/// document from a `.zip` archive (owner only).
pub async fn import_replace(
    State(app): State<App>,
    headers: HeaderMap,
    Path(project): Path<String>,
    Raw(body): Raw,
) -> Answer {
    let (caller, _) = member(&app, &headers, &project, Need::Owner)?;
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

    let room = app.rooms().get(&project).await.map_err(refused_update)?;
    let current_snapshot = room.snapshot().map_err(refused_update)?;
    let (current_frontiers, _) = room.frontiers_and_edits();

    let replaced = app.store_ref().replace_project_document(
        &project,
        &current_snapshot,
        &current_frontiers,
        &caller.user.id,
        &imported.snapshot,
        &held,
    )?;
    if replaced.is_none() {
        return Err(Fail::not_found("project"));
    }
    app.rooms().evict(&project).await;

    tracing::info!(project, user = %caller.user.id, "project replaced from archive");
    let updated = app
        .store_ref()
        .project_for(&project, &caller.user.id)?
        .ok_or_else(|| Fail::not_found("project"))?;
    Ok(axum::Json(updated).into_response())
}
