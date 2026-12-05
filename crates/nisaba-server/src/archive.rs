//! Project archive export and import (`.zip`, DESIGN.md section 10).
//!
//! Layout:
//! - `nisaba.json`: format version (`1`), project name, entrypoint, export time
//! - `files/...`: every project file at its relative path, plus generated
//!   `files/references.yml` when the project has references and no manual file
//!   at that path
//! - `references.json`: CSL-JSON array of the project's `references` map
//! - `comments.json`: comment threads with line/column positions and messages
//! - `history.loro`: optional full Loro snapshot (included by default)

use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::{Cursor, Read as _, Write as _};

use flate2::Compression;
use flate2::write::DeflateEncoder;
use loro::cursor::{Cursor as LoroCursor, Side};
use loro::{ExportMode, LoroDoc, LoroList, LoroMap, LoroText, LoroValue, ValueOrContainer};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

use crate::limits;
use crate::project::{self, FILES, REFERENCES, SETTINGS, THREADS};
use crate::store::{hex, is_hash, new_id};

/// Current archive format version.
pub const ARCHIVE_VERSION: u32 = 1;

/// Minimum decompressed size before enforcing the 100:1 compression ratio
/// check, so tiny legitimate JSON/text files never false-positive.
const RATIO_MIN_BYTES: u64 = 4096;

/// Whether an entry of `uncompressed` bytes stored in `compressed` bytes
/// exceeds `max_ratio`:1.
fn exceeds_compression_ratio(uncompressed: u64, compressed: u64, max_ratio: u64) -> bool {
    uncompressed > RATIO_MIN_BYTES
        && (compressed == 0 || uncompressed > compressed.saturating_mul(max_ratio))
}

/// File extensions treated as editable UTF-8 text in files-only import
/// (matches `web/src/sync/files.ts`).
const TEXT_ENDINGS: &[&str] = &[
    "typ", "bib", "yml", "yaml", "toml", "json", "csv", "txt", "md", "tex", "cls", "sty", "xml",
    "html", "css", "js", "ts", "py", "r", "sh", "csl",
];

fn is_text_path(path: &str) -> bool {
    path.rsplit_once('.')
        .is_some_and(|(_, ext)| TEXT_ENDINGS.contains(&ext.to_ascii_lowercase().as_str()))
}

fn default_entrypoint() -> String {
    "main.typ".to_owned()
}

/// Top-level archive metadata (`nisaba.json`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Manifest {
    pub version: u32,
    pub name: String,
    #[serde(default = "default_entrypoint")]
    pub entrypoint: String,
    #[serde(default)]
    pub exported_at: i64,
}

/// One message in an archived comment thread (`comments.json`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ArchiveMessage {
    pub id: String,
    pub author: String,
    pub time: i64,
    pub body: String,
    #[serde(default)]
    pub edited: bool,
}

/// One comment thread in `comments.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ArchiveComment {
    pub id: String,
    pub file_path: String,
    #[serde(default)]
    pub quote: String,
    pub start_line: usize,
    pub start_col: usize,
    pub end_line: usize,
    pub end_col: usize,
    #[serde(default)]
    pub resolved: bool,
    #[serde(default)]
    pub messages: Vec<ArchiveMessage>,
}

/// Result of parsing and validating an uploaded project archive.
pub struct ImportedArchive {
    pub name: String,
    /// Full Loro snapshot ready to store in `doc_snapshots` or `doc_updates`.
    pub snapshot: Vec<u8>,
    /// Content-addressed assets `(sha256_hex, bytes)` to write before committing.
    pub assets: Vec<(String, Vec<u8>)>,
}

/// Why an archive import was refused.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ArchiveError {
    Invalid(String),
    TooLarge(String),
    ProjectFull(String),
}

impl std::fmt::Display for ArchiveError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Invalid(msg) | Self::TooLarge(msg) | Self::ProjectFull(msg) => f.write_str(msg),
        }
    }
}

/// Sanitizes a project name into a safe `.zip` filename for `Content-Disposition`.
#[must_use]
pub fn archive_filename(project_name: &str) -> String {
    let mut clean = String::new();
    let mut last_dash = false;
    for ch in project_name.chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' || ch == '.' {
            clean.push(ch);
            last_dash = false;
        } else if !last_dash && !clean.is_empty() {
            clean.push('-');
            last_dash = true;
        }
    }
    let trimmed = clean.trim_matches(|c| c == '-' || c == '.');
    let base = if trimmed.is_empty() {
        "project"
    } else {
        trimmed
    };
    format!("{base}.zip")
}

/// Exports `doc` as a `.zip` archive in memory.
pub fn build_archive(
    doc: &LoroDoc,
    project_name: &str,
    exported_at: i64,
    include_history: bool,
    mut read_asset: impl FnMut(&str) -> Result<Option<Vec<u8>>, String>,
) -> Result<Vec<u8>, String> {
    let entrypoint = read_entrypoint(doc);
    let manifest = Manifest {
        version: ARCHIVE_VERSION,
        name: project_name.to_owned(),
        entrypoint,
        exported_at,
    };

    let mut out = Cursor::new(Vec::new());
    let mut zip = ZipWriter::new(&mut out);
    let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

    let manifest_json = serde_json::to_vec_pretty(&manifest).map_err(|e| e.to_string())?;
    write_entry(&mut zip, "nisaba.json", &manifest_json, opts)?;

    // Project files under `files/...`.
    let files = project::files(doc);
    let mut seen_paths = HashSet::new();
    let mut has_references_yml = false;
    for file in files {
        if project::check_path(&file.path).is_err() || !seen_paths.insert(file.path.clone()) {
            continue;
        }
        if file.path == nisaba_compile_core::references::REFERENCES_YML {
            has_references_yml = true;
        }
        let zip_path = format!("files/{}", file.path);
        match (file.text, file.hash) {
            (Some(text), _) => write_entry(&mut zip, &zip_path, text.as_bytes(), opts)?,
            (None, Some(hash)) => {
                if let Some(bytes) = read_asset(&hash)? {
                    write_entry(&mut zip, &zip_path, &bytes, opts)?;
                }
            }
            (None, None) => {}
        }
    }
    if !has_references_yml && let Some(yml) = project::references_yml(doc) {
        let zip_path = format!("files/{}", nisaba_compile_core::references::REFERENCES_YML);
        write_entry(&mut zip, &zip_path, yml.as_bytes(), opts)?;
    }

    // `references.json`: CSL-JSON array.
    let references = extract_references(doc);
    let refs_json = serde_json::to_vec_pretty(&references).map_err(|e| e.to_string())?;
    write_entry(&mut zip, "references.json", &refs_json, opts)?;

    // `comments.json`: threads with line/column positions.
    let comments = extract_comments(doc);
    let comments_json = serde_json::to_vec_pretty(&comments).map_err(|e| e.to_string())?;
    write_entry(&mut zip, "comments.json", &comments_json, opts)?;

    // Optional `history.loro`.
    if include_history {
        let snapshot = doc
            .export(ExportMode::Snapshot)
            .map_err(|e| e.to_string())?;
        write_entry(&mut zip, "history.loro", &snapshot, opts)?;
    }

    zip.finish().map_err(|e| e.to_string())?;
    Ok(out.into_inner())
}

fn write_entry(
    zip: &mut ZipWriter<&mut Cursor<Vec<u8>>>,
    path: &str,
    bytes: &[u8],
    opts: SimpleFileOptions,
) -> Result<(), String> {
    let mut entry_opts = opts;
    if (bytes.len() as u64) > RATIO_MIN_BYTES {
        let mut enc = DeflateEncoder::new(Vec::new(), Compression::default());
        enc.write_all(bytes).map_err(|e| e.to_string())?;
        let compressed = enc.finish().map_err(|e| e.to_string())?;
        // Leave a small margin below `ARCHIVE_MAX_RATIO` so legitimate highly
        // repetitive files are stored uncompressed and always pass import.
        let safe_ratio = limits::ARCHIVE_MAX_RATIO.saturating_sub(5).max(1);
        if exceeds_compression_ratio(bytes.len() as u64, compressed.len() as u64, safe_ratio) {
            entry_opts = entry_opts.compression_method(CompressionMethod::Stored);
        }
    }
    zip.start_file(path, entry_opts)
        .map_err(|e| e.to_string())?;
    zip.write_all(bytes).map_err(|e| e.to_string())
}

fn read_entrypoint(doc: &LoroDoc) -> String {
    match doc.get_map(SETTINGS).get("entrypoint") {
        Some(ValueOrContainer::Value(LoroValue::String(s))) if !s.is_empty() => s.to_string(),
        _ => default_entrypoint(),
    }
}

fn extract_references(doc: &LoroDoc) -> Vec<serde_json::Value> {
    let mut by_key: BTreeMap<String, String> = BTreeMap::new();
    doc.get_map(REFERENCES).for_each(|id, value| {
        if let ValueOrContainer::Value(LoroValue::String(json)) = value {
            by_key.insert(id.to_owned(), json.to_string());
        }
    });
    by_key
        .into_values()
        .filter_map(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .collect()
}

fn extract_comments(doc: &LoroDoc) -> Vec<ArchiveComment> {
    let mut files_by_id: HashMap<String, (String, String)> = HashMap::new();
    doc.get_map(FILES).for_each(|id, val| {
        let ValueOrContainer::Container(loro::Container::Map(entry)) = val else {
            return;
        };
        let Some(ValueOrContainer::Value(LoroValue::String(path))) = entry.get("path") else {
            return;
        };
        let text = match entry.get("text") {
            Some(ValueOrContainer::Container(loro::Container::Text(t))) => t.to_string(),
            _ => String::new(),
        };
        files_by_id.insert(id.to_owned(), (path.to_string(), text));
    });

    let mut out = Vec::new();
    doc.get_map(THREADS).for_each(|tid, val| {
        let ValueOrContainer::Container(loro::Container::Map(thread)) = val else {
            return;
        };
        let Some(ValueOrContainer::Value(LoroValue::String(file_id))) = thread.get("file") else {
            return;
        };
        let (file_path, file_text) = files_by_id
            .get(file_id.as_str())
            .cloned()
            .unwrap_or_default();
        let quote = match thread.get("quote") {
            Some(ValueOrContainer::Value(LoroValue::String(q))) => q.to_string(),
            _ => String::new(),
        };
        let resolved = matches!(
            thread.get("resolved"),
            Some(ValueOrContainer::Value(LoroValue::Bool(true)))
        );
        let start_pos = resolve_cursor_offset(doc, &thread, "start");
        let end_pos = resolve_cursor_offset(doc, &thread, "end").or(start_pos);
        let (s_off, e_off) = match (start_pos, end_pos) {
            (Some(a), Some(b)) if a <= b => (a, b),
            (Some(a), Some(b)) => (b, a),
            _ => (0, 0),
        };
        let (start_line, start_col) = offset_to_line_col(&file_text, s_off);
        let (end_line, end_col) = offset_to_line_col(&file_text, e_off);

        let mut messages = Vec::new();
        if let Some(ValueOrContainer::Container(loro::Container::List(list))) =
            thread.get("messages")
        {
            for i in 0..list.len() {
                if let Some(ValueOrContainer::Container(loro::Container::Map(m))) = list.get(i) {
                    let id = map_string(&m, "id");
                    let author = map_string(&m, "author");
                    let time = map_i64(&m, "time");
                    let body = map_string(&m, "body");
                    let edited = matches!(
                        m.get("edited"),
                        Some(ValueOrContainer::Value(LoroValue::Bool(true)))
                    );
                    if let (Some(id), Some(author), Some(time), Some(body)) =
                        (id, author, time, body)
                    {
                        messages.push(ArchiveMessage {
                            id,
                            author,
                            time,
                            body,
                            edited,
                        });
                    }
                }
            }
        }
        out.push(ArchiveComment {
            id: tid.to_owned(),
            file_path,
            quote,
            start_line,
            start_col,
            end_line,
            end_col,
            resolved,
            messages,
        });
    });

    out.sort_by(|a, b| {
        let ta = a.messages.first().map_or(0, |m| m.time);
        let tb = b.messages.first().map_or(0, |m| m.time);
        ta.cmp(&tb).then_with(|| a.id.cmp(&b.id))
    });
    out
}

fn map_string(m: &LoroMap, key: &str) -> Option<String> {
    match m.get(key) {
        Some(ValueOrContainer::Value(LoroValue::String(s))) => Some(s.to_string()),
        _ => None,
    }
}

fn map_i64(m: &LoroMap, key: &str) -> Option<i64> {
    match m.get(key) {
        Some(ValueOrContainer::Value(LoroValue::I64(n))) => Some(n),
        #[expect(
            clippy::cast_possible_truncation,
            reason = "JS timestamps fit in 53-bit integers"
        )]
        Some(ValueOrContainer::Value(LoroValue::Double(f))) => Some(f as i64),
        _ => None,
    }
}

fn resolve_cursor_offset(doc: &LoroDoc, thread: &LoroMap, key: &str) -> Option<usize> {
    let bytes = match thread.get(key) {
        Some(ValueOrContainer::Value(LoroValue::Binary(b))) if !b.is_empty() => b,
        _ => return None,
    };
    let cursor = LoroCursor::decode(&bytes).ok()?;
    Some(doc.get_cursor_pos(&cursor).ok()?.current.pos)
}

/// Converts a Unicode character offset to 1-based `(line, col)`.
fn offset_to_line_col(text: &str, offset: usize) -> (usize, usize) {
    let mut line = 1usize;
    let mut col = 1usize;
    for (idx, ch) in text.chars().enumerate() {
        if idx >= offset {
            break;
        }
        if ch == '\n' {
            line += 1;
            col = 1;
        } else {
            col += 1;
        }
    }
    (line, col)
}

/// Converts a 1-based `(line, col)` to a Unicode character offset in `text`,
/// clamped to the text length.
fn line_col_to_offset(text: &str, target_line: usize, target_col: usize) -> usize {
    let want_line = target_line.max(1);
    let want_col = target_col.max(1);
    let mut line = 1usize;
    let mut col = 1usize;
    for (idx, ch) in text.chars().enumerate() {
        if line == want_line && col >= want_col {
            return idx;
        }
        if line > want_line {
            return idx;
        }
        if ch == '\n' {
            if line == want_line {
                return idx;
            }
            line += 1;
            col = 1;
        } else {
            col += 1;
        }
    }
    text.chars().count()
}

/// Parses, validates, and converts a project archive `.zip` into a Loro
/// snapshot plus its content-addressed assets.
pub fn parse_archive(bytes: &[u8]) -> Result<ImportedArchive, ArchiveError> {
    let entries = read_zip_entries(bytes)?;

    let manifest_bytes = entries
        .get("nisaba.json")
        .ok_or_else(|| ArchiveError::Invalid("archive is missing nisaba.json".into()))?;
    let manifest: Manifest = serde_json::from_slice(manifest_bytes)
        .map_err(|e| ArchiveError::Invalid(format!("invalid nisaba.json: {e}")))?;
    if manifest.version != ARCHIVE_VERSION {
        return Err(ArchiveError::Invalid(format!(
            "unsupported archive version {}; expected {ARCHIVE_VERSION}",
            manifest.version
        )));
    }
    let entrypoint = project::check_path(&manifest.entrypoint).map_err(|why| {
        ArchiveError::Invalid(format!("invalid entrypoint in nisaba.json: {why}"))
    })?;

    if let Some(history_bytes) = entries.get("history.loro") {
        import_with_history(manifest.name, history_bytes, &entries)
    } else {
        import_files_only(manifest.name, &entrypoint, &entries)
    }
}

/// Scans the ZIP central directory directly to reject duplicate entry names
/// before `zip::ZipArchive` (which indexes entries by name) can silently
/// overwrite an earlier duplicate.
fn check_duplicate_cd_entries(bytes: &[u8]) -> Result<(), ArchiveError> {
    if bytes.len() < 22 {
        return Ok(());
    }
    let search_start = bytes.len().saturating_sub(22 + 65_535);
    let eocd = (search_start..=bytes.len() - 22)
        .rev()
        .find(|&pos| &bytes[pos..pos + 4] == b"PK\x05\x06");
    let Some(pos) = eocd else {
        return Ok(());
    };
    let cd_size = u32::from_le_bytes(bytes[pos + 12..pos + 16].try_into().unwrap()) as usize;
    let cd_offset = u32::from_le_bytes(bytes[pos + 16..pos + 20].try_into().unwrap()) as usize;
    let Some(cd_end) = cd_offset.checked_add(cd_size) else {
        return Ok(());
    };
    if cd_end > bytes.len() {
        return Ok(());
    }
    let mut seen = HashSet::new();
    let mut cur = cd_offset;
    while cur + 46 <= cd_end {
        if &bytes[cur..cur + 4] != b"PK\x01\x02" {
            break;
        }
        let name_len = u16::from_le_bytes(bytes[cur + 28..cur + 30].try_into().unwrap()) as usize;
        let extra_len = u16::from_le_bytes(bytes[cur + 30..cur + 32].try_into().unwrap()) as usize;
        let comment_len =
            u16::from_le_bytes(bytes[cur + 32..cur + 34].try_into().unwrap()) as usize;
        let Some(name_end) = cur.checked_add(46).and_then(|o| o.checked_add(name_len)) else {
            break;
        };
        if name_end > cd_end {
            break;
        }
        let raw_name = String::from_utf8_lossy(&bytes[cur + 46..name_end]);
        let trimmed = raw_name.trim_end_matches('/').to_owned();
        if !seen.insert(trimmed.clone()) {
            return Err(ArchiveError::Invalid(format!(
                "duplicate path in archive: {trimmed}"
            )));
        }
        let Some(next) = name_end
            .checked_add(extra_len)
            .and_then(|o| o.checked_add(comment_len))
        else {
            break;
        };
        cur = next;
    }
    Ok(())
}

/// Reads and decompresses all file entries from a ZIP archive while enforcing
/// entry count, uncompressed byte total, compression ratio, symlink, and path
/// safety limits.
fn read_zip_entries(bytes: &[u8]) -> Result<BTreeMap<String, Vec<u8>>, ArchiveError> {
    check_duplicate_cd_entries(bytes)?;
    let mut archive = ZipArchive::new(Cursor::new(bytes))
        .map_err(|e| ArchiveError::Invalid(format!("not a valid zip archive: {e}")))?;
    if archive.len() > limits::ARCHIVE_ENTRIES_MAX {
        return Err(ArchiveError::Invalid(format!(
            "archive has too many entries (limit: {})",
            limits::ARCHIVE_ENTRIES_MAX
        )));
    }

    let mut entries: BTreeMap<String, Vec<u8>> = BTreeMap::new();
    let mut seen_dirs: HashSet<String> = HashSet::new();
    let mut total_uncompressed: u64 = 0;
    let mut chunk = [0u8; 16 * 1024];

    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|e| ArchiveError::Invalid(format!("cannot read zip entry {i}: {e}")))?;
        if entry.is_symlink()
            || entry
                .unix_mode()
                .is_some_and(|mode| (mode & 0o170_000) == 0o120_000)
        {
            return Err(ArchiveError::Invalid(
                "archive contains a symbolic link".into(),
            ));
        }

        let raw_name = entry.name().to_owned();
        let is_dir = entry.is_dir() || raw_name.ends_with('/');
        let normalized = validate_zip_path(&raw_name, is_dir)?;
        if is_dir {
            if !seen_dirs.insert(normalized.clone()) || entries.contains_key(&normalized) {
                return Err(ArchiveError::Invalid(format!(
                    "duplicate path in archive: {normalized}"
                )));
            }
            continue;
        }
        if entries.contains_key(&normalized) || seen_dirs.contains(&normalized) {
            return Err(ArchiveError::Invalid(format!(
                "duplicate path in archive: {normalized}"
            )));
        }

        let compressed = entry.compressed_size();
        if entry.size() > limits::ARCHIVE_UNCOMPRESSED_MAX {
            return Err(ArchiveError::Invalid(
                "archive exceeds the 500 MiB uncompressed size limit".into(),
            ));
        }
        let is_project_file = normalized.starts_with("files/");
        let mut buf = Vec::new();
        let mut entry_bytes: u64 = 0;
        loop {
            let n = entry.read(&mut chunk).map_err(|e| {
                ArchiveError::Invalid(format!("corrupt zip entry {normalized}: {e}"))
            })?;
            if n == 0 {
                break;
            }
            entry_bytes = entry_bytes.saturating_add(n as u64);
            total_uncompressed = total_uncompressed.saturating_add(n as u64);
            if total_uncompressed > limits::ARCHIVE_UNCOMPRESSED_MAX {
                return Err(ArchiveError::Invalid(
                    "archive exceeds the 500 MiB uncompressed size limit".into(),
                ));
            }
            if exceeds_compression_ratio(entry_bytes, compressed, limits::ARCHIVE_MAX_RATIO) {
                return Err(ArchiveError::Invalid(format!(
                    "entry {normalized} exceeds the {}:1 compression ratio limit",
                    limits::ARCHIVE_MAX_RATIO
                )));
            }
            if is_project_file && entry_bytes > limits::MAX_ASSET as u64 {
                return Err(ArchiveError::TooLarge(format!(
                    "file {normalized} exceeds the 32 MiB asset size limit"
                )));
            }
            buf.extend_from_slice(&chunk[..n]);
        }
        entries.insert(normalized, buf);
    }

    Ok(entries)
}

fn validate_zip_path(raw: &str, is_dir: bool) -> Result<String, ArchiveError> {
    if raw.is_empty() {
        return Err(ArchiveError::Invalid(
            "archive contains an empty path".into(),
        ));
    }
    if raw.starts_with('/') {
        return Err(ArchiveError::Invalid(format!(
            "archive contains an absolute path: {raw}"
        )));
    }
    if raw.chars().any(|c| c == '\\' || c.is_control()) {
        return Err(ArchiveError::Invalid(format!(
            "archive path contains invalid characters: {raw}"
        )));
    }
    let trimmed = if is_dir {
        raw.trim_end_matches('/')
    } else {
        raw
    };
    if trimmed.is_empty() {
        return Err(ArchiveError::Invalid(
            "archive contains an empty path".into(),
        ));
    }
    for part in trimmed.split('/') {
        if part.is_empty() || part == "." || part == ".." {
            return Err(ArchiveError::Invalid(format!(
                "archive path is not normalized: {raw}"
            )));
        }
    }
    Ok(trimmed.to_owned())
}

fn import_with_history(
    name: String,
    history_bytes: &[u8],
    entries: &BTreeMap<String, Vec<u8>>,
) -> Result<ImportedArchive, ArchiveError> {
    let doc = LoroDoc::new();
    nisaba_sync::configure_text_styles(&doc);
    doc.import(history_bytes)
        .map_err(|e| ArchiveError::Invalid(format!("invalid history.loro: {e}")))?;

    let mut asset_map: BTreeMap<String, Vec<u8>> = BTreeMap::new();
    let mut bad_entry: Option<ArchiveError> = None;

    doc.get_map(FILES).for_each(|_, val| {
        if bad_entry.is_some() {
            return;
        }
        let ValueOrContainer::Container(loro::Container::Map(entry)) = val else {
            return;
        };
        let Some(ValueOrContainer::Value(LoroValue::String(p))) = entry.get("path") else {
            bad_entry = Some(ArchiveError::Invalid(
                "history.loro contains a file without a path".into(),
            ));
            return;
        };
        let path = p.to_string();
        if let Err(why) = project::check_path(&path) {
            bad_entry = Some(ArchiveError::Invalid(format!(
                "invalid file path in history.loro ({path}): {why}"
            )));
            return;
        }
        if let Some(ValueOrContainer::Value(LoroValue::String(hash))) = entry.get("hash") {
            let hash = hash.to_string();
            if !is_hash(&hash) {
                bad_entry = Some(ArchiveError::Invalid(format!(
                    "invalid asset hash for {path} in history.loro"
                )));
                return;
            }
            let zip_key = format!("files/{path}");
            let Some(bytes) = entries.get(&zip_key) else {
                bad_entry = Some(ArchiveError::Invalid(format!(
                    "archive is missing asset file {zip_key} referenced by history.loro"
                )));
                return;
            };
            if bytes.len() > limits::MAX_ASSET {
                bad_entry = Some(ArchiveError::TooLarge(format!(
                    "asset {path} exceeds the 32 MiB asset size limit"
                )));
                return;
            }
            let actual = hex(&Sha256::digest(bytes));
            if actual != hash {
                bad_entry = Some(ArchiveError::Invalid(format!(
                    "asset {zip_key} does not match the hash recorded in history.loro"
                )));
                return;
            }
            asset_map.entry(hash).or_insert_with(|| bytes.clone());
        }
    });

    if let Some(err) = bad_entry {
        return Err(err);
    }

    let snapshot = doc
        .export(ExportMode::Snapshot)
        .map_err(|e| ArchiveError::Invalid(format!("failed to export imported document: {e}")))?;
    if snapshot.len() > limits::room().max_document {
        return Err(ArchiveError::ProjectFull(
            "this archive's document exceeds the 32 MiB limit for text and history".into(),
        ));
    }

    Ok(ImportedArchive {
        name,
        snapshot,
        assets: asset_map.into_iter().collect(),
    })
}

fn import_files_only(
    name: String,
    entrypoint: &str,
    entries: &BTreeMap<String, Vec<u8>>,
) -> Result<ImportedArchive, ArchiveError> {
    let doc = LoroDoc::new();
    nisaba_sync::configure_text_styles(&doc);
    doc.set_peer_id(rand::random::<u64>() | 1)
        .map_err(|e| ArchiveError::Invalid(e.to_string()))?;

    doc.get_map(SETTINGS)
        .insert("entrypoint", entrypoint)
        .map_err(|e| ArchiveError::Invalid(e.to_string()))?;

    // References from `references.json`.
    if let Some(refs_bytes) = entries.get("references.json") {
        let items: Vec<serde_json::Value> = serde_json::from_slice(refs_bytes)
            .map_err(|e| ArchiveError::Invalid(format!("invalid references.json: {e}")))?;
        let refs_map = doc.get_map(REFERENCES);
        for item in items {
            let serialized = serde_json::to_string(&item)
                .map_err(|e| ArchiveError::Invalid(format!("invalid reference item: {e}")))?;
            refs_map
                .insert(&new_id(), serialized)
                .map_err(|e| ArchiveError::Invalid(e.to_string()))?;
        }
    }
    let synthesized_yml = project::references_yml(&doc);

    // Files under `files/...`.
    let files_map = doc.get_map(FILES);
    let mut text_files: HashMap<String, (String, LoroText, String)> = HashMap::new();
    let mut asset_map: BTreeMap<String, Vec<u8>> = BTreeMap::new();

    for (key, bytes) in entries {
        let Some(rel) = key.strip_prefix("files/") else {
            continue;
        };
        let rel = project::check_path(rel)
            .map_err(|why| ArchiveError::Invalid(format!("invalid file path {rel}: {why}")))?;
        if rel == nisaba_compile_core::references::REFERENCES_YML
            && let Some(ref synth) = synthesized_yml
            && std::str::from_utf8(bytes).ok() == Some(synth.as_str())
        {
            continue;
        }
        let id = new_id();
        let entry = files_map
            .insert_container(&id, LoroMap::new())
            .map_err(|e| ArchiveError::Invalid(e.to_string()))?;
        entry
            .insert("path", rel.as_str())
            .map_err(|e| ArchiveError::Invalid(e.to_string()))?;
        if is_text_path(&rel)
            && let Ok(text) = std::str::from_utf8(bytes)
        {
            let body = entry
                .insert_container("text", LoroText::new())
                .map_err(|e| ArchiveError::Invalid(e.to_string()))?;
            if !text.is_empty() {
                body.insert(0, text)
                    .map_err(|e| ArchiveError::Invalid(e.to_string()))?;
            }
            text_files.insert(rel, (id, body, text.to_owned()));
        } else {
            if bytes.len() > limits::MAX_ASSET {
                return Err(ArchiveError::TooLarge(format!(
                    "asset {rel} exceeds the 32 MiB asset size limit"
                )));
            }
            let hash = hex(&Sha256::digest(bytes));
            entry
                .insert("hash", hash.as_str())
                .map_err(|e| ArchiveError::Invalid(e.to_string()))?;
            asset_map.entry(hash).or_insert_with(|| bytes.clone());
        }
    }

    // Commit text inserts before creating cursors for comments.
    doc.commit();

    // Comments from `comments.json`.
    if let Some(comments_bytes) = entries.get("comments.json") {
        import_comments(&doc, comments_bytes, &text_files)?;
    }

    doc.commit();
    let snapshot = doc
        .export(ExportMode::Snapshot)
        .map_err(|e| ArchiveError::Invalid(format!("failed to export imported document: {e}")))?;
    if snapshot.len() > limits::room().max_document {
        return Err(ArchiveError::ProjectFull(
            "this archive's document exceeds the 32 MiB limit for text and history".into(),
        ));
    }

    Ok(ImportedArchive {
        name,
        snapshot,
        assets: asset_map.into_iter().collect(),
    })
}

fn import_comments(
    doc: &LoroDoc,
    comments_bytes: &[u8],
    text_files: &HashMap<String, (String, LoroText, String)>,
) -> Result<(), ArchiveError> {
    let comments: Vec<ArchiveComment> = serde_json::from_slice(comments_bytes)
        .map_err(|e| ArchiveError::Invalid(format!("invalid comments.json: {e}")))?;
    let threads_map = doc.get_map(THREADS);
    for comment in comments {
        let Some((file_id, text_container, text_str)) = text_files.get(&comment.file_path) else {
            continue;
        };
        let tid = if comment.id.is_empty() {
            new_id()
        } else {
            comment.id
        };
        let start_off = line_col_to_offset(text_str, comment.start_line, comment.start_col);
        let end_off = line_col_to_offset(text_str, comment.end_line, comment.end_col);
        let (s, e) = if start_off <= end_off {
            (start_off, end_off)
        } else {
            (end_off, start_off)
        };
        let start_cursor = text_container
            .get_cursor(s, Side::Right)
            .or_else(|| text_container.get_cursor(s, Side::Middle))
            .map_or_else(Vec::new, |c| c.encode());
        let end_cursor = text_container
            .get_cursor(e, Side::Left)
            .or_else(|| text_container.get_cursor(e, Side::Middle))
            .map_or_else(Vec::new, |c| c.encode());

        let thread = threads_map
            .insert_container(&tid, LoroMap::new())
            .map_err(|err| ArchiveError::Invalid(err.to_string()))?;
        thread
            .insert("file", file_id.as_str())
            .map_err(|err| ArchiveError::Invalid(err.to_string()))?;
        thread
            .insert("start", start_cursor)
            .map_err(|err| ArchiveError::Invalid(err.to_string()))?;
        thread
            .insert("end", end_cursor)
            .map_err(|err| ArchiveError::Invalid(err.to_string()))?;
        thread
            .insert("quote", comment.quote.as_str())
            .map_err(|err| ArchiveError::Invalid(err.to_string()))?;
        thread
            .insert("resolved", comment.resolved)
            .map_err(|err| ArchiveError::Invalid(err.to_string()))?;

        let messages = thread
            .insert_container("messages", LoroList::new())
            .map_err(|err| ArchiveError::Invalid(err.to_string()))?;
        for msg in comment.messages {
            let m = messages
                .push_container(LoroMap::new())
                .map_err(|err| ArchiveError::Invalid(err.to_string()))?;
            let mid = if msg.id.is_empty() { new_id() } else { msg.id };
            m.insert("id", mid.as_str())
                .map_err(|err| ArchiveError::Invalid(err.to_string()))?;
            m.insert("author", msg.author.as_str())
                .map_err(|err| ArchiveError::Invalid(err.to_string()))?;
            m.insert("time", msg.time)
                .map_err(|err| ArchiveError::Invalid(err.to_string()))?;
            m.insert("body", msg.body.as_str())
                .map_err(|err| ArchiveError::Invalid(err.to_string()))?;
            m.insert("edited", msg.edited)
                .map_err(|err| ArchiveError::Invalid(err.to_string()))?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn line_col_round_trips() {
        let text = "hello\nworld\nthird line";
        for offset in 0..=text.chars().count() {
            let (line, col) = offset_to_line_col(text, offset);
            assert_eq!(
                line_col_to_offset(text, line, col),
                offset,
                "offset {offset}"
            );
        }
    }

    #[test]
    fn filename_is_sanitized() {
        assert_eq!(archive_filename("Rock pools"), "Rock-pools.zip");
        assert_eq!(archive_filename("../../evil\"name\r\n"), "evil-name.zip");
        assert_eq!(archive_filename("   "), "project.zip");
    }
}
