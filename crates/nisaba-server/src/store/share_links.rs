//! Revocable Overleaf-style share links and instant guest access.

use rusqlite::{OptionalExtension, params};

use super::sessions::GUEST_SESSION_KEY;
use super::{Place, Store, StoreResult, new_id, now_secs, session_key, token_hash};
use crate::api::{GuestSession, Member, Role, ShareLink, ShareLinkPublicInfo, ShareRole};

/// Why a share-link operation was refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShareRefusal {
    NotFound,
}

fn parse_share_role(s: &str) -> Role {
    match s {
        "editor" => Role::Editor,
        "commenter" => Role::Commenter,
        _ => Role::Viewer,
    }
}

fn share_role_enum(s: &str) -> ShareRole {
    match s {
        "editor" => ShareRole::Editor,
        "commenter" => ShareRole::Commenter,
        _ => ShareRole::Viewer,
    }
}

impl Store {
    /// Creates a new revocable share link for `project_id`.
    pub fn create_share_link(
        &self,
        project_id: &str,
        role: ShareRole,
        label: Option<&str>,
        created_by: &str,
        token: &str,
    ) -> StoreResult<ShareLink> {
        let id = new_id();
        let now = now_secs();
        let sealed = self.vault().seal(Place::ShareLink { id: &id }, token)?;
        self.write(|c| {
            c.execute(
                "INSERT INTO share_links
                    (id, project_id, token, token_hash, role, label, created_by, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![
                    id,
                    project_id,
                    sealed,
                    token_hash(token),
                    role.as_str(),
                    label,
                    created_by,
                    now
                ],
            )?;
            let created_by_name: Option<String> = c
                .query_row("SELECT name FROM users WHERE id = ?1", [created_by], |r| {
                    r.get(0)
                })
                .optional()?;
            Ok(ShareLink {
                id,
                token: Some(token.to_owned()),
                role,
                label: label.map(str::to_owned),
                created_by_name,
                created_at: now,
                guest_count: 0,
            })
        })
    }

    /// Lists active (non-revoked) share links for a project.
    pub fn list_share_links(&self, project_id: &str) -> StoreResult<Vec<ShareLink>> {
        self.read(|c| {
            let mut stmt = c.prepare(
                "SELECT s.id, s.token, s.role, s.label, u.name, s.created_at,
                        (SELECT count(*) FROM share_guests g WHERE g.share_link_id = s.id)
                 FROM share_links s
                 LEFT JOIN users u ON u.id = s.created_by
                 WHERE s.project_id = ?1 AND s.revoked_at IS NULL
                 ORDER BY s.created_at DESC, s.id DESC",
            )?;
            let rows = stmt
                .query_map([project_id], |r| {
                    let role_str: String = r.get(2)?;
                    let id: String = r.get(0)?;
                    let sealed: String = r.get(1)?;
                    Ok(ShareLink {
                        token: self.vault().open(Place::ShareLink { id: &id }, &sealed),
                        id,
                        role: share_role_enum(&role_str),
                        label: r.get(3)?,
                        created_by_name: r.get(4)?,
                        created_at: r.get(5)?,
                        guest_count: u32::try_from(r.get::<_, i64>(6)?).unwrap_or(0),
                    })
                })?
                .collect::<Result<_, _>>()?;
            Ok(rows)
        })
    }

    /// Public info for an active share link, or `None` if unknown or revoked.
    pub fn share_link_info(&self, token: &str) -> StoreResult<Option<ShareLinkPublicInfo>> {
        self.read(|c| {
            Ok(c.query_row(
                "SELECT s.project_id, p.name, s.role, s.label, u.name
                 FROM share_links s
                 JOIN projects p ON p.id = s.project_id
                 LEFT JOIN users u ON u.id = s.created_by
                 WHERE s.token_hash = ?1 AND s.revoked_at IS NULL",
                [token_hash(token)],
                |r| {
                    let role_str: String = r.get(2)?;
                    Ok(ShareLinkPublicInfo {
                        project_id: r.get(0)?,
                        project_name: r.get(1)?,
                        role: share_role_enum(&role_str),
                        label: r.get(3)?,
                        shared_by_name: r.get(4)?,
                    })
                },
            )
            .optional()?)
        })
    }

    /// Records a guest joining via an active share link.
    pub fn join_share_link(
        &self,
        token: &str,
        guest_id: &str,
        name: &str,
        session_id: &str,
    ) -> StoreResult<Result<GuestSession, ShareRefusal>> {
        let now = now_secs();
        self.write(|c| {
            let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let found: Option<(String, String, String)> = tx
                .query_row(
                    "SELECT id, project_id, role FROM share_links
                     WHERE token_hash = ?1 AND revoked_at IS NULL",
                    [token_hash(token)],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()?;
            let Some((share_link_id, project_id, role_str)) = found else {
                return Ok(Err(ShareRefusal::NotFound));
            };
            tx.execute(
                "INSERT INTO share_guests (id, share_link_id, project_id, name, session_id, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![
                    guest_id,
                    share_link_id,
                    project_id,
                    name,
                    session_key(session_id),
                    now
                ],
            )?;
            tx.commit()?;
            Ok(Ok(GuestSession {
                id: guest_id.to_owned(),
                name: name.to_owned(),
                project_id,
                role: parse_share_role(&role_str),
                share_link_id,
            }))
        })
    }

    /// Checks whether a guest session is still backed by an active (unrevoked)
    /// share link and returns its refreshed [`GuestSession`] info if so.
    pub fn active_guest(
        &self,
        guest_id: &str,
        project_id: &str,
    ) -> StoreResult<Option<GuestSession>> {
        self.read(|c| {
            Ok(c.query_row(
                "SELECT g.id, g.name, g.project_id, s.role, g.share_link_id
                 FROM share_guests g
                 JOIN share_links s ON s.id = g.share_link_id
                 WHERE g.id = ?1 AND g.project_id = ?2 AND s.revoked_at IS NULL",
                params![guest_id, project_id],
                |r| {
                    let role_str: String = r.get(3)?;
                    Ok(GuestSession {
                        id: r.get(0)?,
                        name: r.get(1)?,
                        project_id: r.get(2)?,
                        role: parse_share_role(&role_str),
                        share_link_id: r.get(4)?,
                    })
                },
            )
            .optional()?)
        })
    }

    /// Active guests on a project formatted as [`Member`] entries for attribution
    /// and the Share modal.
    pub fn active_guests_as_members(&self, project_id: &str) -> StoreResult<Vec<Member>> {
        self.read(|c| {
            let mut stmt = c.prepare(
                "SELECT g.id, g.name, s.role, s.label
                 FROM share_guests g
                 JOIN share_links s ON s.id = g.share_link_id
                 WHERE g.project_id = ?1 AND s.revoked_at IS NULL
                 ORDER BY g.name, g.created_at",
            )?;
            let rows = stmt
                .query_map([project_id], |r| {
                    let id: String = r.get(0)?;
                    let name: String = r.get(1)?;
                    let role_str: String = r.get(2)?;
                    let label: Option<String> = r.get(3)?;
                    Ok(Member {
                        user_id: format!("guest:{id}"),
                        email: String::new(),
                        name,
                        role: parse_share_role(&role_str),
                        is_guest: true,
                        agent: None,
                        share_link_label: label,
                    })
                })?
                .collect::<Result<_, _>>()?;
            Ok(rows)
        })
    }

    /// Revokes a share link, removes its guests and their guest session state,
    /// and immediately closes every connected guest WebSocket with `4004`.
    pub fn revoke_share_link(
        &self,
        project_id: &str,
        link_id: &str,
    ) -> StoreResult<Result<(), ShareRefusal>> {
        let now = now_secs();
        self.write(|c| {
            let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let updated = tx.execute(
                "UPDATE share_links SET revoked_at = ?3
                 WHERE id = ?1 AND project_id = ?2 AND revoked_at IS NULL",
                params![link_id, project_id, now],
            )?;
            if updated == 0 {
                return Ok(Err(ShareRefusal::NotFound));
            }
            let sessions: Vec<(String, String)> = {
                let mut stmt = tx.prepare(
                    "SELECT id, session_id FROM share_guests WHERE share_link_id = ?1",
                )?;
                stmt.query_map([link_id], |r| Ok((r.get(0)?, r.get(1)?)))?
                    .collect::<Result<_, _>>()?
            };
            tx.execute(
                "DELETE FROM share_guests WHERE share_link_id = ?1",
                [link_id],
            )?;
            for (guest_id, session_key) in sessions {
                // If this session also holds a signed-in account, strip only the guest
                // entry; otherwise delete the anonymous session row outright.
                let row: Option<(Vec<u8>, Option<String>)> = tx
                    .query_row(
                        "SELECT data, user_id FROM tower_sessions WHERE id = ?1 AND guest_id = ?2",
                        params![session_key, guest_id],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()?;
                if let Some((raw, user_id)) = row {
                    if user_id.is_some() {
                        if let Ok(mut map) = serde_json::from_slice::<serde_json::Map<String, serde_json::Value>>(&raw) {
                            map.remove(GUEST_SESSION_KEY);
                            if let Ok(encoded) = serde_json::to_vec(&map) {
                                tx.execute(
                                    "UPDATE tower_sessions SET data = ?2, guest_id = NULL WHERE id = ?1",
                                    params![session_key, encoded],
                                )?;
                            }
                        }
                    } else {
                        tx.execute("DELETE FROM tower_sessions WHERE id = ?1", [&session_key])?;
                    }
                }
            }
            tx.commit()?;
            self.grants().share_link_revoked(link_id);
            Ok(Ok(()))
        })
    }
}
