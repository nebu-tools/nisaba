// Generated from api/openapi.json, which is generated from
// crates/nisaba-server/src/api via utoipa. Do not edit.
// Regenerate: NISABA_WRITE_API=1 cargo test -p nisaba-server --lib api

/**
 * `POST /api/invitations/{token}/accept`.
 */
export type AcceptInvitation = {
  email?: string | null
  mode?: AcceptMode | null
  name?: string | null
  password?: string | null
}

/**
 * How a signed-out visitor accepts an invitation.
 */
export type AcceptMode = "register" | "login"

/**
 * Answer of `POST /api/invitations/{token}/accept`.
 */
export type AcceptedInvitation = {
  project_id: string
  role: Role
}

/**
 * `PATCH /api/account`.
 */
export type AccountChange = {
  /**
   * The new display name, 1 to 100 characters.
   */
  name: string
}

/**
 * One font face loaded by the server.
 */
export type AdminFont = {
  family: string
  /**
   * Catalogue file name (or original file name for custom fonts).
   */
  file: string
  /**
   * File size in bytes.
   */
  size: number
  /**
   * `normal`, `italic`, or `oblique`.
   */
  style: string
  /**
   * Numeric font weight (e.g. 400, 700).
   */
  weight: number
}

/**
 * `GET /api/admin/fonts`: custom fonts from `DATA/fonts` and bundled Typst defaults.
 */
export type AdminFonts = {
  bundled: Array<AdminFont>
  custom: Array<AdminFont>
}

/**
 * `GET /api/admin/packages`: the server's package download policy and cached packages.
 */
export type AdminPackages = {
  download_enabled: boolean
  packages: Array<CachedPackage>
  registry: string
}

/**
 * An agent that works for the signed-in person over MCP.
 */
export type Agent = {
  access: AgentAccess
  /**
   * Seconds since 1970.
   */
  created_at: number
  id: string
  /**
   * Seconds since 1970, to the minute.
   */
  last_used_at?: number | null
  name: string
  /**
   * Absent when it may open all of the person's projects.
   */
  projects?: Array<string> | null
}

/**
 * What an agent may do where its person may do it too.
 */
export type AgentAccess = "suggest" | "full"

/**
 * Answer of `POST /api/agents`. The key is shown this once.
 */
export type AgentKey = {
  agent: Agent
  /**
   * The bearer token for `url`.
   */
  token: string
  /**
   * The address of this server's MCP endpoint.
   */
  url: string
}

/**
 * Whether an agent that has been in a project can still open it.
 */
export type AgentState = "active" | "gone"

/**
 * Every error the API answers has this shape.
 */
export type ApiError = {
  code: ErrorCode
  field?: string | null
  message: string
  problems?: Array<Problem> | null
  retry_after?: number | null
}

/**
 * The query of `GET /api/projects/{project}/archive.zip`.
 */
export type ArchiveQuery = {
  history?: boolean | null
}

/**
 * The content hash of an uploaded asset.
 */
export type AssetAdded = {
  hash: string
}

/**
 * The query of `POST /api/projects/{project}/assets`.
 */
export type AssetQuery = {
  path: string
}

/**
 * One Typst package archive stored in the server's cache.
 */
export type CachedPackage = {
  name: string
  namespace: string
  /**
   * Compressed `.tar.gz` size in bytes.
   */
  size: number
  version: string
}

/**
 * One saved point in a project's history.
 */
export type Checkpoint = {
  author_id?: string | null
  author_name?: string | null
  created_at: number
  id: string
  kind: CheckpointKind
  name?: string | null
}

/**
 * `GET /api/projects/{project}/checkpoints/{checkpoint}`.
 */
export type CheckpointDetail = {
  checkpoint: Checkpoint
  diffs: Array<CheckpointFileDiff>
  files: Array<FileEntry>
}

/**
 * Comparison of one file between a checkpoint and the current project state.
 */
export type CheckpointFileDiff = {
  checkpoint_hash?: string | null
  checkpoint_text?: string | null
  current_hash?: string | null
  current_text?: string | null
  path: string
  status: CheckpointFileStatus
}

/**
 * How a file at a checkpoint compares to the current project state.
 */
export type CheckpointFileStatus = "unchanged" | "modified" | "removed" | "added"

/**
 * How a checkpoint was created.
 */
export type CheckpointKind = "manual" | "auto" | "restore" | "import"

/**
 * `POST /api/projects/{project}/checkpoints/{checkpoint}/restore`.
 */
export type CheckpointRestoreResult = {
  restored: Checkpoint
  safety_checkpoint?: Checkpoint | null
  safety_checkpoint_id?: string | null
}

/**
 * `POST /api/password-resets/{token}`.
 */
export type CompletePasswordReset = {
  /**
   * At least 8 characters.
   */
  password: string
}

/**
 * Answer of `POST /api/projects/{project}/invitations`. The `url` is shown once.
 */
export type CreatedInvitation = {
  created_at: number
  expires_at: number
  id: string
  project_id: string
  role: Role
  url: string
}

/**
 * `POST /api/login`.
 */
export type Credentials = {
  email: string
  password: string
}

/**
 * How a file on disk differs from the live Loro document.
 */
export type DiskChangeKind = "added_on_disk" | "modified_on_disk" | "modified_in_both" | "deleted_on_disk"

/**
 * One differing file in `GET /api/projects/{project}/disk/status`.
 */
export type DiskFileChange = {
  disk_text?: string | null
  is_binary: boolean
  nisaba_text?: string | null
  path: string
  status: DiskChangeKind
}

/**
 * `POST /api/projects/{project}/disk/reconcile`.
 */
export type DiskReconcileRequest = {
  resolutions: Array<DiskResolution>
}

/**
 * Answer of `POST /api/projects/{project}/disk/reconcile`.
 */
export type DiskReconcileResult = {
  applied: number
  checkpoint_id?: string | null
}

/**
 * One entry in `POST /api/projects/{project}/disk/reconcile`.
 */
export type DiskResolution = {
  action: DiskResolutionAction
  path: string
}

/**
 * Action to take for one differing file during disk reconciliation.
 */
export type DiskResolutionAction = "use_disk" | "keep_nisaba" | "delete"

/**
 * `GET /api/projects/{project}/disk/status`.
 */
export type DiskStatus = {
  changes: Array<DiskFileChange>
  directory: string
  in_sync: boolean
  linked: boolean
}

/**
 * Lightweight disk synchronization summary included on [`Project`].
 */
export type DiskSummary = {
  change_count: number
  in_sync: boolean
  linked: boolean
}

/**
 * The stable error codes.
 */
export type ErrorCode = "invalid_request" | "invalid_field" | "not_signed_in" | "wrong_credentials" | "wrong_setup_code" | "cross_origin" | "forbidden" | "not_found" | "method_not_allowed" | "setup_done" | "email_taken" | "already_member" | "last_owner" | "sole_owner" | "last_admin" | "project_replaced" | "git_behind" | "invitation_expired" | "invitation_used" | "reset_expired" | "reset_used" | "payload_too_large" | "project_full" | "range_not_satisfiable" | "compile_failed" | "export_out_of_memory" | "export_out_of_time" | "too_many_attempts" | "internal" | "package_unavailable" | "git_failed" | "busy" | "try_again" | "export_busy" | "exports_off" | "stopping" | "web_client_missing" | "storage_full"

export type ExportMode = "ready" | "off"

/**
 * The query of `GET /api/projects/{project}/export.pdf`.
 */
export type ExportQuery = {
  /**
   * Include native ISO-32000 highlight/popup annotations for comments.
   */
  annotated?: boolean | null
  /**
   * Render visual highlights, numbered badges, tracked-change marks, and a review appendix.
   */
  review?: boolean | null
  standard?: Standard | null
  today?: string | null
  view?: View | null
}

/**
 * One file of `GET /api/projects/{project}/files`.
 */
export type FileEntry = {
  hash?: string | null
  id: string
  path: string
  text?: string | null
}

/**
 * One entry of `fonts.json`.
 */
export type FontCatalogueEntry = {
  /**
   * The font file, relative to `/fonts/`.
   */
  file: string
  /**
   * The face's index inside the file.
   */
  index: number
  /**
   * Typst's description of the face: family, variant, coverage.
   */
  info: unknown
}

/**
 * `POST /api/projects/{project}/git`: connects a project to a GitHub repository.
 */
export type GitConnectRequest = {
  /**
   * Branch name (defaults to `main`).
   */
  branch?: string | null
  repo_url: string
  /**
   * Optional subdirectory inside the repository.
   */
  subdir?: string | null
  /**
   * Optional personal access token for private repositories or pushing.
   */
  token?: string | null
}

/**
 * Answer of `POST /api/projects/{project}/git/pull`.
 */
export type GitPullResult = {
  applied: number
  checkpoint_id?: string | null
  commit: string
  conflicts: Array<DiskFileChange>
}

/**
 * `POST /api/projects/{project}/git/push`.
 */
export type GitPushRequest = {
  /**
   * Commit message.
   */
  message: string
}

/**
 * Answer of `POST /api/projects/{project}/git/push`.
 */
export type GitPushResult = {
  commit: string
  pushed: boolean
}

/**
 * `GET /api/projects/{project}/git`: GitHub repository connection and sync status.
 */
export type GitStatus = {
  branch?: string | null
  changes?: Array<DiskFileChange>
  connected: boolean
  has_token: boolean
  in_sync?: boolean | null
  last_commit?: string | null
  last_synced_at?: number | null
  repo_url?: string | null
  subdir?: string | null
  /**
   * The saved token was encrypted with a key this server does not have,
   * so an owner has to enter one again.
   */
  token_unreadable?: boolean
}

/**
 * `PUT /api/projects/{project}/git/token`: replaces the saved access token.
 */
export type GitTokenRequest = {
  token: string
}

/**
 * Active guest identity granted via a revocable share link.
 */
export type GuestSession = {
  id: string
  name: string
  project_id: string
  role: Role
  share_link_id: string
}

/**
 * `GET /api/health`.
 */
export type Health = {
  /**
   * Whether exports run on this server.
   */
  exports: ExportMode
  /**
   * `ok` while the server can read its database and is not stopping.
   */
  status: HealthStatus
  /**
   * The server's version.
   */
  version: string
  /**
   * Whether this binary holds the web client.
   */
  web_client: boolean
}

export type HealthStatus = "ok" | "failing" | "stopping"

/**
 * A file in a new project: `text` for sources, `base64` for assets.
 */
export type ImportFile = {
  base64?: string | null
  /**
   * A relative path such as `chapters/tides.typ`.
   */
  path: string
  text?: string | null
}

/**
 * The query of `POST /api/projects/import`.
 */
export type ImportProjectQuery = {
  name?: string | null
}

/**
 * One invitation in `GET /api/projects/{project}/invitations`.
 */
export type Invitation = {
  created_at: number
  created_by?: string | null
  created_by_name?: string | null
  expires_at: number
  id: string
  project_id: string
  role: Role
  status: InvitationStatus
  used_at?: number | null
  used_by?: string | null
}

/**
 * `GET /api/invitations/{token}`: public metadata for an invitation link.
 */
export type InvitationInfo = {
  expires_at: number
  project_id: string
  project_name: string
  role: Role
  status: InvitationStatus
}

/**
 * Lifecycle state of an invitation link.
 */
export type InvitationStatus = "valid" | "expired" | "used"

/**
 * `POST /api/share/{token}/join`.
 */
export type JoinShareRequest = {
  /**
   * Display name for the guest collaborator (1 to 60 characters).
   */
  name: string
}

/**
 * Answer of `POST /api/share/{token}/join`.
 */
export type JoinedShare = {
  guest_id: string
  name: string
  project_id: string
  role: ShareRole
}

/**
 * One member (or active share-link guest) of a project.
 */
export type Member = {
  agent?: AgentState | null
  email: string
  is_guest?: boolean
  name: string
  role: Role
  share_link_label?: string | null
  user_id: string
}

/**
 * `POST /api/admin/users`: an account made by an administrator.
 */
export type NewAccount = {
  email: string
  is_admin?: boolean
  /**
   * The display name; the email when empty.
   */
  name?: string
  /**
   * At least 8 characters. The person changes it after signing in.
   */
  password: string
}

/**
 * `POST /api/agents`.
 */
export type NewAgent = {
  access: AgentAccess
  /**
   * Shown next to its comments and suggestions, with the person's name.
   */
  name: string
  /**
   * The projects it may open; without this, all of the person's.
   */
  projects?: Array<string> | null
}

/**
 * `POST /api/projects/{project}/checkpoints`.
 */
export type NewCheckpoint = {
  name: string
}

/**
 * `POST /api/projects/{project}/invitations`: creates a single-use invite link.
 */
export type NewInvitation = {
  role: Role
}

/**
 * `POST /api/projects/{project}/members`.
 */
export type NewMember = {
  email: string
  role: Role
}

/**
 * `POST /api/projects`.
 */
export type NewProject = {
  /**
   * Optional path inside `--projects-root` for direct disk linking.
   */
  disk_path?: string | null
  /**
   * Optional entrypoint file path (defaults to `main.typ`, or first `.typ` file).
   */
  entrypoint?: string | null
  /**
   * The first files. Without any, the project gets a `main.typ`.
   */
  files?: Array<ImportFile>
  /**
   * 1 to 200 characters.
   */
  name: string
}

/**
 * `POST /api/projects/{project}/share-links`.
 */
export type NewShareLink = {
  label?: string | null
  role: ShareRole
}

/**
 * `POST /api/admin/packages`: pre-downloads and caches a package by spec.
 */
export type PackageAddRequest = {
  /**
   * Package spec such as `@preview/cetz:0.3.4`.
   */
  spec: string
}

/**
 * `POST /api/account/password`. Every other session of the account ends.
 */
export type PasswordChange = {
  current_password: string
  /**
   * At least 8 characters.
   */
  new_password: string
}

/**
 * `GET /api/password-resets/{token}`.
 */
export type PasswordResetInfo = {
  expires_at: number
  user_name: string
}

/**
 * Answer of `POST /api/admin/users/{user}/reset-link`.
 */
export type PasswordResetLink = {
  expires_at: number
  id: string
  url: string
}

/**
 * A compile problem in an export that failed.
 */
export type Problem = {
  end?: number | null
  message: string
  path?: string | null
  severity: string
  start?: number | null
}

/**
 * A project as the project list shows it.
 */
export type Project = {
  /**
   * Seconds since 1970.
   */
  created_at: number
  /**
   * Linked filesystem path inside `--projects-root`, if configured.
   */
  disk_path?: string | null
  disk_status?: DiskSummary | null
  /**
   * Typst entrypoint file path relative to the project root (default `main.typ`).
   */
  entrypoint: string
  /**
   * Random token that changes only when an archive import replaces the
   * project's document.
   */
  epoch: string
  id: string
  name: string
  /**
   * Number of unresolved comment threads in the document.
   */
  open_comments: number
  /**
   * Number of pending tracked-change suggestions in the document.
   */
  pending_suggestions: number
  /**
   * The caller's role in it.
   */
  role: Role
  /**
   * The last change to its document or metadata, in seconds since 1970.
   */
  updated_at: number
}

/**
 * `PATCH /api/projects/{project}`.
 */
export type ProjectChange = {
  /**
   * New disk path inside `--projects-root`, or `""` to unlink.
   */
  disk_path?: string | null
  /**
   * New entrypoint path relative to the project root.
   */
  entrypoint?: string | null
  /**
   * New project name (1 to 200 characters).
   */
  name?: string | null
}

/**
 * A role in one project.
 */
export type Role = "owner" | "editor" | "commenter" | "viewer"

/**
 * `PATCH /api/projects/{project}/members/{user}`.
 */
export type RoleChange = {
  role: Role
}

/**
 * `GET /api/session`: what the client needs to pick its first screen.
 */
export type Session = {
  /**
   * When the session ends, in seconds since 1970, or null without one.
   */
  expires_at?: number | null
  guest?: GuestSession | null
  /**
   * Setup asks for the code the server printed to its log.
   */
  setup_code_needed: boolean
  /**
   * No account exists yet.
   */
  setup_needed: boolean
  user?: User | null
}

/**
 * `POST /api/setup`: the first account, which is the administrator.
 */
export type SetupRequest = {
  email: string
  /**
   * The display name; the email when empty.
   */
  name?: string
  /**
   * At least 8 characters.
   */
  password: string
  /**
   * The code from the server log; needed unless the server is reachable
   * only from this machine.
   */
  setup_code?: string | null
}

/**
 * One active share link returned by `GET/POST /api/projects/{project}/share-links`.
 */
export type ShareLink = {
  /**
   * Seconds since 1970.
   */
  created_at: number
  created_by_name?: string | null
  guest_count: number
  id: string
  label?: string | null
  role: ShareRole
  /**
   * The end of the link's address. Missing when it was saved with a key
   * this server no longer has; the link itself still works.
   */
  token?: string | null
}

/**
 * `GET /api/share/{token}`: public info for a revocable share link.
 */
export type ShareLinkPublicInfo = {
  label?: string | null
  project_id: string
  project_name: string
  role: ShareRole
  shared_by_name?: string | null
}

/**
 * Role granted by a revocable share link (never `owner`).
 */
export type ShareRole = "editor" | "commenter" | "viewer"

export type Standard = "pdf" | "pdf-a-2b"

/**
 * The query of `GET /sync/{project}`.
 */
export type SyncQuery = {
  epoch?: string | null
}

/**
 * A person with an account, without the password hash.
 */
export type User = {
  email: string
  /**
   * Whether this account has a local password set.
   */
  has_password: boolean
  id: string
  /**
   * Server administrators manage accounts. Being one gives no access to
   * projects.
   */
  is_admin: boolean
  name: string
}

/**
 * The text of a document with tracked changes.
 */
export type View = "written" | "applied" | "original"

/** The HTTP status of each error code. */
export const ERROR_STATUS: Record<ErrorCode, number> = {
  /**
   * The request could not be read: not JSON, a missing or unknown field, or a bad query or path.
   */
  invalid_request: 400,
  /**
   * A field has a value the server does not accept; `field` names it.
   */
  invalid_field: 400,
  /**
   * No valid session: sign in first.
   */
  not_signed_in: 401,
  /**
   * Wrong email or password, or wrong current password.
   */
  wrong_credentials: 401,
  /**
   * The setup code is missing or wrong.
   */
  wrong_setup_code: 403,
  /**
   * The request changes state and its Origin header is not this server's public address.
   */
  cross_origin: 403,
  /**
   * The caller's role or account does not allow this.
   */
  forbidden: 403,
  /**
   * No such thing, or the caller may not see it. A project the caller is not a member of is not found.
   */
  not_found: 404,
  /**
   * The path exists, but not with this method.
   */
  method_not_allowed: 405,
  /**
   * The server already has an administrator.
   */
  setup_done: 409,
  /**
   * Another account has this email.
   */
  email_taken: 409,
  /**
   * The account is already a member of the project.
   */
  already_member: 409,
  /**
   * The project would have no owner left.
   */
  last_owner: 409,
  /**
   * The account is the only owner of a project; delete the projects or give them another owner first.
   */
  sole_owner: 409,
  /**
   * The server would have no administrator left.
   */
  last_admin: 409,
  /**
   * The project was replaced by an archive import; reload and try again.
   */
  project_replaced: 409,
  /**
   * The remote Git branch has new commits; pull before pushing.
   */
  git_behind: 409,
  /**
   * This invitation has expired.
   */
  invitation_expired: 410,
  /**
   * This invitation has already been used.
   */
  invitation_used: 410,
  /**
   * This password-reset link has expired.
   */
  reset_expired: 410,
  /**
   * This password-reset link has already been used.
   */
  reset_used: 410,
  /**
   * The request body is larger than this route takes.
   */
  payload_too_large: 413,
  /**
   * The project is at its 32 MiB limit for text and history.
   */
  project_full: 413,
  /**
   * The byte range lies outside the file.
   */
  range_not_satisfiable: 416,
  /**
   * The document has errors; `problems` lists them.
   */
  compile_failed: 422,
  /**
   * The export needed more memory than its limit.
   */
  export_out_of_memory: 422,
  /**
   * The export took longer than its limit.
   */
  export_out_of_time: 422,
  /**
   * Too many failed sign-ins for this email; wait `retry_after`.
   */
  too_many_attempts: 429,
  /**
   * The server failed. The log says why.
   */
  internal: 500,
  /**
   * The package registry could not be reached or sent something unusable.
   */
  package_unavailable: 502,
  /**
   * A Git operation failed while talking to the remote repository.
   */
  git_failed: 502,
  /**
   * All password workers are busy; try again after `retry_after`.
   */
  busy: 503,
  /**
   * A large update to this project is on its way and holds the space; try again in a minute.
   */
  try_again: 503,
  /**
   * All export slots and the queue are full; try again in a minute.
   */
  export_busy: 503,
  /**
   * Exports are temporarily unavailable on this server.
   */
  exports_off: 503,
  /**
   * The server is stopping; try again in a minute.
   */
  stopping: 503,
  /**
   * This server was built without the web client.
   */
  web_client_missing: 503,
  /**
   * The server's disk is full; nothing was written.
   */
  storage_full: 507,
}

/** The sync protocol version. */
export const PROTOCOL = 2
/** The longest WebSocket message's payload; longer frames go in parts. */
export const PART = 1048576
/** The client sends a Heartbeat this often. */
export const HEARTBEAT_SECONDS = 20
/** The server closes a socket that sends nothing for this long. */
export const IDLE_SECONDS = 60

/** The type byte of each sync frame. */
export const FrameType = {
  /**
   * Opens the session with the client's version vector, empty when it holds nothing. From client. Fields: protocol (u8), version (blob).
   */
  hello: 1,
  /**
   * Every operation the client lacks, and the server's version vector. From server. Fields: catchUp (blob), version (blob).
   */
  welcome: 2,
  /**
   * A Loro update. From both. Fields: update (blob).
   */
  update: 3,
  /**
   * The server's version vector after an update was committed. From server. Fields: version (blob).
   */
  ack: 4,
  /**
   * Loro ephemeral-store bytes: cursors and selections. From both. Fields: state (blob).
   */
  presence: 5,
  /**
   * Keeps the socket open. The server answers each one. From both. Fields: none.
   */
  heartbeat: 6,
  /**
   * The length of the frame that follows in parts. From both. Fields: total (u32).
   */
  begin: 7,
  /**
   * One part of a long frame, numbered from 0. From both. Fields: index (u32), bytes (blob).
   */
  part: 8,
} as const

/** WebSocket close codes, by name. */
export const Close = {
  /**
   * Normal close. Client: Reconnect when the page needs the project again.
   */
  normal: 1000,
  /**
   * The connection was lost. The browser reports this code; no server sends it. Client: Reconnect with backoff. The server does not send this code.
   */
  lost: 1006,
  /**
   * The server is stopping. It finished every update it had received. Client: Reconnect with backoff.
   */
  restarting: 1012,
  /**
   * Try again later: the server holds too many large updates in parts at once, or an unfinished one holds the space this update needs in its project. Client: Reconnect with backoff and send again.
   */
  tryAgain: 1013,
  /**
   * A malformed frame, or parts out of order. Client: Reconnect with backoff. After three in a row with no Ack between them, stop and show "Sync failed" with a Reload button.
   */
  malformed: 4000,
  /**
   * The client did not read its frames: its queue on the server filled, or one frame waited 30 s to be sent. Client: Reconnect with backoff.
   */
  tooSlow: 4002,
  /**
   * The user's role does not allow this update, or the role changed so that the user may no longer write. Client: Reload the role and continue read-only. Local changes stay in IndexedDB.
   */
  forbidden: 4003,
  /**
   * The project does not exist, the user is not a member, the user was removed from it, or it was deleted. Client: Stop; the save state says "Stopped" with the reason.
   */
  notFound: 4004,
  /**
   * An update in parts did not finish before its deadline. Client: Reconnect with backoff and send again.
   */
  timedOut: 4008,
  /**
   * Too many connections: the project has too many sockets, or the account has 32 open. Client: Reconnect with backoff.
   */
  full: 4029,
  /**
   * The update, or its declared length, does not fit beside what the project stores, under its 32 MiB. Client: Stop; do not retry. The save state says "Not saved: the project is full".
   */
  tooLarge: 4130,
  /**
   * The client speaks another protocol version. Client: Show "Nisaba was updated. Reload to continue."
   */
  version: 4400,
  /**
   * No valid session: never had one, signed out, signed out everywhere, expired, ended by a password change elsewhere, or the account was deleted. Client: Stop; the save state says "Stopped" with the reason. A reload shows the sign-in screen.
   */
  signedOut: 4401,
  /**
   * The project's document was replaced by an archive import. Client: Offer the unsent changes as a download, then clear the device log and reload.
   */
  replaced: 4409,
  /**
   * The server could not store the update, for example because its disk is full. Client: Reconnect with backoff.
   */
  serverError: 4500,
} as const

export type CloseCode = (typeof Close)[keyof typeof Close]

/** Fixed limits of the server. */
export const LIMITS = {
  assetBytes: 33554432,
  checkpointNameMaxChars: 200,
  documentBytes: 33554432,
  emailMaxBytes: 254,
  guestNameMaxChars: 60,
  importBytes: 67108864,
  nameMaxChars: 100,
  passwordMaxBytes: 1024,
  passwordMinChars: 8,
  pathMaxBytes: 512,
  presenceBytes: 65536,
  projectNameMaxChars: 200,
  requestBodyBytes: 65536,
  sessionMaxSeconds: 7776000,
  sessionSeconds: 2592000,
  shareLabelMaxChars: 100,
  socketsPerAccount: 32,
  socketsPerProject: 64,
} as const

/** Every route: its method, path, who may call it, what it takes and answers, and the error codes it may send. */
export interface Routes {
  /**
   * The web client SPA fallback.
   */
  web_client: {
    method: "GET"
    path: "/"
    auth: "anyone"
    query: never
    body: never
    reply: { 200: Blob }
    errors: "internal" | "web_client_missing"
  }
  /**
   * Changes the display name.
   */
  account_update: {
    method: "PATCH"
    path: "/api/account"
    auth: "session"
    query: never
    body: AccountChange
    reply: { 200: User }
    errors: "invalid_request" | "invalid_field" | "not_signed_in" | "cross_origin" | "payload_too_large" | "internal"
  }
  /**
   * Changes the password. Every other session ends (4401); this session stays.
   */
  password_change: {
    method: "POST"
    path: "/api/account/password"
    auth: "session"
    query: never
    body: PasswordChange
    reply: { 204: void }
    errors: "invalid_request" | "invalid_field" | "not_signed_in" | "wrong_credentials" | "cross_origin" | "payload_too_large" | "too_many_attempts" | "internal" | "busy"
  }
  /**
   * Custom fonts loaded from DATA/fonts and bundled Typst default fonts.
   */
  admin_fonts_list: {
    method: "GET"
    path: "/api/admin/fonts"
    auth: "admin"
    query: never
    body: never
    reply: { 200: AdminFonts }
    errors: "not_signed_in" | "forbidden" | "not_found" | "internal"
  }
  /**
   * The server's package download policy and cached Typst packages.
   */
  admin_packages_list: {
    method: "GET"
    path: "/api/admin/packages"
    auth: "admin"
    query: never
    body: never
    reply: { 200: AdminPackages }
    errors: "not_signed_in" | "forbidden" | "not_found" | "internal"
  }
  /**
   * Pre-downloads and caches a Typst package from the configured registry.
   */
  admin_package_add: {
    method: "POST"
    path: "/api/admin/packages"
    auth: "admin"
    query: never
    body: PackageAddRequest
    reply: { 201: CachedPackage }
    errors: "invalid_request" | "invalid_field" | "not_signed_in" | "cross_origin" | "forbidden" | "not_found" | "payload_too_large" | "internal" | "package_unavailable" | "storage_full"
  }
  /**
   * Removes a cached Typst package archive from disk.
   */
  admin_package_delete: {
    method: "DELETE"
    path: "/api/admin/packages/{namespace}/{name}/{version}"
    auth: "admin"
    query: never
    body: never
    reply: { 204: void }
    errors: "invalid_request" | "not_signed_in" | "cross_origin" | "forbidden" | "not_found" | "internal"
  }
  /**
   * Every account, sorted by email.
   */
  users_list: {
    method: "GET"
    path: "/api/admin/users"
    auth: "admin"
    query: never
    body: never
    reply: { 200: Array<User> }
    errors: "not_signed_in" | "forbidden" | "not_found" | "internal"
  }
  /**
   * Makes an account with a first password.
   */
  user_create: {
    method: "POST"
    path: "/api/admin/users"
    auth: "admin"
    query: never
    body: NewAccount
    reply: { 201: User }
    errors: "invalid_request" | "invalid_field" | "not_signed_in" | "cross_origin" | "forbidden" | "not_found" | "email_taken" | "payload_too_large" | "internal" | "busy"
  }
  /**
   * Deletes an account, its sessions and its memberships. Its sync sockets close with 4401.
   */
  user_delete: {
    method: "DELETE"
    path: "/api/admin/users/{user}"
    auth: "admin"
    query: never
    body: never
    reply: { 204: void }
    errors: "invalid_request" | "not_signed_in" | "cross_origin" | "forbidden" | "not_found" | "sole_owner" | "last_admin" | "internal"
  }
  /**
   * Creates a single-use password-reset link for an account, valid for seven days.
   */
  user_reset_link: {
    method: "POST"
    path: "/api/admin/users/{user}/reset-link"
    auth: "admin"
    query: never
    body: never
    reply: { 201: PasswordResetLink }
    errors: "invalid_request" | "not_signed_in" | "cross_origin" | "forbidden" | "not_found" | "internal"
  }
  /**
   * The signed-in person's agents, newest first.
   */
  agents_list: {
    method: "GET"
    path: "/api/agents"
    auth: "session"
    query: never
    body: never
    reply: { 200: Array<Agent> }
    errors: "not_signed_in" | "internal"
  }
  /**
   * Makes an agent and its key for the MCP endpoint `/mcp`. The key is shown this once.
   */
  agent_create: {
    method: "POST"
    path: "/api/agents"
    auth: "session"
    query: never
    body: NewAgent
    reply: { 201: AgentKey }
    errors: "invalid_request" | "invalid_field" | "not_signed_in" | "cross_origin" | "payload_too_large" | "internal"
  }
  /**
   * Revokes an agent's key at once. Its comments and suggestions stay.
   */
  agent_revoke: {
    method: "DELETE"
    path: "/api/agents/{agent}"
    auth: "session"
    query: never
    body: never
    reply: { 204: void }
    errors: "invalid_request" | "not_signed_in" | "cross_origin" | "not_found" | "internal"
  }
  /**
   * Whether the server can read its database. Answers 503 with the same body while it cannot, and while it stops.
   */
  health: {
    method: "GET"
    path: "/api/health"
    auth: "anyone"
    query: never
    body: never
    reply: { 200: Health; 503: Health }
    errors: "internal"
  }
  /**
   * Public metadata for an invitation link.
   */
  invitation_get: {
    method: "GET"
    path: "/api/invitations/{token}"
    auth: "anyone"
    query: never
    body: never
    reply: { 200: InvitationInfo }
    errors: "invalid_request" | "not_found" | "internal"
  }
  /**
   * Consumes a single-use invitation link.
   */
  invitation_accept: {
    method: "POST"
    path: "/api/invitations/{token}/accept"
    auth: "anyone"
    query: never
    body: AcceptInvitation
    reply: { 200: AcceptedInvitation }
    errors: "invalid_request" | "invalid_field" | "wrong_credentials" | "cross_origin" | "not_found" | "email_taken" | "invitation_expired" | "invitation_used" | "payload_too_large" | "too_many_attempts" | "internal" | "busy"
  }
  /**
   * Signs in and sets the session cookie.
   */
  login: {
    method: "POST"
    path: "/api/login"
    auth: "anyone"
    query: never
    body: Credentials
    reply: { 200: User }
    errors: "invalid_request" | "wrong_credentials" | "cross_origin" | "payload_too_large" | "too_many_attempts" | "internal" | "busy"
  }
  /**
   * Ends this session and closes its sync sockets with 4401. Works without a session too.
   */
  logout: {
    method: "POST"
    path: "/api/logout"
    auth: "anyone"
    query: never
    body: never
    reply: { 204: void }
    errors: "cross_origin" | "internal"
  }
  /**
   * Ends every session of the account and closes their sync sockets with 4401.
   */
  logout_everywhere: {
    method: "POST"
    path: "/api/logout-everywhere"
    auth: "session"
    query: never
    body: never
    reply: { 204: void }
    errors: "not_signed_in" | "cross_origin" | "internal"
  }
  /**
   * Checks a password-reset link and returns the account name and expiry.
   */
  password_reset_get: {
    method: "GET"
    path: "/api/password-resets/{token}"
    auth: "anyone"
    query: never
    body: never
    reply: { 200: PasswordResetInfo }
    errors: "invalid_request" | "not_found" | "reset_expired" | "reset_used" | "internal"
  }
  /**
   * Consumes a password-reset link, sets a new password, ends all existing sessions (4401), and starts a fresh session.
   */
  password_reset_complete: {
    method: "POST"
    path: "/api/password-resets/{token}"
    auth: "anyone"
    query: never
    body: CompletePasswordReset
    reply: { 200: User }
    errors: "invalid_request" | "invalid_field" | "cross_origin" | "not_found" | "reset_expired" | "reset_used" | "payload_too_large" | "internal" | "busy"
  }
  /**
   * The projects the caller is a member of, most recently changed first.
   */
  projects_list: {
    method: "GET"
    path: "/api/projects"
    auth: "session"
    query: never
    body: never
    reply: { 200: Array<Project> }
    errors: "not_signed_in" | "internal"
  }
  /**
   * Makes a project with the caller as its owner.
   */
  project_create: {
    method: "POST"
    path: "/api/projects"
    auth: "session"
    query: never
    body: NewProject
    reply: { 201: Project }
    errors: "invalid_request" | "invalid_field" | "not_signed_in" | "cross_origin" | "forbidden" | "payload_too_large" | "project_full" | "internal" | "storage_full"
  }
  /**
   * Imports a project archive (`.zip`) into a new project owned by the caller.
   */
  project_import: {
    method: "POST"
    path: "/api/projects/import"
    auth: "session"
    query: ImportProjectQuery
    body: Blob | ArrayBuffer | Uint8Array
    reply: { 201: Project }
    errors: "invalid_request" | "invalid_field" | "not_signed_in" | "cross_origin" | "payload_too_large" | "project_full" | "internal" | "storage_full"
  }
  /**
   * Deletes a project and closes its sync sockets with 4004.
   */
  project_delete: {
    method: "DELETE"
    path: "/api/projects/{project}"
    auth: "owner"
    query: never
    body: never
    reply: { 204: void }
    errors: "invalid_request" | "not_signed_in" | "cross_origin" | "forbidden" | "not_found" | "internal"
  }
  /**
   * One project.
   */
  project_get: {
    method: "GET"
    path: "/api/projects/{project}"
    auth: "member"
    query: never
    body: never
    reply: { 200: Project }
    errors: "invalid_request" | "not_signed_in" | "not_found" | "internal"
  }
  /**
   * Updates a project's name, entrypoint, and/or linked disk path.
   */
  project_update: {
    method: "PATCH"
    path: "/api/projects/{project}"
    auth: "owner"
    query: never
    body: ProjectChange
    reply: { 200: Project }
    errors: "invalid_request" | "invalid_field" | "not_signed_in" | "cross_origin" | "forbidden" | "not_found" | "payload_too_large" | "internal"
  }
  /**
   * Downloads the project as a `.zip` archive.
   */
  project_archive: {
    method: "GET"
    path: "/api/projects/{project}/archive.zip"
    auth: "member"
    query: ArchiveQuery
    body: never
    reply: { 200: Blob }
    errors: "invalid_request" | "not_signed_in" | "not_found" | "internal"
  }
  /**
   * Stores the body as an asset of the project and adds a file entry for it at `path`.
   */
  asset_upload: {
    method: "POST"
    path: "/api/projects/{project}/assets"
    auth: "editor"
    query: AssetQuery
    body: Blob | ArrayBuffer | Uint8Array
    reply: { 201: AssetAdded }
    errors: "invalid_request" | "invalid_field" | "not_signed_in" | "cross_origin" | "forbidden" | "not_found" | "payload_too_large" | "project_full" | "internal" | "try_again" | "storage_full"
  }
  /**
   * The bytes of an asset the project holds. Takes one byte range (`Range: bytes=a-b`) and answers 206.
   */
  asset_get: {
    method: "GET"
    path: "/api/projects/{project}/assets/{hash}"
    auth: "member"
    query: never
    body: never
    reply: { 200: Blob; 206: Blob }
    errors: "invalid_request" | "not_signed_in" | "not_found" | "range_not_satisfiable" | "internal"
  }
  /**
   * Saved checkpoints of the project, newest first.
   */
  checkpoints_list: {
    method: "GET"
    path: "/api/projects/{project}/checkpoints"
    auth: "member"
    query: never
    body: never
    reply: { 200: Array<Checkpoint> }
    errors: "invalid_request" | "not_signed_in" | "not_found" | "internal"
  }
  /**
   * Saves a named manual checkpoint at the project's current version.
   */
  checkpoint_create: {
    method: "POST"
    path: "/api/projects/{project}/checkpoints"
    auth: "editor"
    query: never
    body: NewCheckpoint
    reply: { 201: Checkpoint }
    errors: "invalid_request" | "invalid_field" | "not_signed_in" | "cross_origin" | "forbidden" | "not_found" | "project_replaced" | "payload_too_large" | "internal" | "storage_full"
  }
  /**
   * The project's files at a checkpoint and how each file differs from the current state.
   */
  checkpoint_get: {
    method: "GET"
    path: "/api/projects/{project}/checkpoints/{checkpoint}"
    auth: "member"
    query: never
    body: never
    reply: { 200: CheckpointDetail }
    errors: "invalid_request" | "not_signed_in" | "not_found" | "internal"
  }
  /**
   * Saves a safety checkpoint and restores the project to the chosen checkpoint.
   */
  checkpoint_restore: {
    method: "POST"
    path: "/api/projects/{project}/checkpoints/{checkpoint}/restore"
    auth: "editor"
    query: never
    body: never
    reply: { 200: CheckpointRestoreResult }
    errors: "invalid_request" | "not_signed_in" | "cross_origin" | "forbidden" | "not_found" | "project_replaced" | "project_full" | "internal" | "try_again" | "storage_full"
  }
  /**
   * Creates a safety checkpoint and reconciles selected disk changes into the live Loro document.
   */
  disk_reconcile: {
    method: "POST"
    path: "/api/projects/{project}/disk/reconcile"
    auth: "editor"
    query: never
    body: DiskReconcileRequest
    reply: { 200: DiskReconcileResult }
    errors: "invalid_request" | "invalid_field" | "not_signed_in" | "cross_origin" | "forbidden" | "not_found" | "payload_too_large" | "project_full" | "internal" | "try_again" | "storage_full"
  }
  /**
   * Compares live Loro files against the project's workspace directory on disk.
   */
  disk_status: {
    method: "GET"
    path: "/api/projects/{project}/disk/status"
    auth: "member"
    query: never
    body: never
    reply: { 200: DiskStatus }
    errors: "invalid_request" | "not_signed_in" | "not_found" | "internal"
  }
  /**
   * Typesets the project using its configured entrypoint and answers the PDF.
   */
  export: {
    method: "GET"
    path: "/api/projects/{project}/export.pdf"
    auth: "member"
    query: ExportQuery
    body: never
    reply: { 200: Blob }
    errors: "invalid_request" | "not_signed_in" | "not_found" | "compile_failed" | "export_out_of_memory" | "export_out_of_time" | "internal" | "export_busy" | "exports_off" | "stopping"
  }
  /**
   * Every file of the project as the server holds it now, sorted by path.
   */
  files: {
    method: "GET"
    path: "/api/projects/{project}/files"
    auth: "member"
    query: never
    body: never
    reply: { 200: Array<FileEntry> }
    errors: "invalid_request" | "not_signed_in" | "not_found" | "internal"
  }
  /**
   * Disconnects the project from GitHub and removes its isolated local Git clone.
   */
  git_disconnect: {
    method: "DELETE"
    path: "/api/projects/{project}/git"
    auth: "owner"
    query: never
    body: never
    reply: { 204: void }
    errors: "invalid_request" | "not_signed_in" | "cross_origin" | "forbidden" | "not_found" | "internal"
  }
  /**
   * GitHub repository connection details and local working-tree sync status.
   */
  git_status: {
    method: "GET"
    path: "/api/projects/{project}/git"
    auth: "member"
    query: never
    body: never
    reply: { 200: GitStatus }
    errors: "invalid_request" | "not_signed_in" | "not_found" | "internal"
  }
  /**
   * Connects a project to a GitHub repository and clones the selected branch.
   */
  git_connect: {
    method: "POST"
    path: "/api/projects/{project}/git"
    auth: "owner"
    query: never
    body: GitConnectRequest
    reply: { 200: GitStatus }
    errors: "invalid_request" | "invalid_field" | "not_signed_in" | "cross_origin" | "forbidden" | "not_found" | "payload_too_large" | "internal" | "git_failed" | "storage_full"
  }
  /**
   * Fetches the connected Git branch and merges non-conflicting remote changes into Nisaba, or returns conflicts for resolution.
   */
  git_pull: {
    method: "POST"
    path: "/api/projects/{project}/git/pull"
    auth: "editor"
    query: never
    body: never
    reply: { 200: GitPullResult }
    errors: "invalid_request" | "not_signed_in" | "cross_origin" | "forbidden" | "not_found" | "project_replaced" | "project_full" | "internal" | "git_failed" | "try_again" | "storage_full"
  }
  /**
   * Commits current Nisaba files to the isolated clone and pushes them to the connected Git branch.
   */
  git_push: {
    method: "POST"
    path: "/api/projects/{project}/git/push"
    auth: "editor"
    query: never
    body: GitPushRequest
    reply: { 200: GitPushResult }
    errors: "invalid_request" | "invalid_field" | "not_signed_in" | "cross_origin" | "forbidden" | "not_found" | "git_behind" | "payload_too_large" | "internal" | "git_failed"
  }
  /**
   * Creates a safety checkpoint and applies per-file Git conflict resolutions.
   */
  git_reconcile: {
    method: "POST"
    path: "/api/projects/{project}/git/reconcile"
    auth: "editor"
    query: never
    body: DiskReconcileRequest
    reply: { 200: DiskReconcileResult }
    errors: "invalid_request" | "invalid_field" | "not_signed_in" | "cross_origin" | "forbidden" | "not_found" | "project_replaced" | "payload_too_large" | "project_full" | "internal" | "try_again" | "storage_full"
  }
  /**
   * Checks a new access token with the connected repository and saves it in place of the old one.
   */
  git_token_update: {
    method: "PUT"
    path: "/api/projects/{project}/git/token"
    auth: "owner"
    query: never
    body: GitTokenRequest
    reply: { 200: GitStatus }
    errors: "invalid_request" | "invalid_field" | "not_signed_in" | "cross_origin" | "forbidden" | "not_found" | "payload_too_large" | "internal" | "git_failed" | "storage_full"
  }
  /**
   * Replaces an existing project's document from a `.zip` archive after saving a pre-import checkpoint.
   */
  project_replace_import: {
    method: "POST"
    path: "/api/projects/{project}/import"
    auth: "owner"
    query: never
    body: Blob | ArrayBuffer | Uint8Array
    reply: { 200: Project }
    errors: "invalid_request" | "not_signed_in" | "cross_origin" | "forbidden" | "not_found" | "payload_too_large" | "project_full" | "internal" | "storage_full"
  }
  /**
   * Lists active and recent invitations for the project without tokens or hashes.
   */
  invitations_list: {
    method: "GET"
    path: "/api/projects/{project}/invitations"
    auth: "owner"
    query: never
    body: never
    reply: { 200: Array<Invitation> }
    errors: "invalid_request" | "not_signed_in" | "forbidden" | "not_found" | "internal"
  }
  /**
   * Creates a single-use invitation link for a role, valid for seven days.
   */
  invitation_create: {
    method: "POST"
    path: "/api/projects/{project}/invitations"
    auth: "owner"
    query: never
    body: NewInvitation
    reply: { 201: CreatedInvitation }
    errors: "invalid_request" | "not_signed_in" | "cross_origin" | "forbidden" | "not_found" | "payload_too_large" | "internal"
  }
  /**
   * Revokes an unused invitation for the project.
   */
  invitation_revoke: {
    method: "DELETE"
    path: "/api/projects/{project}/invitations/{invitation}"
    auth: "owner"
    query: never
    body: never
    reply: { 204: void }
    errors: "invalid_request" | "not_signed_in" | "cross_origin" | "forbidden" | "not_found" | "invitation_used" | "internal"
  }
  /**
   * Members, active share-link guests, and the agents that have been in a project.
   */
  members_list: {
    method: "GET"
    path: "/api/projects/{project}/members"
    auth: "member"
    query: never
    body: never
    reply: { 200: Array<Member> }
    errors: "invalid_request" | "not_signed_in" | "not_found" | "internal"
  }
  /**
   * Adds the account with this email to the project.
   */
  member_add: {
    method: "POST"
    path: "/api/projects/{project}/members"
    auth: "owner"
    query: never
    body: NewMember
    reply: { 201: Member }
    errors: "invalid_request" | "invalid_field" | "not_signed_in" | "cross_origin" | "forbidden" | "not_found" | "already_member" | "payload_too_large" | "internal"
  }
  /**
   * Removes a member from a project and closes their sync sockets with 4004.
   */
  member_remove: {
    method: "DELETE"
    path: "/api/projects/{project}/members/{user}"
    auth: "member"
    query: never
    body: never
    reply: { 204: void }
    errors: "invalid_request" | "not_signed_in" | "cross_origin" | "forbidden" | "not_found" | "last_owner" | "internal"
  }
  /**
   * Changes a member's role.
   */
  member_update: {
    method: "PATCH"
    path: "/api/projects/{project}/members/{user}"
    auth: "owner"
    query: never
    body: RoleChange
    reply: { 200: Member }
    errors: "invalid_request" | "not_signed_in" | "cross_origin" | "forbidden" | "not_found" | "last_owner" | "payload_too_large" | "internal"
  }
  /**
   * Lists active revocable share links for the project with guest counts.
   */
  share_links_list: {
    method: "GET"
    path: "/api/projects/{project}/share-links"
    auth: "owner"
    query: never
    body: never
    reply: { 200: Array<ShareLink> }
    errors: "invalid_request" | "not_signed_in" | "forbidden" | "not_found" | "internal"
  }
  /**
   * Creates a new revocable share link for the project.
   */
  share_link_create: {
    method: "POST"
    path: "/api/projects/{project}/share-links"
    auth: "owner"
    query: never
    body: NewShareLink
    reply: { 201: ShareLink }
    errors: "invalid_request" | "invalid_field" | "not_signed_in" | "cross_origin" | "forbidden" | "not_found" | "payload_too_large" | "internal"
  }
  /**
   * Revokes a share link, removes its guest sessions, and closes guest sync sockets with 4004.
   */
  share_link_revoke: {
    method: "DELETE"
    path: "/api/projects/{project}/share-links/{link}"
    auth: "owner"
    query: never
    body: never
    reply: { 204: void }
    errors: "invalid_request" | "not_signed_in" | "cross_origin" | "forbidden" | "not_found" | "internal"
  }
  /**
   * The signed-in person, active guest session, and whether first-run setup is needed.
   */
  session: {
    method: "GET"
    path: "/api/session"
    auth: "anyone"
    query: never
    body: never
    reply: { 200: Session }
    errors: "internal"
  }
  /**
   * First-run setup: makes the first account, the administrator, and signs it in.
   */
  setup: {
    method: "POST"
    path: "/api/setup"
    auth: "anyone"
    query: never
    body: SetupRequest
    reply: { 201: User }
    errors: "invalid_request" | "invalid_field" | "cross_origin" | "wrong_setup_code" | "setup_done" | "payload_too_large" | "internal" | "busy"
  }
  /**
   * Public info for an active share link, or 404 if unknown or revoked.
   */
  share_link_get: {
    method: "GET"
    path: "/api/share/{token}"
    auth: "anyone"
    query: never
    body: never
    reply: { 200: ShareLinkPublicInfo }
    errors: "invalid_request" | "not_found" | "internal"
  }
  /**
   * Joins a project via an active share link as a named guest session.
   */
  share_link_join: {
    method: "POST"
    path: "/api/share/{token}/join"
    auth: "anyone"
    query: never
    body: JoinShareRequest
    reply: { 200: JoinedShare }
    errors: "invalid_request" | "invalid_field" | "cross_origin" | "not_found" | "payload_too_large" | "internal"
  }
  /**
   * The catalogue of every font the server holds.
   */
  fonts: {
    method: "GET"
    path: "/fonts/fonts.json"
    auth: "anyone"
    query: never
    body: never
    reply: { 200: Array<FontCatalogueEntry> }
    errors: "internal"
  }
  /**
   * One font file of the catalogue, named by its hash; cached for a year.
   */
  font_file: {
    method: "GET"
    path: "/fonts/{file}"
    auth: "anyone"
    query: never
    body: never
    reply: { 200: Blob }
    errors: "invalid_request" | "not_found" | "internal"
  }
  /**
   * A Typst package as `.tar.gz`; `archive` is `{version}.tar.gz`.
   */
  package: {
    method: "GET"
    path: "/packages/{namespace}/{name}/{archive}"
    auth: "session"
    query: never
    body: never
    reply: { 200: Blob }
    errors: "invalid_request" | "not_signed_in" | "not_found" | "internal" | "package_unavailable"
  }
  /**
   * The sync socket (`x-nisaba-sync`).
   */
  sync: {
    method: "GET"
    path: "/sync/{project}"
    auth: "anyone"
    query: SyncQuery
    body: never
    reply: { 101: void }
    errors: "invalid_request" | "cross_origin" | "internal"
  }
  /**
   * The socket of the agent panel, which talks to the Pi that the person runs and connects at `/mcp/pi`. Its messages are JSON text, described in `http/panel.rs`.
   */
  agent_panel: {
    method: "GET"
    path: "/sync/{project}/pi"
    auth: "anyone"
    query: never
    body: never
    reply: { 101: void }
    errors: "invalid_request" | "cross_origin" | "internal"
  }
}

/** Method and path of every route. */
export const ROUTES = {
  web_client: { method: "GET", path: "/" },
  account_update: { method: "PATCH", path: "/api/account" },
  password_change: { method: "POST", path: "/api/account/password" },
  admin_fonts_list: { method: "GET", path: "/api/admin/fonts" },
  admin_packages_list: { method: "GET", path: "/api/admin/packages" },
  admin_package_add: { method: "POST", path: "/api/admin/packages" },
  admin_package_delete: { method: "DELETE", path: "/api/admin/packages/{namespace}/{name}/{version}" },
  users_list: { method: "GET", path: "/api/admin/users" },
  user_create: { method: "POST", path: "/api/admin/users" },
  user_delete: { method: "DELETE", path: "/api/admin/users/{user}" },
  user_reset_link: { method: "POST", path: "/api/admin/users/{user}/reset-link" },
  agents_list: { method: "GET", path: "/api/agents" },
  agent_create: { method: "POST", path: "/api/agents" },
  agent_revoke: { method: "DELETE", path: "/api/agents/{agent}" },
  health: { method: "GET", path: "/api/health" },
  invitation_get: { method: "GET", path: "/api/invitations/{token}" },
  invitation_accept: { method: "POST", path: "/api/invitations/{token}/accept" },
  login: { method: "POST", path: "/api/login" },
  logout: { method: "POST", path: "/api/logout" },
  logout_everywhere: { method: "POST", path: "/api/logout-everywhere" },
  password_reset_get: { method: "GET", path: "/api/password-resets/{token}" },
  password_reset_complete: { method: "POST", path: "/api/password-resets/{token}" },
  projects_list: { method: "GET", path: "/api/projects" },
  project_create: { method: "POST", path: "/api/projects" },
  project_import: { method: "POST", path: "/api/projects/import" },
  project_delete: { method: "DELETE", path: "/api/projects/{project}" },
  project_get: { method: "GET", path: "/api/projects/{project}" },
  project_update: { method: "PATCH", path: "/api/projects/{project}" },
  project_archive: { method: "GET", path: "/api/projects/{project}/archive.zip" },
  asset_upload: { method: "POST", path: "/api/projects/{project}/assets" },
  asset_get: { method: "GET", path: "/api/projects/{project}/assets/{hash}" },
  checkpoints_list: { method: "GET", path: "/api/projects/{project}/checkpoints" },
  checkpoint_create: { method: "POST", path: "/api/projects/{project}/checkpoints" },
  checkpoint_get: { method: "GET", path: "/api/projects/{project}/checkpoints/{checkpoint}" },
  checkpoint_restore: { method: "POST", path: "/api/projects/{project}/checkpoints/{checkpoint}/restore" },
  disk_reconcile: { method: "POST", path: "/api/projects/{project}/disk/reconcile" },
  disk_status: { method: "GET", path: "/api/projects/{project}/disk/status" },
  export: { method: "GET", path: "/api/projects/{project}/export.pdf" },
  files: { method: "GET", path: "/api/projects/{project}/files" },
  git_disconnect: { method: "DELETE", path: "/api/projects/{project}/git" },
  git_status: { method: "GET", path: "/api/projects/{project}/git" },
  git_connect: { method: "POST", path: "/api/projects/{project}/git" },
  git_pull: { method: "POST", path: "/api/projects/{project}/git/pull" },
  git_push: { method: "POST", path: "/api/projects/{project}/git/push" },
  git_reconcile: { method: "POST", path: "/api/projects/{project}/git/reconcile" },
  git_token_update: { method: "PUT", path: "/api/projects/{project}/git/token" },
  project_replace_import: { method: "POST", path: "/api/projects/{project}/import" },
  invitations_list: { method: "GET", path: "/api/projects/{project}/invitations" },
  invitation_create: { method: "POST", path: "/api/projects/{project}/invitations" },
  invitation_revoke: { method: "DELETE", path: "/api/projects/{project}/invitations/{invitation}" },
  members_list: { method: "GET", path: "/api/projects/{project}/members" },
  member_add: { method: "POST", path: "/api/projects/{project}/members" },
  member_remove: { method: "DELETE", path: "/api/projects/{project}/members/{user}" },
  member_update: { method: "PATCH", path: "/api/projects/{project}/members/{user}" },
  share_links_list: { method: "GET", path: "/api/projects/{project}/share-links" },
  share_link_create: { method: "POST", path: "/api/projects/{project}/share-links" },
  share_link_revoke: { method: "DELETE", path: "/api/projects/{project}/share-links/{link}" },
  session: { method: "GET", path: "/api/session" },
  setup: { method: "POST", path: "/api/setup" },
  share_link_get: { method: "GET", path: "/api/share/{token}" },
  share_link_join: { method: "POST", path: "/api/share/{token}/join" },
  fonts: { method: "GET", path: "/fonts/fonts.json" },
  font_file: { method: "GET", path: "/fonts/{file}" },
  package: { method: "GET", path: "/packages/{namespace}/{name}/{archive}" },
  sync: { method: "GET", path: "/sync/{project}" },
  agent_panel: { method: "GET", path: "/sync/{project}/pi" },
} as const satisfies { [K in keyof Routes]: { method: Routes[K]["method"]; path: Routes[K]["path"] } }
