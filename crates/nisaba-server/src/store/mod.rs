//! Everything Nisaba keeps on disk.
//!
//! A data directory holds `nisaba.db` (an `SQLite` database in WAL mode),
//! `assets/` (content-addressed files), `fonts/` (fonts the administrator
//! adds), `packages/` (cached Typst packages), and `projects/` (materialized
//! workspace directories when no custom `disk_path` is set). The database
//! holds accounts, `tower_sessions`, share links, guest sessions, invitations,
//! password resets, projects, memberships, checkpoints, assets, the first-run
//! setup code, and each project's Loro update log and latest snapshot.
//!
//! The update log is written first: an update is committed with
//! `synchronous = FULL` before the server acknowledges it, so an acknowledged
//! edit survives `kill -9` and power loss. A snapshot is written in the same
//! transaction that deletes the log rows it covers, so the log and snapshot
//! never disagree about what is durable.
//!
//! Every method that takes access away (signing out, revoking a share link,
//! removing a member, changing a role, deleting an account or a project) ends
//! the matching sync grants ([`crate::access`]) while it holds the write
//! connection, the same lock under which the room's append asks whether a
//! grant still holds.
//!
//! One server process owns a data directory: [`Store::open`] takes an
//! exclusive lock on `nisaba.lock` and fails while another process holds it.

mod accounts;
mod assets;
mod checkpoints;
mod git;
mod invitations;
mod log;
mod projects;
mod sessions;
mod share_links;

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

use rusqlite::Connection;
use sha2::{Digest, Sha256};

use crate::access::Grants;

pub use accounts::{SessionInfo, Setup, new_id};
pub use assets::is_hash;
pub use checkpoints::{CheckpointInsert, StoredCheckpoint};
pub use git::ProjectGitRecord;
pub use invitations::{InvitationRefusal, ResetRefusal};
pub use projects::Refusal;
pub use sessions::{CREATED_AT_SESSION_KEY, GUEST_SESSION_KEY, USER_ID_SESSION_KEY};
pub use share_links::ShareRefusal;

const SCHEMA: &str = r"
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  password_hash TEXT,
  is_admin INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tower_sessions (
  id TEXT PRIMARY KEY,
  data BLOB NOT NULL,
  expiry_date INTEGER NOT NULL,
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  guest_id TEXT
);
CREATE INDEX IF NOT EXISTS tower_sessions_user ON tower_sessions(user_id);
CREATE INDEX IF NOT EXISTS tower_sessions_expiry ON tower_sessions(expiry_date);
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  epoch TEXT NOT NULL,
  entrypoint TEXT NOT NULL DEFAULT 'main.typ',
  disk_path TEXT
);
CREATE TABLE IF NOT EXISTS members (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner','editor','commenter','viewer')),
  PRIMARY KEY (project_id, user_id)
);
CREATE INDEX IF NOT EXISTS members_user ON members(user_id);
CREATE TABLE IF NOT EXISTS share_links (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL CHECK(role IN ('editor','commenter','viewer')),
  label TEXT,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS share_links_project ON share_links(project_id, created_at DESC);
CREATE TABLE IF NOT EXISTS share_guests (
  id TEXT PRIMARY KEY,
  share_link_id TEXT NOT NULL REFERENCES share_links(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  session_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS share_guests_link ON share_guests(share_link_id);
CREATE INDEX IF NOT EXISTS share_guests_session ON share_guests(session_id);
CREATE TABLE IF NOT EXISTS invitations (
  id TEXT PRIMARY KEY,
  token_hash BLOB NOT NULL UNIQUE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner','editor','commenter','viewer')),
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  used_by TEXT REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS invitations_project ON invitations(project_id, created_at DESC);
CREATE TABLE IF NOT EXISTS password_resets (
  id TEXT PRIMARY KEY,
  token_hash BLOB NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX IF NOT EXISTS password_resets_user ON password_resets(user_id);
CREATE TABLE IF NOT EXISTS doc_updates (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  bytes BLOB NOT NULL,
  PRIMARY KEY (project_id, seq)
);
CREATE TABLE IF NOT EXISTS doc_snapshots (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  bytes BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS checkpoint_snapshots (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  snapshot BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS checkpoint_snapshots_project ON checkpoint_snapshots(project_id);
CREATE TABLE IF NOT EXISTS checkpoints (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT,
  frontiers BLOB NOT NULL,
  author_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('manual','auto','restore','import')),
  snapshot_id TEXT REFERENCES checkpoint_snapshots(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS checkpoints_project ON checkpoints(project_id, created_at DESC);
CREATE TABLE IF NOT EXISTS assets (
  hash TEXT PRIMARY KEY,
  size INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS project_assets (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  hash TEXT NOT NULL REFERENCES assets(hash),
  PRIMARY KEY (project_id, hash)
);
CREATE INDEX IF NOT EXISTS project_assets_hash ON project_assets(hash);
CREATE TABLE IF NOT EXISTS project_git (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  repo_url TEXT NOT NULL,
  branch TEXT NOT NULL,
  subdir TEXT,
  token TEXT,
  last_commit TEXT,
  last_synced_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value BLOB NOT NULL
);
";

/// Why the store could not do something.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StoreError {
    /// The disk is full, or a file size limit was reached. Nothing of the
    /// write is kept.
    Full(String),
    /// Anything else.
    Other(String),
}

const FULL: &str = "the server's disk is full: ";

impl std::fmt::Display for StoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Full(why) => write!(f, "{FULL}{why}"),
            Self::Other(why) => f.write_str(why),
        }
    }
}

impl std::error::Error for StoreError {}

impl StoreError {
    #[must_use]
    pub fn is_full(message: &str) -> bool {
        message.starts_with(FULL)
    }
}

impl From<rusqlite::Error> for StoreError {
    fn from(e: rusqlite::Error) -> Self {
        const IOERR_WRITE: i32 = 778;
        match &e {
            rusqlite::Error::SqliteFailure(f, _)
                if f.code == rusqlite::ErrorCode::DiskFull
                    || f.extended_code.get() == IOERR_WRITE =>
            {
                Self::Full(e.to_string())
            }
            _ => Self::Other(e.to_string()),
        }
    }
}

impl From<std::io::Error> for StoreError {
    fn from(e: std::io::Error) -> Self {
        use std::io::ErrorKind;
        match e.kind() {
            ErrorKind::StorageFull | ErrorKind::FileTooLarge | ErrorKind::QuotaExceeded => {
                Self::Full(e.to_string())
            }
            _ => Self::Other(e.to_string()),
        }
    }
}

pub type StoreResult<T> = Result<T, StoreError>;

/// The data directory: one `SQLite` database and folders of files.
#[derive(Clone)]
pub struct Store {
    inner: Arc<Inner>,
}

struct Inner {
    writer: Mutex<Connection>,
    reader: Mutex<Connection>,
    dir: PathBuf,
    grants: Arc<Grants>,
    _lock: Option<std::fs::File>,
}

impl std::fmt::Debug for Store {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Store")
            .field("dir", &self.inner.dir)
            .finish()
    }
}

#[must_use]
pub fn now_secs() -> i64 {
    i64::try_from(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_secs()),
    )
    .unwrap_or(i64::MAX)
}

/// Hex of `bytes`, lower case.
#[must_use]
pub fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    bytes.iter().fold(String::new(), |mut s, b| {
        let _ = write!(s, "{b:02x}");
        s
    })
}

/// SHA-256 hash of a one-time invitation/reset token.
fn token_hash(token: &str) -> Vec<u8> {
    Sha256::digest(token.as_bytes()).to_vec()
}

impl Store {
    /// Opens (creating if needed) the data directory at `dir` and locks it
    /// for this process.
    pub fn open(dir: &Path) -> StoreResult<Self> {
        Self::open_with(dir, true)
    }

    /// Opens the data directory without taking its lock, for a tool that
    /// works beside a running server (`nisaba setup`) and for tests.
    pub fn open_shared(dir: &Path) -> StoreResult<Self> {
        Self::open_with(dir, false)
    }

    fn open_with(dir: &Path, exclusive: bool) -> StoreResult<Self> {
        for sub in ["assets", "fonts", "git", "packages", "projects"] {
            std::fs::create_dir_all(dir.join(sub))?;
        }
        let lock = if exclusive { Some(lock(dir)?) } else { None };
        let path = dir.join("nisaba.db");
        let writer = Connection::open(&path)?;
        writer.execute_batch(
            "PRAGMA auto_vacuum = INCREMENTAL; PRAGMA journal_mode = WAL; \
             PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;",
        )?;
        writer.execute_batch(SCHEMA)?;
        migrate_projects_columns(&writer)?;
        migrate_checkpoints_snapshot_id(&writer)?;
        let reader = Connection::open_with_flags(
            &path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        reader.execute_batch("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;")?;
        Ok(Self {
            inner: Arc::new(Inner {
                writer: Mutex::new(writer),
                reader: Mutex::new(reader),
                dir: dir.to_owned(),
                grants: Arc::default(),
                _lock: lock,
            }),
        })
    }

    #[must_use]
    pub fn dir(&self) -> &Path {
        &self.inner.dir
    }

    fn write<T>(&self, f: impl FnOnce(&mut Connection) -> StoreResult<T>) -> StoreResult<T> {
        f(&mut self.writer())
    }

    fn writer(&self) -> MutexGuard<'_, Connection> {
        self.inner
            .writer
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn read<T>(&self, f: impl FnOnce(&Connection) -> StoreResult<T>) -> StoreResult<T> {
        let conn = self
            .inner
            .reader
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        f(&conn)
    }

    #[must_use]
    pub fn grants(&self) -> &Grants {
        &self.inner.grants
    }

    pub fn healthy(&self) -> StoreResult<()> {
        self.read(|c| {
            c.query_row("SELECT count(*) FROM settings", [], |_| Ok(()))
                .map_err(Into::into)
        })
    }

    pub fn checkpoint(&self) -> StoreResult<()> {
        self.write(|c| {
            c.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))
                .map_err(Into::into)
        })
    }

    pub fn project_ids(&self) -> StoreResult<Vec<String>> {
        self.read(|c| {
            let mut stmt = c.prepare("SELECT id FROM projects ORDER BY id")?;
            let ids = stmt
                .query_map([], |r| r.get(0))?
                .collect::<Result<_, _>>()?;
            Ok(ids)
        })
    }
}

fn table_has_column(conn: &Connection, table: &str, column: &str) -> StoreResult<bool> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let has = stmt
        .query_map([], |r| r.get::<_, String>(1))?
        .any(|r| r.is_ok_and(|name| name == column));
    Ok(has)
}

fn migrate_projects_columns(conn: &Connection) -> StoreResult<()> {
    if !table_has_column(conn, "projects", "epoch")? {
        conn.execute_batch("ALTER TABLE projects ADD COLUMN epoch TEXT NOT NULL DEFAULT '';")?;
        let mut stmt = conn.prepare("SELECT id FROM projects WHERE epoch = ''")?;
        let ids: Vec<String> = stmt
            .query_map([], |r| r.get(0))?
            .collect::<Result<_, _>>()?;
        drop(stmt);
        if !ids.is_empty() {
            conn.execute_batch("BEGIN IMMEDIATE;")?;
            let res = (|| -> rusqlite::Result<()> {
                for id in ids {
                    let epoch = new_epoch();
                    conn.execute(
                        "UPDATE projects SET epoch = ?2 WHERE id = ?1",
                        rusqlite::params![id, epoch],
                    )?;
                }
                conn.execute_batch("COMMIT;")
            })();
            if let Err(e) = res {
                let _ = conn.execute_batch("ROLLBACK;");
                return Err(e.into());
            }
        }
    }
    if !table_has_column(conn, "projects", "entrypoint")? {
        conn.execute_batch(
            "ALTER TABLE projects ADD COLUMN entrypoint TEXT NOT NULL DEFAULT 'main.typ';",
        )?;
    }
    if !table_has_column(conn, "projects", "disk_path")? {
        conn.execute_batch("ALTER TABLE projects ADD COLUMN disk_path TEXT;")?;
    }
    Ok(())
}

fn migrate_checkpoints_snapshot_id(conn: &Connection) -> StoreResult<()> {
    if table_has_column(conn, "checkpoints", "snapshot_id")? {
        return Ok(());
    }
    conn.execute_batch(
        "ALTER TABLE checkpoints ADD COLUMN snapshot_id TEXT REFERENCES checkpoint_snapshots(id) ON DELETE SET NULL;",
    )?;
    Ok(())
}

#[must_use]
pub fn new_epoch() -> String {
    format!("{:032x}", rand::random::<u128>())
}

#[cfg(target_os = "linux")]
fn lock(dir: &Path) -> StoreResult<std::fs::File> {
    use rustix::fs::{FlockOperation, flock};
    let file = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(dir.join("nisaba.lock"))?;
    flock(&file, FlockOperation::NonBlockingLockExclusive).map_err(|_| {
        StoreError::Other(format!(
            "another nisaba process uses the data directory {}",
            dir.display()
        ))
    })?;
    Ok(file)
}

#[cfg(not(target_os = "linux"))]
fn lock(dir: &Path) -> StoreResult<std::fs::File> {
    Ok(std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(dir.join("nisaba.lock"))?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_data_directory_has_one_server() {
        let dir = tempfile::tempdir().unwrap();
        let first = Store::open(dir.path()).unwrap();
        let second = Store::open(dir.path()).expect_err("refused");
        assert!(
            second.to_string().contains("another nisaba process"),
            "{second}"
        );
        assert!(Store::open_shared(dir.path()).is_ok());
        drop(first);
        assert!(Store::open(dir.path()).is_ok());
    }

    #[test]
    fn a_full_disk_is_told_apart() {
        let e = StoreError::from(std::io::Error::from(std::io::ErrorKind::StorageFull));
        assert!(matches!(e, StoreError::Full(_)));
        assert!(StoreError::is_full(&e.to_string()));
        let e = StoreError::from(std::io::Error::from(std::io::ErrorKind::NotFound));
        assert!(!StoreError::is_full(&e.to_string()));
    }
}
