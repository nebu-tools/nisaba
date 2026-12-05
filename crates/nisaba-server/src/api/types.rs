//! The JSON bodies of the HTTP API.
//!
//! These types are the one source for both sides. The API description
//! (`api/openapi.json`) is made from their JSON Schemas, and the web client's
//! TypeScript types (`web/src/app/api.gen.ts`) are made from the description.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

/// `GET /api/health`.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct Health {
    /// `ok` while the server can read its database and is not stopping.
    pub status: HealthStatus,
    /// The server's version.
    pub version: String,
    /// Whether this binary holds the web client.
    pub web_client: bool,
    /// Whether exports run: in the sandbox, without it, or not at all.
    pub exports: ExportMode,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum HealthStatus {
    Ok,
    Failing,
    Stopping,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ExportMode {
    Sandboxed,
    Unsandboxed,
    Off,
}

/// `GET /api/session`: what the client needs to pick its first screen.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct Session {
    /// No account exists yet.
    pub setup_needed: bool,
    /// Setup asks for the code the server printed to its log.
    pub setup_code_needed: bool,
    /// Whether OIDC single sign-on is configured on this server.
    pub oidc_enabled: bool,
    /// The signed-in person, or null.
    pub user: Option<User>,
    /// When the session ends, in seconds since 1970, or null without one.
    /// The server moves it forward when this route is called, at most once
    /// a day, up to 90 days after sign-in.
    pub expires_at: Option<i64>,
}

/// A person with an account, without the password hash.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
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
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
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
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Credentials {
    pub email: String,
    pub password: String,
}

/// `PATCH /api/account`.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct AccountChange {
    /// The new display name, 1 to 100 characters.
    pub name: String,
}

/// `POST /api/account/password`. Every other session of the account ends.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct PasswordChange {
    pub current_password: String,
    /// At least 8 characters.
    pub new_password: String,
}

/// `POST /api/admin/users`: an account made by an administrator.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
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
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct CachedPackage {
    pub namespace: String,
    pub name: String,
    pub version: String,
    /// Compressed `.tar.gz` size in bytes.
    pub size: u64,
}

/// `GET /api/admin/packages`: the server's package download policy and cached packages.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct AdminPackages {
    pub download_enabled: bool,
    pub registry: String,
    pub packages: Vec<CachedPackage>,
}

/// `POST /api/admin/packages`: pre-downloads and caches a package by spec.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct PackageAddRequest {
    /// Package spec such as `@preview/cetz:0.3.4`.
    pub spec: String,
}

/// One font face loaded by the server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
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
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct AdminFonts {
    pub custom: Vec<AdminFont>,
    pub bundled: Vec<AdminFont>,
}

/// A role in one project. DESIGN.md section 6 lists what each may do. A
/// commenter may not change the document until build step N4 adds the
/// check of suggestions, so today a commenter reads like a viewer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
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

    /// Relative project privilege level: owner (3) > editor (2) > commenter (1) > viewer (0).
    #[must_use]
    pub fn rank(self) -> u8 {
        match self {
            Self::Owner => 3,
            Self::Editor => 2,
            Self::Commenter => 1,
            Self::Viewer => 0,
        }
    }

    /// Relative sync write privilege level: editor/owner (2) > commenter (1) > viewer (0).
    #[must_use]
    pub fn sync_rank(self) -> u8 {
        match self {
            Self::Owner | Self::Editor => 2,
            Self::Commenter => 1,
            Self::Viewer => 0,
        }
    }

    /// The role as the sync room sees it.
    #[must_use]
    pub fn sync(self, user_id: &str) -> nisaba_sync::Role {
        match self {
            Self::Owner | Self::Editor => nisaba_sync::Role::Editor,
            Self::Commenter => nisaba_sync::Role::Commenter(user_id.to_owned()),
            Self::Viewer => nisaba_sync::Role::Viewer,
        }
    }
}

/// A project as the project list shows it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct Project {
    pub id: String,
    pub name: String,
    /// The caller's role in it.
    pub role: Role,
    /// Seconds since 1970.
    pub created_at: i64,
    /// The last change to its document or name, to the minute, in seconds
    /// since 1970. The list is sorted by it, newest first.
    pub updated_at: i64,
    /// Random token that changes only when an archive import replaces the
    /// project's document.
    pub epoch: String,
}

/// `POST /api/projects`.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct NewProject {
    /// 1 to 200 characters.
    pub name: String,
    /// The first files. Without any, the project gets a `main.typ`.
    #[serde(default)]
    pub files: Vec<ImportFile>,
}

/// A file in a new project: `text` for sources, `base64` for assets.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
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
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ProjectChange {
    /// 1 to 200 characters.
    pub name: String,
}

/// One member of a project.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct Member {
    pub user_id: String,
    pub email: String,
    pub name: String,
    pub role: Role,
}

/// `POST /api/projects/{project}/members`: adds the account with this
/// email.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct NewMember {
    pub email: String,
    pub role: Role,
}

/// `PATCH /api/projects/{project}/members/{user}`.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct RoleChange {
    pub role: Role,
}

/// Lifecycle state of an invitation link.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum InvitationStatus {
    Valid,
    Expired,
    Used,
}

/// `POST /api/projects/{project}/invitations`: creates a single-use invite link.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct NewInvitation {
    pub role: Role,
}

/// Answer of `POST /api/projects/{project}/invitations`. The `url` is shown once.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct CreatedInvitation {
    pub id: String,
    pub project_id: String,
    pub role: Role,
    /// Seconds since 1970.
    pub created_at: i64,
    /// Seconds since 1970.
    pub expires_at: i64,
    /// One-time invitation URL to share with the invitee.
    pub url: String,
}

/// One invitation in `GET /api/projects/{project}/invitations`. Holds no token or hash.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct Invitation {
    pub id: String,
    pub project_id: String,
    pub role: Role,
    pub created_by: Option<String>,
    pub created_by_name: Option<String>,
    /// Seconds since 1970.
    pub created_at: i64,
    /// Seconds since 1970.
    pub expires_at: i64,
    /// Seconds since 1970, when accepted.
    pub used_at: Option<i64>,
    pub used_by: Option<String>,
    pub status: InvitationStatus,
}

/// `GET /api/invitations/{token}`: public metadata for an invitation link.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct InvitationInfo {
    pub project_id: String,
    pub project_name: String,
    pub role: Role,
    /// Seconds since 1970.
    pub expires_at: i64,
    pub status: InvitationStatus,
}

/// How a signed-out visitor accepts an invitation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AcceptMode {
    Register,
    Login,
}

/// `POST /api/invitations/{token}/accept`.
///
/// When already signed in, all fields may be omitted. When signed out, set `mode`
/// to `register` (with `email`, `password` and optional `name`) or `login`
/// (with `email` and `password`).
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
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
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct AcceptedInvitation {
    pub project_id: String,
    pub role: Role,
}

/// Answer of `POST /api/admin/users/{user}/reset-link`. The `url` is shown once.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PasswordResetLink {
    pub id: String,
    /// Seconds since 1970.
    pub expires_at: i64,
    /// One-time password-reset URL to send to the account holder.
    pub url: String,
}

/// `GET /api/password-resets/{token}`: public info for a valid password-reset link.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PasswordResetInfo {
    pub user_name: String,
    /// Seconds since 1970.
    pub expires_at: i64,
}

/// `POST /api/password-resets/{token}`: completes a password reset.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct CompletePasswordReset {
    /// At least 8 characters.
    pub password: String,
}

/// `GET /api/admin/oidc` and `PUT /api/admin/oidc`: OIDC configuration without the secret.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct AdminOidc {
    pub enabled: bool,
    pub issuer: String,
    pub client_id: String,
    pub client_secret_set: bool,
    pub open_signup: bool,
}

/// `PUT /api/admin/oidc`: configures or updates OIDC single sign-on.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OidcUpdate {
    pub issuer: String,
    pub client_id: String,
    /// Optional. Omit to keep an existing secret (or configure a public PKCE client);
    /// pass an empty string to clear a saved secret.
    #[serde(default)]
    pub client_secret: Option<String>,
    #[serde(default)]
    pub open_signup: bool,
}

/// Query of `GET /api/oidc/start`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OidcStartQuery {
    #[serde(default)]
    pub invite: Option<String>,
}

/// Query of `GET /api/oidc/callback`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct OidcCallbackQuery {
    #[serde(default)]
    pub code: Option<String>,
    #[serde(default)]
    pub state: Option<String>,
    #[serde(default)]
    pub iss: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub error_description: Option<String>,
}

/// One file of `GET /api/projects/{project}/files`: `text` for sources,
/// `hash` for assets.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct FileEntry {
    /// The file's id in the document; random, never reused.
    pub id: String,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub text: Option<String>,
    /// The SHA-256 of an asset's bytes, in hex.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub hash: Option<String>,
}

/// The content hash of an uploaded asset.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct AssetAdded {
    pub hash: String,
}

/// The query of `POST /api/projects/{project}/assets`.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct AssetQuery {
    /// Where the file goes in the project, such as `figures/limpet.png`.
    pub path: String,
}

/// How a checkpoint was created.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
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
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct Checkpoint {
    pub id: String,
    pub name: Option<String>,
    pub kind: CheckpointKind,
    pub author_id: Option<String>,
    pub author_name: Option<String>,
    /// Seconds since 1970.
    pub created_at: i64,
}

/// `POST /api/projects/{project}/checkpoints`.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct NewCheckpoint {
    /// A name for the checkpoint, 1 to 200 characters.
    pub name: String,
}

/// How a file at a checkpoint compares to the current project state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum CheckpointFileStatus {
    /// Identical in the checkpoint and the current document.
    Unchanged,
    /// Present in both, with different text or asset hash.
    Modified,
    /// Present in the checkpoint, removed in the current document.
    Removed,
    /// Added after the checkpoint (present only in the current document).
    Added,
}

/// Comparison of one file between a checkpoint and the current project state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct CheckpointFileDiff {
    pub path: String,
    pub status: CheckpointFileStatus,
    /// Text at the checkpoint, for text files present in the checkpoint.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub checkpoint_text: Option<String>,
    /// Text in the current document, for text files present now.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub current_text: Option<String>,
    /// Asset SHA-256 at the checkpoint, for binary assets present in the checkpoint.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub checkpoint_hash: Option<String>,
    /// Asset SHA-256 in the current document, for binary assets present now.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub current_hash: Option<String>,
}

/// `GET /api/projects/{project}/checkpoints/{checkpoint}`: a project's files at
/// a checkpoint and how they differ from the current state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct CheckpointDetail {
    pub checkpoint: Checkpoint,
    /// Files present at the checkpoint, sorted by path.
    pub files: Vec<FileEntry>,
    /// Per-file diff between the checkpoint and the current state, sorted by path.
    pub diffs: Vec<CheckpointFileDiff>,
}

/// `POST /api/projects/{project}/checkpoints/{checkpoint}/restore`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct CheckpointRestoreResult {
    /// The checkpoint that was restored.
    pub restored: Checkpoint,
    /// The automatic safety checkpoint saved before restoring, if the document
    /// differed from the latest checkpoint.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub safety_checkpoint: Option<Checkpoint>,
    /// ID of the automatic safety checkpoint saved before restoring, or `null`
    /// when the document already matched the latest checkpoint.
    #[serde(default)]
    pub safety_checkpoint_id: Option<String>,
}

/// The query of `GET /api/projects/{project}/export.pdf`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ExportQuery {
    /// The caller's local date, `YYYY-MM-DD`. Used when it lies within one
    /// day of the server's UTC date; otherwise the UTC date is used.
    #[serde(default)]
    pub today: Option<String>,
    /// Which text of tracked changes to typeset. Default `written`.
    #[serde(default)]
    pub view: Option<View>,
    /// Default `pdf`.
    #[serde(default)]
    pub standard: Option<Standard>,
}

/// The query of `GET /api/projects/{project}/archive.zip`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ArchiveQuery {
    /// Include `history.loro` with full edit history. Default `true`.
    #[serde(default)]
    pub history: Option<bool>,
}

/// The query of `POST /api/projects/import`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ImportProjectQuery {
    /// Optional project name override (1 to 200 characters). Defaults to the
    /// name stored in `nisaba.json`.
    #[serde(default)]
    pub name: Option<String>,
}

/// The query of `GET /sync/{project}`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct SyncQuery {
    /// The project epoch held in the client's device log. When present and
    /// different from the server's current epoch, the socket closes with 4409.
    #[serde(default)]
    pub epoch: Option<String>,
}

/// The text of a document with tracked changes (DESIGN.md section 5).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum View {
    /// The text as it is, with suggested insertions and deletions both present.
    #[default]
    Written,
    /// Suggested deletions removed, suggested insertions kept.
    Applied,
    /// Suggested insertions removed, suggested deletions kept.
    Original,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
pub enum Standard {
    /// Typst's normal PDF.
    #[default]
    Pdf,
    /// PDF/A-2b, for archiving.
    #[serde(rename = "pdf-a-2b")]
    PdfA2b,
}

/// A compile problem in an export that failed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct Problem {
    /// `error` or `warning`.
    pub severity: String,
    pub message: String,
    /// The project file the problem points into, when Typst named one. A
    /// file of a package is written `@namespace/name:version/path`.
    pub path: Option<String>,
    /// Start of the range, as a UTF-16 offset.
    pub start: Option<u32>,
    /// End of the range, as a UTF-16 offset.
    pub end: Option<u32>,
}

/// Every error the API answers has this shape.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ApiError {
    /// Stable: the client may branch on it.
    pub code: ErrorCode,
    /// A sentence a person can read. It may change between versions.
    pub message: String,
    /// The request field the error is about, when there is one.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub field: Option<String>,
    /// When to try again, in seconds; also sent as `Retry-After`.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub retry_after: Option<u64>,
    /// The compile problems of a failed export.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub problems: Option<Vec<Problem>>,
}

/// The stable error codes. `ERROR_STATUS` gives the HTTP status of each,
/// and the API description what each means.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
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
        Self::Busy,
        Self::TryAgain,
        Self::ExportBusy,
        Self::ExportsOff,
        Self::Stopping,
        Self::WebClientMissing,
        Self::StorageFull,
    ];

    /// The code as the JSON writes it.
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
            Self::Busy => "busy",
            Self::TryAgain => "try_again",
            Self::ExportBusy => "export_busy",
            Self::ExportsOff => "exports_off",
            Self::Stopping => "stopping",
            Self::WebClientMissing => "web_client_missing",
            Self::StorageFull => "storage_full",
        }
    }

    /// The HTTP status this code is sent with.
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
            | Self::ProjectReplaced => 409,
            Self::InvitationExpired
            | Self::InvitationUsed
            | Self::ResetExpired
            | Self::ResetUsed => 410,
            Self::PayloadTooLarge | Self::ProjectFull => 413,
            Self::RangeNotSatisfiable => 416,
            Self::CompileFailed | Self::ExportOutOfMemory | Self::ExportOutOfTime => 422,
            Self::TooManyAttempts => 429,
            Self::Internal => 500,
            Self::PackageUnavailable => 502,
            Self::Busy
            | Self::TryAgain
            | Self::ExportBusy
            | Self::ExportsOff
            | Self::Stopping
            | Self::WebClientMissing => 503,
            Self::StorageFull => 507,
        }
    }

    /// What the code means, for the API description.
    #[must_use]
    pub fn meaning(self) -> &'static str {
        match self {
            Self::InvalidRequest => {
                "The request could not be read: not JSON, a missing or unknown field, or a bad \
                 query or path."
            }
            Self::InvalidField => {
                "A field has a value the server does not accept; `field` names it."
            }
            Self::NotSignedIn => "No valid session: sign in first.",
            Self::WrongCredentials => "Wrong email or password, or wrong current password.",
            Self::WrongSetupCode => "The setup code is missing or wrong.",
            Self::CrossOrigin => {
                "The request changes state and its Origin header is not this server's public \
                 address."
            }
            Self::Forbidden => "The caller's role or account does not allow this.",
            Self::NotFound => {
                "No such thing, or the caller may not see it. A project the caller is not a \
                 member of is not found."
            }
            Self::MethodNotAllowed => "The path exists, but not with this method.",
            Self::SetupDone => "The server already has an administrator.",
            Self::EmailTaken => "Another account has this email.",
            Self::AlreadyMember => "The account is already a member of the project.",
            Self::LastOwner => "The project would have no owner left.",
            Self::SoleOwner => {
                "The account is the only owner of a project; delete the projects or give them \
                 another owner first."
            }
            Self::LastAdmin => "The server would have no administrator left.",
            Self::ProjectReplaced => {
                "The project was replaced by an archive import; reload and try again."
            }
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
            Self::Busy => "All password workers are busy; try again after `retry_after`.",
            Self::TryAgain => {
                "A large update to this project is on its way and holds the space; try again \
                 in a minute."
            }
            Self::ExportBusy => "All export slots and the queue are full; try again in a minute.",
            Self::ExportsOff => {
                "This server cannot sandbox exports and was not allowed to run them without."
            }
            Self::Stopping => "The server is stopping; try again in a minute.",
            Self::WebClientMissing => "This server was built without the web client.",
            Self::StorageFull => "The server's disk is full; nothing was written.",
        }
    }
}
