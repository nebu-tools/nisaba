//! Hybrid CRDT + materialized filesystem workspace directories and reconciliation.
//!
//! Every project mirrors its live files (text in `View::Written` and binary
//! assets from `DATA/assets`) into a directory on disk:
//! - When `disk_path` is unset: `DATA/projects/{project_id}/`.
//! - When `disk_path` is set (and validated inside `--projects-root`): that
//!   host directory directly (for example `/papers/my-paper` in Docker).
//!
//! A small manifest stored under `DATA/projects/.manifests/{project_id}.json`
//! (outside linked git repos) records the SHA-256 of each file Nisaba last
//! materialized so that:
//! - Deletions in Nisaba prune files Nisaba created without touching untracked
//!   host files (e.g. `README.md`, build scripts).
//! - External edits on disk are cleanly classified as `added_on_disk`,
//!   `modified_on_disk`, `modified_in_both`, or `deleted_on_disk`.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Component, Path, PathBuf};

use loro::{
    ExportMode, LoroDoc, LoroMap, LoroText, LoroValue, UpdateOptions, ValueOrContainer,
    VersionVector,
};
use sha2::{Digest, Sha256};

use crate::api::{
    DiskChangeKind, DiskFileChange, DiskResolution, DiskResolutionAction, DiskStatus, DiskSummary,
    FileEntry,
};
use crate::project::{self, FILES, NewFile};
use crate::store::{Store, hex, new_id};

const IGNORED_DIRS: &[&str] = &[".git", "target", "node_modules", ".nisaba"];
const IGNORED_FILES: &[&str] = &[".DS_Store", "Thumbs.db"];

fn is_ignored_file(name: &str) -> bool {
    IGNORED_FILES.contains(&name) || name.starts_with(".nisaba-tmp-")
}

/// Whether a project path has a counterpart on disk. Disk scans skip these names,
/// so writing them would only make files Nisaba never sees again. `.git` is also
/// refused for safety: its `config` names programs that `git` runs. The check
/// ignores case because some file systems do.
fn is_mirrored(path: &str) -> bool {
    // Common filesystems hold names of at most 255 bytes.
    if project::check_path(path).is_err() || path.split('/').any(|part| part.len() > 255) {
        return false;
    }
    let (dirs, name) = path.rsplit_once('/').unwrap_or(("", path));
    !is_git_dir(name)
        && !is_ignored_file(name)
        && !dirs
            .split('/')
            .any(|part| is_git_dir(part) || IGNORED_DIRS.contains(&part))
}

fn is_git_dir(name: &str) -> bool {
    name.eq_ignore_ascii_case(".git")
}

fn atomic_write(target: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = target
        .parent()
        .ok_or_else(|| format!("missing parent directory for {}", target.display()))?;
    let name = format!(
        ".nisaba-tmp-{}-{:016x}",
        std::process::id(),
        rand::random::<u64>()
    );
    let tmp = parent.join(name);
    if let Err(e) = std::fs::write(&tmp, bytes) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("cannot write {}: {e}", target.display()));
    }
    if let Err(e) = std::fs::rename(&tmp, target) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("cannot replace {}: {e}", target.display()));
    }
    Ok(())
}

const TEXT_EXTENSIONS: &[&str] = &[
    "typ", "bib", "yml", "yaml", "toml", "json", "csv", "txt", "md", "tex", "cls", "sty", "xml",
    "html", "css", "js", "ts", "py", "r", "sh", "csl",
];

fn is_text_extension(path: &str) -> bool {
    path.rsplit_once('.')
        .is_some_and(|(_, ext)| TEXT_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str()))
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex(&Sha256::digest(bytes))
}

fn manifest_path(data_dir: &Path, project_id: &str) -> PathBuf {
    data_dir
        .join("projects")
        .join(".manifests")
        .join(format!("{project_id}.json"))
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
struct ManifestEntry {
    hash: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    size: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    mtime_secs: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    mtime_nanos: Option<u32>,
}

impl ManifestEntry {
    fn matches_stat(&self, (size, secs, nanos): (u64, i64, u32)) -> bool {
        self.size == Some(size) && self.mtime_secs == Some(secs) && self.mtime_nanos == Some(nanos)
    }
}

#[derive(serde::Deserialize)]
#[serde(untagged)]
enum RawManifestEntry {
    Hash(String),
    Full(ManifestEntry),
}

fn file_stat(meta: &std::fs::Metadata) -> Option<(u64, i64, u32)> {
    let mtime = meta.modified().ok()?;
    let (secs, nanos) = match mtime.duration_since(std::time::UNIX_EPOCH) {
        Ok(d) => (i64::try_from(d.as_secs()).ok()?, d.subsec_nanos()),
        Err(e) => {
            let d = e.duration();
            let s = i64::try_from(d.as_secs()).ok()?;
            if d.subsec_nanos() == 0 {
                (-s, 0)
            } else {
                (-s - 1, 1_000_000_000 - d.subsec_nanos())
            }
        }
    };
    Some((meta.len(), secs, nanos))
}

fn read_manifest(data_dir: &Path, project_id: &str) -> BTreeMap<String, ManifestEntry> {
    let path = manifest_path(data_dir, project_id);
    let Ok(bytes) = std::fs::read(&path) else {
        return BTreeMap::new();
    };
    let Ok(raw) = serde_json::from_slice::<BTreeMap<String, RawManifestEntry>>(&bytes) else {
        return BTreeMap::new();
    };
    raw.into_iter()
        .map(|(k, v)| {
            let entry = match v {
                RawManifestEntry::Hash(hash) => ManifestEntry {
                    hash,
                    size: None,
                    mtime_secs: None,
                    mtime_nanos: None,
                },
                RawManifestEntry::Full(entry) => entry,
            };
            (k, entry)
        })
        .collect()
}

fn write_manifest(
    data_dir: &Path,
    project_id: &str,
    entries: &BTreeMap<String, ManifestEntry>,
) -> Result<(), String> {
    let path = manifest_path(data_dir, project_id);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("create manifest dir: {e}"))?;
    }
    let bytes = serde_json::to_vec(entries).map_err(|e| e.to_string())?;
    atomic_write(&path, &bytes).map_err(|e| format!("write manifest: {e}"))
}

/// Removes a stored manifest file if it exists (best-effort cleanup).
pub fn remove_manifest(data_dir: &Path, manifest_key: &str) {
    let _ = std::fs::remove_file(manifest_path(data_dir, manifest_key));
}

/// Records the exact SHA-256 and file stat of every non-ignored file in `dir`
/// into the manifest under `manifest_key`. Used by Git sync to record the tree
/// baseline at the last synced commit.
pub fn snapshot_dir_manifest(
    data_dir: &Path,
    manifest_key: &str,
    dir: &Path,
) -> Result<(), String> {
    let mut entries = BTreeMap::new();
    if dir.is_dir() {
        let dir_canon = std::fs::canonicalize(dir)
            .map_err(|e| format!("cannot resolve dir {}: {e}", dir.display()))?;
        let stats = scan_disk_stats(&dir_canon);
        for (rel, (abs_path, stat)) in stats {
            if let Ok(bytes) = std::fs::read(&abs_path) {
                entries.insert(
                    rel,
                    ManifestEntry {
                        hash: sha256_hex(&bytes),
                        size: stat.map(|s| s.0),
                        mtime_secs: stat.map(|s| s.1),
                        mtime_nanos: stat.map(|s| s.2),
                    },
                );
            }
        }
    }
    write_manifest(data_dir, manifest_key, &entries)
}

/// Validates a user-supplied `disk_path` against the optional `projects_root`.
/// Returns the normalized canonical path string to store in `SQLite`.
pub fn validate_disk_path(projects_root: Option<&Path>, raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return Err("disk_path must be a non-empty path without control characters".into());
    }
    let Some(root) = projects_root else {
        return Err(
            "custom disk_path is disabled; configure --projects-root / NISABA_PROJECTS_ROOT first"
                .into(),
        );
    };
    let root_canon = std::fs::canonicalize(root)
        .map_err(|e| format!("cannot access projects_root {}: {e}", root.display()))?;
    let candidate = Path::new(trimmed);
    for comp in candidate.components() {
        if matches!(comp, Component::ParentDir) {
            return Err("disk_path must not contain '..' segments".into());
        }
    }
    let joined = if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        root_canon.join(candidate)
    };
    // Canonicalize the nearest existing ancestor (without skipping symlinks) to prevent escapes.
    let mut probe = joined.as_path();
    let mut suffix = Vec::new();
    while std::fs::symlink_metadata(probe).is_err() {
        if let Some(name) = probe.file_name() {
            suffix.push(name.to_owned());
        }
        let Some(parent) = probe.parent() else {
            return Err("disk_path is invalid".into());
        };
        probe = parent;
    }
    let mut resolved =
        std::fs::canonicalize(probe).map_err(|e| format!("cannot resolve disk_path: {e}"))?;
    for part in suffix.into_iter().rev() {
        resolved.push(part);
    }
    if !resolved.starts_with(&root_canon) || resolved == root_canon {
        return Err("disk_path must be a subdirectory inside projects_root".into());
    }
    Ok(resolved.to_string_lossy().into_owned())
}

/// Checks that `rel` has no symlink in any intermediate component or the target
/// itself, and that the canonicalized nearest existing ancestor stays inside
/// `dir_canon` (strictly inside when the target exists).
fn checked_no_symlink_path(dir_canon: &Path, rel: &str) -> Result<PathBuf, String> {
    let checked = project::check_path(rel)?;
    let parts: Vec<&str> = checked.split('/').collect();
    if parts.iter().any(|part| is_git_dir(part)) {
        return Err(format!("refusing to touch git metadata at {checked}"));
    }
    let mut cur = dir_canon.to_path_buf();
    let mut deepest_existing = dir_canon.to_path_buf();
    let mut target_exists = false;

    for (idx, part) in parts.iter().enumerate() {
        cur.push(part);
        let is_last = idx + 1 == parts.len();
        match std::fs::symlink_metadata(&cur) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(format!("refusing to follow symlink at {checked}"));
                }
                if !is_last && !meta.is_dir() {
                    return Err(format!(
                        "parent path component is not a directory: {checked}"
                    ));
                }
                deepest_existing.clone_from(&cur);
                if is_last {
                    target_exists = true;
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                break;
            }
            Err(e) => {
                return Err(format!("cannot inspect {checked}: {e}"));
            }
        }
    }

    let canon = std::fs::canonicalize(&deepest_existing)
        .map_err(|e| format!("cannot canonicalize {checked}: {e}"))?;
    if !canon.starts_with(dir_canon) || (target_exists && canon == *dir_canon) {
        return Err(format!("path escapes project directory: {checked}"));
    }
    Ok(dir_canon.join(checked))
}

/// Creates missing parent directories for `rel` inside `dir_canon`, refusing any
/// symlink encountered or raced into place.
fn create_parent_dirs_no_symlink(dir_canon: &Path, rel: &str) -> Result<(), String> {
    let checked = project::check_path(rel)?;
    let parts: Vec<&str> = checked.split('/').collect();
    let mut cur = dir_canon.to_path_buf();
    for part in parts.iter().take(parts.len().saturating_sub(1)) {
        cur.push(part);
        match std::fs::create_dir(&cur) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(format!("cannot create dir {}: {e}", cur.display())),
        }
        let meta = std::fs::symlink_metadata(&cur)
            .map_err(|e| format!("cannot inspect dir {}: {e}", cur.display()))?;
        if meta.file_type().is_symlink() {
            return Err(format!(
                "refusing to traverse symlink directory at {checked}"
            ));
        }
        if !meta.is_dir() {
            return Err(format!(
                "parent path component is not a directory: {checked}"
            ));
        }
        let canon = std::fs::canonicalize(&cur)
            .map_err(|e| format!("cannot canonicalize dir {}: {e}", cur.display()))?;
        if !canon.starts_with(dir_canon) || canon == *dir_canon {
            return Err(format!(
                "parent directory escapes project directory: {checked}"
            ));
        }
    }
    Ok(())
}

/// Resolves the materialized workspace directory for a project, re-validating
/// any custom `disk_path` against the current `projects_root`.
/// Returns `(directory, linked)`.
pub fn resolve_project_dir(
    data_dir: &Path,
    projects_root: Option<&Path>,
    project_id: &str,
    disk_path: Option<&str>,
) -> Result<(PathBuf, bool), String> {
    if let Some(custom) = disk_path.filter(|s| !s.trim().is_empty()) {
        let validated = validate_disk_path(projects_root, custom)?;
        Ok((PathBuf::from(validated), true))
    } else {
        Ok((data_dir.join("projects").join(project_id), false))
    }
}

fn ensure_canonical_project_dir(
    dir: &Path,
    projects_root: Option<&Path>,
    linked: bool,
    create: bool,
) -> Result<Option<PathBuf>, String> {
    if create {
        std::fs::create_dir_all(dir)
            .map_err(|e| format!("cannot create workspace dir {}: {e}", dir.display()))?;
    } else if std::fs::symlink_metadata(dir).is_err() {
        return Ok(None);
    }
    let dir_canon = std::fs::canonicalize(dir)
        .map_err(|e| format!("cannot resolve workspace dir {}: {e}", dir.display()))?;
    if linked {
        let Some(root) = projects_root else {
            return Err(
                "custom disk_path is disabled; configure --projects-root / NISABA_PROJECTS_ROOT first"
                    .into(),
            );
        };
        let root_canon = std::fs::canonicalize(root)
            .map_err(|e| format!("cannot access projects_root {}: {e}", root.display()))?;
        if !dir_canon.starts_with(&root_canon) || dir_canon == root_canon {
            return Err("disk_path must be a subdirectory inside projects_root".into());
        }
    }
    Ok(Some(dir_canon))
}

/// Mirrors `files` (and their asset bytes) into the project's workspace directory,
/// skipping writes whose bytes already match on disk, preserving files that were
/// modified externally since the last manifest, and pruning files that Nisaba
/// previously wrote and later deleted (unless modified externally on disk).
pub fn materialize(
    store: &Store,
    projects_root: Option<&Path>,
    project_id: &str,
    disk_path: Option<&str>,
    files: &[FileEntry],
) -> Result<PathBuf, String> {
    materialize_with_force(
        store,
        projects_root,
        project_id,
        disk_path,
        files,
        &BTreeSet::new(),
    )
}

/// Like [`materialize`], but paths listed in `force_paths` overwrite externally
/// edited files on disk (used by disk reconciliation for `keep_nisaba`).
pub fn materialize_with_force(
    store: &Store,
    projects_root: Option<&Path>,
    project_id: &str,
    disk_path: Option<&str>,
    files: &[FileEntry],
    force_paths: &BTreeSet<String>,
) -> Result<PathBuf, String> {
    let (dir, linked) = resolve_project_dir(store.dir(), projects_root, project_id, disk_path)?;
    let dir_canon = ensure_canonical_project_dir(&dir, projects_root, linked, true)?
        .ok_or_else(|| format!("workspace dir {} missing after creation", dir.display()))?;
    materialize_into_canonical_dir(
        store,
        project_id,
        project_id,
        &dir_canon,
        files,
        force_paths,
        true,
    )?;
    Ok(dir_canon)
}

/// Mirrors `files` directly into `dir` using `manifest_key` for manifest tracking.
/// When `update_manifest` is `false`, files are written/pruned against the existing
/// manifest without replacing it on disk.
pub fn materialize_in_dir(
    store: &Store,
    project_id: &str,
    manifest_key: &str,
    dir: &Path,
    files: &[FileEntry],
    force_paths: &BTreeSet<String>,
    update_manifest: bool,
) -> Result<PathBuf, String> {
    std::fs::create_dir_all(dir)
        .map_err(|e| format!("cannot create workspace dir {}: {e}", dir.display()))?;
    let dir_canon = std::fs::canonicalize(dir)
        .map_err(|e| format!("cannot resolve workspace dir {}: {e}", dir.display()))?;
    materialize_into_canonical_dir(
        store,
        project_id,
        manifest_key,
        &dir_canon,
        files,
        force_paths,
        update_manifest,
    )?;
    Ok(dir_canon)
}

/// Mirrors every file in `files` into `dir`, forcing overwrites for all current
/// project paths and pruning any previously tracked manifest paths deleted in Nisaba.
pub fn materialize_all_in_dir(
    store: &Store,
    project_id: &str,
    manifest_key: &str,
    dir: &Path,
    files: &[FileEntry],
) -> Result<PathBuf, String> {
    let mut force_paths: BTreeSet<String> = files.iter().map(|f| f.path.clone()).collect();
    for old in read_manifest(store.dir(), manifest_key).into_keys() {
        force_paths.insert(old);
    }
    materialize_in_dir(
        store,
        project_id,
        manifest_key,
        dir,
        files,
        &force_paths,
        true,
    )
}

fn materialize_into_canonical_dir(
    store: &Store,
    project_id: &str,
    manifest_key: &str,
    dir_canon: &Path,
    files: &[FileEntry],
    force_paths: &BTreeSet<String>,
    update_manifest: bool,
) -> Result<(), String> {
    let prev = read_manifest(store.dir(), manifest_key);
    let mut next: BTreeMap<String, ManifestEntry> = BTreeMap::new();
    let mut written_paths: BTreeSet<String> = BTreeSet::new();

    // One file that cannot be written must not keep the others off the disk.
    let mut failed = None;
    for file in files.iter().filter(|f| is_mirrored(&f.path)) {
        let force = force_paths.contains(&file.path);
        let before = prev.get(&file.path);
        match mirror_file(store, project_id, dir_canon, file, before, force) {
            Ok(Mirrored::Unavailable) => {}
            Ok(Mirrored::Kept(entry)) => {
                written_paths.insert(file.path.clone());
                next.extend(entry.map(|e| (file.path.clone(), e)));
            }
            Err(e) => {
                written_paths.insert(file.path.clone());
                next.extend(before.map(|e| (file.path.clone(), e.clone())));
                failed.get_or_insert(e);
            }
        }
    }

    // Remove files previously materialized by Nisaba that are no longer in the document,
    // unless they were externally modified on disk since the last manifest.
    for (old_rel, prev_entry) in &prev {
        if !written_paths.contains(old_rel) && is_mirrored(old_rel) {
            let old_path = checked_no_symlink_path(dir_canon, old_rel)?;
            if std::fs::symlink_metadata(&old_path)
                .ok()
                .is_some_and(|m| m.is_file())
            {
                let matches_manifest = std::fs::read(&old_path)
                    .ok()
                    .is_some_and(|b| sha256_hex(&b) == prev_entry.hash);
                if matches_manifest || force_paths.contains(old_rel) {
                    let _ = std::fs::remove_file(&old_path);
                    clean_empty_parents(&old_path, dir_canon);
                }
            }
        }
    }

    if update_manifest {
        write_manifest(store.dir(), manifest_key, &next)?;
    }
    failed.map_or(Ok(()), Err)
}

enum Mirrored {
    /// The content is not in the store, so there is nothing to mirror.
    Unavailable,
    /// The file is on disk, with its manifest entry. An external edit nobody
    /// recorded before has none.
    Kept(Option<ManifestEntry>),
}

/// Writes one file unless the disk already has it or holds an external edit.
fn mirror_file(
    store: &Store,
    project_id: &str,
    dir_canon: &Path,
    file: &FileEntry,
    before: Option<&ManifestEntry>,
    force: bool,
) -> Result<Mirrored, String> {
    let target = checked_no_symlink_path(dir_canon, &file.path)?;
    let bytes = match (&file.text, &file.hash) {
        (Some(text), _) => text.as_bytes().to_vec(),
        (None, Some(hash)) => match store
            .project_asset(project_id, hash)
            .map_err(|e| e.to_string())?
        {
            Some(b) => b,
            None => return Ok(Mirrored::Unavailable),
        },
        (None, None) => return Ok(Mirrored::Unavailable),
    };
    let digest = sha256_hex(&bytes);
    let on_disk = std::fs::symlink_metadata(&target)
        .ok()
        .filter(std::fs::Metadata::is_file)
        .and_then(|_| std::fs::read(&target).ok())
        .map(|existing| sha256_hex(&existing));
    if on_disk.as_ref() != Some(&digest) {
        if let Some(disk) = &on_disk
            && !force
            && before.is_none_or(|e| e.hash != *disk)
        {
            // Differs from both the manifest and Nisaba: preserve the
            // external edit for explicit reconciliation.
            return Ok(Mirrored::Kept(before.cloned()));
        }
        create_parent_dirs_no_symlink(dir_canon, &file.path)?;
        atomic_write(&checked_no_symlink_path(dir_canon, &file.path)?, &bytes)?;
    }
    let stat = std::fs::symlink_metadata(&target)
        .ok()
        .and_then(|m| file_stat(&m));
    Ok(Mirrored::Kept(Some(ManifestEntry {
        hash: digest,
        size: stat.map(|s| s.0),
        mtime_secs: stat.map(|s| s.1),
        mtime_nanos: stat.map(|s| s.2),
    })))
}

/// Removes the server's own copy of a deleted project. A linked host folder stays.
pub fn remove_project_files(data_dir: &Path, project_id: &str) {
    let dir = data_dir.join("projects").join(project_id);
    if let Err(e) = std::fs::remove_dir_all(&dir)
        && e.kind() != std::io::ErrorKind::NotFound
    {
        tracing::warn!(project_id, error = %e, "cannot remove the files of a deleted project");
    }
    remove_manifest(data_dir, project_id);
}

fn clean_empty_parents(file: &Path, stop_at: &Path) {
    let mut cur = file.parent();
    while let Some(dir) = cur {
        if dir == stop_at || !dir.starts_with(stop_at) {
            break;
        }
        let Ok(meta) = std::fs::symlink_metadata(dir) else {
            break;
        };
        if meta.file_type().is_symlink() || !meta.is_dir() {
            break;
        }
        let is_empty = std::fs::read_dir(dir)
            .ok()
            .is_some_and(|mut it| it.next().is_none());
        if !is_empty {
            break;
        }
        if std::fs::remove_dir(dir).is_err() {
            break;
        }
        cur = dir.parent();
    }
}

/// Recursively collects regular non-ignored files under `dir` as relative `/` paths.
fn scan_disk(dir: &Path) -> BTreeMap<String, Vec<u8>> {
    let mut out = BTreeMap::new();
    if !dir.is_dir() {
        return out;
    }
    scan_dir(dir, dir, &mut out);
    out
}

fn scan_disk_bounded(
    dir: &Path,
    max_files: usize,
    max_total_bytes: u64,
    max_file_bytes: usize,
) -> Result<BTreeMap<String, Vec<u8>>, String> {
    let mut out = BTreeMap::new();
    let mut total_bytes = 0u64;
    if !dir.is_dir() {
        return Ok(out);
    }
    scan_dir_bounded(
        dir,
        dir,
        max_files,
        max_total_bytes,
        max_file_bytes,
        &mut total_bytes,
        &mut out,
    )?;
    Ok(out)
}

fn scan_dir_bounded(
    root: &Path,
    current: &Path,
    max_files: usize,
    max_total_bytes: u64,
    max_file_bytes: usize,
    total_bytes: &mut u64,
    out: &mut BTreeMap<String, Vec<u8>>,
) -> Result<(), String> {
    let entries = std::fs::read_dir(current)
        .map_err(|e| format!("cannot read {}: {e}", current.display()))?;
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() {
            continue;
        }
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        let path = entry.path();
        if file_type.is_dir() {
            if IGNORED_DIRS.contains(&name_str.as_ref()) {
                continue;
            }
            scan_dir_bounded(
                root,
                &path,
                max_files,
                max_total_bytes,
                max_file_bytes,
                total_bytes,
                out,
            )?;
        } else if file_type.is_file() {
            if is_ignored_file(name_str.as_ref()) {
                continue;
            }
            let Ok(rel) = path.strip_prefix(root) else {
                continue;
            };
            let rel_str = rel
                .components()
                .filter_map(|c| match c {
                    Component::Normal(s) => s.to_str(),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("/");
            if project::check_path(&rel_str).is_err() {
                continue;
            }
            if out.len() >= max_files {
                return Err(format!("disk_path contains more than {max_files} files"));
            }
            let meta = std::fs::symlink_metadata(&path)
                .map_err(|e| format!("cannot inspect {rel_str}: {e}"))?;
            if meta.file_type().is_symlink() || !meta.is_file() {
                continue;
            }
            let len = meta.len();
            if len > max_file_bytes as u64 {
                return Err(format!(
                    "file {rel_str} in disk_path exceeds the {} MiB file size limit",
                    max_file_bytes >> 20
                ));
            }
            *total_bytes = total_bytes.saturating_add(len);
            if *total_bytes > max_total_bytes {
                return Err(format!(
                    "disk_path exceeds the {} MiB total size limit",
                    max_total_bytes >> 20
                ));
            }
            let bytes = std::fs::read(&path).map_err(|e| format!("cannot read {rel_str}: {e}"))?;
            out.insert(rel_str, bytes);
        }
    }
    Ok(())
}

type FileStat = (u64, i64, u32);
type DiskStatMap = BTreeMap<String, (PathBuf, Option<FileStat>)>;

/// Recursively collects regular non-ignored file stats under `dir` without reading bytes.
fn scan_disk_stats(dir: &Path) -> DiskStatMap {
    let mut out = BTreeMap::new();
    if !dir.is_dir() {
        return out;
    }
    scan_dir_stats(dir, dir, &mut out);
    out
}

fn scan_dir_stats(root: &Path, current: &Path, out: &mut DiskStatMap) {
    let Ok(entries) = std::fs::read_dir(current) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() {
            continue;
        }
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        let path = entry.path();
        if file_type.is_dir() {
            if IGNORED_DIRS.contains(&name_str.as_ref()) {
                continue;
            }
            scan_dir_stats(root, &path, out);
        } else if file_type.is_file() {
            if is_ignored_file(name_str.as_ref()) {
                continue;
            }
            let Ok(rel) = path.strip_prefix(root) else {
                continue;
            };
            let rel_str = rel
                .components()
                .filter_map(|c| match c {
                    Component::Normal(s) => s.to_str(),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("/");
            if project::check_path(&rel_str).is_err() {
                continue;
            }
            let stat = std::fs::symlink_metadata(&path)
                .ok()
                .filter(|m| !m.file_type().is_symlink() && m.is_file())
                .and_then(|m| file_stat(&m));
            out.insert(rel_str, (path, stat));
        }
    }
}

fn scan_dir(root: &Path, current: &Path, out: &mut BTreeMap<String, Vec<u8>>) {
    let Ok(entries) = std::fs::read_dir(current) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() {
            continue;
        }
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        let path = entry.path();
        if file_type.is_dir() {
            if IGNORED_DIRS.contains(&name_str.as_ref()) {
                continue;
            }
            scan_dir(root, &path, out);
        } else if file_type.is_file() {
            if is_ignored_file(name_str.as_ref()) {
                continue;
            }
            let Ok(rel) = path.strip_prefix(root) else {
                continue;
            };
            let rel_str = rel
                .components()
                .filter_map(|c| match c {
                    Component::Normal(s) => s.to_str(),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("/");
            if project::check_path(&rel_str).is_err() {
                continue;
            }
            if let Ok(bytes) = std::fs::read(&path) {
                out.insert(rel_str, bytes);
            }
        }
    }
}

/// Initial files discovered in an existing linked directory on disk.
pub struct ScannedWorkspace {
    pub files: Vec<NewFile>,
    pub assets: Vec<Vec<u8>>,
    pub default_entrypoint: Option<String>,
}

/// Scans an existing validated `disk_path` directory (symlink-safe, ignoring
/// `.git`, `target`, `node_modules`, `.nisaba`, `.DS_Store`, `Thumbs.db`) to
/// seed a newly created project without overwriting existing files on disk.
pub fn scan_existing_files(
    projects_root: Option<&Path>,
    disk_path: &str,
) -> Result<ScannedWorkspace, String> {
    let Some(dir_canon) =
        ensure_canonical_project_dir(Path::new(disk_path), projects_root, true, false)?
    else {
        return Ok(ScannedWorkspace {
            files: Vec::new(),
            assets: Vec::new(),
            default_entrypoint: None,
        });
    };
    if !dir_canon.is_dir() {
        return Err("disk_path exists and is not a directory".into());
    }
    let disk_files = scan_disk_bounded(
        &dir_canon,
        crate::limits::ARCHIVE_ENTRIES_MAX,
        crate::limits::ARCHIVE_UNCOMPRESSED_MAX,
        crate::limits::MAX_ASSET,
    )?;
    let mut files = Vec::with_capacity(disk_files.len());
    let mut assets = Vec::new();
    let mut has_main_typ = false;
    let mut first_typ: Option<String> = None;

    for (path, bytes) in disk_files {
        if path == "main.typ" {
            has_main_typ = true;
        }
        if first_typ.is_none()
            && Path::new(&path)
                .extension()
                .is_some_and(|e| e.eq_ignore_ascii_case("typ"))
        {
            first_typ = Some(path.clone());
        }
        let treat_as_text = is_text_extension(&path) && std::str::from_utf8(&bytes).is_ok();
        if treat_as_text {
            let text = String::from_utf8(bytes).map_err(|e| e.to_string())?;
            files.push(NewFile::Text { path, text });
        } else {
            let hash = sha256_hex(&bytes);
            files.push(NewFile::Asset { path, hash });
            assets.push(bytes);
        }
    }

    let default_entrypoint = if has_main_typ {
        Some("main.typ".into())
    } else {
        first_typ
    };

    Ok(ScannedWorkspace {
        files,
        assets,
        default_entrypoint,
    })
}

/// Compares live Loro files with the project's workspace directory on disk.
pub fn status(
    store: &Store,
    projects_root: Option<&Path>,
    project_id: &str,
    disk_path: Option<&str>,
    files: &[FileEntry],
) -> Result<DiskStatus, String> {
    let (dir, linked) = resolve_project_dir(store.dir(), projects_root, project_id, disk_path)?;
    let dir_for_scan = ensure_canonical_project_dir(&dir, projects_root, linked, false)?;
    status_with_canonical_dir(
        store,
        project_id,
        project_id,
        &dir,
        dir_for_scan.as_deref(),
        linked,
        files,
    )
}

/// Compares live Loro files with an explicit directory using `manifest_key`.
pub fn status_in_dir(
    store: &Store,
    project_id: &str,
    manifest_key: &str,
    dir: &Path,
    linked: bool,
    files: &[FileEntry],
) -> Result<DiskStatus, String> {
    let dir_for_scan = if std::fs::symlink_metadata(dir).is_ok() {
        Some(
            std::fs::canonicalize(dir)
                .map_err(|e| format!("cannot resolve dir {}: {e}", dir.display()))?,
        )
    } else {
        None
    };
    status_with_canonical_dir(
        store,
        project_id,
        manifest_key,
        dir,
        dir_for_scan.as_deref(),
        linked,
        files,
    )
}

fn status_with_canonical_dir(
    store: &Store,
    project_id: &str,
    manifest_key: &str,
    dir: &Path,
    dir_for_scan: Option<&Path>,
    linked: bool,
    files: &[FileEntry],
) -> Result<DiskStatus, String> {
    let manifest = read_manifest(store.dir(), manifest_key);
    let disk_files = dir_for_scan.map(scan_disk).unwrap_or_default();

    let mut nisaba_by_path: BTreeMap<String, &FileEntry> = BTreeMap::new();
    for f in files.iter().filter(|f| is_mirrored(&f.path)) {
        nisaba_by_path.insert(f.path.clone(), f);
    }

    let all_paths: BTreeSet<String> = nisaba_by_path
        .keys()
        .chain(disk_files.keys())
        .cloned()
        .collect();

    let mut changes = Vec::new();
    for path in all_paths {
        let nisaba = nisaba_by_path.get(&path).copied();
        let disk = disk_files.get(&path);
        let base_hash = manifest.get(&path).map(|m| m.hash.as_str());

        match (nisaba, disk) {
            (None, Some(disk_bytes)) => {
                let is_binary =
                    !is_text_extension(&path) || std::str::from_utf8(disk_bytes).is_err();
                let disk_text = if is_binary {
                    None
                } else {
                    String::from_utf8(disk_bytes.clone()).ok()
                };
                changes.push(DiskFileChange {
                    path,
                    status: DiskChangeKind::AddedOnDisk,
                    is_binary,
                    nisaba_text: None,
                    disk_text,
                });
            }
            (Some(entry), None) => {
                changes.push(DiskFileChange {
                    path,
                    status: DiskChangeKind::DeletedOnDisk,
                    is_binary: entry.text.is_none(),
                    nisaba_text: entry.text.clone(),
                    disk_text: None,
                });
            }
            (Some(entry), Some(disk_bytes)) => {
                let nisaba_bytes = match (&entry.text, &entry.hash) {
                    (Some(t), _) => Some(t.as_bytes().to_vec()),
                    (None, Some(h)) => store
                        .project_asset(project_id, h)
                        .map_err(|e| e.to_string())?,
                    (None, None) => None,
                };
                let disk_hash = sha256_hex(disk_bytes);
                let nisaba_hash = nisaba_bytes.as_deref().map(sha256_hex);
                if nisaba_hash.as_deref() == Some(disk_hash.as_str()) {
                    continue;
                }
                let status = match (base_hash, nisaba_hash.as_deref()) {
                    (Some(base), Some(nh)) if base != disk_hash && base != nh => {
                        DiskChangeKind::ModifiedInBoth
                    }
                    _ => DiskChangeKind::ModifiedOnDisk,
                };
                let is_binary = entry.text.is_none() || std::str::from_utf8(disk_bytes).is_err();
                changes.push(DiskFileChange {
                    path,
                    status,
                    is_binary,
                    nisaba_text: entry.text.clone(),
                    disk_text: if is_binary {
                        None
                    } else {
                        String::from_utf8(disk_bytes.clone()).ok()
                    },
                });
            }
            (None, None) => {}
        }
    }

    let in_sync = changes.is_empty();
    Ok(DiskStatus {
        directory: dir.to_string_lossy().into_owned(),
        linked,
        in_sync,
        changes,
    })
}

/// Whether `dir` holds no file that a sync would see.
#[must_use]
pub fn is_empty_dir(dir: &Path) -> bool {
    scan_disk_stats(dir).is_empty()
}

/// Three-way merge plan for pulling a Git working tree into a Nisaba project.
pub struct GitPullPlan {
    pub changes: Vec<DiskFileChange>,
    pub has_conflicts: bool,
}

/// Computes a 3-way merge plan between the last synced Git manifest, live Loro
/// files, and the freshly fetched Git working tree at `dir`.
///
/// Local unpushed Nisaba edits (`remote == base` or newly added in Nisaba with
/// no base) are preserved and omitted from `changes`.
#[expect(clippy::too_many_lines, reason = "3-way file classification matrix")]
pub fn plan_git_pull(
    store: &Store,
    project_id: &str,
    manifest_key: &str,
    dir: &Path,
    files: &[FileEntry],
) -> Result<GitPullPlan, String> {
    let manifest = read_manifest(store.dir(), manifest_key);
    let is_initial = manifest.is_empty();
    let dir_for_scan = if std::fs::symlink_metadata(dir).is_ok() {
        Some(
            std::fs::canonicalize(dir)
                .map_err(|e| format!("cannot resolve git dir {}: {e}", dir.display()))?,
        )
    } else {
        None
    };
    let disk_files = dir_for_scan.as_deref().map(scan_disk).unwrap_or_default();

    let mut nisaba_by_path: BTreeMap<String, &FileEntry> = BTreeMap::new();
    for f in files.iter().filter(|f| is_mirrored(&f.path)) {
        nisaba_by_path.insert(f.path.clone(), f);
    }

    let all_paths: BTreeSet<String> = nisaba_by_path
        .keys()
        .chain(disk_files.keys())
        .cloned()
        .collect();

    let mut changes = Vec::new();
    let mut has_conflicts = false;

    for path in all_paths {
        let nisaba = nisaba_by_path.get(&path).copied();
        let disk = disk_files.get(&path);
        let base_hash = manifest.get(&path).map(|m| m.hash.as_str());

        match (nisaba, disk) {
            (None, Some(disk_bytes)) => {
                let disk_hash = sha256_hex(disk_bytes);
                if base_hash == Some(disk_hash.as_str()) {
                    // Remote did not change this file; Nisaba deleted it locally.
                    continue;
                }
                let status = if base_hash.is_some() {
                    // Remote modified a file that Nisaba deleted locally.
                    has_conflicts = true;
                    DiskChangeKind::ModifiedInBoth
                } else {
                    DiskChangeKind::AddedOnDisk
                };
                let is_binary =
                    !is_text_extension(&path) || std::str::from_utf8(disk_bytes).is_err();
                let disk_text = if is_binary {
                    None
                } else {
                    String::from_utf8(disk_bytes.clone()).ok()
                };
                changes.push(DiskFileChange {
                    path,
                    status,
                    is_binary,
                    nisaba_text: None,
                    disk_text,
                });
            }
            (Some(entry), None) => {
                let Some(base) = base_hash else {
                    // File never existed at last synced Git commit (unpushed local file).
                    continue;
                };
                let nisaba_bytes = match (&entry.text, &entry.hash) {
                    (Some(t), _) => Some(t.as_bytes().to_vec()),
                    (None, Some(h)) => store
                        .project_asset(project_id, h)
                        .map_err(|e| e.to_string())?,
                    (None, None) => None,
                };
                let nisaba_hash = nisaba_bytes.as_deref().map(sha256_hex);
                let status = if nisaba_hash.as_deref() == Some(base) {
                    DiskChangeKind::DeletedOnDisk
                } else {
                    // Nisaba modified a file that remote deleted.
                    has_conflicts = true;
                    DiskChangeKind::ModifiedInBoth
                };
                changes.push(DiskFileChange {
                    path,
                    status,
                    is_binary: entry.text.is_none(),
                    nisaba_text: entry.text.clone(),
                    disk_text: None,
                });
            }
            (Some(entry), Some(disk_bytes)) => {
                let nisaba_bytes = match (&entry.text, &entry.hash) {
                    (Some(t), _) => Some(t.as_bytes().to_vec()),
                    (None, Some(h)) => store
                        .project_asset(project_id, h)
                        .map_err(|e| e.to_string())?,
                    (None, None) => None,
                };
                let disk_hash = sha256_hex(disk_bytes);
                let nisaba_hash = nisaba_bytes.as_deref().map(sha256_hex);
                if nisaba_hash.as_deref() == Some(disk_hash.as_str()) {
                    continue;
                }
                if base_hash == Some(disk_hash.as_str()) {
                    // Remote did not change this file; only Nisaba edited it locally.
                    continue;
                }
                let status = match (base_hash, nisaba_hash.as_deref()) {
                    // Before the first sync there is no common version, so only a file
                    // nobody has written in may give way without asking.
                    (None, _)
                        if is_initial
                            && entry
                                .text
                                .as_ref()
                                .is_some_and(|t| t.trim().is_empty() || t == project::STARTER) =>
                    {
                        DiskChangeKind::ModifiedOnDisk
                    }
                    (Some(base), Some(nh)) if base == nh => DiskChangeKind::ModifiedOnDisk,
                    _ => {
                        has_conflicts = true;
                        DiskChangeKind::ModifiedInBoth
                    }
                };
                let is_binary = entry.text.is_none() || std::str::from_utf8(disk_bytes).is_err();
                changes.push(DiskFileChange {
                    path,
                    status,
                    is_binary,
                    nisaba_text: entry.text.clone(),
                    disk_text: if is_binary {
                        None
                    } else {
                        String::from_utf8(disk_bytes.clone()).ok()
                    },
                });
            }
            (None, None) => {}
        }
    }

    Ok(GitPullPlan {
        changes,
        has_conflicts,
    })
}

/// Lightweight summary for the Projects dashboard list.
///
/// Uses cached `(size, mtime)` entries from the disk manifest so unchanged
/// files are checked via `stat()` only without reading or hashing bytes.
#[must_use]
pub fn summary(
    store: &Store,
    projects_root: Option<&Path>,
    project_id: &str,
    disk_path: Option<&str>,
    files: &[FileEntry],
) -> DiskSummary {
    let linked = disk_path.is_some_and(|s| !s.trim().is_empty());
    let Ok((dir, is_linked)) =
        resolve_project_dir(store.dir(), projects_root, project_id, disk_path)
    else {
        return DiskSummary {
            linked,
            in_sync: true,
            change_count: 0,
        };
    };
    let Ok(dir_canon) = ensure_canonical_project_dir(&dir, projects_root, is_linked, false) else {
        return DiskSummary {
            linked: is_linked,
            in_sync: true,
            change_count: 0,
        };
    };
    let manifest = read_manifest(store.dir(), project_id);
    let disk_entries = dir_canon
        .as_deref()
        .map(scan_disk_stats)
        .unwrap_or_default();

    let mut nisaba_by_path: BTreeMap<&str, &FileEntry> = BTreeMap::new();
    for f in files.iter().filter(|f| is_mirrored(&f.path)) {
        nisaba_by_path.insert(&f.path, f);
    }
    let all_paths: BTreeSet<&str> = nisaba_by_path
        .keys()
        .copied()
        .chain(disk_entries.keys().map(String::as_str))
        .collect();

    let mut change_count = 0u32;
    for path in all_paths {
        match (nisaba_by_path.get(path).copied(), disk_entries.get(path)) {
            (None, Some(_)) | (Some(_), None) => {
                change_count = change_count.saturating_add(1);
            }
            (Some(entry), Some((abs_path, stat))) => {
                let disk_hash = if let (Some(cached), Some(st)) = (manifest.get(path), *stat)
                    && cached.matches_stat(st)
                {
                    Some(cached.hash.clone())
                } else {
                    std::fs::read(abs_path).ok().map(|b| sha256_hex(&b))
                };
                let nisaba_hash = match (&entry.text, &entry.hash) {
                    (Some(t), _) => Some(sha256_hex(t.as_bytes())),
                    (None, Some(h)) => Some(h.clone()),
                    (None, None) => None,
                };
                if nisaba_hash != disk_hash {
                    change_count = change_count.saturating_add(1);
                }
            }
            (None, None) => {}
        }
    }

    DiskSummary {
        linked: is_linked,
        in_sync: change_count == 0,
        change_count,
    }
}

/// Builds a Loro update applying disk reconciliation resolutions.
///
/// Text updates use `LoroText::update` (minimal diff) so existing comment
/// cursors stay anchored to surviving text.
pub fn build_reconcile_update(
    store: &Store,
    projects_root: Option<&Path>,
    project_id: &str,
    disk_path: Option<&str>,
    snapshot: &[u8],
    resolutions: &[DiskResolution],
) -> Result<(Vec<u8>, u32), String> {
    let (dir, linked) = resolve_project_dir(store.dir(), projects_root, project_id, disk_path)?;
    let dir_canon = ensure_canonical_project_dir(&dir, projects_root, linked, false)?;
    build_reconcile_update_with_canonical_dir(
        store,
        project_id,
        dir_canon.as_deref(),
        snapshot,
        resolutions,
    )
}

/// Builds a Loro update applying reconciliation resolutions directly from `dir`.
pub fn build_reconcile_update_in_dir(
    store: &Store,
    project_id: &str,
    dir: &Path,
    snapshot: &[u8],
    resolutions: &[DiskResolution],
) -> Result<(Vec<u8>, u32), String> {
    let dir_canon = if std::fs::symlink_metadata(dir).is_ok() {
        Some(
            std::fs::canonicalize(dir)
                .map_err(|e| format!("cannot resolve dir {}: {e}", dir.display()))?,
        )
    } else {
        None
    };
    build_reconcile_update_with_canonical_dir(
        store,
        project_id,
        dir_canon.as_deref(),
        snapshot,
        resolutions,
    )
}

#[expect(
    clippy::too_many_lines,
    reason = "applies all reconcile actions in one commit"
)]
fn build_reconcile_update_with_canonical_dir(
    store: &Store,
    project_id: &str,
    dir_canon: Option<&Path>,
    snapshot: &[u8],
    resolutions: &[DiskResolution],
) -> Result<(Vec<u8>, u32), String> {
    let doc = LoroDoc::new();
    nisaba_sync::configure_text_styles(&doc);
    doc.import(snapshot).map_err(|e| e.to_string())?;
    doc.set_peer_id(rand::random::<u64>() | 1)
        .map_err(|e| e.to_string())?;
    let before: VersionVector = doc.oplog_vv();
    let files_map = doc.get_map(FILES);

    // Map current relative path -> file entry id.
    let mut id_by_path: BTreeMap<String, String> = BTreeMap::new();
    files_map.for_each(|id, val| {
        if let ValueOrContainer::Container(loro::Container::Map(entry)) = val
            && let Some(ValueOrContainer::Value(LoroValue::String(p))) = entry.get("path")
        {
            id_by_path.insert(p.to_string(), id.to_owned());
        }
    });

    let mut applied = 0u32;
    for res in resolutions {
        let rel = project::check_path(&res.path)?;
        let abs = match dir_canon {
            Some(canon) => Some(checked_no_symlink_path(canon, &rel)?),
            None => None,
        };
        match res.action {
            DiskResolutionAction::KeepNisaba => {
                // Keep Loro untouched; caller re-materializes afterwards.
            }
            DiskResolutionAction::Delete => {
                if let Some(fid) = id_by_path.remove(&rel) {
                    files_map.delete(&fid).map_err(|e| e.to_string())?;
                    applied += 1;
                }
                if let (Some(canon), Some(abs)) = (dir_canon, abs.as_deref())
                    && std::fs::symlink_metadata(abs)
                        .ok()
                        .is_some_and(|m| m.is_file())
                {
                    let _ = std::fs::remove_file(abs);
                    clean_empty_parents(abs, canon);
                }
            }
            DiskResolutionAction::UseDisk => {
                let Some(abs) = abs.as_deref() else {
                    if let Some(fid) = id_by_path.remove(&rel) {
                        files_map.delete(&fid).map_err(|e| e.to_string())?;
                        applied += 1;
                    }
                    continue;
                };
                let meta = match std::fs::symlink_metadata(abs) {
                    Ok(m) => m,
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                        if let Some(fid) = id_by_path.remove(&rel) {
                            files_map.delete(&fid).map_err(|e| e.to_string())?;
                            applied += 1;
                        }
                        continue;
                    }
                    Err(e) => return Err(format!("cannot inspect {rel} on disk: {e}")),
                };
                if meta.file_type().is_symlink() {
                    return Err(format!("refusing to follow symlink at {rel}"));
                }
                if !meta.is_file() {
                    if let Some(fid) = id_by_path.remove(&rel) {
                        files_map.delete(&fid).map_err(|e| e.to_string())?;
                        applied += 1;
                    }
                    continue;
                }
                let bytes =
                    std::fs::read(abs).map_err(|e| format!("cannot read {rel} from disk: {e}"))?;
                let existing_entry =
                    id_by_path
                        .get(&rel)
                        .and_then(|fid| match files_map.get(fid) {
                            Some(ValueOrContainer::Container(loro::Container::Map(m))) => Some(m),
                            _ => None,
                        });
                let existing_is_text = existing_entry
                    .as_ref()
                    .is_some_and(|e| e.get("text").is_some());
                let treat_as_text = (existing_is_text || is_text_extension(&rel))
                    && std::str::from_utf8(&bytes).is_ok();

                if treat_as_text {
                    let new_text = String::from_utf8(bytes).map_err(|e| e.to_string())?;
                    if let Some(entry) = existing_entry {
                        if entry.get("hash").is_some() {
                            entry.delete("hash").map_err(|e| e.to_string())?;
                        }
                        if let Some(ValueOrContainer::Container(loro::Container::Text(t))) =
                            entry.get("text")
                        {
                            if t.to_string() != new_text {
                                t.update(&new_text, UpdateOptions::default())
                                    .map_err(|e| e.to_string())?;
                            }
                        } else {
                            let t = entry
                                .insert_container("text", LoroText::new())
                                .map_err(|e| e.to_string())?;
                            if !new_text.is_empty() {
                                t.insert(0, &new_text).map_err(|e| e.to_string())?;
                            }
                        }
                    } else {
                        let fid = new_id();
                        let entry = files_map
                            .insert_container(&fid, LoroMap::new())
                            .map_err(|e| e.to_string())?;
                        entry
                            .insert("path", rel.as_str())
                            .map_err(|e| e.to_string())?;
                        let t = entry
                            .insert_container("text", LoroText::new())
                            .map_err(|e| e.to_string())?;
                        if !new_text.is_empty() {
                            t.insert(0, &new_text).map_err(|e| e.to_string())?;
                        }
                        id_by_path.insert(rel, fid);
                    }
                    applied += 1;
                } else {
                    let hash = store
                        .put_asset(project_id, &bytes)
                        .map_err(|e| e.to_string())?;
                    if let Some(entry) = existing_entry {
                        if entry.get("text").is_some() {
                            entry.delete("text").map_err(|e| e.to_string())?;
                        }
                        entry
                            .insert("hash", hash.as_str())
                            .map_err(|e| e.to_string())?;
                    } else {
                        let fid = new_id();
                        let entry = files_map
                            .insert_container(&fid, LoroMap::new())
                            .map_err(|e| e.to_string())?;
                        entry
                            .insert("path", rel.as_str())
                            .map_err(|e| e.to_string())?;
                        entry
                            .insert("hash", hash.as_str())
                            .map_err(|e| e.to_string())?;
                        id_by_path.insert(rel, fid);
                    }
                    applied += 1;
                }
            }
        }
    }

    doc.commit();
    let update = if doc.oplog_vv() == before {
        Vec::new()
    } else {
        doc.export(ExportMode::updates(&before))
            .map_err(|e| e.to_string())?
    };
    Ok((update, applied))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_the_disk_refuses_does_not_keep_the_others_off_it() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        let file = |path: &str| FileEntry {
            id: path.into(),
            path: path.into(),
            text: Some("text".into()),
            hash: None,
        };
        let long = "x".repeat(300);
        let mirror = materialize(&store, None, "p", None, &[file(&long), file("z.typ")]).unwrap();
        assert!(mirror.join("z.typ").exists());
        assert!(summary(&store, None, "p", None, &[file(&long), file("z.typ")]).in_sync);

        // A file stands where the project has a folder.
        std::fs::write(mirror.join("a"), "in the way").unwrap();
        let refused = materialize(&store, None, "p", None, &[file("a/b.typ"), file("zz.typ")]);
        assert!(refused.is_err());
        assert!(mirror.join("zz.typ").exists());
        assert!(!mirror.join("z.typ").exists(), "removed files still go");
    }

    #[test]
    fn manifest_reads_legacy_string_format_and_caches_stat_in_summary() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        let pid = "proj-stat-cache";

        let files = vec![FileEntry {
            id: "f1".into(),
            path: "main.typ".into(),
            text: Some("= Hello\n".into()),
            hash: None,
        }];
        let mat_dir = materialize(&store, None, pid, None, &files).unwrap();
        let manifest = read_manifest(store.dir(), pid);
        let entry = &manifest["main.typ"];
        assert_eq!(entry.hash, sha256_hex(b"= Hello\n"));
        assert!(entry.size.is_some());
        assert!(entry.mtime_secs.is_some());
        assert!(entry.mtime_nanos.is_some());

        // Corrupt the cached hash while keeping exact (size, mtime): summary must trust cache
        // (proving it does not read or SHA-256 hash unchanged files).
        let mut stale_manifest = manifest.clone();
        stale_manifest.get_mut("main.typ").unwrap().hash = "deadbeef".into();
        write_manifest(store.dir(), pid, &stale_manifest).unwrap();
        let sum_cached = summary(&store, None, pid, None, &files);
        assert!(!sum_cached.in_sync);
        assert_eq!(sum_cached.change_count, 1);

        // Changing file size/content invalidates the stat cache so summary re-hashes from disk.
        std::fs::write(mat_dir.join("main.typ"), "= Hello!!\n").unwrap();
        let updated_files = vec![FileEntry {
            id: "f1".into(),
            path: "main.typ".into(),
            text: Some("= Hello!!\n".into()),
            hash: None,
        }];
        let sum_rehashed = summary(&store, None, pid, None, &updated_files);
        assert!(sum_rehashed.in_sync);
        assert_eq!(sum_rehashed.change_count, 0);

        // Legacy string-only manifest entries still deserialize cleanly.
        let legacy_path = manifest_path(store.dir(), "legacy");
        std::fs::create_dir_all(legacy_path.parent().unwrap()).unwrap();
        std::fs::write(&legacy_path, r#"{"main.typ":"abc123"}"#).unwrap();
        let legacy = read_manifest(store.dir(), "legacy");
        assert_eq!(legacy["main.typ"].hash, "abc123");
        assert_eq!(legacy["main.typ"].size, None);
    }

    #[test]
    fn linked_operations_refuse_missing_projects_root() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        let custom = tempfile::tempdir().unwrap();
        let path_str = custom.path().to_str().unwrap();

        assert!(resolve_project_dir(store.dir(), None, "p1", Some(path_str)).is_err());
        assert!(materialize(&store, None, "p1", Some(path_str), &[]).is_err());
        assert!(status(&store, None, "p1", Some(path_str), &[]).is_err());
        assert!(build_reconcile_update(&store, None, "p1", Some(path_str), &[], &[]).is_err());
    }

    #[test]
    fn materialize_preserves_external_disk_edits_and_force_paths_overwrites_for_keep_nisaba() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        let pid = "proj-preserve-external";

        let initial = vec![
            FileEntry {
                id: "f1".into(),
                path: "main.typ".into(),
                text: Some("= V1\n".into()),
                hash: None,
            },
            FileEntry {
                id: "f2".into(),
                path: "notes.typ".into(),
                text: Some("= Notes V1\n".into()),
                hash: None,
            },
        ];
        let mat_dir = materialize(&store, None, pid, None, &initial).unwrap();

        // External edits on disk: modify both files.
        std::fs::write(mat_dir.join("main.typ"), "= External main\n").unwrap();
        std::fs::write(mat_dir.join("notes.typ"), "= External notes\n").unwrap();

        // Nisaba updates main.typ and deletes notes.typ; normal materialize must preserve BOTH external edits!
        let nisaba_v2 = vec![FileEntry {
            id: "f1".into(),
            path: "main.typ".into(),
            text: Some("= Nisaba V2\n".into()),
            hash: None,
        }];
        materialize(&store, None, pid, None, &nisaba_v2).unwrap();
        assert_eq!(
            std::fs::read_to_string(mat_dir.join("main.typ")).unwrap(),
            "= External main\n"
        );
        assert_eq!(
            std::fs::read_to_string(mat_dir.join("notes.typ")).unwrap(),
            "= External notes\n"
        );

        // Status accurately reports main.typ as modified_in_both (base hash preserved) and notes.typ as added_on_disk.
        let st = status(&store, None, pid, None, &nisaba_v2).unwrap();
        assert!(
            st.changes
                .iter()
                .any(|c| c.path == "main.typ" && c.status == DiskChangeKind::ModifiedInBoth)
        );
        assert!(
            st.changes
                .iter()
                .any(|c| c.path == "notes.typ" && c.status == DiskChangeKind::AddedOnDisk)
        );

        // Explicit reconcile (`keep_nisaba`) passes force_paths, overwriting main.typ atomically with no temp files left.
        let mut force = BTreeSet::new();
        force.insert("main.typ".to_owned());
        materialize_with_force(&store, None, pid, None, &nisaba_v2, &force).unwrap();
        assert_eq!(
            std::fs::read_to_string(mat_dir.join("main.typ")).unwrap(),
            "= Nisaba V2\n"
        );
        let tmp_leftovers: Vec<_> = std::fs::read_dir(&mat_dir)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with(".nisaba-tmp-"))
            .collect();
        assert!(tmp_leftovers.is_empty());
    }
}
