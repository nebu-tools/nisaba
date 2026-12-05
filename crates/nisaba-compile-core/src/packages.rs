//! Unpacking and validating Typst `.tar.gz` package archives.
//!
//! Shared by the server package cache and the browser WASM compiler so both
//! enforce identical size, file-count, path-safety, and manifest rules.

use std::io::Read as _;
use std::path::{Component, Path};

/// The largest compressed package archive accepted (16 MiB).
pub const PACKAGE_MAX: usize = 16 << 20;
/// The most bytes a package archive may unpack to (64 MiB).
pub const PACKAGE_UNPACKED_MAX: u64 = 64 << 20;
/// The most files a package archive may hold.
pub const PACKAGE_FILES_MAX: usize = 4096;

/// Wraps a decompressed stream so no tar metadata (GNU long-name/long-link,
/// PAX extended headers) or skipped entries can allocate past `remaining` bytes.
struct BudgetReader<R> {
    inner: R,
    remaining: u64,
}

impl<R: std::io::Read> std::io::Read for BudgetReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        let max = usize::try_from(self.remaining.saturating_add(1)).unwrap_or(usize::MAX);
        let limit = buf.len().min(max);
        let n = self.inner.read(&mut buf[..limit])?;
        if (n as u64) > self.remaining {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!("it unpacks to more than {} MiB", PACKAGE_UNPACKED_MAX >> 20),
            ));
        }
        self.remaining -= n as u64;
        Ok(n)
    }
}

/// Unpacks a `.tar.gz` Typst package archive into `(relative_path, bytes)` pairs.
///
/// Refuses archives that exceed [`PACKAGE_MAX`] compressed bytes, unpack to
/// more than [`PACKAGE_UNPACKED_MAX`] bytes (including tar headers and
/// GNU/PAX metadata) or [`PACKAGE_FILES_MAX`] files, contain absolute paths,
/// `..` traversal, or symlinks/hardlinks escaping the package root, or lack a
/// top-level `typst.toml`.
pub fn unpack(bytes: &[u8]) -> Result<Vec<(String, Vec<u8>)>, String> {
    if bytes.len() > PACKAGE_MAX {
        return Err(format!("it is larger than {} MiB", PACKAGE_MAX >> 20));
    }
    let reader = BudgetReader {
        inner: flate2::read::GzDecoder::new(bytes),
        remaining: PACKAGE_UNPACKED_MAX,
    };
    let mut archive = tar::Archive::new(reader);
    let mut files = Vec::new();
    let mut total = 0u64;
    for entry in archive.entries().map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let entry_type = entry.header().entry_type();
        if entry_type.is_symlink() || entry_type.is_hard_link() {
            let path = entry.path().map_err(|e| e.to_string())?;
            let base_parts = clean_relative_path(&path)?;
            if let Some(target) = entry.link_name().map_err(|e| e.to_string())? {
                check_link_target(&path, &base_parts, &target)?;
            }
            continue;
        }
        if !entry_type.is_file() {
            continue;
        }
        if files.len() >= PACKAGE_FILES_MAX {
            return Err(format!("it holds more than {PACKAGE_FILES_MAX} files"));
        }
        let path = entry.path().map_err(|e| e.to_string())?;
        let parts = clean_relative_path(&path)?;
        if parts.is_empty() {
            continue;
        }
        let mut data = Vec::new();
        let left = PACKAGE_UNPACKED_MAX - total;
        entry
            .take(left + 1)
            .read_to_end(&mut data)
            .map_err(|e| e.to_string())?;
        total += data.len() as u64;
        if total > PACKAGE_UNPACKED_MAX {
            return Err(format!(
                "it unpacks to more than {} MiB",
                PACKAGE_UNPACKED_MAX >> 20
            ));
        }
        files.push((parts.join("/"), data));
    }
    if !files.iter().any(|(p, _)| p == "typst.toml") {
        return Err("it has no typst.toml".into());
    }
    Ok(files)
}

fn clean_relative_path(path: &Path) -> Result<Vec<String>, String> {
    let mut parts = Vec::new();
    for component in path.components() {
        match component {
            Component::Normal(p) => parts.push(p.to_string_lossy().into_owned()),
            Component::CurDir => {}
            _ => return Err(format!("{} leaves the package", path.display())),
        }
    }
    Ok(parts)
}

fn check_link_target(path: &Path, base_parts: &[String], target: &Path) -> Result<(), String> {
    let mut depth = base_parts.len().saturating_sub(1);
    for component in target.components() {
        match component {
            Component::CurDir => {}
            Component::Normal(_) => depth += 1,
            Component::ParentDir => {
                if depth == 0 {
                    return Err(format!("symlink {} leaves the package", path.display()));
                }
                depth -= 1;
            }
            Component::RootDir | Component::Prefix(_) => {
                return Err(format!("symlink {} leaves the package", path.display()));
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::io::Write as _;

    use super::*;

    fn make_archive(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut tar = tar::Builder::new(Vec::new());
        for (path, data) in files {
            let mut header = tar::Header::new_gnu();
            header.set_size(data.len() as u64);
            header.set_mode(0o644);
            header.set_cksum();
            tar.append_data(&mut header, path, *data).unwrap();
        }
        let tar = tar.into_inner().unwrap();
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        gz.write_all(&tar).unwrap();
        gz.finish().unwrap()
    }

    #[test]
    fn valid_package_unpacks() {
        let bytes = make_archive(&[
            ("typst.toml", b"[package]\nname = \"a\"\n"),
            ("./src/lib.typ", b"#let x = 1"),
        ]);
        let files = unpack(&bytes).unwrap();
        assert_eq!(files.len(), 2);
        assert_eq!(files[0].0, "typst.toml");
        assert_eq!(files[1].0, "src/lib.typ");
    }

    #[test]
    fn rejects_missing_manifest_and_invalid_gzip() {
        let err = unpack(&make_archive(&[("lib.typ", b"")])).unwrap_err();
        assert!(err.contains("typst.toml"), "{err}");
        assert!(unpack(b"not gzip").is_err());
    }

    #[test]
    fn rejects_compressed_size_over_limit() {
        let big = vec![0u8; PACKAGE_MAX + 1];
        let err = unpack(&big).unwrap_err();
        assert!(err.contains("16 MiB"), "{err}");
    }

    #[test]
    fn rejects_parent_traversal_and_absolute_paths() {
        for bad_name in [b"../escape".as_slice(), b"/etc/passwd".as_slice()] {
            let mut header = tar::Header::new_gnu();
            header.set_size(1);
            header.set_mode(0o644);
            {
                let name = &mut header.as_gnu_mut().unwrap().name;
                name[..bad_name.len()].copy_from_slice(bad_name);
            }
            header.set_cksum();
            let mut tar = tar::Builder::new(Vec::new());
            tar.append(&header, &b"x"[..]).unwrap();
            let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
            gz.write_all(&tar.into_inner().unwrap()).unwrap();
            let err = unpack(&gz.finish().unwrap()).unwrap_err();
            assert!(err.contains("leaves the package"), "{err}");
        }
    }

    #[test]
    fn rejects_escaping_symlink_and_allows_internal_symlink() {
        let build_with_symlink = |link_path: &str, target: &str| {
            let mut tar = tar::Builder::new(Vec::new());
            let mut manifest = tar::Header::new_gnu();
            manifest.set_size(9);
            manifest.set_mode(0o644);
            manifest.set_cksum();
            tar.append_data(&mut manifest, "typst.toml", &b"[package]"[..])
                .unwrap();

            let mut link = tar::Header::new_gnu();
            link.set_entry_type(tar::EntryType::Symlink);
            link.set_size(0);
            link.set_mode(0o777);
            tar.append_link(&mut link, link_path, target).unwrap();

            let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
            gz.write_all(&tar.into_inner().unwrap()).unwrap();
            gz.finish().unwrap()
        };

        let escaped = build_with_symlink("sub/bad", "../../secret");
        let err = unpack(&escaped).unwrap_err();
        assert!(err.contains("leaves the package"), "{err}");

        let abs = build_with_symlink("sub/abs", "/etc/passwd");
        let err = unpack(&abs).unwrap_err();
        assert!(err.contains("leaves the package"), "{err}");

        let safe = build_with_symlink("sub/ok", "../typst.toml");
        let files = unpack(&safe).unwrap();
        assert_eq!(files.len(), 1);
    }

    #[test]
    fn rejects_too_many_files_and_too_large_unpacked() {
        let names: Vec<String> = (0..PACKAGE_FILES_MAX)
            .map(|i| format!("f{i}.typ"))
            .collect();
        let mut files: Vec<(&str, &[u8])> = vec![("typst.toml", b"")];
        files.extend(names.iter().map(|n| (n.as_str(), &b""[..])));
        let err = unpack(&make_archive(&files)).unwrap_err();
        assert!(err.contains("more than 4096 files"), "{err}");

        let big = vec![b'a'; usize::try_from(PACKAGE_UNPACKED_MAX).unwrap() + 1];
        let err = unpack(&make_archive(&[("typst.toml", b""), ("big.txt", &big)])).unwrap_err();
        assert!(err.contains("64 MiB"), "{err}");
    }

    #[test]
    fn rejects_oversized_gnu_long_link_and_pax_metadata() {
        // GNU long-link metadata (`K`) exceeding 64 MiB must fail before the
        // tar parser reads it all into memory.
        let oversized_len = usize::try_from(PACKAGE_UNPACKED_MAX).unwrap() + (1 << 20);
        let mut tar = tar::Builder::new(Vec::new());
        let mut gnu_meta = tar::Header::new_gnu();
        gnu_meta.set_entry_type(tar::EntryType::GNULongLink);
        gnu_meta.set_size(oversized_len as u64);
        gnu_meta.set_mode(0o644);
        gnu_meta.set_cksum();
        tar.append(&gnu_meta, std::io::repeat(b'a').take(oversized_len as u64))
            .unwrap();
        let mut manifest = tar::Header::new_gnu();
        manifest.set_size(9);
        manifest.set_mode(0o644);
        manifest.set_cksum();
        tar.append_data(&mut manifest, "typst.toml", &b"[package]"[..])
            .unwrap();
        let raw_tar = tar.into_inner().unwrap();
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        gz.write_all(&raw_tar).unwrap();
        let compressed = gz.finish().unwrap();
        assert!(compressed.len() < PACKAGE_MAX);
        let err = unpack(&compressed).unwrap_err();
        assert!(err.contains("64 MiB"), "{err}");

        // PAX extended header (`x`) exceeding 64 MiB must also fail under the
        // decompressed stream budget.
        let mut pax_tar = tar::Builder::new(Vec::new());
        let mut pax_hdr = tar::Header::new_ustar();
        pax_hdr.set_entry_type(tar::EntryType::XHeader);
        pax_hdr.set_size(oversized_len as u64);
        pax_hdr.set_mode(0o644);
        pax_hdr.set_cksum();
        pax_tar
            .append(&pax_hdr, std::io::repeat(b'b').take(oversized_len as u64))
            .unwrap();
        let mut gz_pax = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        gz_pax.write_all(&pax_tar.into_inner().unwrap()).unwrap();
        let compressed_pax = gz_pax.finish().unwrap();
        assert!(compressed_pax.len() < PACKAGE_MAX);
        let err_pax = unpack(&compressed_pax).unwrap_err();
        assert!(err_pax.contains("64 MiB"), "{err_pax}");
    }
}
