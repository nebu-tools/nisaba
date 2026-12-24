//! Projects and members.

use std::collections::HashSet;

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use base64::Engine as _;
use sha2::{Digest, Sha256};
use tower_sessions::Session as TowerSession;

use super::{
    Answer, App, Fail, Json, Need, Path, ProjectCaller, member, member_or_guest, signed_in, valid,
};
use crate::api::{ErrorCode, NewMember, NewProject, Project, ProjectChange, Role, RoleChange};
use crate::auth::AuthSession;
use crate::project::{self, NewFile};
use crate::store::{Refusal, hex};
use crate::workspace_disk;

/// Enriches a [`Project`] row with live `open_comments`, `pending_suggestions`,
/// and (for non-guest callers) `disk_status` summary.
async fn enrich_project(app: &App, mut p: Project, include_disk: bool) -> Project {
    let files_and_counts = match app.rooms().get(&p.id).await {
        Ok(room) => Some(room.read(|doc| {
            let counts = project::review_counts(doc);
            let files = project::files(doc);
            (counts, files)
        })),
        Err(_) => None,
    };
    if let Some(((open_comments, pending_suggestions), files)) = files_and_counts {
        p.open_comments = open_comments;
        p.pending_suggestions = pending_suggestions;
        if include_disk {
            let store = app.store_ref().clone();
            let projects_root = app.projects_root().map(std::path::Path::to_path_buf);
            let pid = p.id.clone();
            let dp = p.disk_path.clone();
            if let Ok(summary) = tokio::task::spawn_blocking(move || {
                workspace_disk::summary(
                    &store,
                    projects_root.as_deref(),
                    &pid,
                    dp.as_deref(),
                    &files,
                )
            })
            .await
            {
                p.disk_status = Some(summary);
            }
        }
    }
    p
}

pub async fn list(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
) -> Answer {
    let caller = signed_in(&auth_session, &session).await?;
    let rows = app.store_ref().projects_for(&caller.user.id)?;
    let mut enriched = Vec::with_capacity(rows.len());
    for row in rows {
        enriched.push(enrich_project(&app, row, true).await);
    }
    Ok(axum::Json(enriched).into_response())
}

#[expect(
    clippy::too_many_lines,
    reason = "validates files, entrypoint, disk_path, and materializes"
)]
pub async fn create(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
    Json(body): Json<NewProject>,
) -> Answer {
    let caller = signed_in(&auth_session, &session).await?;
    let name = valid::project_name(&body.name)?;
    let mut seen = HashSet::new();
    let mut files = Vec::new();
    let mut assets = Vec::new();
    let mut first_typ: Option<String> = None;
    for (i, file) in body.files.into_iter().enumerate() {
        let field = format!("files[{i}]");
        let path = project::check_path(&file.path)
            .map_err(|why| Fail::field(&format!("{field}.path"), why))?;
        if !seen.insert(path.clone()) {
            return Err(Fail::field(
                &format!("{field}.path"),
                format!("{path} appears twice"),
            ));
        }
        if first_typ.is_none()
            && std::path::Path::new(&path)
                .extension()
                .is_some_and(|e| e.eq_ignore_ascii_case("typ"))
        {
            first_typ = Some(path.clone());
        }
        match (file.text, file.base64) {
            (Some(text), None) => files.push(NewFile::Text { path, text }),
            (None, Some(b64)) => {
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(b64)
                    .map_err(|e| Fail::field(&format!("{field}.base64"), e.to_string()))?;
                let hash = hex(&Sha256::digest(&bytes));
                files.push(NewFile::Asset {
                    path,
                    hash: hash.clone(),
                });
                assets.push(bytes);
            }
            _ => {
                return Err(Fail::field(
                    &field,
                    "give a file either text or base64, not both or neither",
                ));
            }
        }
    }
    let disk_path = match body.disk_path {
        Some(raw) if !raw.trim().is_empty() => {
            if !caller.user.is_admin {
                return Err(Fail::new(
                    ErrorCode::Forbidden,
                    "only a server administrator may link a project to a host directory",
                ));
            }
            Some(
                workspace_disk::validate_disk_path(app.projects_root(), &raw)
                    .map_err(|why| Fail::field("disk_path", why))?,
            )
        }
        _ => None,
    };
    let mut scanned_entrypoint: Option<String> = None;
    if files.is_empty()
        && let Some(ref dp) = disk_path
    {
        let projects_root = app.projects_root().map(std::path::Path::to_path_buf);
        let dp_owned = dp.clone();
        let scanned = tokio::task::spawn_blocking(move || {
            workspace_disk::scan_existing_files(projects_root.as_deref(), &dp_owned)
        })
        .await
        .map_err(Fail::internal)?
        .map_err(|why| Fail::field("disk_path", why))?;
        files = scanned.files;
        assets = scanned.assets;
        scanned_entrypoint = scanned.default_entrypoint;
    }
    let entrypoint = match body.entrypoint {
        Some(raw) => project::check_path(&raw).map_err(|why| Fail::field("entrypoint", why))?,
        None => first_typ
            .or(scanned_entrypoint)
            .unwrap_or_else(|| "main.typ".into()),
    };
    if files.is_empty() {
        files.push(NewFile::Text {
            path: entrypoint.clone(),
            text: project::STARTER.into(),
        });
    }
    let update = project::add_files(None, files).map_err(Fail::internal)?;
    loro::LoroDoc::new()
        .import(&update)
        .map_err(Fail::internal)?;
    if update.len() > crate::limits::room().max_document {
        return Err(Fail::new(
            ErrorCode::ProjectFull,
            "these files are larger than a project's 32 MiB limit for text and history",
        ));
    }
    let store = app.store_ref();
    let mut held = Vec::new();
    for bytes in &assets {
        held.push((store.write_asset_file(bytes)?, bytes.len() as u64));
    }
    let id = format!("{:032x}", rand::random::<u128>());
    store.create_project_full(
        &id,
        &name,
        &caller.user.id,
        &entrypoint,
        disk_path.as_deref(),
        Some(&update),
        &held,
    )?;
    // Materialize initial workspace files to disk.
    if let Ok(room) = app.rooms().get(&id).await {
        let initial_files = room.read(project::files);
        let store_mat = store.clone();
        let projects_root = app.projects_root().map(std::path::Path::to_path_buf);
        let pid = id.clone();
        let dp = disk_path.clone();
        let _ = tokio::task::spawn_blocking(move || {
            workspace_disk::materialize(
                &store_mat,
                projects_root.as_deref(),
                &pid,
                dp.as_deref(),
                &initial_files,
            )
        })
        .await;
    }
    tracing::info!(project = %id, user = %caller.user.id, "project made");
    let found = store
        .project_for(&id, &caller.user.id)?
        .ok_or_else(|| Fail::internal("the new project is gone"))?;
    let found = enrich_project(&app, found, true).await;
    Ok((StatusCode::CREATED, axum::Json(found)).into_response())
}

pub async fn get(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
    Path(project): Path<String>,
) -> Answer {
    let caller = member_or_guest(&app, &auth_session, &session, &project, Need::Member).await?;
    let is_guest = matches!(caller, ProjectCaller::Guest { .. });
    let found = match caller {
        ProjectCaller::User { caller, .. } => app
            .store_ref()
            .project_for(&project, &caller.user.id)?
            .ok_or_else(|| Fail::not_found("project"))?,
        ProjectCaller::Guest { guest, .. } => app
            .store_ref()
            .project_with_role(&project, guest.role)?
            .ok_or_else(|| Fail::not_found("project"))?,
    };
    let mut found = enrich_project(&app, found, !is_guest).await;
    if is_guest {
        found.disk_path = None;
        found.disk_status = None;
    }
    Ok(axum::Json(found).into_response())
}

pub async fn update(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
    Path(project): Path<String>,
    Json(body): Json<ProjectChange>,
) -> Answer {
    let (caller, _) = member(&app, &auth_session, &session, &project, Need::Owner).await?;
    let name = match body.name {
        Some(raw) => Some(valid::project_name(&raw)?),
        None => None,
    };
    let entrypoint = match body.entrypoint {
        Some(raw) => Some(project::check_path(&raw).map_err(|why| Fail::field("entrypoint", why))?),
        None => None,
    };
    let disk_path = match body.disk_path {
        Some(raw) if raw.trim().is_empty() => Some(None),
        Some(raw) => {
            if !caller.user.is_admin {
                return Err(Fail::new(
                    ErrorCode::Forbidden,
                    "only a server administrator may link a project to a host directory",
                ));
            }
            Some(Some(
                workspace_disk::validate_disk_path(app.projects_root(), &raw)
                    .map_err(|why| Fail::field("disk_path", why))?,
            ))
        }
        None => None,
    };
    let dp_ref = disk_path.as_ref().map(|o| o.as_deref());
    app.store_ref()
        .update_project(&project, name.as_deref(), entrypoint.as_deref(), dp_ref)?;
    if disk_path.is_some()
        && let Ok(room) = app.rooms().get(&project).await
    {
        let files = room.read(project::files);
        let store_mat = app.store_ref().clone();
        let projects_root = app.projects_root().map(std::path::Path::to_path_buf);
        let pid = project.clone();
        let dp = disk_path.flatten();
        let _ = tokio::task::spawn_blocking(move || {
            workspace_disk::materialize(
                &store_mat,
                projects_root.as_deref(),
                &pid,
                dp.as_deref(),
                &files,
            )
        })
        .await;
    }
    let found = app
        .store_ref()
        .project_for(&project, &caller.user.id)?
        .ok_or_else(|| Fail::not_found("project"))?;
    Ok(axum::Json(enrich_project(&app, found, true).await).into_response())
}

pub async fn delete(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
    Path(project): Path<String>,
) -> Answer {
    let (caller, _) = member(&app, &auth_session, &session, &project, Need::Owner).await?;
    app.store_ref().delete_project(&project)?;
    app.git_locks().remove(&project);
    app.rooms().evict(&project).await;
    let data = app.store_ref().dir().to_owned();
    let id = project.clone();
    // After the room is gone, or it could write the files once more.
    tokio::task::spawn_blocking(move || workspace_disk::remove_project_files(&data, &id))
        .await
        .map_err(Fail::internal)?;
    tracing::info!(project, user = %caller.user.id, "project deleted");
    Ok(StatusCode::NO_CONTENT.into_response())
}

pub async fn members(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
    Path(project): Path<String>,
) -> Answer {
    let caller = member_or_guest(&app, &auth_session, &session, &project, Need::Member).await?;
    let mut rows = app.store_ref().members_with_guests(&project)?;
    if matches!(caller, ProjectCaller::Guest { .. }) {
        for row in &mut rows {
            row.email.clear();
        }
    }
    Ok(axum::Json(rows).into_response())
}

pub async fn add_member(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
    Path(project): Path<String>,
    Json(body): Json<NewMember>,
) -> Answer {
    member(&app, &auth_session, &session, &project, Need::Owner).await?;
    let email = valid::email("email", &body.email)?;
    match app.store_ref().add_member(&project, &email, body.role)? {
        Ok(added) => Ok((StatusCode::CREATED, axum::Json(added)).into_response()),
        Err(Refusal::AlreadyMember) => Err(Fail::new(
            ErrorCode::AlreadyMember,
            "this account is already a member of the project",
        )),
        Err(_) => Err(Fail::field("email", "no account has this email")),
    }
}

fn member_refusal(refusal: Refusal) -> Fail {
    match refusal {
        Refusal::LastOwner => Fail::new(
            ErrorCode::LastOwner,
            "The project needs an owner. Make another member an owner first, or delete the project.",
        ),
        _ => Fail::not_found("member"),
    }
}

pub async fn set_role(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
    Path((project, user)): Path<(String, String)>,
    Json(body): Json<RoleChange>,
) -> Answer {
    member(&app, &auth_session, &session, &project, Need::Owner).await?;
    match app.store_ref().set_role(&project, &user, body.role)? {
        Ok(changed) => Ok(axum::Json(changed).into_response()),
        Err(refusal) => Err(member_refusal(refusal)),
    }
}

pub async fn remove_member(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
    Path((project, user)): Path<(String, String)>,
) -> Answer {
    let (caller, role) = member(&app, &auth_session, &session, &project, Need::Member).await?;
    if role != Role::Owner && caller.user.id != user {
        return Err(Fail::new(
            ErrorCode::Forbidden,
            "only an owner may remove another member",
        ));
    }
    match app.store_ref().remove_member(&project, &user)? {
        Ok(()) => Ok(StatusCode::NO_CONTENT.into_response()),
        Err(refusal) => Err(member_refusal(refusal)),
    }
}
