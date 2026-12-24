//! Agents: programs that work in a person's projects over MCP.
//!
//! An agent belongs to one account and acts under its own name, `agent:<id>`,
//! so others can tell its changes from that person's. It never reaches more
//! than its person does: every grant is made from the person's membership at
//! that moment, lowered to what the agent was allowed.
//!
//! A revoked agent keeps its row, without a usable key, because its comments
//! and suggestions still need its name.

use rusqlite::{Connection, OptionalExtension, Row, params};

use super::{Store, StoreResult, new_id, now_secs, token_hash};
use crate::access::Grant;
use crate::api::{Agent, AgentAccess, AgentState, Member, Project, Role, User};

/// How far apart two writes of an agent's last use are, in seconds.
const USE_NOTED_EVERY: i64 = 60;

/// The agent a key belongs to, as a request needs it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentCaller {
    pub id: String,
    /// The account it acts for.
    pub user: String,
    pub access: AgentAccess,
}

impl AgentCaller {
    /// The id that comments and suggestions of this agent carry.
    #[must_use]
    pub fn author(&self) -> String {
        author(&self.id)
    }
}

fn author(id: &str) -> String {
    format!("agent:{id}")
}

fn access(s: &str) -> AgentAccess {
    match s {
        "full" => AgentAccess::Full,
        _ => AgentAccess::Suggest,
    }
}

/// Whether an agent `a` may work in project `p.id`.
const IN_SCOPE: &str = "(a.all_projects OR EXISTS (SELECT 1 FROM agent_projects ap
                          WHERE ap.agent_id = a.id AND ap.project_id = p.id))";

fn agent(c: &Connection, r: &Row<'_>) -> rusqlite::Result<Agent> {
    let id: String = r.get(0)?;
    let all: bool = r.get(3)?;
    let projects = if all {
        None
    } else {
        let mut stmt = c.prepare_cached(
            "SELECT project_id FROM agent_projects WHERE agent_id = ?1 ORDER BY project_id",
        )?;
        Some(
            stmt.query_map([&id], |r| r.get(0))?
                .collect::<Result<_, _>>()?,
        )
    };
    Ok(Agent {
        id,
        name: r.get(1)?,
        access: access(&r.get::<_, String>(2)?),
        projects,
        created_at: r.get(4)?,
        last_used_at: r.get(5)?,
    })
}

const AGENT: &str =
    "SELECT id, name, access, all_projects, created_at, last_used_at FROM agents WHERE";

impl Store {
    /// Makes an agent for `user`. `projects` limits it to those; `None` lets
    /// it into every project the account is a member of, later ones too.
    pub fn create_agent(
        &self,
        user: &str,
        name: &str,
        access: AgentAccess,
        projects: Option<&[String]>,
        token: &str,
    ) -> StoreResult<Agent> {
        let id = new_id();
        self.write(|c| {
            let tx = c.transaction()?;
            tx.execute(
                "INSERT INTO agents (id, user_id, name, token_hash, access, all_projects, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    id,
                    user,
                    name,
                    token_hash(token),
                    access.as_str(),
                    projects.is_none(),
                    now_secs()
                ],
            )?;
            for project in projects.unwrap_or_default() {
                tx.execute(
                    "INSERT OR IGNORE INTO agent_projects (agent_id, project_id) VALUES (?1, ?2)",
                    params![id, project],
                )?;
            }
            let made = tx.query_row(&format!("{AGENT} id = ?1"), [&id], |r| agent(&tx, r))?;
            tx.commit()?;
            Ok(made)
        })
    }

    /// The agents of `user` that are not revoked, newest first.
    pub fn agents(&self, user: &str) -> StoreResult<Vec<Agent>> {
        self.read(|c| {
            let mut stmt = c.prepare(&format!(
                "{AGENT} user_id = ?1 AND revoked_at IS NULL ORDER BY created_at DESC, id"
            ))?;
            let rows = stmt
                .query_map([user], |r| agent(c, r))?
                .collect::<Result<_, _>>()?;
            Ok(rows)
        })
    }

    /// Revokes an agent of `user`, ending what it is doing. Answers whether
    /// there was one.
    pub fn revoke_agent(&self, user: &str, id: &str) -> StoreResult<bool> {
        self.write(|c| {
            let revoked = c.execute(
                "UPDATE agents SET revoked_at = ?3
                 WHERE id = ?1 AND user_id = ?2 AND revoked_at IS NULL",
                params![id, user, now_secs()],
            )? > 0;
            if revoked {
                self.inner.grants.signed_out(&author(id));
            }
            Ok(revoked)
        })
    }

    /// The agent whose key `token` is.
    pub fn agent_by_token(&self, token: &str) -> StoreResult<Option<AgentCaller>> {
        self.read(|c| {
            Ok(c.query_row(
                "SELECT id, user_id, access FROM agents
                 WHERE token_hash = ?1 AND revoked_at IS NULL",
                [token_hash(token)],
                |r| {
                    Ok(AgentCaller {
                        id: r.get(0)?,
                        user: r.get(1)?,
                        access: access(&r.get::<_, String>(2)?),
                    })
                },
            )
            .optional()?)
        })
    }

    /// The projects `caller` may work in, each with the role it has there.
    pub fn agent_projects(&self, caller: &AgentCaller) -> StoreResult<Vec<Project>> {
        let scope: Vec<String> = self.read(|c| {
            let mut stmt = c.prepare(&format!(
                "SELECT p.id FROM agents a JOIN projects p ON {IN_SCOPE} WHERE a.id = ?1"
            ))?;
            let ids = stmt
                .query_map([&caller.id], |r| r.get(0))?
                .collect::<Result<_, _>>()?;
            Ok(ids)
        })?;
        let mut projects = self.projects_for(&caller.user)?;
        projects.retain(|p| scope.contains(&p.id));
        for project in &mut projects {
            project.role = caller.access.lower(project.role);
        }
        Ok(projects)
    }

    /// The right of an agent to act in `project` for one request, or `None`
    /// when it may not open it. Notes that the agent was there, so members
    /// see it and its name stays known.
    pub fn grant_agent(&self, caller: &AgentCaller, project: &str) -> StoreResult<Option<Grant>> {
        self.write(|c| {
            let found: Option<(String, String)> = c
                .query_row(
                    &format!(
                        "SELECT a.name, m.role FROM agents a
                         JOIN projects p ON p.id = ?2
                         JOIN members m ON m.project_id = p.id AND m.user_id = a.user_id
                         WHERE a.id = ?1 AND a.revoked_at IS NULL AND {IN_SCOPE}"
                    ),
                    params![caller.id, project],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            let Some((name, role)) = found else {
                return Ok(None);
            };
            let Some(role) = Role::parse(&role) else {
                return Ok(None);
            };
            let now = now_secs();
            c.execute(
                "INSERT OR IGNORE INTO agent_visits (agent_id, project_id) VALUES (?1, ?2)",
                params![caller.id, project],
            )?;
            c.execute(
                "UPDATE agents SET last_used_at = ?2
                 WHERE id = ?1 AND (last_used_at IS NULL OR last_used_at <= ?3)",
                params![caller.id, now, now - USE_NOTED_EVERY],
            )?;
            let user = User {
                id: caller.author(),
                email: String::new(),
                name,
                is_admin: false,
                has_password: false,
            };
            Ok(Some(self.inner.grants.add_agent(
                user,
                &caller.user,
                project,
                caller.access,
                role,
            )))
        })
    }

    /// The right of an agent to stay connected to its person's panel, or
    /// `None` when its key was revoked. It opens no project: what the agent
    /// does there goes through [`Self::grant_agent`], one call at a time.
    pub fn grant_agent_panel(&self, caller: &AgentCaller) -> StoreResult<Option<Grant>> {
        self.write(|c| {
            let name: Option<String> = c
                .query_row(
                    "SELECT name FROM agents WHERE id = ?1 AND revoked_at IS NULL",
                    [&caller.id],
                    |r| r.get(0),
                )
                .optional()?;
            let Some(name) = name else {
                return Ok(None);
            };
            c.execute(
                "UPDATE agents SET last_used_at = ?2 WHERE id = ?1",
                params![caller.id, now_secs()],
            )?;
            let user = User {
                id: caller.author(),
                email: String::new(),
                name,
                is_admin: false,
                has_password: false,
            };
            Ok(Some(self.inner.grants.add_agent(
                user,
                &caller.user,
                "",
                caller.access,
                Role::Viewer,
            )))
        })
    }

    /// The agents that have been in a project, for attribution and the list
    /// of people.
    pub(super) fn agents_as_members(&self, project: &str) -> StoreResult<Vec<Member>> {
        self.read(|c| {
            let mut stmt = c.prepare(&format!(
                "SELECT a.id, a.name, u.name, a.access, m.role,
                        a.revoked_at IS NULL AND {IN_SCOPE}
                 FROM agent_visits v
                 JOIN agents a ON a.id = v.agent_id
                 JOIN users u ON u.id = a.user_id
                 JOIN projects p ON p.id = v.project_id
                 LEFT JOIN members m ON m.project_id = p.id AND m.user_id = a.user_id
                 WHERE v.project_id = ?1
                 ORDER BY a.name, a.id"
            ))?;
            let rows = stmt
                .query_map([project], |r| {
                    let (name, person): (String, String) = (r.get(1)?, r.get(2)?);
                    let role = r
                        .get::<_, Option<String>>(4)?
                        .as_deref()
                        .and_then(Role::parse);
                    let open: bool = r.get(5)?;
                    Ok(Member {
                        user_id: author(&r.get::<_, String>(0)?),
                        email: String::new(),
                        name: format!("{name} ({person})"),
                        role: access(&r.get::<_, String>(3)?).lower(role.unwrap_or(Role::Viewer)),
                        is_guest: false,
                        share_link_label: None,
                        agent: Some(if open && role.is_some() {
                            AgentState::Active
                        } else {
                            AgentState::Gone
                        }),
                    })
                })?
                .collect::<Result<_, _>>()?;
            Ok(rows)
        })
    }
}
