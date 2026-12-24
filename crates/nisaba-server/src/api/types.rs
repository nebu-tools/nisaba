//! The JSON bodies of the HTTP API.
//!
//! These types are the one source for both sides. The API description
//! (`api/openapi.json`) is made from their `OpenAPI` 3.1 schemas via `utoipa`,
//! and the web client's TypeScript types (`web/src/api/api.gen.ts`) are made
//! from that description.

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

/// `GET /api/health`.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct Health {
    /// `ok` while the server can read its database and is not stopping.
    pub status: HealthStatus,
    /// The server's version.
    pub version: String,
    /// Whether this binary holds the web client.
    pub web_client: bool,
    /// Whether exports run on this server.
    pub exports: ExportMode,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum HealthStatus {
    Ok,
    Failing,
    Stopping,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ExportMode {
    Ready,
    Off,
}

/// Active guest identity granted via a revocable share link.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct GuestSession {
    pub id: String,
    pub name: String,
    pub project_id: String,
    pub role: Role,
    pub share_link_id: String,
}

/// `GET /api/session`: what the client needs to pick its first screen.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct Session {
    /// No account exists yet.
    pub setup_needed: bool,
    /// Setup asks for the code the server printed to its log.
    pub setup_code_needed: bool,
    /// The signed-in person, or null.
    pub user: Option<User>,
    /// The active guest share-link session, or null.
    pub guest: Option<GuestSession>,
    /// When the session ends, in seconds since 1970, or null without one.
    pub expires_at: Option<i64>,
}

/// A person with an account, without the password hash.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct User {
    pub id: String,
    pub email: String,
    pub name: String,
    /// Server administrators manage accounts. Being one gives no access to
    /// projects.
    pub is_admin: bool,
    /// Whether this account has a local password set.
    pub has_password: bool,
}

/// `POST /api/setup`: the first account, which is the administrator.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct SetupRequest {
    pub email: String,
    /// At least 8 characters.
    pub password: String,
    /// The display name; the email when empty.
    #[serde(default)]
    pub name: String,
    /// The code from the server log; needed unless the server is reachable
    /// only from this machine.
    #[serde(default)]
    pub setup_code: Option<String>,
}

/// `POST /api/login`.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct Credentials {
    pub email: String,
    pub password: String,
}

/// `PATCH /api/account`.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct AccountChange {
    /// The new display name, 1 to 100 characters.
    pub name: String,
}

/// `POST /api/account/password`. Every other session of the account ends.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct PasswordChange {
    pub current_password: String,
    /// At least 8 characters.
    pub new_password: String,
}

/// `POST /api/admin/users`: an account made by an administrator.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct NewAccount {
    pub email: String,
    /// The display name; the email when empty.
    #[serde(default)]
    pub name: String,
    /// At least 8 characters. The person changes it after signing in.
    pub password: String,
    #[serde(default)]
    pub is_admin: bool,
}

/// One Typst package archive stored in the server's cache.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CachedPackage {
    pub namespace: String,
    pub name: String,
    pub version: String,
    /// Compressed `.tar.gz` size in bytes.
    pub size: u64,
}

/// `GET /api/admin/packages`: the server's package download policy and cached packages.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct AdminPackages {
    pub download_enabled: bool,
    pub registry: String,
    pub packages: Vec<CachedPackage>,
}

/// `POST /api/admin/packages`: pre-downloads and caches a package by spec.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct PackageAddRequest {
    /// Package spec such as `@preview/cetz:0.3.4`.
    pub spec: String,
}

/// One font face loaded by the server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct AdminFont {
    pub family: String,
    /// `normal`, `italic`, or `oblique`.
    pub style: String,
    /// Numeric font weight (e.g. 400, 700).
    pub weight: u16,
    /// Catalogue file name (or original file name for custom fonts).
    pub file: String,
    /// File size in bytes.
    pub size: u64,
}

/// `GET /api/admin/fonts`: custom fonts from `DATA/fonts` and bundled Typst defaults.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct AdminFonts {
    pub custom: Vec<AdminFont>,
    pub bundled: Vec<AdminFont>,
}

/// A role in one project.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    Owner,
    Editor,
    Commenter,
    Viewer,
}

impl Role {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Owner => "owner",
            Self::Editor => "editor",
            Self::Commenter => "commenter",
            Self::Viewer => "viewer",
        }
    }

    #[must_use]
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "owner" => Some(Self::Owner),
            "editor" => Some(Self::Editor),
            "commenter" => Some(Self::Commenter),
            "viewer" => Some(Self::Viewer),
            _ => None,
        }
    }

    /// Whether this role may directly edit the document's text and files.
    #[must_use]
    pub fn writes(self) -> bool {
        matches!(self, Self::Owner | Self::Editor)
    }

    #[must_use]
    pub fn rank(self) -> u8 {
        match self {
            Self::Owner => 3,
            Self::Editor => 2,
            Self::Commenter => 1,
            Self::Viewer => 0,
        }
    }

    #[must_use]
    pub fn sync_rank(self) -> u8 {
        match self {
            Self::Owner | Self::Editor => 2,
            Self::Commenter => 1,
            Self::Viewer => 0,
        }
    }

    #[must_use]
    pub fn sync(self, user_id: &str) -> nisaba_sync::Role {
        match self {
            Self::Owner | Self::Editor => nisaba_sync::Role::Editor,
            Self::Commenter => nisaba_sync::Role::Commenter(user_id.to_owned()),
            Self::Viewer => nisaba_sync::Role::Viewer,
        }
    }
}

/// Role granted by a revocable share link (never `owner`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ShareRole {
    Editor,
    Commenter,
    Viewer,
}

impl ShareRole {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Editor => "editor",
            Self::Commenter => "commenter",
            Self::Viewer => "viewer",
        }
    }

    #[must_use]
    pub fn to_role(self) -> Role {
        match self {
            Self::Editor => Role::Editor,
            Self::Commenter => Role::Commenter,
            Self::Viewer => Role::Viewer,
        }
    }
}

/// Lightweight disk synchronization summary included on [`Project`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct DiskSummary {
    pub linked: bool,
    pub in_sync: bool,
    pub change_count: u32,
}

/// A project as the project list shows it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct Project {
    pub id: String,
    pub name: String,
    /// The caller's role in it.
    pub role: Role,
    /// Typst entrypoint file path relative to the project root (default `main.typ`).
    pub entrypoint: String,
    /// Linked filesystem path inside `--projects-root`, if configured.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub disk_path: Option<String>,
    /// Number of unresolved comment threads in the document.
    pub open_comments: u32,
    /// Number of pending tracked-change suggestions in the document.
    pub pending_suggestions: u32,
    /// Disk sync summary when available.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub disk_status: Option<DiskSummary>,
    /// Seconds since 1970.
    pub created_at: i64,
    /// The last change to its document or metadata, in seconds since 1970.
    pub updated_at: i64,
    /// Random token that changes only when an archive import replaces the
    /// project's document.
    pub epoch: String,
}

/// `POST /api/projects`.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct NewProject {
    /// 1 to 200 characters.
    pub name: String,
    /// Optional entrypoint file path (defaults to `main.typ`, or first `.typ` file).
    #[serde(default)]
    pub entrypoint: Option<String>,
    /// Optional path inside `--projects-root` for direct disk linking.
    #[serde(default)]
    pub disk_path: Option<String>,
    /// The first files. Without any, the project gets a `main.typ`.
    #[serde(default)]
    pub files: Vec<ImportFile>,
}

/// A file in a new project: `text` for sources, `base64` for assets.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct ImportFile {
    /// A relative path such as `chapters/tides.typ`.
    pub path: String,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub base64: Option<String>,
}

/// `PATCH /api/projects/{project}`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct ProjectChange {
    /// New project name (1 to 200 characters).
    #[serde(default)]
    pub name: Option<String>,
    /// New entrypoint path relative to the project root.
    #[serde(default)]
    pub entrypoint: Option<String>,
    /// New disk path inside `--projects-root`, or `""` to unlink.
    #[serde(default)]
    pub disk_path: Option<String>,
}

/// One member (or active share-link guest) of a project.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct Member {
    pub user_id: String,
    pub email: String,
    pub name: String,
    pub role: Role,
    #[serde(default)]
    pub is_guest: bool,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub share_link_label: Option<String>,
    /// Set for an agent, which works in the project for one of its members.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub agent: Option<AgentState>,
}

/// Whether an agent that has been in a project can still open it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum AgentState {
    Active,
    /// Revoked, or its person left. Its comments and suggestions stay.
    Gone,
}

/// What an agent may do where its person may do it too.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum AgentAccess {
    /// Read, comment and suggest changes.
    Suggest,
    /// Also edit directly, manage files, decide on suggestions and restore
    /// versions.
    Full,
}

impl AgentAccess {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Suggest => "suggest",
            Self::Full => "full",
        }
    }

    /// The role of an agent with this access whose person has `role`. An
    /// agent is never an owner.
    #[must_use]
    pub fn lower(self, role: Role) -> Role {
        let most = match self {
            Self::Suggest => Role::Commenter,
            Self::Full => Role::Editor,
        };
        if role.rank() > most.rank() {
            most
        } else {
            role
        }
    }
}

/// `POST /api/agents`.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct NewAgent {
    /// Shown next to its comments and suggestions, with the person's name.
    pub name: String,
    pub access: AgentAccess,
    /// The projects it may open; without this, all of the person's.
    #[serde(default)]
    pub projects: Option<Vec<String>>,
}

/// An agent that works for the signed-in person over MCP.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct Agent {
    pub id: String,
    pub name: String,
    pub access: AgentAccess,
    /// Absent when it may open all of the person's projects.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub projects: Option<Vec<String>>,
    /// Seconds since 1970.
    pub created_at: i64,
    /// Seconds since 1970, to the minute.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub last_used_at: Option<i64>,
}

/// Answer of `POST /api/agents`. The key is shown this once.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct AgentKey {
    pub agent: Agent,
    /// The bearer token for `url`.
    pub token: String,
    /// The address of this server's MCP endpoint.
    pub url: String,
}

/// `POST /api/projects/{project}/members`.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct NewMember {
    pub email: String,
    pub role: Role,
}

/// `PATCH /api/projects/{project}/members/{user}`.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct RoleChange {
    pub role: Role,
}

/// `GET /api/share/{token}`: public info for a revocable share link.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ShareLinkPublicInfo {
    pub project_id: String,
    pub project_name: String,
    pub role: ShareRole,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub shared_by_name: Option<String>,
}

/// `POST /api/share/{token}/join`.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct JoinShareRequest {
    /// Display name for the guest collaborator (1 to 60 characters).
    pub name: String,
}

/// Answer of `POST /api/share/{token}/join`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct JoinedShare {
    pub project_id: String,
    pub role: ShareRole,
    pub guest_id: String,
    pub name: String,
}

/// `POST /api/projects/{project}/share-links`.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct NewShareLink {
    pub role: ShareRole,
    #[serde(default)]
    pub label: Option<String>,
}

/// One active share link returned by `GET/POST /api/projects/{project}/share-links`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ShareLink {
    pub id: String,
    /// The end of the link's address. Missing when it was saved with a key
    /// this server no longer has; the link itself still works.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub token: Option<String>,
    pub role: ShareRole,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub created_by_name: Option<String>,
    /// Seconds since 1970.
    pub created_at: i64,
    pub guest_count: u32,
}

/// How a file on disk differs from the live Loro document.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum DiskChangeKind {
    AddedOnDisk,
    ModifiedOnDisk,
    ModifiedInBoth,
    DeletedOnDisk,
}

/// One differing file in `GET /api/projects/{project}/disk/status`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct DiskFileChange {
    pub path: String,
    pub status: DiskChangeKind,
    pub is_binary: bool,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub nisaba_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub disk_text: Option<String>,
}

/// `GET /api/projects/{project}/disk/status`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct DiskStatus {
    pub directory: String,
    pub linked: bool,
    pub in_sync: bool,
    pub changes: Vec<DiskFileChange>,
}

/// Action to take for one differing file during disk reconciliation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum DiskResolutionAction {
    UseDisk,
    KeepNisaba,
    Delete,
}

/// One entry in `POST /api/projects/{project}/disk/reconcile`.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct DiskResolution {
    pub path: String,
    pub action: DiskResolutionAction,
}

/// `POST /api/projects/{project}/disk/reconcile`.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct DiskReconcileRequest {
    pub resolutions: Vec<DiskResolution>,
}

/// Answer of `POST /api/projects/{project}/disk/reconcile`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct DiskReconcileResult {
    pub checkpoint_id: Option<String>,
    pub applied: u32,
}

/// `GET /api/projects/{project}/git`: GitHub repository connection and sync status.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct GitStatus {
    pub connected: bool,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub repo_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub subdir: Option<String>,
    pub has_token: bool,
    /// The saved token was encrypted with a key this server does not have,
    /// so an owner has to enter one again.
    #[serde(default)]
    pub token_unreadable: bool,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub last_commit: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub last_synced_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub in_sync: Option<bool>,
    #[serde(default)]
    pub changes: Vec<DiskFileChange>,
}

/// `PUT /api/projects/{project}/git/token`: replaces the saved access token.
#[derive(Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct GitTokenRequest {
    pub token: String,
}

/// `POST /api/projects/{project}/git`: connects a project to a GitHub repository.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct GitConnectRequest {
    pub repo_url: String,
    /// Branch name (defaults to `main`).
    #[serde(default)]
    pub branch: Option<String>,
    /// Optional subdirectory inside the repository.
    #[serde(default)]
    pub subdir: Option<String>,
    /// Optional personal access token for private repositories or pushing.
    #[serde(default)]
    pub token: Option<String>,
}

/// Answer of `POST /api/projects/{project}/git/pull`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct GitPullResult {
    pub applied: u32,
    pub checkpoint_id: Option<String>,
    pub commit: String,
    pub conflicts: Vec<DiskFileChange>,
}

/// `POST /api/projects/{project}/git/push`.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct GitPushRequest {
    /// Commit message.
    pub message: String,
}

/// Answer of `POST /api/projects/{project}/git/push`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct GitPushResult {
    pub pushed: bool,
    pub commit: String,
}

/// Lifecycle state of an invitation link.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum InvitationStatus {
    Valid,
    Expired,
    Used,
}

/// `POST /api/projects/{project}/invitations`: creates a single-use invite link.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct NewInvitation {
    pub role: Role,
}

/// Answer of `POST /api/projects/{project}/invitations`. The `url` is shown once.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CreatedInvitation {
    pub id: String,
    pub project_id: String,
    pub role: Role,
    pub created_at: i64,
    pub expires_at: i64,
    pub url: String,
}

/// One invitation in `GET /api/projects/{project}/invitations`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct Invitation {
    pub id: String,
    pub project_id: String,
    pub role: Role,
    pub created_by: Option<String>,
    pub created_by_name: Option<String>,
    pub created_at: i64,
    pub expires_at: i64,
    pub used_at: Option<i64>,
    pub used_by: Option<String>,
    pub status: InvitationStatus,
}

/// `GET /api/invitations/{token}`: public metadata for an invitation link.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct InvitationInfo {
    pub project_id: String,
    pub project_name: String,
    pub role: Role,
    pub expires_at: i64,
    pub status: InvitationStatus,
}

/// How a signed-out visitor accepts an invitation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum AcceptMode {
    Register,
    Login,
}

/// `POST /api/invitations/{token}/accept`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct AcceptInvitation {
    #[serde(default)]
    pub mode: Option<AcceptMode>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub email: Option<String>,
    #[serde(default)]
    pub password: Option<String>,
}

/// Answer of `POST /api/invitations/{token}/accept`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct AcceptedInvitation {
    pub project_id: String,
    pub role: Role,
}

/// Answer of `POST /api/admin/users/{user}/reset-link`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PasswordResetLink {
    pub id: String,
    pub expires_at: i64,
    pub url: String,
}

/// `GET /api/password-resets/{token}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PasswordResetInfo {
    pub user_name: String,
    pub expires_at: i64,
}

/// `POST /api/password-resets/{token}`.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct CompletePasswordReset {
    /// At least 8 characters.
    pub password: String,
}

/// One file of `GET /api/projects/{project}/files`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct FileEntry {
    pub id: String,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub hash: Option<String>,
}

/// The content hash of an uploaded asset.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct AssetAdded {
    pub hash: String,
}

/// The query of `POST /api/projects/{project}/assets`.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct AssetQuery {
    pub path: String,
}

/// How a checkpoint was created.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum CheckpointKind {
    Manual,
    Auto,
    Restore,
    Import,
}

impl CheckpointKind {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Manual => "manual",
            Self::Auto => "auto",
            Self::Restore => "restore",
            Self::Import => "import",
        }
    }

    #[must_use]
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "manual" => Some(Self::Manual),
            "auto" => Some(Self::Auto),
            "restore" => Some(Self::Restore),
            "import" => Some(Self::Import),
            _ => None,
        }
    }
}

/// One saved point in a project's history.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct Checkpoint {
    pub id: String,
    pub name: Option<String>,
    pub kind: CheckpointKind,
    pub author_id: Option<String>,
    pub author_name: Option<String>,
    pub created_at: i64,
}

/// `POST /api/projects/{project}/checkpoints`.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct NewCheckpoint {
    pub name: String,
}

/// How a file at a checkpoint compares to the current project state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum CheckpointFileStatus {
    Unchanged,
    Modified,
    Removed,
    Added,
}

/// Comparison of one file between a checkpoint and the current project state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CheckpointFileDiff {
    pub path: String,
    pub status: CheckpointFileStatus,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub checkpoint_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub current_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub checkpoint_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub current_hash: Option<String>,
}

/// `GET /api/projects/{project}/checkpoints/{checkpoint}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CheckpointDetail {
    pub checkpoint: Checkpoint,
    pub files: Vec<FileEntry>,
    pub diffs: Vec<CheckpointFileDiff>,
}

/// `POST /api/projects/{project}/checkpoints/{checkpoint}/restore`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CheckpointRestoreResult {
    pub restored: Checkpoint,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub safety_checkpoint: Option<Checkpoint>,
    #[serde(default)]
    pub safety_checkpoint_id: Option<String>,
}

/// The query of `GET /api/projects/{project}/export.pdf`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct ExportQuery {
    #[serde(default)]
    pub today: Option<String>,
    #[serde(default)]
    pub view: Option<View>,
    #[serde(default)]
    pub standard: Option<Standard>,
    /// Include native ISO-32000 highlight/popup annotations for comments.
    #[serde(default)]
    pub annotated: Option<bool>,
    /// Render visual highlights, numbered badges, tracked-change marks, and a review appendix.
    #[serde(default)]
    pub review: Option<bool>,
}

/// The query of `GET /api/projects/{project}/archive.zip`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct ArchiveQuery {
    #[serde(default)]
    pub history: Option<bool>,
}

/// The query of `POST /api/projects/import`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct ImportProjectQuery {
    #[serde(default)]
    pub name: Option<String>,
}

/// The query of `GET /sync/{project}`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct SyncQuery {
    #[serde(default)]
    pub epoch: Option<String>,
}

/// The text of a document with tracked changes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum View {
    #[default]
    Written,
    Applied,
    Original,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "kebab-case")]
pub enum Standard {
    #[default]
    Pdf,
    #[serde(rename = "pdf-a-2b")]
    PdfA2b,
}

/// A compile problem in an export that failed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct Problem {
    pub severity: String,
    pub message: String,
    pub path: Option<String>,
    pub start: Option<u32>,
    pub end: Option<u32>,
}

/// Every error the API answers has this shape.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ApiError {
    pub code: ErrorCode,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub field: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub retry_after: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub problems: Option<Vec<Problem>>,
}

/// The stable error codes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    InvalidRequest,
    InvalidField,
    NotSignedIn,
    WrongCredentials,
    WrongSetupCode,
    CrossOrigin,
    Forbidden,
    NotFound,
    MethodNotAllowed,
    SetupDone,
    EmailTaken,
    AlreadyMember,
    LastOwner,
    SoleOwner,
    LastAdmin,
    ProjectReplaced,
    GitBehind,
    InvitationExpired,
    InvitationUsed,
    ResetExpired,
    ResetUsed,
    PayloadTooLarge,
    ProjectFull,
    RangeNotSatisfiable,
    CompileFailed,
    ExportOutOfMemory,
    ExportOutOfTime,
    TooManyAttempts,
    Internal,
    PackageUnavailable,
    GitFailed,
    Busy,
    TryAgain,
    ExportBusy,
    ExportsOff,
    Stopping,
    WebClientMissing,
    StorageFull,
}

impl ErrorCode {
    pub const ALL: &[Self] = &[
        Self::InvalidRequest,
        Self::InvalidField,
        Self::NotSignedIn,
        Self::WrongCredentials,
        Self::WrongSetupCode,
        Self::CrossOrigin,
        Self::Forbidden,
        Self::NotFound,
        Self::MethodNotAllowed,
        Self::SetupDone,
        Self::EmailTaken,
        Self::AlreadyMember,
        Self::LastOwner,
        Self::SoleOwner,
        Self::LastAdmin,
        Self::ProjectReplaced,
        Self::GitBehind,
        Self::InvitationExpired,
        Self::InvitationUsed,
        Self::ResetExpired,
        Self::ResetUsed,
        Self::PayloadTooLarge,
        Self::ProjectFull,
        Self::RangeNotSatisfiable,
        Self::CompileFailed,
        Self::ExportOutOfMemory,
        Self::ExportOutOfTime,
        Self::TooManyAttempts,
        Self::Internal,
        Self::PackageUnavailable,
        Self::GitFailed,
        Self::Busy,
        Self::TryAgain,
        Self::ExportBusy,
        Self::ExportsOff,
        Self::Stopping,
        Self::WebClientMissing,
        Self::StorageFull,
    ];

    #[must_use]
    pub fn name(self) -> &'static str {
        match self {
            Self::InvalidRequest => "invalid_request",
            Self::InvalidField => "invalid_field",
            Self::NotSignedIn => "not_signed_in",
            Self::WrongCredentials => "wrong_credentials",
            Self::WrongSetupCode => "wrong_setup_code",
            Self::CrossOrigin => "cross_origin",
            Self::Forbidden => "forbidden",
            Self::NotFound => "not_found",
            Self::MethodNotAllowed => "method_not_allowed",
            Self::SetupDone => "setup_done",
            Self::EmailTaken => "email_taken",
            Self::AlreadyMember => "already_member",
            Self::LastOwner => "last_owner",
            Self::SoleOwner => "sole_owner",
            Self::LastAdmin => "last_admin",
            Self::ProjectReplaced => "project_replaced",
            Self::GitBehind => "git_behind",
            Self::InvitationExpired => "invitation_expired",
            Self::InvitationUsed => "invitation_used",
            Self::ResetExpired => "reset_expired",
            Self::ResetUsed => "reset_used",
            Self::PayloadTooLarge => "payload_too_large",
            Self::ProjectFull => "project_full",
            Self::RangeNotSatisfiable => "range_not_satisfiable",
            Self::CompileFailed => "compile_failed",
            Self::ExportOutOfMemory => "export_out_of_memory",
            Self::ExportOutOfTime => "export_out_of_time",
            Self::TooManyAttempts => "too_many_attempts",
            Self::Internal => "internal",
            Self::PackageUnavailable => "package_unavailable",
            Self::GitFailed => "git_failed",
            Self::Busy => "busy",
            Self::TryAgain => "try_again",
            Self::ExportBusy => "export_busy",
            Self::ExportsOff => "exports_off",
            Self::Stopping => "stopping",
            Self::WebClientMissing => "web_client_missing",
            Self::StorageFull => "storage_full",
        }
    }

    #[must_use]
    pub fn status(self) -> u16 {
        match self {
            Self::InvalidRequest | Self::InvalidField => 400,
            Self::NotSignedIn | Self::WrongCredentials => 401,
            Self::WrongSetupCode | Self::CrossOrigin | Self::Forbidden => 403,
            Self::NotFound => 404,
            Self::MethodNotAllowed => 405,
            Self::SetupDone
            | Self::EmailTaken
            | Self::AlreadyMember
            | Self::LastOwner
            | Self::SoleOwner
            | Self::LastAdmin
            | Self::ProjectReplaced
            | Self::GitBehind => 409,
            Self::InvitationExpired
            | Self::InvitationUsed
            | Self::ResetExpired
            | Self::ResetUsed => 410,
            Self::PayloadTooLarge | Self::ProjectFull => 413,
            Self::RangeNotSatisfiable => 416,
            Self::CompileFailed | Self::ExportOutOfMemory | Self::ExportOutOfTime => 422,
            Self::TooManyAttempts => 429,
            Self::Internal => 500,
            Self::PackageUnavailable | Self::GitFailed => 502,
            Self::Busy
            | Self::TryAgain
            | Self::ExportBusy
            | Self::ExportsOff
            | Self::Stopping
            | Self::WebClientMissing => 503,
            Self::StorageFull => 507,
        }
    }

    #[must_use]
    pub fn meaning(self) -> &'static str {
        match self {
            Self::InvalidRequest => {
                "The request could not be read: not JSON, a missing or unknown field, or a bad query or path."
            }
            Self::InvalidField => {
                "A field has a value the server does not accept; `field` names it."
            }
            Self::NotSignedIn => "No valid session: sign in first.",
            Self::WrongCredentials => "Wrong email or password, or wrong current password.",
            Self::WrongSetupCode => "The setup code is missing or wrong.",
            Self::CrossOrigin => {
                "The request changes state and its Origin header is not this server's public address."
            }
            Self::Forbidden => "The caller's role or account does not allow this.",
            Self::NotFound => {
                "No such thing, or the caller may not see it. A project the caller is not a member of is not found."
            }
            Self::MethodNotAllowed => "The path exists, but not with this method.",
            Self::SetupDone => "The server already has an administrator.",
            Self::EmailTaken => "Another account has this email.",
            Self::AlreadyMember => "The account is already a member of the project.",
            Self::LastOwner => "The project would have no owner left.",
            Self::SoleOwner => {
                "The account is the only owner of a project; delete the projects or give them another owner first."
            }
            Self::LastAdmin => "The server would have no administrator left.",
            Self::ProjectReplaced => {
                "The project was replaced by an archive import; reload and try again."
            }
            Self::GitBehind => "The remote Git branch has new commits; pull before pushing.",
            Self::InvitationExpired => "This invitation has expired.",
            Self::InvitationUsed => "This invitation has already been used.",
            Self::ResetExpired => "This password-reset link has expired.",
            Self::ResetUsed => "This password-reset link has already been used.",
            Self::PayloadTooLarge => "The request body is larger than this route takes.",
            Self::ProjectFull => "The project is at its 32 MiB limit for text and history.",
            Self::RangeNotSatisfiable => "The byte range lies outside the file.",
            Self::CompileFailed => "The document has errors; `problems` lists them.",
            Self::ExportOutOfMemory => "The export needed more memory than its limit.",
            Self::ExportOutOfTime => "The export took longer than its limit.",
            Self::TooManyAttempts => "Too many failed sign-ins for this email; wait `retry_after`.",
            Self::Internal => "The server failed. The log says why.",
            Self::PackageUnavailable => {
                "The package registry could not be reached or sent something unusable."
            }
            Self::GitFailed => "A Git operation failed while talking to the remote repository.",
            Self::Busy => "All password workers are busy; try again after `retry_after`.",
            Self::TryAgain => {
                "A large update to this project is on its way and holds the space; try again in a minute."
            }
            Self::ExportBusy => "All export slots and the queue are full; try again in a minute.",
            Self::ExportsOff => "Exports are temporarily unavailable on this server.",
            Self::Stopping => "The server is stopping; try again in a minute.",
            Self::WebClientMissing => "This server was built without the web client.",
            Self::StorageFull => "The server's disk is full; nothing was written.",
        }
    }
}
