//! Persistent GitHub repository sync configuration per project.

use rusqlite::{OptionalExtension, Row, params};

use super::{Store, StoreResult, now_secs};

/// One project's linked Git repository configuration.
///
/// The optional personal access `token` is intentionally redacted from `Debug`
/// output and must never be returned by HTTP responses or written into
/// `.git/config`.
#[derive(Clone, PartialEq, Eq)]
pub struct ProjectGitRecord {
    pub project_id: String,
    pub repo_url: String,
    pub branch: String,
    pub subdir: Option<String>,
    pub token: Option<String>,
    pub last_commit: Option<String>,
    pub last_synced_at: Option<i64>,
    pub created_at: i64,
}

impl std::fmt::Debug for ProjectGitRecord {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProjectGitRecord")
            .field("project_id", &self.project_id)
            .field("repo_url", &self.repo_url)
            .field("branch", &self.branch)
            .field("subdir", &self.subdir)
            .field("has_token", &self.token.is_some())
            .field("last_commit", &self.last_commit)
            .field("last_synced_at", &self.last_synced_at)
            .field("created_at", &self.created_at)
            .finish()
    }
}

fn record(r: &Row<'_>) -> rusqlite::Result<ProjectGitRecord> {
    Ok(ProjectGitRecord {
        project_id: r.get(0)?,
        repo_url: r.get(1)?,
        branch: r.get(2)?,
        subdir: r.get(3)?,
        token: r.get(4)?,
        last_commit: r.get(5)?,
        last_synced_at: r.get(6)?,
        created_at: r.get(7)?,
    })
}

impl Store {
    /// Returns the Git configuration for `project_id`, if connected.
    pub fn get_project_git(&self, project_id: &str) -> StoreResult<Option<ProjectGitRecord>> {
        self.read(|c| {
            Ok(c.query_row(
                "SELECT project_id, repo_url, branch, subdir, token, last_commit, last_synced_at, created_at
                 FROM project_git WHERE project_id = ?1",
                [project_id],
                record,
            )
            .optional()?)
        })
    }

    /// Inserts or replaces the Git configuration for `project_id`.
    #[expect(clippy::too_many_arguments, reason = "writes all project_git columns")]
    pub fn set_project_git(
        &self,
        project_id: &str,
        repo_url: &str,
        branch: &str,
        subdir: Option<&str>,
        token: Option<&str>,
        last_commit: Option<&str>,
        last_synced_at: Option<i64>,
    ) -> StoreResult<ProjectGitRecord> {
        let now = now_secs();
        self.write(|c| {
            c.execute(
                "INSERT INTO project_git
                    (project_id, repo_url, branch, subdir, token, last_commit, last_synced_at, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                 ON CONFLICT (project_id) DO UPDATE SET
                    repo_url = excluded.repo_url,
                    branch = excluded.branch,
                    subdir = excluded.subdir,
                    token = excluded.token,
                    last_commit = excluded.last_commit,
                    last_synced_at = excluded.last_synced_at",
                params![
                    project_id,
                    repo_url,
                    branch,
                    subdir,
                    token,
                    last_commit,
                    last_synced_at,
                    now
                ],
            )?;
            let row = c.query_row(
                "SELECT project_id, repo_url, branch, subdir, token, last_commit, last_synced_at, created_at
                 FROM project_git WHERE project_id = ?1",
                [project_id],
                record,
            )?;
            Ok(row)
        })
    }

    /// Updates `last_commit` (when `Some`) and `last_synced_at` for `project_id`.
    pub fn update_project_git_sync(
        &self,
        project_id: &str,
        last_commit: Option<&str>,
        last_synced_at: i64,
    ) -> StoreResult<()> {
        self.write(|c| {
            c.execute(
                "UPDATE project_git
                 SET last_commit = COALESCE(?2, last_commit), last_synced_at = ?3
                 WHERE project_id = ?1",
                params![project_id, last_commit, last_synced_at],
            )?;
            Ok(())
        })
    }

    /// Removes the Git configuration for `project_id`. Returns `true` if a row was deleted.
    pub fn delete_project_git(&self, project_id: &str) -> StoreResult<bool> {
        self.write(|c| {
            let removed = c.execute(
                "DELETE FROM project_git WHERE project_id = ?1",
                [project_id],
            )?;
            Ok(removed > 0)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::User;

    #[test]
    fn project_git_crud_and_debug_redaction() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        store
            .create_account(
                &User {
                    id: "u1".into(),
                    email: "u1@example.org".into(),
                    name: "U1".into(),
                    is_admin: true,
                    has_password: true,
                },
                "x",
            )
            .unwrap()
            .unwrap();
        store.create_project("p1", "Paper", "u1").unwrap();

        assert!(store.get_project_git("p1").unwrap().is_none());

        let rec = store
            .set_project_git(
                "p1",
                "https://github.com/org/repo",
                "main",
                Some("paper"),
                Some("ghp_super_secret_token"),
                Some("abc1234"),
                None,
            )
            .unwrap();
        assert_eq!(rec.repo_url, "https://github.com/org/repo");
        assert_eq!(rec.branch, "main");
        assert_eq!(rec.subdir.as_deref(), Some("paper"));
        assert_eq!(rec.token.as_deref(), Some("ghp_super_secret_token"));
        assert_eq!(rec.last_commit.as_deref(), Some("abc1234"));
        assert_eq!(rec.last_synced_at, None);

        let dbg = format!("{rec:?}");
        assert!(!dbg.contains("ghp_super_secret_token"), "{dbg}");
        assert!(dbg.contains("has_token: true"), "{dbg}");

        store
            .update_project_git_sync("p1", Some("def5678"), 1_700_000_000)
            .unwrap();
        let updated = store.get_project_git("p1").unwrap().unwrap();
        assert_eq!(updated.last_commit.as_deref(), Some("def5678"));
        assert_eq!(updated.last_synced_at, Some(1_700_000_000));

        // Updating with None commit preserves existing last_commit.
        store
            .update_project_git_sync("p1", None, 1_700_000_099)
            .unwrap();
        let updated2 = store.get_project_git("p1").unwrap().unwrap();
        assert_eq!(updated2.last_commit.as_deref(), Some("def5678"));
        assert_eq!(updated2.last_synced_at, Some(1_700_000_099));

        assert!(store.delete_project_git("p1").unwrap());
        assert!(!store.delete_project_git("p1").unwrap());
        assert!(store.get_project_git("p1").unwrap().is_none());
    }
}
