//! Everything Nisaba keeps on disk.
//!
//! A data directory holds `nisaba.db` (an `SQLite` database in WAL mode),
//! `assets/` (content-addressed files), `fonts/` (fonts the administrator
//! adds), `packages/` (cached Typst packages), and `projects/` (materialized
//! workspace directories when no custom `disk_path` is set). The database
//! holds accounts, `tower_sessions`, share links, guest sessions, invitations,
//! password resets, projects, memberships, checkpoints, assets, the first-run
//! setup code, and each project's Loro update log and latest snapshot.
//! `secret.key` is the key of the secrets in the database ([`vault`]), unless
//! a setting names another file.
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
mod agents;
mod assets;
mod checkpoints;
mod git;
mod invitations;
mod log;
mod projects;
mod sessions;
mod share_links;
mod vault;

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

use rusqlite::Connection;
use sha2::{Digest, Sha256};

use crate::access::Grants;

pub use accounts::{SessionInfo, Setup, new_id};
pub use agents::AgentCaller;
pub use assets::is_hash;
pub use checkpoints::{CheckpointInsert, StoredCheckpoint};
pub use git::{ProjectGitRecord, SavedToken};
pub use invitations::{InvitationRefusal, ResetRefusal};
pub use projects::Refusal;
pub use sessions::{CREATED_AT_SESSION_KEY, GUEST_SESSION_KEY, USER_ID_SESSION_KEY};
pub use share_links::ShareRefusal;
pub use vault::default_key_file;
use vault::{Place, Vault};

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
  revoked_at INTEGER,
  token_hash BLOB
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
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token_hash BLOB NOT NULL UNIQUE,
  access TEXT NOT NULL CHECK (access IN ('suggest','full')),
  all_projects INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS agents_user ON agents(user_id);
CREATE TABLE IF NOT EXISTS agent_projects (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  PRIMARY KEY (agent_id, project_id)
);
CREATE TABLE IF NOT EXISTS agent_visits (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  PRIMARY KEY (project_id, agent_id)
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
    vault: Vault,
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

/// SHA-256 hash of a random invitation, reset or share link token.
fn token_hash(token: &str) -> Vec<u8> {
    Sha256::digest(token.as_bytes()).to_vec()
}

/// What the database holds in place of a session ID, the secret in the cookie:
/// its hash, so that a copy of the database signs nobody in. IDs are random
/// enough that a plain hash cannot be reversed. Open sockets keep the ID
/// itself, in memory only.
fn session_key(id: &str) -> String {
    hex(&Sha256::digest(id.as_bytes()))
}

impl Store {
    /// Opens (creating if needed) the data directory at `dir` and locks it
    /// for this process.
    pub fn open(dir: &Path) -> StoreResult<Self> {
        Self::open_with(dir, true, None)
    }

    /// Opens the data directory without taking its lock, for a tool that
    /// works beside a running server (`nisaba setup`) and for tests.
    pub fn open_shared(dir: &Path) -> StoreResult<Self> {
        Self::open_with(dir, false, None)
    }

    /// Opens the data directory, locked for this process when `exclusive`,
    /// with the key in `key_file`, or else the one in the data directory.
    pub fn open_with(dir: &Path, exclusive: bool, key_file: Option<&Path>) -> StoreResult<Self> {
        for sub in ["assets", "fonts", "git", "packages", "projects"] {
            std::fs::create_dir_all(dir.join(sub))?;
        }
        let lock = if exclusive { Some(lock(dir)?) } else { None };
        let vault = Vault::load(dir, key_file)?;
        let path = dir.join("nisaba.db");
        let writer = Connection::open(&path)?;
        let new: bool =
            writer.query_row("SELECT count(*) = 0 FROM sqlite_schema", [], |r| r.get(0))?;
        writer.execute_batch(
            "PRAGMA auto_vacuum = INCREMENTAL; PRAGMA journal_mode = WAL; \
             PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;",
        )?;
        writer.execute_batch(SCHEMA)?;
        migrate_projects_columns(&writer)?;
        migrate_checkpoints_snapshot_id(&writer)?;
        migrate_share_links_token_hash(&writer)?;
        if new {
            writer.pragma_update(None, "user_version", SECRETS_SCRUBBED)?;
        } else if exclusive {
            // Not beside a running server: an older one still reads plain tokens.
            seal_secrets(&writer, &vault)?;
        }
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
                vault,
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

    fn vault(&self) -> &Vault {
        &self.inner.vault
    }

    /// How many saved secrets the present key does not open: Git tokens, and
    /// share links in use.
    pub fn locked_secrets(&self) -> StoreResult<usize> {
        self.read(|c| {
            let mut git = c.prepare(
                "SELECT project_id, repo_url, token FROM project_git WHERE token IS NOT NULL",
            )?;
            let mut links =
                c.prepare("SELECT id, token FROM share_links WHERE revoked_at IS NULL")?;
            let mut locked = 0;
            let mut rows = git.query([])?;
            while let Some(r) = rows.next()? {
                let (project, repo_url): (String, String) = (r.get(0)?, r.get(1)?);
                let place = Place::Git {
                    project: &project,
                    repo_url: &repo_url,
                };
                locked += usize::from(self.vault().open(place, &r.get::<_, String>(2)?).is_none());
            }
            let mut rows = links.query([])?;
            while let Some(r) = rows.next()? {
                let id: String = r.get(0)?;
                let place = Place::ShareLink { id: &id };
                locked += usize::from(self.vault().open(place, &r.get::<_, String>(1)?).is_none());
            }
            Ok(locked)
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

fn migrate_share_links_token_hash(conn: &Connection) -> StoreResult<()> {
    if !table_has_column(conn, "share_links", "token_hash")? {
        conn.execute_batch("ALTER TABLE share_links ADD COLUMN token_hash BLOB;")?;
    }
    conn.execute_batch(
        "CREATE UNIQUE INDEX IF NOT EXISTS share_links_token_hash ON share_links(token_hash);",
    )?;
    Ok(())
}

/// `user_version` once every secret in the database is sealed.
const SECRETS_SEALED: i64 = 1;
/// `user_version` once the file holds no remains of the plain secrets either.
const SECRETS_SCRUBBED: i64 = 2;

/// Seals the tokens a server before this one stored as plain text and ends
/// the sessions it stored under their plain IDs, then
/// rewrites the database so that no free page keeps them. A rewrite that
/// fails, on a full disk for example, is tried again at the next start.
fn seal_secrets(conn: &Connection, vault: &Vault) -> StoreResult<()> {
    let version: i64 = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
    if version >= SECRETS_SCRUBBED {
        return Ok(());
    }
    if version < SECRETS_SEALED {
        let tx = conn.unchecked_transaction()?;
        let git: Vec<(String, String, String)> = tx
            .prepare("SELECT project_id, repo_url, token FROM project_git WHERE token IS NOT NULL")?
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
            .collect::<Result<_, _>>()?;
        for (project, repo_url, token) in &git {
            let sealed = vault.seal(Place::Git { project, repo_url }, token)?;
            tx.execute(
                "UPDATE project_git SET token = ?2 WHERE project_id = ?1",
                rusqlite::params![project, sealed],
            )?;
        }
        let links: Vec<(String, String)> = tx
            .prepare("SELECT id, token FROM share_links")?
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<Result<_, _>>()?;
        for (id, token) in &links {
            let sealed = vault.seal(Place::ShareLink { id }, token)?;
            tx.execute(
                "UPDATE share_links SET token = ?2, token_hash = ?3 WHERE id = ?1",
                rusqlite::params![id, sealed, token_hash(token)],
            )?;
        }
        // Sessions were stored under their plain IDs. People sign in again.
        tx.execute_batch("DELETE FROM share_guests; DELETE FROM tower_sessions;")?;
        tx.pragma_update(None, "user_version", SECRETS_SEALED)?;
        tx.commit()?;
    }
    let scrubbed = (|| -> rusqlite::Result<bool> {
        conn.execute_batch("VACUUM;")?;
        let busy: bool = conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| r.get(0))?;
        Ok(!busy)
    })();
    match scrubbed {
        Ok(true) => conn.pragma_update(None, "user_version", SECRETS_SCRUBBED)?,
        Ok(false) => tracing::warn!(
            "the database is in use; the next start clears the remains of unencrypted tokens"
        ),
        Err(e) => tracing::warn!(
            "cannot rewrite the database to clear the remains of unencrypted tokens, the next start tries again: {e}"
        ),
    }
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

    const GIT_TOKEN: &str = "ghp_plain_in_the_old_database";
    const SESSION: &str = "plain-session-id-in-the-old-database";
    const LINK_TOKEN: &str = "sharelinkplainintheolddatabase";

    /// Every byte the database's files hold.
    fn bytes_of(dir: &Path) -> Vec<u8> {
        ["nisaba.db", "nisaba.db-wal"]
            .iter()
            .flat_map(|f| std::fs::read(dir.join(f)).unwrap_or_default())
            .collect()
    }

    fn holds(haystack: &[u8], needle: &str) -> bool {
        haystack
            .windows(needle.len())
            .any(|w| w == needle.as_bytes())
    }

    /// A data directory as the server before sealed secrets left it.
    fn old_database(dir: &Path) {
        let conn = Connection::open(dir.join("nisaba.db")).unwrap();
        conn.execute_batch(&SCHEMA.replace(
            "revoked_at INTEGER,\n  token_hash BLOB",
            "revoked_at INTEGER",
        ))
        .unwrap();
        assert!(!table_has_column(&conn, "share_links", "token_hash").unwrap());
        conn.execute_batch(&format!(
            "INSERT INTO users VALUES ('u','u@example.org','U','x',1,0);
             INSERT INTO projects VALUES ('p','Paper',0,0,'e','main.typ',NULL);
             INSERT INTO project_git VALUES
               ('p','https://github.com/o/r','main',NULL,'{GIT_TOKEN}',NULL,NULL,0);
             INSERT INTO share_links VALUES ('l','p','{LINK_TOKEN}','viewer',NULL,'u',0,NULL);
             INSERT INTO tower_sessions VALUES ('{SESSION}', x'7b7d', 99999999999, 'u', NULL);
             INSERT INTO settings VALUES ('gone', '{GIT_TOKEN}-in-a-free-page');
             DELETE FROM settings;"
        ))
        .unwrap();
    }

    #[test]
    fn plain_tokens_of_an_old_database_are_sealed_and_leave_no_trace() {
        let dir = tempfile::tempdir().unwrap();
        old_database(dir.path());
        assert!(holds(&bytes_of(dir.path()), GIT_TOKEN));

        // A tool beside a running old server changes nothing it reads.
        drop(Store::open_shared(dir.path()).unwrap());
        assert!(holds(&bytes_of(dir.path()), LINK_TOKEN));

        for _ in 0..2 {
            let store = Store::open(dir.path()).unwrap();
            let bytes = bytes_of(dir.path());
            for plain in [GIT_TOKEN, LINK_TOKEN, SESSION] {
                assert!(!holds(&bytes, plain), "{plain}");
            }
            assert!(store.session(SESSION).unwrap().is_none());
            let git = store.get_project_git("p").unwrap().unwrap();
            assert!(git.token == SavedToken::Ready(GIT_TOKEN.into()));
            assert!(store.share_link_info(LINK_TOKEN).unwrap().is_some());
            let links = store.list_share_links("p").unwrap();
            assert_eq!(links[0].token.as_deref(), Some(LINK_TOKEN));
            assert_eq!(store.locked_secrets().unwrap(), 0);
        }
    }

    #[test]
    fn a_session_id_is_never_written_to_disk() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        let user = crate::api::User {
            id: "u".into(),
            email: "u@example.org".into(),
            name: "U".into(),
            is_admin: true,
            has_password: true,
        };
        store.create_account(&user, "x").unwrap().unwrap();
        store.create_project("p", "P", "u").unwrap();
        store
            .create_share_link("p", crate::api::ShareRole::Viewer, None, "u", LINK_TOKEN)
            .unwrap();
        store.create_session(SESSION, "u").unwrap();
        store
            .join_share_link(LINK_TOKEN, "g", "Guest", SESSION)
            .unwrap()
            .unwrap();
        assert!(!holds(&bytes_of(dir.path()), SESSION));
        assert!(store.session(SESSION).unwrap().is_some());
        // What a copy of the database shows does not work as a session ID.
        assert!(store.session(&session_key(SESSION)).unwrap().is_none());
        assert!(store.grant(SESSION, "p").unwrap().is_ok());
        assert!(store.grant_guest(SESSION, "g", "p", None).unwrap().is_ok());
        store.delete_session(SESSION).unwrap();
        assert!(store.session(SESSION).unwrap().is_none());
    }

    #[test]
    fn without_the_old_key_links_still_work_and_a_token_can_be_entered_again() {
        let dir = tempfile::tempdir().unwrap();
        old_database(dir.path());
        drop(Store::open(dir.path()).unwrap());
        std::fs::remove_file(default_key_file(dir.path())).unwrap();

        let store = Store::open(dir.path()).unwrap();
        assert_eq!(store.locked_secrets().unwrap(), 2);
        let git = store.get_project_git("p").unwrap().unwrap();
        assert!(git.token == SavedToken::Unreadable);
        assert!(store.share_link_info(LINK_TOKEN).unwrap().is_some());
        assert_eq!(store.list_share_links("p").unwrap()[0].token, None);

        assert!(
            !store
                .set_git_token("p", "https://github.com/o/other", "new")
                .unwrap()
        );
        assert!(store.set_git_token("p", &git.repo_url, "new").unwrap());
        let git = store.get_project_git("p").unwrap().unwrap();
        assert!(git.token == SavedToken::Ready("new".into()));
        assert_eq!(store.locked_secrets().unwrap(), 1);
    }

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
