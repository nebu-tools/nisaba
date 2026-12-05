//! Checkpoints: saved Loro frontiers for a project's history.

use rusqlite::{OptionalExtension, Row, params};

use super::{Store, StoreResult, new_id, now_secs};
use crate::api::{Checkpoint, CheckpointKind};

/// A checkpoint row together with its frontiers and optional archived snapshot
/// (present for checkpoints created before an archive import replaced the doc).
#[derive(Debug, Clone)]
pub struct StoredCheckpoint {
    pub checkpoint: Checkpoint,
    pub frontiers: Vec<u8>,
    pub snapshot: Option<Vec<u8>>,
}

const CHECKPOINT_SELECT: &str = "SELECT c.id, c.name, c.kind, c.author_id, u.name, c.created_at
    FROM checkpoints c
    LEFT JOIN users u ON u.id = c.author_id";

fn checkpoint_row(r: &Row<'_>) -> rusqlite::Result<Checkpoint> {
    let kind: String = r.get(2)?;
    Ok(Checkpoint {
        id: r.get(0)?,
        name: r.get(1)?,
        kind: CheckpointKind::parse(&kind).unwrap_or(CheckpointKind::Auto),
        author_id: r.get(3)?,
        author_name: r.get(4)?,
        created_at: r.get(5)?,
    })
}

impl Store {
    /// Saves a checkpoint for `project_id`. Returns `Ok(None)` if the project
    /// does not exist.
    pub fn create_checkpoint(
        &self,
        project_id: &str,
        name: Option<&str>,
        frontiers: &[u8],
        author_id: Option<&str>,
        kind: CheckpointKind,
    ) -> StoreResult<Option<Checkpoint>> {
        self.insert_checkpoint(project_id, name, frontiers, author_id, kind, false)
            .map(|(created, _)| created)
    }

    /// Saves a checkpoint only when `frontiers` differs from the latest
    /// checkpoint of `project_id`. Returns `Ok(None)` if unchanged or if the
    /// project does not exist.
    pub fn create_checkpoint_if_changed(
        &self,
        project_id: &str,
        name: Option<&str>,
        frontiers: &[u8],
        author_id: Option<&str>,
        kind: CheckpointKind,
    ) -> StoreResult<Option<Checkpoint>> {
        self.insert_checkpoint(project_id, name, frontiers, author_id, kind, true)
            .map(|(created, _)| created)
    }

    /// Saves a safety checkpoint when `frontiers` differs from the latest
    /// checkpoint, or returns the existing latest checkpoint's ID when
    /// `frontiers` already matches it so callers always have a revert target.
    pub fn ensure_safety_checkpoint(
        &self,
        project_id: &str,
        name: Option<&str>,
        frontiers: &[u8],
        author_id: Option<&str>,
        kind: CheckpointKind,
    ) -> StoreResult<(Option<Checkpoint>, Option<String>)> {
        self.insert_checkpoint(project_id, name, frontiers, author_id, kind, true)
    }

    fn insert_checkpoint(
        &self,
        project_id: &str,
        name: Option<&str>,
        frontiers: &[u8],
        author_id: Option<&str>,
        kind: CheckpointKind,
        skip_if_unchanged: bool,
    ) -> StoreResult<(Option<Checkpoint>, Option<String>)> {
        self.write(|c| {
            let tx = c.transaction()?;
            let exists = tx
                .query_row(
                    "SELECT 1 FROM projects WHERE id = ?1",
                    [project_id],
                    |_| Ok(()),
                )
                .optional()?
                .is_some();
            if !exists {
                return Ok((None, None));
            }
            if skip_if_unchanged {
                let latest: Option<(String, Vec<u8>)> = tx
                    .query_row(
                        "SELECT id, frontiers FROM checkpoints
                         WHERE project_id = ?1 AND snapshot_id IS NULL
                         ORDER BY created_at DESC, rowid DESC LIMIT 1",
                        [project_id],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()?;
                if let Some((latest_id, latest_frontiers)) = latest
                    && latest_frontiers.as_slice() == frontiers
                {
                    return Ok((None, Some(latest_id)));
                }
            }
            let id = new_id();
            let now = now_secs();
            tx.execute(
                "INSERT INTO checkpoints (id, project_id, name, frontiers, author_id, created_at, kind)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![id, project_id, name, frontiers, author_id, now, kind.as_str()],
            )?;
            let created = tx
                .query_row(
                    &format!("{CHECKPOINT_SELECT} WHERE c.id = ?1"),
                    [&id],
                    checkpoint_row,
                )
                .optional()?;
            tx.commit()?;
            let revert_id = created.as_ref().map(|c| c.id.clone());
            Ok((created, revert_id))
        })
    }

    /// Lists checkpoints for `project_id`, newest first.
    pub fn list_checkpoints(&self, project_id: &str) -> StoreResult<Vec<Checkpoint>> {
        self.read(|c| {
            let mut stmt = c.prepare(&format!(
                "{CHECKPOINT_SELECT} WHERE c.project_id = ?1
                 ORDER BY c.created_at DESC, c.rowid DESC"
            ))?;
            let rows = stmt
                .query_map([project_id], checkpoint_row)?
                .collect::<Result<_, _>>()?;
            Ok(rows)
        })
    }

    /// Reads one checkpoint, its encoded Loro frontiers, and its stored
    /// snapshot (when the checkpoint predates an archive import).
    pub fn get_checkpoint(
        &self,
        project_id: &str,
        checkpoint_id: &str,
    ) -> StoreResult<Option<StoredCheckpoint>> {
        self.read(|c| {
            Ok(c.query_row(
                "SELECT c.id, c.name, c.kind, c.author_id, u.name, c.created_at,
                        c.frontiers, s.snapshot
                 FROM checkpoints c
                 LEFT JOIN users u ON u.id = c.author_id
                 LEFT JOIN checkpoint_snapshots s ON s.id = c.snapshot_id
                 WHERE c.project_id = ?1 AND c.id = ?2",
                params![project_id, checkpoint_id],
                |r| {
                    let checkpoint = checkpoint_row(r)?;
                    let frontiers: Vec<u8> = r.get(6)?;
                    let snapshot: Option<Vec<u8>> = r.get(7)?;
                    Ok(StoredCheckpoint {
                        checkpoint,
                        frontiers,
                        snapshot,
                    })
                },
            )
            .optional()?)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::User;

    fn test_user(id: &str, email: &str, name: &str) -> User {
        User {
            id: id.into(),
            email: email.into(),
            name: name.into(),
            is_admin: false,
            has_password: true,
        }
    }

    #[test]
    fn checkpoints_deduplicate_order_and_cascade() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        let alice = test_user("u1", "alice@example.org", "Alice");
        store.create_account(&alice, "hash").unwrap().unwrap();
        store.create_project("p1", "Rock pools", "u1").unwrap();

        let first = store
            .create_checkpoint_if_changed("p1", None, b"f1", None, CheckpointKind::Auto)
            .unwrap()
            .expect("first auto checkpoint");
        assert_eq!(first.kind, CheckpointKind::Auto);
        assert_eq!(first.author_id, None);
        assert_eq!(first.author_name, None);

        // Same frontiers: skipped by create_checkpoint_if_changed.
        let dup = store
            .create_checkpoint_if_changed("p1", None, b"f1", None, CheckpointKind::Auto)
            .unwrap();
        assert!(dup.is_none());

        // Manual checkpoint with same frontiers is still allowed.
        let manual = store
            .create_checkpoint(
                "p1",
                Some("Draft 1"),
                b"f1",
                Some("u1"),
                CheckpointKind::Manual,
            )
            .unwrap()
            .expect("manual checkpoint");
        assert_eq!(manual.name.as_deref(), Some("Draft 1"));
        assert_eq!(manual.author_name.as_deref(), Some("Alice"));

        // Different frontiers: created.
        let second = store
            .create_checkpoint_if_changed(
                "p1",
                Some("Before restore"),
                b"f2",
                Some("u1"),
                CheckpointKind::Restore,
            )
            .unwrap()
            .expect("restore checkpoint");
        assert_eq!(second.kind, CheckpointKind::Restore);

        // Newest first.
        let list = store.list_checkpoints("p1").unwrap();
        assert_eq!(list.len(), 3);
        assert_eq!(list[0].id, second.id);
        assert_eq!(list[1].id, manual.id);
        assert_eq!(list[2].id, first.id);

        let stored = store.get_checkpoint("p1", &manual.id).unwrap().unwrap();
        assert_eq!(stored.checkpoint, manual);
        assert_eq!(stored.frontiers, b"f1");
        assert!(stored.snapshot.is_none());

        // Deleting the project cascades checkpoints.
        store.delete_project("p1").unwrap();
        assert!(store.list_checkpoints("p1").unwrap().is_empty());
    }
}
