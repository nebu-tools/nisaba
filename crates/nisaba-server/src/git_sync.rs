//! Two-way GitHub repository synchronization engine.
//!
//! Each connected project gets an isolated clone directory at
//! `DATA/git/{project_id}` with a dedicated manifest key `git-{project_id}`,
//! completely separate from `DATA/projects/{project_id}` and usable by
//! non-admin project owners without `NISABA_PROJECTS_ROOT`.
//!
//! Security invariants:
//! - Only `https://` repository URLs without embedded credentials are accepted
//!   in production (local `file://` bare repos are only accepted when
//!   `allow_local` is explicitly enabled in tests).
//! - GitHub PATs are passed strictly via `GIT_CONFIG_COUNT=1` /
//!   `GIT_CONFIG_KEY_0=http.extraheader` / `GIT_CONFIG_VALUE_0` environment
//!   variables — never in CLI arguments, never in `.git/config`, never in API
//!   responses, and always redacted from git stderr before returning or logging.
//! - Every `git` subprocess runs with `GIT_TERMINAL_PROMPT=0`,
//!   `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`,
//!   `-c core.symlinks=false`, `-c core.hooksPath=/dev/null`,
//!   `-c protocol.file.allow=never` (in production), and a 60-second timeout.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine as _;

use crate::api::{FileEntry, GitPushResult, GitStatus};
use crate::project;
use crate::store::{ProjectGitRecord, SavedToken, Store, StoreError, now_secs};
use crate::workspace_disk;

const GIT_TIMEOUT: Duration = Duration::from_secs(60);
const URL_MAX: usize = 2048;
const BRANCH_MAX: usize = 200;
const MESSAGE_MAX: usize = 500;

/// Per-project async mutexes so concurrent Git operations on the same project
/// serialize cleanly without hitting `.git/index.lock` races.
#[derive(Default)]
pub struct GitLocks {
    inner: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
}

impl GitLocks {
    #[must_use]
    pub fn lock_for(&self, project_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut map = self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        Arc::clone(
            map.entry(project_id.to_owned())
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
        )
    }

    pub fn remove(&self, project_id: &str) {
        let mut map = self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        map.remove(project_id);
    }
}

/// Errors produced by Git sync operations.
#[derive(Debug)]
pub enum GitError {
    Field {
        field: &'static str,
        message: String,
    },
    NotConnected,
    Behind(String),
    Failed(String),
    Store(StoreError),
}

impl From<StoreError> for GitError {
    fn from(e: StoreError) -> Self {
        Self::Store(e)
    }
}

/// Returns the isolated clone directory `DATA/git/{project_id}`.
#[must_use]
pub fn clone_dir(data_dir: &Path, project_id: &str) -> PathBuf {
    data_dir.join("git").join(project_id)
}

/// Returns the dedicated manifest key `git-{project_id}` so Git sync never
/// collides with `DATA/projects/{project_id}` disk reconciliation.
#[must_use]
pub fn manifest_key(project_id: &str) -> String {
    format!("git-{project_id}")
}

/// Validates a production repository URL: strictly `https://` with valid host
/// and path, no whitespace or control characters, no leading `-`, and no
/// embedded credentials (`user:pass@`).
pub fn validate_repo_url(raw: &str) -> Result<String, String> {
    if raw.is_empty() || raw.len() > URL_MAX {
        return Err(format!("repository URL must be 1 to {URL_MAX} bytes"));
    }
    if raw.starts_with('-') {
        return Err("repository URL must not start with '-'".into());
    }
    if raw
        .chars()
        .any(|c| c.is_whitespace() || c.is_control() || c == '\\')
    {
        return Err("repository URL must not contain whitespace or control characters".into());
    }
    let parsed =
        url::Url::parse(raw).map_err(|_| "repository URL is not a valid URL".to_owned())?;
    if parsed.scheme() != "https" {
        return Err("only https:// repository URLs are allowed".into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(
            "repository URL must not contain embedded credentials; use the token field instead"
                .into(),
        );
    }
    // Reject bare `@` in authority (e.g. `https://@github.com/org/repo`) and
    // dot segments in the raw path before `url::Url` normalizes them away.
    if let Some(after_scheme) = raw.strip_prefix("https://") {
        let (authority, raw_path) = after_scheme
            .split_once('/')
            .map_or((after_scheme, ""), |(a, p)| (a, p));
        if authority.contains('@') {
            return Err(
                "repository URL must not contain embedded credentials; use the token field instead"
                    .into(),
            );
        }
        if raw_path.split('/').any(|s| s == "." || s == "..") {
            return Err("repository URL must not contain '.' or '..' path segments".into());
        }
    }
    let host = parsed.host_str().unwrap_or("");
    if host.is_empty() {
        return Err("repository URL must include a host".into());
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("repository URL must not contain query parameters or fragments".into());
    }
    let path = parsed.path();
    let segments: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    if segments.is_empty() || segments.iter().any(|s| *s == "." || *s == "..") {
        return Err("repository URL must include a valid repository path".into());
    }
    Ok(raw.to_owned())
}

/// Validates a repository URL, optionally accepting `file://` local bare repos
/// when `allow_local` is enabled (tests only).
pub(crate) fn validate_repo_url_with_local(raw: &str, allow_local: bool) -> Result<String, String> {
    if allow_local && raw.starts_with("file://") {
        if raw.len() > URL_MAX {
            return Err(format!("repository URL must be 1 to {URL_MAX} bytes"));
        }
        if raw.chars().any(|c| c.is_whitespace() || c.is_control()) {
            return Err("repository URL must not contain whitespace or control characters".into());
        }
        let parsed = url::Url::parse(raw)
            .map_err(|_| "repository URL is not a valid file URL".to_owned())?;
        if parsed.scheme() != "file" {
            return Err("invalid file URL".into());
        }
        if raw
            .strip_prefix("file://")
            .is_some_and(|p| p.split('/').any(|s| s == ".."))
        {
            return Err("repository URL must not contain '..' segments".into());
        }
        let path = parsed
            .to_file_path()
            .map_err(|()| "repository file URL is not a valid local path".to_owned())?;
        if !path.is_dir() {
            return Err("local bare repository directory does not exist".into());
        }
        return Ok(raw.to_owned());
    }
    validate_repo_url(raw)
}

/// Validates a Git branch name against injection and ref-syntax hazards.
pub fn validate_branch(raw: &str) -> Result<String, String> {
    if raw.is_empty() || raw.chars().count() > BRANCH_MAX {
        return Err(format!("branch name must be 1 to {BRANCH_MAX} characters"));
    }
    if raw.starts_with('-') {
        return Err("branch name must not start with '-'".into());
    }
    if raw.starts_with('/') || raw.ends_with('/') || raw.contains("//") {
        return Err("branch name has an invalid slash".into());
    }
    if raw.starts_with('.')
        || raw.ends_with('.')
        || Path::new(raw)
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("lock"))
    {
        return Err("branch name must not start or end with '.' or '.lock'".into());
    }
    if raw.contains("..") || raw.contains("@{") {
        return Err("branch name must not contain '..' or '@{'".into());
    }
    if raw.chars().any(|c| {
        c.is_whitespace() || c.is_control() || matches!(c, '~' | '^' | ':' | '\\' | '*' | '?' | '[')
    }) {
        return Err("branch name contains forbidden characters".into());
    }
    Ok(raw.to_owned())
}

/// Validates an optional subdirectory inside the repository.
pub fn validate_subdir(raw: Option<&str>) -> Result<Option<String>, String> {
    let Some(s) = raw else {
        return Ok(None);
    };
    if s.is_empty() {
        return Ok(None);
    }
    let checked = project::check_path(s)?;
    if checked
        .split('/')
        .any(|seg| seg.eq_ignore_ascii_case(".git"))
    {
        return Err("subdirectory must not target .git".into());
    }
    Ok(Some(checked))
}

/// Validates a commit message for `git commit -m`.
pub fn validate_commit_message(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().count() > MESSAGE_MAX {
        return Err(format!(
            "commit message must be 1 to {MESSAGE_MAX} characters"
        ));
    }
    if trimmed
        .chars()
        .any(|c| c.is_control() && c != '\n' && c != '\t')
    {
        return Err("commit message must not contain control characters".into());
    }
    Ok(trimmed.to_owned())
}

/// Validates an optional GitHub PAT token (rejecting control characters).
pub fn validate_token(raw: Option<&str>) -> Result<Option<String>, String> {
    let Some(s) = raw else {
        return Ok(None);
    };
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.len() > 1024 || trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("token must not contain whitespace or control characters".into());
    }
    Ok(Some(trimmed.to_owned()))
}

/// Redacts a token and its HTTP Basic base64 encoding from git output.
#[must_use]
pub fn redact_secrets(text: &str, token: Option<&str>) -> String {
    let mut out = text.to_owned();
    if let Some(tok) = token.filter(|t| !t.is_empty()) {
        out = out.replace(tok, "[REDACTED]");
        let basic =
            base64::engine::general_purpose::STANDARD.encode(format!("x-access-token:{tok}"));
        out = out.replace(&basic, "[REDACTED]");
    }
    // Defensively scrub any leaked `AUTHORIZATION: basic <token>` line.
    if out.to_ascii_lowercase().contains("authorization:") {
        let mut cleaned = Vec::new();
        for line in out.lines() {
            if line.to_ascii_lowercase().contains("authorization:") {
                cleaned.push("[REDACTED AUTH HEADER]".to_owned());
            } else {
                cleaned.push(line.to_owned());
            }
        }
        out = cleaned.join("\n");
    }
    out
}

/// Resolves the target directory (`clone_dir` or `clone_dir/subdir`), refusing
/// any symlink along the subdir components.
pub fn resolve_target_dir(clone: &Path, subdir: Option<&str>) -> Result<PathBuf, String> {
    let Some(sub) = validate_subdir(subdir)? else {
        return Ok(clone.to_path_buf());
    };
    let clone_canon = std::fs::canonicalize(clone)
        .map_err(|e| format!("cannot resolve git clone dir {}: {e}", clone.display()))?;
    let mut cur = clone_canon.clone();
    for part in sub.split('/') {
        cur.push(part);
        match std::fs::symlink_metadata(&cur) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(format!("refusing to follow symlink at subdir {sub}"));
                }
                if !meta.is_dir() {
                    return Err(format!("subdir {sub} exists and is not a directory"));
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => break,
            Err(e) => return Err(format!("cannot inspect subdir {sub}: {e}")),
        }
    }
    Ok(clone_canon.join(sub))
}

struct GitOutput {
    status: std::process::ExitStatus,
    stdout: String,
    stderr: String,
}

async fn exec_git(
    cwd: Option<&Path>,
    args: &[&str],
    token: Option<&str>,
    allow_local: bool,
) -> Result<GitOutput, GitError> {
    let mut cmd = tokio::process::Command::new("git");
    cmd.kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("LC_ALL", "C")
        .env_remove("GIT_ASKPASS")
        .env_remove("SSH_ASKPASS")
        .env_remove("GIT_CONFIG_PARAMETERS")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE");

    if let Some(tok) = token.filter(|t| !t.is_empty()) {
        let encoded =
            base64::engine::general_purpose::STANDARD.encode(format!("x-access-token:{tok}"));
        cmd.env("GIT_CONFIG_COUNT", "1")
            .env("GIT_CONFIG_KEY_0", "http.extraheader")
            .env(
                "GIT_CONFIG_VALUE_0",
                format!("AUTHORIZATION: basic {encoded}"),
            );
    } else {
        cmd.env_remove("GIT_CONFIG_COUNT")
            .env_remove("GIT_CONFIG_KEY_0")
            .env_remove("GIT_CONFIG_VALUE_0");
    }

    let file_policy = if allow_local {
        "protocol.file.allow=always"
    } else {
        "protocol.file.allow=never"
    };
    cmd.args([
        "-c",
        "core.symlinks=false",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        file_policy,
    ]);
    cmd.args(args);
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }

    let output = tokio::time::timeout(GIT_TIMEOUT, cmd.output())
        .await
        .map_err(|_| GitError::Failed("git command timed out after 60 seconds".into()))?
        .map_err(|e| GitError::Failed(format!("failed to start git: {e}")))?;

    Ok(GitOutput {
        status: output.status,
        stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
    })
}

const BEHIND: &str = "GitHub has new commits. Pull first.";

/// Whether git refused a push because the remote moved on in the meantime.
fn is_behind(stderr: &str) -> bool {
    let said = stderr.to_ascii_lowercase();
    ["non-fast-forward", "fetch first", "[rejected]"]
        .iter()
        .any(|w| said.contains(w))
}

/// Says what a failed git command means for the person at the other end. Git's own
/// words stay in the log: they name paths on the server.
fn plain_words(stderr: &str) -> &'static str {
    let said = stderr.to_ascii_lowercase();
    let has = |words: &[&str]| words.iter().any(|w| said.contains(w));
    if has(&["remote branch", "couldn't find remote ref"]) {
        "This branch does not exist in the repository. An empty repository needs a first commit, such as a README."
    } else if has(&[
        "permission to",
        "write access",
        "error: 403",
        "protected branch",
    ]) {
        "The repository refused the change. The token needs the permission Contents: Read and write, and the branch must accept pushes."
    } else if has(&[
        "authentication failed",
        "could not read username",
        "invalid username",
        "repository not found",
        "does not exist",
        "error: 401",
        "error: 404",
    ]) {
        "The repository was not found, or the token has no access to it. Check the address and the token."
    } else if has(&[
        "could not resolve host",
        "failed to connect",
        "connection refused",
        "timed out",
    ]) {
        "The server could not reach the repository. Try again in a moment."
    } else {
        "Git could not finish. The server log has the details."
    }
}

async fn run_git(
    cwd: Option<&Path>,
    args: &[&str],
    token: Option<&str>,
    allow_local: bool,
) -> Result<String, GitError> {
    let out = exec_git(cwd, args, token, allow_local).await?;
    if !out.status.success() {
        let raw_err = if out.stderr.trim().is_empty() {
            out.stdout.trim()
        } else {
            out.stderr.trim()
        };
        let safe = redact_secrets(raw_err, token);
        let summary = if safe.is_empty() {
            format!("git exited with status {}", out.status)
        } else {
            safe
        };
        tracing::warn!(error = %summary, "git command failed");
        return Err(if is_behind(&summary) {
            GitError::Behind(BEHIND.into())
        } else {
            GitError::Failed(plain_words(&summary).into())
        });
    }
    Ok(out.stdout)
}

async fn head_sha(clone: &Path, allow_local: bool) -> Result<String, GitError> {
    let out = run_git(Some(clone), &["rev-parse", "HEAD"], None, allow_local).await?;
    Ok(out.trim().to_owned())
}

async fn clone_into_temp(
    data_dir: &Path,
    project_id: &str,
    repo_url: &str,
    branch: &str,
    token: Option<&str>,
    allow_local: bool,
) -> Result<(PathBuf, String), GitError> {
    let git_root = data_dir.join("git");
    std::fs::create_dir_all(&git_root).map_err(|e| GitError::Store(e.into()))?;
    let tmp = git_root.join(format!(".tmp-{project_id}-{:016x}", rand::random::<u64>()));
    let tmp_str = tmp
        .to_str()
        .ok_or_else(|| GitError::Failed("invalid temporary git path".into()))?;
    let res = run_git(
        None,
        &[
            "clone",
            "--depth",
            "50",
            "--single-branch",
            "--branch",
            branch,
            "--",
            repo_url,
            tmp_str,
        ],
        token,
        allow_local,
    )
    .await;
    if let Err(e) = res {
        let _ = std::fs::remove_dir_all(&tmp);
        return Err(e);
    }
    let sha = match head_sha(&tmp, allow_local).await {
        Ok(sha) => sha,
        Err(e) => {
            let _ = std::fs::remove_dir_all(&tmp);
            return Err(e);
        }
    };
    Ok((tmp, sha))
}

fn install_clone(tmp: &Path, dest: &Path) -> Result<(), GitError> {
    if dest.exists() {
        std::fs::remove_dir_all(dest).map_err(|e| GitError::Store(e.into()))?;
    }
    if let Err(e) = std::fs::rename(tmp, dest) {
        let _ = std::fs::remove_dir_all(tmp);
        return Err(GitError::Store(e.into()));
    }
    Ok(())
}

/// The token to use with the connected repository.
fn token_of(rec: &ProjectGitRecord) -> Result<Option<&str>, GitError> {
    match &rec.token {
        SavedToken::None => Ok(None),
        SavedToken::Ready(token) => Ok(Some(token)),
        SavedToken::Unreadable => Err(GitError::Failed(
            "This server cannot read the saved access token, because its secret key has changed. \
             An owner of the project has to enter a token again."
                .into(),
        )),
    }
}

/// Replaces the saved access token, after the repository accepted the new one.
pub async fn update_token(
    store: &Store,
    project_id: &str,
    token: &str,
    files: &[FileEntry],
    allow_local: bool,
) -> Result<GitStatus, GitError> {
    let invalid = |message| GitError::Field {
        field: "token",
        message,
    };
    let token = validate_token(Some(token))
        .map_err(invalid)?
        .ok_or_else(|| invalid("Enter a token.".into()))?;
    let rec = store
        .get_project_git(project_id)?
        .ok_or(GitError::NotConnected)?;
    run_git(
        None,
        &["ls-remote", "--heads", "--", &rec.repo_url, &rec.branch],
        Some(&token),
        allow_local,
    )
    .await?;
    if !store.set_git_token(project_id, &rec.repo_url, &token)? {
        return Err(GitError::NotConnected);
    }
    status(store, project_id, files)
}

/// Ensures `DATA/git/{project_id}` is present, re-cloning if missing (e.g.
/// after restoring a database backup).
async fn ensure_clone(
    store: &Store,
    rec: &ProjectGitRecord,
    allow_local: bool,
) -> Result<PathBuf, GitError> {
    let dest = clone_dir(store.dir(), &rec.project_id);
    if dest.join(".git").exists() {
        return Ok(dest);
    }
    let (tmp, _) = clone_into_temp(
        store.dir(),
        &rec.project_id,
        &rec.repo_url,
        &rec.branch,
        token_of(rec)?,
        allow_local,
    )
    .await?;
    install_clone(&tmp, &dest)?;
    Ok(dest)
}

/// Connects a project to a GitHub repository, clones the requested branch into
/// `DATA/git/{project_id}`, stores metadata in `project_git`, and returns status.
#[expect(clippy::too_many_arguments, reason = "full connect parameters")]
pub async fn connect(
    store: &Store,
    project_id: &str,
    repo_url: &str,
    branch: Option<&str>,
    subdir: Option<&str>,
    token: Option<&str>,
    files: &[FileEntry],
    allow_local: bool,
) -> Result<GitStatus, GitError> {
    let url =
        validate_repo_url_with_local(repo_url, allow_local).map_err(|message| GitError::Field {
            field: "repo_url",
            message,
        })?;
    let branch_raw = branch.filter(|b| !b.is_empty()).unwrap_or("main");
    let branch = validate_branch(branch_raw).map_err(|message| GitError::Field {
        field: "branch",
        message,
    })?;
    let subdir = validate_subdir(subdir).map_err(|message| GitError::Field {
        field: "subdir",
        message,
    })?;
    let token = validate_token(token).map_err(|message| GitError::Field {
        field: "token",
        message,
    })?;

    let (tmp, sha) = clone_into_temp(
        store.dir(),
        project_id,
        &url,
        &branch,
        token.as_deref(),
        allow_local,
    )
    .await?;

    if let Err(why) = resolve_target_dir(&tmp, subdir.as_deref()) {
        let _ = std::fs::remove_dir_all(&tmp);
        return Err(GitError::Field {
            field: "subdir",
            message: why,
        });
    }

    let dest = clone_dir(store.dir(), project_id);
    install_clone(&tmp, &dest)?;
    workspace_disk::remove_manifest(store.dir(), &manifest_key(project_id));

    let rec = store.set_project_git(
        project_id,
        &url,
        &branch,
        subdir.as_deref(),
        token.as_deref(),
        Some(&sha),
        None,
    )?;

    status_for_record(store, &rec, files)
}

/// Computes local Git status without contacting the network.
pub fn status(store: &Store, project_id: &str, files: &[FileEntry]) -> Result<GitStatus, GitError> {
    let Some(rec) = store.get_project_git(project_id)? else {
        return Ok(GitStatus {
            connected: false,
            repo_url: None,
            branch: None,
            subdir: None,
            has_token: false,
            token_unreadable: false,
            last_commit: None,
            last_synced_at: None,
            in_sync: None,
            changes: Vec::new(),
        });
    };
    status_for_record(store, &rec, files)
}

fn status_for_record(
    store: &Store,
    rec: &ProjectGitRecord,
    files: &[FileEntry],
) -> Result<GitStatus, GitError> {
    let clone = clone_dir(store.dir(), &rec.project_id);
    let (in_sync, changes) = if clone.is_dir() {
        let target = resolve_target_dir(&clone, rec.subdir.as_deref()).map_err(GitError::Failed)?;
        let st = workspace_disk::status_in_dir(
            store,
            &rec.project_id,
            &manifest_key(&rec.project_id),
            &target,
            true,
            files,
        )
        .map_err(GitError::Failed)?;
        (Some(st.in_sync), st.changes)
    } else {
        (None, Vec::new())
    };
    Ok(GitStatus {
        connected: true,
        repo_url: Some(rec.repo_url.clone()),
        branch: Some(rec.branch.clone()),
        subdir: rec.subdir.clone(),
        has_token: rec.token != SavedToken::None,
        token_unreadable: rec.token == SavedToken::Unreadable,
        last_commit: rec.last_commit.clone(),
        last_synced_at: rec.last_synced_at,
        in_sync,
        changes,
    })
}

/// Fetches the remote branch, resets `DATA/git/{project_id}` to `FETCH_HEAD`,
/// cleans untracked files, and returns `(target_dir, head_commit)`.
pub async fn fetch_and_reset(
    store: &Store,
    project_id: &str,
    allow_local: bool,
) -> Result<(PathBuf, String), GitError> {
    let rec = store
        .get_project_git(project_id)?
        .ok_or(GitError::NotConnected)?;
    let clone = ensure_clone(store, &rec, allow_local).await?;
    run_git(
        Some(&clone),
        &["fetch", "origin", &rec.branch],
        token_of(&rec)?,
        allow_local,
    )
    .await?;
    run_git(
        Some(&clone),
        &["reset", "--hard", "FETCH_HEAD"],
        None,
        allow_local,
    )
    .await?;
    run_git(Some(&clone), &["clean", "-fd"], None, allow_local).await?;
    let sha = head_sha(&clone, allow_local).await?;
    let target = resolve_target_dir(&clone, rec.subdir.as_deref()).map_err(GitError::Failed)?;
    Ok((target, sha))
}

/// Returns `(target_dir, head_commit)` for the already-cloned repo (used by reconcile).
pub async fn current_target_and_head(
    store: &Store,
    project_id: &str,
    allow_local: bool,
) -> Result<(PathBuf, Option<String>), GitError> {
    let rec = store
        .get_project_git(project_id)?
        .ok_or(GitError::NotConnected)?;
    let clone = ensure_clone(store, &rec, allow_local).await?;
    let target = resolve_target_dir(&clone, rec.subdir.as_deref()).map_err(GitError::Failed)?;
    let head = head_sha(&clone, allow_local).await.ok();
    Ok((target, head))
}

fn sanitize_git_identity(raw: &str, fallback: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|c| !c.is_control() && *c != '<' && *c != '>')
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        fallback.to_owned()
    } else {
        trimmed.to_owned()
    }
}

/// Materializes Nisaba's current files into `DATA/git/{project_id}[/<subdir>]`,
/// commits with caller attribution, and pushes to `origin HEAD:<branch>`.
#[expect(
    clippy::too_many_lines,
    reason = "sequential fetch, materialize, stage, commit, and push with rollback"
)]
pub async fn push(
    store: &Store,
    project_id: &str,
    files: Vec<FileEntry>,
    message: &str,
    author_name: &str,
    author_email: &str,
    allow_local: bool,
) -> Result<GitPushResult, GitError> {
    let message = validate_commit_message(message).map_err(|msg| GitError::Field {
        field: "message",
        message: msg,
    })?;
    let rec = store
        .get_project_git(project_id)?
        .ok_or(GitError::NotConnected)?;
    let clone = ensure_clone(store, &rec, allow_local).await?;

    // 1. Fetch remote branch and ensure local HEAD is not behind.
    run_git(
        Some(&clone),
        &["fetch", "origin", &rec.branch],
        token_of(&rec)?,
        allow_local,
    )
    .await?;
    let behind_str = run_git(
        Some(&clone),
        &["rev-list", "--count", "HEAD..FETCH_HEAD"],
        None,
        allow_local,
    )
    .await?;
    let behind: u64 = behind_str.trim().parse().unwrap_or(0);
    if behind > 0 {
        return Err(GitError::Behind(BEHIND.into()));
    }

    let prev_head = head_sha(&clone, allow_local).await?;
    let target = resolve_target_dir(&clone, rec.subdir.as_deref()).map_err(GitError::Failed)?;

    // The clone may be ahead of what this project has merged: right after connecting,
    // after a pull whose conflicts were left open, or after a fresh clone. Writing the
    // project over it would silently undo the commits in between.
    let merged = rec.last_synced_at.is_some() && rec.last_commit.as_deref() == Some(&*prev_head);
    if !merged && !workspace_disk::is_empty_dir(&target) {
        return Err(GitError::Behind(
            "GitHub has files this project has not taken in yet. Pull first.".into(),
        ));
    }

    // 2. Materialize all current Nisaba files into the clone working tree.
    let store_mat = store.clone();
    let pid = project_id.to_owned();
    let mkey = manifest_key(project_id);
    let target_mat = target.clone();
    tokio::task::spawn_blocking(move || {
        workspace_disk::materialize_all_in_dir(&store_mat, &pid, &mkey, &target_mat, &files)
    })
    .await
    .map_err(|e| GitError::Failed(e.to_string()))?
    .map_err(GitError::Failed)?;

    // 3. Stage changes scoped to subdir or repo root.
    let add_path = rec.subdir.as_deref().unwrap_or(".");
    run_git(
        Some(&clone),
        &["add", "-A", "--", add_path],
        None,
        allow_local,
    )
    .await?;

    // 4. Check whether anything is staged.
    let diff = exec_git(
        Some(&clone),
        &["diff", "--cached", "--quiet"],
        None,
        allow_local,
    )
    .await?;
    if diff.status.success() {
        store.update_project_git_sync(project_id, Some(&prev_head), now_secs())?;
        return Ok(GitPushResult {
            pushed: false,
            commit: prev_head,
        });
    }
    if diff.status.code() != Some(1) {
        let safe = redact_secrets(diff.stderr.trim(), token_of(&rec)?);
        return Err(GitError::Failed(if safe.is_empty() {
            "git diff --cached failed".into()
        } else {
            safe
        }));
    }

    // 5. Commit with caller's name and email.
    let name_cfg = format!("user.name={}", sanitize_git_identity(author_name, "Nisaba"));
    let email_cfg = format!(
        "user.email={}",
        sanitize_git_identity(author_email, "nisaba@localhost")
    );
    run_git(
        Some(&clone),
        &["-c", &name_cfg, "-c", &email_cfg, "commit", "-m", &message],
        None,
        allow_local,
    )
    .await?;

    // 6. Push to remote; roll back the local commit on push failure so retries stay clean.
    let refspec = format!("HEAD:{}", rec.branch);
    let push_res = run_git(
        Some(&clone),
        &["push", "origin", &refspec],
        token_of(&rec)?,
        allow_local,
    )
    .await;
    if let Err(err) = push_res {
        let _ = run_git(
            Some(&clone),
            &["reset", "--hard", &prev_head],
            None,
            allow_local,
        )
        .await;
        let _ = run_git(Some(&clone), &["clean", "-fd"], None, allow_local).await;
        let _ =
            workspace_disk::snapshot_dir_manifest(store.dir(), &manifest_key(project_id), &target);
        return Err(err);
    }

    // 7. Record new HEAD commit and baseline manifest.
    let new_sha = head_sha(&clone, allow_local).await?;
    let data_dir = store.dir().to_path_buf();
    let mkey_snap = manifest_key(project_id);
    let target_snap = target.clone();
    let _ = tokio::task::spawn_blocking(move || {
        workspace_disk::snapshot_dir_manifest(&data_dir, &mkey_snap, &target_snap)
    })
    .await;
    store.update_project_git_sync(project_id, Some(&new_sha), now_secs())?;
    Ok(GitPushResult {
        pushed: true,
        commit: new_sha,
    })
}

/// Disconnects a project from GitHub and removes its isolated clone and manifest.
pub fn disconnect(store: &Store, project_id: &str) -> Result<(), GitError> {
    store.delete_project_git(project_id)?;
    let clone = clone_dir(store.dir(), project_id);
    if clone.exists() {
        let _ = std::fs::remove_dir_all(&clone);
    }
    workspace_disk::remove_manifest(store.dir(), &manifest_key(project_id));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repo_url_validation_accepts_https_and_rejects_dangerous_urls() {
        for good in [
            "https://github.com/owner/repo",
            "https://github.com/owner/repo.git",
            "https://gitlab.example.org/group/sub/paper",
        ] {
            assert_eq!(validate_repo_url(good).as_deref(), Ok(good), "{good}");
        }

        for bad in [
            "",
            "file:///tmp/repo",
            "ssh://git@github.com/owner/repo.git",
            "git@github.com:owner/repo.git",
            "http://github.com/owner/repo",
            "ext::sh -c whoami",
            "-u=evil",
            "https://user:pass@github.com/owner/repo",
            "https://token@github.com/owner/repo",
            "https://@github.com/owner/repo",
            "https://github.com/owner/repo ",
            "https://github.com/owner/repo\nfoo",
            "https://github.com/",
            "https://github.com/owner/../other",
            "https://github.com/owner/repo?foo=bar",
            "https://github.com/owner/repo#frag",
        ] {
            assert!(
                validate_repo_url(bad).is_err(),
                "expected error for {bad:?}"
            );
        }
    }

    #[test]
    fn branch_validation_rejects_flags_and_bad_ref_chars() {
        for good in ["main", "feat/paper-v2", "release_2026.1"] {
            assert_eq!(validate_branch(good).as_deref(), Ok(good), "{good}");
        }
        let too_long = "a".repeat(BRANCH_MAX + 1);
        for bad in [
            "",
            "-main",
            "--upload-pack=sh",
            "main..other",
            "main@{0}",
            "a b",
            "a\nb",
            "a~1",
            "a^2",
            "a:b",
            "a\\b",
            "a*b",
            "a?b",
            "a[0]",
            "/main",
            "main/",
            "a//b",
            ".hidden",
            "branch.lock",
            too_long.as_str(),
        ] {
            assert!(validate_branch(bad).is_err(), "expected error for {bad:?}");
        }
    }

    #[test]
    fn subdir_validation_uses_project_paths_and_forbids_dot_git() {
        assert_eq!(validate_subdir(None), Ok(None));
        assert_eq!(validate_subdir(Some("")), Ok(None));
        assert_eq!(
            validate_subdir(Some("papers/2026")),
            Ok(Some("papers/2026".to_owned()))
        );
        for bad in [
            "/abs",
            "../escape",
            "a/../b",
            ".git",
            "papers/.git",
            "a\\b",
            "a/",
        ] {
            assert!(
                validate_subdir(Some(bad)).is_err(),
                "expected error for {bad:?}"
            );
        }
    }

    #[test]
    fn failures_are_told_in_plain_words_without_server_paths() {
        for (stderr, words) in [
            (
                "Cloning into '/data/git/.tmp-p-1'...\nfatal: Remote branch main not found in upstream origin",
                "This branch does not exist",
            ),
            (
                "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
                "not found, or the token",
            ),
            (
                "remote: Permission to a/b.git denied to c.\nfatal: unable to access 'https://github.com/a/b/': The requested URL returned error: 403",
                "refused the change",
            ),
            (
                "fatal: unable to access: Could not resolve host: github.com",
                "could not reach",
            ),
            ("fatal: /data/git/x: something else", "The server log"),
        ] {
            let said = plain_words(stderr);
            assert!(said.contains(words), "{stderr} was told as {said}");
        }
        assert!(is_behind("! [rejected] HEAD -> main (fetch first)"));
        assert!(!is_behind(
            "! [remote rejected] main (protected branch hook declined)"
        ));
    }

    #[test]
    fn redacts_raw_token_and_basic_header() {
        let tok = "ghp_secret_123456789";
        let basic =
            base64::engine::general_purpose::STANDARD.encode(format!("x-access-token:{tok}"));
        let msg = format!(
            "fatal: auth failed for {tok}\nheader: {basic}\nAUTHORIZATION: basic {basic}\nend"
        );
        let safe = redact_secrets(&msg, Some(tok));
        assert!(!safe.contains(tok), "{safe}");
        assert!(!safe.contains(&basic), "{safe}");
        assert!(safe.contains("[REDACTED]"), "{safe}");
    }
}
