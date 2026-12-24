//! Every fixed limit of the server, in one place. The code enforces these
//! values, the API description lists them (`x-nisaba-limits`), and the tests
//! check them at their edges. Limits an administrator can change are
//! settings ([`crate::config`]).

use std::time::Duration;

/// The largest JSON body of most routes.
pub const MAX_BODY: usize = 64 * 1024;
/// The largest asset upload.
pub const MAX_ASSET: usize = 32 << 20;
/// The largest project import (`POST /api/projects` with files, or archive ZIP).
pub const MAX_IMPORT: usize = 64 << 20;
/// The largest request to the MCP endpoint, which bounds the files an agent
/// can add (base64 takes a third more than the bytes).
pub const MAX_MCP_BODY: usize = 12 << 20;
/// The largest picture an agent is shown.
pub const MAX_MCP_PICTURE: usize = 4 << 20;
/// The largest message from the agent panel in a browser.
pub const MAX_PANEL_FRAME: usize = 256 * 1024;
/// The largest message from a person's Pi, which may be a whole conversation.
pub const MAX_PANEL_STATE: usize = 1 << 20;
/// The longest message, and the longest selection sent with it, in characters.
pub const PANEL_TEXT_MAX: usize = 20_000;
/// The most uncompressed bytes a project archive may unpack to.
pub const ARCHIVE_UNCOMPRESSED_MAX: u64 = 500 << 20;
/// The most entries a project archive may hold.
pub const ARCHIVE_ENTRIES_MAX: usize = 10_000;
/// Maximum compression ratio (uncompressed / compressed) per archive entry.
pub const ARCHIVE_MAX_RATIO: u64 = 100;

/// Sync sockets one account may hold open at once.
pub const SOCKETS_PER_ACCOUNT: usize = 32;

/// Password hashes computed at once. Each takes about 19 MiB and a core.
pub const PASSWORD_WORKERS: usize = 4;
/// Password requests that may wait for a worker.
pub const PASSWORD_QUEUE: usize = 16;
/// The shortest password.
pub const PASSWORD_MIN: usize = 8;
/// The longest password, in bytes. Argon2 takes any length; this keeps a
/// request from making the server hash megabytes.
pub const PASSWORD_MAX: usize = 1024;

/// The longest display name, in characters.
pub const NAME_MAX: usize = 100;
/// The longest guest display name, in characters.
pub const GUEST_NAME_MAX: usize = 60;
/// The longest share link label, in characters.
pub const SHARE_LABEL_MAX: usize = 100;
/// The longest project name, in characters.
pub const PROJECT_NAME_MAX: usize = 200;
/// The longest checkpoint name, in characters.
pub const CHECKPOINT_NAME_MAX: usize = 200;
/// How long editing activity runs before an automatic checkpoint is created.
pub const AUTO_CHECKPOINT_INTERVAL: Duration = Duration::from_secs(30 * 60);
/// Idle debounce before materializing room edits to disk.
pub const MATERIALIZE_DEBOUNCE: Duration = Duration::from_millis(1500);
/// The longest email, in bytes.
pub const EMAIL_MAX: usize = 254;
/// The longest file path in a project, in bytes.
pub const PATH_MAX: usize = 512;

/// A session ends this long after it was last renewed...
pub const SESSION_TTL: Duration = Duration::from_secs(30 * 24 * 3600);
/// ...it is renewed at most this often...
pub const SESSION_RENEW_EVERY: Duration = Duration::from_secs(24 * 3600);
/// ...and never lasts beyond this after sign-in.
pub const SESSION_MAX_AGE: Duration = Duration::from_secs(90 * 24 * 3600);

/// How long an invitation or password-reset link stays valid.
pub const INVITATION_TTL: Duration = Duration::from_secs(7 * 24 * 3600);

/// The largest package archive the server downloads or stores.
pub const PACKAGE_MAX: usize = nisaba_compile_core::packages::PACKAGE_MAX;
/// The most bytes a package may unpack to.
pub const PACKAGE_UNPACKED_MAX: u64 = nisaba_compile_core::packages::PACKAGE_UNPACKED_MAX;
/// The most files a package may hold.
pub const PACKAGE_FILES_MAX: usize = nisaba_compile_core::packages::PACKAGE_FILES_MAX;
/// The most packages one export loads, its imports' imports included.
pub const PACKAGES_PER_EXPORT: usize = 64;
/// How long a package download may take.
pub const PACKAGE_DOWNLOAD: Duration = Duration::from_secs(30);
/// Maximum total size of cached Typst package archives on disk (1 GiB).
pub const PACKAGE_CACHE_MAX: u64 = 1024 << 20;

/// How long a stopping server waits for open requests and sockets.
pub const SHUTDOWN_GRACE: Duration = Duration::from_secs(5);

/// The limits of one project room.
#[must_use]
pub fn room() -> nisaba_sync::Limits {
    nisaba_sync::Limits::default()
}
