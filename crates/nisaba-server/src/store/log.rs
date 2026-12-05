//! Each project's update log and snapshot: what the rooms load and write.

use loro::VersionVector;
use nisaba_sync::{LogSize, RoomStore, Stored};
use rusqlite::{OptionalExtension, params};

use super::{Store, StoreError, StoreResult, now_secs};

/// Loads the authoritative committed `LoroDoc` for `project_id` directly from
/// `doc_snapshots` and `doc_updates` inside an open `SQLite` transaction.
pub(crate) fn load_doc_in_tx(
    tx: &rusqlite::Transaction<'_>,
    project_id: &str,
) -> StoreResult<loro::LoroDoc> {
    let snapshot: Option<Vec<u8>> = tx
        .query_row(
            "SELECT bytes FROM doc_snapshots WHERE project_id = ?1",
            [project_id],
            |r| r.get(0),
        )
        .optional()?;
    let log: Vec<Vec<u8>> = {
        let mut stmt =
            tx.prepare("SELECT bytes FROM doc_updates WHERE project_id = ?1 ORDER BY seq")?;
        stmt.query_map([project_id], |r| r.get(0))?
            .collect::<Result<_, _>>()?
    };
    let doc = loro::LoroDoc::new();
    nisaba_sync::configure_text_styles(&doc);
    if let Some(bytes) = snapshot {
        doc.import(&bytes)
            .map_err(|e| StoreError::Other(format!("stored snapshot does not import: {e}")))?;
    }
    for update in &log {
        doc.import(update)
            .map_err(|e| StoreError::Other(format!("stored update does not import: {e}")))?;
    }
    Ok(doc)
}

/// `updated_at` of a project moves at most this often, so a busy project
/// does not rewrite its row on every keystroke.
const UPDATED_EVERY: i64 = 60;

impl Store {
    /// Number of log rows for a project.
    pub fn log_len(&self, project_id: &str) -> StoreResult<i64> {
        self.read(|c| {
            Ok(c.query_row(
                "SELECT count(*) FROM doc_updates WHERE project_id = ?1",
                [project_id],
                |r| r.get(0),
            )?)
        })
    }

    /// The bytes a project stores: snapshot and log.
    pub fn stored_bytes(&self, project_id: &str) -> StoreResult<i64> {
        self.read(|c| {
            Ok(c.query_row(
                "SELECT coalesce((SELECT length(bytes) FROM doc_snapshots WHERE project_id = ?1), 0)
                      + coalesce((SELECT sum(length(bytes)) FROM doc_updates WHERE project_id = ?1), 0)",
                [project_id],
                |r| r.get(0),
            )?)
        })
    }
}

impl RoomStore for Store {
    fn load(&self, project: &str) -> Result<Stored, String> {
        Ok(self.read(|c| {
            // One read transaction, so the epoch, snapshot and log are of the
            // same moment even while a compaction or replacement commits.
            c.execute_batch("BEGIN")?;
            let loaded = (|| {
                let epoch: String = c
                    .query_row("SELECT epoch FROM projects WHERE id = ?1", [project], |r| {
                        r.get(0)
                    })
                    .optional()?
                    .unwrap_or_default();
                let snapshot = c
                    .query_row(
                        "SELECT bytes FROM doc_snapshots WHERE project_id = ?1",
                        [project],
                        |r| r.get(0),
                    )
                    .optional()?;
                let mut stmt =
                    c.prepare("SELECT bytes FROM doc_updates WHERE project_id = ?1 ORDER BY seq")?;
                let log = stmt
                    .query_map([project], |r| r.get(0))?
                    .collect::<Result<_, _>>()?;
                Ok::<_, rusqlite::Error>(Stored {
                    epoch,
                    snapshot,
                    log,
                })
            })();
            c.execute_batch("COMMIT")?;
            Ok(loaded?)
        })?)
    }

    /// Checks `admit` under the write lock, the lock every sign-out,
    /// removal, replacement and role change ends its grants under, so access
    /// ends either before the append (and nothing is written) or after it. A
    /// project that was deleted or replaced (epoch changed) takes nothing.
    fn append(
        &self,
        project: &str,
        expected_epoch: &str,
        update: &[u8],
        admit: &dyn Fn() -> bool,
    ) -> Result<bool, String> {
        Ok(self.write(|c| {
            if !admit() {
                return Ok(false);
            }
            let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let current_epoch: Option<String> = tx
                .query_row("SELECT epoch FROM projects WHERE id = ?1", [project], |r| {
                    r.get(0)
                })
                .optional()?;
            if current_epoch.as_deref() != Some(expected_epoch) {
                return Ok(false);
            }
            tx.execute(
                "INSERT INTO doc_updates (project_id, seq, bytes) VALUES (?1,
                   (SELECT coalesce(max(seq), 0) + 1 FROM doc_updates WHERE project_id = ?1), ?2)",
                params![project, update],
            )?;
            let now = now_secs();
            tx.execute(
                "UPDATE projects SET updated_at = ?2 WHERE id = ?1 AND updated_at <= ?3",
                params![project, now, now - UPDATED_EVERY],
            )?;
            crate::crash::point("append:before-commit");
            tx.commit()?;
            crate::crash::point("append:after-commit");
            Ok(true)
        })?)
    }

    /// Replaces the snapshot and, in the same transaction, drops every log
    /// row the snapshot already contains, only when the project's epoch still
    /// equals `expected_epoch`. Returns `Ok(None)` when the project was
    /// deleted or replaced; otherwise returns what is left in the log.
    fn compact(
        &self,
        project: &str,
        expected_epoch: &str,
        covers: &VersionVector,
        snapshot: &[u8],
    ) -> Result<Option<LogSize>, String> {
        Ok(self.write(|c| {
            let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let current_epoch: Option<String> = tx
                .query_row("SELECT epoch FROM projects WHERE id = ?1", [project], |r| {
                    r.get(0)
                })
                .optional()?;
            if current_epoch.as_deref() != Some(expected_epoch) {
                return Ok(None);
            }
            tx.execute(
                "INSERT INTO doc_snapshots (project_id, bytes) VALUES (?1, ?2)
                 ON CONFLICT (project_id) DO UPDATE SET bytes = excluded.bytes",
                params![project, snapshot],
            )?;
            crate::crash::point("compact:snapshot-written");
            let mut left = LogSize::default();
            let covered: Vec<i64> = {
                let mut stmt =
                    tx.prepare("SELECT seq, bytes FROM doc_updates WHERE project_id = ?1")?;
                let rows = stmt.query_map([project], |r| {
                    Ok((r.get::<_, i64>(0)?, r.get::<_, Vec<u8>>(1)?))
                })?;
                let mut covered = Vec::new();
                for row in rows {
                    let (seq, bytes) = row?;
                    match loro::LoroDoc::decode_import_blob_meta(&bytes, false) {
                        Ok(meta) if covers.includes_vv(&meta.partial_end_vv) => covered.push(seq),
                        _ => {
                            left.entries += 1;
                            left.bytes += bytes.len();
                        }
                    }
                }
                covered
            };
            for seq in covered {
                tx.execute(
                    "DELETE FROM doc_updates WHERE project_id = ?1 AND seq = ?2",
                    params![project, seq],
                )?;
            }
            crate::crash::point("compact:before-commit");
            tx.commit()?;
            crate::crash::point("compact:after-commit");
            Ok(Some(left))
        })?)
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, Ordering};

    use nisaba_sync::RoomStore as _;

    use super::*;
    use crate::api::User;

    /// The room asks whether a grant still holds while the write lock is
    /// held, and sign-outs and removals end grants under that lock, so no
    /// update is written after access ended.
    #[test]
    fn an_append_asks_for_access_under_the_lock_that_ends_it() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        let user = User {
            id: "u".into(),
            email: "u@example.org".into(),
            name: "U".into(),
            is_admin: false,
            has_password: true,
        };
        store.create_account(&user, "x").unwrap().unwrap();
        store.create_session("t", "u").unwrap();
        store.create_project("p", "P", "u").unwrap();
        let grant = store.grant("t", "p").unwrap().unwrap();
        let access = grant.access();
        let locked = AtomicBool::new(false);
        let asked = || {
            locked.store(store.inner.writer.try_lock().is_err(), Ordering::SeqCst);
            access().is_some()
        };
        let epoch = store.load("p").unwrap().epoch;
        assert!(store.append("p", &epoch, b"one", &asked).unwrap());
        assert!(locked.load(Ordering::SeqCst), "asked outside the lock");
        store.delete_session("t").unwrap();
        assert!(!store.append("p", &epoch, b"two", &asked).unwrap());
        assert_eq!(store.log_len("p").unwrap(), 1);
        // A deleted project takes nothing, whoever asks.
        store.delete_project("p").unwrap();
        assert!(!store.append("p", &epoch, b"three", &|| true).unwrap());
        assert_eq!(store.log_len("p").unwrap(), 0);
    }

    #[test]
    fn old_epoch_compact_and_append_are_rejected_after_replace_and_safety_snapshot_matches_db() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        let user = User {
            id: "u".into(),
            email: "u@example.org".into(),
            name: "U".into(),
            is_admin: false,
            has_password: true,
        };
        store.create_account(&user, "x").unwrap().unwrap();
        store.create_project("p", "P", "u").unwrap();

        let old_epoch = store.load("p").unwrap().epoch;
        let doc1 = loro::LoroDoc::new();
        nisaba_sync::configure_text_styles(&doc1);
        doc1.get_text("main").insert(0, "before-replace").unwrap();
        doc1.commit();
        let u1 = doc1.export(loro::ExportMode::all_updates()).unwrap();
        assert!(store.append("p", &old_epoch, &u1, &|| true).unwrap());

        let old_vv = doc1.oplog_vv();
        let old_snapshot = doc1.export(loro::ExportMode::Snapshot).unwrap();

        let doc2 = loro::LoroDoc::new();
        nisaba_sync::configure_text_styles(&doc2);
        doc2.get_text("main").insert(0, "imported-new").unwrap();
        doc2.commit();
        let imported_snapshot = doc2.export(loro::ExportMode::Snapshot).unwrap();

        let new_epoch = store
            .replace_project_document("p", "u", &imported_snapshot, &[])
            .unwrap()
            .expect("project replaced");
        assert_ne!(new_epoch, old_epoch);

        // Stale-epoch compaction must be rejected and must not overwrite the imported snapshot.
        assert_eq!(
            store
                .compact("p", &old_epoch, &old_vv, &old_snapshot)
                .unwrap(),
            None
        );
        // Stale-epoch append must be rejected and must not insert into doc_updates.
        assert!(!store.append("p", &old_epoch, &u1, &|| true).unwrap());

        let after = store.load("p").unwrap();
        assert_eq!(after.epoch, new_epoch);
        assert!(after.log.is_empty());
        let loaded_doc = loro::LoroDoc::new();
        nisaba_sync::configure_text_styles(&loaded_doc);
        loaded_doc.import(after.snapshot.as_ref().unwrap()).unwrap();
        assert_eq!(loaded_doc.get_text("main").to_string(), "imported-new");

        // Pre-import safety checkpoint snapshot + frontiers must match exact committed DB state.
        let cps = store.list_checkpoints("p").unwrap();
        assert_eq!(cps.len(), 1);
        let stored_cp = store.get_checkpoint("p", &cps[0].id).unwrap().unwrap();
        let cp_snap = stored_cp.snapshot.expect("safety snapshot");
        let cp_doc = loro::LoroDoc::new();
        nisaba_sync::configure_text_styles(&cp_doc);
        cp_doc.import(&cp_snap).unwrap();
        let frontiers = loro::Frontiers::decode(&stored_cp.frontiers).unwrap();
        cp_doc.checkout(&frontiers).unwrap();
        assert_eq!(cp_doc.get_text("main").to_string(), "before-replace");
    }
}
