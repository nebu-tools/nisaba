//! Two-way GitHub repository synchronization HTTP endpoints.
//!
//! No guest sessions are permitted on any `/git*` route.

use std::collections::BTreeSet;

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use tower_sessions::Session as TowerSession;

use super::files::refused_update;
use super::{Answer, App, Caller, Fail, Json, Need, Path, member};
use crate::api::{
    CheckpointKind, DiskChangeKind, DiskReconcileRequest, DiskReconcileResult, DiskResolution,
    DiskResolutionAction, ErrorCode, GitConnectRequest, GitPullResult, GitPushRequest,
    GitTokenRequest,
};
use crate::auth::AuthSession;
use crate::git_sync::{self, GitError};
use crate::project;
use crate::store::{CheckpointInsert, now_secs};
use crate::workspace_disk;

impl From<GitError> for Fail {
    fn from(e: GitError) -> Self {
        match e {
            GitError::Field { field, message } => Self::field(field, message),
            GitError::NotConnected => Self::not_found("git connection"),
            GitError::Behind(msg) => Self::new(ErrorCode::GitBehind, msg),
            GitError::Failed(msg) => Self::new(ErrorCode::GitFailed, msg),
            GitError::Store(err) => err.into(),
        }
    }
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

/// `GET /api/projects/{project}/git` (`Auth::Member`, no guests).
pub async fn status(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
    Path(project): Path<String>,
) -> Answer {
    member(&app, &auth_session, &session, &project, Need::Member).await?;
    let lock = app.git_locks().lock_for(&project);
    let _guard = lock.lock().await;
    let room = app.rooms().get(&project).await.map_err(refused_update)?;
    let files = room.read(project::files);
    let store = app.store_ref().clone();
    let pid = project.clone();
    let st = tokio::task::spawn_blocking(move || git_sync::status(&store, &pid, &files))
        .await
        .map_err(Fail::internal)??;
    Ok(axum::Json(st).into_response())
}

/// `POST /api/projects/{project}/git` (`Auth::Owner`, no guests).
pub async fn connect(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
    Path(project): Path<String>,
    Json(body): Json<GitConnectRequest>,
) -> Answer {
    let (caller, _) = member(&app, &auth_session, &session, &project, Need::Owner).await?;
    let lock = app.git_locks().lock_for(&project);
    let _guard = lock.lock().await;
    let room = app.rooms().get(&project).await.map_err(refused_update)?;
    let files = room.read(project::files);
    let status = git_sync::connect(
        app.store_ref(),
        &project,
        &body.repo_url,
        body.branch.as_deref(),
        body.subdir.as_deref(),
        body.token.as_deref(),
        &files,
        app.allow_local_git(),
    )
    .await?;
    tracing::info!(
        project = %project,
        user = %caller.user.id,
        branch = ?status.branch,
        has_token = status.has_token,
        "git repository connected"
    );
    Ok(axum::Json(status).into_response())
}

/// `PUT /api/projects/{project}/git/token` (`Auth::Owner`, no guests).
pub async fn update_token(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
    Path(project): Path<String>,
    Json(body): Json<GitTokenRequest>,
) -> Answer {
    let (caller, _) = member(&app, &auth_session, &session, &project, Need::Owner).await?;
    let lock = app.git_locks().lock_for(&project);
    let _guard = lock.lock().await;
    let room = app.rooms().get(&project).await.map_err(refused_update)?;
    let files = room.read(project::files);
    let status = git_sync::update_token(
        app.store_ref(),
        &project,
        &body.token,
        &files,
        app.allow_local_git(),
    )
    .await?;
    tracing::info!(project = %project, user = %caller.user.id, "git access token replaced");
    Ok(axum::Json(status).into_response())
}

/// `DELETE /api/projects/{project}/git` (`Auth::Owner`, no guests).
pub async fn disconnect(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
    Path(project): Path<String>,
) -> Answer {
    let (caller, _) = member(&app, &auth_session, &session, &project, Need::Owner).await?;
    let lock = app.git_locks().lock_for(&project);
    let guard = lock.lock().await;
    let store = app.store_ref().clone();
    let pid = project.clone();
    tokio::task::spawn_blocking(move || git_sync::disconnect(&store, &pid))
        .await
        .map_err(Fail::internal)??;
    drop(guard);
    app.git_locks().remove(&project);
    tracing::info!(project = %project, user = %caller.user.id, "git repository disconnected");
    Ok(StatusCode::NO_CONTENT.into_response())
}

/// Applies `resolutions` against `target_dir` atomically inside `room`, saving
/// a safety checkpoint beforehand if any update is produced.
async fn apply_git_resolutions(
    app: &App,
    project: &str,
    caller: &Caller,
    target_dir: &std::path::Path,
    checkpoint_label: &'static str,
    resolutions: Vec<DiskResolution>,
    err_code: ErrorCode,
) -> Result<(Option<String>, u32), Fail> {
    if resolutions.is_empty() {
        return Ok((None, 0));
    }
    let store = app.store_ref();
    let grant = store
        .grant(&caller.session_id, project)?
        .map_err(|_| Fail::not_found("project"))?;
    let room = app.rooms().get(project).await.map_err(refused_update)?;
    let room_epoch = room.epoch().to_owned();
    let store_clone = store.clone();
    let pid_clone = project.to_owned();
    let caller_id = caller.user.id.clone();
    let target_dir = target_dir.to_path_buf();

    let ((checkpoint_id, applied), edits_after) = room
        .apply_atomic(&grant.access(), move |snapshot, current_frontiers, _| {
            let store = store_clone;
            let project_id = pid_clone;
            let caller_id = caller_id;
            let target_dir = target_dir;
            let room_epoch = room_epoch;
            let resolutions = resolutions.clone();
            async move {
                tokio::task::spawn_blocking(move || {
                    let (update, applied) = workspace_disk::build_reconcile_update_in_dir(
                        &store,
                        &project_id,
                        &target_dir,
                        &snapshot,
                        &resolutions,
                    )
                    .map_err(|msg| Fail::new(err_code, msg))?;
                    let checkpoint_id = if update.is_empty() {
                        None
                    } else {
                        match store.ensure_safety_checkpoint(
                            &project_id,
                            &room_epoch,
                            Some(checkpoint_label),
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

    app.rooms().note_checkpointed(project, &room, edits_after);
    Ok((checkpoint_id, applied))
}

/// `POST /api/projects/{project}/git/pull` (`Auth::Editor`, no guests).
pub async fn pull(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
    Path(project): Path<String>,
) -> Answer {
    let (caller, _) = member(&app, &auth_session, &session, &project, Need::Editor).await?;
    let lock = app.git_locks().lock_for(&project);
    let _guard = lock.lock().await;

    let store = app.store_ref();
    let room = app.rooms().get(&project).await.map_err(refused_update)?;
    let (target_dir, commit) =
        git_sync::fetch_and_reset(store, &project, app.allow_local_git()).await?;

    let files = room.read(project::files);
    let store_plan = store.clone();
    let pid_plan = project.clone();
    let mkey = git_sync::manifest_key(&project);
    let target_for_plan = target_dir.clone();
    let plan = tokio::task::spawn_blocking(move || {
        workspace_disk::plan_git_pull(&store_plan, &pid_plan, &mkey, &target_for_plan, &files)
    })
    .await
    .map_err(Fail::internal)?
    .map_err(|msg| Fail::new(ErrorCode::GitFailed, msg))?;

    if plan.has_conflicts {
        return Ok(axum::Json(GitPullResult {
            applied: 0,
            checkpoint_id: None,
            commit,
            conflicts: plan.changes,
        })
        .into_response());
    }

    let resolutions: Vec<DiskResolution> = plan
        .changes
        .iter()
        .map(|c| DiskResolution {
            path: c.path.clone(),
            action: match c.status {
                DiskChangeKind::AddedOnDisk | DiskChangeKind::ModifiedOnDisk => {
                    DiskResolutionAction::UseDisk
                }
                DiskChangeKind::DeletedOnDisk => DiskResolutionAction::Delete,
                DiskChangeKind::ModifiedInBoth => DiskResolutionAction::KeepNisaba,
            },
        })
        .collect();

    let (checkpoint_id, applied) = apply_git_resolutions(
        &app,
        &project,
        &caller,
        &target_dir,
        "Before Git pull",
        resolutions,
        ErrorCode::GitFailed,
    )
    .await?;

    // Snapshot the fetched Git tree as the new 3-way sync baseline manifest.
    let data_dir = store.dir().to_path_buf();
    let mkey_snap = git_sync::manifest_key(&project);
    let target_snap = target_dir.clone();
    tokio::task::spawn_blocking(move || {
        workspace_disk::snapshot_dir_manifest(&data_dir, &mkey_snap, &target_snap)
    })
    .await
    .map_err(Fail::internal)?
    .map_err(|msg| Fail::new(ErrorCode::GitFailed, msg))?;

    store.update_project_git_sync(&project, Some(&commit), now_secs())?;
    tracing::info!(project = %project, user = %caller.user.id, applied, commit = %commit, "git pull completed");

    Ok(axum::Json(GitPullResult {
        applied,
        checkpoint_id,
        commit,
        conflicts: Vec::new(),
    })
    .into_response())
}

/// `POST /api/projects/{project}/git/push` (`Auth::Editor`, no guests).
pub async fn push(
    State(app): State<App>,
    auth_session: AuthSession,
    session: TowerSession,
    Path(project): Path<String>,
    Json(body): Json<GitPushRequest>,
) -> Answer {
    let (caller, _) = member(&app, &auth_session, &session, &project, Need::Editor).await?;
    let lock = app.git_locks().lock_for(&project);
    let _guard = lock.lock().await;
    let room = app.rooms().get(&project).await.map_err(refused_update)?;
    let files = room.read(project::files);
    let result = git_sync::push(
        app.store_ref(),
        &project,
        files,
        &body.message,
        &caller.user.name,
        &caller.user.email,
        app.allow_local_git(),
    )
    .await?;
    tracing::info!(
        project = %project,
        user = %caller.user.id,
        pushed = result.pushed,
        commit = %result.commit,
        "git push completed"
    );
    Ok(axum::Json(result).into_response())
}

/// `POST /api/projects/{project}/git/reconcile` (`Auth::Editor`, no guests).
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
    let lock = app.git_locks().lock_for(&project);
    let _guard = lock.lock().await;

    let store = app.store_ref();
    let (target_dir, head_commit) =
        git_sync::current_target_and_head(store, &project, app.allow_local_git()).await?;

    // Reconciling marks the whole commit as merged, so no differing file may be left out.
    let room = app.rooms().get(&project).await.map_err(refused_update)?;
    let files = room.read(project::files);
    let store_plan = store.clone();
    let pid_plan = project.clone();
    let mkey_plan = git_sync::manifest_key(&project);
    let target_plan = target_dir.clone();
    let plan = tokio::task::spawn_blocking(move || {
        workspace_disk::plan_git_pull(&store_plan, &pid_plan, &mkey_plan, &target_plan, &files)
    })
    .await
    .map_err(Fail::internal)?
    .map_err(|msg| Fail::new(ErrorCode::GitFailed, msg))?;
    if let Some(open) = plan
        .changes
        .iter()
        .find(|c| !body.resolutions.iter().any(|r| r.path == c.path))
    {
        return Err(Fail::field(
            "resolutions",
            format!("choose a side for {} too, or pull again", open.path),
        ));
    }

    // Capture the Git HEAD tree as baseline manifest BEFORE overwriting keep_nisaba files on disk,
    // so a subsequent Pull before Push still sees remote == base and preserves keep_nisaba edits.
    let data_dir = store.dir().to_path_buf();
    let mkey_snap = git_sync::manifest_key(&project);
    let target_snap = target_dir.clone();
    tokio::task::spawn_blocking(move || {
        workspace_disk::snapshot_dir_manifest(&data_dir, &mkey_snap, &target_snap)
    })
    .await
    .map_err(Fail::internal)?
    .map_err(|msg| Fail::new(ErrorCode::GitFailed, msg))?;

    let keep_nisaba_paths: BTreeSet<String> = body
        .resolutions
        .iter()
        .filter(|r| r.action == DiskResolutionAction::KeepNisaba)
        .filter_map(|r| project::check_path(&r.path).ok())
        .collect();

    let (checkpoint_id, applied) = apply_git_resolutions(
        &app,
        &project,
        &caller,
        &target_dir,
        "Before Git reconcile",
        body.resolutions,
        ErrorCode::InvalidRequest,
    )
    .await?;

    // Materialize `keep_nisaba` paths back into the Git working tree while preserving
    // the HEAD baseline manifest recorded above.
    if !keep_nisaba_paths.is_empty() {
        let room = app.rooms().get(&project).await.map_err(refused_update)?;
        let files = room.read(project::files);
        let store_mat = store.clone();
        let pid_mat = project.clone();
        let mkey_mat = git_sync::manifest_key(&project);
        let _ = tokio::task::spawn_blocking(move || {
            workspace_disk::materialize_in_dir(
                &store_mat,
                &pid_mat,
                &mkey_mat,
                &target_dir,
                &files,
                &keep_nisaba_paths,
                false,
            )
        })
        .await;
    }

    store.update_project_git_sync(&project, head_commit.as_deref(), now_secs())?;
    tracing::info!(project = %project, user = %caller.user.id, applied, "git reconcile completed");

    Ok(axum::Json(DiskReconcileResult {
        checkpoint_id,
        applied,
    })
    .into_response())
}
