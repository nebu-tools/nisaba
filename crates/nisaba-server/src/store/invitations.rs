//! Project invitations and administrator-issued password-reset links.

use rusqlite::{Connection, OptionalExtension, params};

use super::accounts::insert_user;
use super::{Store, StoreResult, new_id, now_secs, token_hash};
use crate::api::{
    AcceptedInvitation, Invitation, InvitationInfo, InvitationStatus, PasswordResetInfo, Role, User,
};

/// Why an invitation could not be used or revoked.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InvitationRefusal {
    NotFound,
    Expired,
    Used,
    EmailTaken,
}

/// Why a password-reset link could not be read or completed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResetRefusal {
    NotFound,
    Expired,
    Used,
}

fn invitation_status(used_at: Option<i64>, expires_at: i64, now: i64) -> InvitationStatus {
    if used_at.is_some() {
        InvitationStatus::Used
    } else if expires_at <= now {
        InvitationStatus::Expired
    } else {
        InvitationStatus::Valid
    }
}

fn current_role(c: &Connection, project_id: &str, user_id: &str) -> rusqlite::Result<Option<Role>> {
    let role: Option<String> = c
        .query_row(
            "SELECT role FROM members WHERE project_id = ?1 AND user_id = ?2",
            params![project_id, user_id],
            |r| r.get(0),
        )
        .optional()?;
    Ok(role.as_deref().and_then(Role::parse))
}

struct InviteRow {
    id: String,
    project_id: String,
    role: Role,
    expires_at: i64,
    used_at: Option<i64>,
}

fn lookup_invitation(c: &Connection, hash: &[u8]) -> rusqlite::Result<Option<InviteRow>> {
    c.query_row(
        "SELECT id, project_id, role, expires_at, used_at FROM invitations WHERE token_hash = ?1",
        [hash],
        |r| {
            let role_str: String = r.get(2)?;
            Ok(InviteRow {
                id: r.get(0)?,
                project_id: r.get(1)?,
                role: Role::parse(&role_str).unwrap_or(Role::Viewer),
                expires_at: r.get(3)?,
                used_at: r.get(4)?,
            })
        },
    )
    .optional()
}

fn check_invite_usable(row: Option<InviteRow>, now: i64) -> Result<InviteRow, InvitationRefusal> {
    let Some(row) = row else {
        return Err(InvitationRefusal::NotFound);
    };
    if row.used_at.is_some() {
        return Err(InvitationRefusal::Used);
    }
    if row.expires_at <= now {
        return Err(InvitationRefusal::Expired);
    }
    Ok(row)
}

impl Store {
    pub fn create_invitation(
        &self,
        project_id: &str,
        role: Role,
        created_by: &str,
        token: &str,
        ttl_secs: i64,
    ) -> StoreResult<(String, i64, i64)> {
        let id = new_id();
        let hash = token_hash(token);
        let now = now_secs();
        let expires_at = now.saturating_add(ttl_secs);
        self.write(|c| {
            c.execute(
                "INSERT INTO invitations (id, token_hash, project_id, role, created_by, created_at, expires_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![id, hash, project_id, role.as_str(), created_by, now, expires_at],
            )?;
            Ok((id, now, expires_at))
        })
    }

    pub fn list_invitations(&self, project_id: &str) -> StoreResult<Vec<Invitation>> {
        let now = now_secs();
        self.read(|c| {
            let mut stmt = c.prepare(
                "SELECT i.id, i.project_id, i.role, i.created_by, u.name, i.created_at,
                        i.expires_at, i.used_at, i.used_by
                 FROM invitations i
                 LEFT JOIN users u ON u.id = i.created_by
                 WHERE i.project_id = ?1
                 ORDER BY i.created_at DESC, i.id DESC",
            )?;
            let rows = stmt
                .query_map([project_id], |r| {
                    let role_str: String = r.get(2)?;
                    let expires_at: i64 = r.get(6)?;
                    let used_at: Option<i64> = r.get(7)?;
                    Ok(Invitation {
                        id: r.get(0)?,
                        project_id: r.get(1)?,
                        role: Role::parse(&role_str).unwrap_or(Role::Viewer),
                        created_by: r.get(3)?,
                        created_by_name: r.get(4)?,
                        created_at: r.get(5)?,
                        expires_at,
                        used_at,
                        used_by: r.get(8)?,
                        status: invitation_status(used_at, expires_at, now),
                    })
                })?
                .collect::<Result<_, _>>()?;
            Ok(rows)
        })
    }

    pub fn revoke_invitation(
        &self,
        project_id: &str,
        invitation_id: &str,
    ) -> StoreResult<Result<(), InvitationRefusal>> {
        self.write(|c| {
            let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let found: Option<Option<i64>> = tx
                .query_row(
                    "SELECT used_at FROM invitations WHERE id = ?1 AND project_id = ?2",
                    params![invitation_id, project_id],
                    |r| r.get(0),
                )
                .optional()?;
            let Some(used_at) = found else {
                return Ok(Err(InvitationRefusal::NotFound));
            };
            if used_at.is_some() {
                return Ok(Err(InvitationRefusal::Used));
            }
            tx.execute(
                "DELETE FROM invitations WHERE id = ?1 AND project_id = ?2",
                params![invitation_id, project_id],
            )?;
            tx.commit()?;
            Ok(Ok(()))
        })
    }

    pub fn invitation_info(&self, token: &str) -> StoreResult<Option<InvitationInfo>> {
        let hash = token_hash(token);
        let now = now_secs();
        self.read(|c| {
            Ok(c.query_row(
                "SELECT i.project_id, p.name, i.role, i.expires_at, i.used_at
                 FROM invitations i
                 JOIN projects p ON p.id = i.project_id
                 WHERE i.token_hash = ?1",
                [&hash],
                |r| {
                    let role_str: String = r.get(2)?;
                    let expires_at: i64 = r.get(3)?;
                    let used_at: Option<i64> = r.get(4)?;
                    Ok(InvitationInfo {
                        project_id: r.get(0)?,
                        project_name: r.get(1)?,
                        role: Role::parse(&role_str).unwrap_or(Role::Viewer),
                        expires_at,
                        status: invitation_status(used_at, expires_at, now),
                    })
                },
            )
            .optional()?)
        })
    }

    pub fn check_invitation(
        &self,
        token: &str,
    ) -> StoreResult<Result<(String, Role), InvitationRefusal>> {
        let hash = token_hash(token);
        let now = now_secs();
        self.read(|c| {
            let row = lookup_invitation(c, &hash)?;
            Ok(check_invite_usable(row, now).map(|r| (r.project_id, r.role)))
        })
    }

    /// Atomically consumes an invitation for an existing user, adding or upgrading
    /// their membership (never demoting a higher role).
    pub fn accept_invitation_existing(
        &self,
        token: &str,
        user_id: &str,
    ) -> StoreResult<Result<AcceptedInvitation, InvitationRefusal>> {
        let hash = token_hash(token);
        self.write(|c| {
            let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let now = now_secs();
            let invite = match check_invite_usable(lookup_invitation(&tx, &hash)?, now) {
                Ok(r) => r,
                Err(refused) => return Ok(Err(refused)),
            };
            let updated = tx.execute(
                "UPDATE invitations SET used_at = ?2, used_by = ?3 WHERE id = ?1 AND used_at IS NULL",
                params![invite.id, now, user_id],
            )?;
            if updated != 1 {
                return Ok(Err(InvitationRefusal::Used));
            }
            let existing = current_role(&tx, &invite.project_id, user_id)?;
            let (effective_role, upgraded) = match existing {
                None => {
                    tx.execute(
                        "INSERT INTO members (project_id, user_id, role) VALUES (?1, ?2, ?3)",
                        params![invite.project_id, user_id, invite.role.as_str()],
                    )?;
                    (invite.role, false)
                }
                Some(old) if invite.role.rank() > old.rank() => {
                    tx.execute(
                        "UPDATE members SET role = ?3 WHERE project_id = ?1 AND user_id = ?2",
                        params![invite.project_id, user_id, invite.role.as_str()],
                    )?;
                    (invite.role, true)
                }
                Some(old) => (old, false),
            };
            tx.commit()?;
            if upgraded {
                self.grants()
                    .role_changed(&invite.project_id, user_id, effective_role);
            }
            Ok(Ok(AcceptedInvitation {
                project_id: invite.project_id,
                role: effective_role,
            }))
        })
    }

    /// Atomically consumes an invitation while creating a new local user and
    /// adding them to the project.
    pub fn accept_invitation_register(
        &self,
        token: &str,
        user: &User,
        password_hash: &str,
    ) -> StoreResult<Result<AcceptedInvitation, InvitationRefusal>> {
        let hash = token_hash(token);
        self.write(|c| {
            let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let now = now_secs();
            let invite = match check_invite_usable(lookup_invitation(&tx, &hash)?, now) {
                Ok(r) => r,
                Err(refused) => return Ok(Err(refused)),
            };
            match insert_user(&tx, user, Some(password_hash), false) {
                Ok(()) => {}
                Err(rusqlite::Error::SqliteFailure(f, _))
                    if f.code == rusqlite::ErrorCode::ConstraintViolation =>
                {
                    return Ok(Err(InvitationRefusal::EmailTaken));
                }
                Err(e) => return Err(e.into()),
            }
            let updated = tx.execute(
                "UPDATE invitations SET used_at = ?2, used_by = ?3 WHERE id = ?1 AND used_at IS NULL",
                params![invite.id, now, user.id],
            )?;
            if updated != 1 {
                return Ok(Err(InvitationRefusal::Used));
            }
            tx.execute(
                "INSERT INTO members (project_id, user_id, role) VALUES (?1, ?2, ?3)",
                params![invite.project_id, user.id, invite.role.as_str()],
            )?;
            tx.commit()?;
            Ok(Ok(AcceptedInvitation {
                project_id: invite.project_id,
                role: invite.role,
            }))
        })
    }

    pub fn create_password_reset(
        &self,
        user_id: &str,
        created_by: &str,
        token: &str,
        ttl_secs: i64,
    ) -> StoreResult<Option<(String, i64)>> {
        let id = new_id();
        let hash = token_hash(token);
        let now = now_secs();
        let expires_at = now.saturating_add(ttl_secs);
        self.write(|c| {
            let exists: Option<i64> = c
                .query_row("SELECT 1 FROM users WHERE id = ?1", [user_id], |r| r.get(0))
                .optional()?;
            if exists.is_none() {
                return Ok(None);
            }
            c.execute(
                "INSERT INTO password_resets (id, token_hash, user_id, created_by, created_at, expires_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![id, hash, user_id, created_by, now, expires_at],
            )?;
            Ok(Some((id, expires_at)))
        })
    }

    pub fn password_reset_info(
        &self,
        token: &str,
    ) -> StoreResult<Result<PasswordResetInfo, ResetRefusal>> {
        let hash = token_hash(token);
        let now = now_secs();
        self.read(|c| {
            let found: Option<(String, i64, Option<i64>)> = c
                .query_row(
                    "SELECT u.name, r.expires_at, r.used_at
                     FROM password_resets r
                     JOIN users u ON u.id = r.user_id
                     WHERE r.token_hash = ?1",
                    [&hash],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()?;
            let Some((user_name, expires_at, used_at)) = found else {
                return Ok(Err(ResetRefusal::NotFound));
            };
            if used_at.is_some() {
                return Ok(Err(ResetRefusal::Used));
            }
            if expires_at <= now {
                return Ok(Err(ResetRefusal::Expired));
            }
            Ok(Ok(PasswordResetInfo {
                user_name,
                expires_at,
            }))
        })
    }

    /// Atomically consumes a password-reset token, updates the password hash,
    /// deletes all existing sessions, and closes all open sync sockets with 4401.
    pub fn complete_password_reset(
        &self,
        token: &str,
        new_password_hash: &str,
    ) -> StoreResult<Result<User, ResetRefusal>> {
        let hash = token_hash(token);
        self.write(|c| {
            let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let now = now_secs();
            let found: Option<(String, i64, Option<i64>, User)> = tx
                .query_row(
                    &format!(
                        "SELECT r.id, r.expires_at, r.used_at, u.{USER_COLUMNS_PREFIXED}
                         FROM password_resets r
                         JOIN users u ON u.id = r.user_id
                         WHERE r.token_hash = ?1"
                    ),
                    [&hash],
                    |r| {
                        let user = User {
                            id: r.get(3)?,
                            email: r.get(4)?,
                            name: r.get(5)?,
                            is_admin: r.get(6)?,
                            has_password: r.get(7)?,
                        };
                        Ok((r.get(0)?, r.get(1)?, r.get(2)?, user))
                    },
                )
                .optional()?;
            let Some((reset_id, expires_at, used_at, mut user)) = found else {
                return Ok(Err(ResetRefusal::NotFound));
            };
            if used_at.is_some() {
                return Ok(Err(ResetRefusal::Used));
            }
            if expires_at <= now {
                return Ok(Err(ResetRefusal::Expired));
            }
            let updated = tx.execute(
                "UPDATE password_resets SET used_at = ?2 WHERE id = ?1 AND used_at IS NULL",
                params![reset_id, now],
            )?;
            if updated != 1 {
                return Ok(Err(ResetRefusal::Used));
            }
            tx.execute(
                "UPDATE users SET password_hash = ?2 WHERE id = ?1",
                params![user.id, new_password_hash],
            )?;
            user.has_password = true;
            tx.execute("DELETE FROM tower_sessions WHERE user_id = ?1", [&user.id])?;
            tx.commit()?;
            self.grants()
                .signed_out_except(&user.id, "", "your password was reset");
            Ok(Ok(user))
        })
    }
}

const USER_COLUMNS_PREFIXED: &str = "id, u.email, u.name, u.is_admin, u.password_hash IS NOT NULL";
