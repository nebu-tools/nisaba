//! Encryption of the secrets the server has to read back: Git access tokens,
//! and the share link tokens an owner can copy again.
//!
//! The key is a file outside the database, so a copy of the database (a
//! backup above all) does not hold usable secrets. Every sealed value is
//! bound to the place it belongs to, so a value moved to another row does
//! not open there.

use std::path::{Path, PathBuf};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD_NO_PAD;
use chacha20poly1305::aead::{Aead as _, KeyInit as _, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};

use super::{StoreError, StoreResult, hex};

const KEY_BYTES: usize = 32;
const NONCE_BYTES: usize = 24;
const VERSION: &str = "v1.";

/// Where the key is when no setting names a file.
#[must_use]
pub fn default_key_file(data: &Path) -> PathBuf {
    data.join("secret.key")
}

/// What a sealed value belongs to.
#[derive(Clone, Copy)]
pub(super) enum Place<'a> {
    /// The token of a project's repository. It opens only for that address,
    /// so a changed address never receives the token of another host.
    Git {
        project: &'a str,
        repo_url: &'a str,
    },
    ShareLink {
        id: &'a str,
    },
}

impl Place<'_> {
    fn bytes(self) -> Vec<u8> {
        match self {
            Self::Git { project, repo_url } => format!("git\0{project}\0{repo_url}"),
            Self::ShareLink { id } => format!("share-link\0{id}"),
        }
        .into_bytes()
    }
}

pub(super) struct Vault {
    cipher: XChaCha20Poly1305,
}

impl Vault {
    /// Reads the key in `key_file`, or the data directory's own key, which is
    /// made when it is missing. A missing `key_file` is an error: a new key
    /// in its place would hide that a volume is not mounted.
    pub(super) fn load(data: &Path, key_file: Option<&Path>) -> StoreResult<Self> {
        let key = if let Some(path) = key_file {
            read_key(path)?
                .ok_or_else(|| {
                    StoreError::Other(format!(
                        "the secret key file {} does not exist; make one with `openssl rand -hex 32`, or move {} there",
                        path.display(),
                        default_key_file(data).display()
                    ))
                })?
        } else {
            let path = default_key_file(data);
            match read_key(&path)? {
                Some(key) => key,
                None => make_key(&path)?,
            }
        };
        Ok(Self {
            cipher: XChaCha20Poly1305::new(&key.into()),
        })
    }

    pub(super) fn seal(&self, place: Place<'_>, secret: &str) -> StoreResult<String> {
        let nonce: [u8; NONCE_BYTES] = rand::random();
        let sealed = self
            .cipher
            .encrypt(
                &XNonce::from(nonce),
                Payload {
                    msg: secret.as_bytes(),
                    aad: &place.bytes(),
                },
            )
            .map_err(|_| StoreError::Other("cannot encrypt a secret".into()))?;
        let mut out = nonce.to_vec();
        out.extend(sealed);
        Ok(format!("{VERSION}{}", STANDARD_NO_PAD.encode(out)))
    }

    /// The secret, or `None` when it was sealed with another key or for
    /// another place.
    pub(super) fn open(&self, place: Place<'_>, sealed: &str) -> Option<String> {
        let raw = STANDARD_NO_PAD.decode(sealed.strip_prefix(VERSION)?).ok()?;
        let (nonce, msg) = raw.split_at_checked(NONCE_BYTES)?;
        let nonce: [u8; NONCE_BYTES] = nonce.try_into().ok()?;
        let plain = self
            .cipher
            .decrypt(
                &XNonce::from(nonce),
                Payload {
                    msg,
                    aad: &place.bytes(),
                },
            )
            .ok()?;
        String::from_utf8(plain).ok()
    }
}

fn read_key(path: &Path) -> StoreResult<Option<[u8; KEY_BYTES]>> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => {
            return Err(StoreError::Other(format!(
                "cannot read the secret key file {}: {e}",
                path.display()
            )));
        }
    };
    parse_key(text.trim()).map(Some).ok_or_else(|| {
        StoreError::Other(format!(
            "the secret key file {} must hold 64 hexadecimal digits, as `openssl rand -hex 32` prints",
            path.display()
        ))
    })
}

fn parse_key(text: &str) -> Option<[u8; KEY_BYTES]> {
    if text.len() != KEY_BYTES * 2 || !text.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let mut key = [0; KEY_BYTES];
    for (i, byte) in key.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&text[i * 2..i * 2 + 2], 16).ok()?;
    }
    Some(key)
}

/// Writes a new key that only this user can read. The file appears whole or
/// not at all, and when two processes make one at once, both use the first.
fn make_key(path: &Path) -> StoreResult<[u8; KEY_BYTES]> {
    use std::io::Write as _;
    let key: [u8; KEY_BYTES] = rand::random();
    let tmp = path.with_extension(format!("{:016x}.tmp", rand::random::<u64>()));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    let made = (|| {
        let mut file = options.open(&tmp)?;
        writeln!(file, "{}", hex(&key))?;
        file.sync_all()?;
        match std::fs::hard_link(&tmp, path) {
            Err(e) if e.kind() != std::io::ErrorKind::AlreadyExists && !path.exists() => {
                // A filesystem without hard links.
                std::fs::rename(&tmp, path)?;
            }
            _ => {}
        }
        if let Some(dir) = path.parent() {
            std::fs::File::open(dir)?.sync_all()?;
        }
        Ok::<_, std::io::Error>(())
    })();
    let _ = std::fs::remove_file(&tmp);
    made.map_err(|e| {
        StoreError::Other(format!(
            "cannot write the secret key file {}: {e}",
            path.display()
        ))
    })?;
    read_key(path)?.ok_or_else(|| StoreError::Other("the secret key file disappeared".into()))
}

#[cfg(test)]
mod tests {
    use super::*;

    const HERE: Place<'_> = Place::Git {
        project: "p1",
        repo_url: "https://github.com/o/r",
    };

    #[test]
    fn a_secret_opens_only_with_its_key_and_in_its_place() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::load(dir.path(), None).unwrap();
        let sealed = vault.seal(HERE, "ghp_x").unwrap();
        assert!(!sealed.contains("ghp_x"));
        assert_ne!(sealed, vault.seal(HERE, "ghp_x").unwrap());
        let again = Vault::load(dir.path(), None).unwrap();
        assert_eq!(again.open(HERE, &sealed).as_deref(), Some("ghp_x"));
        for elsewhere in [
            Place::Git {
                project: "p2",
                repo_url: "https://github.com/o/r",
            },
            Place::Git {
                project: "p1",
                repo_url: "https://evil.example/o/r",
            },
            Place::ShareLink { id: "p1" },
        ] {
            assert_eq!(vault.open(elsewhere, &sealed), None);
        }
        let other = tempfile::tempdir().unwrap();
        let stranger = Vault::load(other.path(), None).unwrap();
        assert_eq!(stranger.open(HERE, &sealed), None);
        for damaged in ["", "v1.", "v1.AAAA", "ghp_x", &sealed[..sealed.len() - 2]] {
            assert_eq!(vault.open(HERE, damaged), None, "{damaged}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn only_the_servers_user_can_read_a_new_key() {
        use std::os::unix::fs::PermissionsExt as _;
        let dir = tempfile::tempdir().unwrap();
        Vault::load(dir.path(), None).unwrap();
        let mode = std::fs::metadata(default_key_file(dir.path()))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn a_named_key_file_must_exist_and_hold_a_key() {
        let dir = tempfile::tempdir().unwrap();
        let named = dir.path().join("mounted");
        let why = |r: StoreResult<Vault>| r.err().unwrap().to_string();
        assert!(why(Vault::load(dir.path(), Some(&named))).contains("does not exist"));
        assert!(!named.exists() && !default_key_file(dir.path()).exists());
        std::fs::write(&named, "short").unwrap();
        assert!(why(Vault::load(dir.path(), Some(&named))).contains("64 hexadecimal digits"));
        std::fs::write(&named, format!("{}\n", "Ab".repeat(32))).unwrap();
        assert!(Vault::load(dir.path(), Some(&named)).is_ok());
    }
}
